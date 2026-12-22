/**
 * Resolves item, character, state and ability references across the library and
 * session-created items, supporting strict package scoping for code and lenient
 * name matching for agents.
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

const TAIL_PATH = /^((?:\.[\p{L}\p{N}_-]+)*)$/u;

/**
 * Parses a ref from an agent, allowing display names (including spaces) as the
 * base item name or inside [brackets].
 */
export function parseAgentRef(text: string): Ref | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const strict = parseRef(trimmed);
  if (strict) return strict;

  // Reject malformed brackets or leading hash.
  if (trimmed.startsWith("#")) return undefined;
  const open = trimmed.indexOf("[");
  const close = trimmed.indexOf("]");
  if ((open >= 0) !== (close >= 0)) return undefined;
  if (open >= 0 && close < open) return undefined;

  let head: string;
  let key: string | undefined;
  let pathStr = "";

  if (open >= 0) {
    head = trimmed.slice(0, open).trim();
    key = trimmed.slice(open + 1, close).trim();
    pathStr = trimmed.slice(close + 1);
    if (!key || trimmed.indexOf("[", close) >= 0 || trimmed.indexOf("]", close + 1) >= 0)
      return undefined;
  } else {
    // Allow trailing .path only when dots separate valid path segments.
    const dot = trimmed.indexOf(".");
    if (dot >= 0) {
      head = trimmed.slice(0, dot).trim();
      pathStr = trimmed.slice(dot);
    } else {
      head = trimmed;
    }
  }

  if (!head) return undefined;
  if (pathStr && !TAIL_PATH.test(pathStr)) return undefined;

  const hash = head.indexOf("#");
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
  readonly from?: string;
  readonly lenient?: boolean;
  readonly includeSecrets?: boolean;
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
    includeSecrets = true,
    expectedType,
  } = options;
  const name = rawName.trim();
  if (!name) return { ok: false, reason: "unknown", candidates: [] };

  const visible = (item: Item | undefined): item is Item =>
    item !== undefined && (includeSecrets || !item.secret);

  // 1. Full ref ("package#id")
  const hash = name.indexOf("#");
  if (hash > 0) {
    const pkg = name.slice(0, hash);
    const id = name.slice(hash + 1);
    const exact =
      pkg === SESSION ? created.get(name) : library.items.get(name);
    if (visible(exact)) return { ok: true, ref: exact.ref };
    // In lenient mode, also check name match inside that specific package.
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
          candidates: picked.map((i) => i.ref),
        };
    }
    return {
      ok: false,
      reason: "unknown",
      candidates: nearMissItems(library, created, name, includeSecrets, expectedType),
    };
  }

  // 2. Own package first (when `from` is provided)
  if (from) {
    const own =
      from === SESSION
        ? created.get(`${SESSION}#${name}`)
        : library.items.get(`${from}#${name}`);
    if (visible(own)) return { ok: true, ref: own.ref };
  }

  const pool = allItemsOf(library, created).filter(visible);

  // 3. Exact ID match across all active packages + session items
  const byId = narrowByType(
    pool.filter((item) => item.id === name),
    expectedType,
  );
  if (byId.length === 1) return { ok: true, ref: byId[0]!.ref };
  if (byId.length > 1)
    return {
      ok: false,
      reason: "ambiguous",
      candidates: byId.map((i) => i.ref),
    };

  // 4. Lenient agent matching: display name (case-insensitive) or slugified id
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
        candidates: byName.map((i) => i.ref),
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
          candidates: bySlug.map((i) => i.ref),
        };
    }
  }

  return {
    ok: false,
    reason: "unknown",
    candidates: nearMissItems(library, created, name, includeSecrets, expectedType),
  };
}

export function resolveAbility(
  library: Library,
  rawName: string,
  from?: string,
): Ability | undefined {
  const res = library.resolveAbility(rawName.trim(), from);
  if (res.ok) return library.abilities.get(res.ref);
  return undefined;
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
    if (perChar && perChar.has(charRef)) return perChar.get(charRef)!;
    return stateItem.initial;
  }
  return values.has(stateItem.ref) ? values.get(stateItem.ref)! : stateItem.initial;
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
  includeSecrets: boolean,
  expectedType?: Item["type"],
): string[] {
  const q = query.toLowerCase();
  const candidates: { ref: string; dist: number }[] = [];
  for (const item of allItemsOf(library, created)) {
    if (!includeSecrets && item.secret) continue;
    if (expectedType && item.type !== expectedType) continue;
    const d = Math.min(
      editDistance(q, item.id.toLowerCase()),
      editDistance(q, item.name.toLowerCase()),
      editDistance(q, item.ref.toLowerCase()),
    );
    const limit = Math.max(2, Math.floor(Math.max(q.length, item.id.length) / 3));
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
