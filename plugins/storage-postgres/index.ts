import pg from "pg";
import { CovelError, definePlugin, fail, storage, type Json, type Plugin } from "#kernel";
import { decodeLog, encodeStep } from "#contracts/storage";

export type PgQueryResult = { rows: Record<string, unknown>[]; rowCount: number | null };
export type PgClient = {
  query(text: string, values?: unknown[]): Promise<PgQueryResult>;
  release(err?: Error | boolean): void;
  on?(event: "error", listener: (error: Error) => void): unknown;
  off?(event: "error", listener: (error: Error) => void): unknown;
  removeListener?(event: "error", listener: (error: Error) => void): unknown;
};
export type PgPool = {
  query(text: string, values?: unknown[]): Promise<PgQueryResult>;
  connect(): Promise<PgClient>;
  end(): Promise<void>;
  on?(event: "error", listener: (error: Error) => void): unknown;
};

export type StoragePostgresOptions = {
  /** Custom pool or test double; when omitted, a pg.Pool is created from the URL. */
  pool?: PgPool;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
};

export type PostgresStoragePlugin = Plugin & { close(): Promise<void> };

/** True when a storage target string is a PostgreSQL connection URL. */
export function isPostgresUrl(value: string): boolean {
  return /^postgres(?:ql)?:\/\//i.test(value.trim());
}

/** Redacts passwords from PostgreSQL URLs and connection strings before logging or throwing. */
export function scrubPostgresUrl(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s@:?#]*):[^/\s@#]*@/gi, "$1:***@")
    .replace(/([?&]password)=[^&\s#]+/gi, "$1=***")
    .replace(/(^|[\s;,])(password)\s*=\s*(?:'[^']*'|"[^"]*"|[^\s&;#]+)/gi, "$1$2=***");
}

function extractSecrets(url: string): string[] {
  const parsed = URL.parse(url);
  if (!parsed) return [];
  const found = new Set<string>();
  if (parsed.password) {
    found.add(parsed.password);
    try { found.add(decodeURIComponent(parsed.password)); } catch {}
  }
  const qp = parsed.searchParams.get("password");
  if (qp) found.add(qp);
  return [...found].filter(Boolean).sort((a, b) => b.length - a.length);
}

const INIT_LOCK = "SELECT pg_advisory_xact_lock(hashtext('covel_storage_init'))";
const CREATE_STEPS = `
  CREATE TABLE IF NOT EXISTS steps (
    game TEXT NOT NULL,
    seq INTEGER NOT NULL,
    time TEXT NOT NULL,
    step JSONB NOT NULL,
    PRIMARY KEY (game, seq)
  )`;
const CREATE_TITLES = `
  CREATE TABLE IF NOT EXISTS titles (
    game TEXT PRIMARY KEY,
    title TEXT NOT NULL
  )`;
const LOCK_GAME = "SELECT pg_advisory_xact_lock(hashtext($1))";
const APPEND_STEP = `
  INSERT INTO steps (game, seq, time, step)
  SELECT $1, $2, $3, $4::jsonb
  WHERE $2::integer = (SELECT coalesce(max(seq) + 1, 0) FROM steps WHERE game = $1)
    AND ($2 = 0 OR $5::text IS NOT DISTINCT FROM (SELECT step ->> 'generation' FROM steps WHERE game = $1 AND seq = 0))`;
const READ_STEPS = "SELECT step FROM steps WHERE game = $1 ORDER BY seq";
const READ_HEAD = `
  SELECT step ->> 'generation' AS generation, (SELECT max(seq) + 1 FROM steps WHERE game = $1) AS length
  FROM steps WHERE game = $1 AND seq = 0`;
const GAME_EXISTS = "SELECT 1 FROM steps WHERE game = $1 LIMIT 1";
const SET_TITLE = "INSERT INTO titles (game, title) VALUES ($1, $2) ON CONFLICT (game) DO UPDATE SET title = excluded.title";
const CLEAR_TITLE = "DELETE FROM titles WHERE game = $1";
const REMOVE_STEPS = "DELETE FROM steps WHERE game = $1";
const LIST_GAMES = `
  SELECT latest.game, latest.time, t.title, origin.step -> 'call' -> 'input' AS origin
  FROM (
    SELECT DISTINCT ON (game) game, time, seq
    FROM steps
    ORDER BY game, seq DESC
  ) latest
  JOIN steps origin ON origin.game = latest.game AND origin.seq = 0
  LEFT JOIN titles t ON t.game = latest.game
  ORDER BY latest.time DESC, latest.game ASC`;

/** All games in one PostgreSQL database, using the same storage@1 contract as SQLite. */
export function storagePostgres(url: string, options: StoragePostgresOptions = {}): PostgresStoragePlugin {
  const trimmedUrl = url.trim();
  if (!options.pool && (!isPostgresUrl(trimmedUrl) || !URL.parse(trimmedUrl))) {
    throw new Error(`Invalid PostgreSQL URL: ${scrubPostgresUrl(trimmedUrl)}`);
  }

  const secrets = extractSecrets(trimmedUrl);
  const scrub = (error: unknown): string => {
    let message = error instanceof Error ? error.message : String(error);
    for (const secret of secrets) message = message.replaceAll(secret, "***");
    return scrubPostgresUrl(message);
  };

  const pool: PgPool =
    options.pool ??
    new pg.Pool({
      connectionString: trimmedUrl,
      // Let short-lived CLI commands exit cleanly when no query is active.
      allowExitOnIdle: true,
      max: options.max ?? 10,
      idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
      connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
    });
  pool.on?.("error", (error) => console.error(`storage-postgres: ${scrub(error)}`));

  function translateError(error: unknown, game?: string): never {
    if (error instanceof CovelError) throw error;
    if (game && typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505")
      throw fail("conflict", `Another program has added to game ${game}`);
    throw fail("unavailable", scrub(error), { retryable: true });
  }

  async function withTx<T>(fn: (client: PgClient) => Promise<T>, game?: string): Promise<T> {
    let client: PgClient;
    try {
      client = await pool.connect();
    } catch (error) {
      translateError(error, game);
    }
    let clientError: Error | undefined;
    let released = false;
    const onClientError = (err: Error) => { clientError ??= err; };
    const releaseOnce = (err?: Error | boolean) => {
      if (released) return;
      released = true;
      if (client.off) client.off("error", onClientError);
      else client.removeListener?.("error", onClientError);
      client.release(err);
    };
    client.on?.("error", onClientError);
    try {
      await client.query("BEGIN");
      const value = await fn(client);
      await client.query("COMMIT");
      releaseOnce(clientError);
      return value;
    } catch (error) {
      let discard: Error | boolean | undefined = clientError;
      if (!discard) {
        try { await client.query("ROLLBACK"); } catch (rbErr) {
          discard = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        }
      }
      if (!discard && !(error instanceof CovelError)) {
        const pgCode = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
        if (typeof pgCode !== "string" || !/^[0-9A-Z]{5}$/.test(pgCode) || pgCode.startsWith("08") || pgCode.startsWith("57P")) {
          discard = error instanceof Error ? error : new Error(String(error));
        }
      }
      releaseOnce(discard);
      translateError(clientError ?? error, game);
    } finally {
      releaseOnce(clientError);
    }
  }

  let ready: Promise<void> | undefined;
  async function ensureReady(): Promise<void> {
    if (!ready) {
      ready = withTx(async (client) => {
        await client.query(INIT_LOCK);
        await client.query(CREATE_STEPS);
        await client.query(CREATE_TITLES);
      }).catch((error) => {
        ready = undefined;
        throw error;
      });
    }
    await ready;
  }

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    await pool.end();
  }

  const plugin = definePlugin({ id: "official.storage-postgres", scope: "host" }).provide(storage, {
    async append({ game, generation, expected, step }) {
      await ensureReady();
      return withTx(async (client) => {
        await client.query(LOCK_GAME, [game]);
        const { rowCount } = await client.query(APPEND_STEP, [game, expected, step.time, encodeStep(step, generation), generation]);
        if (rowCount !== 1) throw fail("conflict", `Another program has added to game ${game}`);
        return null;
      }, game);
    },
    async restore({ game, generation, steps }) {
      await ensureReady();
      return withTx(async (client) => {
        await client.query(LOCK_GAME, [game]);
        for (const step of steps) {
          const { rowCount } = await client.query(APPEND_STEP, [game, step.seq, step.time, encodeStep(step, generation), generation]);
          if (rowCount !== 1) throw fail("conflict", `Another program has added to game ${game}`);
        }
        return null;
      }, game);
    },
    async head({ game }) {
      await ensureReady();
      try {
        const { rows } = await pool.query(READ_HEAD, [game]);
        return rows[0] as { generation: string | null; length: number } | undefined ?? null;
      } catch (error) { translateError(error, game); }
    },
    async read({ game }) {
      await ensureReady();
      try {
        const { rows } = await pool.query(READ_STEPS, [game]);
        return decodeLog(rows);
      } catch (error) {
        translateError(error, game);
      }
    },
    async rename({ game, title }) {
      await ensureReady();
      return withTx(async (client) => {
        await client.query(LOCK_GAME, [game]);
        const found = await client.query(GAME_EXISTS, [game]);
        if (found.rows.length === 0) throw fail("not_found", `No game ${game}`);
        const trimmed = title.trim();
        if (trimmed) await client.query(SET_TITLE, [game, trimmed]);
        else await client.query(CLEAR_TITLE, [game]);
        return null;
      }, game);
    },
    async remove({ game }) {
      await ensureReady();
      return withTx(async (client) => {
        await client.query(LOCK_GAME, [game]);
        await client.query(REMOVE_STEPS, [game]);
        await client.query(CLEAR_TITLE, [game]);
        return null;
      }, game);
    },
    async list() {
      await ensureReady();
      try {
        const { rows } = await pool.query(LIST_GAMES);
        return rows.map((row) => ({
          game: row.game as string,
          time: row.time as string,
          origin: (row.origin ?? null) as Json,
          ...(typeof row.title === "string" ? { title: row.title } : {}),
        }));
      } catch (error) {
        translateError(error);
      }
    },
  });

  return Object.assign(plugin, { close });
}
