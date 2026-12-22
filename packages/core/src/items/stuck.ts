/**
 * Finds triggers whose `when` can never hold, because it needs a value of a
 * locked state that nothing ever sets. Nobody would notice in a game: what can
 * never happen looks like what has not happened yet.
 */
import { formatRef, parseRef } from "../refs.js";
import type { Condition, Item, Json, TriggerItem } from "../types.js";
import { compareValue, isRecord } from "../values.js";

export interface StuckTrigger {
  readonly trigger: TriggerItem;
  /** What it waits for in vain, as its `when` names it. */
  readonly states: readonly string[];
}

/** For resolved triggers. Code can do anything to the states of its package. */
export function stuckTriggers(
  items: ReadonlyMap<string, Item>,
  hasCode: (pkg: string) => boolean,
): StuckTrigger[] {
  const changes = new Map<string, { path: string; value?: Json }[]>();

  /** Every value it can have, or undefined when that is not known. */
  const possible = (ref: string): readonly Json[] | undefined => {
    const { state, path } = split(ref);
    const item = items.get(state);
    if (item?.type !== "state" || !item.byOwner || hasCode(item.package))
      return undefined;
    const values = [
      path.reduce<Json>(
        (value, field) => (isRecord(value) ? (value[field] ?? null) : null),
        item.initial,
      ),
    ];
    for (const change of changes.get(state) ?? []) {
      if (change.value === undefined || change.path !== path.join("."))
        return undefined;
      values.push(change.value);
    }
    return values;
  };

  const canBe = (
    condition: Condition,
    want: boolean,
    blame: Set<string>,
  ): boolean => {
    if ("not" in condition) return canBe(condition.not, !want, blame);
    if ("all" in condition || "any" in condition) {
      const isAll = "all" in condition;
      const parts = (isAll ? condition.all : condition.any).map((part) =>
        canBe(part, want, blame),
      );
      return isAll === want ? parts.every(Boolean) : parts.some(Boolean);
    }
    if (!("state" in condition)) return true;
    const values = possible(condition.state);
    if (!values) return true;
    if (values.some((v) => compareValue(v, condition.test) === want))
      return true;
    blame.add(condition.state);
    return false;
  };

  const waiting = new Map<TriggerItem, readonly string[]>();
  for (const item of items.values())
    if (item.type === "trigger") waiting.set(item, []);
  // What one trigger sets can be what the next one waits for.
  for (let left = -1; left !== waiting.size;) {
    left = waiting.size;
    for (const trigger of waiting.keys()) {
      const blame = new Set<string>();
      if (trigger.when && !canBe(trigger.when, true, blame)) {
        waiting.set(trigger, [...blame]);
        continue;
      }
      waiting.delete(trigger);
      for (const action of trigger.outcomes.flatMap((o) => o.do)) {
        if (action.kind !== "set" && action.kind !== "add") continue;
        const { state, path } = split(action.state);
        const known = changes.get(state) ?? [];
        changes.set(state, known);
        known.push({
          path: path.join("."),
          ...(action.kind === "set" ? { value: action.value } : {}),
        });
      }
    }
  }
  return [...waiting].map(([trigger, states]) => ({ trigger, states }));
}

function split(ref: string): { state: string; path: readonly string[] } {
  const parsed = parseRef(ref);
  if (!parsed) return { state: ref, path: [] };
  const { path } = parsed;
  return { state: formatRef({ ...parsed, key: undefined, path: [] }), path };
}
