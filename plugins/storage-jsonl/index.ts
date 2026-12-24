import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { definePlugin, fail, storage, type Step } from "#kernel";

/** One file per game, one line per step. */
export function storageJsonl(directory: string) {
  const path = (game: string) => {
    if (!/^[A-Za-z0-9_-]+$/.test(game)) throw fail("invalid_input", `Bad game id: ${game}`);
    return join(directory, `${game}.jsonl`);
  };

  /** A last line without a line break was cut off by a crash and never counted as stored. */
  async function load(game: string): Promise<{ lines: string[]; bytes: number }> {
    const text = await readFile(path(game), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const whole = text.slice(0, text.lastIndexOf("\n") + 1);
    return { lines: whole.split("\n").slice(0, -1), bytes: Buffer.byteLength(whole) };
  }

  return definePlugin({ id: "official.storage-jsonl", scope: "host" }).provide(storage, {
    async append({ game, expected, step }) {
      await mkdir(directory, { recursive: true });
      const { lines, bytes } = await load(game);
      if (lines.length !== expected)
        throw fail("conflict", `Game ${game} has ${lines.length} steps, not ${expected}; is it open elsewhere?`);
      const file = await open(path(game), lines.length === 0 ? "w" : "r+");
      try {
        await file.truncate(bytes);
        await file.write(`${JSON.stringify(step)}\n`, bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      return null;
    },
    async read({ game }) {
      const { lines } = await load(game);
      return lines.map((line, index) => {
        try {
          return JSON.parse(line) as Step;
        } catch {
          throw fail("internal", `Game ${game} is damaged at step ${index}`);
        }
      });
    },
  });
}
