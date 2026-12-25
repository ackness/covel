import { definePlugin, fail, storage, type Step } from "#kernel";

export type StorageMemoryLimits = { maxGames?: number; maxStepsPerGame?: number; maxTotalSteps?: number; maxBytes?: number };
export const defaultStorageMemoryLimits = { maxGames: 16, maxStepsPerGame: 2_000, maxTotalSteps: 4_000, maxBytes: 4 * 1024 * 1024 } as const;

type Entry = { steps: string[]; stepBytes: number; lastTime: string; origin: string; title?: string; titleBytes: number };

const positiveInt = (value: number | undefined, fallback: number, name: string) => {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`${name} must be a positive integer`);
  return n;
};

/** Keeps all games of one kernel in memory with strict per-instance game, step and byte caps. */
export function createMemoryStorage(limits: StorageMemoryLimits = {}) {
  const maxGames = positiveInt(limits.maxGames, defaultStorageMemoryLimits.maxGames, "maxGames");
  const maxStepsPerGame = positiveInt(limits.maxStepsPerGame, defaultStorageMemoryLimits.maxStepsPerGame, "maxStepsPerGame");
  const maxTotalSteps = positiveInt(limits.maxTotalSteps, defaultStorageMemoryLimits.maxTotalSteps, "maxTotalSteps");
  const maxBytes = positiveInt(limits.maxBytes, defaultStorageMemoryLimits.maxBytes, "maxBytes");
  const games = new Map<string, Entry>();
  let totalSteps = 0;
  let totalBytes = 0;
  let lastLimitError: Error | undefined;
  const rejectLimit = (message: string) => (lastLimitError = fail("save_too_large", message));

  const plugin = definePlugin({ id: "official.storage-memory", scope: "host" }).provide(storage, {
    async append({ game, expected, step }) {
      lastLimitError = undefined;
      const entry = games.get(game);
      const current = entry?.steps.length ?? 0;
      if (current !== expected) throw fail("conflict", `Another program has added to game ${game}`);
      if (!entry && games.size >= maxGames) throw rejectLimit("Too many games in memory");
      if (current + 1 > maxStepsPerGame) throw rejectLimit("Too many steps in this game");
      if (totalSteps + 1 > maxTotalSteps) throw rejectLimit("Too many steps in memory");
      const raw = JSON.stringify(step);
      const bytes = Buffer.byteLength(raw, "utf8");
      if (totalBytes + bytes > maxBytes) throw rejectLimit("Memory limit reached");
      if (!entry) games.set(game, { steps: [raw], stepBytes: bytes, lastTime: step.time, origin: JSON.stringify(step.call.input), titleBytes: 0 });
      else { entry.steps.push(raw); entry.stepBytes += bytes; entry.lastTime = step.time; }
      totalSteps += 1;
      totalBytes += bytes;
      return null;
    },
    read: async ({ game }) => (games.get(game)?.steps ?? []).map((raw) => JSON.parse(raw) as Step),
    async rename({ game, title }) {
      const entry = games.get(game);
      if (!entry) throw fail("not_found", `No game ${game}`);
      const trimmed = title.trim();
      const nextBytes = trimmed ? Buffer.byteLength(trimmed, "utf8") : 0;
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
        .map(([game, e]) => ({ game, time: e.lastTime, origin: JSON.parse(e.origin), ...(e.title !== undefined ? { title: e.title } : {}) }))
        .sort((a, b) => (b.time < a.time ? -1 : b.time > a.time ? 1 : 0)),
  });

  return {
    plugin,
    limits: { maxGames, maxStepsPerGame, maxTotalSteps, maxBytes },
    has: (game: string) => games.has(game),
    stats: () => ({ games: games.size, steps: totalSteps, bytes: totalBytes }),
    canFit: (stepCount: number, bytes: number, isNewGame = true) =>
      (!isNewGame || games.size < maxGames) && stepCount <= maxStepsPerGame && totalSteps + stepCount <= maxTotalSteps && totalBytes + bytes <= maxBytes,
    takeLimitError: () => { const err = lastLimitError; lastLimitError = undefined; return err; },
    clear() { games.clear(); totalSteps = 0; totalBytes = 0; lastLimitError = undefined; },
  };
}

/** Convenience plugin factory matching storageSqlite's shape. */
export const storageMemory = (limits?: StorageMemoryLimits) => createMemoryStorage(limits).plugin;
