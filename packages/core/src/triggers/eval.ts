/** Three-valued evaluation of trigger conditions; unknown stays unknown under `not`. */
import { locate } from "../items/index.js";
import { traversePath, type Draft } from "../state/index.js";
import type { Comparison, Condition, Json } from "../types.js";
import { isRecord, sameJson } from "../values.js";

export type Tri = "true" | "false" | "unknown";

function compare(value: Json | undefined, test: Comparison): Tri {
  if (value === undefined || value === null) return "unknown";
  if (test.is !== undefined && !sameJson(value, test.is)) return "false";
  if (test.not !== undefined && sameJson(value, test.not)) return "false";
  if (test.min !== undefined && (typeof value !== "number" || value < test.min))
    return "false";
  if (test.max !== undefined && (typeof value !== "number" || value > test.max))
    return "false";
  if (test.in !== undefined && !test.in.some((c) => sameJson(value, c)))
    return "false";
  if (test.has !== undefined) {
    if (Array.isArray(value)) {
      const hit = value.some(
        (e) =>
          sameJson(e, test.has) ||
          (typeof test.has === "string" &&
            isRecord(e) &&
            (e.id === test.has || e.name === test.has)),
      );
      if (!hit) return "false";
    } else if (isRecord(value)) {
      if (typeof test.has !== "string" || !Object.hasOwn(value, test.has))
        return "false";
    } else return "false";
  }
  return "true";
}

export function evaluateCondition(
  condition: Condition,
  draft: Draft,
  turn: number,
): Tri {
  if ("all" in condition) {
    let unknown = false;
    for (const c of condition.all) {
      const r = evaluateCondition(c, draft, turn);
      if (r === "false") return "false";
      if (r === "unknown") unknown = true;
    }
    return unknown ? "unknown" : "true";
  }
  if ("any" in condition) {
    let unknown = false;
    for (const c of condition.any) {
      const r = evaluateCondition(c, draft, turn);
      if (r === "true") return "true";
      if (r === "unknown") unknown = true;
    }
    return unknown ? "unknown" : "false";
  }
  if ("not" in condition) {
    const r = evaluateCondition(condition.not, draft, turn);
    return r === "unknown" ? "unknown" : r === "true" ? "false" : "true";
  }
  if (condition.state === "turn") return compare(turn, condition.test);

  // Refs in compiled triggers are already full after buildLibrary.
  const loc = locate(draft.library, condition.state);
  if (!loc.ok) return "unknown";
  const readAt = (charRef?: string) => {
    const whole = draft.getWhole(loc.state, charRef);
    return loc.path.length === 0 ? whole : traversePath(whole, loc.path);
  };

  if (loc.key === "*") {
    const chars = new Set(
      [...draft.library.items.values()]
        .filter((i) => i.type === "character")
        .map((i) => i.ref),
    );
    for (const k of draft.state.eachValues.get(loc.state.ref)?.keys() ?? [])
      chars.add(k);
    if (chars.size === 0) return "unknown";
    let unknown = false;
    for (const charRef of chars) {
      const r = compare(readAt(charRef), condition.test);
      if (r === "true") return "true";
      if (r === "unknown") unknown = true;
    }
    return unknown ? "unknown" : "false";
  }
  return compare(readAt(loc.key), condition.test);
}
