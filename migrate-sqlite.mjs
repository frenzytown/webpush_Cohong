import { DatabaseSync } from "node:sqlite";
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
  { initialize = true, resetSequences = true } = {},
) {
  if (initialize) await initializeDatabase(pool);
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
    const orderedUsers = [
      ...users.filter((row) => row.owner === null),
      ...users.filter((row) => row.owner !== null),
    ];
    for (const user of orderedUsers)
      await client.query(
        "INSERT INTO users(id,login,name,owner,salt,hash) VALUES($1,$2,$3,$4,$5,$6)",
        [user.id, user.login, user.name, user.owner, user.salt, encodeHash(user.hash)],
      );

    const classes = source.prepare("SELECT id,teacher FROM classes ORDER BY id").all();
    for (const row of classes)
      await client.query("INSERT INTO classes(id,teacher) VALUES($1,$2)", [
        row.id,
        row.teacher,
      ]);

    const posts = source
      .prepare(
        "SELECT id,owner,target,kind,day,body,hidden,filename,data FROM posts ORDER BY id",
      )
      .all();
    for (const row of posts) {
      const legacyScore = typeof row.body === "string" ? row.body.trim() : "";
      const score =
        row.kind === "Điểm" &&
        /^(?:10(?:[,.]0{1,2})?|[0-9](?:[,.][0-9]{1,2})?)$/.test(legacyScore)
          ? Number(legacyScore.replace(",", "."))
          : null;
      await client.query(
        "INSERT INTO posts(id,owner,target,kind,day,body,score,hidden,filename,data) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [
          row.id,
          row.owner,
          row.target,
          row.kind,
          row.day,
          row.body,
          score,
          Boolean(row.hidden),
          row.filename,
          row.data === null ? null : Buffer.from(row.data),
        ],
      );
    }

    const reads = source.prepare("SELECT post,uid FROM reads ORDER BY post,uid").all();
    for (const row of reads)
      await client.query("INSERT INTO reads(post,uid) VALUES($1,$2)", [row.post, row.uid]);

    const subscriptions = source
      .prepare("SELECT endpoint,uid,json FROM subscriptions ORDER BY endpoint")
      .all();
    for (const row of subscriptions)
      await client.query(
        "INSERT INTO subscriptions(endpoint,uid,json) VALUES($1,$2,$3)",
        [row.endpoint, row.uid, row.json],
      );

    const oldKeys = source.prepare("SELECT keys FROM vapid LIMIT 1").get()?.keys;
    if (oldKeys)
      await client.query(
        "INSERT INTO vapid(id,keys) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET keys=EXCLUDED.keys",
        [oldKeys],
      );

    if (resetSequences)
      for (const table of ["users", "posts"])
        await client.query(
          `SELECT setval(pg_get_serial_sequence('${table}', 'id'), COALESCE(MAX(id), 1), COUNT(*) > 0) FROM ${table}`,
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