/** Shared per-turn call budget, deadline, and ability-call deduplication cache. */
import { copyJson, type RecordedCall } from "../state/index.js";
import type { Json } from "../types.js";
import { sameJson } from "../values.js";

export const DEFAULT_MAX_CALLS = 30;
export const DEFAULT_TURN_DEADLINE_MS = 120_000;

export interface TurnBudget {
  readonly maxCalls: number;
  readonly signal?: AbortSignal;
  used(): number;
  remaining(): number;
  expired(): boolean;
  spend(): boolean;
  remainingMs(): number | undefined;
}

export function createTurnBudget(
  options: {
    readonly maxCalls?: number;
    readonly deadlineMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): TurnBudget {
  const maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS;
  const deadlineAt =
    options.deadlineMs !== undefined
      ? Date.now() + options.deadlineMs
      : undefined;
  let used = 0;
  const timedOut = () => deadlineAt !== undefined && Date.now() >= deadlineAt;

  return {
    maxCalls,
    signal: options.signal,
    used: () => used,
    remaining: () => Math.max(0, maxCalls - used),
    expired: () => Boolean(options.signal?.aborted) || timedOut(),
    spend() {
      if (options.signal?.aborted || timedOut() || used >= maxCalls)
        return false;
      used++;
      return true;
    },
    remainingMs: () =>
      deadlineAt === undefined
        ? undefined
        : Math.max(0, deadlineAt - Date.now()),
  };
}

export interface TurnCallCache {
  find(abilityRef: string, input: Json): Json | undefined;
  record(abilityRef: string, input: Json, output: Json): void;
}

export function createTurnCallCache(
  initial: readonly RecordedCall[] = [],
): TurnCallCache {
  const entries = initial.map((c) => ({
    ability: c.ability,
    input: copyJson(c.input),
    output: copyJson(c.output),
  }));
  return {
    find(abilityRef, input) {
      const hit = entries.find(
        (e) => e.ability === abilityRef && sameJson(e.input, input),
      );
      return hit ? copyJson(hit.output) : undefined;
    },
    record(abilityRef, input, output) {
      entries.push({
        ability: abilityRef,
        input: copyJson(input),
        output: copyJson(output),
      });
    },
  };
}
