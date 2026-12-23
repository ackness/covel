/**
 * Pure inventory, location and secret-item visibility calculations.
 * `libraryInPlay` is the single place that turns revealed items and
 * player-held secret things public.
 */
import { extendLibrary } from "../items/index.js";
import { parseRef } from "../refs.js";
import {
  createPlayerNameIndex,
  createSecretMatcher,
  describeDynamicActions,
  type PlainLanguage,
  type PlayerNameIndex,
} from "../rules/describe.js";
import {
  NONE,
  PLAYER,
  type Actor,
  type Holder,
  type Item,
  type Library,
  type OtherItem,
  type ThingItem,
  type TypeItem,
} from "../types.js";
import { allMisfits, sameJson } from "../values.js";
import { cmpRef, type GameState } from "./fold.js";

/** Maps the primary player character's ref to PLAYER; leaves other holders unchanged. */
export function canonicalHolder(holder: string, state: GameState): string {
  const primary = state.players[0];
  return primary !== undefined && holder === primary ? PLAYER : holder;
}

const ownStock = (thing: ThingItem, key: string): number =>
  Object.hasOwn(thing.stock, key) ? thing.stock[key]! : 0;

/** Opening count for `holder`, folding the primary player character into PLAYER. */
export function openingStock(
  thing: ThingItem,
  holder: string,
  state: GameState,
): number {
  const h = canonicalHolder(holder, state);
  if (h !== PLAYER) return ownStock(thing, h);
  const primary = state.players[0];
  return (
    ownStock(thing, PLAYER) +
    (primary !== undefined ? ownStock(thing, primary) : 0)
  );
}

/** True once the player has touched this thing via give, or currently holds at least one. */
export function hasPlayerEverHeld(thing: ThingItem, state: GameState): boolean {
  return (
    state.playerTouchedThings.has(thing.ref) ||
    thingCount(thing, PLAYER, state) > 0
  );
}

function isItemSecret(item: Item, state: GameState): boolean {
  if (!item.secret) return false;
  if (state.revealed.includes(item.ref)) return false;
  if (item.type !== "thing") return true;
  return !hasPlayerEverHeld(item, state);
}

type MadeEntry = Pick<OtherItem, "data" | "effects">;

/** Where an entry made in play does not fit its table. The kernel tells its effects, so any text does. */
export const createdMisfits = (
  type: TypeItem,
  { data, effects = {} }: MadeEntry,
) =>
  allMisfits(type.fields, {
    ...data,
    ...Object.fromEntries(Object.keys(effects).map((field) => [field, "ok"])),
  });

/** What the table asks of each field that is filled in: an event, an effect or a plain value. */
export const filledMeans = (
  type: TypeItem,
  { data, effects }: MadeEntry,
): Record<string, string> =>
  Object.fromEntries(
    Object.keys({ ...data, ...effects }).map((field) => [
      field,
      type.fields[field]?.means ?? "value",
    ]),
  );

/**
 * Dynamic typed items (`OtherItem` with `definedBy`) freeze whenever their
 * defining type, creator runtime, or required `creates`/`writes` permissions
 * are currently inactive, or the type has changed so that they no longer fit;
 * built-in kinds (`character`, `place`, `thing`, `note`) never freeze.
 */
function isDynamicItemActive(
  item: OtherItem,
  creator: Actor | undefined,
  library: Library,
): boolean {
  if (!item.definedBy) return true;
  const type = library.items.get(item.definedBy);
  if (
    type?.type !== "type" ||
    !sameJson(filledMeans(type, item), item.made?.means) ||
    createdMisfits(type, item).length > 0
  )
    return false;
  if (creator?.kind !== "runtime") return true;
  const rt = library.runtimes.get(creator.ref);
  if (!rt || !rt.creates.types.includes(item.definedBy)) return false;
  if (item.effects) {
    for (const effect of Object.values(item.effects)) {
      for (const action of effect.do) {
        if (action.kind === "give") {
          if (!rt.writes.thing) return false;
        } else if (action.kind === "set" || action.kind === "add") {
          const parsed = parseRef(action.state);
          const base = parsed?.package
            ? `${parsed.package}#${parsed.id}`
            : action.state;
          if (!rt.writes.states.includes(base)) return false;
        }
      }
    }
  }
  return true;
}

/**
 * Tells what the effects of entries made in play do, as things stand now: a
 * limit, a name or what is secret may have changed since they were made.
 */
function tellMadeEffects(library: Library, state: GameState): Library {
  const names = new Map<PlainLanguage, PlayerNameIndex>();
  const told: Item[] = [];
  for (const ref of state.created.keys()) {
    const item = library.items.get(ref);
    if (item?.type !== "other" || !item.made || !item.effects) continue;
    const { language } = item.made;
    let playerIndex = names.get(language);
    if (!playerIndex) {
      playerIndex = createPlayerNameIndex(
        library,
        language,
        createSecretMatcher(library.items.values()),
      );
      names.set(language, playerIndex);
    }
    const ctx = {
      library,
      packageId: item.package,
      language,
      redactSecrets: true,
      playerIndex,
    };
    const texts = Object.entries(item.effects).map(([field, effect]) => [
      field,
      describeDynamicActions(effect.do, ctx),
    ]);
    const data = { ...item.data, ...Object.fromEntries(texts) };
    if (!sameJson(data, item.data)) told.push({ ...item, data });
  }
  return told.length > 0 ? extendLibrary(library, told) : library;
}

/**
 * The library as it stands in play: includes active created items (skipping
 * frozen dynamic typed items), and clears `secret` on any revealed item or
 * thing the player has ever held. Everything else only checks `item.secret`.
 * Returns `library` unchanged when no item is added or flipped.
 */
export function libraryInPlay(library: Library, state: GameState): Library {
  const updates: Item[] = [];
  for (const item of library.items.values()) {
    if (state.created.has(item.ref)) continue;
    if (item.secret && !isItemSecret(item, state))
      updates.push({ ...item, secret: false });
  }
  for (const item of state.created.values()) {
    if (
      item.type === "other" &&
      item.definedBy !== undefined &&
      !isDynamicItemActive(item, state.createdBy.get(item.ref), library)
    ) {
      continue;
    }
    const next =
      item.secret && !isItemSecret(item, state)
        ? { ...item, secret: false }
        : item;
    const cur = library.items.get(next.ref);
    if (!cur || cur.secret !== next.secret) updates.push(next);
  }
  return tellMadeEffects(
    updates.length > 0 ? extendLibrary(library, updates) : library,
    state,
  );
}

/** Current count = opening stock + logged deltas. */
export function thingCount(
  thing: ThingItem,
  holder: string,
  state: GameState,
): number {
  const h = canonicalHolder(holder, state);
  const deltas = state.thingDeltas.get(thing.ref);
  if (h !== PLAYER)
    return openingStock(thing, h, state) + (deltas?.get(h) ?? 0);
  const primary = state.players[0];
  return (
    openingStock(thing, PLAYER, state) +
    (deltas?.get(PLAYER) ?? 0) +
    (primary !== undefined ? (deltas?.get(primary) ?? 0) : 0)
  );
}

/** Everything `holder` currently has (count > 0), sorted by thing ref. */
export function heldBy(
  holder: string,
  library: Library,
  state: GameState,
): { readonly thing: ThingItem; readonly count: number }[] {
  const out: { readonly thing: ThingItem; readonly count: number }[] = [];
  for (const item of library.items.values()) {
    if (item.type !== "thing") continue;
    const count = thingCount(item, holder, state);
    if (count > 0) out.push({ thing: item, count });
  }
  out.sort((a, b) => cmpRef(a.thing.ref, b.thing.ref));
  return out;
}

/** Everyone holding at least one of `thing`, PLAYER first then sorted by ref. */
export function holdersOf(
  thing: ThingItem,
  library: Library,
  state: GameState,
): { readonly holder: Holder; readonly count: number }[] {
  const candidates = new Set<string>([PLAYER]);
  for (const h of Object.keys(thing.stock))
    candidates.add(canonicalHolder(h, state));
  const deltas = state.thingDeltas.get(thing.ref);
  if (deltas)
    for (const h of deltas.keys()) candidates.add(canonicalHolder(h, state));

  const out: { readonly holder: Holder; readonly count: number }[] = [];
  for (const h of candidates) {
    if (h !== PLAYER && !library.items.has(h)) continue;
    const count = thingCount(thing, h, state);
    if (count > 0) out.push({ holder: h, count });
  }
  out.sort((a, b) =>
    a.holder === b.holder
      ? 0
      : a.holder === PLAYER
        ? -1
        : b.holder === PLAYER
          ? 1
          : cmpRef(a.holder, b.holder),
  );
  return out;
}

/**
 * Current place of a character or PLAYER, or undefined when unknown.
 * Player precedence: latest move > start (if a place) > played character's `at`.
 */
export function placeOf(
  who: Holder,
  library: Library,
  state: GameState,
): string | undefined {
  const h = canonicalHolder(who, state);
  const validPlace = (ref: string | undefined): string | undefined =>
    ref && ref !== NONE && library.items.get(ref)?.type === "place"
      ? ref
      : undefined;

  if (h === PLAYER) {
    if (state.places.has(PLAYER)) return validPlace(state.places.get(PLAYER));
    const primary = state.players[0];
    if (primary !== undefined && state.places.has(primary))
      return validPlace(state.places.get(primary));
    const startPlace = validPlace(library.start);
    if (startPlace) return startPlace;
    if (primary !== undefined) {
      const ch = library.items.get(primary);
      if (ch?.type === "character") return validPlace(ch.at);
    }
    return undefined;
  }

  if (state.places.has(h)) return validPlace(state.places.get(h));
  const ch = library.items.get(h);
  return ch?.type === "character" ? validPlace(ch.at) : undefined;
}

export interface GiveShortfall {
  readonly who: Holder;
  readonly thing: string;
  readonly missing: number;
}

/**
 * Finds every holder that would end below 0 after the whole exchange, sorted
 * deterministically by thing ref then holder (PLAYER first).
 */
export function findGiveShortfalls(
  deltas: ReadonlyMap<string, ReadonlyMap<string, number>>,
  library: Library,
  state: GameState,
): GiveShortfall[] {
  const out: GiveShortfall[] = [];
  for (const thingRef of [...deltas.keys()].sort(cmpRef)) {
    const thing = library.items.get(thingRef);
    if (thing?.type !== "thing") continue;
    const byHolder = deltas.get(thingRef)!;
    const holders = [...byHolder.keys()].sort((a, b) =>
      a === b ? 0 : a === PLAYER ? -1 : b === PLAYER ? 1 : cmpRef(a, b),
    );
    for (const holder of holders) {
      const after = thingCount(thing, holder, state) + byHolder.get(holder)!;
      if (after < 0)
        out.push({ who: holder, thing: thingRef, missing: -after });
    }
  }
  return out;
}

/** Formats structured give shortfalls as a human/agent-readable refusal sentence. */
export function formatGiveShortfalls(
  shortfalls: readonly GiveShortfall[],
  library: Library,
): string | undefined {
  if (shortfalls.length === 0) return undefined;
  return shortfalls
    .map(({ who, thing: thingRef, missing }) => {
      const thing = library.items.get(thingRef);
      const thingLabel = thing ? `${thing.name} (${thing.ref})` : thingRef;
      const holderItem = who === PLAYER ? undefined : library.items.get(who);
      const whoLabel =
        who === PLAYER
          ? PLAYER
          : holderItem
            ? `${holderItem.name} (${holderItem.ref})`
            : who;
      return `${whoLabel} is short ${missing} of ${thingLabel}`;
    })
    .join("; ");
}
