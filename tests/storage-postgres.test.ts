import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { createKernel, definePlugin, storage, toFailure, type Step } from "#kernel";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { createProgram, loadWorld, resolveStorageTarget, restore, save } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { createMemoryStorage } from "../plugins/storage-memory/index.ts";
import { isPostgresUrl, scrubPostgresUrl, storagePostgres, type PgClient, type PgPool, type PgQueryResult } from "../plugins/storage-postgres/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup } from "./cleanup.ts";
import { fixtureWorlds, mistHarbourFolder } from "./fixtures.ts";
import { tempDir } from "./http-harness.ts";
import { runStorageSuite, sampleStep } from "./storage-suite.ts";

type Row = { game: string; seq: number; time: string; step: Step & { generation?: string | null } };

/** Deterministic in-memory PostgreSQL pool allowing overlapping connections and serializing per advisory lock key. */
function createMockPgPool(onQuery?: (sql: string, values: unknown[]) => void | Promise<void>) {
  const committedSteps = new Map<string, Row[]>(), committedTitles = new Map<string, string>();
  const lockChains = new Map<string, Promise<void>>();
  let tablesCreated = false, ended = false, activeClients = 0, maxConcurrentClients = 0;
  const queries: { sql: string; values: unknown[] }[] = [];

  type TxOverlay = { steps: Map<string, Row[]>; titles: Map<string, string | null> };
  const readGameSteps = (game: string, overlay?: TxOverlay) => overlay?.steps.get(game) ?? committedSteps.get(game) ?? [];
  const allSteps = (overlay?: TxOverlay) => {
    const out: Row[] = [];
    const games = new Set([...committedSteps.keys(), ...(overlay ? overlay.steps.keys() : [])]);
    for (const game of games) out.push(...readGameSteps(game, overlay));
    return out;
  };
  const readTitle = (game: string, overlay?: TxOverlay) => {
    if (overlay?.titles.has(game)) return overlay.titles.get(game) ?? null;
    return committedTitles.get(game) ?? null;
  };

  const exec = (sql: string, values: unknown[], overlay?: TxOverlay): PgQueryResult => {
    const trimmed = sql.trim();
    if (trimmed.startsWith("CREATE TABLE IF NOT EXISTS")) { tablesCreated = true; return { rows: [], rowCount: 0 }; }
    assert.ok(tablesCreated, "tables must be auto-migrated before queries");
    if (trimmed.startsWith("INSERT INTO steps")) {
      const [game, expected, time, stepJson, generation] = values as [string, number, string, string, string | null];
      const existing = readGameSteps(game, overlay);
      const nextSeq = existing.length === 0 ? 0 : Math.max(...existing.map((r) => r.seq)) + 1;
      const stored = existing[0]?.step.generation ?? null;
      if (expected !== nextSeq || (expected && generation !== stored)) return { rows: [], rowCount: 0 };
      const next = [...existing, { game, seq: expected, time, step: JSON.parse(stepJson) as Step }];
      if (overlay) overlay.steps.set(game, next);
      else committedSteps.set(game, next);
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith("SELECT step ->> 'generation'")) {
      const existing = readGameSteps(values[0] as string, overlay);
      const rows = existing.length ? [{ generation: existing[0]!.step.generation ?? null, length: existing.length }] : [];
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith("SELECT step FROM steps")) {
      const rows = readGameSteps(values[0] as string, overlay).toSorted((a, b) => a.seq - b.seq).map((r) => ({ step: structuredClone(r.step) }));
      return { rows, rowCount: rows.length };
    }
    if (trimmed.startsWith("SELECT 1 FROM steps")) {
      const found = readGameSteps(values[0] as string, overlay).length > 0;
      return { rows: found ? [{ "?column?": 1 }] : [], rowCount: found ? 1 : 0 };
    }
    if (trimmed.startsWith("INSERT INTO titles")) {
      const [game, title] = values as [string, string];
      if (overlay) overlay.titles.set(game, title);
      else committedTitles.set(game, title);
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith("DELETE FROM titles")) {
      const game = values[0] as string;
      const had = readTitle(game, overlay) !== null;
      if (overlay) overlay.titles.set(game, null);
      else committedTitles.delete(game);
      return { rows: [], rowCount: had ? 1 : 0 };
    }
    if (trimmed.startsWith("DELETE FROM steps")) {
      const game = values[0] as string;
      const prev = readGameSteps(game, overlay).length;
      if (overlay) overlay.steps.set(game, []);
      else committedSteps.delete(game);
      return { rows: [], rowCount: prev };
    }
    if (trimmed.startsWith("SELECT latest.game")) {
      const byGame = new Map<string, Row[]>();
      for (const r of allSteps(overlay)) byGame.set(r.game, [...(byGame.get(r.game) ?? []), r]);
      const rows = [...byGame.entries()].map(([game, list]) => {
        const sorted = list.toSorted((a, b) => a.seq - b.seq);
        return { game, time: sorted.at(-1)!.time, title: readTitle(game, overlay), origin: structuredClone(sorted[0]!.step.call.input) };
      }).sort((a, b) => b.time.localeCompare(a.time) || a.game.localeCompare(b.game));
      return { rows, rowCount: rows.length };
    }
    throw new Error(`Unexpected SQL in mock pool: ${trimmed}`);
  };

  const acquireAdvisoryLock = async (key: string, held: Map<string, () => void>) => {
    if (held.has(key)) return;
    let release!: () => void;
    const prev = lockChains.get(key) ?? Promise.resolve();
    const next = new Promise<void>((r) => { release = r; });
    const tail = prev.then(() => next);
    lockChains.set(key, tail);
    await prev;
    held.set(key, () => {
      release();
      if (lockChains.get(key) === tail) lockChains.delete(key);
    });
  };

  const pool: PgPool = {
    async query(sql, values = []) {
      assert.equal(ended, false);
      const trimmed = sql.trim();
      queries.push({ sql: trimmed, values });
      await onQuery?.(trimmed, values);
      return exec(trimmed, values);
    },
    async connect(): Promise<PgClient> {
      assert.equal(ended, false);
      activeClients++;
      if (activeClients > maxConcurrentClients) maxConcurrentClients = activeClients;
      let overlay: TxOverlay | undefined;
      let released = false;
      const heldLocks = new Map<string, () => void>();
      const unlockAll = () => {
        for (const fn of heldLocks.values()) fn();
        heldLocks.clear();
      };
      return {
        async query(sql, values = []) {
          const trimmed = sql.trim();
          queries.push({ sql: trimmed, values });
          await onQuery?.(trimmed, values);
          if (trimmed === "BEGIN") { overlay = { steps: new Map(), titles: new Map() }; return { rows: [], rowCount: 0 }; }
          if (trimmed === "COMMIT") {
            if (overlay) {
              for (const [game, rows] of overlay.steps) {
                if (rows.length > 0) committedSteps.set(game, rows);
                else committedSteps.delete(game);
              }
              for (const [game, title] of overlay.titles) {
                if (title === null) committedTitles.delete(game);
                else committedTitles.set(game, title);
              }
              overlay = undefined;
            }
            unlockAll();
            return { rows: [], rowCount: 0 };
          }
          if (trimmed === "ROLLBACK") { overlay = undefined; unlockAll(); return { rows: [], rowCount: 0 }; }
          if (trimmed.startsWith("SELECT pg_advisory_xact_lock")) {
            const key = trimmed.includes("covel_storage_init") ? "__init__" : `game:${String(values[0] ?? "")}`;
            await acquireAdvisoryLock(key, heldLocks);
            return { rows: [{ pg_advisory_xact_lock: "" }], rowCount: 1 };
          }
          return exec(trimmed, values, overlay);
        },
        release() {
          if (released) return;
          released = true;
          overlay = undefined;
          unlockAll();
          activeClients--;
        },
      };
    },
    async end() { ended = true; },
  };
  return { pool, queries, isEnded: () => ended, maxConcurrentClients: () => maxConcurrentClients };
}

runStorageSuite("storage-postgres (mock pool)", async () => {
  const mock = createMockPgPool((sql) => {
    assert.equal(sql.includes("DROP TABLE"), false);
    assert.equal(sql.includes("Harbour"), false);
  });
  return {
    connect: () => storagePostgres("postgres://covel:secret@127.0.0.1:5432/covel", { pool: { ...mock.pool, end: async () => {} } }),
    cleanup: async () => { await mock.pool.end(); },
  };
});

test("storage-postgres scrubs credentials, maps PG error codes, retries init, and isolates target/trust paths", async (t) => {
  assert.equal(isPostgresUrl("postgres://localhost/covel"), true);
  assert.equal(isPostgresUrl("postgresql://user:pw@127.0.0.1:5432/covel"), true);
  assert.equal(isPostgresUrl("/tmp/games.db"), false);
  assert.equal(isPostgresUrl(":memory:"), false);

  assert.equal(scrubPostgresUrl("connect failed for postgres://alice:S3cr3t!@127.0.0.1:5432/covel?password=AlsoSecret&sslmode=disable"),
    "connect failed for postgres://alice:***@127.0.0.1:5432/covel?password=***&sslmode=disable");
  assert.equal(scrubPostgresUrl("postgresql://:onlypass@localhost/db password='quoted secret'"),
    "postgresql://:***@localhost/db password=***");
  for (const bad of ["mysql://user:TopSecretPass@localhost/db", "postgres://user:TopSecretPass@[bad host/db"]) {
    assert.throws(() => storagePostgres(bad), (e: Error) => e.message.includes("Invalid PostgreSQL URL") && !e.message.includes("TopSecretPass"));
  }

  let failOnce = true, rollbacks = 0, emitPoolError: ((e: Error) => void) | undefined;
  const mock = createMockPgPool();
  const flakyPool: PgPool = {
    query: (s, v) => mock.pool.query(s, v),
    on(ev, fn) { if (ev === "error") emitPoolError = fn; },
    async connect() {
      if (failOnce) { failOnce = false; throw new Error("password auth failed for postgres://covel:p%40ssSecret@127.0.0.1:5432/covel (p@ssSecret)"); }
      const client = await mock.pool.connect();
      return {
        async query(s, v) {
          if (s.trim() === "ROLLBACK") rollbacks++;
          if (s.trim().startsWith("INSERT INTO steps") && v?.[0] === "dup-race") throw Object.assign(new Error("dup"), { code: "23505" });
          return client.query(s, v);
        },
        release: () => client.release(),
      };
    },
    end: () => mock.pool.end(),
  };

  const store = storagePostgres("postgres://covel:p%40ssSecret@127.0.0.1:5432/covel", { pool: flakyPool });
  const kernel = createKernel({ plugins: [store] });
  await assert.rejects(kernel.list(), (e: { code?: string; message?: string; retryable?: boolean }) =>
    e.code === "unavailable" && e.retryable === true && !e.message?.includes("p@ssSecret") && !e.message?.includes("p%40ssSecret"));
  assert.deepEqual(await kernel.list(), []);

  await assert.rejects(store.provides.get("storage@1")!.methods.append!({ game: "dup-race", expected: 0, step: sampleStep(0, null, "2026-01-01T00:00:00.000Z", null) }, {}), { code: "conflict" });
  assert.equal(rollbacks, 1);

  const logged: string[] = [];
  t.mock.method(console, "error", (...a: unknown[]) => logged.push(a.join(" ")));
  emitPoolError?.(new Error("idle error for postgres://covel:p%40ssSecret@127.0.0.1:5432/covel p@ssSecret"));
  assert.equal(logged.length, 1);
  assert.equal(logged[0]!.includes("p@ssSecret") || logged[0]!.includes("p%40ssSecret"), false);
  await store.close();
  await store.close();
  assert.equal(mock.isEnded(), true);

  // resolveStorageTarget & trust-path credential isolation.
  assert.equal(resolveStorageTarget(undefined, "").kind, "sqlite");
  assert.deepEqual(resolveStorageTarget(undefined, "postgresql://u:p@127.0.0.1:5432/covel"), { kind: "postgres", url: "postgresql://u:p@127.0.0.1:5432/covel" });
  assert.deepEqual(resolveStorageTarget("/tmp/custom.db", "postgres://u:p@127.0.0.1:5432/covel"), { kind: "sqlite", path: "/tmp/custom.db" });
  assert.deepEqual(resolveStorageTarget("postgres://u:p@127.0.0.1:5432/covel", ""), { kind: "postgres", url: "postgres://u:p@127.0.0.1:5432/covel" });
  assert.throws(() => resolveStorageTarget(undefined, "mysql://u:NeverPrintMe@host/db"), (e: Error) => e.message.includes("COVEL_DATABASE_URL") && !e.message.includes("NeverPrintMe"));

  const dir = await tempDir(t, "covel-pg-prog-");
  const prog = await createProgram({ games: "postgres://covel:SuperSecret99@127.0.0.1:1/covel", packs: join(dir, "packs"), models: join(dir, "models.json") });
  await prog.close();
  for (const error of prog.packs.errors.values()) assert.equal(error.includes("SuperSecret99"), false);
});

test("storage-postgres discards disconnected checked-out client once and reconnects via pg.Pool", async () => {
  let connectCount = 0, failedOnce = false, brokenClientId = 0, retryClientId = 0;
  const releasedWith: unknown[] = [];
  class FakePgClient extends EventEmitter {
    readonly id = ++connectCount;
    connect(cb?: (err?: Error) => void) { queueMicrotask(() => cb?.()); }
    end(cb?: (err?: Error) => void) { queueMicrotask(() => cb?.()); }
    query(textOrConfig: string | { text: string }, valuesOrCb?: unknown[] | ((e?: Error, r?: PgQueryResult) => void), maybeCb?: (e?: Error, r?: PgQueryResult) => void) {
      const sql = typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
      const cb = typeof valuesOrCb === "function" ? valuesOrCb : maybeCb;
      if (sql.trim().startsWith("INSERT INTO steps")) {
        if (!failedOnce) {
          failedOnce = true;
          brokenClientId = this.id;
          const err = new Error("Connection terminated unexpectedly for postgres://u:DisconnectSecret@127.0.0.1:5432/db");
          queueMicrotask(() => { this.emit("error", err); cb?.(err); });
          return cb ? undefined : Promise.reject(err);
        }
        retryClientId = this.id;
      }
      if (cb) { queueMicrotask(() => cb(undefined, { rows: [], rowCount: 1 })); return; }
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
  }
  const realPool = new pg.Pool({ connectionString: "postgres://u:DisconnectSecret@127.0.0.1:5432/db", Client: FakePgClient as unknown as typeof pg.Client, max: 2 });
  const origConnect = realPool.connect.bind(realPool);
  const trackedPool: PgPool = {
    query: (t, v) => realPool.query(t, v) as Promise<PgQueryResult>,
    on: (ev, fn) => realPool.on(ev, fn),
    end: () => realPool.end(),
    async connect() {
      const c = (await origConnect()) as unknown as PgClient;
      const orig = c.release.bind(c);
      return Object.assign(c, { release(err?: Error | boolean) { releasedWith.push(err); orig(err); } });
    },
  };
  const store = storagePostgres("postgres://u:DisconnectSecret@127.0.0.1:5432/db", { pool: trackedPool });
  const append = store.provides.get("storage@1")!.methods.append!;
  const step0 = sampleStep(0, null, "2026-01-01T00:00:00.000Z", { world: "mist-harbour", extensions: [] });

  await assert.rejects(append({ game: "g1", expected: 0, step: step0 }, {}), (e: { code?: string; message?: string; retryable?: boolean }) =>
    e.code === "unavailable" && e.retryable === true && !e.message?.includes("DisconnectSecret"));
  assert.equal(releasedWith.length, 2);
  assert.equal(releasedWith[0], undefined);
  assert.ok(releasedWith[1] instanceof Error);

  assert.equal(await append({ game: "g1", expected: 0, step: step0 }, {}), null);
  assert.ok(retryClientId > 0 && retryClientId !== brokenClientId);
  await store.close();
});

test("atomic restore across postgres/sqlite/memory/legacy, concurrent race, and advisory lock ordering", async (t) => {
  const clean = cleanup(t);
  const packs = findPacks({ worlds: fixtureWorlds });
  const loaded = await loadPlugins(packs);
  const world = await loadWorld(mistHarbourFolder, "en");
  const srcProg = await createProgram({ games: ":memory:", packs: fixtureWorlds, models: join(tmpdir(), "covel-no-models.json") });
  clean.add(() => srcProg.close());
  const srcGame = await srcProg.kernel.create({ id: "orig", ...world.start });
  assert.equal((await srcGame.call("main@1/respond", { text: "Walk the pier" })).ok, true);
  const exported = await save(srcProg.kernel, srcGame.id);
  const makeKernel = (store: Parameters<typeof createKernel>[0]["plugins"][number]) => createKernel({ plugins: [store, modelDemo(), ...loaded.plugins], texts: loaded.texts });

  // 1. Postgres step-2 failure rolls back cleanly and surfaces unavailable.
  const mock = createMockPgPool();
  let inserts = 0;
  const fail2Pool: PgPool = {
    query: (s, v) => mock.pool.query(s, v), end: () => mock.pool.end(),
    async connect() {
      const c = await mock.pool.connect();
      return {
        async query(s, v) { if (s.trim().startsWith("INSERT INTO steps") && ++inserts === 2) throw new Error("fail step 2"); return c.query(s, v); },
        release: (e) => c.release(e),
      };
    },
  };
  const pgStore = storagePostgres("postgres://u:p@127.0.0.1:5432/db", { pool: fail2Pool });
  const pgK = makeKernel(pgStore);
  await assert.rejects(restore(pgK, packs, exported), (e) => toFailure(e).code === "unavailable");
  assert.deepEqual(await pgK.list(), []);
  await pgStore.close();

  // 2. Memory maxBytes rollback.
  const tightMem = createMemoryStorage({ maxBytes: Buffer.byteLength(JSON.stringify(exported.steps[0]), "utf8") + 10 });
  const memK = makeKernel(tightMem.plugin);
  await assert.rejects(restore(memK, packs, exported), (e) => toFailure(e).code === "save_too_large");
  assert.deepEqual(tightMem.stats(), { games: 0, steps: 0, bytes: 0 });

  // 3. SQLite duplicate seq rolls back cleanly; valid restore succeeds.
  const dir = await tempDir(clean, "covel-sqlite-atomic-");
  const sqStore = storageSqlite(join(dir, "games.db"));
  clean.add(() => sqStore.close());
  const sqK = makeKernel(sqStore);
  await assert.rejects(sqStore.provides.get("storage@1")!.methods.restore!({ game: "bad", generation: "test", steps: [exported.steps[0]!, { ...exported.steps[1]!, seq: 0 }] }, {}), (e) => toFailure(e).code === "conflict");
  assert.deepEqual(await sqK.list(), []);
  assert.equal((await restore(sqK, packs, exported)).steps().length, srcGame.steps().length);

  // 4. Legacy store lacking restore rejects before writing or removing.
  let legacyAppends = 0, legacyRemoves = 0;
  const legacyStore = definePlugin({ id: "test.legacy", scope: "host" }).provide(storage, {
    head: async () => null,
    append: async () => { legacyAppends++; return null; }, read: async () => ({ steps: [], generation: null }), rename: async () => null,
    remove: async () => { legacyRemoves++; return null; }, list: async () => [],
  });
  await assert.rejects(restore(makeKernel(legacyStore), packs, exported), (e) => toFailure(e).code === "unavailable");
  assert.deepEqual([legacyAppends, legacyRemoves], [0, 0]);

  // 5. Concurrent restore race: 1 win, 1 conflict, winner intact.
  const raceMock = createMockPgPool();
  const raceA = makeKernel(storagePostgres("postgres://u:p@127.0.0.1:5432/db", { pool: { ...raceMock.pool, end: async () => {} } }));
  const raceB = makeKernel(storagePostgres("postgres://u:p@127.0.0.1:5432/db", { pool: { ...raceMock.pool, end: async () => {} } }));
  const settled = await Promise.allSettled([raceA.restore("same-race-id", exported.steps), raceB.restore("same-race-id", exported.steps)]);
  assert.equal(settled.filter((r) => r.status === "fulfilled").length, 1);
  const lost = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(lost.length, 1);
  assert.equal(toFailure(lost[0]!.reason).code, "conflict");
  assert.equal((await raceA.open("same-race-id")).steps().length, srcGame.steps().length);
  await raceMock.pool.end();

  // 6. Advisory lock ordering on init, append, restore, rename, remove.
  const lockMock = createMockPgPool();
  const lockStore = storagePostgres("postgres://u:p@127.0.0.1:5432/db", { pool: lockMock.pool });
  const m = lockStore.provides.get("storage@1")!.methods;
  await m.append!({ game: "game-a", expected: 0, step: sampleStep(0, null, "2026-01-01T00:00:00.000Z") }, {});
  await m.restore!({ game: "game-b", generation: "test", steps: [sampleStep(0, null, "2026-01-01T00:00:00.000Z"), sampleStep(1, 0, "2026-01-01T00:00:00.000Z")] }, {});
  await m.rename!({ game: "game-a", title: "Harbour" }, {});
  await m.remove!({ game: "game-a" }, {});

  const txs: { sql: string; values: unknown[] }[][] = [];
  let cur: { sql: string; values: unknown[] }[] | undefined;
  for (const q of lockMock.queries) {
    if (q.sql === "BEGIN") { cur = [q]; continue; }
    if (cur) { cur.push(q); if (q.sql === "COMMIT" || q.sql === "ROLLBACK") { txs.push(cur); cur = undefined; } }
  }
  assert.equal(txs.length, 5);
  assert.equal(txs[0]![1]!.sql, "SELECT pg_advisory_xact_lock(hashtext('covel_storage_init'))");
  assert.match(txs[0]![2]!.sql, /^CREATE TABLE IF NOT EXISTS steps/);
  for (const [i, [gameId, op]] of ([["game-a", /^INSERT INTO steps/], ["game-b", /^INSERT INTO steps/], ["game-a", /^SELECT 1 FROM steps/], ["game-a", /^DELETE FROM steps/]] as const).entries()) {
    const tx = txs[i + 1]!;
    assert.equal(tx[0]!.sql, "BEGIN");
    assert.equal(tx[1]!.sql, "SELECT pg_advisory_xact_lock(hashtext($1))");
    assert.deepEqual(tx[1]!.values, [gameId]);
    assert.match(tx[2]!.sql, op);
  }
  // 7. Overlapping concurrent transactions: distinct games commit concurrently without clobbering; same game serializes on advisory lock.
  const holdGameA = Promise.withResolvers<void>();
  const enteredGameA = Promise.withResolvers<void>();
  const overlapMock = createMockPgPool(async (sql, values) => {
    if (sql.startsWith("INSERT INTO steps") && values[0] === "overlap-a" && values[1] === 0) {
      enteredGameA.resolve();
      await holdGameA.promise;
    }
  });
  const overlapStore = storagePostgres("postgres://u:p@127.0.0.1:5432/db", { pool: overlapMock.pool });
  const om = overlapStore.provides.get("storage@1")!.methods;
  const s0 = sampleStep(0, null, "2026-01-01T00:00:00.000Z");
  const txA = om.append!({ game: "overlap-a", expected: 0, step: s0 }, {});
  await enteredGameA.promise;
  // While overlap-a is mid-transaction, overlap-b commits concurrently and a rival writer on overlap-a waits on the advisory lock.
  const txB = om.append!({ game: "overlap-b", expected: 0, step: s0 }, {});
  await txB;
  const txAConflict = om.append!({ game: "overlap-a", expected: 0, step: s0 }, {});
  assert.ok(overlapMock.maxConcurrentClients() >= 2, "distinct transactions must overlap concurrently on the pool");
  holdGameA.resolve();
  await txA;
  await assert.rejects(txAConflict, (e) => toFailure(e).code === "conflict");
  assert.deepEqual(((await om.list!({}, {})) as { game: string }[]).map((g) => g.game).sort(), ["overlap-a", "overlap-b"]);
  await overlapStore.close();

  await lockStore.close();
});

async function createIsolatedSchema(admin: Pick<PgPool, "query">, baseUrl: string) {
  const schema = `covel_test_${randomBytes(8).toString("hex")}`;
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const parsed = new URL(baseUrl);
  const existing = parsed.searchParams.get("options")?.trim();
  parsed.searchParams.set("options", existing ? `${existing} -c search_path=${schema}` : `-c search_path=${schema}`);
  return { schema, url: parsed.toString(), cleanup: async () => { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } };
}

test("live PG test schema helper isolates random schema and never drops tables in existing schemas", async () => {
  const executed: string[] = [];
  const sentinelSchemas = new Map<string, Set<string>>([["public", new Set(["steps", "titles"])]]);
  const fakeAdmin = {
    async query(sql: string) {
      executed.push(sql);
      const createMatch = /^CREATE SCHEMA "([a-z0-9_]+)"$/.exec(sql);
      if (createMatch) sentinelSchemas.set(createMatch[1]!, new Set());
      const dropMatch = /^DROP SCHEMA IF EXISTS "([a-z0-9_]+)" CASCADE$/.exec(sql);
      if (dropMatch) sentinelSchemas.delete(dropMatch[1]!);
      return { rows: [], rowCount: 0 };
    },
  };
  const iso = await createIsolatedSchema(fakeAdmin, "postgres://u:p@127.0.0.1:5432/covel");
  assert.match(iso.schema, /^covel_test_[a-f0-9]{16}$/);
  assert.equal(new URL(iso.url).searchParams.get("options"), `-c search_path=${iso.schema}`);
  await iso.cleanup();
  assert.equal(sentinelSchemas.has(iso.schema), false);
  assert.deepEqual([...sentinelSchemas.get("public")!].sort(), ["steps", "titles"]);
  assert.equal(executed.some((s) => /DROP TABLE/i.test(s)), false);
});

const liveUrl = process.env.COVEL_TEST_POSTGRES_URL?.trim();
if (liveUrl) {
  const baseLiveUrl = liveUrl;
  async function openIsolatedLiveSchema() {
    const admin = new pg.Pool({ connectionString: baseLiveUrl });
    const iso = await createIsolatedSchema(admin, baseLiveUrl);
    return { ...iso, async cleanup() { try { await iso.cleanup(); } finally { await admin.end(); } } };
  }
  runStorageSuite("storage-postgres (live PostgreSQL)", async () => {
    const iso = await openIsolatedLiveSchema();
    return { connect: () => storagePostgres(iso.url), cleanup: () => iso.cleanup() };
  });
  test("storage-postgres (live PostgreSQL): createProgram plays, undoes, and reopens mist-harbour without touching sentinel tables", async (t) => {
    const clean = cleanup(t);
    const dir = await mkdtemp(join(tmpdir(), "covel-pg-live-"));
    clean.dir(dir);
    const sentinel = await openIsolatedLiveSchema();
    clean.add(() => sentinel.cleanup());
    const iso = await openIsolatedLiveSchema();
    clean.add(() => iso.cleanup());
    const sentinelPool = new pg.Pool({ connectionString: sentinel.url });
    clean.add(() => sentinelPool.end());
    await sentinelPool.query("CREATE TABLE steps (sentinel TEXT)");
    await sentinelPool.query("INSERT INTO steps (sentinel) VALUES ('keep-me')");

    const prog1 = await createProgram({ games: iso.url, packs: join(dir, "packs"), models: join(dir, "models.json") });
    clean.add(() => prog1.close());
    const world = await loadWorld(mistHarbourFolder, "en");
    const game = await prog1.kernel.create({ id: "live-harbour", ...world.start, first: undefined });
    assert.equal((await game.call("main@1/respond", { text: "Ring the lighthouse bell" })).ok, true);
    assert.equal((await game.call("kernel@1/undo", null)).ok, true);
    assert.equal((await game.call("main@1/respond", { text: "Read the letter again" })).ok, true);
    const prog2 = await createProgram({ games: iso.url, packs: join(dir, "packs"), models: join(dir, "models.json") });
    clean.add(() => prog2.close());
    assert.deepEqual((await prog2.kernel.open("live-harbour")).steps(), game.steps());
    // Concurrent same-game vs distinct-game writes on real PostgreSQL advisory locks.
    const liveStore = storagePostgres(iso.url);
    clean.add(() => liveStore.close());
    const lm = liveStore.provides.get("storage@1")!.methods;
    const step0 = sampleStep(0, null, "2026-01-01T00:00:00.000Z");
    const [r1, r2, rOther] = await Promise.allSettled([
      lm.append!({ game: "live-race", expected: 0, step: step0 }, {}),
      lm.append!({ game: "live-race", expected: 0, step: step0 }, {}),
      lm.append!({ game: "live-other", expected: 0, step: step0 }, {}),
    ]);
    assert.equal([r1, r2].filter((r) => r.status === "fulfilled").length, 1);
    const rejected = [r1, r2].find((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(toFailure(rejected!.reason).code, "conflict");
    assert.equal(rOther.status, "fulfilled");
    assert.deepEqual((await sentinelPool.query("SELECT sentinel FROM steps")).rows, [{ sentinel: "keep-me" }]);
  });
}
