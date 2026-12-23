/** Safe wrapping of untrusted text, budget truncation, and shared formatters. */
import { findEffectEntrypoints, restrictLibrary } from "../items/index.js";
import type { SearchDoc } from "../search.js";
import {
  cmpRef,
  heldBy,
  isAutoActor,
  isEffectBasis,
  placeOf,
  type Draft,
  type GameState,
  type HeldTrigger,
} from "../state/index.js";
import { canEffectStillRun, parseEffectRef } from "../triggers/index.js";
import {
  NONE,
  PLAYER,
  type CharacterItem,
  type Give,
  type Holder,
  type Item,
  type Json,
  type Library,
  type LogEvent,
  type PlayerAction,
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
export const EVENTS_BUDGET = 3_000;
const DEFAULT_OMIT_NOTICE = "... (more omitted; use look to find it)";

/** Neutralises XML-like tags so untrusted text cannot close wrapper blocks. */
export const neutralizeTags = (text: string): string =>
  text.replace(/<(\s*\/|[a-zA-Z][\w:-]*)/g, "&lt;$1");

/** Untrusted text as one line, cut to at most `max` raw characters before escaping tags. */
export function oneLine(text: string, max = 100): string {
  const raw = text.replace(/\s+/g, " ").trim();
  const cut = raw.length <= max ? raw : `${raw.slice(0, max - 3).trimEnd()}...`;
  return neutralizeTags(cut);
}

/** Unified action text including optional UI speech lines without disclosing secret targets. */
export function formatActionForContext(
  action: PlayerAction,
  library: Library,
): string {
  if (!action.speech?.length) return action.text;
  const pub = restrictLibrary(library, (i) => !i.secret);
  const spoken = action.speech
    .map((s) => {
      if (!s.to) return `"${s.words}"`;
      const res = pub.resolve(s.to, undefined, ["character"]);
      const item = res.ok ? pub.items.get(res.ref) : undefined;
      const to = item ? oneLine(item.name) : s.to;
      return `(to ${to}) "${s.words}"`;
    })
    .join(" ");
  const text = action.text.trim();
  return text ? `${text} ${spoken}` : spoken;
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

export function formatEventCases(trigger: TriggerItem): string {
  return trigger.outcomes
    .map((o, i) => `${i + 1}. ${oneLine(o.if ?? "", 120)}`)
    .join(" | ");
}

export function formatEventLine(
  trigger: TriggerItem,
  opts?: { readonly prevLateFired?: boolean },
): string {
  const secret = trigger.secret ? " [secret]" : "";
  const stepTag = trigger.step
    ? ` [${oneLine(trigger.name, 80)}, step ${trigger.step.index}/${trigger.step.count}]`
    : "";
  const cases =
    trigger.outcomes.length > 1 ? ` [cases: ${formatEventCases(trigger)}]` : "";
  const note = opts?.prevLateFired
    ? " [already took effect after the previous story — only narrate it this turn; only report with settle if it genuinely happened again]"
    : "";
  return `- ${trigger.ref}${stepTag}${secret}: ${oneLine(trigger.event ?? "", 300)}${cases}${note}`;
}

/** Shared wording requiring a follow-up step to happen after its prior step in the same story. */
export const formatAfterStepClause = (
  prevSentence: string,
  storyRef = "this story",
): string =>
  `must happen AFTER "${oneLine(prevSentence, 300)}" in ${storyRef}, as a separate event`;

export function formatHeldLine(
  trigger: TriggerItem,
  held: HeldTrigger,
  afterSentence?: string,
): string {
  const secret = trigger.secret ? " [secret]" : "";
  const stepTag = trigger.step
    ? ` [${oneLine(trigger.name, 80)}, step ${trigger.step.index}/${trigger.step.count}]`
    : "";
  const seqTag = afterSentence
    ? ` [${formatAfterStepClause(afterSentence, `turn ${held.turn}`)}]`
    : "";
  let suffix = "";
  if (trigger.outcomes.length > 1) {
    const picked =
      held.outcome !== undefined ? trigger.outcomes[held.outcome] : undefined;
    suffix = picked?.if
      ? ` [case: ${held.outcome! + 1}. ${oneLine(picked.if, 120)}]`
      : ` [cases: ${formatEventCases(trigger)} — pick one if it happened]`;
  }
  return `- ${trigger.ref}${stepTag}${secret} (turn ${held.turn}): ${oneLine(trigger.event ?? "", 300)}${seqTag}${suffix}`;
}

export interface HostEventDescription {
  readonly mustHappen: readonly string[];
  readonly refused: readonly string[];
  readonly effects: readonly string[];
}

function formatThingAmount(g: Give, library: Library): string {
  const thing = library.items.get(g.thing);
  return thing
    ? `${oneLine(thing.name)} (${thing.ref}) x${g.count}${thing.secret ? " [secret]" : ""}`
    : `${g.thing} x${g.count}`;
}

export function formatGiveForHost(
  g: Give,
  library: Library,
  state: GameState,
): string {
  const thingLabel = formatThingAmount(g, library);
  if (g.from === NONE) {
    return `${formatHolderLabel(g.to, library, state, true)} received ${thingLabel}.`;
  }
  if (g.to === NONE) {
    return `${formatHolderLabel(g.from, library, state, true)} used up ${thingLabel}.`;
  }
  return `${formatHolderLabel(g.from, library, state, true)} gave ${thingLabel} to ${formatHolderLabel(g.to, library, state, true)}.`;
}

/** True only when a holder can be named in `# Must happen` (player, none, or a loaded public item). */
const isPublicHolder = (holder: Holder, library: Library): boolean => {
  if (holder === PLAYER || holder === NONE) return true;
  const item = library.items.get(holder);
  return item !== undefined && !item.secret;
};

/**
 * Turns a sequence of log events into host-facing narration lines. Shared by
 * the turn prompt (`# Must happen`, `# Did not take effect`) and tool returns.
 */
export function describeLogEventsForHost(
  events: readonly LogEvent[],
  library: Library,
  state: GameState,
  newlySecretToPlayer?: ReadonlySet<string>,
): HostEventDescription {
  const mustHappen: string[] = [];
  const refused: string[] = [];
  const effects: string[] = [];
  const shownBodies = new Set<string>();
  const firedEffects = new Set<string>();
  for (const ev of events) {
    if (
      ev.type === "trigger" &&
      ev.status === "fired" &&
      isEffectBasis(ev.basis)
    ) {
      firedEffects.add(ev.trigger);
    }
  }

  for (const ev of events) {
    if (ev.type === "tell") {
      mustHappen.push(`- ${neutralizeTags(ev.text)}`);
    } else if (ev.type === "heard" && ev.from === undefined) {
      const ch = library.items.get(ev.character);
      if (ch?.type === "character" && ch.acts) {
        effects.push(
          `- Privately told ${oneLine(ch.name)} (${ch.ref})${ch.secret ? " [secret]" : ""}: ${formatValue(ev.text)}`,
        );
      }
    } else if (ev.type === "reveal") {
      const item = library.items.get(ev.item);
      if (item) {
        const showBody =
          Boolean(item.text.trim()) && !shownBodies.has(item.ref);
        if (showBody) shownBodies.add(item.ref);
        const body = showBody ? `\n  ${neutralizeTags(item.text)}` : "";
        mustHappen.push(
          `- Revealed ${item.ref} (${oneLine(item.name)}): now public for the player.${body}`,
        );
      } else {
        mustHappen.push(`- Revealed ${ev.item}: now public for the player.`);
      }
    } else if (ev.type === "end") {
      mustHappen.push(`- Ending reached: ${neutralizeTags(ev.text)}`);
    } else if (ev.type === "give" && isAutoActor(ev.by)) {
      for (const g of ev.gives) {
        const thing = library.items.get(g.thing);
        // Secret or missing things stay private to the host in tool returns, never `# Must happen`.
        if (!thing || thing.secret) {
          effects.push(`- ${formatGiveForHost(g, library, state)}`);
          continue;
        }
        const fromPublic = isPublicHolder(g.from, library);
        const toPublic = isPublicHolder(g.to, library);
        const showBody =
          g.to === PLAYER &&
          newlySecretToPlayer?.has(g.thing) === true &&
          Boolean(thing.text.trim()) &&
          !shownBodies.has(g.thing);
        if (showBody) shownBodies.add(g.thing);
        const body = showBody ? `\n  ${neutralizeTags(thing.text)}` : "";
        if (!fromPublic || !toPublic) {
          // Keep secret or missing counterparties out of `# Must happen`; give host the full line privately.
          effects.push(`- ${formatGiveForHost(g, library, state)}`);
          if (toPublic && g.to !== NONE) {
            mustHappen.push(
              `- ${formatGiveForHost({ ...g, from: NONE }, library, state)}${body}`,
            );
          } else if (fromPublic && g.from !== NONE) {
            mustHappen.push(
              `- ${formatHolderLabel(g.from, library, state, false)} gave away ${formatThingAmount(g, library)}.`,
            );
          }
          continue;
        }
        mustHappen.push(`- ${formatGiveForHost(g, library, state)}${body}`);
      }
    } else if (
      ev.type === "trigger" &&
      ev.status === "fired" &&
      isEffectBasis(ev.basis)
    ) {
      const parsed = parseEffectRef(ev.trigger, library);
      // Its entry is frozen or gone by now: there is nothing left to name.
      if (!parsed) continue;
      const sentencePart = parsed.sentence
        ? `: "${oneLine(parsed.sentence, 300)}"`
        : "";
      // The story has to tell of everything under `# Must happen`: nothing secret goes there.
      if (!parsed.item.secret)
        mustHappen.push(
          `- Effect took effect for ${parsed.item.ref} (${oneLine(parsed.item.name)})${sentencePart}.`,
        );
      else
        effects.push(
          `- Effect ${ev.trigger} took effect${sentencePart} [secret].`,
        );
    } else if (ev.type === "trigger" && ev.status === "refused") {
      if (ev.basis?.by === "trigger") {
        if (firedEffects.has(ev.trigger)) continue;
        const parsed = parseEffectRef(ev.trigger, library);
        if (!parsed) continue;
        const claimable =
          parsed.item.definedBy !== undefined &&
          canEffectStillRun(parsed.item, parsed.field, state) &&
          findEffectEntrypoints(
            library.items.values(),
            parsed.item.definedBy,
            parsed.field,
          ).hasButton;
        const claimNote = claimable
          ? " (can still be claimed later; do not grant it yourself)"
          : " (do not grant it yourself)";
        const label = `${ev.trigger} (${oneLine(parsed.item.name)}${parsed.sentence ? `: "${oneLine(parsed.sentence, 300)}"` : ""})`;
        refused.push(
          `- ${label}: ${neutralizeTags(ev.reason ?? "could not take effect")}${claimNote}`,
        );
        continue;
      }
      const trig = library.triggers.get(ev.trigger);
      const isEvent =
        trig !== undefined ? trig.event !== undefined : ev.basis !== undefined;
      if (!isEvent) continue;
      const label = trig?.event
        ? `${trig.ref} ("${oneLine(trig.event, 120)}")`
        : ev.trigger;
      const caseTag =
        trig !== undefined &&
        ev.outcome !== undefined &&
        trig.outcomes[ev.outcome]?.if
          ? ` [${oneLine(trig.outcomes[ev.outcome]!.if!, 80)}]`
          : "";
      refused.push(
        `- ${label}${caseTag}: ${neutralizeTags(ev.reason ?? "could not take effect")}`,
      );
    } else if (ev.type === "trigger" && ev.status === "missed") {
      const trig = library.triggers.get(ev.trigger);
      const isEvent =
        trig !== undefined ? trig.event !== undefined : ev.basis !== undefined;
      if (!isEvent) continue;
      effects.push(`- ${ev.trigger}: chance draw missed (nothing happened).`);
    } else if (ev.type === "change" && ev.by.kind === "trigger") {
      const c = ev.change;
      const target =
        c.state +
        (c.key ? `[${c.key}]` : "") +
        c.path.map((p) => `.${p}`).join("");
      effects.push(
        `- ${ev.by.ref} changed ${target}: ${formatValue(c.before)} -> ${formatValue(c.after)}`,
      );
    }
  }
  return { mustHappen, refused, effects };
}

export interface ActiveForbid {
  readonly text: string;
  readonly secret: boolean;
}

/** Deduplicates active forbid triggers by normalized text, preserving first-seen ref order. */
export function uniqueForbids(
  triggers: readonly TriggerItem[],
): ActiveForbid[] {
  const byText = new Map<string, boolean>();
  for (const t of triggers) {
    if (!t.forbid) continue;
    const text = oneLine(t.forbid, 300);
    const prev = byText.get(text);
    byText.set(text, prev === undefined ? t.secret : prev && t.secret);
  }
  return [...byText.entries()].map(([text, secret]) => ({ text, secret }));
}

export interface HostFollowUpContext {
  readonly newlyEligible: readonly TriggerItem[];
  readonly newlyActiveForbids: readonly ActiveForbid[];
  readonly liftedForbids: readonly ActiveForbid[];
  readonly newlySecretToPlayer?: ReadonlySet<string>;
  readonly prevLateFiredRefs?: ReadonlySet<string>;
}

export function formatHostFollowUp(
  events: readonly LogEvent[],
  ctx: HostFollowUpContext,
  library: Library,
  state: GameState,
): string {
  const desc = describeLogEventsForHost(
    events.filter((e) => !(e.type === "tell" && e.nextTurn)),
    library,
    state,
    ctx.newlySecretToPlayer,
  );
  const formatForbid = (f: ActiveForbid) =>
    `- ${f.text}${f.secret ? " [secret]" : ""}`;
  const parts = [
    desc.effects.length > 0 ? `Triggered:\n${desc.effects.join("\n")}` : "",
    desc.mustHappen.length > 0
      ? `Must happen in the story:\n${desc.mustHappen.join("\n")}`
      : "",
    desc.refused.length > 0
      ? `Did not take effect:\n${desc.refused.join("\n")}`
      : "",
    ctx.newlyEligible.length > 0
      ? `Now possible events:\n${ctx.newlyEligible
          .map((t) =>
            formatEventLine(t, {
              prevLateFired: ctx.prevLateFiredRefs?.has(t.ref),
            }),
          )
          .join("\n")}`
      : "",
    ctx.newlyActiveForbids.length > 0
      ? `Not now (new restrictions):\n${ctx.newlyActiveForbids.map(formatForbid).join("\n")}`
      : "",
    ctx.liftedForbids.length > 0
      ? `Restrictions lifted:\n${ctx.liftedForbids.map(formatForbid).join("\n")}`
      : "",
  ].filter(Boolean);
  return parts.join("\n\n");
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

/** Where the player has to be for an event that cannot happen where they are. */
export const formatEventPlaces = (
  places: readonly string[],
  lib: Library,
  showSecret: boolean,
): string =>
  `at ${places.map((p) => formatPlaceLabel(p, lib, showSecret)).join(" or ")}`;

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
