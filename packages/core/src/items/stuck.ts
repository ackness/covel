/**
 * Finds conditions that can never hold because they need a
 * value of a locked state that nothing ever sets. Nobody would notice in a
 * game: what can never happen looks like what has not happened yet.
 */
import { formatRef, parseRef } from "../refs.js";
import type {
  Condition,
  Item,
  Json,
  OtherItem,
  Runtime,
  RuntimeItem,
  TriggerAction,
  TriggerItem,
} from "../types.js";
import { compareValue, isRecord } from "../values.js";

export type StuckTrigger =
  | {
      readonly kind: "runtime";
      readonly item: RuntimeItem;
      readonly states: readonly string[];
    }
  | {
      readonly kind: "trigger";
      readonly trigger: TriggerItem;
      /** What it waits for in vain, as its `when` names it. */
      readonly states: readonly string[];
    }
  | {
      readonly kind: "effect";
      readonly item: OtherItem;
      readonly field: string;
      /** What it waits for in vain, as its `when` names it. */
      readonly states: readonly string[];
    };

interface StuckNode {
  readonly when?: Condition;
  readonly actions: readonly TriggerAction[];
  readonly toResult: (states: readonly string[]) => StuckTrigger;
}

/** State refs that an active bound agent runtime declares in `writes`. */
export function agentWritableStates(
  runtimes: ReadonlyMap<string, Runtime>,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const rt of runtimes.values()) {
    if (rt.agent === undefined) continue;
    for (const ref of rt.writes.states) out.add(ref);
  }
  return out;
}

/** Code can change any state of its package. Bound agents can only change their declared `writes`. */
export function stuckTriggers(
  items: ReadonlyMap<string, Item>,
  hasCode: (pkg: string) => boolean,
  writableStates?: ReadonlySet<string>,
): StuckTrigger[] {
  const changes = new Map<string, { path: string; value?: Json }[]>();

  /** Every value it can have, or undefined when that is not known. */
  const possible = (ref: string): readonly Json[] | undefined => {
    const { state, path } = split(ref);
    const item = items.get(state);
    if (
      item?.type !== "state" ||
      !item.byOwner ||
      hasCode(item.package) ||
      writableStates?.has(state)
    )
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

  const waiting = new Map<StuckNode, readonly string[]>();
  for (const item of items.values()) {
    if (item.type === "trigger") {
      waiting.set(
        {
          when: item.when,
          actions: item.outcomes.flatMap((o) => o.do),
          toResult: (states) => ({ kind: "trigger", trigger: item, states }),
        },
        [],
      );
    } else if (item.type === "runtime" && item.when) {
      waiting.set(
        {
          when: item.when,
          actions: [],
          toResult: (states) => ({ kind: "runtime", item, states }),
        },
        [],
      );
    } else if (item.type === "other" && item.effects) {
      for (const [field, effect] of Object.entries(item.effects)) {
        waiting.set(
          {
            when: effect.when,
            actions: effect.do,
            toResult: (states) => ({
              kind: "effect",
              item,
              field,
              states,
            }),
          },
          [],
        );
      }
    }
  }

  // What one trigger or effect sets can be what the next one waits for.
  for (let left = -1; left !== waiting.size;) {
    left = waiting.size;
    for (const node of waiting.keys()) {
      const blame = new Set<string>();
      if (node.when && !canBe(node.when, true, blame)) {
        waiting.set(node, [...blame]);
        continue;
      }
      waiting.delete(node);
      for (const action of node.actions) {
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
  return [...waiting]
    .map(([node, states]) => node.toResult(states))
    .filter(
      (s) =>
        !(
          s.kind === "trigger" &&
          s.trigger.whenPackage !== undefined &&
          s.trigger.whenPackage !== s.trigger.package
        ),
    );
}

function split(ref: string): { state: string; path: readonly string[] } {
  const parsed = parseRef(ref);
  if (!parsed) return { state: ref, path: [] };
  const { path } = parsed;
  return { state: formatRef({ ...parsed, key: undefined, path: [] }), path };
}
