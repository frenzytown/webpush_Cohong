import assert from "node:assert/strict";
import { networkInterfaces } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Client } from "pg";
import { newDb } from "pg-mem";
import { addTeacher, createApp } from "./server.mjs";
import { migrateSqliteToPostgres } from "./migrate-sqlite.mjs";
import { createPool } from "./database.mjs";

const configPool = createPool({
  DATABASE_URL: "postgres://urluser:urlpass@urlhost:5432/defaultdb?sslmode=require",
  PGHOST: "apg-1fdb9500-minior-docment.b.aivencloud.com",
  PGPORT: "23497",
  PGUSER: "avnadmin",
  PGDATABASE: "student",
  PGPASSWORD: "test:password/@",
  PGSSLMODE: "require",
});
const configClient = new Client(configPool.options);
assert.deepEqual(
  {
    host: configClient.connectionParameters.host,
    port: configClient.connectionParameters.port,
    user: configClient.connectionParameters.user,
    password: configClient.connectionParameters.password,
    database: configClient.connectionParameters.database,
  },
  {
    host: "aiven.example",
    port: 23497,
    user: "avnadmin",
    password: "test:password/@",
    database: "student",
  },
);
await configClient.end();
await configPool.end();
assert.throws(
  () => createPool({ PGHOST: "aiven.example", PGPORT: "invalid" }),
  /PGPORT/,
);

const pass = "test-password";
const migrationMemory = newDb();
const { Pool: MigrationPool } = migrationMemory.adapters.createPg();
const migrationDb = new MigrationPool();
const legacy = new DatabaseSync(":memory:");
legacy.exec(`
  CREATE TABLE users(id INTEGER PRIMARY KEY, login TEXT UNIQUE, name TEXT, owner INTEGER, salt TEXT, hash BLOB);
  CREATE TABLE classes(id INTEGER PRIMARY KEY, teacher INTEGER);
  CREATE TABLE posts(id INTEGER PRIMARY KEY, owner INTEGER, target INTEGER, kind TEXT, day TEXT, body TEXT, hidden INTEGER DEFAULT 0, filename TEXT, data BLOB);
  CREATE TABLE reads(post INTEGER, uid INTEGER, PRIMARY KEY(post,uid));
  CREATE TABLE subscriptions(endpoint TEXT PRIMARY KEY, uid INTEGER, json TEXT);
  CREATE TABLE vapid(keys TEXT);
`);
legacy.prepare("INSERT INTO users VALUES(1,'teacher','Room',NULL,'salt',?)").run(Buffer.alloc(64, 7));
legacy.prepare("INSERT INTO users VALUES(2,'parent','Family',1,'salt',?)").run(Buffer.alloc(64, 8));
legacy.prepare("INSERT INTO classes VALUES(1,1)").run();
legacy.prepare("INSERT INTO posts VALUES(3,1,2,'Điểm','2026-12-25','9',0,'score.pdf',?)").run(Buffer.from("pdf"));
legacy.prepare("INSERT INTO reads VALUES(3,2)").run();
legacy.prepare("INSERT INTO subscriptions VALUES('https://push.example',2,'{}')").run();
legacy.prepare("INSERT INTO vapid VALUES('{}')").run();
const migrated = await migrateSqliteToPostgres(legacy, migrationDb, {
  resetSequences: false,
});
assert.deepEqual(migrated, { users: 2, classes: 1, posts: 1, reads: 1, subscriptions: 1 });
const migratedHash = (await migrationDb.query("SELECT hash FROM users WHERE id=2"))
  .rows[0].hash;
assert.equal(migratedHash, Buffer.alloc(64, 8).toString("hex"));
assert.equal(
  (await migrationDb.query("SELECT data FROM posts WHERE id=3")).rows[0].data.toString(),
  "pdf",
);
assert.equal((await migrationDb.query("SELECT keys FROM vapid WHERE id=1")).rows[0].keys, "{}");
await assert.rejects(
  migrateSqliteToPostgres(legacy, migrationDb, {
    initialize: false,
    resetSequences: false,
  }),
  /chưa rỗng/,
);
legacy.close();
await migrationDb.end();

const memory = newDb();
const { Pool } = memory.adapters.createPg();
const db = new Pool();
const env = {
  ...process.env,
  PORT: "0",
  ORIGIN: "https://sll.example",
};
let server;

try {
  server = await createApp(db, env);
  await addTeacher(db, "t", "4A", pass);
  await addTeacher(db, "other", "4A", pass);
  await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(url)).status, 200);
  assert.deepEqual(await (await fetch(url + "/healthz")).json(), { status: "ok" });
  const externalAddress = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
  if (externalAddress)
    assert.equal(
      (await fetch(`http://${externalAddress}:${server.address().port}/`)).status,
      200,
    );
  const checkOrigin = (origin) =>
    fetch(url + "/api", {
      method: "POST",
      headers: { origin, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "state" }),
    });
  assert.equal((await checkOrigin(env.ORIGIN)).status, 401);
  assert.equal((await checkOrigin("https://other.example")).status, 403);
  assert.equal((await fetch(url + "/styles.css")).status, 200);
  assert.equal((await fetch(url + "/sw.js")).status, 200);

  function client() {
    let cookie = "";
    return async (action, data = {}, status = 200) => {
      const response = await fetch(url + "/api", {
        method: "POST",
        headers: { cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ ...data, action }),
      });
      cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
      if (action === "download") {
        assert.equal(response.status, status, action);
        return response.text();
      }
      const result = await response.json();
      assert.equal(response.status, status, `${action}: ${result.error || ""}`);
      return result;
    };
  }

  const t = client();
  const a = client();
  const b = client();
  const other = client();
  await t("state", {}, 401);
  await t("login", { login: "t", pass });
  await other("login", { login: "other", pass });
  for (const login of ["a", "b"])
    await t("student", { login, name: login, pass });
  await a("login", { login: "a", pass });
  await b("login", { login: "b", pass });
  const target = (await t("state")).students[0].id;
  const { id: secondClass } = await t("createClass", { name: "4B" });
  assert.equal((await t("state", { classId: secondClass })).room, "4B");
  await other("state", { classId: secondClass }, 403);
  const imported = await t("import", {
    classId: secondClass,
    text: "Họ tên\tSố điện thoại\nLan\t0912345678",
  });
  assert.equal(imported.accounts.length, 1);
  assert.match(imported.accounts[0], /^Lan · 0912345678 · /);
  await t("import", { classId: secondClass, text: "Minh\tinvalid" }, 400);
  assert.equal((await t("state", { classId: secondClass })).students.length, 1);

  const post = {
    kind: "Điểm",
    day: "2026-12-25",
    target,
    body: "9",
    filename: "test.pdf",
    file: "YWJj",
  };
  await t("publish", post);
  await t("publish", { ...post, target: null }, 403);
  await other("publish", post, 403);
  await b("publish", post, 403);
  const { id } = (await a("state")).posts[0];
  assert.equal((await b("state")).posts.length, 0);
  assert.equal(await a("download", { id }), "abc");
  for (const action of ["download", "read", "hide", "delete"])
    await b(action, { id }, 403);
  await other("edit", { id, body: "8" }, 403);
  await a("read", { id });
  assert.deepEqual((await t("state")).posts[0].read, [target]);
  await t("hide", { id });
  await a("download", { id }, 403);
  await t("reset", { id: target, pass: "new-password" });
  await a("state", {}, 401);
  await t("logout");
  await t("state", {}, 401);
  console.log("OK");
} finally {
  if (server?.listening)
    await new Promise((resolve) => server.close(resolve));
  await db.end();
}
