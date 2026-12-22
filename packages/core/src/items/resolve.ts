/**
 * Single name-lookup implementation for Library: makeLibrary, extendLibrary,
 * restrictLibrary and locate.
 */
import { parseRef } from "../refs.js";
import type { Item, Library, Resolution, StateItem } from "../types.js";
import { hintOf, nearest } from "./near.js";

/** Why a name means nothing. `hint` holds suggestions, if there are any. */
export interface Unresolved {
  readonly ok: false;
  readonly reason: string;
  readonly hint?: string;
}

export type LocatedState =
  | {
      readonly ok: true;
      readonly state: StateItem;
      readonly key?: string;
      readonly path: readonly string[];
    }
  | Unresolved;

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
 * What a state reference such as "trust[mara].hp" points at. Checks
 * `each: character` against `[character]`; `"*"` is left to the caller.
 */
export function locate(
  library: Library,
  text: string,
  from?: string,
): LocatedState {
  const p = parseRef(text);
  if (!p) return no(`invalid state reference "${text}"`);
  const base = p.package ? `${p.package}#${p.id}` : p.id;
  const found = library.resolve(base, from);
  if (!found.ok) return unresolved("state", base, found);

  const state = library.items.get(found.ref)!;
  if (state.type !== "state")
    return no(`"${base}" is a ${state.type}, not a state`);
  if (state.each !== "character")
    return p.key === undefined
      ? { ok: true, state, path: p.path }
      : no(`state "${state.ref}" is not per character`);
  if (p.key === undefined)
    return no(`state "${state.ref}" is per character and needs [character]`);
  if (p.key === "*") return { ok: true, state, key: "*", path: p.path };

  const who = library.resolve(p.key, from);
  if (!who.ok) return unresolved("character", p.key, who);
  const character = library.items.get(who.ref)!;
  return character.type === "character"
    ? { ok: true, state, key: character.ref, path: p.path }
    : no(`"${p.key}" is a ${character.type}, not a character`);
}

const no = (reason: string): Unresolved => ({ ok: false, reason });

/** Words a failed Resolution for authors and models alike. */
export function unresolved(
  kind: string,
  name: string,
  { reason, candidates }: Extract<Resolution, { ok: false }>,
): Unresolved {
  return reason === "ambiguous"
    ? {
        ok: false,
        reason: `${kind} "${name}" is ambiguous`,
        hint: `use a full name: ${candidates.join(", ")}`,
      }
    : {
        ok: false,
        reason: `unknown ${kind} "${name}"`,
        hint: hintOf(candidates),
      };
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

  return {
    ok: false,
    reason: "unknown",
    candidates: closest([...map.values()], name, from),
  };
}

/** Up to three refs whose id, ref or display name is close to a wrong name. */
function closest(
  all: readonly Entry[],
  name: string,
  from: string | undefined,
): string[] {
  const foreign = (e: Entry) =>
    Number(from !== undefined && e.package !== from);
  const entries = [...all].sort(
    (a, b) => foreign(a) - foreign(b) || (a.ref < b.ref ? -1 : 1),
  );
  const labels = (e: Entry) => [e.ref, e.id ?? e.name, e.name];
  const known = entries.flatMap(labels);
  const near = [
    ...nearest(name, known),
    ...nearest(name.slice(name.indexOf("#") + 1), known),
  ];
  const refs = near.flatMap((label) =>
    entries.filter((e) => labels(e).includes(label)).map((e) => e.ref),
  );
  return [...new Set(refs)].slice(0, 3);
}
