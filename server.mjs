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
const DEFAULT_PASSWORD = "123456aA@";

function check(ok, message = "Dữ liệu không hợp lệ", status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

function valid(value, maxLength = 100) {
  return typeof value === "string" && value.trim() && value.length <= maxLength;
}

function parseScore(value) {
  if (
    typeof value !== "string" ||
    !/^(?:10(?:[,.]0{1,2})?|[0-9](?:[,.][0-9]{1,2})?)$/.test(value.trim())
  )
    return null;
  return Number(value.trim().replace(",", "."));
}

function recentDayBounds() {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return [
    new Date(today.getTime() - 13 * 86400000).toISOString().slice(0, 10),
    today.toISOString().slice(0, 10),
  ];
}

function isRecentDay(day) {
  if (typeof day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(day)) return false;
  const [first, last] = recentDayBounds();
  return day >= first && day <= last;
}

function studentIds(value) {
  check(
    Array.isArray(value) &&
      value.length > 0 &&
      value.length <= 500 &&
      value.every((id) => Number.isSafeInteger(id) && id > 0) &&
      new Set(value).size === value.length,
    "Chọn từ 1 đến 500 học sinh hợp lệ",
  );
  return value;
}

function password(value) {
  check(valid(value, 128) && value.length >= 6, "Mật khẩu cần từ 6 đến 128 ký tự");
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

export async function addTeacher(db, login, name, pass = DEFAULT_PASSWORD) {
  check(valid(login, 50) && valid(name) && !login.match(/\s/));
  const existing = await db.query("SELECT id FROM users WHERE login=$1", [login]);
  check(!existing.rowCount, "Tên đăng nhập đã tồn tại");
  const { rows } = await db.query(
    "INSERT INTO users(login,name,owner,salt,hash,must_change_password) VALUES($1,$2,NULL,$3,$4,TRUE) RETURNING id",
    [login, name, ...password(pass)],
  );
  await db.query(
    "INSERT INTO classes(id,teacher) VALUES($1,$1) ON CONFLICT(id) DO NOTHING",
    [rows[0].id],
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
      if (
        req.method === "GET" &&
        ["/", "/app.js", "/huong-dan-cai-dat"].includes(req.url)
      ) {
        const files = {
          "/": "index.html",
          "/app.js": "app.js",
          "/huong-dan-cai-dat": "install.html",
        };
        res.setHeader(
          "Content-Type",
          req.url === "/app.js" ? "text/javascript" : "text/html; charset=utf-8",
        );
        return res.end(readFileSync(files[req.url]));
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
        return send({ mustChangePassword: Boolean(user.must_change_password) });
      }

      const { rows: sessions } = await db.query(
        "SELECT users.* FROM users JOIN sessions ON users.id=uid WHERE token=$1 AND expires>$2",
        [key, now],
      );
      const user = sessions[0];
      check(user, "Vui lòng đăng nhập", 401);
      check(
        !user.must_change_password || ["password", "logout"].includes(action),
        "Hãy đổi mật khẩu lần đầu để tiếp tục sử dụng",
        403,
      );
      const teacher = user.owner === null;
      const owner = teacher ? (body.classId ?? user.id) : user.owner;
      const permit = (allowed) => check(allowed, "Không có quyền truy cập", 403);
      const { rows: classRows } = await db.query(
        "SELECT teacher,archived FROM classes WHERE id=$1",
        [owner],
      );
      const classInfo = classRows[0];
      permit(classInfo);
      let collaborator = false;
      let canManageClass = false;
      let archived = false;
      if (teacher) {
        canManageClass = classInfo.teacher === user.id;
        if (!canManageClass) {
          collaborator = Boolean(
            (
              await db.query(
                "SELECT class_id FROM class_collaborators WHERE class_id=$1 AND teacher_id=$2",
                [owner, user.id],
              )
            ).rowCount,
          );
          permit(collaborator);
        }
        archived = classInfo.archived;
      } else {
        archived = classInfo.archived;
      }
      const child = async (id) =>
        (await db.query("SELECT id FROM users WHERE owner=$1 AND id=$2", [owner, id]))
          .rowCount > 0;

      if (action === "archiveClass" || action === "restoreClass") {
        permit(teacher && canManageClass);
        check(Number.isInteger(body.id));
        const { rowCount } = await db.query(
          "UPDATE classes SET archived=$1 WHERE id=$2 AND teacher=$3",
          [action === "archiveClass", body.id, user.id],
        );
        check(rowCount, "Không tìm thấy lớp", 404);
        return send({});
      } else if (action === "addCollaborator") {
        permit(teacher && canManageClass && !archived);
        check(valid(body.login, 50) && !body.login.match(/\s/));
        const { rows: teachers } = await db.query(
          "SELECT id FROM users WHERE login=$1 AND owner IS NULL AND id<>$2",
          [body.login, user.id],
        );
        check(teachers.length, "Không tìm thấy tài khoản giáo viên", 404);
        const { rowCount } = await db.query(
          "INSERT INTO class_collaborators(class_id,teacher_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [owner, teachers[0].id],
        );
        check(rowCount, "Giáo viên này đã là cộng tác viên", 409);
      } else if (action === "removeCollaborator") {
        permit(teacher && canManageClass);
        check(Number.isInteger(body.id));
        const { rowCount } = await db.query(
          "DELETE FROM class_collaborators WHERE class_id=$1 AND teacher_id=$2",
          [owner, body.id],
        );
        check(rowCount, "Không tìm thấy giáo viên cộng tác", 404);
      } else if (action === "createClass") {
        permit(teacher && canManageClass && !archived);
        check(valid(body.name));
        const { rows: created } = await db.query(
          "INSERT INTO users(login,name,salt,hash) VALUES(NULL,$1,NULL,NULL) RETURNING id",
          [body.name],
        );
        const id = created[0].id;
        await db.query("INSERT INTO classes(id,teacher) VALUES($1,$2)", [id, user.id]);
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
        permit(teacher && canManageClass && !archived);
        check(env.OPENAI_API_KEY, "Chưa cấu hình OPENAI_API_KEY");
        check(/^data:image\/(png|jpeg);base64,/.test(body.file));
        const text = await recognize(body.file);
        check(text, "Không đọc được ảnh. Kiểm tra cấu hình AI.");
        return send({ text });
      } else if (action === "import") {
        permit(teacher && canManageClass && !archived);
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
            const pass = DEFAULT_PASSWORD;
            const { rows: existing } = await client.query(
              "SELECT id FROM users WHERE login=$1",
              [login],
            );
            check(!existing.length, "Tên đăng nhập đã tồn tại");
            await client.query(
              "INSERT INTO users(login,name,owner,salt,hash,must_change_password) VALUES($1,$2,$3,$4,$5,TRUE)",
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
        const [firstRecentDay, lastRecentDay] = recentDayBounds();
        const students = canManageClass
          ? (
              await db.query(
                "SELECT id,name,login,parent_name,hidden FROM users WHERE owner=$1 ORDER BY name",
                [owner],
              )
            ).rows
          : [];
        const postSelect =
          "SELECT posts.id,posts.target,posts.kind,posts.day,posts.body,posts.score,posts.pinned,posts.hidden,posts.filename,posts.subject_id,subjects.name AS subject_name,author.name AS author_name FROM posts LEFT JOIN subjects ON subjects.id=posts.subject_id LEFT JOIN users author ON author.id=posts.author WHERE ";
        let postQuery;
        let postParams;
        if (canManageClass) {
          postQuery =
            postSelect +
            "posts.owner=$1 ORDER BY posts.pinned DESC,posts.day DESC,posts.id DESC LIMIT 10";
          postParams = [owner];
        } else if (collaborator) {
          postQuery =
            postSelect +
            "posts.owner=$1 AND posts.target IS NULL AND posts.kind IN ('Thông báo','Nhắc học tập') AND posts.hidden=FALSE ORDER BY posts.pinned DESC,posts.day DESC,posts.id DESC LIMIT 10";
          postParams = [owner];
        } else {
          postQuery =
            postSelect +
            "posts.owner=$1 AND posts.hidden=FALSE AND (posts.target IS NULL OR posts.target=$2) AND posts.day >= $3 AND posts.day <= $4 ORDER BY posts.pinned DESC,posts.day DESC,posts.id DESC";
          postParams = [owner, user.id, firstRecentDay, lastRecentDay];
        }
        const { rows: posts } = await db.query(postQuery, postParams);
        for (const post of posts) {
          post.read =
            canManageClass || !teacher
              ? (
                  await db.query(
                    "SELECT uid FROM reads WHERE post=$1 AND ($2::boolean OR uid=$3)",
                    [post.id, canManageClass, user.id],
                  )
                ).rows.map((row) => row.uid)
              : [];
        }
        let classes = [];
        if (teacher) {
          const { rows: ownedClasses } = await db.query(
            "SELECT classes.id,users.name,classes.archived,FALSE AS shared FROM classes JOIN users ON users.id=classes.id WHERE classes.teacher=$1",
            [user.id],
          );
          const { rows: sharedClasses } = await db.query(
            "SELECT classes.id,users.name,classes.archived,TRUE AS shared FROM classes JOIN users ON users.id=classes.id JOIN class_collaborators ON class_collaborators.class_id=classes.id WHERE class_collaborators.teacher_id=$1",
            [user.id],
          );
          classes = [...ownedClasses, ...sharedClasses].sort(
            (left, right) =>
              Number(left.archived) - Number(right.archived) ||
              left.name.localeCompare(right.name, "vi"),
          );
        }
        const collaborators = canManageClass
          ? (
              await db.query(
                "SELECT u.id,u.login,u.name FROM class_collaborators cc JOIN users u ON u.id=cc.teacher_id WHERE cc.class_id=$1 ORDER BY u.name",
                [owner],
              )
            ).rows
          : [];
        const { rows: subjects } = await db.query(
          "SELECT id,name FROM subjects WHERE class_id=$1 ORDER BY name",
          [owner],
        );
        const { rows: timetable } = await db.query(
          "SELECT timetable.id,timetable.weekday,timetable.period,timetable.subject_id,COALESCE(subjects.name,timetable.subject) AS subject,timetable.start_time,timetable.end_time FROM class_timetable timetable LEFT JOIN subjects ON subjects.id=timetable.subject_id AND subjects.class_id=timetable.class_id WHERE timetable.class_id=$1 ORDER BY timetable.weekday,timetable.period",
          [owner],
        );
        const room = await db.query("SELECT name FROM users WHERE id=$1", [owner]);
        return send({
          teacher,
          collaborator,
          canManageClass,
          archived,
          publicKey,
          owner,
          classes,
          collaborators,
          subjects,
          timetable,
          name: user.name,
          parentName: user.parent_name,
          room: room.rows[0].name,
          students,
          posts,
        });
      } else if (action === "password" || action === "reset") {
        check(
          valid(body.pass, 128) && body.pass.length >= 6 && body.pass === body.repeat,
          "Mật khẩu mới cần từ 6 đến 128 ký tự và nhập lại chính xác",
        );
        if (action === "reset")
          permit(canManageClass && !archived && (await child(body.id)));
        else
          permit(
            valid(body.old, 128) &&
              verifyPassword(body.old, user.salt, user.hash),
          );
        const id = action === "reset" ? body.id : user.id;
        await db.query(
          "UPDATE users SET salt=$1,hash=$2,must_change_password=$3 WHERE id=$4",
          [...password(body.pass), action === "reset", id],
        );
        await db.query("DELETE FROM sessions WHERE uid=$1", [id]);
      } else if (action === "student") {
        permit(canManageClass && !archived);
        check(valid(body.login, 50) && valid(body.name) && !body.login.match(/\s/));
        const { rows: existing } = await db.query(
          "SELECT id FROM users WHERE login=$1",
          [body.login],
        );
        check(!existing.length, "Tên đăng nhập đã tồn tại");
        await db.query(
          "INSERT INTO users(login,name,owner,salt,hash,must_change_password) VALUES($1,$2,$3,$4,$5,TRUE)",
          [body.login, body.name, owner, ...password(DEFAULT_PASSWORD)],
        );
      } else if (action === "studentVisibility") {
        permit(canManageClass && !archived);
        check(Number.isInteger(body.id) && typeof body.hidden === "boolean");
        permit(await child(body.id));
        await db.query("UPDATE users SET hidden=$1 WHERE id=$2", [
          body.hidden,
          body.id,
        ]);
      } else if (action === "studentsVisibility" || action === "studentsReset") {
        permit(canManageClass && !archived);
        const ids = studentIds(body.ids);
        if (action === "studentsVisibility") {
          check(typeof body.hidden === "boolean");
        } else {
          check(
            valid(body.pass, 128) && body.pass.length >= 6 && body.pass === body.repeat,
            "Mật khẩu mới cần từ 6 đến 128 ký tự và nhập lại chính xác",
          );
        }
        const client = await db.connect();
        try {
          await client.query("BEGIN");
          const placeholders = ids.map((_, index) => `$${index + 2}`).join(",");
          const { rows: students } = await client.query(
            `SELECT id FROM users WHERE owner=$1 AND id IN (${placeholders})`,
            [owner, ...ids],
          );
          check(
            students.length === ids.length,
            "Một hoặc nhiều học sinh không thuộc lớp đang chọn",
            404,
          );
          if (action === "studentsVisibility") {
            await client.query(
              `UPDATE users SET hidden=$1 WHERE owner=$2 AND id IN (${ids.map((_, index) => `$${index + 3}`).join(",")})`,
              [body.hidden, owner, ...ids],
            );
          } else {
            for (const student of students)
              await client.query(
                "UPDATE users SET salt=$1,hash=$2,must_change_password=TRUE WHERE id=$3",
                [...password(body.pass), student.id],
              );
            await client.query(
              `DELETE FROM sessions WHERE uid IN (${ids.map((_, index) => `$${index + 1}`).join(",")})`,
              ids,
            );
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        return send({ updated: ids.length });
      } else if (action === "parentName") {
        permit(!teacher);
        check(valid(body.name, 100));
        await db.query("UPDATE users SET parent_name=$1 WHERE id=$2", [
          body.name.trim(),
          user.id,
        ]);
      } else if (action === "room") {
        permit(canManageClass && !archived);
        check(valid(body.name));
        await db.query("UPDATE users SET name=$1 WHERE id=$2", [body.name, owner]);
      } else if (action === "addSubject") {
        permit(teacher && canManageClass && !archived);
        check(valid(body.name, 80));
        const name = body.name.trim();
        const existing = await db.query(
          "SELECT id FROM subjects WHERE class_id=$1 AND lower(name)=lower($2)",
          [owner, name],
        );
        check(!existing.rowCount, "Môn học đã tồn tại trong lớp", 409);
        const { rows: created } = await db.query(
          "INSERT INTO subjects(class_id,name) VALUES($1,$2) RETURNING id,name",
          [owner, name],
        );
        return send(created[0]);
      } else if (action === "renameSubject") {
        permit(teacher && canManageClass && !archived);
        check(Number.isInteger(body.id) && valid(body.name, 80));
        const name = body.name.trim();
        const existing = await db.query(
          "SELECT id FROM subjects WHERE class_id=$1 AND id<>$2 AND lower(name)=lower($3)",
          [owner, body.id, name],
        );
        check(!existing.rowCount, "Môn học đã tồn tại trong lớp", 409);
        const { rows: renamed } = await db.query(
          "UPDATE subjects SET name=$1 WHERE id=$2 AND class_id=$3 RETURNING id,name",
          [name, body.id, owner],
        );
        check(renamed.length, "Không tìm thấy môn học", 404);
        return send(renamed[0]);
      } else if (action === "scheduleSave") {
        permit(teacher && canManageClass && !archived);
        check(
          Number.isInteger(body.weekday) && body.weekday >= 1 && body.weekday <= 7 &&
            Number.isInteger(body.period) && body.period >= 1 && body.period <= 12 &&
            Number.isInteger(body.subjectId) && body.subjectId > 0 &&
            /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(body.startTime) &&
            /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(body.endTime) &&
            body.startTime < body.endTime,
          "Kiểm tra thứ, tiết học, môn đã đăng ký và khung giờ",
        );
        const { rows: [subject] } = await db.query(
          "SELECT id,name FROM subjects WHERE id=$1 AND class_id=$2",
          [body.subjectId, owner],
        );
        check(subject, "Hãy chọn môn học đã đăng ký cho lớp này", 404);
        try {
          if (body.id != null) {
            check(Number.isInteger(body.id));
            const { rows: updated } = await db.query(
              "UPDATE class_timetable SET weekday=$1,period=$2,subject_id=$3,subject=$4,start_time=$5,end_time=$6 WHERE id=$7 AND class_id=$8 RETURNING id,weekday,period,subject_id,subject,start_time,end_time",
              [body.weekday, body.period, subject.id, subject.name, body.startTime, body.endTime, body.id, owner],
            );
            check(updated.length, "Không tìm thấy tiết học", 404);
            return send(updated[0]);
          }
          const { rows: created } = await db.query(
            "INSERT INTO class_timetable(class_id,weekday,period,subject_id,subject,start_time,end_time) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,weekday,period,subject_id,subject,start_time,end_time",
            [owner, body.weekday, body.period, subject.id, subject.name, body.startTime, body.endTime],
          );
          return send(created[0]);
        } catch (error) {
          if (error.code === "23505")
            check(false, "Tiết này đã có môn học trong thời khóa biểu", 409);
          throw error;
        }
      } else if (action === "scheduleDelete") {
        permit(teacher && canManageClass && !archived);
        check(Number.isInteger(body.id));
        const { rowCount } = await db.query(
          "DELETE FROM class_timetable WHERE id=$1 AND class_id=$2",
          [body.id, owner],
        );
        check(rowCount, "Không tìm thấy tiết học", 404);
      } else if (action === "publish") {
        permit((canManageClass || collaborator) && !archived);
        if (collaborator)
          permit(
            ["Thông báo", "Nhắc học tập"].includes(body.kind) &&
              body.target === null &&
              !body.file,
          );
        check(
          ["Thông báo", "Nhắc học tập", "Điểm"].includes(body.kind) &&
            /^\d{4}-\d\d-\d\d$/.test(body.day),
        );
        const content = body.body ?? "";
        const score = body.kind === "Điểm" ? parseScore(body.score) : null;
        check(
          body.kind === "Điểm"
            ? typeof content === "string" && content.length <= 5000 && score !== null
            : valid(body.body, 5000),
          body.kind === "Điểm"
            ? "Nhập điểm từ 0 đến 10, có thể dùng dấu phẩy hoặc dấu chấm"
            : "Dữ liệu không hợp lệ",
        );
        if (!collaborator)
          permit(
            body.target === null
              ? body.kind !== "Điểm"
              : await child(body.target),
          );
        if (body.kind === "Điểm") {
          check(Number.isInteger(body.subjectId), "Hãy chọn môn học cho thông báo điểm");
          const subject = await db.query(
            "SELECT id FROM subjects WHERE id=$1 AND class_id=$2",
            [body.subjectId, owner],
          );
          permit(subject.rowCount > 0);
        } else {
          check(body.subjectId == null, "Chỉ thông báo điểm mới gắn môn học");
          check(body.score == null, "Chỉ thông báo điểm mới có điểm số");
        }
        const data = body.file ? Buffer.from(body.file, "base64") : null;
        if (data)
          check(
            data.length <= 10485760 &&
              valid(body.filename, 200) &&
              /\.(pdf|docx?|xlsx?|png|jpe?g)$/i.test(body.filename),
            "Kiểm tra định dạng và dung lượng tệp",
          );
        await db.query(
          "INSERT INTO posts(owner,target,kind,day,body,score,subject_id,filename,data,author) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [
            owner,
            body.target,
            body.kind,
            body.day,
            content,
            score,
            body.kind === "Điểm" ? body.subjectId : null,
            data ? body.filename : null,
            data,
            user.id,
          ],
        );
        await notify(owner, body.target, `${body.kind} mới từ ${user.name}`);
      } else if (action === "pin") {
        permit(teacher && canManageClass && !archived);
        check(Number.isInteger(body.id) && typeof body.pinned === "boolean");
        const { rows: posts } = await db.query(
          "SELECT target,kind FROM posts WHERE id=$1 AND owner=$2",
          [body.id, owner],
        );
        check(posts.length, "Không tìm thấy thông báo", 404);
        check(
          posts[0].target === null && ["Thông báo", "Nhắc học tập"].includes(posts[0].kind),
          "Chỉ có thể ghim thông báo chung của lớp",
        );
        await db.query("UPDATE posts SET pinned=$1 WHERE id=$2 AND owner=$3", [
          body.pinned,
          body.id,
          owner,
        ]);
      } else {
        check(Number.isInteger(body.id));
        const post = (
          await db.query("SELECT target,kind,hidden,day FROM posts WHERE id=$1 AND owner=$2", [
            body.id,
            owner,
          ])
        ).rows[0];
        permit(
          post &&
            (canManageClass ||
              (collaborator &&
                !post.hidden &&
                post.target === null &&
                ["Thông báo", "Nhắc học tập"].includes(post.kind)) ||
              (!post.hidden && isRecentDay(post.day) && (post.target === null || post.target === user.id))),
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
          permit(canManageClass && !archived);
          if (action === "delete")
            await db.query("DELETE FROM posts WHERE id=$1", [body.id]);
          else if (action === "hide")
            await db.query("UPDATE posts SET hidden=NOT hidden WHERE id=$1", [body.id]);
          else if (action === "edit") {
            if (post.kind === "Điểm") {
              const content = body.body ?? "";
              const score = parseScore(body.score);
              check(
                typeof content === "string" && content.length <= 5000 && score !== null,
                "Nhập điểm từ 0 đến 10, có thể dùng dấu phẩy hoặc dấu chấm",
              );
              await db.query("UPDATE posts SET body=$1,score=$2 WHERE id=$3", [
                content,
                score,
                body.id,
              ]);
            } else {
              check(valid(body.body, 5000));
              await db.query("UPDATE posts SET body=$1 WHERE id=$2", [body.body, body.id]);
            }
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
      await addTeacher(db, process.argv[3], process.argv[4]);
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
