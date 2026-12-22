/** Three-valued trigger condition evaluation (`boolean | undefined`). */
import { locate } from "../items/index.js";
import { traversePath, type Draft } from "../state/index.js";
import type { Comparison, Condition, Json } from "../types.js";
import { isRecord, sameJson } from "../values.js";

export type Truth = boolean | undefined;

const not = (t: Truth): Truth => (t === undefined ? undefined : !t);
const some = (list: readonly Truth[]): Truth =>
  list.includes(true) ? true : list.includes(undefined) ? undefined : false;

function compare(value: Json | undefined, test: Comparison): Truth {
  if (value === undefined || value === null) return undefined;
  if (test.is !== undefined && !sameJson(value, test.is)) return false;
  if (test.not !== undefined && sameJson(value, test.not)) return false;
  if (test.min !== undefined && (typeof value !== "number" || value < test.min))
    return false;
  if (test.max !== undefined && (typeof value !== "number" || value > test.max))
    return false;
  if (test.in !== undefined && !test.in.some((c) => sameJson(value, c)))
    return false;
  if (test.has !== undefined) {
    if (Array.isArray(value)) {
      return value.some(
        (e) =>
          sameJson(e, test.has) ||
          (typeof test.has === "string" &&
            isRecord(e) &&
            (e.id === test.has || e.name === test.has)),
      );
    }
    return (
      isRecord(value) &&
      typeof test.has === "string" &&
      Object.hasOwn(value, test.has)
    );
  }
  return true;
}

export function evaluateCondition(condition: Condition, draft: Draft): Truth {
  if ("any" in condition)
    return some(condition.any.map((c) => evaluateCondition(c, draft)));
  if ("all" in condition)
    return not(
      some(condition.all.map((c) => not(evaluateCondition(c, draft)))),
    );
  if ("not" in condition) return not(evaluateCondition(condition.not, draft));
  if (condition.state === "turn") return compare(draft.turn, condition.test);

  const loc = locate(draft.library, condition.state);
  if (!loc.ok) return undefined;
  const readAt = (charRef?: string) => {
    const whole = draft.getWhole(loc.state, charRef);
    return loc.path.length === 0 ? whole : traversePath(whole, loc.path);
  };

  if (loc.key === "*") {
    const chars = [...draft.library.items.values()]
      .filter((i) => i.type === "character")
      .map((i) => i.ref);
    if (chars.length === 0) return undefined;
    return some(chars.map((c) => compare(readAt(c), condition.test)));
  }
  return compare(readAt(loc.key), condition.test);
}
