import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { definePlugin, fail, storage, type Step } from "#kernel";

const V1_TABLES = ["sessions", "turns", "turn_results", "turn_messages", "plugin_data", "state_snapshots", "lorebook_entries"];

function assertNotV1Database(path: string): void {
  if (path === ":memory:" || !existsSync(path)) return;
  let probe: DatabaseSync | undefined;
  try {
    probe = new DatabaseSync(path, { readOnly: true });
    probe.exec("PRAGMA busy_timeout = 150");
    const rows = probe.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    const names = new Set(rows.map((r) => r.name));
    if (!names.has("steps") && V1_TABLES.some((t) => names.has(t))) {
      throw fail("v1_save", "This SQLite file is a Covel V1 database and cannot be converted. Play it in Covel V1, or start a new game in V3.");
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "v1_save") throw error;
    throw fail("unavailable", `Could not inspect SQLite database: ${error instanceof Error ? error.message : String(error)}`, { retryable: true });
  } finally {
    probe?.close();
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
  `);
  const read = db.prepare("SELECT step FROM steps WHERE game = ? ORDER BY seq");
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

  return definePlugin({ id: "official.storage-sqlite", scope: "host" }).provide(storage, {
    async append({ game, expected, step }) {
      const { changes } = append.run({ game, expected, time: step.time, step: JSON.stringify(step) });
      if (changes !== 1) throw fail("conflict", `Another program has added to game ${game}`);
      return null;
    },
    async restore({ game, steps }) {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const step of steps) {
          const { changes } = append.run({ game, expected: step.seq, time: step.time, step: JSON.stringify(step) });
          if (changes !== 1) throw fail("conflict", `Another program has added to game ${game}`);
        }
        db.exec("COMMIT");
        return null;
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch {}
        throw error;
      }
    },
    read: async ({ game }) => read.all(game).map((row) => JSON.parse(row.step as string) as Step),
    async rename({ game, title }) {
      if (!exists.get(game)) throw fail("not_found", `No game ${game}`);
      const trimmed = title.trim();
      if (trimmed) setTitle.run(game, trimmed);
      else clearTitle.run(game);
      return null;
    },
    async remove({ game }) {
      remove.run(game);
      clearTitle.run(game);
      return null;
    },
    list: async () =>
      list.all().map((row) => ({
        game: row.game as string,
        time: row.time as string,
        origin: JSON.parse(row.origin as string),
        ...(typeof row.title === "string" ? { title: row.title } : {}),
      })),
  });
}
