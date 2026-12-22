/**
 * Single name-lookup implementation for Library: makeLibrary, extendLibrary,
 * restrictLibrary and locate.
 */
import { parseRef } from "../refs.js";
import type { Item, Library, Resolution, StateItem } from "../types.js";
import { hintOf, nearest } from "./near.js";

export interface LocatedState {
  readonly state: StateItem;
  readonly key?: string;
  readonly path: readonly string[];
}

type Parts = Pick<
  Library,
  | "packages"
  | "problems"
  | "start"
  | "items"
  | "abilities"
  | "guards"
  | "turnEnds"
>;
type Entry = {
  readonly ref: string;
  readonly package: string;
  readonly id?: string;
  readonly name: string;
};

/** Single constructor for Library; owns resolve, resolveAbility and about. */
export function makeLibrary(parts: Parts): Library {
  const aboutMap = new Map<string, Item[]>();
  for (const item of parts.items.values()) {
    if (!item.about || !parts.items.has(item.about)) continue;
    const list = aboutMap.get(item.about);
    if (list) list.push(item);
    else aboutMap.set(item.about, [item]);
  }
  return {
    ...parts,
    resolve: (name, from) => resolveEntry(parts.items, name, from, true),
    resolveAbility: (name, from) =>
      resolveEntry(parts.abilities, name, from, false),
    about: (ref) => aboutMap.get(ref) ?? [],
  };
}

/** The same library plus items created during play. */
export function extendLibrary(
  library: Library,
  created: readonly Item[],
): Library {
  const items = new Map(library.items);
  for (const item of created) items.set(item.ref, item);
  return makeLibrary({ ...library, items });
}

/** A view containing only items for which `sees` is true. */
export function restrictLibrary(
  library: Library,
  sees: (item: Item) => boolean,
): Library {
  const items = new Map<string, Item>();
  for (const [ref, item] of library.items) if (sees(item)) items.set(ref, item);
  const start =
    library.start && items.has(library.start) ? library.start : undefined;
  return makeLibrary({ ...library, start, items });
}

/**
 * Resolves a state reference such as "trust[mara].hp", or explains why it
 * means nothing (with candidates). Checks `each: character` against
 * `[character]`; `"*"` is left to the caller.
 */
export function locate(
  library: Library,
  text: string,
  from?: string,
): LocatedState | string {
  const p = parseRef(text);
  if (!p) return `invalid state reference "${text}"`;
  const base = p.package ? `${p.package}#${p.id}` : p.id;
  const res = library.resolve(base, from);
  if (!res.ok) return unresolvedText("state", base, res);

  const state = library.items.get(res.ref)!;
  if (state.type !== "state")
    return `"${base}" is a ${state.type}, not a state`;
  if (state.each !== "character")
    return p.key !== undefined
      ? `state "${state.ref}" is not per character`
      : { state, path: p.path };
  if (p.key === undefined)
    return `state "${state.ref}" is per character and needs [character]`;
  if (p.key === "*") return { state, key: "*", path: p.path };

  const charRes = library.resolve(p.key, from);
  if (!charRes.ok) return unresolvedText("character", p.key, charRes);
  const char = library.items.get(charRes.ref)!;
  return char.type === "character"
    ? { state, key: char.ref, path: p.path }
    : `"${p.key}" is a ${char.type}, not a character`;
}

export function splitUnresolved(
  kind: string,
  name: string,
  res: Extract<Resolution, { ok: false }>,
): [string, string | undefined] {
  return res.reason === "ambiguous"
    ? [
        `${kind} "${name}" is ambiguous`,
        `use a full name: ${res.candidates.join(", ")}`,
      ]
    : [`unknown ${kind} "${name}"`, hintOf(res.candidates)];
}

function unresolvedText(
  kind: string,
  name: string,
  res: Extract<Resolution, { ok: false }>,
): string {
  const [msg, hint] = splitUnresolved(kind, name, res);
  return hint ? `${msg} (${hint})` : msg;
}

function resolveEntry(
  map: ReadonlyMap<string, Entry>,
  raw: string,
  from: string | undefined,
  byName: boolean,
): Resolution {
  const name = raw.trim();
  if (!name) return { ok: false, reason: "unknown", candidates: [] };
  if (name.includes("#")) {
    const p = parseRef(name);
    if (
      p?.package &&
      !p.key &&
      !p.path.length &&
      map.has(`${p.package}#${p.id}`)
    )
      return { ok: true, ref: `${p.package}#${p.id}` };
  } else if (from !== undefined) {
    // Bare names in packages only ever mean items of the same package.
    if (map.has(`${from}#${name}`)) return { ok: true, ref: `${from}#${name}` };
  } else {
    const pick = (pred: (e: Entry) => boolean): Resolution | undefined => {
      const refs = [...map.values()]
        .filter(pred)
        .map((e) => e.ref)
        .sort((a, b) => (a < b ? -1 : 1));
      if (refs.length === 1) return { ok: true, ref: refs[0]! };
      return refs.length > 1
        ? { ok: false, reason: "ambiguous", candidates: refs.slice(0, 3) }
        : undefined;
    };
    const hit =
      pick((e) => (e.id ?? e.name) === name) ??
      (byName
        ? pick((e) => e.name.toLowerCase() === name.toLowerCase())
        : undefined);
    if (hit) return hit;
  }

  const entries = [...map.values()].sort(
    (a, b) =>
      +(from !== undefined && a.package !== from) -
        +(from !== undefined && b.package !== from) || (a.ref < b.ref ? -1 : 1),
  );
  const short = name.includes("#") ? name.slice(name.indexOf("#") + 1) : name;
  const candidates: string[] = [];
  const push = (r: string) => {
    if (candidates.length < 3 && !candidates.includes(r)) candidates.push(r);
  };
  if (name.includes("#"))
    for (const r of nearest(
      name,
      entries.map((e) => e.ref),
      3,
    ))
      push(r);
  for (const l of nearest(
    short,
    entries.map((e) => e.id ?? e.name),
    3,
  ))
    for (const e of entries) if ((e.id ?? e.name) === l) push(e.ref);
  if (byName && from === undefined && !name.includes("#"))
    for (const l of nearest(
      name,
      entries.map((e) => e.name),
      3,
    ))
      for (const e of entries) if (e.name === l) push(e.ref);
  return { ok: false, reason: "unknown", candidates };
}
