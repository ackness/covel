/**
 * Single name-lookup implementation for Library: makeLibrary, extendLibrary,
 * restrictLibrary and locate.
 */
import { parseRef } from "../refs.js";
import {
  NONE,
  PLAYER,
  type Item,
  type Library,
  type OtherItem,
  type Resolution,
  type StateItem,
  type TriggerItem,
  type TypeItem,
} from "../types.js";
import { hintOf, nearest } from "./near.js";

/** Why a name means nothing. `hint` holds suggestions, if there are any. */
export interface Unresolved {
  readonly ok: false;
  readonly reason: string;
  readonly hint?: string;
}

export type ResolvedRef =
  { readonly ok: true; readonly ref: string } | Unresolved;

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
  "packages" | "problems" | "start" | "items" | "runtimes" | "unagreedEachRuns"
>;
type Entry = {
  readonly type?: Item["type"];
  readonly ref: string;
  readonly package: string;
  readonly id?: string;
  readonly name: string;
};

/** Derives step triggers for every item that fits a type with an event field. */
function buildTriggers(
  items: ReadonlyMap<string, Item>,
): ReadonlyMap<string, TriggerItem> {
  const list: TriggerItem[] = [];
  for (const item of items.values()) {
    if (item.type === "trigger") {
      list.push(item);
      continue;
    }
    if (item.type !== "other" || !item.definedBy) continue;
    const typeItem = items.get(item.definedBy);
    if (typeItem?.type !== "type") continue;
    list.push(...deriveItemSteps(item, typeItem));
  }
  list.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return new Map(list.map((t) => [t.ref, t]));
}

export interface ItemEventField {
  readonly field: string;
  readonly kind: "list" | "single";
  readonly events: readonly string[];
}

/** Extracts the `means: "event"` field and non-empty trimmed event sentences of a typed item. */
export function extractEventField(
  item: OtherItem,
  typeItem: TypeItem,
): ItemEventField | undefined {
  const entry = Object.entries(typeItem.fields).find(
    ([, spec]) => spec.means === "event",
  );
  if (!entry) return undefined;
  const [field, fieldSpec] = entry;
  const kind: "list" | "single" | undefined =
    fieldSpec.spec.kind === "text"
      ? "single"
      : fieldSpec.spec.kind === "list"
        ? "list"
        : undefined;
  if (!kind) return undefined;
  const raw = Object.hasOwn(item.data, field) ? item.data[field] : undefined;
  const rawList =
    kind === "single"
      ? typeof raw === "string"
        ? [raw]
        : []
      : Array.isArray(raw)
        ? raw
        : [];
  const events = rawList
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.trim());
  return { field, kind, events };
}

function deriveItemSteps(item: OtherItem, typeItem: TypeItem): TriggerItem[] {
  const extracted = extractEventField(item, typeItem);
  if (!extracted) return [];
  const { field: fieldName, events: sentences } = extracted;
  const count = sentences.length;
  return sentences.map((sentence, i): TriggerItem => {
    const index = i + 1;
    const id = `${item.id}.${fieldName}.${index}`;
    const after = i > 0 ? `${item.ref}.${fieldName}.${i}` : undefined;
    return {
      type: "trigger",
      ref: `${item.ref}.${fieldName}.${index}`,
      package: item.package,
      id,
      name: item.name,
      text: "",
      secret: item.secret,
      keys: [],
      data: {},
      event: sentence,
      repeat: "once",
      outcomes: [{ do: [] }],
      step: {
        item: item.ref,
        index,
        count,
        ...(after !== undefined ? { after } : {}),
      },
    };
  });
}

/** Single constructor for Library; owns triggers, resolve, resolveRuntime and about. */
export function makeLibrary(parts: Parts): Library {
  const aboutMap = new Map<string, Item[]>();
  for (const item of parts.items.values()) {
    if (!item.about || !parts.items.has(item.about)) continue;
    const list = aboutMap.get(item.about);
    if (list) list.push(item);
    else aboutMap.set(item.about, [item]);
  }
  // Not the order in which packages happened to be given.
  for (const list of aboutMap.values())
    list.sort((a, b) => (a.ref < b.ref ? -1 : 1));
  const triggers = buildTriggers(parts.items);
  const callRuntimes = new Map<string, Entry>();
  for (const [ref, rt] of parts.runtimes) {
    if (rt.at === "call") {
      callRuntimes.set(ref, {
        ref: rt.ref,
        package: rt.package,
        id: rt.id,
        name: rt.id,
      });
    }
  }
  const resolvableItems = new Map<string, Entry>();
  for (const [ref, item] of parts.items) {
    if (item.type !== "runtime") resolvableItems.set(ref, item);
  }
  // Field by field: a library made from another must not take over its `only`.
  const { packages, problems, start, items, runtimes, unagreedEachRuns } =
    parts;
  return {
    packages,
    problems,
    start,
    items,
    runtimes,
    ...(unagreedEachRuns && unagreedEachRuns.size > 0
      ? { unagreedEachRuns }
      : {}),
    triggers,
    resolve: (name, from, kinds) =>
      resolveEntry(resolvableItems, name, from, true, kinds),
    resolveRuntime: (name, from) =>
      resolveEntry(callRuntimes, name, from, false),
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

/**
 * A view containing only items for which `sees` is true. What is left does not
 * name hidden items either: links to them are gone, and triggers are left out
 * because only the kernel and host read them.
 */
export function restrictLibrary(
  library: Library,
  sees: (item: Item) => boolean,
): Library {
  const shown = [...library.items.values()].filter(
    (item) => sees(item) && item.type !== "trigger" && item.type !== "runtime",
  );
  const refs = new Set(shown.map((item) => item.ref));
  const known = (ref?: string) => (ref && refs.has(ref) ? ref : undefined);

  const items = new Map<string, Item>();
  for (const item of shown) {
    // The source lists every written field, for reports to the author only.
    const plain = { ...item, about: known(item.about), source: undefined };
    if (plain.type === "character") {
      // `acts` is private to the host and the character's own agent.
      const { acts: _acts, ...rest } = plain;
      items.set(item.ref, { ...rest, at: known(plain.at) });
    } else if (plain.type === "thing") {
      const stock = Object.fromEntries(
        Object.entries(plain.stock).filter(
          ([h]) => h === PLAYER || refs.has(h),
        ),
      );
      items.set(item.ref, { ...plain, stock });
    } else if (plain.type === "other") {
      // Effects may name secrets of their own package; strip them from restricted views.
      const { effects: _effects, made: _made, ...rest } = plain;
      const definedBy = known(plain.definedBy);
      items.set(item.ref, {
        ...rest,
        ...(definedBy !== undefined ? { definedBy } : { definedBy: undefined }),
      });
    } else {
      items.set(item.ref, plain);
    }
  }
  const start = known(library.start);
  const packages = library.packages.map((info) => {
    const own = info.start && library.resolve(info.start, info.id);
    return {
      ...info,
      start: own && own.ok && known(own.ref) ? info.start : undefined,
      source: undefined,
    };
  });
  return makeLibrary({ ...library, packages, problems: [], start, items });
}

/**
 * What a state reference such as "trust[mara].hp" points at. Checks
 * `each: character` against `[character]`; `"*"` is left to the caller. With
 * `anyCharacter` the character can be named the way agents do, since code gets
 * such names from them.
 */
export function locate(
  library: Library,
  text: string,
  from?: string,
  anyCharacter = false,
): LocatedState {
  const p = parseRef(from === undefined ? withoutLabel(text) : text);
  if (!p) return no(`invalid state reference "${text}"`);
  const base = p.package ? `${p.package}#${p.id}` : p.id;
  const found = library.resolve(base, from, ["state"]);
  if (!found.ok) return unresolved("state", base, found);

  const state = library.items.get(found.ref)!;
  if (state.type !== "state")
    return no(`"${base}" is a ${state.type}, not a state`);
  if (state.each !== "character")
    return p.key === undefined
      ? { ok: true, state, path: p.path }
      : no(`state "${state.ref}" is not per character`);
  if (p.key === undefined)
    return no(
      `state "${state.ref}" is per character: say whose, as in "${state.ref}[name]"`,
    );
  if (p.key === "*") return { ok: true, state, key: "*", path: p.path };

  const own = library.resolve(p.key, from, ["character"]);
  const who =
    own.ok || !anyCharacter
      ? own
      : library.resolve(p.key, undefined, ["character"]);
  if (!who.ok) return unresolved("character", p.key, who);
  const character = library.items.get(who.ref)!;
  return character.type === "character"
    ? { ok: true, state, key: character.ref, path: p.path }
    : no(`"${p.key}" is a ${character.type}, not a character`);
}

const isKeyword = (name: string, keyword: string, from?: string): boolean =>
  from === undefined ? name.toLowerCase() === keyword : name === keyword;

/** Resolves a place ref (authored with `from`, or agent name without `from`). */
export function resolvePlace(
  library: Library,
  raw: string,
  opts: { readonly from?: string; readonly allowNone?: boolean } = {},
): ResolvedRef {
  const name = raw.trim();
  if (!name) return no("place name cannot be empty");
  if (isKeyword(name, NONE, opts.from))
    return opts.allowNone
      ? { ok: true, ref: NONE }
      : no('"none" is not a place');
  if (isKeyword(name, PLAYER, opts.from)) return no('"player" is not a place');
  const found = library.resolve(name, opts.from, ["place"]);
  if (!found.ok) return unresolved("place", name, found);
  const item = library.items.get(found.ref)!;
  return item.type === "place"
    ? { ok: true, ref: item.ref }
    : no(`"${name}" is a ${item.type}, not a place`);
}

/**
 * Resolves a holder: PLAYER, a character, or a place (when `places` is not
 * false), optionally allowing NONE. Maps the primary player character to PLAYER.
 */
export function resolveHolder(
  library: Library,
  raw: string,
  opts: {
    readonly from?: string;
    readonly allowNone?: boolean;
    readonly places?: boolean;
    readonly players?: readonly string[];
  } = {},
): ResolvedRef {
  const name = raw.trim();
  const allowPlaces = opts.places ?? true;
  const label = allowPlaces ? "holder" : "character";
  if (!name) return no(`${label} name cannot be empty`);
  if (isKeyword(name, PLAYER, opts.from)) return { ok: true, ref: PLAYER };
  if (isKeyword(name, NONE, opts.from))
    return opts.allowNone
      ? { ok: true, ref: NONE }
      : no(`"none" is not a ${label}`);
  const found = library.resolve(
    name,
    opts.from,
    allowPlaces ? ["character", "place"] : ["character"],
  );
  if (!found.ok) return unresolved(label, name, found);
  const item = library.items.get(found.ref)!;
  const okType =
    item.type === "character" || (allowPlaces && item.type === "place");
  if (!okType)
    return no(
      `"${name}" is a ${item.type}, not ${allowPlaces ? "a character or place" : "a character"}`,
    );
  const primary = opts.players?.[0];
  return {
    ok: true,
    ref: primary !== undefined && item.ref === primary ? PLAYER : item.ref,
  };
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

/** Prompts print "Pier (harbor#pier)" or "harbor#pier (Pier)", and agents repeat it: only the full name counts. */
function withoutLabel(text: string): string {
  const name = text.trim();
  const found =
    /[\s(]([^\s(),]+#[^\s(),]+)\)$/.exec(name) ??
    /^(\S+#\S+)\s+\(.*\)$/.exec(name);
  return found?.[1] ?? name;
}

function resolveEntry(
  map: ReadonlyMap<string, Entry>,
  raw: string,
  from: string | undefined,
  byName: boolean,
  kinds?: readonly Item["type"][],
): Resolution {
  const name = from === undefined ? withoutLabel(raw) : raw.trim();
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
    const pick = (
      pred: (e: Entry) => boolean,
      types?: readonly Item["type"][],
    ): Resolution | undefined => {
      const refs = [...map.values()]
        .filter((e) => !types || (e.type && types.includes(e.type)))
        .filter(pred)
        .map((e) => e.ref)
        .sort((a, b) => (a < b ? -1 : 1));
      if (refs.length === 1) return { ok: true, ref: refs[0]! };
      return refs.length > 1
        ? { ok: false, reason: "ambiguous", candidates: refs.slice(0, 3) }
        : undefined;
    };
    const hasId = (e: Entry) => (e.id ?? e.name) === name;
    const hasName = (e: Entry) =>
      byName && e.name.toLowerCase() === name.toLowerCase();
    // An item without a written ID has its name as ID, so what fits goes first.
    const hit =
      (kinds && (pick(hasId, kinds) ?? pick(hasName, kinds))) ??
      pick(hasId) ??
      pick(hasName);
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
  const short = name.slice(name.indexOf("#") + 1);
  const near = nearest(name, known);
  if (short !== name) near.push(...nearest(short, known));
  const refs = near.flatMap((label) =>
    entries.filter((e) => labels(e).includes(label)).map((e) => e.ref),
  );
  return [...new Set(refs)].slice(0, 3);
}
