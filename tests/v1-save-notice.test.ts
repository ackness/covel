import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { toFailure, translate } from "#kernel";
import { createProgram, isV1Save, loadWorld, restore, save } from "../cli/program.ts";
import { readTexts } from "../cli/texts.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { closeHttp } from "./cleanup.ts";

const V1_PLAYER_ARCHIVE = {
  format: "covel-player-archive",
  schemaVersion: 1,
  exportedAt: "2026-01-01T00:00:00.000Z",
  session: { id: "sess-1", worldId: "mistport", status: "active", phase: "playing", locale: "en", activePlugins: [], completedPlayerTurns: 2, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", metadata: {} },
  world: null,
  characters: [],
  messages: [{ id: "m1", role: "assistant", content: "Fog rolls in.", createdAt: "2026-01-01T00:00:00.000Z" }],
  playerInputs: [],
  turns: [{ id: "t1", firstAt: "2026-01-01T00:00:00.000Z", lastAt: "2026-01-01T00:00:00.000Z" }],
  completedPlayerTurns: [],
  pluginState: [],
};

const V1_CHECKPOINT = {
  schemaVersion: 3,
  sessionId: "sess-2",
  profile: "browser-private",
  session: { id: "sess-2", worldId: "lantern-barrow" },
  messages: [],
  turnResults: [],
  pluginData: [],
};

const V1_SESSION_TURNS = {
  worldId: "haruka-academy",
  turns: [{ id: "turn-1", text: "Morning bell rings." }],
};

test("isV1Save and program.restore return v1_save for V1 shapes, invalid_save for non-V1 junk, and restore valid V3 saves", async () => {
  assert.equal(isV1Save(V1_PLAYER_ARCHIVE), true);
  assert.equal(isV1Save(V1_CHECKPOINT), true);
  assert.equal(isV1Save(V1_SESSION_TURNS), true);
  assert.equal(isV1Save({ session: { id: "s1", worldId: "w1" }, messages: [] }), true);

  assert.equal(isV1Save(null), false);
  assert.equal(isV1Save([]), false);
  assert.equal(isV1Save({}), false);
  assert.equal(isV1Save({ covel: 1, steps: [] }), false);
  assert.equal(isV1Save({ covel: 2, session: {}, messages: [] }), false);
  assert.equal(isV1Save({ hello: "world" }), false);
  // #10 & #7: Generic JSON with empty session, worldId+state, empty arrays, or null turn id must NOT be misclassified as V1!
  const nonV1Inputs = [
    { not: "a save" },
    { session: {}, messages: [] },
    { worldId: "demo", state: {} },
    { turnResults: [], messages: [] },
    { worldId: "demo", snapshots: [] },
    { worldId: "demo", turns: [{ id: null }] },
  ];
  for (const sample of nonV1Inputs) assert.equal(isV1Save(sample), false);
  // Real structured turnResults + messages still recognized as V1.
  assert.equal(isV1Save({ turnResults: [{ id: "tr-1" }], messages: [{ role: "assistant", content: "Hi" }] }), true);

  const texts = readTexts(join(import.meta.dirname, "../cli/texts"));
  for (const lang of ["en", "zh", "ja"]) {
    const msg = translate(texts, lang, "v1_save");
    assert.ok(msg && msg.includes("V1"), `localized v1_save missing for ${lang}`);
  }

  const prog = await createProgram({ games: ":memory:", models: join(tmpdir(), "covel-no-models.json") });
  for (const sample of [V1_PLAYER_ARCHIVE, V1_CHECKPOINT, V1_SESSION_TURNS]) {
    await assert.rejects(
      () => restore(prog.kernel, prog.packs, sample),
      (err) => toFailure(err).code === "v1_save",
    );
  }
  for (const nonV1 of nonV1Inputs) {
    await assert.rejects(
      () => restore(prog.kernel, prog.packs, nonV1),
      (err) => toFailure(err).code === "invalid_save",
    );
  }

  // Valid V3 save still restores cleanly.
  const world = await loadWorld(prog.packs.worlds.get("mistport")!.folder, "en");
  const g = await prog.kernel.create({ id: "v3-orig", ...world.start });
  const exported = await save(prog.kernel, g.id);
  const restored = await restore(prog.kernel, prog.packs, exported);
  assert.equal(restored.steps().length, g.steps().length);
});

test("Web POST /restore returns HTTP 400 v1_save in both private and public modes without leaking sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-h6-web-"));
  const prog = await createProgram({ games: join(dir, "games.db"), models: join(dir, "none.json") });
  const privServer = createWeb({ ...prog });
  const visitors = await createPublicVisitors({});
  const pubServer = createWeb({ public: visitors });
  await new Promise<void>((r) => privServer.listen(0, "127.0.0.1", () => r()));
  await new Promise<void>((r) => pubServer.listen(0, "127.0.0.1", () => r()));
  try {
    for (const srv of [privServer, pubServer]) {
      const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const res = await fetch(`${base}/restore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(V1_PLAYER_ARCHIVE),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: false; error: { code: string; message: string } };
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "v1_save");

      const junk = await fetch(`${base}/restore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ random: true }),
      });
      assert.equal(junk.status, 400);
      assert.equal(((await junk.json()) as { error: { code: string } }).error.code, "invalid_save");
    }
  } finally {
    await closeHttp(privServer);
    await closeHttp(pubServer);
    await visitors.disposeAll();
    await prog.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("storage-sqlite refuses V1 SQLite databases read-only with v1_save without mutating bytes or mtime, and CLI prints localized notice", () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-h6-sqlite-"));
  try {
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

    assert.throws(
      () => storageSqlite(v1Db),
      (err) => toFailure(err).code === "v1_save",
    );

    const afterBytes = readFileSync(v1Db);
    const afterMtime = statSync(v1Db).mtimeMs;
    assert.equal(Buffer.compare(beforeBytes, afterBytes), 0, "V1 SQLite file bytes must be untouched");
    assert.equal(afterMtime, beforeMtime, "V1 SQLite file mtime must be untouched");

    // CLI --games v1.db and --restore v1.json both exit 1 with localized Chinese V1 notice.
    const v1Json = join(dir, "v1-save.json");
    writeFileSync(v1Json, JSON.stringify(V1_PLAYER_ARCHIVE));
    for (const cliArgs of [
      ["cli/play.ts", "--games", v1Db, "--language", "zh"],
      ["cli/play.ts", "--games", ":memory:", "--restore", v1Json, "--language", "zh"],
    ]) {
      let stderr = "";
      let status = 0;
      try {
        execFileSync(process.execPath, cliArgs, { cwd: join(import.meta.dirname, ".."), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        const e = err as { status?: number; stderr?: string };
        status = e.status ?? 1;
        stderr = e.stderr ?? "";
      }
      assert.equal(status, 1);
      assert.match(stderr, /Covel V1/);
    }
    assert.equal(Buffer.compare(beforeBytes, readFileSync(v1Db)), 0, "CLI open attempt must leave V1 DB untouched");

    // #13: web/serve.ts --games pointing at a V1 SQLite DB exits 1 with localized notice and zero stack trace!
    let webStderr = "";
    let webStatus = 0;
    try {
      execFileSync(process.execPath, ["web/serve.ts", "--games", v1Db, "--port", "0"], {
        cwd: join(import.meta.dirname, ".."),
        env: { ...process.env, LANG: "zh_CN.UTF-8", LC_ALL: "zh_CN.UTF-8" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      webStatus = e.status ?? 1;
      webStderr = e.stderr ?? "";
    }
    assert.equal(webStatus, 1);
    assert.match(webStderr, /Covel V1/);
    assert.doesNotMatch(webStderr, /\n\s+at\s+/, "web/serve.ts V1 DB refusal must not print a stack trace");
    assert.equal(Buffer.compare(beforeBytes, readFileSync(v1Db)), 0, "web/serve.ts open attempt must leave V1 DB untouched");

    // #1: Read-only probe failure (SQLITE_BUSY under EXCLUSIVE lock) stops opening instead of falling through to WAL/CREATE TABLE!
    const beforeFiles = readdirSync(dir).sort();
    const locker = new DatabaseSync(v1Db);
    try {
      locker.exec("BEGIN EXCLUSIVE");
      assert.throws(
        () => storageSqlite(v1Db),
        (err) => {
          const f = toFailure(err);
          return f.code === "unavailable" && f.retryable === true;
        },
      );
    } finally {
      try { locker.exec("ROLLBACK"); } catch {}
      locker.close();
    }
    assert.deepEqual(readdirSync(dir).sort(), beforeFiles, "probe failure must create zero WAL/SHM sidecars");
    assert.equal(Buffer.compare(beforeBytes, readFileSync(v1Db)), 0, "probe failure must leave V1 DB bytes untouched");
    // Re-probing after lock release still recognizes V1 DB (no steps/titles table was created).
    assert.throws(() => storageSqlite(v1Db), (err) => toFailure(err).code === "v1_save");

    // #6: Cleanly closed WAL-mode V1 DB produces ZERO -wal/-shm sidecars on read-only V1 probe!
    const walDir = mkdtempSync(join(tmpdir(), "covel-h6-wal-"));
    try {
      const walDb = join(walDir, "v1-wal.db");
      const w = new DatabaseSync(walDb);
      w.exec("PRAGMA journal_mode = WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('s1');");
      w.close();
      assert.deepEqual(readdirSync(walDir), ["v1-wal.db"]);
      const walBytes = readFileSync(walDb);
      assert.throws(() => storageSqlite(walDb), (err) => toFailure(err).code === "v1_save");
      assert.deepEqual(readdirSync(walDir), ["v1-wal.db"], "WAL V1 probe must not create -wal or -shm sidecars");
      assert.equal(Buffer.compare(walBytes, readFileSync(walDb)), 0);

      // Uncheckpointed -wal without -shm: still sees committed WAL table without creating -shm in original dir.
      const unchkDir = mkdtempSync(join(tmpdir(), "covel-h6-unchk-"));
      try {
        const src = join(walDir, "live-wal.db");
        const live = new DatabaseSync(src);
        live.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE sessions (id TEXT PRIMARY KEY);");
        const snap = join(unchkDir, "v1-unchk.db");
        copyFileSync(src, snap);
        copyFileSync(`${src}-wal`, `${snap}-wal`);
        live.close();
        assert.deepEqual(readdirSync(unchkDir).sort(), ["v1-unchk.db", "v1-unchk.db-wal"]);
        assert.throws(() => storageSqlite(snap), (err) => toFailure(err).code === "v1_save");
        assert.deepEqual(readdirSync(unchkDir).sort(), ["v1-unchk.db", "v1-unchk.db-wal"], "uncheckpointed WAL probe must not create -shm in original dir");
      } finally {
        rmSync(unchkDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(walDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
