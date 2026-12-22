/** Safe wrapping of untrusted text, budget truncation, and shared formatters. */
import type { SearchDoc } from "../search.js";
import {
  cmpRef,
  heldBy,
  placeOf,
  type Draft,
  type GameState,
} from "../state/index.js";
import {
  PLAYER,
  type CharacterItem,
  type Holder,
  type Item,
  type Json,
  type Library,
  type StateItem,
  type ThingItem,
  type TriggerItem,
  type ValueSpec,
} from "../types.js";
import { sameJson } from "../values.js";

/** Room for the values of all states: agents can only keep what they see. */
export const STATES_BUDGET = 12_000;
export const PLACES_BUDGET = 3_000;
export const THINGS_BUDGET = 4_000;
const DEFAULT_OMIT_NOTICE = "... (more omitted; use look to find it)";

/** Neutralises XML-like tags so untrusted text cannot close wrapper blocks. */
export const neutralizeTags = (text: string): string =>
  text.replace(/<(\s*\/|[a-zA-Z][\w:-]*)/g, "&lt;$1");

/** Untrusted text as one line of at most `max` characters. */
export function oneLine(text: string, max = 100): string {
  const clean = neutralizeTags(text).replace(/\s+/g, " ").trim();
  return clean.length <= max
    ? clean
    : `${clean.slice(0, max - 3).trimEnd()}...`;
}

export interface PackageBlockOpts {
  readonly isWorld?: boolean;
  readonly name?: string;
  readonly showId?: boolean;
}

export function wrapPackageBlock(
  packageId: string,
  body: string,
  opts: PackageBlockOpts = {},
): string {
  const label = opts.name
    ? opts.showId
      ? `${oneLine(opts.name)} (${packageId})`
      : oneLine(opts.name)
    : "";
  const head = [opts.isWorld ? "[world]" : "", label].filter(Boolean).join(" ");
  return `<package id="${packageId}">\n${head ? `${head}\n` : ""}${body}\n</package>`;
}

function fitWrapped(
  body: string,
  wrap: (inner: string) => string,
  maxChars: number,
  notice = DEFAULT_OMIT_NOTICE,
): string {
  const full = wrap(body);
  if (full.length <= maxChars) return full;
  const bodyBudget = maxChars - (full.length - body.length);
  if (bodyBudget <= 0) return notice.slice(0, Math.max(0, maxChars));
  const trimmed =
    bodyBudget < notice.length
      ? notice.slice(0, bodyBudget)
      : truncateText(body, bodyBudget, notice);
  return wrap(trimmed);
}

/** Cuts body before wrapping so `<package>...</package>` is never broken and fits `maxChars`. */
export const fitPackageBlock = (
  packageId: string,
  body: string,
  opts: PackageBlockOpts,
  maxChars: number,
  notice = DEFAULT_OMIT_NOTICE,
): string =>
  fitWrapped(
    body,
    (inner) => wrapPackageBlock(packageId, inner, opts),
    maxChars,
    notice,
  );

/** Shares `totalBudget` fairly across blocks from short to long, preserving order. */
export function fitFairShare<T>(
  items: readonly T[],
  fullLength: (item: T) => number,
  render: (item: T, maxChars: number) => string,
  totalBudget: number,
): string[] {
  if (items.length === 0) return [];
  const lengths = items.map(fullLength);
  let remaining = Math.max(0, totalBudget - (items.length - 1) * 2);
  let left = items.length;
  const order = items
    .map((_, i) => i)
    .sort((a, b) => lengths[a]! - lengths[b]! || a - b);
  const fitted: string[] = Array.from({ length: items.length }, () => "");

  for (const idx of order) {
    const share = Math.floor(Math.max(0, remaining) / left);
    const text = render(items[idx]!, share);
    fitted[idx] = text;
    remaining -= text.length;
    left--;
  }
  return fitted;
}

/** Shares `totalBudget` fairly across package blocks from short to long, preserving order. */
export const fitPackageBlocks = (
  entries: readonly {
    readonly id: string;
    readonly body: string;
    readonly opts: PackageBlockOpts;
  }[],
  totalBudget: number,
): string[] =>
  fitFairShare(
    entries,
    (e) => wrapPackageBlock(e.id, e.body, e.opts).length,
    (e, share) => fitPackageBlock(e.id, e.body, e.opts, share),
    totalBudget,
  );

/** Cuts story body before wrapping so `<story>...</story>` is never broken and fits `maxChars`. */
export const fitStoryBlock = (
  turn: number,
  text: string,
  maxChars: number,
  notice = DEFAULT_OMIT_NOTICE,
): string =>
  fitWrapped(
    neutralizeTags(text),
    (inner) => `<story turn="${turn}">\n${inner}\n</story>`,
    maxChars,
    notice,
  );

export function truncateText(
  text: string,
  maxChars: number,
  notice = DEFAULT_OMIT_NOTICE,
): string {
  return text.length <= maxChars
    ? text
    : `${text.slice(0, Math.max(0, maxChars - notice.length - 1)).trimEnd()}\n${notice}`;
}

function packLines(
  lines: readonly string[],
  maxChars: number,
  omitted: (n: number) => string = (n) =>
    `... (${n} more omitted; use look to find them)`,
): { readonly text: string; readonly count: number } {
  const all = lines.join("\n");
  if (all.length <= maxChars) return { text: all, count: lines.length };
  // Some are left out, so there must be room to say how many.
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const extra = line.length + (kept.length > 0 ? 1 : 0);
    if (used + extra + 64 > maxChars) break;
    kept.push(line);
    used += extra;
  }
  const note = omitted(lines.length - kept.length);
  return {
    text:
      kept.length === 0
        ? truncateText(lines[0]!, maxChars, note)
        : [...kept, note].join("\n"),
    count: kept.length,
  };
}

export const section = (
  heading: string,
  lines: readonly string[],
  maxChars: number,
  omitted?: (n: number) => string,
): string | undefined => countedSection(heading, lines, maxChars, omitted).text;

/** A section and how many of its lines are in it. */
export function countedSection(
  heading: string,
  lines: readonly string[],
  maxChars: number,
  omitted?: (n: number) => string,
): { readonly text?: string; readonly count: number } {
  if (lines.length === 0) return { count: 0 };
  const { text, count } = packLines(lines, maxChars, omitted);
  return { text: `${heading}\n${text}`, count };
}

/** Renders sentence triggers within `maxChars`, returning only the triggers shown in full. */
export function renderTriggerSection(
  heading: string,
  triggers: readonly TriggerItem[],
  maxChars: number,
  omitted?: (n: number) => string,
): { readonly text?: string; readonly watched: readonly TriggerItem[] } {
  const { text, count } = countedSection(
    heading,
    triggers.map((t) => `- ${t.ref}: ${neutralizeTags(t.when as string)}`),
    maxChars,
    omitted,
  );
  return { text, watched: triggers.slice(0, count) };
}

export function formatSpecSummary(spec: ValueSpec): string {
  if (spec.kind === "number")
    return spec.min !== undefined || spec.max !== undefined
      ? `number ${spec.min ?? "-inf"}..${spec.max ?? "inf"}`
      : "number";
  if (spec.kind === "text")
    return spec.options
      ? `text (${spec.options.map(neutralizeTags).join(" | ")})`
      : "text";
  if (spec.kind === "list")
    return spec.max !== undefined ? `list (max ${spec.max})` : "list";
  if (spec.kind === "record")
    return spec.fields
      ? `record { ${Object.keys(spec.fields).join(", ")} }`
      : "record";
  return "flag";
}

export const formatValue = (value: Json): string =>
  neutralizeTags(JSON.stringify(value));

/** A state of every character names only those who no longer have its first value. */
export function formatStateValues(
  st: StateItem,
  draft: Draft,
  chars: readonly CharacterItem[],
): string {
  if (st.each !== "character") return formatValue(draft.read(st));
  const changed = chars.filter(
    (c) => !sameJson(draft.read(st, c.ref), st.initial),
  );
  const values = changed.map(
    (c) =>
      `${oneLine(c.name)} (${c.ref}): ${formatValue(draft.read(st, c.ref))}`,
  );
  if (changed.length === 0) values.push(`everyone: ${formatValue(st.initial)}`);
  else if (changed.length < chars.length)
    values.push(`everyone else: ${formatValue(st.initial)}`);
  return values.join(", ");
}

export const itemSearchDoc = (item: Item): SearchDoc => ({
  ref: item.ref,
  title: item.name,
  text: [
    item.text,
    item.type === "state" ? item.rule : undefined,
    item.type === "playbook" ? item.summary : undefined,
  ]
    .filter(Boolean)
    .join("\n"),
  keys: item.keys,
});

export const watchableSentenceTriggers = (
  library: Library,
  draft: Draft,
  secret: boolean,
): TriggerItem[] =>
  [...library.items.values()]
    .filter(
      (i): i is TriggerItem =>
        i.type === "trigger" &&
        i.secret === secret &&
        typeof i.when === "string" &&
        !(i.once && draft.triggerStatus(i.ref).firedEver),
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));

export function formatPlaceLabel(
  placeRef: string | undefined,
  lib: Library,
  showSecret: boolean,
): string {
  if (!placeRef) return "unknown";
  const place = lib.items.get(placeRef);
  if (!place) return "unknown";
  const secret = showSecret && place.secret ? " [secret]" : "";
  return `${oneLine(place.name)} (${place.ref})${secret}`;
}

export function formatHolderLabel(
  holder: Holder,
  lib: Library,
  state: GameState,
  showSecret: boolean,
): string {
  if (holder === PLAYER) {
    const primary = state.players[0];
    const ch = primary ? lib.items.get(primary) : undefined;
    return ch ? `player (${oneLine(ch.name)}, ${ch.ref})` : PLAYER;
  }
  const item = lib.items.get(holder);
  if (!item) return holder;
  const secret = showSecret && item.secret ? " [secret]" : "";
  return `${oneLine(item.name)} (${item.ref})${secret}`;
}

export function formatHeldList(
  entries: readonly { readonly thing: ThingItem; readonly count: number }[],
  showTags: boolean,
): string {
  return entries
    .map(({ thing, count }) => {
      const locked = showTags && thing.byOwner ? " [locked]" : "";
      const secret = showTags && thing.secret ? " [secret]" : "";
      return `${oneLine(thing.name)} (${thing.ref}) x${count}${locked}${secret}`;
    })
    .join(", ");
}

/**
 * Lines describing where everyone is, prioritizing player first, then people at
 * the player's place, then remaining characters. Empty when no places exist.
 */
export function buildLocationLines(
  visibleLib: Library,
  fullLib: Library,
  state: GameState,
  opts: { readonly showSecret: boolean; readonly storyText?: string },
): string[] {
  const hasPlaces = [...visibleLib.items.values()].some(
    (i) => i.type === "place",
  );
  if (!hasPlaces) return [];

  const visiblePlaceOf = (who: Holder): string | undefined => {
    const p = placeOf(who, fullLib, state);
    return p && visibleLib.items.has(p) ? p : undefined;
  };
  const playerPlace = visiblePlaceOf(PLAYER);
  const primary = state.players[0];

  const lines = [
    `- ${formatHolderLabel(PLAYER, visibleLib, state, opts.showSecret)}: ${formatPlaceLabel(playerPlace, visibleLib, opts.showSecret)}`,
  ];

  const others = [...visibleLib.items.values()]
    .filter(
      (i): i is CharacterItem => i.type === "character" && i.ref !== primary,
    )
    .map((ch) => ({ ch, place: visiblePlaceOf(ch.ref) }));

  const rank = (entry: { ch: CharacterItem; place?: string }) => {
    if (playerPlace !== undefined && entry.place === playerPlace) return 0;
    if (opts.storyText && opts.storyText.includes(entry.ch.name)) return 1;
    return entry.place !== undefined ? 2 : 3;
  };
  others.sort((a, b) => rank(a) - rank(b) || cmpRef(a.ch.ref, b.ch.ref));

  for (const { ch, place } of others) {
    lines.push(
      `- ${formatHolderLabel(ch.ref, visibleLib, state, opts.showSecret)}: ${formatPlaceLabel(place, visibleLib, opts.showSecret)}`,
    );
  }
  return lines;
}

/**
 * Lines describing who holds which visible things: player first, then the
 * player's current place and characters there, then other holders.
 */
export function buildHoldingLines(
  visibleLib: Library,
  fullLib: Library,
  state: GameState,
  opts: { readonly showTags: boolean },
): string[] {
  const visibleThings = new Set(
    [...visibleLib.items.values()]
      .filter((i): i is ThingItem => i.type === "thing")
      .map((i) => i.ref),
  );
  if (visibleThings.size === 0) return [];

  const visibleHeld = (holder: Holder) =>
    heldBy(holder, fullLib, state).filter((e) =>
      visibleThings.has(e.thing.ref),
    );
  const rawPlayerPlace = placeOf(PLAYER, fullLib, state);
  const playerPlace =
    rawPlayerPlace && visibleLib.items.has(rawPlayerPlace)
      ? rawPlayerPlace
      : undefined;
  const primary = state.players[0];

  const playerHeld = visibleHeld(PLAYER);
  const lines = [
    `- ${formatHolderLabel(PLAYER, visibleLib, state, opts.showTags)}: ${playerHeld.length > 0 ? formatHeldList(playerHeld, opts.showTags) : "(nothing)"}`,
  ];

  const entries: {
    readonly ref: string;
    readonly rank: number;
    readonly held: readonly {
      readonly thing: ThingItem;
      readonly count: number;
    }[];
  }[] = [];

  for (const item of visibleLib.items.values()) {
    if (item.type !== "character" && item.type !== "place") continue;
    if (item.ref === primary) continue;
    const held = visibleHeld(item.ref);
    if (held.length === 0) continue;
    let rank = 2;
    if (playerPlace !== undefined) {
      if (item.ref === playerPlace) rank = 0;
      else if (
        item.type === "character" &&
        placeOf(item.ref, fullLib, state) === playerPlace
      )
        rank = 1;
    }
    entries.push({ ref: item.ref, rank, held });
  }

  entries.sort((a, b) => a.rank - b.rank || cmpRef(a.ref, b.ref));
  for (const entry of entries) {
    lines.push(
      `- ${formatHolderLabel(entry.ref, visibleLib, state, opts.showTags)}: ${formatHeldList(entry.held, opts.showTags)}`,
    );
  }
  return lines;
}
