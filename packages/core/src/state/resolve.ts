/**
 * Resolves item, character, state and ability references across the library and
 * session-created items.
 * - With `from` (package code / triggers): bare IDs only mean items of `from`,
 *   with no fallback to other packages.
 * - Without `from` (agents): a unique match among all visible items counts.
 */
import { idFromName, parseRef, type Ref } from "../refs.js";
import {
  SESSION,
  type Ability,
  type Item,
  type Json,
  type Library,
  type Resolution,
  type StateItem,
} from "../types.js";
import { isRecord } from "../values.js";

const MAX_REF_LENGTH = 300;
const TAIL_PATH = /^((?:\.[\p{L}\p{N}_-]+)*)$/u;

export function packageOf(ref: string): string | undefined {
  const hash = ref.indexOf("#");
  return hash > 0 ? ref.slice(0, hash) : undefined;
}

/** True when two state paths touch the same or nested fields. */
export function pathsOverlap(
  a: readonly string[],
  b: readonly string[],
): boolean {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function traversePath(
  value: Json,
  path: readonly string[],
): Json | undefined {
  let current: Json = value;
  for (const part of path) {
    if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined;
    current = current[part]!;
  }
  return current;
}

/**
 * Parses a ref from an agent, allowing display names (including spaces) as the
 * base item name or inside [brackets].
 */
export function parseAgentRef(text: string): Ref | undefined {
  if (text.length > MAX_REF_LENGTH) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const strict = parseRef(trimmed);
  if (strict) return strict;

  if (trimmed.startsWith("#")) return undefined;
  const open = trimmed.indexOf("[");
  const close = trimmed.indexOf("]");
  if ((open >= 0) !== (close >= 0) || (open >= 0 && close < open))
    return undefined;

  let head: string;
  let key: string | undefined;
  let pathStr = "";

  if (open >= 0) {
    head = trimmed.slice(0, open).trim();
    key = trimmed.slice(open + 1, close).trim();
    pathStr = trimmed.slice(close + 1);
    if (
      !key ||
      key.includes("[") ||
      trimmed.indexOf("[", close) >= 0 ||
      trimmed.indexOf("]", close + 1) >= 0
    )
      return undefined;
  } else {
    const dot = trimmed.indexOf(".");
    head = dot >= 0 ? trimmed.slice(0, dot).trim() : trimmed;
    pathStr = dot >= 0 ? trimmed.slice(dot) : "";
  }

  if (!head || (pathStr && !TAIL_PATH.test(pathStr))) return undefined;
  const hash = head.indexOf("#");
  if (hash >= 0 && head.indexOf("#", hash + 1) >= 0) return undefined;
  const pkg = hash > 0 ? head.slice(0, hash).trim() : undefined;
  const id = hash > 0 ? head.slice(hash + 1).trim() : head;
  if (!id) return undefined;

  return {
    ...(pkg ? { package: pkg } : {}),
    id,
    ...(key ? { key } : {}),
    path: pathStr ? pathStr.slice(1).split(".") : [],
  };
}

export interface ResolveOptions {
  /** Package scope for code/triggers: bare IDs only look in this package. */
  readonly from?: string;
  readonly lenient?: boolean;
  /** Visibility filter; hidden items behave identically to unknown items. */
  readonly isVisible?: (item: Item) => boolean;
  /** Set false when unknown and hidden items must return no near-miss hints. */
  readonly includeCandidates?: boolean;
  readonly expectedType?: Item["type"];
}

export function allItemsOf(
  library: Library,
  created: ReadonlyMap<string, Item>,
): Item[] {
  const out: Item[] = [];
  for (const item of library.items.values()) out.push(item);
  for (const item of created.values()) out.push(item);
  return out;
}

export function getItemByRef(
  library: Library,
  created: ReadonlyMap<string, Item>,
  ref: string,
): Item | undefined {
  return library.items.get(ref) ?? created.get(ref);
}

/** Resolves an item name or ref across library + created items. */
export function resolveItem(
  library: Library,
  created: ReadonlyMap<string, Item>,
  rawName: string,
  options: ResolveOptions = {},
): Resolution {
  const {
    from,
    lenient = false,
    isVisible = () => true,
    includeCandidates = true,
    expectedType,
  } = options;
  const name = rawName.trim();
  if (!name) return { ok: false, reason: "unknown", candidates: [] };

  const visible = (item: Item | undefined): item is Item =>
    item !== undefined && isVisible(item);

  // 1. Full ref ("package#id")
  const hash = name.indexOf("#");
  if (hash > 0) {
    const pkg = name.slice(0, hash);
    const id = name.slice(hash + 1);
    const exact =
      pkg === SESSION ? created.get(name) : library.items.get(name);
    if (visible(exact)) return { ok: true, ref: exact.ref };
    if (lenient && id) {
      const lower = id.toLowerCase();
      const inPkg = allItemsOf(library, created).filter(
        (item) =>
          visible(item) &&
          item.package === pkg &&
          (item.name.toLowerCase() === lower || item.id === idFromName(id)),
      );
      const picked = narrowByType(inPkg, expectedType);
      if (picked.length === 1) return { ok: true, ref: picked[0]!.ref };
      if (picked.length > 1)
        return {
          ok: false,
          reason: "ambiguous",
          candidates: includeCandidates ? picked.map((i) => i.ref) : [],
        };
    }
    return {
      ok: false,
      reason: "unknown",
      candidates: includeCandidates
        ? nearMissItems(library, created, name, isVisible, expectedType)
        : [],
    };
  }

  // 2. Package-scoped bare name: ONLY items in `from`, never falling back to other packages.
  if (from) {
    const own =
      from === SESSION
        ? created.get(`${SESSION}#${name}`)
        : library.items.get(`${from}#${name}`);
    if (visible(own)) return { ok: true, ref: own.ref };
    return {
      ok: false,
      reason: "unknown",
      candidates: includeCandidates
        ? nearMissItems(
            library,
            created,
            name,
            (item) => item.package === from && isVisible(item),
            expectedType,
          )
        : [],
    };
  }

  const pool = allItemsOf(library, created).filter(visible);

  // 3. Unique exact ID match among all visible items
  const byId = narrowByType(
    pool.filter((item) => item.id === name),
    expectedType,
  );
  if (byId.length === 1) return { ok: true, ref: byId[0]!.ref };
  if (byId.length > 1)
    return {
      ok: false,
      reason: "ambiguous",
      candidates: includeCandidates ? byId.map((i) => i.ref) : [],
    };

  // 4. Lenient agent matching: unique display name or slugified ID
  if (lenient) {
    const lower = name.toLowerCase();
    const byName = narrowByType(
      pool.filter((item) => item.name.trim().toLowerCase() === lower),
      expectedType,
    );
    if (byName.length === 1) return { ok: true, ref: byName[0]!.ref };
    if (byName.length > 1)
      return {
        ok: false,
        reason: "ambiguous",
        candidates: includeCandidates ? byName.map((i) => i.ref) : [],
      };

    const slug = idFromName(name);
    if (slug) {
      const bySlug = narrowByType(
        pool.filter((item) => item.id === slug),
        expectedType,
      );
      if (bySlug.length === 1) return { ok: true, ref: bySlug[0]!.ref };
      if (bySlug.length > 1)
        return {
          ok: false,
          reason: "ambiguous",
          candidates: includeCandidates ? bySlug.map((i) => i.ref) : [],
        };
    }
  }

  return {
    ok: false,
    reason: "unknown",
    candidates: includeCandidates
      ? nearMissItems(library, created, name, isVisible, expectedType)
      : [],
  };
}

export function resolveAbility(
  library: Library,
  rawName: string,
  from?: string,
): Ability | undefined {
  const res = library.resolveAbility(rawName.trim(), from);
  return res.ok ? library.abilities.get(res.ref) : undefined;
}

export function aboutItemsOf(
  library: Library,
  created: ReadonlyMap<string, Item>,
  ref: string,
): Item[] {
  const result = [...library.about(ref)];
  const seen = new Set(result.map((item) => item.ref));
  for (const item of created.values()) {
    if (!item.about || seen.has(item.ref)) continue;
    const target = resolveItem(library, created, item.about, { lenient: true });
    if (target.ok && target.ref === ref) {
      result.push(item);
      seen.add(item.ref);
    }
  }
  return result;
}

export function readStateWholeValue(
  stateItem: StateItem,
  values: ReadonlyMap<string, Json>,
  eachValues: ReadonlyMap<string, ReadonlyMap<string, Json>>,
  charRef?: string,
): Json {
  if (stateItem.each === "character") {
    if (!charRef) return stateItem.initial;
    const perChar = eachValues.get(stateItem.ref);
    return perChar && perChar.has(charRef)
      ? perChar.get(charRef)!
      : stateItem.initial;
  }
  return values.has(stateItem.ref)
    ? values.get(stateItem.ref)!
    : stateItem.initial;
}

function narrowByType(
  items: readonly Item[],
  expectedType?: Item["type"],
): readonly Item[] {
  if (!expectedType || items.length <= 1) return items;
  const typed = items.filter((item) => item.type === expectedType);
  return typed.length > 0 ? typed : items;
}

function nearMissItems(
  library: Library,
  created: ReadonlyMap<string, Item>,
  query: string,
  isVisible: (item: Item) => boolean,
  expectedType?: Item["type"],
): string[] {
  const q = query.toLowerCase();
  const candidates: { ref: string; dist: number }[] = [];
  for (const item of allItemsOf(library, created)) {
    if (!isVisible(item)) continue;
    if (expectedType && item.type !== expectedType) continue;
    const d = Math.min(
      editDistance(q, item.id.toLowerCase()),
      editDistance(q, item.name.toLowerCase()),
      editDistance(q, item.ref.toLowerCase()),
    );
    const limit = Math.max(
      2,
      Math.floor(Math.max(q.length, item.id.length) / 3),
    );
    if (d <= limit) candidates.push({ ref: item.ref, dist: d });
  }
  candidates.sort((a, b) => a.dist - b.dist || a.ref.localeCompare(b.ref));
  return candidates.slice(0, 3).map((c) => c.ref);
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    prev = curr;
  }
  return prev[b.length]!;
}
