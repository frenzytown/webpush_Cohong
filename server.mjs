import { createServer } from "node:http";
import {
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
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
const temporaryPassword = () => randomBytes(24).toString("base64url");
const BULK_RESET_PASSWORD = "123456aA@";
const MAX_API_BODY_BYTES = 15 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const SESSION_DURATION_MS = 4 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 60000;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS_PER_WINDOW = 12;
const MAX_TRACKED_LOGIN_ADDRESSES = 10000;
const LOGIN_FAILURE_MESSAGE = "Sai tài khoản hoặc mật khẩu";
let lastPostTimestamp = 0;
let lastClassTimestamp = 0;
const nextPostTimestamp = () => {
  lastPostTimestamp = Math.max(Date.now(), lastPostTimestamp + 1);
  return new Date(lastPostTimestamp).toISOString();
};
const nextClassTimestamp = () => {
  lastClassTimestamp = Math.max(Date.now(), lastClassTimestamp + 1);
  return new Date(lastClassTimestamp).toISOString();
};
const isUuid = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

function check(ok, message = "Dữ liệu không hợp lệ", status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

function valid(value, maxLength = 100) {
  return typeof value === "string" && value.trim() && value.length <= maxLength;
}

function validUpload(data, filename) {
  if (!Buffer.isBuffer(data) || !data.length || data.length > MAX_UPLOAD_BYTES || !valid(filename, 200))
    return false;
  const extension = filename.split(".").pop().toLowerCase();
  const startsWith = (...bytes) =>
    data.length >= bytes.length && bytes.every((byte, index) => data[index] === byte);
  if (extension === "pdf") return data.subarray(0, 5).toString() === "%PDF-";
  if (extension === "png") return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (extension === "jpg" || extension === "jpeg") return startsWith(0xff, 0xd8, 0xff);
  if (extension === "docx" || extension === "xlsx") return startsWith(0x50, 0x4b, 0x03, 0x04);
  if (extension === "doc" || extension === "xls")
    return startsWith(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
  return false;
}

function imageDataUrl(value) {
  const match = typeof value === "string" && /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return null;
  const data = Buffer.from(match[2], "base64");
  const validSignature = match[1] === "png"
    ? validUpload(data, "image.png")
    : validUpload(data, "image.jpg");
  return validSignature ? data : null;
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function normalizePhone(value) {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    !/^[+\d\s().-]+$/.test(String(value).trim())
  )
    return null;
  const digits = String(value).replace(/\D/g, "");
  if (/^84\d{9}$/.test(digits)) return `0${digits.slice(2)}`;
  if (/^\d{9}$/.test(digits)) return `0${digits}`;
  return /^0\d{9}$/.test(digits) ? digits : null;
}

async function getExistingPhones(db) {
  const { rows } = await db.query("SELECT login,phone FROM users");
  return new Set(
    rows.flatMap(({ login, phone }) => [login, phone].map(normalizePhone).filter(Boolean)),
  );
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
      value.every(isUuid) &&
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

export async function addTeacher(db, login, name, pass = temporaryPassword()) {
  check(valid(login, 50) && valid(name) && !login.match(/\s/));
  const existing = await db.query("SELECT id FROM users WHERE login=$1", [login]);
  check(!existing.rowCount, "Tên đăng nhập đã tồn tại");
  const id = randomUUID();
  const { rows } = await db.query(
    "INSERT INTO users(id,login,name,account_type,salt,hash,must_change_password) VALUES($1,$2,$3,'teacher',$4,$5,TRUE) RETURNING id",
    [id, login, name, ...password(pass)],
  );
  await db.query(
    "INSERT INTO classes(id,name,teacher,created_at) VALUES($1,$2,$3,$4)",
    [randomUUID(), name, rows[0].id, nextClassTimestamp()],
  );
  return pass;
}

export async function addAdmin(db, login, name, pass = temporaryPassword()) {
  check(valid(login, 50) && valid(name) && !login.match(/\s/));
  const existing = await db.query("SELECT id FROM users WHERE login=$1", [login]);
  check(!existing.rowCount, "Tên đăng nhập đã tồn tại");
  const id = randomUUID();
  const { rows } = await db.query(
    "INSERT INTO users(id,login,name,account_type,salt,hash,must_change_password) VALUES($1,$2,$3,'admin',$4,$5,TRUE) RETURNING id",
    [id, login, name, ...password(pass)],
  );
  return pass;
}

export async function createApp(db, env = process.env) {
  await initializeDatabase(db);
  const { notify, publicKey } = await features(db, env);
  const attempts = new Map();
  let lastAttemptSweep = 0;
  const port = Number(env.PORT || 3000);
  const assetDefinitions = {
    "/": ["index.html", "text/html; charset=utf-8", true],
    "/huong-dan-cai-dat": ["install.html", "text/html; charset=utf-8", true],
    "/app.js": ["app.js", "text/javascript; charset=utf-8", true],
    "/sw.js": ["sw.js", "text/javascript; charset=utf-8", true],
    "/styles.css": ["styles.css", "text/css; charset=utf-8", true],
    "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json", true],
    "/icon.png": ["icon.png", "image/png", false],
    "/icon192.png": ["icon192.png", "image/png", false],
  };
  const staticAssets = new Map(
    Object.entries(assetDefinitions).map(([url, [file, contentType, compress]]) => {
      const body = readFileSync(file);
      const gzipBody = compress ? gzipSync(body) : null;
      const etag = (value) => `"${createHash("sha256").update(value).digest("base64url")}"`;
      return [url, { body, gzipBody, contentType, etag: etag(body), gzipEtag: gzipBody && etag(gzipBody) }];
    }),
  );
  const loginAddress = (ip, login) =>
    `${ip || "unknown"}\0${typeof login === "string" ? login.trim().toLowerCase().slice(0, 100) : "invalid"}`;

  const recordLoginAttempt = (ip, login, now) => {
    if (now - lastAttemptSweep >= LOGIN_WINDOW_MS) {
      for (const [address, entry] of attempts)
        if (now - entry.startedAt >= LOGIN_WINDOW_MS) attempts.delete(address);
      lastAttemptSweep = now;
    }
    const address = loginAddress(ip, login);
    let entry = attempts.get(address);
    if (!entry || now - entry.startedAt >= LOGIN_WINDOW_MS)
      entry = { startedAt: now, count: 0 };
    check(entry.count < MAX_LOGIN_ATTEMPTS_PER_WINDOW, "Thử lại sau một phút", 429);
    entry.count++;
    if (!attempts.has(address) && attempts.size >= MAX_TRACKED_LOGIN_ADDRESSES)
      attempts.delete(attempts.keys().next().value);
    attempts.set(address, entry);
  };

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
      if (req.method === "GET" && staticAssets.has(req.url)) {
        const asset = staticAssets.get(req.url);
        const acceptsGzip = Boolean(asset.gzipBody) &&
          (req.headers["accept-encoding"] || "").split(",").some((encoding) => {
            const [name, ...parameters] = encoding.trim().toLowerCase().split(";");
            return name === "gzip" && !parameters.some((parameter) => /^q=0(?:\.0*)?$/.test(parameter.trim()));
          });
        const body = acceptsGzip ? asset.gzipBody : asset.body;
        const etag = acceptsGzip ? asset.gzipEtag : asset.etag;
        res.setHeader("Content-Type", asset.contentType);
        res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
        res.setHeader("ETag", etag);
        res.setHeader("Vary", "Accept-Encoding");
        if ((req.headers["if-none-match"] || "").split(",").map((value) => value.trim()).includes(etag)) {
          res.statusCode = 304;
          return res.end();
        }
        if (acceptsGzip) res.setHeader("Content-Encoding", "gzip");
        return res.end(body);
      }
      res.setHeader("Content-Type", "application/json");
      check(
        req.method === "POST" &&
          req.url === "/api" &&
          req.headers["content-type"] === "application/json",
        "Yêu cầu không hợp lệ",
        403,
      );
      const contentLength = req.headers["content-length"];
      check(
        contentLength === undefined ||
          (/^\d+$/.test(contentLength) && Number(contentLength) <= MAX_API_BODY_BYTES),
        "Yêu cầu quá lớn",
        413,
      );
      const chunks = [];
      let rawBytes = 0;
      for await (const part of req) {
        const chunk = Buffer.from(part);
        rawBytes += chunk.length;
        check(rawBytes <= MAX_API_BODY_BYTES, "Yêu cầu quá lớn", 413);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      check(body && typeof body === "object" && !Array.isArray(body));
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
            (value ? SESSION_DURATION_MS / 1000 : 0) +
            (env.ORIGIN?.startsWith("https:") ? "; Secure" : ""),
        );

      if (action === "login") {
        const ip = req.socket.remoteAddress;
        recordLoginAttempt(ip, body.login, now);
        check(valid(body.login) && valid(body.pass, 128));
        const { rows: users } = await db.query("SELECT * FROM users WHERE login=$1", [
          body.login,
        ]);
        const user = users[0];
        check(user, LOGIN_FAILURE_MESSAGE, 401);
        check(!user.account_locked, LOGIN_FAILURE_MESSAGE, 401);
        if (
          user.login_locked_until &&
          new Date(user.login_locked_until).getTime() > now
        )
          check(false, LOGIN_FAILURE_MESSAGE, 401);
        if (
          user.login_locked_until &&
          new Date(user.login_locked_until).getTime() <= now
        ) {
          await db.query(
            "UPDATE users SET failed_login_attempts=0,login_locked_until=NULL WHERE id=$1 AND login_locked_until<=$2 AND account_locked=FALSE",
            [user.id, new Date(now)],
          );
        }
        if (!verifyPassword(body.pass, user.salt, user.hash)) {
          const { rows: updated } = await db.query(
            "UPDATE users SET failed_login_attempts=failed_login_attempts+1,login_locked_until=CASE WHEN failed_login_attempts+1 >= 6 THEN $2 ELSE NULL END WHERE id=$1 AND account_locked=FALSE RETURNING failed_login_attempts,login_locked_until",
            [user.id, new Date(now + LOGIN_LOCK_MS)],
          );
          check(
            updated[0],
            LOGIN_FAILURE_MESSAGE,
            401,
          );
          check(false, LOGIN_FAILURE_MESSAGE, 401);
        }
        const { rows: activeUsers } = await db.query(
          "UPDATE users SET failed_login_attempts=0,login_locked_until=NULL WHERE id=$1 AND account_locked=FALSE RETURNING id",
          [user.id],
        );
        check(
          activeUsers.length,
          LOGIN_FAILURE_MESSAGE,
          401,
        );
        attempts.delete(loginAddress(ip, body.login));
        const sessionToken = token();
        await db.query("DELETE FROM sessions WHERE expires<=$1 OR token=$2", [
          now,
          key,
        ]);
        await db.query("INSERT INTO sessions(token,uid,expires) VALUES($1,$2,$3)", [
          digest(sessionToken),
          user.id,
          now + SESSION_DURATION_MS,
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
      if (body.classId != null) check(isUuid(body.classId), "Mã lớp không hợp lệ");
      if (teacher) {
        if (admin) {
          if (body.classId != null) owner = body.classId;
          else {
            const firstClass = await db.query("SELECT id FROM classes ORDER BY created_at,id LIMIT 1");
            owner = firstClass.rows[0]?.id ?? null;
          }
        } else if (body.classId != null) owner = body.classId;
        else {
          const firstClass = await db.query(
            "SELECT id FROM classes WHERE teacher=$1 ORDER BY created_at,id LIMIT 1",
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
      let canManageClass = admin;
      let archived = false;
      if (role === "teacher") {
        canManageClass = classInfo.teacher === user.id;
        permit(canManageClass);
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
      const canAccessClass = admin || canManageClass || user.class_id === owner;
      const canManageTimetable =
        (admin || (role === "teacher" && canManageClass) || role === "committee") &&
        canAccessClass && hasPermission("timetable.manage");
      const canViewStudents = canAccessClass && hasPermission("students.view");
      const canManageStudents = canAccessClass && hasPermission("students.manage");
      const canManageSubjects = canAccessClass && hasPermission("subjects.manage");
      const canCreatePosts = canAccessClass && hasPermission("posts.create") && !archived;
      const canManagePosts = canAccessClass && hasPermission("posts.manage") && !archived;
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
        const initialPassword = await addTeacher(db, body.login, body.name);
        return send({ initialPassword });
      } else if (action === "adminUserLock") {
        permit(admin);
        check(
          isUuid(body.id) && body.id !== user.id,
          "Không thể quản lý chính tài khoản đang đăng nhập",
        );
        check(typeof body.locked === "boolean");
        check(
          (await db.query("SELECT id FROM users WHERE id=$1", [body.id])).rowCount,
          "Không tìm thấy tài khoản",
          404,
        );
        await db.query(
          "UPDATE users SET account_locked=$1,failed_login_attempts=CASE WHEN $1 THEN failed_login_attempts ELSE 0 END,login_locked_until=CASE WHEN $1 THEN login_locked_until ELSE NULL END WHERE id=$2",
          [body.locked, body.id],
        );
        if (body.locked)
          await db.query("DELETE FROM sessions WHERE uid=$1", [body.id]);
        return send({});
      } else if (action === "adminUserKick") {
        permit(admin);
        check(
          isUuid(body.id) && body.id !== user.id,
          "Không thể đăng xuất chính tài khoản đang đăng nhập",
        );
        const { rows: targetUsers } = await db.query(
          "SELECT id FROM users WHERE id=$1",
          [body.id],
        );
        check(targetUsers.length, "Không tìm thấy tài khoản", 404);
        const { rowCount } = await db.query("DELETE FROM sessions WHERE uid=$1", [body.id]);
        return send({ revoked: rowCount });
      } else if (action === "adminResetUserPassword") {
        permit(admin);
        check(
          isUuid(body.id) && body.id !== user.id,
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
          "UPDATE users SET salt=$1,hash=$2,must_change_password=TRUE,failed_login_attempts=0,account_locked=FALSE,login_locked_until=NULL WHERE id=$3",
          [...password(body.pass), body.id],
        );
        await db.query("DELETE FROM sessions WHERE uid=$1", [body.id]);
        return send({});
      } else if (action === "createCommittee") {
        permit(admin);
        const classId = body.classId;
        check(isUuid(classId) && valid(body.login, 50) && !body.login.match(/\s/) && valid(body.name));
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
        const initialPassword = temporaryPassword();
        await db.query(
          "INSERT INTO users(id,login,name,class_id,account_type,phone,email,salt,hash,must_change_password) VALUES($1,$2,$3,$4,'committee',$5,$6,$7,$8,TRUE)",
          [randomUUID(), body.login, body.name, classId, body.phone || null, body.email || null, ...password(initialPassword)],
        );
        return send({ initialPassword });
      } else if (action === "profile") {
        if (body.studentName !== undefined) permit(role === "family");
        check(
          (body.name === undefined || valid(body.name, 100)) &&
            (body.studentName === undefined || valid(body.studentName, 100)) &&
            (body.phone == null || body.phone === "" ||
            (typeof body.phone === "string" && body.phone.length <= 30 && /^[+\d\s().-]+$/.test(body.phone))) &&
            (body.email == null || body.email === "" ||
              (typeof body.email === "string" && body.email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email))),
          "Tên, số điện thoại hoặc email không hợp lệ",
        );
        if (role === "family") {
          const updates = [];
          const values = [];
          if (body.studentName !== undefined) {
            values.push(body.studentName.trim());
            updates.push(`name=$${values.length}`);
          }
          if (body.name !== undefined) {
            values.push(body.name.trim());
            updates.push(`parent_name=$${values.length}`);
          }
          values.push(body.phone || null);
          updates.push(`phone=$${values.length}`);
          values.push(body.email || null);
          updates.push(`email=$${values.length}`);
          values.push(user.id);
          await db.query(`UPDATE users SET ${updates.join(",")} WHERE id=$${values.length}`, values);
        } else if (body.name === undefined) {
          await db.query("UPDATE users SET phone=$1,email=$2 WHERE id=$3", [body.phone || null, body.email || null, user.id]);
        } else {
          const nameColumn = role === "family" ? "parent_name" : "name";
          await db.query(
            `UPDATE users SET ${nameColumn}=$1,phone=$2,email=$3 WHERE id=$4`,
            [body.name.trim(), body.phone || null, body.email || null, user.id],
          );
        }
        return send({});
      }

      if (action === "archiveClass" || action === "restoreClass") {
        permit((admin || canManageClass) && hasPermission("class.manage"));
        check(isUuid(body.id));
        const result = admin
          ? await db.query("UPDATE classes SET archived=$1 WHERE id=$2", [action === "archiveClass", body.id])
          : await db.query("UPDATE classes SET archived=$1 WHERE id=$2 AND teacher=$3", [action === "archiveClass", body.id, user.id]);
        const { rowCount } = result;
        check(rowCount, "Không tìm thấy lớp", 404);
        return send({});
      } else if (action === "renameClass") {
        permit((admin || canManageClass) && hasPermission("class.manage") && !archived);
        check(isUuid(body.id) && valid(body.name, 100));
        const result = admin
          ? await db.query("UPDATE classes SET name=$1 WHERE id=$2", [body.name.trim(), body.id])
          : await db.query("UPDATE classes SET name=$1 WHERE id=$2 AND teacher=$3", [body.name.trim(), body.id, user.id]);
        check(result.rowCount, "Không tìm thấy lớp hoặc bạn không phụ trách lớp này", 404);
        return send({});
      } else if (action === "assignClassTeacher") {
        permit(admin && hasPermission("class.manage"));
        check(isUuid(body.id) && isUuid(body.teacherId));
        check(
          (await db.query("SELECT id FROM users WHERE account_type='teacher' AND login IS NOT NULL")).rows.some(
            (teacher) => teacher.id === body.teacherId,
          ),
          "Không tìm thấy tài khoản giáo viên",
          404,
        );
        const result = await db.query("UPDATE classes SET teacher=$1 WHERE id=$2", [body.teacherId, body.id]);
        check(result.rowCount, "Không tìm thấy lớp", 404);
        return send({});
      } else if (action === "createClass") {
        permit((admin || canManageClass) && hasPermission("class.manage") && !archived);
        check(valid(body.name, 100));
        const teacherId = admin ? body.teacherId : user.id;
        check(isUuid(teacherId), "Chọn giáo viên phụ trách");
        check(
          (await db.query("SELECT id FROM users WHERE account_type='teacher' AND login IS NOT NULL")).rows.some(
            (teacher) => teacher.id === teacherId,
          ),
          "Không tìm thấy tài khoản giáo viên",
          404,
        );
        const { rows: created } = await db.query(
          "INSERT INTO classes(id,name,teacher,created_at) VALUES($1,$2,$3,$4) RETURNING id",
          [randomUUID(), body.name.trim(), teacherId, nextClassTimestamp()],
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
        check(imageDataUrl(body.file), "Ảnh không đúng định dạng hoặc vượt quá 5 MiB");
        check(
          env.OPENAI_API_KEY && env.OPENAI_ALLOW_IMAGE_UPLOAD === "true",
          "OCR bị tắt. Chỉ quản trị viên hệ thống mới nên bật OPENAI_ALLOW_IMAGE_UPLOAD sau khi đánh giá quyền chia sẻ ảnh.",
          503,
        );
        const text = await recognize(body.file);
        check(text, "Không đọc được ảnh. Kiểm tra cấu hình AI.");
        return send({ text });
      } else if (action === "import") {
        permit(canManageStudents && !archived);
        if (body.file) {
          const workbook = Buffer.from(body.file, "base64");
          check(validUpload(workbook, body.filename), "Tệp Excel không đúng định dạng hoặc vượt quá 5 MiB");
        }
        const list = await rows(body);
        if (/^(stt|họ tên|họ và tên|tên(?: học sinh)?)/i.test(list[0]?.[0])) list.shift();
        check(list.length && list.length <= 60, "Nhập từ 1 đến 60 học sinh");
        const accounts = [];
        let skipped = 0;
        const client = await db.connect();
        try {
          await client.query("BEGIN");
          const usedPhones = await getExistingPhones(client);
          const students = [];
          for (const row of list) {
            const [rawName, rawPhone] =
              row.length >= 3 && /^\d+$/.test(row[0]) ? row.slice(1) : row;
            const name = String(rawName ?? "").trim();
            check(valid(name), "Họ tên học sinh không hợp lệ");
            const login = normalizePhone(rawPhone);
            check(login, "Số điện thoại không hợp lệ: " + String(rawPhone ?? "").trim());
            if (usedPhones.has(login)) {
              skipped++;
              continue;
            }
            usedPhones.add(login);
            students.push({ name, login });
          }
          for (const { name, login } of students) {
            const pass = temporaryPassword();
            await client.query(
              "INSERT INTO users(id,login,name,class_id,account_type,salt,hash,must_change_password) VALUES($1,$2,$3,$4,'family',$5,$6,TRUE)",
              [randomUUID(), login, name, owner, ...password(pass)],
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
        return send({ accounts, skipped });
      } else if (action === "logout") {
        await db.query("DELETE FROM sessions WHERE token=$1", [key]);
        cookie("");
      } else if (action === "state") {
        const [firstRecentDay, lastRecentDay] = recentDayBounds();
        const activeSessions = teacher
          ? await db.query("SELECT DISTINCT uid FROM sessions WHERE expires>$1", [now])
          : { rows: [] };
        const activeUserIds = new Set(activeSessions.rows.map(({ uid }) => uid));
        const students = canViewStudents
          ? (
              await db.query(
                `SELECT id,name,login,parent_name,hidden,account_type,${canViewContacts ? "phone,email" : "NULL::text AS phone,NULL::text AS email"} FROM users WHERE class_id=$1 ORDER BY name`,
                [owner],
              )
            ).rows.map((student) => ({
              ...student,
              is_logged_in: activeUserIds.has(student.id),
            }))
          : [];
        const activeStudentCount = students.filter(
          (student) => (student.account_type || "family") === "family" && !student.hidden,
        ).length;
        const postSelect =
          "SELECT posts.id,posts.target,posts.kind,posts.day,posts.due_day,posts.body,posts.score,posts.pinned,posts.hidden,posts.filename,posts.subject_id,posts.author AS author_id,subjects.name AS subject_name,author.name AS author_name FROM posts LEFT JOIN subjects ON subjects.id=posts.subject_id LEFT JOIN users author ON author.id=posts.author WHERE ";
        let postQuery;
        let postParams;
        if (canManageClass) {
          postQuery =
            postSelect +
            "posts.class_id=$1 ORDER BY posts.pinned DESC,posts.day DESC,posts.created_at DESC,posts.id DESC LIMIT 10";
          postParams = [owner];
        } else {
          postQuery =
            postSelect +
            "posts.class_id=$1 AND posts.hidden=FALSE AND (posts.target IS NULL OR posts.target=$2) AND posts.day >= $3 AND posts.day <= $4 ORDER BY posts.pinned DESC,posts.day DESC,posts.created_at DESC,posts.id DESC";
          postParams = [owner, user.id, firstRecentDay, lastRecentDay];
        }
        const { rows: postRows } = hasPermission("posts.view")
          ? await db.query(postQuery, postParams)
          : { rows: [] };
        const posts = postRows.map((post) => ({
          ...post,
          due_day:
            post.due_day == null
              ? null
              : post.due_day instanceof Date
                ? post.due_day.toISOString().slice(0, 10)
                : String(post.due_day).slice(0, 10),
        }));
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
          if (post.kind === "Bình chọn") {
            post.vote_counts = { agree: 0, decline: 0, other: 0 };
            const { rows: voteCounts } = await db.query(
              "SELECT choice,COUNT(*) AS count FROM poll_votes WHERE post=$1 GROUP BY choice",
              [post.id],
            );
            for (const vote of voteCounts) post.vote_counts[vote.choice] = Number(vote.count);
            const { rows: [myVote] } = await db.query(
              "SELECT choice,opinion FROM poll_votes WHERE post=$1 AND uid=$2",
              [post.id, user.id],
            );
            post.my_vote = myVote?.choice || null;
            post.my_opinion = myVote?.opinion || "";
            post.voting_open = !archived && !post.hidden && isRecentDay(post.day);
            if (canManagePosts || post.author_id === user.id) {
              const { rows: voteResponses } = await db.query(
                "SELECT users.name,users.parent_name,votes.choice,votes.opinion FROM poll_votes votes JOIN users ON users.id=votes.uid WHERE votes.post=$1 ORDER BY users.name",
                [post.id],
              );
              post.vote_responses = voteResponses.map((vote) => ({
                ...vote,
                name: vote.parent_name || vote.name,
              }));
            }
          }
          delete post.author_id;
        }
        let classes = [];
        if (teacher) {
          if (admin) {
            classes = (
              await db.query(
                "SELECT classes.id,classes.name,classes.archived,classes.teacher AS teacher_id,teacher.name AS teacher_name FROM classes LEFT JOIN users teacher ON teacher.id=classes.teacher ORDER BY classes.archived,classes.name",
              )
            ).rows;
          } else {
            const { rows: ownedClasses } = await db.query(
              "SELECT classes.id,classes.name,classes.archived,classes.teacher AS teacher_id,teacher.name AS teacher_name FROM classes LEFT JOIN users teacher ON teacher.id=classes.teacher WHERE classes.teacher=$1",
              [user.id],
            );
            classes = ownedClasses.sort(
              (left, right) =>
                Number(left.archived) - Number(right.archived) ||
                left.name.localeCompare(right.name, "vi"),
            );
          }
        }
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
                "SELECT users.name FROM classes JOIN users ON users.id=classes.teacher WHERE classes.id=$1 ORDER BY users.name",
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
              "SELECT users.id,users.login,users.name,users.account_type,users.account_locked,users.failed_login_attempts,users.must_change_password,user_class.name AS owner_name FROM users LEFT JOIN classes user_class ON user_class.id=users.class_id WHERE users.login IS NOT NULL ORDER BY users.account_type,users.name,users.login",
            )
          : { rows: [] };
        let accountDirectory = adminUsers;
        if (role === "teacher") {
          const { rows } = await db.query(
            "SELECT users.id,users.login,users.name,users.account_type,classes.name AS class_name FROM users JOIN classes ON classes.id=users.class_id WHERE users.class_id=$1 AND users.account_type='family' ORDER BY users.name,users.login",
            [owner],
          );
          accountDirectory = rows.map((account) => ({
            ...account,
            is_logged_in: activeUserIds.has(account.id),
          }));
        } else if (role === "committee") {
          const { rows } = await db.query(
            "SELECT users.id,users.login,users.name,users.account_type,classes.name AS class_name FROM users JOIN classes ON classes.id=$1 WHERE users.login IS NOT NULL AND users.account_type<>'family' AND (users.class_id=$1 OR users.id=classes.teacher) ORDER BY users.account_type,users.name,users.login",
            [owner],
          );
          accountDirectory = rows;
        }
        return send({
          userId: user.id,
          accountDirectory,
          adminUsers: adminUsers.filter((entry) => entry.id !== user.id),
          teacher,
          role,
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
          subjects,
          timetable,
          timetableTeachers,
          name: user.name,
          parentName: user.parent_name,
          phone: user.phone,
          email: user.email,
          room,
          students,
          activeStudentCount,
          posts,
        });
      } else if (["messagesState", "messageThread", "messageSend"].includes(action)) {
        const canUseMessages =
          ["teacher", "family", "committee"].includes(role) &&
          (role === "teacher" ? classInfo.teacher === user.id : user.class_id === owner);
        permit(canUseMessages);
        if (action === "messagesState") {
          const { rows: classUsers } = await db.query(
            "SELECT id,name,parent_name,account_type,login FROM users WHERE class_id=$1 AND hidden IS NOT TRUE",
            [owner],
          );
          const classPeers = classUsers.filter(
            (peer) => peer.login != null && peer.id !== user.id && ["family", "committee"].includes(peer.account_type),
          );
          const { rows: teacherRows } = classInfo.teacher
            ? await db.query("SELECT id,name,parent_name,account_type,login FROM users WHERE id=$1", [classInfo.teacher])
            : { rows: [] };
          const teachers = teacherRows.filter(
            (peer) => peer.login != null && peer.id !== user.id && peer.account_type === "teacher",
          );
          const peers = [...teachers, ...classPeers];
          const { rows: summaries } = await db.query(
            "SELECT CASE WHEN sender=$2 THEN recipient ELSE sender END AS peer_id,SUM(CASE WHEN recipient=$2 AND read_at IS NULL THEN 1 ELSE 0 END) AS unread_count,MAX(created_at) AS latest_at FROM private_messages WHERE class_id=$1 AND (sender=$2 OR recipient=$2) GROUP BY CASE WHEN sender=$2 THEN recipient ELSE sender END",
            [owner, user.id],
          );
          const summaryByPeer = new Map(summaries.map((summary) => [summary.peer_id, summary]));
          return send({
            peers: peers.map((peer) => ({
              id: peer.id,
              name: peer.name,
              parent_name: peer.parent_name,
              account_type: peer.account_type,
              unread_count: Number(summaryByPeer.get(peer.id)?.unread_count || 0),
              latest_at: summaryByPeer.get(peer.id)?.latest_at || null,
            })),
          });
        } else {
          check(isUuid(body.recipientId) && body.recipientId !== user.id, "Người nhận không hợp lệ");
          const { rows: recipients } = await db.query(
            "SELECT id,class_id,account_type,login,hidden FROM users WHERE id=$1",
            [body.recipientId],
          );
          const recipient = recipients[0];
          const isClassPeer =
            recipient?.login != null &&
            !recipient.hidden &&
            ["family", "committee"].includes(recipient.account_type) &&
            recipient.class_id === owner;
          const isTeacherPeer =
            recipient?.login != null &&
            recipient.account_type === "teacher" &&
            recipient.id === classInfo.teacher;
          check(recipient && recipient.id !== user.id && (isClassPeer || isTeacherPeer), "Không tìm thấy người nhận trong lớp", 404);
          if (action === "messageSend") {
            check(!archived, "Lớp đã lưu trữ, không thể gửi tin nhắn", 403);
            check(valid(body.body, 2000), "Tin nhắn cần từ 1 đến 2000 ký tự");
            await db.query(
              "INSERT INTO private_messages(id,class_id,sender,recipient,body) VALUES($1,$2,$3,$4,$5)",
              [randomUUID(), owner, user.id, body.recipientId, body.body.trim()],
            );
            return send({});
          } else {
            await db.query(
              "UPDATE private_messages SET read_at=CURRENT_TIMESTAMP WHERE class_id=$1 AND sender=$2 AND recipient=$3 AND read_at IS NULL",
              [owner, body.recipientId, user.id],
            );
            const { rows: messages } = await db.query(
              "SELECT messages.id,messages.sender AS sender_id,messages.recipient AS recipient_id,messages.body,messages.created_at,messages.read_at,COALESCE(sender.parent_name,sender.name) AS sender_name FROM private_messages messages JOIN users sender ON sender.id=messages.sender WHERE messages.class_id=$1 AND ((messages.sender=$2 AND messages.recipient=$3) OR (messages.sender=$3 AND messages.recipient=$2)) ORDER BY messages.created_at DESC LIMIT 100",
              [owner, user.id, body.recipientId],
            );
            return send({ messages: messages.reverse() });
          }
        }
      } else if (["leaveState", "leaveCreate", "leaveReview"].includes(action)) {
        permit(
          role === "family"
            ? user.class_id === owner
            : role === "teacher" && classInfo.teacher === user.id,
        );
        if (action === "leaveState") {
          const { rows: requests } = role === "teacher"
            ? await db.query(
              "SELECT requests.id,requests.student_id,requests.from_day,requests.to_day,requests.reason,requests.status,requests.created_at,requests.reviewed_at,student.name AS student_name,COALESCE(requester.parent_name,requester.name) AS requester_name,reviewer.name AS reviewer_name FROM leave_requests requests JOIN users student ON student.id=requests.student_id JOIN users requester ON requester.id=requests.created_by LEFT JOIN users reviewer ON reviewer.id=requests.reviewed_by WHERE requests.class_id=$1 ORDER BY CASE WHEN requests.status='pending' THEN 0 ELSE 1 END,requests.created_at DESC LIMIT 200",
              [owner],
            )
            : await db.query(
              "SELECT id,student_id,from_day,to_day,reason,status,created_at,reviewed_at FROM leave_requests WHERE class_id=$1 AND created_by=$2 ORDER BY created_at DESC LIMIT 100",
              [owner, user.id],
            );
          return send({
            requests: requests.map((request) => ({
              ...request,
              from_day: request.from_day instanceof Date ? request.from_day.toISOString().slice(0, 10) : String(request.from_day).slice(0, 10),
              to_day: request.to_day instanceof Date ? request.to_day.toISOString().slice(0, 10) : String(request.to_day).slice(0, 10),
            })),
          });
        }
        if (action === "leaveCreate") {
          permit(role === "family" && !archived);
          check(validDate(body.fromDay) && validDate(body.toDay) && body.fromDay <= body.toDay, "Chọn khoảng ngày nghỉ hợp lệ");
          check(valid(body.reason, 500), "Lý do cần từ 1 đến 500 ký tự");
          await db.query(
            "INSERT INTO leave_requests(id,class_id,student_id,created_by,from_day,to_day,reason) VALUES($1,$2,$3,$3,$4,$5,$6)",
            [randomUUID(), owner, user.id, body.fromDay, body.toDay, body.reason.trim()],
          );
          return send({});
        }
        permit(role === "teacher");
        check(isUuid(body.id) && ["approved", "rejected"].includes(body.status), "Trạng thái xử lý không hợp lệ");
        const { rowCount } = await db.query(
          "UPDATE leave_requests SET status=$1,reviewed_by=$2,reviewed_at=CURRENT_TIMESTAMP WHERE id=$3 AND class_id=$4 AND status='pending'",
          [body.status, user.id, body.id, owner],
        );
        check(rowCount, "Đơn không còn chờ xử lý hoặc không thuộc lớp này", 409);
      } else if (action === "password" || action === "reset") {
        if (action === "reset") check(isUuid(body.id), "Mã học sinh không hợp lệ");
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
          "UPDATE users SET salt=$1,hash=$2,must_change_password=$3,failed_login_attempts=0,login_locked_until=NULL WHERE id=$4",
          [...password(body.pass), action === "reset", id],
        );
        await db.query("DELETE FROM sessions WHERE uid=$1", [id]);
      } else if (action === "student") {
        permit(canManageStudents && !archived);
        const login = normalizePhone(body.login);
        const name = typeof body.name === "string" ? body.name.trim() : body.name;
        check(login && valid(name), "Nhập họ tên và số điện thoại hợp lệ");
        check(
          !(await getExistingPhones(db)).has(login),
          "Số điện thoại đã tồn tại trong hệ thống",
          409,
        );
        const initialPassword = temporaryPassword();
        await db.query(
          "INSERT INTO users(id,login,name,class_id,account_type,salt,hash,must_change_password) VALUES($1,$2,$3,$4,'family',$5,$6,TRUE)",
          [randomUUID(), login, name, owner, ...password(initialPassword)],
        );
        return send({ initialPassword });
      } else if (action === "studentVisibility") {
        permit(canManageStudents && !archived);
        check(isUuid(body.id) && typeof body.hidden === "boolean");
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
        }
        const resetCredentials = [];
        const client = await db.connect();
        try {
          await client.query("BEGIN");
          const placeholders = ids.map((_, index) => `$${index + 2}`).join(",");
          const { rows: students } = await client.query(
            `SELECT id,login FROM users WHERE class_id=$1 AND id IN (${placeholders})`,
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
            for (const student of students) {
              await client.query(
                "UPDATE users SET salt=$1,hash=$2,must_change_password=TRUE,failed_login_attempts=0,login_locked_until=NULL WHERE id=$3",
                [...password(BULK_RESET_PASSWORD), student.id],
              );
              resetCredentials.push({ login: student.login, password: BULK_RESET_PASSWORD });
            }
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
        return send({
          updated: ids.length,
          ...(action === "studentsReset" ? { accounts: resetCredentials } : {}),
        });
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
          "INSERT INTO subjects(id,class_id,name) VALUES($1,$2,$3) RETURNING id,name",
          [randomUUID(), owner, name],
        );
        return send(created[0]);
      } else if (action === "renameSubject") {
        permit(canManageSubjects && !archived);
        check(isUuid(body.id) && valid(body.name, 80));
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
            isUuid(body.subjectId) &&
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
            check(isUuid(body.id));
            const { rows: updated } = await db.query(
              "UPDATE class_timetable SET weekday=$1,period=$2,subject_id=$3,subject=$4,start_time=$5,end_time=$6,responsible_teacher=$7 WHERE id=$8 AND class_id=$9 RETURNING id,weekday,period,subject_id,subject,start_time,end_time,responsible_teacher",
              [body.weekday, body.period, subject.id, subject.name, startTime, endTime, responsibleTeacher, body.id, owner],
            );
            check(updated.length, "Không tìm thấy tiết học", 404);
            return send(updated[0]);
          }
          const { rows: created } = await db.query(
            "INSERT INTO class_timetable(id,class_id,weekday,period,subject_id,subject,start_time,end_time,responsible_teacher) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,weekday,period,subject_id,subject,start_time,end_time,responsible_teacher",
            [randomUUID(), owner, body.weekday, body.period, subject.id, subject.name, startTime, endTime, responsibleTeacher],
          );
          return send(created[0]);
        } catch (error) {
          if (error.code === "23505")
            check(false, "Tiết này đã có môn học trong thời khóa biểu", 409);
          throw error;
        }
      } else if (action === "scheduleImport") {
        permit(canManageTimetable && !archived);
        check(
          typeof body.text === "string" &&
            !body.text.includes("\0") &&
            Buffer.byteLength(body.text, "utf8") <= MAX_UPLOAD_BYTES,
          "Chọn tệp TSV hợp lệ, dung lượng tối đa 5 MiB",
        );
        let scheduleRows = (await rows({ text: body.text }))
          .map((row) => row.map((value) => String(value ?? "").replace(/^\uFEFF/, "").trim()))
          .filter((row) => row.some(Boolean));
        if (/^(thứ|weekday|ngày)$/i.test(scheduleRows[0]?.[0] || ""))
          scheduleRows = scheduleRows.slice(1);
        check(scheduleRows.length > 0 && scheduleRows.length <= 84, "Nhập từ 1 đến 84 tiết");
        const client = await db.connect();
        let inserted = 0;
        let updated = 0;
        try {
          await client.query("BEGIN");
          const { rows: subjects } = await client.query(
            "SELECT id,name FROM subjects WHERE class_id=$1",
            [owner],
          );
          const subjectsByName = new Map(
            subjects.map((subject) => [subject.name.trim().toLocaleLowerCase("vi"), subject]),
          );
          const slots = new Set();
          const entries = scheduleRows.map((row, index) => {
            const rowNumber = index + 2;
            check(row.length <= 6, `Dòng ${rowNumber}: mẫu chỉ có 6 cột`);
            const [weekdayValue, periodValue, rawSubject, rawStart, rawEnd, rawTeacher] = row;
            check(/^\d+$/.test(weekdayValue || "") && /^\d+$/.test(periodValue || ""), `Dòng ${rowNumber}: thứ và tiết phải là số`);
            const weekday = Number(weekdayValue);
            const period = Number(periodValue);
            check(weekday >= 1 && weekday <= 7 && period >= 1 && period <= 12, `Dòng ${rowNumber}: thứ từ 1–7, tiết từ 1–12`);
            check(valid(rawSubject, 80), `Dòng ${rowNumber}: cần nhập tên môn`);
            const subject = subjectsByName.get(rawSubject.toLocaleLowerCase("vi"));
            check(subject, `Dòng ${rowNumber}: môn “${rawSubject}” chưa đăng ký cho lớp`, 400);
            const startTime = rawStart || null;
            const endTime = rawEnd || null;
            const responsibleTeacher = rawTeacher || null;
            check(
              (startTime === null || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(startTime)) &&
                (endTime === null || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(endTime)) &&
                (!startTime || !endTime || startTime < endTime) &&
                (responsibleTeacher === null || valid(responsibleTeacher, 100)),
              `Dòng ${rowNumber}: kiểm tra giờ (HH:MM) và tên giáo viên phụ trách`,
            );
            const slot = `${weekday}:${period}`;
            check(!slots.has(slot), `Dòng ${rowNumber}: trùng thứ và tiết với một dòng khác`);
            slots.add(slot);
            return { weekday, period, subject, startTime, endTime, responsibleTeacher };
          });
          const { rows: currentEntries } = await client.query(
            "SELECT id,weekday,period FROM class_timetable WHERE class_id=$1",
            [owner],
          );
          const existingBySlot = new Map(
            currentEntries.map((entry) => [`${entry.weekday}:${entry.period}`, entry.id]),
          );
          for (const entry of entries) {
            const id = existingBySlot.get(`${entry.weekday}:${entry.period}`);
            const values = [
              entry.weekday,
              entry.period,
              entry.subject.id,
              entry.subject.name,
              entry.startTime,
              entry.endTime,
              entry.responsibleTeacher,
            ];
            if (id) {
              await client.query(
                "UPDATE class_timetable SET weekday=$1,period=$2,subject_id=$3,subject=$4,start_time=$5,end_time=$6,responsible_teacher=$7 WHERE id=$8 AND class_id=$9",
                [...values, id, owner],
              );
              updated++;
            } else {
              await client.query(
                "INSERT INTO class_timetable(id,class_id,weekday,period,subject_id,subject,start_time,end_time,responsible_teacher) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
                [randomUUID(), owner, ...values],
              );
              inserted++;
            }
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        return send({ inserted, updated });
      } else if (action === "scheduleDelete") {
        permit(canManageTimetable && !archived);
        check(isUuid(body.id));
        const { rowCount } = await db.query(
          "DELETE FROM class_timetable WHERE id=$1 AND class_id=$2",
          [body.id, owner],
        );
        check(rowCount, "Không tìm thấy tiết học", 404);
      } else if (action === "publish") {
        permit(canCreatePosts);
        check(
          ["Thông báo", "Nhắc học tập", "Điểm", "Bình chọn"].includes(body.kind) &&
            /^\d{4}-\d\d-\d\d$/.test(body.day),
        );
        check(
          body.kind === "Nhắc học tập"
            ? body.dueDay == null || body.dueDay === "" || validDate(body.dueDay)
            : body.dueDay == null,
          "Hạn hoàn thành chỉ dành cho nhắc học tập và phải là ngày hợp lệ",
        );
        const dueDay = body.kind === "Nhắc học tập" && body.dueDay ? body.dueDay : null;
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
        check(body.target == null || isUuid(body.target), "Mã học sinh không hợp lệ");
        check(body.kind !== "Bình chọn" || body.target == null, "Bình chọn chỉ áp dụng cho cả lớp");
        permit(
          body.target === null
            ? body.kind !== "Điểm"
            : canViewStudents && await child(body.target),
        );
        if (body.kind === "Điểm") {
          permit(hasPermission("grades.create") && canViewStudents);
          check(isUuid(body.subjectId), "Hãy chọn môn học cho thông báo điểm");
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
          check(validUpload(data, body.filename), "Tệp không đúng định dạng hoặc vượt quá 5 MiB");
        await db.query(
          "INSERT INTO posts(id,class_id,target,kind,day,due_day,body,score,subject_id,filename,data,author,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
          [
            randomUUID(),
            owner,
            body.target,
            body.kind,
            body.day,
            dueDay,
            content,
            score,
            body.kind === "Điểm" ? body.subjectId : null,
            data ? body.filename : null,
            data,
            user.id,
            nextPostTimestamp(),
          ],
        );
        await notify(owner, body.target, `${body.kind} mới từ ${user.name}`);
      } else if (action === "pin") {
        permit(canManagePosts);
        check(isUuid(body.id) && typeof body.pinned === "boolean");
        const { rows: posts } = await db.query(
          "SELECT target,kind FROM posts WHERE id=$1 AND class_id=$2",
          [body.id, owner],
        );
        check(posts.length, "Không tìm thấy thông báo", 404);
        check(
          posts[0].target === null && ["Thông báo", "Nhắc học tập"].includes(posts[0].kind),
          "Chỉ có thể ghim thông báo chung của lớp",
        );
        await db.query("UPDATE posts SET pinned=$1 WHERE id=$2 AND class_id=$3", [
          body.pinned,
          body.id,
          owner,
        ]);
      } else if (action === "vote") {
        permit(hasPermission("posts.view") && !archived);
        check(isUuid(body.id), "Mã bình chọn không hợp lệ");
        const { rows: [post] } = await db.query(
          "SELECT target,kind,hidden,day FROM posts WHERE id=$1 AND class_id=$2",
          [body.id, owner],
        );
        permit(post);
        check(post.kind === "Bình chọn" && post.target === null, "Không tìm thấy bình chọn", 404);
        check(!post.hidden && isRecentDay(post.day), "Bình chọn đã đóng", 403);
        check(["agree", "decline", "other"].includes(body.choice), "Hãy chọn một phương án");
        const opinion = body.choice === "other" ? body.opinion : "";
        check(
          body.choice !== "other" ||
            (typeof opinion === "string" && opinion.trim().length > 0 && opinion.length <= 500),
          "Ý kiến khác phải có nội dung và tối đa 500 ký tự",
        );
        await db.query(
          "INSERT INTO poll_votes(post,uid,choice,opinion) VALUES($1,$2,$3,$4) ON CONFLICT(post,uid) DO UPDATE SET choice=EXCLUDED.choice,opinion=EXCLUDED.opinion,updated_at=CURRENT_TIMESTAMP",
          [body.id, user.id, body.choice, opinion],
        );
      } else {
        check(isUuid(body.id));
        const post = (
          await db.query("SELECT target,kind,hidden,day FROM posts WHERE id=$1 AND class_id=$2", [
            body.id,
            owner,
          ])
        ).rows[0];
        permit(
          post &&
            (canManagePosts ||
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
            check(post.kind !== "Bình chọn", "Không thể sửa nội dung bình chọn; hãy thu hồi và tạo bình chọn mới");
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
              if (post.kind === "Nhắc học tập") {
                check(
                  body.dueDay == null || body.dueDay === "" || validDate(body.dueDay),
                  "Hạn hoàn thành phải là ngày hợp lệ",
                );
                await db.query("UPDATE posts SET body=$1,due_day=$2 WHERE id=$3", [
                  body.body,
                  body.dueDay || null,
                  body.id,
                ]);
              } else {
                check(body.dueDay == null, "Chỉ nhắc học tập mới có hạn hoàn thành");
                await db.query("UPDATE posts SET body=$1 WHERE id=$2", [body.body, body.id]);
              }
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
      const initialPassword = await addTeacher(db, process.argv[3], process.argv[4]);
      console.log("Đã tạo tài khoản giáo viên.");
      console.log("Mật khẩu tạm thời (chỉ hiển thị lần này): " + initialPassword);
      console.log("Giáo viên phải đổi mật khẩu ở lần đăng nhập đầu tiên.");
      return;
    }
    if (process.argv[2] === "admin") {
      await initializeDatabase(db);
      const initialPassword = await addAdmin(db, process.argv[3], process.argv[4]);
      console.log("Đã tạo tài khoản quản trị.");
      console.log("Mật khẩu tạm thời (chỉ hiển thị lần này): " + initialPassword);
      console.log("Quản trị phải đổi mật khẩu ở lần đăng nhập đầu tiên.");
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
