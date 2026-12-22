/** Per-half limits, plain call budget, signal-raced model calls, and turn ability cache. */
import type { RecordedCall } from "../state/index.js";
import type { Json, Model, ModelReply, ModelRequest } from "../types.js";
import { sameJson } from "../values.js";

export interface Limits {
  readonly hostCalls: number;
  readonly hostMs: number;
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

const MAX_TIMEOUT_MS = 2_147_483_647;

/** Validates caller-provided limits before opening a game; undefined uses the default. */
export function resolveLimits(partial?: Partial<Limits>): Limits {
  const pick = (key: keyof Limits): number =>
    partial?.[key] !== undefined ? partial[key] : DEFAULT_LIMITS[key];
  const limits: Limits = {
    hostCalls: pick("hostCalls"),
    hostMs: pick("hostMs"),
    settleCalls: pick("settleCalls"),
    settleMs: pick("settleMs"),
    codeMs: pick("codeMs"),
  };
  for (const key of ["hostCalls", "settleCalls"] as const) {
    const v = limits[key];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
      throw new Error(
        `Invalid limits.${key}: must be a non-negative safe integer`,
      );
  }
  for (const key of ["hostMs", "settleMs", "codeMs"] as const) {
    const v = limits[key];
    if (
      typeof v !== "number" ||
      !Number.isInteger(v) ||
      v < 1 ||
      v > MAX_TIMEOUT_MS
    )
      throw new Error(
        `Invalid limits.${key}: must be an integer between 1 and ${MAX_TIMEOUT_MS}`,
      );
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
