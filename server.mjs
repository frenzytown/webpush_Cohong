import { createServer } from "node:http";
import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { features, rows, recognize } from "./features.mjs";
import { createPool, initializeDatabase } from "./database.mjs";

process.umask(0o077);

const token = () => randomBytes(32).toString("hex");
const digest = (value) => createHash("sha256").update(value).digest("hex");

function check(ok, message = "Dữ liệu không hợp lệ", status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

function valid(value, maxLength = 100) {
  return typeof value === "string" && value.trim() && value.length <= maxLength;
}

function password(value) {
  check(valid(value, 128) && value.length >= 10, "Mật khẩu cần từ 10 đến 128 ký tự");
  const salt = token();
  return [salt, scryptSync(value, salt, 64).toString("hex")];
}

function verifyPassword(value, salt, stored) {
  if (
    typeof stored === "string" &&
    /^[a-f\d]{128}$/i.test(stored)
  )
    stored = Buffer.from(stored, "hex");
  return (
    Buffer.isBuffer(stored) &&
    stored.length === 64 &&
    timingSafeEqual(scryptSync(value, salt, 64), stored)
  );
}

export async function addTeacher(db, login, name, pass) {
  check(valid(login, 50) && valid(name) && !login.match(/\s/));
  const existing = await db.query("SELECT id FROM users WHERE login=$1", [login]);
  check(!existing.rowCount, "Tên đăng nhập đã tồn tại");
  await db.query(
    "INSERT INTO users(login,name,owner,salt,hash) VALUES($1,$2,NULL,$3,$4)",
    [login, name, ...password(pass)],
  );
}

export async function createApp(db, env = process.env) {
  await initializeDatabase(db);
  const { notify, publicKey } = await features(db, env);
  const attempts = new Map();
  const port = Number(env.PORT || 3000);

  return createServer(async (req, res) => {
    const send = (value) => res.end(JSON.stringify(value));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );
    try {
      if (req.method === "GET" && req.url === "/healthz") {
        await db.query("SELECT 1");
        res.setHeader("Content-Type", "application/json");
        return send({ status: "ok" });
      }
      const assets = new Map([
        ["/sw.js", "text/javascript"],
        ["/styles.css", "text/css; charset=utf-8"],
        ["/manifest.webmanifest", "application/manifest+json"],
        ["/icon.png", "image/png"],
        ["/icon192.png", "image/png"],
      ]);
      if (req.method === "GET" && assets.has(req.url)) {
        res.setHeader("Content-Type", assets.get(req.url));
        return res.end(readFileSync(req.url.slice(1)));
      }
      if (req.method === "GET" && ["/", "/app.js"].includes(req.url)) {
        res.setHeader(
          "Content-Type",
          req.url === "/" ? "text/html; charset=utf-8" : "text/javascript",
        );
        return res.end(readFileSync(req.url === "/" ? "index.html" : "app.js"));
      }
      res.setHeader("Content-Type", "application/json");
      check(
        req.method === "POST" &&
          req.url === "/api" &&
          req.headers["content-type"] === "application/json",
        "Yêu cầu không hợp lệ",
        403,
      );
      if (req.headers.origin)
        check(
          [env.ORIGIN || "http://localhost:" + port, "http://127.0.0.1:" + port].includes(
            req.headers.origin,
          ),
          "Sai nguồn",
          403,
        );

      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        raw += part;
        check(raw.length < 14500000);
      }
      const body = JSON.parse(raw);
      const action = body.action;
      const now = Date.now();
      const key = digest(
        req.headers.cookie?.match(/(?:^|; )sid=([a-f0-9]{64})/)?.[1] || "",
      );
      const cookie = (value) =>
        res.setHeader(
          "Set-Cookie",
          "sid=" +
            value +
            "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" +
            (value ? 43200 : 0) +
            (env.ORIGIN?.startsWith("https:") ? "; Secure" : ""),
        );

      if (action === "login") {
        const ip = req.socket.remoteAddress;
        const recent = (attempts.get(ip) || []).filter((time) => now - time < 60000);
        check(recent.length < 12, "Thử lại sau một phút", 429);
        attempts.set(ip, [...recent, now]);
        check(valid(body.login) && valid(body.pass, 128));
        const { rows: users } = await db.query("SELECT * FROM users WHERE login=$1", [
          body.login,
        ]);
        const user = users[0];
        check(
          user && verifyPassword(body.pass, user.salt, user.hash),
          "Sai tài khoản hoặc mật khẩu",
          401,
        );
        attempts.delete(ip);
        const sessionToken = token();
        await db.query("DELETE FROM sessions WHERE expires<=$1 OR token=$2", [
          now,
          key,
        ]);
        await db.query("INSERT INTO sessions VALUES($1,$2,$3)", [
          digest(sessionToken),
          user.id,
          now + 43200000,
        ]);
        cookie(sessionToken);
        return send({});
      }

      const { rows: sessions } = await db.query(
        "SELECT users.* FROM users JOIN sessions ON users.id=uid WHERE token=$1 AND expires>$2",
        [key, now],
      );
      const user = sessions[0];
      check(user, "Vui lòng đăng nhập", 401);
      const teacher = user.owner === null;
      const owner = teacher ? (body.classId ?? user.id) : user.owner;
      const permit = (allowed) => check(allowed, "Không có quyền truy cập", 403);
      if (teacher && owner !== user.id)
        permit(
          (
            await db.query("SELECT id FROM classes WHERE teacher=$1 AND id=$2", [
              user.id,
              owner,
            ])
          ).rowCount,
        );
      const child = async (id) =>
        (await db.query("SELECT id FROM users WHERE owner=$1 AND id=$2", [owner, id]))
          .rowCount > 0;

      if (action === "createClass") {
        permit(teacher);
        check(valid(body.name));
        const { rows: created } = await db.query(
          "INSERT INTO users(login,name,salt,hash) VALUES(NULL,$1,NULL,NULL) RETURNING id",
          [body.name],
        );
        const id = created[0].id;
        await db.query("INSERT INTO classes VALUES($1,$2)", [id, user.id]);
        return send({ id });
      } else if (action === "subscribe") {
        permit(!teacher);
        const subscription = body.subscription;
        const url = new URL(subscription.endpoint);
        check(
          url.protocol === "https:" &&
            !url.port &&
            [
              "fcm.googleapis.com",
              "updates.push.services.mozilla.com",
              "web.push.apple.com",
            ].includes(url.hostname) &&
            subscription.keys.auth &&
            subscription.keys.p256dh,
        );
        await db.query(
          "INSERT INTO subscriptions(endpoint,uid,json) VALUES($1,$2,$3) ON CONFLICT(endpoint) DO UPDATE SET uid=EXCLUDED.uid,json=EXCLUDED.json",
          [subscription.endpoint, user.id, JSON.stringify(subscription)],
        );
      } else if (action === "unsubscribe") {
        await db.query("DELETE FROM subscriptions WHERE uid=$1 AND endpoint=$2", [
          user.id,
          body.endpoint,
        ]);
      } else if (action === "recognize") {
        permit(teacher);
        check(env.OPENAI_API_KEY, "Chưa cấu hình OPENAI_API_KEY");
        check(/^data:image\/(png|jpeg);base64,/.test(body.file));
        const text = await recognize(body.file);
        check(text, "Không đọc được ảnh. Kiểm tra cấu hình AI.");
        return send({ text });
      } else if (action === "import") {
        permit(teacher);
        check(!body.file || body.file.length < 1400000);
        const list = await rows(body);
        if (/^(stt|họ tên|họ và tên)/i.test(list[0]?.[0])) list.shift();
        check(list.length && list.length <= 60, "Nhập từ 1 đến 60 học sinh");
        const accounts = [];
        const client = await db.connect();
        try {
          await client.query("BEGIN");
          for (const row of list) {
            const [name, phone] =
              row.length >= 3 && /^\d+$/.test(row[0]) ? row.slice(1) : row;
            const login = String(phone ?? "")
              .trim()
              .replace(/^(\d{9})$/, "0$1");
            check(/^0\d{9}$/.test(login), "Số điện thoại không hợp lệ: " + login);
            const pass = randomBytes(12).toString("base64url");
            const { rows: existing } = await client.query(
              "SELECT id FROM users WHERE login=$1",
              [login],
            );
            check(!existing.length, "Tên đăng nhập đã tồn tại");
            await client.query(
              "INSERT INTO users(login,name,owner,salt,hash) VALUES($1,$2,$3,$4,$5)",
              [login, name, owner, ...password(pass)],
            );
            accounts.push([name, login, pass].join(" · "));
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        return send({ accounts });
      } else if (action === "logout") {
        await db.query("DELETE FROM sessions WHERE token=$1", [key]);
        cookie("");
      } else if (action === "state") {
        const students = teacher
          ? (
              await db.query(
                "SELECT id,name,login FROM users WHERE owner=$1 ORDER BY name",
                [owner],
              )
            ).rows
          : [];
        const { rows: posts } = await db.query(
          "SELECT id,target,kind,day,body,hidden,filename FROM posts WHERE owner=$1 AND ($2::boolean OR (hidden=FALSE AND (target IS NULL OR target=$3))) ORDER BY day DESC,id DESC",
          [owner, teacher, user.id],
        );
        for (const post of posts)
          post.read = (
            await db.query(
              "SELECT uid FROM reads WHERE post=$1 AND ($2::boolean OR uid=$3)",
              [post.id, teacher, user.id],
            )
          ).rows.map((row) => row.uid);
        const classes = teacher
          ? (
              await db.query(
                "SELECT id,name FROM users WHERE id=$1 OR id IN (SELECT id FROM classes WHERE teacher=$2)",
                [user.id, user.id],
              )
            ).rows
          : [];
        const room = await db.query("SELECT name FROM users WHERE id=$1", [owner]);
        return send({
          teacher,
          publicKey,
          owner,
          classes,
          name: user.name,
          room: room.rows[0].name,
          students,
          posts,
        });
      } else if (action === "password" || action === "reset") {
        if (action === "reset") permit(teacher && (await child(body.id)));
        else
          permit(
            valid(body.old, 128) &&
              verifyPassword(body.old, user.salt, user.hash),
          );
        const id = action === "reset" ? body.id : user.id;
        await db.query("UPDATE users SET salt=$1,hash=$2 WHERE id=$3", [
          ...password(body.pass),
          id,
        ]);
        await db.query("DELETE FROM sessions WHERE uid=$1", [id]);
      } else if (action === "student") {
        permit(teacher);
        check(valid(body.login, 50) && valid(body.name) && !body.login.match(/\s/));
        const { rows: existing } = await db.query(
          "SELECT id FROM users WHERE login=$1",
          [body.login],
        );
        check(!existing.length, "Tên đăng nhập đã tồn tại");
        await db.query(
          "INSERT INTO users(login,name,owner,salt,hash) VALUES($1,$2,$3,$4,$5)",
          [body.login, body.name, owner, ...password(body.pass)],
        );
      } else if (action === "room") {
        permit(teacher);
        check(valid(body.name));
        await db.query("UPDATE users SET name=$1 WHERE id=$2", [body.name, owner]);
      } else if (action === "publish") {
        permit(teacher);
        check(
          valid(body.body, 5000) &&
            ["Thông báo", "Nhắc học tập", "Điểm"].includes(body.kind) &&
            /^\d{4}-\d\d-\d\d$/.test(body.day),
        );
        permit(
          body.target === null
            ? body.kind !== "Điểm"
            : await child(body.target),
        );
        const data = body.file ? Buffer.from(body.file, "base64") : null;
        if (data)
          check(
            data.length <= 10485760 &&
              valid(body.filename, 200) &&
              /\.(pdf|docx?|xlsx?|png|jpe?g)$/i.test(body.filename),
            "Kiểm tra định dạng và dung lượng tệp",
          );
        await db.query(
          "INSERT INTO posts(owner,target,kind,day,body,filename,data) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            owner,
            body.target,
            body.kind,
            body.day,
            body.body,
            data ? body.filename : null,
            data,
          ],
        );
        await notify(owner, body.target);
      } else {
        check(Number.isInteger(body.id));
        const post = (
          await db.query("SELECT target,hidden FROM posts WHERE id=$1 AND owner=$2", [
            body.id,
            owner,
          ])
        ).rows[0];
        permit(
          post &&
            (teacher ||
              (!post.hidden && (post.target === null || post.target === user.id))),
        );
        if (action === "download") {
          const file = (
            await db.query("SELECT data FROM posts WHERE id=$1", [body.id])
          ).rows[0];
          check(file.data);
          res.setHeader("Content-Type", "application/octet-stream");
          return res.end(file.data);
        }
        if (action === "read") {
          permit(!teacher);
          await db.query("INSERT INTO reads VALUES($1,$2) ON CONFLICT DO NOTHING", [
            body.id,
            user.id,
          ]);
        } else {
          permit(teacher);
          if (action === "delete")
            await db.query("DELETE FROM posts WHERE id=$1", [body.id]);
          else if (action === "hide")
            await db.query("UPDATE posts SET hidden=NOT hidden WHERE id=$1", [body.id]);
          else if (action === "edit") {
            check(valid(body.body, 5000));
            await db.query("UPDATE posts SET body=$1 WHERE id=$2", [body.body, body.id]);
            await db.query("DELETE FROM reads WHERE post=$1", [body.id]);
          } else check(false);
        }
      }
      send({});
    } catch (error) {
      if (!error.status) console.error(error);
      res.statusCode = error.status || 400;
      send({ error: error.status ? error.message : "Không thể xử lý yêu cầu" });
    }
  });
}

async function main() {
  const db = createPool();
  try {
    if (process.argv[2] === "teacher") {
      await initializeDatabase(db);
      await addTeacher(db, process.argv[3], process.argv[4], process.env.PASSWORD);
      console.log("Đã tạo tài khoản giáo viên.");
      return;
    }
    const server = await createApp(db);
    const port = Number(process.env.PORT || 3000);
    const host = process.env.HOST || "0.0.0.0";
    server.listen(port, host, () =>
      console.log("http://127.0.0.1:" + server.address().port),
    );
  } finally {
    if (process.argv[2] === "teacher") await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
