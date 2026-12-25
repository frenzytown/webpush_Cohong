import { Pool } from "pg";
import { readFileSync } from "node:fs";

export const ROLE_PERMISSION_KEYS = [
  "timetable.view",
  "timetable.manage",
  "students.view",
  "students.manage",
  "subjects.manage",
  "posts.view",
  "posts.create",
  "posts.manage",
  "grades.create",
  "contacts.view",
  "class.manage",
];

export const DEFAULT_ROLE_PERMISSIONS = {
  teacher: ROLE_PERMISSION_KEYS,
  family: ["timetable.view", "posts.view"],
  committee: ["timetable.view", "posts.view", "posts.create"],
};

export function createPool(env = process.env) {
  if (!env.DATABASE_URL && !env.PGHOST)
    throw new Error("Cần cấu hình DATABASE_URL hoặc PGHOST");
  let connectionString = env.DATABASE_URL;
  const overrides = {};
  if (env.PGHOST) overrides.host = env.PGHOST;
  if (env.PGPORT) {
    const port = Number(env.PGPORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("PGPORT phải là số nguyên từ 1 đến 65535");
    overrides.port = port;
  }
  if (env.PGUSER) overrides.user = env.PGUSER;
  if (env.PGPASSWORD) overrides.password = env.PGPASSWORD;
  if (env.PGDATABASE) overrides.database = env.PGDATABASE;
  if (connectionString) {
    const url = new URL(connectionString);
    if (overrides.host) url.hostname = overrides.host;
    if (overrides.port) url.port = String(overrides.port);
    if (overrides.user) url.username = overrides.user;
    if (overrides.password) url.password = overrides.password;
    if (overrides.database) url.pathname = `/${encodeURIComponent(overrides.database)}`;
    if (env.PGSSLMODE) url.searchParams.set("sslmode", env.PGSSLMODE);
    url.searchParams.set("uselibpqcompat", "true");
    connectionString = url.toString();
  }
  const ssl = env.PGSSLROOTCERT
    ? { ca: readFileSync(env.PGSSLROOTCERT, "utf8"), rejectUnauthorized: true }
    : env.PGSSLMODE === "require"
      ? { rejectUnauthorized: false }
      : undefined;
  return new Pool({
    ...(connectionString ? { connectionString } : {}),
    ...overrides,
    ...(ssl ? { ssl } : {}),
    max: Number(env.PGPOOL_MAX || 5),
    connectionTimeoutMillis: 10000,
  });
}

async function migrateClassOwnership(db) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(
      "SELECT version FROM schema_migrations WHERE version=2",
    );
    if (rowCount) {
      await client.query("COMMIT");
      return;
    }
    await client.query("CREATE SEQUENCE IF NOT EXISTS classes_id_seq");
    await client.query("ALTER TABLE classes ADD COLUMN IF NOT EXISTS name TEXT");
    await client.query(
      "ALTER TABLE users ADD COLUMN IF NOT EXISTS class_id INTEGER REFERENCES classes(id)",
    );
    await client.query(
      "ALTER TABLE posts ADD COLUMN IF NOT EXISTS class_id INTEGER REFERENCES classes(id)",
    );
    const { rows: legacyOwners } = await client.query(
      "SELECT table_name FROM information_schema.columns WHERE table_schema='public' AND column_name='owner' AND table_name IN ('users','posts')",
    );
    const hasUserOwner = legacyOwners.some((row) => row.table_name === "users");
    const hasPostOwner = legacyOwners.some((row) => row.table_name === "posts");
    if (hasUserOwner) {
      await client.query(
        "UPDATE users SET account_type=CASE WHEN owner IS NULL THEN 'teacher' ELSE 'family' END WHERE account_type IS NULL AND login IS NOT NULL",
      );
      await client.query(
        "UPDATE users SET class_id=owner WHERE owner IS NOT NULL AND class_id IS NULL",
      );
    } else {
      await client.query(
        "UPDATE users SET account_type=CASE WHEN class_id IS NULL THEN 'teacher' ELSE 'family' END WHERE account_type IS NULL AND login IS NOT NULL",
      );
    }
    if (hasPostOwner)
      await client.query(
        "UPDATE posts SET class_id=owner WHERE owner IS NOT NULL AND class_id IS NULL",
      );
    const { rows: classIds } = await client.query(
      "SELECT class_id AS id FROM users WHERE class_id IS NOT NULL UNION SELECT class_id AS id FROM posts WHERE class_id IS NOT NULL",
    );
    await client.query(
      "UPDATE classes SET name=users.name FROM users WHERE classes.id=users.id AND (classes.name IS NULL OR classes.name='')",
    );
    for (const { id } of classIds) {
      const { rows: existing } = await client.query(
        "SELECT id FROM classes WHERE id=$1",
        [id],
      );
      if (!existing.length) {
        const { rows: classUsers } = await client.query(
          "SELECT name,account_type FROM users WHERE id=$1",
          [id],
        );
        await client.query(
          "INSERT INTO classes(id,name,teacher) VALUES($1,$2,$3)",
          [id, classUsers[0]?.name || `Lớp ${id}`, classUsers[0]?.account_type === "teacher" ? id : null],
        );
      }
    }
    await client.query(
      "ALTER TABLE classes ALTER COLUMN id SET DEFAULT nextval('classes_id_seq')",
    );
    await client.query(
      "SELECT setval('classes_id_seq',COALESCE(MAX(id),1),COUNT(*)>0) FROM classes",
    );
    const { rows: teachers } = await client.query(
      "SELECT id,name FROM users WHERE account_type='teacher' AND login IS NOT NULL",
    );
    for (const teacher of teachers) {
      const { rowCount } = await client.query(
        "SELECT id FROM classes WHERE teacher=$1",
        [teacher.id],
      );
      if (!rowCount)
        await client.query(
          "INSERT INTO classes(name,teacher) VALUES($1,$2)",
          [teacher.name || `Lớp ${teacher.id}`, teacher.id],
        );
    }
    const { rows: unnamedClasses } = await client.query(
      "SELECT id FROM classes WHERE name IS NULL OR name=''",
    );
    for (const { id } of unnamedClasses)
      await client.query("UPDATE classes SET name=$1 WHERE id=$2", [
        `Lớp ${id}`,
        id,
      ]);
    await client.query("ALTER TABLE classes ALTER COLUMN name SET NOT NULL");
    await client.query("ALTER TABLE classes DROP CONSTRAINT IF EXISTS classes_id_fkey");
    await client.query("ALTER TABLE users DROP CONSTRAINT IF EXISTS users_owner_fkey");
    await client.query("ALTER TABLE posts DROP CONSTRAINT IF EXISTS posts_owner_fkey");
    const { rows: placeholders } = await client.query(
      "SELECT id FROM users WHERE login IS NULL AND salt IS NULL AND hash IS NULL",
    );
    for (const { id } of placeholders) {
      const { rowCount } = await client.query(
        "SELECT id FROM classes WHERE id=$1 AND teacher<>$1",
        [id],
      );
      if (rowCount)
        await client.query("DELETE FROM users WHERE id=$1", [id]);
    }
    await client.query("ALTER TABLE users DROP COLUMN IF EXISTS owner");
    await client.query("ALTER TABLE posts DROP COLUMN IF EXISTS owner");
    await client.query("ALTER TABLE users DROP CONSTRAINT IF EXISTS users_class_id_fkey");
    await client.query("ALTER TABLE posts DROP CONSTRAINT IF EXISTS posts_class_id_fkey");
    await client.query(
      "ALTER TABLE users ADD CONSTRAINT users_class_id_fkey FOREIGN KEY(class_id) REFERENCES classes(id)",
    );
    await client.query(
      "ALTER TABLE posts ADD CONSTRAINT posts_class_id_fkey FOREIGN KEY(class_id) REFERENCES classes(id)",
    );
    await client.query(
      "SELECT setval('classes_id_seq',COALESCE(MAX(id),1),COUNT(*)>0) FROM classes",
    );
    await client.query("INSERT INTO schema_migrations(version) VALUES(2)");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function initializeDatabase(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      login TEXT UNIQUE,
      name TEXT,
      parent_name TEXT,
      account_type TEXT,
      phone TEXT,
      email TEXT,
      group_name TEXT,
      hidden BOOLEAN NOT NULL DEFAULT FALSE,
      salt TEXT,
      hash TEXT,
      must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
      failed_login_attempts INTEGER NOT NULL DEFAULT 0,
      account_locked BOOLEAN NOT NULL DEFAULT FALSE
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS parent_name TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS group_name TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS account_locked BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS sessions(
      token TEXT PRIMARY KEY,
      uid INTEGER REFERENCES users(id),
      expires BIGINT
    );
    CREATE TABLE IF NOT EXISTS posts(
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      target INTEGER REFERENCES users(id),
      kind TEXT,
      day TEXT,
      body TEXT,
      score NUMERIC,
      pinned BOOLEAN NOT NULL DEFAULT FALSE,
      hidden BOOLEAN NOT NULL DEFAULT FALSE,
      filename TEXT,
      data BYTEA,
      author INTEGER REFERENCES users(id)
    );
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS author INTEGER REFERENCES users(id);
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS score NUMERIC;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS reads(
      post INTEGER REFERENCES posts(id) ON DELETE CASCADE,
      uid INTEGER REFERENCES users(id),
      PRIMARY KEY(post, uid)
    );
    CREATE TABLE IF NOT EXISTS classes(
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      teacher INTEGER REFERENCES users(id),
      archived BOOLEAN NOT NULL DEFAULT FALSE
    );
    ALTER TABLE classes ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS subjects(
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      class_id INTEGER NOT NULL REFERENCES classes(id),
      name TEXT NOT NULL,
      UNIQUE(class_id,name)
    );
    CREATE TABLE IF NOT EXISTS class_timetable(
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      class_id INTEGER NOT NULL REFERENCES classes(id),
      weekday INTEGER NOT NULL CHECK(weekday BETWEEN 1 AND 7),
      period INTEGER NOT NULL CHECK(period BETWEEN 1 AND 12),
      subject_id INTEGER REFERENCES subjects(id),
      subject TEXT NOT NULL,
      start_time TEXT,
      end_time TEXT,
      responsible_teacher TEXT,
      UNIQUE(class_id,weekday,period)
    );
    ALTER TABLE class_timetable ADD COLUMN IF NOT EXISTS subject_id INTEGER REFERENCES subjects(id);
    ALTER TABLE class_timetable ADD COLUMN IF NOT EXISTS responsible_teacher TEXT;
    ALTER TABLE class_timetable ALTER COLUMN start_time DROP NOT NULL;
    ALTER TABLE class_timetable ALTER COLUMN end_time DROP NOT NULL;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS subject_id INTEGER REFERENCES subjects(id);
    CREATE TABLE IF NOT EXISTS class_collaborators(
      class_id INTEGER NOT NULL REFERENCES classes(id),
      teacher_id INTEGER NOT NULL REFERENCES users(id),
      PRIMARY KEY(class_id, teacher_id),
      CHECK(class_id <> teacher_id)
    );
    CREATE TABLE IF NOT EXISTS role_permissions(
      role TEXT PRIMARY KEY,
      permissions TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS subscriptions(
      endpoint TEXT PRIMARY KEY,
      uid INTEGER REFERENCES users(id),
      json TEXT
    );
    CREATE TABLE IF NOT EXISTS vapid(
      id SMALLINT PRIMARY KEY CHECK(id = 1),
      keys TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schema_migrations(
      version INTEGER PRIMARY KEY
    );
  `);
  await migrateClassOwnership(db);
  await db.query(
    "UPDATE users SET account_type=CASE WHEN class_id IS NULL THEN 'teacher' ELSE 'family' END WHERE account_type IS NULL AND login IS NOT NULL",
  );
  for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS))
    await db.query(
      "INSERT INTO role_permissions(role,permissions) VALUES($1,$2) ON CONFLICT(role) DO NOTHING",
      [role, JSON.stringify(permissions)],
    );
  const { rows: legacyTimetable } = await db.query(
    "SELECT id,class_id,subject FROM class_timetable WHERE subject_id IS NULL",
  );
  for (const entry of legacyTimetable) {
    const { rows: [subject] } = await db.query(
      "SELECT id FROM subjects WHERE class_id=$1 AND lower(name)=lower($2) ORDER BY id LIMIT 1",
      [entry.class_id, entry.subject],
    );
    if (subject)
      await db.query("UPDATE class_timetable SET subject_id=$1 WHERE id=$2", [
        subject.id,
        entry.id,
      ]);
  }
  const { rows: legacyGrades } = await db.query(
    "SELECT id,body FROM posts WHERE kind='Điểm' AND score IS NULL",
  );
  for (const grade of legacyGrades) {
    const value = typeof grade.body === "string" ? grade.body.trim() : "";
    if (/^(?:10(?:[,.]0{1,2})?|[0-9](?:[,.][0-9]{1,2})?)$/.test(value))
      await db.query("UPDATE posts SET score=$1 WHERE id=$2", [
        Number(value.replace(",", ".")),
        grade.id,
      ]);
  }
  await db.query(
    "UPDATE users SET must_change_password=FALSE WHERE must_change_password IS NULL",
  );
  const { rows: teachers } = await db.query(
    "SELECT id,name FROM users WHERE account_type='teacher' AND login IS NOT NULL",
  );
  for (const teacher of teachers) {
    const teacherId = Number(teacher.id);
    const { rows } = await db.query(
      "SELECT id FROM classes WHERE teacher=$1",
      [teacherId],
    );
    if (!rows.length)
      await db.query("INSERT INTO classes(name,teacher) VALUES($1,$2)", [
        teacher.name || `Lớp ${teacherId}`,
        teacherId,
      ]);
  }
}