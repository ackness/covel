import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { createKernel, type Step } from "#kernel";
import { createProgram, loadWorld, resolveStorageTarget } from "../cli/program.ts";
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

// 3. Real local PostgreSQL test suite (runs when COVEL_TEST_POSTGRES_URL is set).
const liveUrl = process.env.COVEL_TEST_POSTGRES_URL?.trim();
if (liveUrl) {
  async function resetLiveDb(url: string): Promise<void> {
    const admin = new pg.Pool({ connectionString: url });
    try {
      await admin.query("DROP TABLE IF EXISTS titles, steps");
    } finally {
      await admin.end();
    }
  }

  runStorageSuite("storage-postgres (live PostgreSQL)", async () => {
    await resetLiveDb(liveUrl);
    return {
      connect: () => storagePostgres(liveUrl),
      cleanup: () => resetLiveDb(liveUrl),
    };
  });

  test("storage-postgres (live PostgreSQL): createProgram plays, undoes, and reopens mist-harbour", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "covel-pg-live-"));
    t.after(async () => {
      await resetLiveDb(liveUrl);
      await rm(dir, { recursive: true, force: true });
    });
    await resetLiveDb(liveUrl);

    const worldFolder = join(import.meta.dirname, "../worlds/mist-harbour");
    const prog1 = await createProgram({ games: liveUrl, packs: join(dir, "packs"), models: join(dir, "models.json") });
    t.after(() => prog1.close());
    const world = await loadWorld(worldFolder, "en");
    const game = await prog1.kernel.create({ id: "live-harbour", ...world.start, first: undefined });
    assert.equal((await game.call("main@1/respond", { text: "Ring the lighthouse bell" })).ok, true);
    assert.equal((await game.call("kernel@1/undo", null)).ok, true);
    assert.equal((await game.call("main@1/respond", { text: "Read the letter again" })).ok, true);

    const prog2 = await createProgram({ games: liveUrl, packs: join(dir, "packs"), models: join(dir, "models.json") });
    t.after(() => prog2.close());
    const reopened = await prog2.kernel.open("live-harbour");
    assert.deepEqual(reopened.steps(), game.steps());
    assert.deepEqual((await prog2.kernel.list()).map((g) => g.game), ["live-harbour"]);
  });
}
