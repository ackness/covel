/**
 * Pure evaluation of structured trigger conditions against the current draft.
 * Unknown/empty values always make a comparison false.
 */
import { parseRef } from "../refs.js";
import {
  resolveItem,
  traversePath,
  type Draft,
} from "../state/index.js";
import type { Comparison, Condition, Json } from "../types.js";
import { isRecord, sameJson } from "../values.js";

function matchesComparison(
  value: Json | undefined,
  test: Comparison,
): boolean {
  if (value === undefined || value === null) return false;
  if (test.is !== undefined && !sameJson(value, test.is)) return false;
  if (test.not !== undefined && sameJson(value, test.not)) return false;
  if (
    test.min !== undefined &&
    (typeof value !== "number" || value < test.min)
  )
    return false;
  if (
    test.max !== undefined &&
    (typeof value !== "number" || value > test.max)
  )
    return false;
  if (
    test.in !== undefined &&
    !test.in.some((candidate) => sameJson(value, candidate))
  )
    return false;
  if (test.has !== undefined) {
    if (Array.isArray(value)) {
      const found = value.some(
        (entry) =>
          sameJson(entry, test.has) ||
          (typeof test.has === "string" &&
            isRecord(entry) &&
            (entry.id === test.has || entry.name === test.has)),
      );
      if (!found) return false;
    } else if (isRecord(value)) {
      if (typeof test.has !== "string" || !Object.hasOwn(value, test.has))
        return false;
    } else {
      return false;
    }
  }
  return true;
}

export function evaluateCondition(
  condition: Condition,
  draft: Draft,
  turn: number,
  fromPackage?: string,
): boolean {
  if ("all" in condition) {
    return condition.all.every((inner) =>
      evaluateCondition(inner, draft, turn, fromPackage),
    );
  }
  if ("any" in condition) {
    return condition.any.some((inner) =>
      evaluateCondition(inner, draft, turn, fromPackage),
    );
  }
  if ("not" in condition) {
    return !evaluateCondition(condition.not, draft, turn, fromPackage);
  }

  if (condition.state === "turn") {
    return matchesComparison(turn, condition.test);
  }

  const parsed = parseRef(condition.state);
  if (!parsed) return false;

  const rawState = parsed.package
    ? `${parsed.package}#${parsed.id}`
    : parsed.id;
  const stateRes = resolveItem(draft.library, draft.created, rawState, {
    ...(fromPackage ? { from: fromPackage } : {}),
    expectedType: "state",
  });
  if (!stateRes.ok) return false;
  const stateItem = draft.getItem(stateRes.ref);
  if (!stateItem || stateItem.type !== "state") return false;

  if (parsed.key === "*") {
    if (stateItem.each !== "character") return false;
    const charRefs = new Set<string>();
    for (const item of draft.allItems()) {
      if (item.type === "character") charRefs.add(item.ref);
    }
    const recorded = draft.eachValues.get(stateItem.ref);
    if (recorded) {
      for (const key of recorded.keys()) charRefs.add(key);
    }
    for (const charRef of charRefs) {
      const whole = draft.getWhole(stateItem, charRef);
      const val =
        parsed.path.length === 0 ? whole : traversePath(whole, parsed.path);
      if (matchesComparison(val, condition.test)) return true;
    }
    return false;
  }

  if (stateItem.each === "character") {
    if (!parsed.key) return false;
    const charRes = resolveItem(draft.library, draft.created, parsed.key, {
      ...(fromPackage ? { from: fromPackage } : {}),
      expectedType: "character",
    });
    if (!charRes.ok) return false;
    const whole = draft.getWhole(stateItem, charRes.ref);
    const val =
      parsed.path.length === 0 ? whole : traversePath(whole, parsed.path);
    return matchesComparison(val, condition.test);
  }

  if (parsed.key) return false;
  const whole = draft.getWhole(stateItem);
  const val =
    parsed.path.length === 0 ? whole : traversePath(whole, parsed.path);
  return matchesComparison(val, condition.test);
}
