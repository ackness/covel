import { definePlugin, fail, storage, type Step } from "#kernel";

export type StorageMemoryLimits = { maxGames?: number; maxStepsPerGame?: number; maxTotalSteps?: number; maxBytes?: number };
export const defaultStorageMemoryLimits = { maxGames: 16, maxStepsPerGame: 2_000, maxTotalSteps: 4_000, maxBytes: 4 * 1024 * 1024 } as const;

type Entry = { generation: string | null; steps: string[]; stepBytes: number; lastTime: string; origin: string; title?: string; titleBytes: number };

const utf8 = new TextEncoder();

// Match the byte order of the persistent stores, including supplementary characters.
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}

/** Keeps all games of one kernel in memory with strict per-instance game, step and byte caps. */
export function createMemoryStorage(limits: StorageMemoryLimits = {}) {
  function limit(name: keyof StorageMemoryLimits) {
    const n = limits[name] ?? defaultStorageMemoryLimits[name];
    if (!Number.isInteger(n) || n < 1) throw new RangeError(`${name} must be a positive integer`);
    return n;
  }
  const maxGames = limit("maxGames"), maxStepsPerGame = limit("maxStepsPerGame");
  const maxTotalSteps = limit("maxTotalSteps"), maxBytes = limit("maxBytes");
  const games = new Map<string, Entry>();
  let totalSteps = 0;
  let totalBytes = 0;

  // An append expects an exact length. A restore requires a new game and contiguous steps.
  function write(game: string, generation: string | null, steps: Step[], expected: number | null) {
    const entry = games.get(game);
    const current = entry?.steps.length ?? 0;
    const restoring = expected === null;
    if (restoring ? entry : current !== expected || (entry && entry.generation !== generation)) throw fail("conflict", `Another program has added to game ${game}`);
    if (!entry && games.size >= maxGames) throw fail("save_too_large", "Too many games in memory");
    if (current + steps.length > maxStepsPerGame) throw fail("save_too_large", "Too many steps in this game");
    if (totalSteps + steps.length > maxTotalSteps) throw fail("save_too_large", "Too many steps in memory");

    const rawSteps: string[] = [];
    let addedBytes = 0;
    for (const [i, step] of steps.entries()) {
      if (restoring && step.seq !== i) throw fail("conflict", `Another program has added to game ${game}`);
      const raw = JSON.stringify(step);
      addedBytes += utf8.encode(raw).byteLength;
      if (totalBytes + addedBytes > maxBytes) throw fail("save_too_large", "Memory limit reached");
      rawSteps.push(raw);
    }
    const lastTime = steps.at(-1)!.time;
    if (entry) {
      entry.steps.push(...rawSteps);
      entry.stepBytes += addedBytes;
      entry.lastTime = lastTime;
    } else {
      games.set(game, { generation, steps: rawSteps, stepBytes: addedBytes, lastTime, origin: JSON.stringify(steps[0]!.call.input), titleBytes: 0 });
    }
    totalSteps += steps.length;
    totalBytes += addedBytes;
    return null;
  }

  const plugin = definePlugin({ id: "official.storage-memory", scope: "host" }).provide(storage, {
    append: async ({ game, generation, expected, step }) => write(game, generation, [step], expected),
    restore: async ({ game, generation, steps }) => write(game, generation, steps, null),
    async head({ game }) {
      const entry = games.get(game);
      return entry ? { generation: entry.generation, length: entry.steps.length } : null;
    },
    async read({ game }) {
      const entry = games.get(game);
      return { generation: entry?.generation ?? null, steps: (entry?.steps ?? []).map((raw) => JSON.parse(raw) as Step) };
    },
    async rename({ game, title }) {
      const entry = games.get(game);
      if (!entry) throw fail("not_found", `No game ${game}`);
      const trimmed = title.trim();
      const nextBytes = utf8.encode(trimmed).byteLength;
      if (totalBytes - entry.titleBytes + nextBytes > maxBytes) throw fail("save_too_large", "Memory limit reached");
      totalBytes = totalBytes - entry.titleBytes + nextBytes;
      entry.titleBytes = nextBytes;
      if (trimmed) entry.title = trimmed;
      else delete entry.title;
      return null;
    },
    async remove({ game }) {
      const entry = games.get(game);
      if (!entry) return null;
      totalSteps -= entry.steps.length;
      totalBytes -= entry.stepBytes + entry.titleBytes;
      games.delete(game);
      return null;
    },
    list: async () =>
      [...games.entries()]
        .map(([game, e]) => ({ game, e, bytes: utf8.encode(game) }))
        .sort((a, b) => {
          if (a.e.lastTime === b.e.lastTime) return compareBytes(a.bytes, b.bytes);
          return a.e.lastTime > b.e.lastTime ? -1 : 1;
        })
        .map(({ game, e }) => ({ game, time: e.lastTime, origin: JSON.parse(e.origin), ...(e.title !== undefined ? { title: e.title } : {}) })),
  });

  return {
    plugin,
    limits: { maxGames, maxStepsPerGame, maxTotalSteps, maxBytes },
    has: (game: string) => games.has(game),
    stats: () => ({ games: games.size, steps: totalSteps, bytes: totalBytes }),
    canFit: (stepCount: number, bytes: number, isNewGame = true) =>
      (!isNewGame || games.size < maxGames) && stepCount <= maxStepsPerGame && totalSteps + stepCount <= maxTotalSteps && totalBytes + bytes <= maxBytes,
    clear() { games.clear(); totalSteps = 0; totalBytes = 0; },
  };
}

/** Convenience plugin factory matching storageSqlite's shape. */
export const storageMemory = (limits?: StorageMemoryLimits) => createMemoryStorage(limits).plugin;
