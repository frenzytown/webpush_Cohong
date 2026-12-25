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
import {
  createPool,
  DEFAULT_ROLE_PERMISSIONS,
  initializeDatabase,
  ROLE_PERMISSION_KEYS,
} from "./database.mjs";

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
    "INSERT INTO users(login,name,account_type,salt,hash,must_change_password) VALUES($1,$2,'teacher',$3,$4,TRUE) RETURNING id",
    [login, name, ...password(pass)],
  );
  await db.query(
    "INSERT INTO classes(name,teacher) VALUES($1,$2)",
    [name, rows[0].id],
  );
}

export async function addAdmin(db, login, name, pass = DEFAULT_PASSWORD) {
  check(valid(login, 50) && valid(name) && !login.match(/\s/));
  const existing = await db.query("SELECT id FROM users WHERE login=$1", [login]);
  check(!existing.rowCount, "Tên đăng nhập đã tồn tại");
  const { rows } = await db.query(
    "INSERT INTO users(login,name,account_type,salt,hash,must_change_password) VALUES($1,$2,'admin',$3,$4,TRUE) RETURNING id",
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
      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        raw += part;
        check(raw.length < 14500000);
      }
      const body = JSON.parse(raw);
      const action = body.action;
      if (req.headers.origin && action !== "logout")
        check(
          [env.ORIGIN || "http://localhost:" + port, "http://127.0.0.1:" + port].includes(
            req.headers.origin,
          ),
          "Sai nguồn",
          403,
        );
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
        check(user, "Sai tài khoản hoặc mật khẩu", 401);
        check(
          !user.account_locked,
          "Tài khoản đã bị khóa do nhập sai mật khẩu quá 5 lần. Vui lòng liên hệ quản trị viên.",
          423,
        );
        if (!verifyPassword(body.pass, user.salt, user.hash)) {
          const { rows: updated } = await db.query(
            "UPDATE users SET failed_login_attempts=failed_login_attempts+1,account_locked=(failed_login_attempts+1 > 5) WHERE id=$1 AND account_locked=FALSE RETURNING failed_login_attempts,account_locked",
            [user.id],
          );
          check(
            updated[0] && !updated[0].account_locked,
            "Tài khoản đã bị khóa do nhập sai mật khẩu quá 5 lần. Vui lòng liên hệ quản trị viên.",
            423,
          );
          check(false, "Sai tài khoản hoặc mật khẩu", 401);
        }
        const { rows: activeUsers } = await db.query(
          "UPDATE users SET failed_login_attempts=0 WHERE id=$1 AND account_locked=FALSE RETURNING id",
          [user.id],
        );
        check(
          activeUsers.length,
          "Tài khoản đã bị khóa. Vui lòng liên hệ quản trị viên.",
          423,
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
      const permit = (allowed) => check(allowed, "Không có quyền truy cập", 403);
      const role = user.account_type || (user.class_id == null ? "teacher" : "family");
      const admin = role === "admin";
      const teacher = role === "teacher" || admin;
      let owner = user.class_id;
      if (teacher) {
        if (admin) {
          if (body.classId != null) owner = Number(body.classId);
          else {
            const firstClass = await db.query("SELECT id FROM classes ORDER BY id LIMIT 1");
            owner = firstClass.rows[0]?.id ?? null;
          }
        } else if (body.classId != null) owner = Number(body.classId);
        else {
          const firstClass = await db.query(
            "SELECT id FROM classes WHERE teacher=$1 ORDER BY id LIMIT 1",
            [user.id],
          );
          owner = firstClass.rows[0]?.id ?? null;
        }
      }
      const { rows: classRows } = owner == null
        ? { rows: [] }
        : await db.query("SELECT teacher,archived,name FROM classes WHERE id=$1", [owner]);
      const classInfo = classRows[0];
      permit(admin || classInfo);
      if (admin && body.classId != null) permit(classInfo);
      let collaborator = false;
      let canManageClass = admin;
      let archived = false;
      if (role === "teacher") {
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
      } else if (!admin) {
        permit(["family", "committee"].includes(role) && user.class_id === owner);
        archived = classInfo.archived;
      }
      let rolePermissions = DEFAULT_ROLE_PERMISSIONS[role] || [];
      if (!admin) {
        const configured = await db.query(
          "SELECT permissions FROM role_permissions WHERE role=$1",
          [role],
        );
        if (configured.rows[0]) {
          try {
            const parsed = JSON.parse(configured.rows[0].permissions);
            if (Array.isArray(parsed)) rolePermissions = parsed;
          } catch {}
        }
      }
      const permissions = Object.fromEntries(
        ROLE_PERMISSION_KEYS.map((key) => [key, admin || rolePermissions.includes(key)]),
      );
      const hasPermission = (key) => Boolean(permissions[key]);
      const canAccessClass = admin || canManageClass || collaborator || user.class_id === owner;
      const canManageTimetable =
        (admin || (role === "teacher" && canManageClass) || role === "committee") &&
        canAccessClass && hasPermission("timetable.manage");
      const canViewStudents = canAccessClass && hasPermission("students.view") && !collaborator;
      const canManageStudents = canAccessClass && hasPermission("students.manage") && !collaborator;
      const canManageSubjects = canAccessClass && hasPermission("subjects.manage") && !collaborator;
      const canCreatePosts = canAccessClass && hasPermission("posts.create") && !archived;
      const canManagePosts = canAccessClass && hasPermission("posts.manage") && !archived && !collaborator;
      const canViewContacts = admin || (role === "teacher" && canAccessClass && hasPermission("contacts.view"));
      const child = async (id) =>
        (await db.query("SELECT id FROM users WHERE class_id=$1 AND id=$2", [owner, id]))
          .rowCount > 0;

      if (action === "saveRolePermissions") {
        permit(admin);
        check(["teacher", "family", "committee"].includes(body.role));
        check(
          Array.isArray(body.permissions) &&
            body.permissions.every((permission) => ROLE_PERMISSION_KEYS.includes(permission)) &&
            new Set(body.permissions).size === body.permissions.length,
          "Danh sách quyền không hợp lệ",
        );
        await db.query(
          "INSERT INTO role_permissions(role,permissions) VALUES($1,$2) ON CONFLICT(role) DO UPDATE SET permissions=EXCLUDED.permissions",
          [body.role, JSON.stringify(body.permissions)],
        );
        return send({});
      } else if (action === "createTeacher") {
        permit(admin);
        check(valid(body.login, 50) && !body.login.match(/\s/) && valid(body.name));
        await addTeacher(db, body.login, body.name);
        return send({ defaultPassword: DEFAULT_PASSWORD });
      } else if (action === "adminUserLock") {
        permit(admin);
        check(
          Number.isSafeInteger(body.id) && body.id > 0 && body.id !== user.id,
          "Không thể quản lý chính tài khoản đang đăng nhập",
        );
        check(typeof body.locked === "boolean");
        check(
          (await db.query("SELECT id FROM users WHERE id=$1", [body.id])).rowCount,
          "Không tìm thấy tài khoản",
          404,
        );
        await db.query(
          "UPDATE users SET account_locked=$1,failed_login_attempts=CASE WHEN $1 THEN failed_login_attempts ELSE 0 END WHERE id=$2",
          [body.locked, body.id],
        );
        if (body.locked)
          await db.query("DELETE FROM sessions WHERE uid=$1", [body.id]);
        return send({});
      } else if (action === "adminResetUserPassword") {
        permit(admin);
        check(
          Number.isSafeInteger(body.id) && body.id > 0 && body.id !== user.id,
          "Không thể quản lý chính tài khoản đang đăng nhập",
        );
        check(body.repeat === body.pass, "Mật khẩu nhập lại chưa khớp");
        check(valid(body.pass, 128) && body.pass.length >= 6, "Mật khẩu cần từ 6 đến 128 ký tự");
        check(
          (await db.query("SELECT id FROM users WHERE id=$1", [body.id])).rowCount,
          "Không tìm thấy tài khoản",
          404,
        );
        await db.query(
          "UPDATE users SET salt=$1,hash=$2,must_change_password=TRUE,failed_login_attempts=0,account_locked=FALSE WHERE id=$3",
          [...password(body.pass), body.id],
        );
        await db.query("DELETE FROM sessions WHERE uid=$1", [body.id]);
        return send({});
      } else if (action === "createCommittee") {
        permit(admin);
        const classId = Number(body.classId);
        check(Number.isInteger(classId) && valid(body.login, 50) && !body.login.match(/\s/) && valid(body.name));
        check(await db.query("SELECT id FROM classes WHERE id=$1", [classId]).then((result) => result.rowCount));
        check(
          body.phone == null || body.phone === "" ||
            (typeof body.phone === "string" && body.phone.length <= 30 && /^[+\d\s().-]+$/.test(body.phone)),
        );
        check(
          body.email == null || body.email === "" ||
            (typeof body.email === "string" && body.email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)),
        );
        check(!(await db.query("SELECT id FROM users WHERE login=$1", [body.login])).rowCount, "Tên đăng nhập đã tồn tại", 409);
        await db.query(
          "INSERT INTO users(login,name,class_id,account_type,phone,email,salt,hash,must_change_password) VALUES($1,$2,$3,'committee',$4,$5,$6,$7,TRUE)",
          [body.login, body.name, classId, body.phone || null, body.email || null, ...password(DEFAULT_PASSWORD)],
        );
        return send({ defaultPassword: DEFAULT_PASSWORD });
      } else if (action === "profile") {
        check(
          (body.phone == null || body.phone === "" ||
            (typeof body.phone === "string" && body.phone.length <= 30 && /^[+\d\s().-]+$/.test(body.phone))) &&
            (body.email == null || body.email === "" ||
              (typeof body.email === "string" && body.email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email))),
          "Số điện thoại hoặc email không hợp lệ",
        );
        await db.query("UPDATE users SET phone=$1,email=$2 WHERE id=$3", [body.phone || null, body.email || null, user.id]);
        return send({});
      }

      if (action === "archiveClass" || action === "restoreClass") {
        permit((admin || canManageClass) && hasPermission("class.manage"));
        check(Number.isInteger(body.id));
        const result = admin
          ? await db.query("UPDATE classes SET archived=$1 WHERE id=$2", [action === "archiveClass", body.id])
          : await db.query("UPDATE classes SET archived=$1 WHERE id=$2 AND teacher=$3", [action === "archiveClass", body.id, user.id]);
        const { rowCount } = result;
        check(rowCount, "Không tìm thấy lớp", 404);
        return send({});
      } else if (action === "renameClass") {
        permit((admin || canManageClass) && hasPermission("class.manage") && !archived);
        check(Number.isSafeInteger(body.id) && body.id > 0 && valid(body.name, 100));
        const result = admin
          ? await db.query("UPDATE classes SET name=$1 WHERE id=$2", [body.name.trim(), body.id])
          : await db.query("UPDATE classes SET name=$1 WHERE id=$2 AND teacher=$3", [body.name.trim(), body.id, user.id]);
        check(result.rowCount, "Không tìm thấy lớp hoặc bạn không phụ trách lớp này", 404);
        return send({});
      } else if (action === "assignClassTeacher") {
        permit(admin && hasPermission("class.manage"));
        check(Number.isSafeInteger(body.id) && body.id > 0 && Number.isSafeInteger(body.teacherId) && body.teacherId > 0);
        check(
          (await db.query("SELECT id FROM users WHERE id=$1 AND account_type='teacher' AND login IS NOT NULL", [body.teacherId])).rowCount,
          "Không tìm thấy tài khoản giáo viên",
          404,
        );
        const result = await db.query("UPDATE classes SET teacher=$1 WHERE id=$2", [body.teacherId, body.id]);
        check(result.rowCount, "Không tìm thấy lớp", 404);
        return send({});
      } else if (action === "addCollaborator") {
        permit((admin || canManageClass) && hasPermission("class.manage") && !archived);
        check(valid(body.login, 50) && !body.login.match(/\s/));
        const { rows: teachers } = await db.query(
          "SELECT id FROM users WHERE login=$1 AND account_type='teacher' AND id<>$2",
          [body.login, user.id],
        );
        check(teachers.length, "Không tìm thấy tài khoản giáo viên", 404);
        const { rowCount } = await db.query(
          "INSERT INTO class_collaborators(class_id,teacher_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [owner, teachers[0].id],
        );
        check(rowCount, "Giáo viên này đã là cộng tác viên", 409);
      } else if (action === "removeCollaborator") {
        permit((admin || canManageClass) && hasPermission("class.manage"));
        check(Number.isInteger(body.id));
        const { rowCount } = await db.query(
          "DELETE FROM class_collaborators WHERE class_id=$1 AND teacher_id=$2",
          [owner, body.id],
        );
        check(rowCount, "Không tìm thấy giáo viên cộng tác", 404);
      } else if (action === "createClass") {
        permit((admin || canManageClass) && hasPermission("class.manage") && !archived);
        check(valid(body.name, 100));
        const teacherId = admin ? Number(body.teacherId) : user.id;
        check(Number.isSafeInteger(teacherId) && teacherId > 0, "Chọn giáo viên phụ trách");
        check(
          (await db.query("SELECT id FROM users WHERE id=$1 AND account_type='teacher' AND login IS NOT NULL", [teacherId])).rowCount,
          "Không tìm thấy tài khoản giáo viên",
          404,
        );
        const { rows: created } = await db.query(
          "INSERT INTO classes(name,teacher) VALUES($1,$2) RETURNING id",
          [body.name.trim(), teacherId],
        );
        return send({ id: created[0].id });
      } else if (action === "subscribe") {
        permit(["family", "committee"].includes(role));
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
        permit(canManageStudents && !archived);
        check(env.OPENAI_API_KEY, "Chưa cấu hình OPENAI_API_KEY");
        check(/^data:image\/(png|jpeg);base64,/.test(body.file));
        const text = await recognize(body.file);
        check(text, "Không đọc được ảnh. Kiểm tra cấu hình AI.");
        return send({ text });
      } else if (action === "import") {
        permit(canManageStudents && !archived);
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
              "INSERT INTO users(login,name,class_id,account_type,salt,hash,must_change_password) VALUES($1,$2,$3,'family',$4,$5,TRUE)",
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
        const students = canViewStudents
          ? (
              await db.query(
                `SELECT id,name,login,parent_name,group_name,hidden,${canViewContacts ? "phone,email" : "NULL::text AS phone,NULL::text AS email"} FROM users WHERE class_id=$1 ORDER BY group_name,name`,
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
            "posts.class_id=$1 ORDER BY posts.pinned DESC,posts.day DESC,posts.id DESC LIMIT 10";
          postParams = [owner];
        } else if (collaborator) {
          postQuery =
            postSelect +
            "posts.class_id=$1 AND posts.target IS NULL AND posts.kind IN ('Thông báo','Nhắc học tập') AND posts.hidden=FALSE ORDER BY posts.pinned DESC,posts.day DESC,posts.id DESC LIMIT 10";
          postParams = [owner];
        } else {
          postQuery =
            postSelect +
            "posts.class_id=$1 AND posts.hidden=FALSE AND (posts.target IS NULL OR posts.target=$2) AND posts.day >= $3 AND posts.day <= $4 ORDER BY posts.pinned DESC,posts.day DESC,posts.id DESC";
          postParams = [owner, user.id, firstRecentDay, lastRecentDay];
        }
        const { rows: posts } = hasPermission("posts.view")
          ? await db.query(postQuery, postParams)
          : { rows: [] };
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
          if (admin) {
            classes = (
              await db.query(
                "SELECT classes.id,classes.name,classes.archived,classes.teacher AS teacher_id,teacher.name AS teacher_name,FALSE AS shared FROM classes LEFT JOIN users teacher ON teacher.id=classes.teacher ORDER BY classes.archived,classes.name",
              )
            ).rows;
          } else {
            const { rows: ownedClasses } = await db.query(
              "SELECT classes.id,classes.name,classes.archived,classes.teacher AS teacher_id,teacher.name AS teacher_name,FALSE AS shared FROM classes LEFT JOIN users teacher ON teacher.id=classes.teacher WHERE classes.teacher=$1",
              [user.id],
            );
            const { rows: sharedClasses } = await db.query(
              "SELECT classes.id,classes.name,classes.archived,classes.teacher AS teacher_id,teacher.name AS teacher_name,TRUE AS shared FROM classes LEFT JOIN users teacher ON teacher.id=classes.teacher JOIN class_collaborators ON class_collaborators.class_id=classes.id WHERE class_collaborators.teacher_id=$1",
              [user.id],
            );
            classes = [...ownedClasses, ...sharedClasses].sort(
              (left, right) =>
                Number(left.archived) - Number(right.archived) ||
                left.name.localeCompare(right.name, "vi"),
            );
          }
        }
        const collaborators = canManageClass
          ? (
              await db.query(
                "SELECT u.id,u.login,u.name FROM class_collaborators cc JOIN users u ON u.id=cc.teacher_id WHERE cc.class_id=$1 ORDER BY u.name",
                [owner],
              )
            ).rows
          : [];
        const { rows: subjects } = hasPermission("subjects.manage") ||
          hasPermission("grades.create") || canManageTimetable
          ? await db.query("SELECT id,name FROM subjects WHERE class_id=$1 ORDER BY name", [owner])
          : { rows: [] };
        const { rows: timetable } = hasPermission("timetable.view") || canManageTimetable
          ? await db.query(
              "SELECT timetable.id,timetable.weekday,timetable.period,timetable.subject_id,COALESCE(subjects.name,timetable.subject) AS subject,timetable.start_time,timetable.end_time,timetable.responsible_teacher FROM class_timetable timetable LEFT JOIN subjects ON subjects.id=timetable.subject_id AND subjects.class_id=timetable.class_id WHERE timetable.class_id=$1 ORDER BY timetable.weekday,timetable.period",
              [owner],
            )
          : { rows: [] };
        const { rows: timetableTeachers } = canManageTimetable
          ? await db.query(
                "SELECT users.name FROM classes JOIN users ON users.id=classes.teacher WHERE classes.id=$1 UNION SELECT users.name FROM class_collaborators JOIN users ON users.id=class_collaborators.teacher_id WHERE class_collaborators.class_id=$1 ORDER BY name",
              [owner],
            )
          : { rows: [] };
        const room = classInfo?.name || "";
        const { rows: teachers } = admin
          ? await db.query("SELECT id,name FROM users WHERE account_type='teacher' AND login IS NOT NULL ORDER BY name")
          : { rows: [] };
        let rolePermissions = {};
        if (admin) {
          const { rows: configuredRoles } = await db.query(
            "SELECT role,permissions FROM role_permissions ORDER BY role",
          );
          rolePermissions = Object.fromEntries(
            configuredRoles.map((entry) => [entry.role, JSON.parse(entry.permissions)]),
          );
        }
        const { rows: adminUsers } = admin
          ? await db.query(
              "SELECT users.id,users.login,users.name,users.account_type,users.account_locked,users.failed_login_attempts,users.must_change_password,user_class.name AS owner_name FROM users LEFT JOIN classes user_class ON user_class.id=users.class_id WHERE users.id<>$1 AND users.login IS NOT NULL ORDER BY users.account_type,users.name,users.login",
              [user.id],
            )
          : { rows: [] };
        return send({
          userId: user.id,
          adminUsers,
          teacher,
          role,
          collaborator,
          canManageClass,
          canViewStudents,
          canManageStudents,
          canManageSubjects,
          canViewTimetable: hasPermission("timetable.view") || canManageTimetable,
          canManageTimetable,
          canViewPosts: hasPermission("posts.view"),
          canCreatePosts,
          canManagePosts,
          canManageClassSettings: hasPermission("class.manage") && (canManageClass || admin),
          canViewContacts,
          permissions,
          rolePermissions,
          archived,
          publicKey,
          owner,
          classes,
          teachers,
          collaborators,
          subjects,
          timetable,
          timetableTeachers,
          name: user.name,
          parentName: user.parent_name,
          phone: user.phone,
          email: user.email,
          room,
          students,
          posts,
        });
      } else if (action === "password" || action === "reset") {
        check(
          valid(body.pass, 128) && body.pass.length >= 6 && body.pass === body.repeat,
          "Mật khẩu mới cần từ 6 đến 128 ký tự và nhập lại chính xác",
        );
        if (action === "reset")
          permit(canManageStudents && !archived && (await child(body.id)));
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
        permit(canManageStudents && !archived);
        check(valid(body.login, 50) && valid(body.name) && !body.login.match(/\s/));
        check(body.groupName == null || body.groupName === "" || valid(body.groupName, 80));
        const { rows: existing } = await db.query(
          "SELECT id FROM users WHERE login=$1",
          [body.login],
        );
        check(!existing.length, "Tên đăng nhập đã tồn tại");
        await db.query(
        "INSERT INTO users(login,name,class_id,account_type,group_name,salt,hash,must_change_password) VALUES($1,$2,$3,'family',$4,$5,$6,TRUE)",
          [body.login, body.name, owner, body.groupName || null, ...password(DEFAULT_PASSWORD)],
        );
      } else if (action === "studentVisibility") {
        permit(canManageStudents && !archived);
        check(Number.isInteger(body.id) && typeof body.hidden === "boolean");
        permit(await child(body.id));
        await db.query("UPDATE users SET hidden=$1 WHERE id=$2", [
          body.hidden,
          body.id,
        ]);
      } else if (action === "studentsVisibility" || action === "studentsReset") {
        permit(canManageStudents && !archived);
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
            `SELECT id FROM users WHERE class_id=$1 AND id IN (${placeholders})`,
            [owner, ...ids],
          );
          check(
            students.length === ids.length,
            "Một hoặc nhiều học sinh không thuộc lớp đang chọn",
            404,
          );
          if (action === "studentsVisibility") {
            await client.query(
              `UPDATE users SET hidden=$1 WHERE class_id=$2 AND id IN (${ids.map((_, index) => `$${index + 3}`).join(",")})`,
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
      } else if (action === "studentsGroup") {
        permit(canManageStudents && !archived);
        const ids = studentIds(body.ids);
        check(body.groupName == null || body.groupName === "" || valid(body.groupName, 80));
        const placeholders = ids.map((_, index) => `$${index + 2}`).join(",");
        const { rows: students } = await db.query(
          `SELECT id FROM users WHERE class_id=$1 AND id IN (${placeholders})`,
          [owner, ...ids],
        );
        check(students.length === ids.length, "Có học sinh không thuộc lớp này", 404);
        await db.query(
          `UPDATE users SET group_name=$1 WHERE class_id=$2 AND id IN (${ids.map((_, index) => `$${index + 3}`).join(",")})`,
          [body.groupName || null, owner, ...ids],
        );
        return send({ updated: ids.length });
      } else if (action === "parentName") {
        permit(role === "family");
        check(valid(body.name, 100));
        await db.query("UPDATE users SET parent_name=$1 WHERE id=$2", [
          body.name.trim(),
          user.id,
        ]);
      } else if (action === "room") {
        permit(canManageClass && !archived);
        check(valid(body.name, 100));
        const result = admin
          ? await db.query("UPDATE classes SET name=$1 WHERE id=$2", [body.name.trim(), owner])
          : await db.query("UPDATE classes SET name=$1 WHERE id=$2 AND teacher=$3", [body.name.trim(), owner, user.id]);
        check(result.rowCount, "Không tìm thấy lớp", 404);
      } else if (action === "addSubject") {
        permit(canManageSubjects && !archived);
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
        permit(canManageSubjects && !archived);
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
        permit(canManageTimetable && !archived);
        const startTime = body.startTime || null;
        const endTime = body.endTime || null;
        const responsibleTeacher = body.responsibleTeacher?.trim() || null;
        check(
          Number.isInteger(body.weekday) && body.weekday >= 1 && body.weekday <= 7 &&
            Number.isInteger(body.period) && body.period >= 1 && body.period <= 12 &&
            Number.isInteger(body.subjectId) && body.subjectId > 0 &&
            (startTime === null || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(startTime)) &&
            (endTime === null || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(endTime)) &&
            (!startTime || !endTime || startTime < endTime) &&
            (responsibleTeacher === null || valid(responsibleTeacher, 100)),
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
              "UPDATE class_timetable SET weekday=$1,period=$2,subject_id=$3,subject=$4,start_time=$5,end_time=$6,responsible_teacher=$7 WHERE id=$8 AND class_id=$9 RETURNING id,weekday,period,subject_id,subject,start_time,end_time,responsible_teacher",
              [body.weekday, body.period, subject.id, subject.name, startTime, endTime, responsibleTeacher, body.id, owner],
            );
            check(updated.length, "Không tìm thấy tiết học", 404);
            return send(updated[0]);
          }
          const { rows: created } = await db.query(
            "INSERT INTO class_timetable(class_id,weekday,period,subject_id,subject,start_time,end_time,responsible_teacher) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,weekday,period,subject_id,subject,start_time,end_time,responsible_teacher",
            [owner, body.weekday, body.period, subject.id, subject.name, startTime, endTime, responsibleTeacher],
          );
          return send(created[0]);
        } catch (error) {
          if (error.code === "23505")
            check(false, "Tiết này đã có môn học trong thời khóa biểu", 409);
          throw error;
        }
      } else if (action === "scheduleDelete") {
        permit(canManageTimetable && !archived);
        check(Number.isInteger(body.id));
        const { rowCount } = await db.query(
          "DELETE FROM class_timetable WHERE id=$1 AND class_id=$2",
          [body.id, owner],
        );
        check(rowCount, "Không tìm thấy tiết học", 404);
      } else if (action === "publish") {
        permit(canCreatePosts);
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
              : canViewStudents && await child(body.target),
          );
        if (body.kind === "Điểm") {
          permit(hasPermission("grades.create") && canViewStudents);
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
        permit(canManagePosts);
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
            (canManagePosts ||
              (collaborator &&
                !post.hidden &&
                post.target === null &&
                ["Thông báo", "Nhắc học tập"].includes(post.kind)) ||
              (!post.hidden && isRecentDay(post.day) && (post.target === null || post.target === user.id))),
        );
        if (action === "download") {
          permit(hasPermission("posts.view"));
          const file = (
            await db.query("SELECT data FROM posts WHERE id=$1", [body.id])
          ).rows[0];
          check(file.data);
          res.setHeader("Content-Type", "application/octet-stream");
          return res.end(file.data);
        }
        if (action === "read") {
          permit(!teacher && hasPermission("posts.view"));
          await db.query("INSERT INTO reads VALUES($1,$2) ON CONFLICT DO NOTHING", [
            body.id,
            user.id,
          ]);
        } else {
          permit(canManagePosts);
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
    if (process.argv[2] === "admin") {
      await initializeDatabase(db);
      await addAdmin(db, process.argv[3], process.argv[4]);
      console.log("Đã tạo tài khoản quản trị.");
      return;
    }
    const server = await createApp(db);
    const port = Number(process.env.PORT || 3000);
    const host = process.env.HOST || "0.0.0.0";
    server.listen(port, host, () =>
      console.log("http://127.0.0.1:" + server.address().port),
    );
  } finally {
    if (["teacher", "admin"].includes(process.argv[2])) await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
