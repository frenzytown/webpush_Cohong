import { Pool } from "pg";
import { randomUUID } from "node:crypto";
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
  const poolMax = env.PGPOOL_MAX == null || env.PGPOOL_MAX === "" ? 2 : Number(env.PGPOOL_MAX);
  if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 4)
    throw new Error("PGPOOL_MAX phải là số nguyên từ 1 đến 4");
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
  const sslMode =
    env.PGSSLMODE ||
    (connectionString && new URL(connectionString).searchParams.get("sslmode"));
  const rootCert =
    env.PGSSLROOTCERT ||
    (connectionString && new URL(connectionString).searchParams.get("sslrootcert"));
  const ssl = rootCert
    ? { ca: readFileSync(rootCert, "utf8"), rejectUnauthorized: true }
    : ["require", "verify-ca", "verify-full"].includes(sslMode)
      ? { rejectUnauthorized: true }
      : undefined;
  const pool = new Pool({
    ...(connectionString ? { connectionString } : {}),
    ...overrides,
    ...(ssl ? { ssl } : {}),
    max: poolMax,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
  });
  pool.on("error", () => {
    console.error(
      "PostgreSQL idle connection lost; it was discarded and the pool will reconnect on the next query.",
    );
  });
  return pool;
}

async function migrateClassOwnership(db, { legacyOwnerSchema = false } = {}) {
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
    const hasUserOwner = legacyOwnerSchema || legacyOwners.some((row) => row.table_name === "users");
    const hasPostOwner = legacyOwnerSchema || legacyOwners.some((row) => row.table_name === "posts");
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

async function migrateIdsToUuid(db, { skipUuidForeignKeys = false } = {}) {
  const client = await db.connect();
  const idTables = ["users", "posts", "classes", "subjects", "class_timetable"];
  const references = [
    ["sessions", "uid", "users"],
    ["posts", "target", "users"],
    ["posts", "author", "users"],
    ["posts", "class_id", "classes"],
    ["posts", "subject_id", "subjects"],
    ["reads", "post", "posts"],
    ["reads", "uid", "users"],
    ["classes", "teacher", "users"],
    ["subjects", "class_id", "classes"],
    ["class_timetable", "class_id", "classes"],
    ["class_timetable", "subject_id", "subjects"],
    ["subscriptions", "uid", "users"],
    ["users", "class_id", "classes"],
  ];
  const quote = (identifier) => `"${identifier.replaceAll('"', '""')}"`;
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(
      "SELECT version FROM schema_migrations WHERE version=3",
    );
    if (rowCount) {
      await client.query("COMMIT");
      return;
    }
    const mappings = new Map();
    for (const table of idTables) {
      const { rows } = await client.query(`SELECT id FROM ${table}`);
      mappings.set(
        table,
        new Map(rows.map(({ id }) => [String(id), randomUUID()])),
      );
      await client.query(`ALTER TABLE ${table} ADD COLUMN uuid_id_migration UUID`);
      for (const { id } of rows)
        await client.query(`UPDATE ${table} SET uuid_id_migration=$1 WHERE id=$2`, [
          mappings.get(table).get(String(id)),
          id,
        ]);
    }

    const activeReferences = references;
    for (const [table, column, target] of activeReferences) {
      const migrationColumn = `uuid_${column}_migration`;
      await client.query(
        `ALTER TABLE ${table} ADD COLUMN ${quote(migrationColumn)} UUID`,
      );
      const { rows } = await client.query(
        `SELECT ${quote(column)} AS old_id FROM ${table} WHERE ${quote(column)} IS NOT NULL`,
      );
      for (const { old_id } of rows) {
        const newId = mappings.get(target).get(String(old_id));
        if (!newId)
          throw new Error(`Không tìm thấy ID liên kết trong ${table}.${column}`);
        await client.query(
          `UPDATE ${table} SET ${quote(migrationColumn)}=$1 WHERE ${quote(column)}=$2`,
          [newId, old_id],
        );
      }
    }

    for (const [table, column] of activeReferences)
      await client.query(
        `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_${column}_fkey`,
      );
    for (const table of idTables)
      await client.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_pkey`);
    await client.query("ALTER TABLE reads DROP CONSTRAINT IF EXISTS reads_pkey");
    for (const table of idTables)
      await client.query(`DROP INDEX IF EXISTS ${table}_pkey`);
    await client.query("ALTER TABLE subjects DROP CONSTRAINT IF EXISTS subjects_class_id_name_key");
    await client.query("ALTER TABLE class_timetable DROP CONSTRAINT IF EXISTS class_timetable_class_id_weekday_period_key");

    for (const [table, column] of activeReferences) {
      const oldColumn = `integer_${column}_migration`;
      await client.query(
        `ALTER TABLE ${table} RENAME COLUMN ${quote(column)} TO ${quote(oldColumn)}`,
      );
      await client.query(`ALTER TABLE ${table} ADD COLUMN ${quote(column)} UUID`);
      await client.query(
        `UPDATE ${table} SET ${quote(column)}=${quote(`uuid_${column}_migration`)} WHERE ${quote(`uuid_${column}_migration`)} IS NOT NULL`,
      );
      await client.query(`ALTER TABLE ${table} DROP COLUMN ${quote(oldColumn)}`);
      await client.query(`ALTER TABLE ${table} DROP COLUMN ${quote(`uuid_${column}_migration`)}`);
    }
    for (const table of idTables) {
      await client.query(
        `ALTER TABLE ${table} RENAME COLUMN id TO integer_id_migration`,
      );
      await client.query(`ALTER TABLE ${table} ADD COLUMN id UUID`);
      await client.query(`UPDATE ${table} SET id=uuid_id_migration`);
      await client.query(`ALTER TABLE ${table} DROP COLUMN integer_id_migration`);
      await client.query(`ALTER TABLE ${table} DROP COLUMN uuid_id_migration`);
      await client.query(`ALTER TABLE ${table} ALTER COLUMN id SET NOT NULL`);
      await client.query(
        `ALTER TABLE ${table} ALTER COLUMN id SET DEFAULT gen_random_uuid()`,
      );
      await client.query(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_pkey PRIMARY KEY(id)`);
    }
    await client.query(
      "ALTER TABLE reads ADD CONSTRAINT reads_pkey PRIMARY KEY(post,uid)",
    );
    await client.query(
      "ALTER TABLE subjects ADD CONSTRAINT subjects_class_id_name_key UNIQUE(class_id,name)",
    );
    await client.query(
      "ALTER TABLE class_timetable ADD CONSTRAINT class_timetable_class_id_weekday_period_key UNIQUE(class_id,weekday,period)",
    );
    if (!skipUuidForeignKeys)
      for (const [table, column, target] of activeReferences)
        await client.query(
          `ALTER TABLE ${table} ADD CONSTRAINT ${table}_${column}_fkey FOREIGN KEY(${quote(column)}) REFERENCES ${target}(id)${table === "reads" && column === "post" ? " ON DELETE CASCADE" : ""}`,
        );
    for (const sequence of [
      "users_id_seq",
      "posts_id_seq",
      "classes_id_seq",
      "subjects_id_seq",
      "class_timetable_id_seq",
    ])
      await client.query(`DROP SEQUENCE IF EXISTS ${sequence}`);
    await client.query("INSERT INTO schema_migrations(version) VALUES(3)");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function initializeDatabase(db, options = {}) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      login TEXT UNIQUE,
      name TEXT,
      parent_name TEXT,
      account_type TEXT,
      phone TEXT,
      email TEXT,
      hidden BOOLEAN NOT NULL DEFAULT FALSE,
      salt TEXT,
      hash TEXT,
      must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
      failed_login_attempts INTEGER NOT NULL DEFAULT 0,
      account_locked BOOLEAN NOT NULL DEFAULT FALSE,
      login_locked_until TIMESTAMPTZ,
      login_status_known BOOLEAN,
      last_login_at TIMESTAMPTZ
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS parent_name TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS account_type TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS login_locked_until TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS login_status_known BOOLEAN;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
    ALTER TABLE users DROP COLUMN IF EXISTS group_name;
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
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      author INTEGER REFERENCES users(id)
    );
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS author INTEGER REFERENCES users(id);
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS score NUMERIC;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ;
    ALTER TABLE posts ADD COLUMN IF NOT EXISTS due_day DATE;
    CREATE TABLE IF NOT EXISTS reads(
      post INTEGER REFERENCES posts(id) ON DELETE CASCADE,
      uid INTEGER REFERENCES users(id),
      PRIMARY KEY(post, uid)
    );
    CREATE TABLE IF NOT EXISTS classes(
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      teacher INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      archived BOOLEAN NOT NULL DEFAULT FALSE
    );
    ALTER TABLE classes ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ;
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
  await migrateClassOwnership(db, options);
  const { rows: classesWithoutTimestamp } = await db.query(
    "SELECT id FROM classes WHERE created_at IS NULL ORDER BY id",
  );
  let classTimestamp = Date.now() - classesWithoutTimestamp.length;
  for (const room of classesWithoutTimestamp) {
    await db.query("UPDATE classes SET created_at=$1 WHERE id=$2", [
      new Date(classTimestamp++).toISOString(),
      room.id,
    ]);
  }
  await db.query("ALTER TABLE classes ALTER COLUMN created_at SET DEFAULT CURRENT_TIMESTAMP");
  await db.query("ALTER TABLE classes ALTER COLUMN created_at SET NOT NULL");
  const { rows: postsWithoutTimestamp } = await db.query(
    "SELECT id FROM posts WHERE created_at IS NULL ORDER BY id",
  );
  let timestamp = Date.now() - postsWithoutTimestamp.length;
  for (const post of postsWithoutTimestamp) {
    await db.query("UPDATE posts SET created_at=$1 WHERE id=$2", [
      new Date(timestamp++).toISOString(),
      post.id,
    ]);
  }
  await db.query("ALTER TABLE posts ALTER COLUMN created_at SET DEFAULT CURRENT_TIMESTAMP");
  await db.query("ALTER TABLE posts ALTER COLUMN created_at SET NOT NULL");
  await db.query("DROP TABLE IF EXISTS class_collaborators");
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
    const teacherId = teacher.id;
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
  await migrateIdsToUuid(db, options);
  await db.query(`
    CREATE TABLE IF NOT EXISTS poll_votes(
      post UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      uid UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      choice TEXT NOT NULL CHECK(choice IN ('agree','decline','other')),
      opinion TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(post,uid),
      CHECK((choice='other' AND opinion<>'') OR (choice<>'other' AND opinion=''))
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS private_messages(
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      class_id UUID NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      sender UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      read_at TIMESTAMPTZ,
      CHECK(sender<>recipient)
    )
  `);
  await db.query("CREATE INDEX IF NOT EXISTS private_messages_thread_idx ON private_messages(class_id,sender,recipient,created_at)");
  await db.query("CREATE INDEX IF NOT EXISTS private_messages_unread_idx ON private_messages(recipient,read_at,class_id)");
  await db.query(`
    CREATE TABLE IF NOT EXISTS leave_requests(
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      class_id UUID NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      from_day DATE NOT NULL,
      to_day DATE NOT NULL,
      reason VARCHAR(500) NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK(from_day<=to_day)
    )
  `);
  await db.query("CREATE INDEX IF NOT EXISTS leave_requests_class_status_idx ON leave_requests(class_id,status,created_at DESC)");
  await db.query("CREATE INDEX IF NOT EXISTS leave_requests_family_idx ON leave_requests(created_by,created_at DESC)");
}