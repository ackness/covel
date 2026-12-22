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

export interface CallBudget {
  readonly maxCalls: number;
  remaining(): number;
  spend(): boolean;
}

export function createCallBudget(maxCalls: number): CallBudget {
  let used = 0;
  return {
    maxCalls,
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
  const rows = initial.map((c) => ({
    ability: c.ability,
    input: c.input,
    output: c.output,
  }));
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

/** Races a model call against its signal so a hanging model never stalls a turn. */
export async function callModel(
  model: Model,
  request: ModelRequest,
): Promise<ModelReply> {
  const { signal } = request;
  if (signal.aborted) throw abortError(signal.reason);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const call = Promise.resolve().then(() => model(request));
  call.catch(() => {});
  aborted.catch(() => {});
  try {
    return await Promise.race([call, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
