/**
 * Shared per-turn call budget, deadline and ability-call deduplication cache.
 * Tool calls, ctx.ask and trigger calls spend from one budget; host and
 * triggers share one ability call cache per turn.
 */
import type { RecordedCall } from "../state/index.js";
import type { Json } from "../types.js";
import { sameJson, toJson } from "../values.js";

export const DEFAULT_MAX_CALLS = 30;
export const DEFAULT_TURN_DEADLINE_MS = 120_000;

export interface TurnBudget {
  readonly maxCalls: number;
  readonly signal?: AbortSignal;
  used(): number;
  remaining(): number;
  /** True when the turn deadline elapsed or the abort signal fired. */
  expired(): boolean;
  /** Reserves one call from the shared budget; returns false if exhausted or expired. */
  spend(): boolean;
  /** Remaining ms until deadline, or undefined when no deadline is set. */
  remainingMs(): number | undefined;
}

export function createTurnBudget(options: {
  readonly maxCalls?: number;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
} = {}): TurnBudget {
  const maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS;
  const deadlineAt =
    options.deadlineMs !== undefined
      ? Date.now() + options.deadlineMs
      : undefined;
  let callsUsed = 0;

  const isTimedOut = () =>
    deadlineAt !== undefined && Date.now() >= deadlineAt;

  return {
    maxCalls,
    ...(options.signal ? { signal: options.signal } : {}),
    used: () => callsUsed,
    remaining: () => Math.max(0, maxCalls - callsUsed),
    expired: () => Boolean(options.signal?.aborted) || isTimedOut(),
    spend() {
      if (options.signal?.aborted || isTimedOut()) return false;
      if (callsUsed >= maxCalls) return false;
      callsUsed++;
      return true;
    },
    remainingMs() {
      if (deadlineAt === undefined) return undefined;
      return Math.max(0, deadlineAt - Date.now());
    },
  };
}

export interface TurnCallCache {
  find(abilityRef: string, input: Json): Json | undefined;
  record(abilityRef: string, input: Json, output: Json): void;
}

function copyJson(value: Json): Json {
  const res = toJson(value);
  return res.ok ? res.value : null;
}

export function createTurnCallCache(
  initial: readonly RecordedCall[] = [],
): TurnCallCache {
  const entries: { ability: string; input: Json; output: Json }[] =
    initial.map((c) => ({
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
