/**
 * Gives translated rule items IDs that do not collide with author items, other
 * rules, or existing lock effects. Conditions and changes follow a renamed
 * state; `reveal` does not, because it can only mean an item the author wrote.
 */
import {
  formatRef,
  idFromName,
  isItemId,
  numberedId,
  parseRef,
} from "../refs.js";
import type { Json } from "../types.js";
import { isRecord } from "../values.js";

export type RawRuleItem = Readonly<Record<string, Json>>;

export function renameRuleItems(
  items: readonly RawRuleItem[],
  taken: Set<string>,
  pkgId: string,
): RawRuleItem[] {
  const words = wordsIn(items);
  const ownStates = new Set<string>();
  const renames = new Map<string, string>();
  const named = items.map((raw) => {
    const id = effectiveItemId(raw);
    // Written out, so that the lock shows every ID that is in use.
    const item = id ? { ...raw, id } : raw;
    const isState = typeOf(raw) === "state";
    // Two states of the same name: nobody knows which one is meant. Leave the
    // duplicate for the check.
    if (!id || (isState && ownStates.has(id))) return item;
    if (isState) ownStates.add(id);
    if (!taken.has(id)) {
      taken.add(id);
      return item;
    }
    let n = 2;
    while (taken.has(numberedId(id, n)) || words.has(numberedId(id, n))) n++;
    const next = numberedId(id, n);
    taken.add(next);
    if (isState) renames.set(id, next);
    return { ...item, id: next };
  });
  if (renames.size === 0) return named;

  const rename = (key: string) => {
    const parsed = parseRef(key);
    const next = parsed && renames.get(parsed.id);
    const foreign = parsed?.package !== undefined && parsed.package !== pkgId;
    return next && !foreign ? formatRef({ ...parsed, id: next }) : key;
  };
  return named.map((item) =>
    typeOf(item) === "trigger"
      ? (renameStateKeys(item, rename) as RawRuleItem)
      : item,
  );
}

/** Every word in it that could be an ID; some words too many do no harm. */
export const wordsIn = (value: unknown): Set<string> =>
  new Set(JSON.stringify(value).match(/[\p{L}\p{M}\p{N}_-]+/gu));

const NAMES_STATES = new Set(["when", "set", "add"]);
const GROUPS = new Set(["all", "any", "not"]);
const OTHER_TESTS = new Set(["has", "at", "turn"]);

/** States are only ever named by the keys in `when`, `set` and `add`. */
function renameStateKeys(
  raw: Json,
  rename: (key: string) => string,
  names = false,
): Json {
  if (Array.isArray(raw))
    return raw.map((entry) => renameStateKeys(entry, rename, names));
  if (!isRecord(raw)) return raw;
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => {
      if (names && !GROUPS.has(key))
        return [OTHER_TESTS.has(key) ? key : rename(key), value];
      return [
        key,
        renameStateKeys(value, rename, names || NAMES_STATES.has(key)),
      ];
    }),
  );
}

const typeOf = (raw: RawRuleItem) =>
  typeof raw.type === "string" ? raw.type.trim() : undefined;

function effectiveItemId(raw: RawRuleItem): string {
  if (typeof raw.id === "string" && isItemId(raw.id)) return raw.id;
  return typeof raw.name === "string" ? idFromName(raw.name) : "";
}
