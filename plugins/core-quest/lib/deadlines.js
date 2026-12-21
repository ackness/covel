import {
  compareCondition3,
  conditionOperatorOf,
  readConditionPathStrict,
} from "@covel/plugin-handlers-utils/conditions";

/**
 * Deadlines of quests and objectives. A deadline is `{ when, label, missed? }`:
 * `when` is one condition that holds once the deadline has passed, `label`
 * is what the player and the narrative read ("Before the water reaches your
 * knees"), and `missed` is what happens when it passes.
 *
 * `when` reads one value of this turn's frozen state:
 *
 * - `{ dimension, path?, <operator> }`: a world dimension, at a path inside it;
 * - `{ time, <operator> }`: a number of the world-time value, such as
 *   `elapsedSinceStart`;
 * - `{ affinity, path?, <operator> }`: how an NPC feels about the player,
 *   `{ score, tier }` from `affinity.tier@1` (`path: tier` or `path: score`);
 * - `{ turnGte: n }`: from session turn `n` on.
 *
 * Leaf comparisons use the public SDK's three-valued primitives; `"undecided"`
 * maps to `null` so missing fields never falsely fail a quest.
 */

function toNullableBoolean(status) {
  if (status === "true") return true;
  if (status === "false") return false;
  return null;
}

/**
 * Whether a deadline has passed: `true`, `false`, or `null` when it cannot be
 * judged (the dimension, field, or world time is missing, or `when` is
 * malformed). A deadline that cannot be judged never fails a quest.
 *
 * @param {unknown} when
 * @param {{ dimensions?: Record<string, { value: unknown }>, time?: Record<string, unknown> | null, affinity?: Map<string, { score: number, tier: string }> | null, turn?: number }} state
 */
export function deadlinePassed(when, state) {
  if (!when || typeof when !== "object" || Array.isArray(when)) return null;
  if (Number.isInteger(when.turnGte))
    return Number.isInteger(state.turn) ? state.turn >= when.turnGte : null;
  const operator = conditionOperatorOf(when);
  if (!operator) return null;
  if (typeof when.dimension === "string") {
    if (
      !state.dimensions ||
      typeof state.dimensions !== "object" ||
      !Object.hasOwn(state.dimensions, when.dimension)
    )
      return null;
    const entry = state.dimensions[when.dimension];
    if (!entry || typeof entry !== "object" || !Object.hasOwn(entry, "value"))
      return null;
    return toNullableBoolean(
      compareCondition3(
        operator,
        readConditionPathStrict(entry.value, when.path),
        when[operator],
      ),
    );
  }
  if (typeof when.time === "string") {
    if (!state.time || typeof state.time !== "object") return null;
    return toNullableBoolean(
      compareCondition3(
        operator,
        readConditionPathStrict(state.time, when.time),
        when[operator],
      ),
    );
  }
  if (typeof when.affinity === "string") {
    const entry = state.affinity?.get(when.affinity.trim().toLowerCase());
    if (!entry) return null;
    return toNullableBoolean(
      compareCondition3(
        operator,
        readConditionPathStrict(entry, when.path),
        when[operator],
      ),
    );
  }
  return null;
}

/** The NPC names that the deadlines of active quests read affinity of. */
export function namedNpcs(quests) {
  const names = new Set();
  for (const quest of quests) {
    if ((quest?.status ?? "active") !== "active") continue;
    for (const deadline of [
      quest.deadline,
      ...(quest.objectives ?? []).map((objective) => objective?.deadline),
    ]) {
      const name = deadline?.when?.affinity;
      if (typeof name === "string" && name.trim()) names.add(name.trim());
    }
  }
  return [...names];
}

/**
 * How much of a time deadline is left, in the clock's base unit, or
 * undefined when the deadline does not count down a number of world time.
 */
export function timeLeft(when, state) {
  if (typeof when?.time !== "string" || !state.time) return undefined;
  const now = state.time[when.time];
  if (typeof now !== "number") return undefined;
  if (typeof when.gte === "number") return when.gte - now;
  if (typeof when.gt === "number") return when.gt - now + 1;
  return undefined;
}
