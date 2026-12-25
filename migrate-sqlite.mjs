import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createPool, initializeDatabase } from "./database.mjs";

const businessTables = ["users", "posts", "reads", "classes", "subscriptions"];

function encodeHash(hash) {
  if (typeof hash === "string" && /^[a-f\d]{128}$/i.test(hash)) return hash;
  if (hash instanceof Uint8Array && hash.byteLength === 64)
    return Buffer.from(hash).toString("hex");
  throw new Error("Hash mật khẩu SQLite không đúng định dạng dự kiến");
}

export async function migrateSqliteToPostgres(
  source,
  pool,
  { initialize = true, skipUuidForeignKeys = false } = {},
) {
  if (initialize) await initializeDatabase(pool, { skipUuidForeignKeys });
  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query("BEGIN");
    inTransaction = true;
    for (const table of businessTables) {
      const { rows } = await client.query(`SELECT COUNT(*)::integer AS count FROM ${table}`);
      if (rows[0].count !== 0)
        throw new Error(`Bảng ${table} trong PostgreSQL chưa rỗng; đã hủy migration`);
    }

    const users = source
      .prepare("SELECT id,login,name,owner,salt,hash FROM users ORDER BY id")
      .all();
    const classes = source.prepare("SELECT id,teacher FROM classes ORDER BY id").all();
    const posts = source
      .prepare(
        "SELECT id,owner,target,kind,day,body,hidden,filename,data FROM posts ORDER BY id",
      )
      .all();
    const actualUsers = users.filter(
      (user) => user.login !== null || user.salt !== null || user.hash !== null,
    );
    const userIds = new Map(actualUsers.map(({ id }) => [String(id), randomUUID()]));
    const classValues = new Set([
      ...classes.map(({ id }) => String(id)),
      ...users.filter(({ owner }) => owner !== null).map(({ owner }) => String(owner)),
      ...posts.filter(({ owner }) => owner !== null).map(({ owner }) => String(owner)),
    ]);
    const classIds = new Map([...classValues].map((id) => [id, randomUUID()]));
    const postIds = new Map(posts.map(({ id }) => [String(id), randomUUID()]));
    const classNameById = new Map(users.map(({ id, name }) => [String(id), name]));
    let classTimestamp = Date.now() - classValues.size;

    for (const row of classes)
      await client.query(
        "INSERT INTO classes(id,name,teacher,created_at) VALUES($1,$2,$3,$4)",
        [
          classIds.get(String(row.id)),
          classNameById.get(String(row.id)) || `Lớp ${row.id}`,
          null,
          new Date(classTimestamp++).toISOString(),
        ],
      );
    for (const oldId of classValues)
      if (!classes.some(({ id }) => String(id) === oldId))
        await client.query(
          "INSERT INTO classes(id,name,teacher,created_at) VALUES($1,$2,$3,$4)",
          [classIds.get(oldId), `Lớp ${oldId}`, null, new Date(classTimestamp++).toISOString()],
        );

    for (const user of actualUsers) {
      const classId = user.owner == null ? null : classIds.get(String(user.owner));
      if (user.owner != null && !classId)
        throw new Error(`Không tìm thấy mã lớp cũ của tài khoản ${user.login || user.id}`);
      await client.query(
        "INSERT INTO users(id,login,name,class_id,account_type,salt,hash) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          userIds.get(String(user.id)),
          user.login,
          user.name,
          classId,
          user.owner == null ? "teacher" : "family",
          user.salt,
          encodeHash(user.hash),
        ],
      );
    }
    for (const row of classes)
      if (row.teacher != null)
        await client.query("UPDATE classes SET teacher=$1 WHERE id=$2", [
          userIds.get(String(row.teacher)),
          classIds.get(String(row.id)),
        ]);
    for (const oldId of classValues)
      if (!classes.some(({ id }) => String(id) === oldId) && userIds.has(oldId))
        await client.query("UPDATE classes SET teacher=$1 WHERE id=$2", [
          userIds.get(oldId),
          classIds.get(oldId),
        ]);

    let postTimestamp = Date.now() - posts.length;
    for (const row of posts) {
      const legacyScore = typeof row.body === "string" ? row.body.trim() : "";
      const score =
        row.kind === "Điểm" &&
        /^(?:10(?:[,.]0{1,2})?|[0-9](?:[,.][0-9]{1,2})?)$/.test(legacyScore)
          ? Number(legacyScore.replace(",", "."))
          : null;
      await client.query(
        "INSERT INTO posts(id,class_id,target,kind,day,body,score,hidden,filename,data,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [
          postIds.get(String(row.id)),
          row.owner == null ? null : classIds.get(String(row.owner)),
          row.target == null ? null : userIds.get(String(row.target)),
          row.kind,
          row.day,
          row.body,
          score,
          Boolean(row.hidden),
          row.filename,
          row.data === null ? null : Buffer.from(row.data),
          new Date(postTimestamp++).toISOString(),
        ],
      );
    }

    const reads = source.prepare("SELECT post,uid FROM reads ORDER BY post,uid").all();
    for (const row of reads)
      await client.query("INSERT INTO reads(post,uid) VALUES($1,$2)", [
        postIds.get(String(row.post)),
        userIds.get(String(row.uid)),
      ]);

    const subscriptions = source
      .prepare("SELECT endpoint,uid,json FROM subscriptions ORDER BY endpoint")
      .all();
    for (const row of subscriptions)
      await client.query(
        "INSERT INTO subscriptions(endpoint,uid,json) VALUES($1,$2,$3)",
        [row.endpoint, userIds.get(String(row.uid)), row.json],
      );

    const oldKeys = source.prepare("SELECT keys FROM vapid LIMIT 1").get()?.keys;
    if (oldKeys)
      await client.query(
        "INSERT INTO vapid(id,keys) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET keys=EXCLUDED.keys",
        [oldKeys],
      );

    await client.query("COMMIT");
    inTransaction = false;
    return {
      users: users.length,
      classes: classes.length,
      posts: posts.length,
      reads: reads.length,
      subscriptions: subscriptions.length,
    };
  } catch (error) {
    if (inTransaction) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  if (!process.argv.includes("--confirm-cloud-transfer"))
    throw new Error(
      "Migration chuyển dữ liệu tài khoản/học sinh lên PostgreSQL. Đọc README và thêm --confirm-cloud-transfer nếu đã được phép.",
    );
  if (!process.env.DATABASE_URL && !process.env.PGHOST)
    throw new Error("Cần DATABASE_URL hoặc cấu hình PGHOST/PGUSER/PGDATABASE");
  const sourcePath = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
  const source = new DatabaseSync(sourcePath || "school.sqlite", { readOnly: true });
  const pool = createPool();
  try {
    const counts = await migrateSqliteToPostgres(source, pool);
    console.log("Đã chuyển dữ liệu:", counts);
    console.log("Phiên đăng nhập không được chuyển; mọi người cần đăng nhập lại.");
  } finally {
    source.close();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });