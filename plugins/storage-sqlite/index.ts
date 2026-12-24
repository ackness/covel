import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { definePlugin, fail, storage, type Step } from "#kernel";

/** All games in one SQLite file; ":memory:" keeps them only while the program runs. */
export function storageSqlite(path: string) {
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
  `);
  // One statement, so two programs can never both add the same step.
  const append = db.prepare(`
    INSERT INTO steps SELECT :game, :expected, :time, :step
    WHERE :expected = (SELECT coalesce(max(seq) + 1, 0) FROM steps WHERE game = :game)
  `);
  const read = db.prepare("SELECT step FROM steps WHERE game = ? ORDER BY seq");
  const remove = db.prepare("DELETE FROM steps WHERE game = ?");
  const list = db.prepare(`
    SELECT game, time, max(seq), (SELECT first.step -> '$.call.input' FROM steps first
      WHERE first.game = steps.game AND first.seq = 0) AS origin
    FROM steps GROUP BY game ORDER BY time DESC
  `);

  return definePlugin({ id: "official.storage-sqlite", scope: "host" }).provide(storage, {
    async append({ game, expected, step }) {
      const { changes } = append.run({ game, expected, time: step.time, step: JSON.stringify(step) });
      if (changes !== 1) throw fail("conflict", `Another program has added to game ${game}`);
      return null;
    },
    read: async ({ game }) => read.all(game).map((row) => JSON.parse(row.step as string) as Step),
    async remove({ game }) {
      remove.run(game);
      return null;
    },
    list: async () => list.all().map((row) => ({ game: row.game as string, time: row.time as string, origin: JSON.parse(row.origin as string) })),
  });
}
