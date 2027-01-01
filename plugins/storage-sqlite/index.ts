import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { definePlugin, fail, storage } from "#kernel";
import { decodeLog, encodeStep } from "#contracts/storage";

const V1_TABLES = ["sessions", "turns", "turn_results", "turn_messages", "plugin_data", "state_snapshots", "lorebook_entries"];

function isWalHeader(path: string): boolean {
  const buf = Buffer.alloc(20);
  const fd = openSync(path, "r");
  try {
    return readSync(fd, buf, 0, 20, 0) === 20 && buf.subarray(0, 16).toString("latin1") === "SQLite format 3\0" && (buf[18] === 2 || buf[19] === 2);
  } finally {
    closeSync(fd);
  }
}

function assertNotV1Database(path: string): void {
  if (path === ":memory:" || !existsSync(path)) return;
  let probe: DatabaseSync | undefined;
  let tempDir: string | undefined;
  try {
    const wal = isWalHeader(path);
    const hasWal = existsSync(`${path}-wal`);
    const hasShm = existsSync(`${path}-shm`);
    if (wal && !hasWal && !hasShm) {
      // Cleanly closed WAL DB: immutable URI reads tables without creating -wal/-shm sidecars.
      probe = new DatabaseSync(`${pathToFileURL(resolve(path)).href}?immutable=1`, { readOnly: true });
    } else if (wal && hasWal && !hasShm) {
      // Uncheckpointed -wal without -shm: probe a temp copy so no -shm is created in the original directory.
      tempDir = mkdtempSync(join(tmpdir(), "covel-sqlite-probe-"));
      const copyDb = join(tempDir, "probe.db");
      copyFileSync(path, copyDb);
      copyFileSync(`${path}-wal`, `${copyDb}-wal`);
      probe = new DatabaseSync(copyDb, { readOnly: true });
    } else {
      probe = new DatabaseSync(path, { readOnly: true });
    }
    probe.exec("PRAGMA busy_timeout = 150");
    const rows = probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    const names = new Set(rows.map((r) => r.name));
    if (!names.has("steps") && V1_TABLES.some((t) => names.has(t))) {
      throw fail("v1_save", "This SQLite file is a legacy Covel V1 database and cannot be converted. Play it in Covel V1, or start a new game here.");
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "v1_save") throw error;
    throw fail("unavailable", `Could not inspect SQLite database: ${error instanceof Error ? error.message : String(error)}`, { retryable: true });
  } finally {
    probe?.close();
    if (tempDir) try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

/** All games in one SQLite file; ":memory:" keeps them only while the program runs. */
export function storageSqlite(path: string) {
  assertNotV1Database(path);
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // WAL lets several programs read and write; FULL means a confirmed step also survives a power cut.
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS steps (
      game TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time TEXT NOT NULL,
      step TEXT NOT NULL,
      PRIMARY KEY (game, seq)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS titles (
      game TEXT PRIMARY KEY,
      title TEXT NOT NULL
    ) STRICT;
  `);
  // One statement, so two programs can never both add the same step.
  const append = db.prepare(`
    INSERT INTO steps SELECT :game, :expected, :time, :step
    WHERE :expected = (SELECT coalesce(max(seq) + 1, 0) FROM steps WHERE game = :game)
      AND (:expected = 0 OR :generation IS (SELECT step ->> '$.generation' FROM steps WHERE game = :game AND seq = 0))
  `);
  const read = db.prepare("SELECT step FROM steps WHERE game = ? ORDER BY seq");
  const head = db.prepare(`
    SELECT step ->> '$.generation' AS generation, (SELECT max(seq) + 1 FROM steps WHERE game = :game) AS length
    FROM steps WHERE game = :game AND seq = 0`);
  const exists = db.prepare("SELECT 1 FROM steps WHERE game = ? LIMIT 1");
  const setTitle = db.prepare("INSERT INTO titles (game, title) VALUES (?, ?) ON CONFLICT(game) DO UPDATE SET title = excluded.title");
  const clearTitle = db.prepare("DELETE FROM titles WHERE game = ?");
  const remove = db.prepare("DELETE FROM steps WHERE game = ?");
  const list = db.prepare(`
    SELECT steps.game, steps.time, max(steps.seq), titles.title,
      (SELECT first.step -> '$.call.input' FROM steps first WHERE first.game = steps.game AND first.seq = 0) AS origin
    FROM steps LEFT JOIN titles ON titles.game = steps.game
    GROUP BY steps.game ORDER BY steps.time DESC
  `);

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    db.close();
  };

  const plugin = definePlugin({ id: "official.storage-sqlite", scope: "host" }).provide(storage, {
    async append({ game, generation, expected, step }) {
      const { changes } = append.run({ game, generation, expected, time: step.time, step: encodeStep(step, generation) });
      if (changes !== 1) throw fail("conflict", `Another program has added to game ${game}`);
      return null;
    },
    async restore({ game, generation, steps }) {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const step of steps) {
          const { changes } = append.run({ game, generation, expected: step.seq, time: step.time, step: encodeStep(step, generation) });
          if (changes !== 1) throw fail("conflict", `Another program has added to game ${game}`);
        }
        db.exec("COMMIT");
        return null;
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch {}
        throw error;
      }
    },
    read: async ({ game }) => decodeLog(read.all(game)),
    head: async ({ game }) => head.get({ game }) as { generation: string | null; length: number } | undefined ?? null,
    async rename({ game, title }) {
      if (!exists.get(game)) throw fail("not_found", `No game ${game}`);
      const trimmed = title.trim();
      if (trimmed) setTitle.run(game, trimmed);
      else clearTitle.run(game);
      return null;
    },
    async remove({ game }) {
      db.exec("BEGIN IMMEDIATE");
      try {
        remove.run(game);
        clearTitle.run(game);
        db.exec("COMMIT");
        return null;
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch {}
        throw error;
      }
    },
    list: async () =>
      list.all().map((row) => ({
        game: row.game as string,
        time: row.time as string,
        origin: JSON.parse(row.origin as string),
        ...(typeof row.title === "string" ? { title: row.title } : {}),
      })),
  });

  return Object.assign(plugin, { close });
}
