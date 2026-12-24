import { appendFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { definePlugin, fail, shortId, storage, type Step } from "#kernel";

/** Two programs can write equal steps in the same millisecond; the writer tells them apart. */
type Line = Step & { writer: string };

/**
 * One file per game, one line per step, only ever appended to and without locks. If two programs write
 * the same step, the line that came first counts and the other program is told about the conflict.
 */
export function storageJsonl(directory: string) {
  const writer = shortId("writer");
  const path = (game: string) => {
    if (!/^[A-Za-z0-9_-]+$/.test(game)) throw fail("invalid_input", `Bad game id: ${game}`);
    return join(directory, `${game}.jsonl`);
  };

  async function load(game: string): Promise<Line[]> {
    const text = await readFile(path(game), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const steps: Line[] = [];
    for (const line of text.split("\n")) {
      const step = parse(line);
      if (step?.seq === steps.length) steps.push(step);
      else if (step && step.seq > steps.length) throw fail("internal", `Game ${game} lost step ${steps.length}`);
    }
    return steps;
  }

  return definePlugin({ id: "official.storage-jsonl", scope: "host" }).provide(storage, {
    async append({ game, expected, step }) {
      await mkdir(directory, { recursive: true });
      const conflict = fail("conflict", `Another program has added to game ${game}`);
      if ((await load(game)).length !== expected) throw conflict;
      // The leading line break separates this step from a line that a crash cut off.
      await appendFile(path(game), `\n${JSON.stringify({ ...step, writer })}\n`, { flush: true });
      if ((await load(game))[expected]?.writer !== writer) throw conflict;
      return null;
    },
    async list() {
      await mkdir(directory, { recursive: true });
      const games = (await readdir(directory)).filter((name) => name.endsWith(".jsonl"));
      const found = await Promise.all(
        games.map(async (name) => ({ game: name.slice(0, -6), time: (await stat(join(directory, name))).mtime.toISOString() })),
      );
      return found.sort((a, b) => (a.time < b.time ? 1 : -1));
    },
    read: ({ game }) => load(game),
  });
}

/** A line cut off by a crash was never confirmed to anybody. */
function parse(line: string): Line | undefined {
  try {
    return line ? (JSON.parse(line) as Line) : undefined;
  } catch {
    return undefined;
  }
}
