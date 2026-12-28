import assert from "node:assert/strict";
import { copyFileSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { toFailure, translate } from "#kernel";
import { createProgram, isV1Save, loadWorld, restore, save } from "../cli/program.ts";
import { readTexts } from "../cli/texts.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { runCli, startWeb, tempDir } from "./http-harness.ts";

const V1_PLAYER_ARCHIVE = {
  format: "covel-player-archive", schemaVersion: 1, exportedAt: "2026-01-01T00:00:00.000Z",
  session: { id: "sess-1", worldId: "mistport", status: "active", phase: "playing", locale: "en", activePlugins: [], completedPlayerTurns: 2, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", metadata: {} },
  world: null, characters: [], messages: [{ id: "m1", role: "assistant", content: "Fog rolls in.", createdAt: "2026-01-01T00:00:00.000Z" }],
  playerInputs: [], turns: [{ id: "t1", firstAt: "2026-01-01T00:00:00.000Z", lastAt: "2026-01-01T00:00:00.000Z" }], completedPlayerTurns: [], pluginState: [],
};
const V1_CHECKPOINT = {
  schemaVersion: 3, sessionId: "sess-2", profile: "browser-private",
  session: { id: "sess-2", worldId: "lantern-barrow" }, messages: [], turnResults: [], pluginData: [],
};
const V1_SESSION_TURNS = { worldId: "haruka-academy", turns: [{ id: "turn-1", text: "Morning bell rings." }] };

test("isV1Save, program.restore, and private/public Web /restore classify V1 vs junk cleanly", async (t) => {
  for (const v1 of [
    V1_PLAYER_ARCHIVE, V1_CHECKPOINT, V1_SESSION_TURNS,
    { session: { id: "s1", worldId: "w1" }, messages: [] },
    { turnResults: [{ id: "tr-1" }], messages: [{ role: "assistant", content: "Hi" }] },
  ]) assert.equal(isV1Save(v1), true);

  const nonV1Inputs = [
    { not: "a save" }, { session: {}, messages: [] }, { worldId: "demo", state: {} },
    { turnResults: [], messages: [] }, { worldId: "demo", snapshots: [] }, { worldId: "demo", turns: [{ id: null }] },
  ];
  for (const s of [null, [], {}, { covel: 1, steps: [] }, { covel: 2, session: {}, messages: [] }, { hello: "world" }, ...nonV1Inputs])
    assert.equal(isV1Save(s), false);

  const texts = readTexts(join(import.meta.dirname, "../cli/texts"));
  for (const lang of ["en", "zh", "ja"]) assert.ok(translate(texts, lang, "v1_save")?.includes("V1"), lang);

  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-h6-web-");
  const prog = await createProgram({ games: join(dir, "games.db"), models: join(dir, "none.json") });
  clean.add(() => prog.close());
  for (const sample of [V1_PLAYER_ARCHIVE, V1_CHECKPOINT, V1_SESSION_TURNS])
    await assert.rejects(() => restore(prog.kernel, prog.packs, sample), (err) => toFailure(err).code === "v1_save");
  for (const nonV1 of nonV1Inputs)
    await assert.rejects(() => restore(prog.kernel, prog.packs, nonV1), (err) => toFailure(err).code === "invalid_save");

  // Valid current save restores cleanly.
  const world = await loadWorld(prog.packs.worlds.get("mistport")!.folder, "en");
  const g = await prog.kernel.create({ id: "covel-orig", ...world.start });
  assert.equal((await restore(prog.kernel, prog.packs, await save(prog.kernel, g.id))).steps().length, g.steps().length);

  // Private & public HTTP POST /restore return 400 v1_save / invalid_save without leaking visitor sessions.
  const priv = await startWeb(clean, { ...prog });
  const visitors = await createPublicVisitors({});
  clean.add(() => visitors.disposeAll());
  const pub = await startWeb(clean, { public: visitors });
  for (const srv of [priv, pub]) {
    const r1 = await srv.post("/restore", V1_PLAYER_ARCHIVE);
    assert.equal(r1.status, 400);
    assert.equal(r1.body.error.code, "v1_save");
    const r2 = await srv.post("/restore", { random: true });
    assert.equal(r2.status, 400);
    assert.equal(r2.body.error.code, "invalid_save");
  }
  assert.equal(visitors.stats().visitors, 0);
});

test("storage-sqlite, CLI, and web/serve.ts refuse V1 SQLite DBs read-only with zero mutations or WAL/SHM sidecars", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-h6-sqlite-");
  const v1Db = join(dir, "covel-v1.db");
  const db = new DatabaseSync(v1Db);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, world_id TEXT NOT NULL);
    CREATE TABLE turn_results (id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
    INSERT INTO sessions (id, world_id) VALUES ('s1', 'mistport');
  `);
  db.close();

  const beforeBytes = readFileSync(v1Db);
  const beforeMtime = statSync(v1Db).mtimeMs;
  assert.throws(() => storageSqlite(v1Db), (err) => toFailure(err).code === "v1_save");
  assert.equal(Buffer.compare(beforeBytes, readFileSync(v1Db)), 0);
  assert.equal(statSync(v1Db).mtimeMs, beforeMtime);

  // CLI --games, CLI --restore, and web/serve.ts --games exit 1 with localized V1 notice & zero stack trace.
  const cwd = join(import.meta.dirname, "..");
  const v1Json = join(dir, "v1-save.json");
  writeFileSync(v1Json, JSON.stringify(V1_PLAYER_ARCHIVE));
  for (const args of [["cli/play.ts", "--games", v1Db, "--language", "zh"], ["cli/play.ts", "--games", ":memory:", "--restore", v1Json, "--language", "zh"]]) {
    const r = await runCli(args, { cwd });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Covel V1/);
  }
  const webRes = await runCli(["web/serve.ts", "--games", v1Db, "--port", "0"], { cwd, env: { ...process.env, LANG: "zh_CN.UTF-8", LC_ALL: "zh_CN.UTF-8" } });
  assert.equal(webRes.status, 1);
  assert.match(webRes.stderr, /Covel V1/);
  assert.doesNotMatch(webRes.stderr, /\n\s+at\s+/);
  assert.equal(Buffer.compare(beforeBytes, readFileSync(v1Db)), 0);

  // SQLITE_BUSY under BEGIN EXCLUSIVE fails retryable without creating WAL/SHM sidecars or mutating bytes.
  const beforeFiles = readdirSync(dir).sort();
  const locker = new DatabaseSync(v1Db);
  try {
    locker.exec("BEGIN EXCLUSIVE");
    assert.throws(() => storageSqlite(v1Db), (err) => { const f = toFailure(err); return f.code === "unavailable" && f.retryable === true; });
  } finally {
    try { locker.exec("ROLLBACK"); } catch {}
    locker.close();
  }
  assert.deepEqual(readdirSync(dir).sort(), beforeFiles);
  assert.equal(Buffer.compare(beforeBytes, readFileSync(v1Db)), 0);
  assert.throws(() => storageSqlite(v1Db), (err) => toFailure(err).code === "v1_save");

  // Cleanly closed WAL-mode V1 DB and uncheckpointed -wal without -shm create zero sidecars on read-only probe.
  const walDir = await tempDir(clean, "covel-h6-wal-");
  const walDb = join(walDir, "v1-wal.db");
  const w = new DatabaseSync(walDb);
  w.exec("PRAGMA journal_mode = WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('s1');");
  w.close();
  assert.deepEqual(readdirSync(walDir), ["v1-wal.db"]);
  const walBytes = readFileSync(walDb);
  assert.throws(() => storageSqlite(walDb), (err) => toFailure(err).code === "v1_save");
  assert.deepEqual(readdirSync(walDir), ["v1-wal.db"]);
  assert.equal(Buffer.compare(walBytes, readFileSync(walDb)), 0);

  const unchkDir = await tempDir(clean, "covel-h6-unchk-");
  const src = join(walDir, "live-wal.db");
  const live = new DatabaseSync(src);
  live.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE sessions (id TEXT PRIMARY KEY);");
  const snap = join(unchkDir, "v1-unchk.db");
  copyFileSync(src, snap);
  copyFileSync(`${src}-wal`, `${snap}-wal`);
  live.close();
  assert.deepEqual(readdirSync(unchkDir).sort(), ["v1-unchk.db", "v1-unchk.db-wal"]);
  assert.throws(() => storageSqlite(snap), (err) => toFailure(err).code === "v1_save");
  assert.deepEqual(readdirSync(unchkDir).sort(), ["v1-unchk.db", "v1-unchk.db-wal"]);
});
