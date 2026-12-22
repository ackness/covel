/** Three-valued trigger condition evaluation (`boolean | undefined`). */
import { locate } from "../items/index.js";
import { placeOf, thingCount, type Draft } from "../state/index.js";
import { PLAYER, type Condition } from "../types.js";
import { compareValue } from "../values.js";

export type Truth = boolean | undefined;

const not = (t: Truth): Truth => (t === undefined ? undefined : !t);
const some = (list: readonly Truth[]): Truth =>
  list.includes(true) ? true : list.includes(undefined) ? undefined : false;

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
    return (
      placeOf(condition.at.who, draft.library, draft.state) ===
      condition.at.place
    );
  }

  if (condition.state === "turn")
    return compareValue(draft.turn, condition.test);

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
        compareValue(draft.read(loc.state, c, loc.path), condition.test),
      ),
    );
  }
  return compareValue(draft.read(loc.state, loc.key, loc.path), condition.test);
}
