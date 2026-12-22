/**
 * Three-valued evaluation of structured trigger conditions against the current
 * draft. Unknown/empty values produce "unknown", which remains "unknown" under
 * `not` so nothing fires on missing state.
 */
import { parseRef } from "../refs.js";
import { resolveItem, traversePath, type Draft } from "../state/index.js";
import type { Comparison, Condition, Json } from "../types.js";
import { isRecord, sameJson } from "../values.js";

export type Tri = "true" | "false" | "unknown";

function matchesComparison(value: Json | undefined, test: Comparison): Tri {
  if (value === undefined || value === null) return "unknown";
  if (test.is !== undefined && !sameJson(value, test.is)) return "false";
  if (test.not !== undefined && sameJson(value, test.not)) return "false";
  if (
    test.min !== undefined &&
    (typeof value !== "number" || value < test.min)
  )
    return "false";
  if (
    test.max !== undefined &&
    (typeof value !== "number" || value > test.max)
  )
    return "false";
  if (
    test.in !== undefined &&
    !test.in.some((candidate) => sameJson(value, candidate))
  )
    return "false";
  if (test.has !== undefined) {
    if (Array.isArray(value)) {
      const found = value.some(
        (entry) =>
          sameJson(entry, test.has) ||
          (typeof test.has === "string" &&
            isRecord(entry) &&
            (entry.id === test.has || entry.name === test.has)),
      );
      if (!found) return "false";
    } else if (isRecord(value)) {
      if (typeof test.has !== "string" || !Object.hasOwn(value, test.has))
        return "false";
    } else {
      return "false";
    }
  }
  return "true";
}

export function evaluateCondition(
  condition: Condition,
  draft: Draft,
  turn: number,
  fromPackage?: string,
): Tri {
  if ("all" in condition) {
    let sawUnknown = false;
    for (const inner of condition.all) {
      const res = evaluateCondition(inner, draft, turn, fromPackage);
      if (res === "false") return "false";
      if (res === "unknown") sawUnknown = true;
    }
    return sawUnknown ? "unknown" : "true";
  }
  if ("any" in condition) {
    let sawUnknown = false;
    for (const inner of condition.any) {
      const res = evaluateCondition(inner, draft, turn, fromPackage);
      if (res === "true") return "true";
      if (res === "unknown") sawUnknown = true;
    }
    return sawUnknown ? "unknown" : "false";
  }
  if ("not" in condition) {
    const inner = evaluateCondition(condition.not, draft, turn, fromPackage);
    if (inner === "unknown") return "unknown";
    return inner === "true" ? "false" : "true";
  }

  if (condition.state === "turn") {
    return matchesComparison(turn, condition.test);
  }

  const parsed = parseRef(condition.state);
  if (!parsed) return "unknown";

  const rawState = parsed.package
    ? `${parsed.package}#${parsed.id}`
    : parsed.id;
  const stateRes = resolveItem(draft.library, draft.created, rawState, {
    ...(fromPackage ? { from: fromPackage } : {}),
    expectedType: "state",
  });
  if (!stateRes.ok) return "unknown";
  const stateItem = draft.getItem(stateRes.ref);
  if (!stateItem || stateItem.type !== "state") return "unknown";

  if (parsed.key === "*") {
    if (stateItem.each !== "character") return "unknown";
    const charRefs = new Set<string>();
    for (const item of draft.allItems()) {
      if (item.type === "character") charRefs.add(item.ref);
    }
    const recorded = draft.eachValues.get(stateItem.ref);
    if (recorded) {
      for (const key of recorded.keys()) charRefs.add(key);
    }
    if (charRefs.size === 0) return "unknown";
    let sawUnknown = false;
    for (const charRef of charRefs) {
      const whole = draft.getWhole(stateItem, charRef);
      const val =
        parsed.path.length === 0 ? whole : traversePath(whole, parsed.path);
      const res = matchesComparison(val, condition.test);
      if (res === "true") return "true";
      if (res === "unknown") sawUnknown = true;
    }
    return sawUnknown ? "unknown" : "false";
  }

  if (stateItem.each === "character") {
    if (!parsed.key) return "unknown";
    const charRes = resolveItem(draft.library, draft.created, parsed.key, {
      ...(fromPackage ? { from: fromPackage } : {}),
      expectedType: "character",
    });
    if (!charRes.ok) return "unknown";
    const whole = draft.getWhole(stateItem, charRes.ref);
    const val =
      parsed.path.length === 0 ? whole : traversePath(whole, parsed.path);
    return matchesComparison(val, condition.test);
  }

  if (parsed.key) return "unknown";
  const whole = draft.getWhole(stateItem);
  const val =
    parsed.path.length === 0 ? whole : traversePath(whole, parsed.path);
  return matchesComparison(val, condition.test);
}
