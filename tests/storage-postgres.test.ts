import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { createKernel, definePlugin, fail, storage, toFailure, type Step } from "#kernel";
import { findPacks } from "../cli/packs.ts";
import { fixtureWorlds, mistHarbourFolder } from "./fixtures.ts";
import { createProgram, loadWorld, resolveStorageTarget, restore, save } from "../cli/program.ts";
import { createMemoryStorage } from "../plugins/storage-memory/index.ts";
import {
  isPostgresUrl,
  scrubPostgresUrl,
  storagePostgres,
  type PgClient,
  type PgPool,
  type PgQueryResult,
} from "../plugins/storage-postgres/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { runStorageSuite } from "./storage-suite.ts";
import { cleanup } from "./cleanup.ts";

type Row = { game: string; seq: number; time: string; step: Step };

/** Deterministic in-memory PostgreSQL pool double enforcing transactions, advisory locks and parameterization. */
function createMockPgPool(options: { onQuery?: (sql: string, values: unknown[]) => void } = {}) {
  let steps: Row[] = [];
  let titles = new Map<string, string>();
  let tablesCreated = false;
  let ended = false;
  let lockChain = Promise.resolve();
  const queries: { sql: string; values: unknown[] }[] = [];

  const exec = (
    sql: string,
    values: unknown[],
    draftSteps: Row[],
    draftTitles: Map<string, string>,
  ): { result: PgQueryResult; nextSteps: Row[]; nextTitles: Map<string, string> } => {
    const trimmed = sql.trim();
    queries.push({ sql: trimmed, values });
    options.onQuery?.(trimmed, values);

    if (trimmed.startsWith("SELECT pg_advisory_xact_lock")) return { result: { rows: [{ pg_advisory_xact_lock: "" }], rowCount: 1 }, nextSteps: draftSteps, nextTitles: draftTitles };
    if (trimmed.startsWith("CREATE TABLE IF NOT EXISTS")) {
      tablesCreated = true;
      return { result: { rows: [], rowCount: 0 }, nextSteps: draftSteps, nextTitles: draftTitles };
    }
    assert.ok(tablesCreated, "tables must be auto-migrated before queries");

    if (trimmed.startsWith("INSERT INTO steps")) {
      const [game, expected, time, stepJson] = values as [string, number, string, string];
      const existing = draftSteps.filter((r) => r.game === game);
      const nextSeq = existing.length === 0 ? 0 : Math.max(...existing.map((r) => r.seq)) + 1;
      if (expected !== nextSeq) return { result: { rows: [], rowCount: 0 }, nextSteps: draftSteps, nextTitles: draftTitles };
      const step = JSON.parse(stepJson) as Step;
      return {
        result: { rows: [], rowCount: 1 },
        nextSteps: [...draftSteps, { game, seq: expected, time, step }],
        nextTitles: draftTitles,
      };
    }

    if (trimmed.startsWith("SELECT step FROM steps")) {
      const [game] = values as [string];
      const rows = draftSteps
        .filter((r) => r.game === game)
        .sort((a, b) => a.seq - b.seq)
        .map((r) => ({ step: structuredClone(r.step) }));
      return { result: { rows, rowCount: rows.length }, nextSteps: draftSteps, nextTitles: draftTitles };
    }

    if (trimmed.startsWith("SELECT 1 FROM steps")) {
      const [game] = values as [string];
      const found = draftSteps.some((r) => r.game === game);
      return { result: { rows: found ? [{ "?column?": 1 }] : [], rowCount: found ? 1 : 0 }, nextSteps: draftSteps, nextTitles: draftTitles };
    }

    if (trimmed.startsWith("INSERT INTO titles")) {
      const [game, title] = values as [string, string];
      const next = new Map(draftTitles);
      next.set(game, title);
      return { result: { rows: [], rowCount: 1 }, nextSteps: draftSteps, nextTitles: next };
    }

    if (trimmed.startsWith("DELETE FROM titles")) {
      const [game] = values as [string];
      const next = new Map(draftTitles);
      const deleted = next.delete(game) ? 1 : 0;
      return { result: { rows: [], rowCount: deleted }, nextSteps: draftSteps, nextTitles: next };
    }

    if (trimmed.startsWith("DELETE FROM steps")) {
      const [game] = values as [string];
      const next = draftSteps.filter((r) => r.game !== game);
      return { result: { rows: [], rowCount: draftSteps.length - next.length }, nextSteps: next, nextTitles: draftTitles };
    }

    if (trimmed.startsWith("SELECT latest.game")) {
      const byGame = new Map<string, Row[]>();
      for (const row of draftSteps) {
        const list = byGame.get(row.game) ?? [];
        list.push(row);
        byGame.set(row.game, list);
      }
      const rows = [...byGame.entries()]
        .map(([game, list]) => {
          const sorted = [...list].sort((a, b) => a.seq - b.seq);
          const first = sorted[0]!;
          const latest = sorted.at(-1)!;
          return {
            game,
            time: latest.time,
            title: draftTitles.get(game) ?? null,
            origin: structuredClone(first.step.call.input),
          };
        })
        .sort((a, b) => b.time.localeCompare(a.time) || a.game.localeCompare(b.game));
      return { result: { rows, rowCount: rows.length }, nextSteps: draftSteps, nextTitles: draftTitles };
    }

    throw new Error(`Unexpected SQL in mock pool: ${trimmed}`);
  };

  const pool: PgPool = {
    async query(sql, values = []) {
      assert.equal(ended, false, "pool already ended");
      return exec(sql, values, steps, titles).result;
    },
    async connect(): Promise<PgClient> {
      assert.equal(ended, false, "pool already ended");
      // Serialize transactions so advisory lock semantics hold deterministically across concurrent callers.
      let releaseLock!: () => void;
      const turn = lockChain;
      lockChain = new Promise<void>((resolve) => { releaseLock = resolve; });
      await turn;

      let inTx = false;
      let txSteps = steps;
      let txTitles = titles;
      let released = false;

      return {
        async query(sql, values = []) {
          const trimmed = sql.trim();
          if (trimmed === "BEGIN") {
            inTx = true;
            txSteps = steps;
            txTitles = new Map(titles);
            queries.push({ sql: trimmed, values });
            return { rows: [], rowCount: 0 };
          }
          if (trimmed === "COMMIT") {
            if (inTx) {
              steps = txSteps;
              titles = txTitles;
              inTx = false;
            }
            queries.push({ sql: trimmed, values });
            return { rows: [], rowCount: 0 };
          }
          if (trimmed === "ROLLBACK") {
            inTx = false;
            queries.push({ sql: trimmed, values });
            return { rows: [], rowCount: 0 };
          }
          const out = exec(sql, values, inTx ? txSteps : steps, inTx ? txTitles : titles);
          if (inTx) {
            txSteps = out.nextSteps;
            txTitles = out.nextTitles;
          } else {
            steps = out.nextSteps;
            titles = out.nextTitles;
          }
          return out.result;
        },
        release() {
          if (released) return;
          released = true;
          releaseLock();
        },
      };
    },
    async end() {
      ended = true;
    },
  };

  return { pool, queries, isEnded: () => ended };
}

// 1. Run shared storage@1 conformance suite against SQLite.
runStorageSuite("storage-sqlite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "covel-storage-sqlite-"));
  const path = join(dir, "games.db");
  return {
    connect: () => storageSqlite(path),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
});

// 2. Run the exact same storage@1 conformance suite against PostgreSQL (mock pool, always active in pnpm check).
runStorageSuite("storage-postgres (mock pool)", async () => {
  const mock = createMockPgPool({
    onQuery(sql) {
      // Confirm user payloads are never interpolated into SQL text.
      assert.equal(sql.includes("DROP TABLE"), false);
      assert.equal(sql.includes("Harbour"), false);
    },
  });
  return {
    connect: () => storagePostgres("postgres://covel:secret@127.0.0.1:5432/covel", { pool: { ...mock.pool, end: async () => {} } }),
    cleanup: async () => { await mock.pool.end(); },
  };
});

test("storage-postgres scrubs credentials, maps PG error codes, retries init, and closes pool cleanly", async () => {
  assert.equal(isPostgresUrl("postgres://localhost/covel"), true);
  assert.equal(isPostgresUrl("postgresql://user:pw@127.0.0.1:5432/covel"), true);
  assert.equal(isPostgresUrl("/tmp/games.db"), false);
  assert.equal(isPostgresUrl(":memory:"), false);

  assert.equal(
    scrubPostgresUrl("connect failed for postgres://alice:S3cr3t!@127.0.0.1:5432/covel?password=AlsoSecret&sslmode=disable"),
    "connect failed for postgres://alice:***@127.0.0.1:5432/covel?password=***&sslmode=disable",
  );
  assert.equal(
    scrubPostgresUrl("postgresql://:onlypass@localhost/db password='quoted secret'"),
    "postgresql://:***@localhost/db password=***",
  );

  // Invalid URL throws without leaking password.
  assert.throws(
    () => storagePostgres("mysql://user:TopSecretPass@localhost/db"),
    (err: Error) => err.message.includes("Invalid PostgreSQL URL") && !err.message.includes("TopSecretPass"),
  );
  assert.throws(
    () => storagePostgres("postgres://user:TopSecretPass@[bad host/db"),
    (err: Error) => err.message.includes("Invalid PostgreSQL URL") && !err.message.includes("TopSecretPass"),
  );

  // Connection error during init scrubs both URL password and decoded literal password, then retries cleanly.
  let failOnce = true;
  let rollbacks = 0;
  let emitPoolError: ((error: Error) => void) | undefined;
  const mock = createMockPgPool();
  const flakyPool: PgPool = {
    query: (sql, values) => mock.pool.query(sql, values),
    on(event, listener) {
      if (event === "error") emitPoolError = listener;
    },
    async connect() {
      if (failOnce) {
        failOnce = false;
        throw new Error("password authentication failed for postgres://covel:p%40ssSecret@127.0.0.1:5432/covel (p@ssSecret)");
      }
      const client = await mock.pool.connect();
      return {
        async query(sql, values) {
          if (sql.trim() === "ROLLBACK") rollbacks++;
          if (sql.trim().startsWith("INSERT INTO steps") && (values?.[0] as string) === "dup-race") {
            throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
          }
          return client.query(sql, values);
        },
        release: () => client.release(),
      };
    },
    end: () => mock.pool.end(),
  };

  const store = storagePostgres("postgres://covel:p%40ssSecret@127.0.0.1:5432/covel", { pool: flakyPool });
  const kernel = createKernel({ plugins: [store] });

  // First call fails during init with scrubbed unavailable error.
  await assert.rejects(
    kernel.list(),
    (err: { code?: string; message?: string; retryable?: boolean }) =>
      err.code === "unavailable" &&
      err.retryable === true &&
      !err.message?.includes("p@ssSecret") &&
      !err.message?.includes("p%40ssSecret"),
  );

  // Next call retries init and succeeds.
  assert.deepEqual(await kernel.list(), []);

  // PG 23505 unique_violation maps to conflict and rolls back transaction.
  const append = store.provides.get("storage@1")!.methods.append!;
  await assert.rejects(
    append(
      {
        game: "dup-race",
        expected: 0,
        step: {
          v: 1,
          seq: 0,
          parent: null,
          time: "2026-01-01T00:00:00.000Z",
          call: { name: "x", input: null, from: { type: "kernel", id: "kernel" }, request: "r" },
          result: null,
          changes: [],
          shows: [],
        },
      },
      {},
    ),
    (err: { code?: string }) => err.code === "conflict",
  );
  assert.equal(rollbacks, 1);

  // Background pool error listener scrubs credentials when logging.
  const logged: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => logged.push(args.join(" "));
  try {
    emitPoolError?.(new Error("idle error for postgres://covel:p%40ssSecret@127.0.0.1:5432/covel p@ssSecret"));
  } finally {
    console.error = origError;
  }
  assert.equal(logged.length, 1);
  assert.equal(logged[0]!.includes("p@ssSecret"), false);
  assert.equal(logged[0]!.includes("p%40ssSecret"), false);

  await store.close();
  await store.close(); // idempotent
  assert.equal(mock.isEnded(), true);
});

test("resolveStorageTarget selects SQLite or PostgreSQL and isolates trust path from database URLs", async (t) => {
  // Default with no env var -> SQLite.
  assert.equal(resolveStorageTarget(undefined, "").kind, "sqlite");

  // COVEL_DATABASE_URL applies when --games is left at default.
  assert.deepEqual(resolveStorageTarget(undefined, "postgresql://u:p@127.0.0.1:5432/covel"), {
    kind: "postgres",
    url: "postgresql://u:p@127.0.0.1:5432/covel",
  });

  // Explicit --games SQLite path overrides COVEL_DATABASE_URL.
  assert.deepEqual(resolveStorageTarget("/tmp/custom.db", "postgres://u:p@127.0.0.1:5432/covel"), {
    kind: "sqlite",
    path: "/tmp/custom.db",
  });

  // Explicit --games postgres:// URL selects PostgreSQL.
  assert.deepEqual(resolveStorageTarget("postgres://u:p@127.0.0.1:5432/covel", ""), {
    kind: "postgres",
    url: "postgres://u:p@127.0.0.1:5432/covel",
  });

  // Invalid COVEL_DATABASE_URL fails without echoing the secret URL.
  assert.throws(
    () => resolveStorageTarget(undefined, "mysql://u:NeverPrintMe@host/db"),
    (err: Error) => err.message.includes("COVEL_DATABASE_URL") && !err.message.includes("NeverPrintMe"),
  );

  // createProgram with a Postgres URL does not leak credentials into pack/trust paths.
  const dir = await mkdtemp(join(tmpdir(), "covel-pg-prog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const program = await createProgram({
    games: "postgres://covel:SuperSecret99@127.0.0.1:1/covel",
    packs: join(dir, "packs"),
    models: join(dir, "models.json"),
  });
  await program.close();
  for (const error of program.packs.errors.values()) {
    assert.equal(error.includes("SuperSecret99"), false);
  }
});

test("storage-postgres handles checked-out client disconnect via pg.Pool without crashing, discards broken client once, and reconnects", async () => {
  let connectCount = 0;
  let failedOnce = false;
  let brokenClientId = 0;
  let retryClientId = 0;
  const releasedWith: unknown[] = [];

  class FakePgClient extends EventEmitter {
    readonly id = ++connectCount;
    connect(cb?: (err?: Error) => void) {
      queueMicrotask(() => cb?.());
    }
    end(cb?: (err?: Error) => void) {
      queueMicrotask(() => cb?.());
    }
    query(textOrConfig: string | { text: string; values?: unknown[] }, valuesOrCb?: unknown[] | ((err?: Error, res?: PgQueryResult) => void), maybeCb?: (err?: Error, res?: PgQueryResult) => void) {
      const sql = typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
      const cb = typeof valuesOrCb === "function" ? valuesOrCb : maybeCb;
      const finish = (err: Error | undefined, res?: PgQueryResult) => {
        if (cb) { queueMicrotask(() => cb(err, res)); return; }
        return err ? Promise.reject(err) : Promise.resolve(res!);
      };
      if (sql.trim().startsWith("INSERT INTO steps")) {
        if (!failedOnce) {
          failedOnce = true;
          brokenClientId = this.id;
          const err = new Error("Connection terminated unexpectedly for postgres://u:DisconnectSecret@127.0.0.1:5432/db");
          queueMicrotask(() => {
            this.emit("error", err);
            cb?.(err);
          });
          return cb ? undefined : Promise.reject(err);
        }
        retryClientId = this.id;
      }
      return finish(undefined, { rows: [], rowCount: 1 });
    }
  }

  const realPool = new pg.Pool({
    connectionString: "postgres://u:DisconnectSecret@127.0.0.1:5432/db",
    Client: FakePgClient as unknown as typeof pg.Client,
    max: 2,
  });
  const origConnect = realPool.connect.bind(realPool);
  const trackedPool: PgPool = {
    query: (text, values) => realPool.query(text, values) as Promise<PgQueryResult>,
    on: (ev, fn) => realPool.on(ev, fn),
    end: () => realPool.end(),
    async connect() {
      const client = (await origConnect()) as unknown as PgClient;
      const origRelease = client.release.bind(client);
      return Object.assign(client, {
        release(err?: Error | boolean) {
          releasedWith.push(err);
          origRelease(err);
        },
      });
    },
  };

  const store = storagePostgres("postgres://u:DisconnectSecret@127.0.0.1:5432/db", { pool: trackedPool });
  const append = store.provides.get("storage@1")!.methods.append!;
  const step0: Step = {
    v: 1, seq: 0, parent: null, time: "2026-01-01T00:00:00.000Z",
    call: { name: "kernel@1/create", input: { world: "mist-harbour", extensions: [] }, from: { type: "kernel", id: "kernel" }, request: "r0" },
    result: null, changes: [], shows: [],
  };

  // First append disconnects mid-INSERT while emitting "error" on the checked-out client.
  await assert.rejects(
    append({ game: "g1", expected: 0, step: step0 }, {}),
    (err: { code?: string; message?: string; retryable?: boolean }) =>
      err.code === "unavailable" && err.retryable === true && !err.message?.includes("DisconnectSecret"),
  );
  // Init released cleanly (undefined); broken append discarded the broken client with an Error exactly once!
  assert.equal(releasedWith.length, 2);
  assert.equal(releasedWith[0], undefined);
  assert.ok(releasedWith[1] instanceof Error);

  // Next call reconnects with a brand-new client (not the discarded brokenClientId) and succeeds!
  assert.equal(await append({ game: "g1", expected: 0, step: step0 }, {}), null);
  assert.notEqual(retryClientId, 0);
  assert.notEqual(retryClientId, brokenClientId);
  await store.close();
});

test("restore writes atomically across postgres, sqlite, memory and fallback stores while preserving real storage errors", async (t) => {
  const packs = findPacks({ worlds: fixtureWorlds });
  const world = await loadWorld(mistHarbourFolder, "en");
  const srcProg = await createProgram({ games: ":memory:", packs: fixtureWorlds, models: join(tmpdir(), "covel-no-models.json") });
  const srcGame = await srcProg.kernel.create({ id: "orig", ...world.start });
  assert.equal((await srcGame.call("main@1/respond", { text: "Walk the pier" })).ok, true);
  const exported = await save(srcProg.kernel, srcGame.id);
  assert.ok(exported.steps.length >= 2);

  // 1. PostgreSQL: fail on 2nd step INSERT -> rolls back step 0, list() stays empty, restore() surfaces unavailable (NOT missing_pack)!
  const mock = createMockPgPool();
  let insertCount = 0;
  const failSecondPool: PgPool = {
    query: (sql, values) => mock.pool.query(sql, values),
    end: () => mock.pool.end(),
    async connect() {
      const client = await mock.pool.connect();
      return {
        async query(sql, values) {
          if (sql.trim().startsWith("INSERT INTO steps") && ++insertCount === 2) {
            throw new Error("simulated pg write failure on step 2");
          }
          return client.query(sql, values);
        },
        release: (err) => client.release(err),
      };
    },
  };
  const pgStore = storagePostgres("postgres://u:p@127.0.0.1:5432/db", { pool: failSecondPool });
  const fullProg = await createProgram({ games: ":memory:", packs: fixtureWorlds, models: join(tmpdir(), "covel-no-models.json") });
  const { loadPlugins } = await import("../cli/plugins.ts");
  const loaded = await loadPlugins(fullProg.packs);
  const { modelDemo } = await import("../plugins/model-demo/index.ts");
  const pgFullKernel = createKernel({ plugins: [pgStore, modelDemo(), ...loaded.plugins], texts: loaded.texts });
  await assert.rejects(
    restore(pgFullKernel, fullProg.packs, exported),
    (err) => toFailure(err).code === "unavailable",
  );
  assert.deepEqual(await pgFullKernel.list(), [], "failed postgres restore must leave zero partial games");
  await pgStore.close();

  // 2. Memory storage: tight maxBytes rejecting step 2 -> atomic rollback, surfaces save_too_large, list() empty!
  const step0Bytes = Buffer.byteLength(JSON.stringify(exported.steps[0]), "utf8");
  const tightMem = createMemoryStorage({ maxBytes: step0Bytes + 10 });
  const memKernel = createKernel({ plugins: [tightMem.plugin, modelDemo(), ...loaded.plugins], texts: loaded.texts });
  await assert.rejects(
    restore(memKernel, fullProg.packs, exported),
    (err) => toFailure(err).code === "save_too_large",
  );
  assert.deepEqual(await memKernel.list(), []);
  assert.deepEqual(tightMem.stats(), { games: 0, steps: 0, bytes: 0 });

  // 3. SQLite: atomic restore succeeds on valid 2-step save, and duplicate seq fails atomically with 0 leftover steps!
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-sqlite-atomic-"));
  clean.dir(dir);
  const sqliteStore = storageSqlite(join(dir, "games.db"));
  clean.add(() => sqliteStore.close());
  const sqliteKernel = createKernel({ plugins: [sqliteStore, modelDemo(), ...loaded.plugins], texts: loaded.texts });
  const badSteps = [exported.steps[0]!, { ...exported.steps[1]!, seq: 0 }];
  await assert.rejects(
    sqliteStore.provides.get("storage@1")!.methods.restore!({ game: "atomic-bad", steps: badSteps }, {}),
    (err) => toFailure(err).code === "conflict",
  );
  assert.deepEqual(await sqliteKernel.list(), []);
  const okRestored = await restore(sqliteKernel, packs, exported);
  assert.equal(okRestored.steps().length, srcGame.steps().length);

  // 4. Custom storage@1 lacking atomic restore is rejected BEFORE writing (never appends or calls remove)!
  const legacyMap = new Map<string, Step[]>();
  let legacyAppends = 0;
  let legacyRemoves = 0;
  const legacyStore = definePlugin({ id: "test.legacy", scope: "host" }).provide(storage, {
    async append({ game, expected, step }) {
      legacyAppends++;
      const list = legacyMap.get(game) ?? [];
      if (list.length !== expected) throw fail("conflict", "exists");
      list.push(step);
      legacyMap.set(game, list);
      return null;
    },
    read: async ({ game }) => legacyMap.get(game) ?? [],
    rename: async () => null,
    remove: async ({ game }) => { legacyRemoves++; legacyMap.delete(game); return null; },
    list: async () => [...legacyMap.entries()].map(([game, steps]) => ({ game, time: steps.at(-1)!.time, origin: steps[0]!.call.input })),
  });
  const legacyKernel = createKernel({ plugins: [legacyStore, modelDemo(), ...loaded.plugins], texts: loaded.texts });
  await assert.rejects(
    restore(legacyKernel, fullProg.packs, exported),
    (err) => toFailure(err).code === "unavailable",
  );
  assert.equal(legacyAppends, 0, "must refuse before writing any step when storage lacks atomic restore");
  assert.equal(legacyRemoves, 0, "must never call compensating remove() on missing restore");

  // 5. Concurrent restore race to the exact same game ID: one wins, one gets conflict, winner stays 100% intact!
  const raceMock = createMockPgPool();
  const raceStoreA = storagePostgres("postgres://u:p@127.0.0.1:5432/db", { pool: { ...raceMock.pool, end: async () => {} } });
  const raceStoreB = storagePostgres("postgres://u:p@127.0.0.1:5432/db", { pool: { ...raceMock.pool, end: async () => {} } });
  const raceA = createKernel({ plugins: [raceStoreA, modelDemo(), ...loaded.plugins], texts: loaded.texts });
  const raceB = createKernel({ plugins: [raceStoreB, modelDemo(), ...loaded.plugins], texts: loaded.texts });
  const [resA, resB] = await Promise.allSettled([
    raceA.restore("same-race-id", exported.steps),
    raceB.restore("same-race-id", exported.steps),
  ]);
  const wins = [resA, resB].filter((r) => r.status === "fulfilled");
  const losses = [resA, resB].filter((r): r is PromiseRejectedResult => r.status === "rejected");
  assert.equal(wins.length, 1);
  assert.equal(losses.length, 1);
  assert.equal(toFailure(losses[0]!.reason).code, "conflict");
  assert.deepEqual((await raceA.list()).map((g) => g.game), ["same-race-id"]);
  assert.equal((await raceA.open("same-race-id")).steps().length, srcGame.steps().length);
  await raceMock.pool.end();
});

test("storage-postgres acquires migration and per-game advisory locks after BEGIN and before table queries with exact params", async () => {
  const mock = createMockPgPool();
  const store = storagePostgres("postgres://u:p@127.0.0.1:5432/db", { pool: mock.pool });
  const m = store.provides.get("storage@1")!.methods;
  const mkStep = (seq: number): Step => ({
    v: 1, seq, parent: seq === 0 ? null : seq - 1, time: "2026-01-01T00:00:00.000Z",
    call: { name: "kernel@1/create", input: { world: "mist-harbour", extensions: [] }, from: { type: "kernel", id: "kernel" }, request: `r${seq}` },
    result: null, changes: [], shows: [],
  });

  await m.append!({ game: "game-a", expected: 0, step: mkStep(0) }, {});
  await m.restore!({ game: "game-b", steps: [mkStep(0), mkStep(1)] }, {});
  await m.rename!({ game: "game-a", title: "Harbour" }, {});
  await m.remove!({ game: "game-a" }, {});

  // Split recorded queries into BEGIN..COMMIT transactions.
  const txs: { sql: string; values: unknown[] }[][] = [];
  let cur: { sql: string; values: unknown[] }[] | undefined;
  for (const q of mock.queries) {
    if (q.sql === "BEGIN") { cur = [q]; continue; }
    if (cur) {
      cur.push(q);
      if (q.sql === "COMMIT" || q.sql === "ROLLBACK") { txs.push(cur); cur = undefined; }
    }
  }

  assert.equal(txs.length, 5, "expected init, append, restore, rename, remove transactions");
  // 0: migration init lock
  assert.equal(txs[0]![0]!.sql, "BEGIN");
  assert.equal(txs[0]![1]!.sql, "SELECT pg_advisory_xact_lock(hashtext('covel_storage_init'))");
  assert.deepEqual(txs[0]![1]!.values, []);
  assert.match(txs[0]![2]!.sql, /^CREATE TABLE IF NOT EXISTS steps/);
  // 1..4: per-game write ops lock with exact [game] immediately after BEGIN and before table access
  const expectedOps: [string, RegExp][] = [
    ["game-a", /^INSERT INTO steps/],
    ["game-b", /^INSERT INTO steps/],
    ["game-a", /^SELECT 1 FROM steps/],
    ["game-a", /^DELETE FROM steps/],
  ];
  for (let i = 0; i < expectedOps.length; i++) {
    const tx = txs[i + 1]!;
    const [gameId, firstTableOp] = expectedOps[i]!;
    assert.equal(tx[0]!.sql, "BEGIN");
    assert.equal(tx[1]!.sql, "SELECT pg_advisory_xact_lock(hashtext($1))");
    assert.deepEqual(tx[1]!.values, [gameId]);
    assert.match(tx[2]!.sql, firstTableOp);
  }
  await store.close();
});

function buildScopedSchemaUrl(baseUrl: string, schema: string): string {
  const parsed = new URL(baseUrl);
  const existing = parsed.searchParams.get("options")?.trim();
  const opt = `-c search_path=${schema}`;
  parsed.searchParams.set("options", existing ? `${existing} ${opt}` : opt);
  return parsed.toString();
}

async function createIsolatedSchema(admin: Pick<PgPool, "query">, baseUrl: string) {
  const schema = `covel_test_${randomBytes(8).toString("hex")}`;
  await admin.query(`CREATE SCHEMA "${schema}"`);
  return {
    schema,
    url: buildScopedSchemaUrl(baseUrl, schema),
    async cleanup() {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    },
  };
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
  assert.equal(sentinelSchemas.has(iso.schema), true);
  await iso.cleanup();
  assert.equal(sentinelSchemas.has(iso.schema), false);
  // Sentinel tables in public schema are completely untouched and no DROP TABLE was ever issued!
  assert.deepEqual([...sentinelSchemas.get("public")!].sort(), ["steps", "titles"]);
  assert.equal(executed.some((s) => /DROP TABLE/i.test(s)), false);
});

// 3. Real local PostgreSQL test suite (runs when COVEL_TEST_POSTGRES_URL is set).
const liveUrl = process.env.COVEL_TEST_POSTGRES_URL?.trim();
if (liveUrl) {
  const baseLiveUrl = liveUrl;
  async function openIsolatedLiveSchema() {
    const admin = new pg.Pool({ connectionString: baseLiveUrl });
    const iso = await createIsolatedSchema(admin, baseLiveUrl);
    return {
      ...iso,
      async cleanup() {
        try { await iso.cleanup(); } finally { await admin.end(); }
      },
    };
  }

  runStorageSuite("storage-postgres (live PostgreSQL)", async () => {
    const iso = await openIsolatedLiveSchema();
    return {
      connect: () => storagePostgres(iso.url),
      cleanup: () => iso.cleanup(),
    };
  });

  test("storage-postgres (live PostgreSQL): createProgram plays, undoes, and reopens mist-harbour in isolated schema without touching sentinel tables", async (t) => {
    const clean = cleanup(t);
    const dir = await mkdtemp(join(tmpdir(), "covel-pg-live-"));
    clean.dir(dir);
    const sentinel = await openIsolatedLiveSchema();
    clean.add(() => sentinel.cleanup());
    const iso = await openIsolatedLiveSchema();
    clean.add(() => iso.cleanup());

    // Place a sentinel table with the same names in another schema and verify test cleanup leaves it intact.
    const sentinelPool = new pg.Pool({ connectionString: sentinel.url });
    clean.add(() => sentinelPool.end());
    await sentinelPool.query("CREATE TABLE steps (sentinel TEXT)");
    await sentinelPool.query("INSERT INTO steps (sentinel) VALUES ('keep-me')");

    const worldFolder = mistHarbourFolder;
    const prog1 = await createProgram({ games: iso.url, packs: join(dir, "packs"), models: join(dir, "models.json") });
    clean.add(() => prog1.close());
    const world = await loadWorld(worldFolder, "en");
    const game = await prog1.kernel.create({ id: "live-harbour", ...world.start, first: undefined });
    assert.equal((await game.call("main@1/respond", { text: "Ring the lighthouse bell" })).ok, true);
    assert.equal((await game.call("kernel@1/undo", null)).ok, true);
    assert.equal((await game.call("main@1/respond", { text: "Read the letter again" })).ok, true);

    const prog2 = await createProgram({ games: iso.url, packs: join(dir, "packs"), models: join(dir, "models.json") });
    clean.add(() => prog2.close());
    const reopened = await prog2.kernel.open("live-harbour");
    assert.deepEqual(reopened.steps(), game.steps());
    assert.deepEqual((await prog2.kernel.list()).map((g) => g.game), ["live-harbour"]);

    const check = await sentinelPool.query("SELECT sentinel FROM steps");
    assert.deepEqual(check.rows, [{ sentinel: "keep-me" }]);
  });
}
