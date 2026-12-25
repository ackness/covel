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
  let tracked: { before: ReadonlySet<string>; error?: Error } | undefined;
  const rejectLimit = (game: string, message: string) => {
    const err = fail("save_too_large", message);
    if (tracked && !tracked.before.has(game)) tracked.error = err;
    return err;
  };

  const plugin = definePlugin({ id: "official.storage-memory", scope: "host" }).provide(storage, {
    async append({ game, expected, step }) {
      const entry = games.get(game);
      const current = entry?.steps.length ?? 0;
      if (current !== expected) throw fail("conflict", `Another program has added to game ${game}`);
      if (!entry && games.size >= maxGames) throw rejectLimit(game, "Too many games in memory");
      if (current + 1 > maxStepsPerGame) throw rejectLimit(game, "Too many steps in this game");
      if (totalSteps + 1 > maxTotalSteps) throw rejectLimit(game, "Too many steps in memory");
      const raw = JSON.stringify(step);
      const bytes = Buffer.byteLength(raw, "utf8");
      if (totalBytes + bytes > maxBytes) throw rejectLimit(game, "Memory limit reached");
      if (!entry) games.set(game, { steps: [raw], stepBytes: bytes, lastTime: step.time, origin: JSON.stringify(step.call.input), titleBytes: 0 });
      else { entry.steps.push(raw); entry.stepBytes += bytes; entry.lastTime = step.time; }
      totalSteps += 1;
      totalBytes += bytes;
      return null;
    },
    async restore({ game, steps }) {
      if (games.has(game)) throw fail("conflict", `Another program has added to game ${game}`);
      if (games.size >= maxGames) throw rejectLimit(game, "Too many games in memory");
      if (steps.length > maxStepsPerGame) throw rejectLimit(game, "Too many steps in this game");
      if (totalSteps + steps.length > maxTotalSteps) throw rejectLimit(game, "Too many steps in memory");
      const rawSteps: string[] = [];
      let addedBytes = 0;
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;
        if (step.seq !== i) throw fail("conflict", `Another program has added to game ${game}`);
        const raw = JSON.stringify(step);
        addedBytes += Buffer.byteLength(raw, "utf8");
        if (totalBytes + addedBytes > maxBytes) throw rejectLimit(game, "Memory limit reached");
        rawSteps.push(raw);
      }
      games.set(game, {
        steps: rawSteps,
        stepBytes: addedBytes,
        lastTime: steps.at(-1)!.time,
        origin: JSON.stringify(steps[0]!.call.input),
        titleBytes: 0,
      });
      totalSteps += rawSteps.length;
      totalBytes += addedBytes;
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
        .sort((a, b) => (b.time < a.time ? -1 : b.time > a.time ? 1 : Buffer.compare(Buffer.from(a.game), Buffer.from(b.game)))),
  });

  return {
    plugin,
    limits: { maxGames, maxStepsPerGame, maxTotalSteps, maxBytes },
    has: (game: string) => games.has(game),
    stats: () => ({ games: games.size, steps: totalSteps, bytes: totalBytes }),
    canFit: (stepCount: number, bytes: number, isNewGame = true) =>
      (!isNewGame || games.size < maxGames) && stepCount <= maxStepsPerGame && totalSteps + stepCount <= maxTotalSteps && totalBytes + bytes <= maxBytes,
    /** Captures a limit rejection only for a newly created/restored game during fn, isolating concurrent calls on existing games. */
    async trackNewGameLimit<T>(before: ReadonlySet<string>, fn: () => Promise<T>): Promise<T> {
      const scope: { before: ReadonlySet<string>; error?: Error } = { before };
      tracked = scope;
      try {
        return await fn();
      } catch (error) {
        throw scope.error ?? error;
      } finally {
        if (tracked === scope) tracked = undefined;
      }
    },
    clear() { games.clear(); totalSteps = 0; totalBytes = 0; tracked = undefined; },
  };
}

/** Convenience plugin factory matching storageSqlite's shape. */
export const storageMemory = (limits?: StorageMemoryLimits) => createMemoryStorage(limits).plugin;
