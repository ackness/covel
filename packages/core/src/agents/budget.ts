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
  opts: { maxCalls?: number; deadlineMs?: number; signal?: AbortSignal } = {},
): TurnBudget {
  const maxCalls = opts.maxCalls ?? DEFAULT_MAX_CALLS;
  const end =
    opts.deadlineMs !== undefined ? Date.now() + opts.deadlineMs : undefined;
  let used = 0;
  const timedOut = () => end !== undefined && Date.now() >= end;
  return {
    maxCalls,
    signal: opts.signal,
    used: () => used,
    remaining: () => Math.max(0, maxCalls - used),
    expired: () => Boolean(opts.signal?.aborted) || timedOut(),
    spend() {
      if (opts.signal?.aborted || timedOut() || used >= maxCalls) return false;
      used++;
      return true;
    },
    remainingMs: () =>
      end === undefined ? undefined : Math.max(0, end - Date.now()),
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
    input: copyJson(c.input),
    output: copyJson(c.output),
  }));
  return {
    find(ability, input) {
      const hit = rows.find(
        (e) => e.ability === ability && sameJson(e.input, input),
      );
      return hit ? copyJson(hit.output) : undefined;
    },
    record(ability, input, output) {
      rows.push({ ability, input: copyJson(input), output: copyJson(output) });
    },
  };
}
