/** Per-half limits, plain call budget, signal-raced model calls, and turn ability cache. */
import type { RecordedCall } from "../state/index.js";
import type { Json, Model, ModelReply, ModelRequest } from "../types.js";
import { sameJson } from "../values.js";

export interface Limits {
  readonly hostCalls: number;
  readonly hostMs: number;
  /**
   * Shared settle budget across the post-story judge and keeper: each judge
   * batch spends one call (format-error retries within a batch do not spend
   * extra calls), while the keeper spends one call per executed tool call
   * (including a correction round; identical stutter calls in one reply run once).
   */
  readonly settleCalls: number;
  readonly settleMs: number;
  readonly codeMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  hostCalls: 30,
  hostMs: 5 * 60_000,
  settleCalls: 12,
  settleMs: 2 * 60_000,
  codeMs: 20_000,
};

/** The longest delay a timer accepts; a longer one would fire at once. */
const MAX_MS = 2 ** 31 - 1;

/** Fills in the defaults and refuses limits that could not work. */
export function resolveLimits(given: Partial<Limits> = {}): Limits {
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(limits) as (keyof Limits)[]) {
    const value = given[key];
    if (value === undefined) continue;
    const [min, max] = key.endsWith("Ms")
      ? [1, MAX_MS]
      : [0, Number.MAX_SAFE_INTEGER];
    if (!Number.isInteger(value) || value < min! || value > max!)
      throw new Error(
        `Invalid limits.${key}: must be a whole number from ${min} to ${max}`,
      );
    limits[key] = value;
  }
  return limits;
}

export interface CallBudget {
  remaining(): number;
  spend(): boolean;
}

export function createCallBudget(maxCalls: number): CallBudget {
  let used = 0;
  return {
    remaining: () => Math.max(0, maxCalls - used),
    spend() {
      if (used >= maxCalls) return false;
      used++;
      return true;
    },
  };
}

export interface TurnCallCache {
  find(abilityRef: string, input: Json): Json | undefined;
  record(abilityRef: string, input: Json, output: Json): void;
}

export function createTurnCallCache(
  initial: readonly RecordedCall[] = [],
): TurnCallCache {
  const rows: RecordedCall[] = [...initial];
  return {
    find: (ability, input) =>
      rows.find((e) => e.ability === ability && sameJson(e.input, input))
        ?.output,
    record: (ability, input, output) => {
      rows.push({ ability, input, output });
    },
  };
}

export function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(
    typeof reason === "string" && reason ? reason : "Aborted",
  );
  err.name = "AbortError";
  return err;
}

/** Races a promise against an AbortSignal, removing the listener on exit. */
export async function withSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    throw abortError(signal.reason);
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  promise.catch(() => {});
  aborted.catch(() => {});
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Races a model call against its signal so a hanging model never stalls a turn. */
export function callModel(
  model: Model,
  request: ModelRequest,
): Promise<ModelReply> {
  if (request.signal.aborted)
    return Promise.reject(abortError(request.signal.reason));
  return withSignal(
    Promise.resolve().then(() => model(request)),
    request.signal,
  );
}
