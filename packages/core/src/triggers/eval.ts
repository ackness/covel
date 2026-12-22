/** Three-valued trigger condition evaluation (`boolean | undefined`). */
import { locate } from "../items/index.js";
import { placeOf, thingCount, type Draft } from "../state/index.js";
import { PLAYER, type Comparison, type Condition, type Json } from "../types.js";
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

export function evaluateCondition(
  condition: Condition,
  draft: Draft,
  triggerPackage?: string,
): Truth {
  if ("any" in condition)
    return some(
      condition.any.map((c) => evaluateCondition(c, draft, triggerPackage)),
    );
  if ("all" in condition)
    return not(
      some(
        condition.all.map((c) =>
          not(evaluateCondition(c, draft, triggerPackage)),
        ),
      ),
    );
  if ("not" in condition)
    return not(evaluateCondition(condition.not, draft, triggerPackage));

  if ("has" in condition) {
    const thing = draft.library.items.get(condition.has.thing);
    if (!thing || thing.type !== "thing") return undefined;
    if (
      condition.has.who !== PLAYER &&
      !draft.library.items.has(condition.has.who)
    )
      return undefined;
    const count = thingCount(thing, condition.has.who, draft.state);
    const min =
      condition.has.min ?? (condition.has.max === undefined ? 1 : undefined);
    const max = condition.has.max;
    if (min !== undefined && count < min) return false;
    if (max !== undefined && count > max) return false;
    return true;
  }

  if ("at" in condition) {
    // Unknown location is false (not undefined), so `not: { at: ... }` holds.
    return placeOf(condition.at.who, draft.library, draft.state) ===
      condition.at.place;
  }

  if (condition.state === "turn") return compare(draft.turn, condition.test);

  const loc = locate(draft.library, condition.state);
  if (!loc.ok) return undefined;

  if (loc.key === "*") {
    const chars = [...draft.library.items.values()]
      .filter(
        (i) =>
          i.type === "character" &&
          (!i.secret ||
            (triggerPackage !== undefined && i.package === triggerPackage)),
      )
      .map((i) => i.ref);
    if (chars.length === 0) return undefined;
    return some(
      chars.map((c) =>
        compare(draft.read(loc.state, c, loc.path), condition.test),
      ),
    );
  }
  return compare(draft.read(loc.state, loc.key, loc.path), condition.test);
}
