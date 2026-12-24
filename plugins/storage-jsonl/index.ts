import { appendFile, mkdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { definePlugin, fail, storage, type Step } from "#kernel";

/** A write takes milliseconds, so an old lock is a leftover even if its process number is in use again. */
async function isHeld(lock: string): Promise<boolean> {
  try {
    if (Date.now() - (await stat(lock)).mtimeMs > 10_000) return false;
    process.kill(Number(await readFile(lock, "utf8")) || process.pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

  /** Keeps two programs from writing at the same moment. The lock of a program that died does not count. */
  async function locked<T>(game: string, work: () => Promise<T>): Promise<T> {
    const lock = `${path(game)}.lock`;
    const take = () => writeFile(lock, String(process.pid), { flag: "wx" }).then(() => true, () => false);
    if (!(await take())) {
      if (await isHeld(lock)) throw fail("conflict", `Another program is writing game ${game}`, { retryable: true });
      await rm(lock, { force: true });
      if (!(await take())) throw fail("conflict", `Another program is writing game ${game}`, { retryable: true });
    }
    try {
      return await work();
    } finally {
      await rm(lock, { force: true });
    }
  }

  return definePlugin({ id: "official.storage-jsonl", scope: "host" }).provide(storage, {
    async append({ game, expected, step }) {
      await mkdir(directory, { recursive: true });
      return locked(game, async () => {
        const { lines, bytes } = await load(game);
        if (lines.length !== expected)
          throw fail("conflict", `Game ${game} has ${lines.length} steps, not ${expected}; is it open elsewhere?`);
        if (expected > 0) await truncate(path(game), bytes);
        await appendFile(path(game), `${JSON.stringify(step)}\n`, { flush: true, flag: expected > 0 ? "a" : "w" });
        return null;
      });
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
