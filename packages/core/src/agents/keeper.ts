/** Keeper agent for ONE story: restricted view, no double-recording, one correction round. */
import {
  buildKeeperMessages,
  formatGiveForHost,
  formatHolderLabel,
  oneLine,
} from "../context/index.js";
import {
  locate,
  parseCreated,
  resolveHolder,
  resolvePlace,
} from "../items/index.js";
import { idFromName } from "../refs.js";
import {
  canonicalHolder,
  errorMessage,
  formatUnresolved,
  lateTriggerGives,
  pathsOverlap,
  type Draft,
  type GameState,
  type StoryTurn,
} from "../state/index.js";
import {
  findAnyGiveEvents,
  findMatchingEffectGives,
  findMatchingGiveEvents,
  lastStepOfItem,
  sameGiveExact,
  sameGiveRoute,
  triggerIneligibleReason,
  triggerOwnerMeta,
} from "../triggers/index.js";
import {
  NONE,
  type AppliedChange,
  type Give,
  type Item,
  type Json,
  type Library,
  type Model,
  type ModelToolCall,
  type TriggerItem,
} from "../types.js";
import { isRecord, sameJson, toJson } from "../values.js";
import type { CallBudget } from "./budget.js";
import { runAgentLoop } from "./loop.js";
import { buildRecordTool, withCharacter, withoutId } from "./schemas.js";

const KEEPER_MAX_STEPS = 3;
const KEEPER = { kind: "keeper" } as const;
const CHANGE_OPS = ["set", "add", "push", "remove"] as const;

export interface KeeperStoryOptions {
  readonly settleDraft: Draft;
  /**
   * Events that could happen when the story was told. Their handovers stay
   * whole even if the judge or this record changes a `when` first.
   */
  readonly possibleEvents?: ReadonlySet<string>;
  readonly story: StoryTurn;
  readonly model: Model;
  readonly budget: CallBudget;
  readonly signal: AbortSignal;
  /** Missing rule-bearing packages for this story; when non-empty, record only the summary. */
  readonly withoutPackages?: readonly string[];
}

interface AcceptedChange {
  readonly state: string;
  readonly key?: string;
  readonly path: readonly string[];
  readonly listOp?: { readonly kind: "push" | "remove"; readonly value: Json };
}

/** An entry as reported. A name that could not be resolved stays as it was written. */
type ReportedGive = Pick<Give, "thing" | "from" | "to" | "count">;

interface RecordState {
  readonly draft: Draft;
  view: Library;
  readonly hasThings: boolean;
  readonly hasPlaces: boolean;
  readonly storyTurn: number;
  readonly blocked: readonly AppliedChange[];
  readonly blockedGives: readonly Give[];
  /** Transfers of triggers after the previous story, told in this one. */
  readonly toldGives: readonly Give[];
  readonly blockedMoves: ReadonlySet<string>;
  readonly possibleEvents?: ReadonlySet<string>;
  readonly acceptedTargets: AcceptedChange[];
  /** Every `record` call is a deal of its own; what others had moved is left out of these. */
  readonly recordedDeals: (readonly Give[])[];
  /** Targets/routes already refused by a `check` or deferred to host: never retry on round 2. */
  readonly checkRefusedChanges: {
    readonly state: string;
    readonly key?: string;
    readonly path: readonly string[];
  }[];
  /** Deals refused by a check or left to a rule: no wording of the keeper brings them back. */
  readonly stoppedDeals: (readonly Give[])[];
  /** Entries of deals that were refused whole and that the keeper may correct. */
  sentBack: readonly ReportedGive[];
  readonly acceptedMoves: Set<string>;
  readonly acceptedChars: Set<string>;
  correction: boolean;
  accepted: string[];
  deferred: string[];
  /** Refusals that no other wording would change. */
  readonly settled: Set<string>;
}

/** Refuses an entry for good: asking again would only cost another request. */
function dismiss(rec: RecordState, line: string): string {
  rec.settled.add(line);
  return line;
}

/** Refuses a name; for good when nothing of this type is called anything like it. */
function refuseName(
  rec: RecordState,
  type: Item["type"],
  name: string,
  line: string,
): string {
  const label = name.toLowerCase();
  const { items } = rec.view;
  const found = rec.view.resolve(name, undefined, [type]);
  const meant = found.ok
    ? items.get(found.ref)!.type === type
    : found.candidates.some((ref) => items.get(ref)?.type === type) ||
      [...items.values()].some(
        (i) =>
          i.type === type &&
          (label.includes(i.name.toLowerCase()) || label.includes(i.id)),
      );
  return meant ? line : dismiss(rec, line);
}

const samePath = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((p, i) => p === b[i]);

function collectBlocked(state: GameState, storyTurn: number) {
  const changes: AppliedChange[] = [];
  for (const [turn, list] of state.changesByTurn) {
    if (turn >= storyTurn)
      for (const r of list) if (r.by.kind !== "keeper") changes.push(r.change);
  }
  const gives: Give[] = [];
  for (const [turn, list] of state.givesByTurn) {
    if (turn >= storyTurn)
      for (const r of list) if (r.by.kind !== "keeper") gives.push(...r.gives);
  }
  const moved = new Set<string>();
  for (const [turn, list] of state.movesByTurn) {
    if (turn >= storyTurn)
      for (const r of list) if (r.by.kind !== "keeper") moved.add(r.who);
  }
  return { changes, gives, moved };
}

function addCharacter(raw: Json, rec: RecordState): string | undefined {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim())
    return "character: needs a non-empty name";
  const label = raw.name.trim();
  const norm = label.toLowerCase();
  if (!rec.hasPlaces && Object.hasOwn(raw, "at") && raw.at !== undefined)
    return `character "${label}": has no field "at"`;
  if (rec.correction && rec.acceptedChars.has(norm)) return undefined;

  // Somebody known, by whatever name the agent uses: there is nothing to create.
  // The answer is the same for a hidden one, or it would give them away.
  const id = idFromName(label);
  const known = [...rec.draft.library.items.values()].some(
    (i) =>
      i.type === "character" &&
      (i.name.trim().toLowerCase() === norm ||
        i.ref === label ||
        i.id === label ||
        i.id === id),
  );
  if (known) {
    rec.acceptedChars.add(norm);
    rec.accepted.push(`character ${label}`);
    return undefined;
  }

  const payload: Record<string, Json> = {
    ...withoutId(raw),
    type: "character",
    secret: false,
  };
  if (raw.at !== undefined) {
    if (typeof raw.at !== "string" || !raw.at.trim())
      return `character "${label}": "at" must be a place name`;
    const place = resolvePlace(rec.view, raw.at, { allowNone: true });
    if (!place.ok)
      return `character "${label}": ${formatUnresolved(place, false)}`;
    if (place.ref === NONE) delete payload.at;
    else payload.at = place.ref;
  }

  const created = parseCreated(
    payload,
    (ref) =>
      rec.draft.state.created.has(ref) || rec.draft.library.items.has(ref),
  );
  if (!created.ok) return `character "${label}": ${created.reason}`;
  rec.draft.push({ type: "create", by: KEEPER, item: created.item });
  rec.view = rec.draft.viewFor(KEEPER);
  rec.acceptedChars.add(norm);
  rec.accepted.push(`character ${label}`);
  return undefined;
}

function addChange(entry: Json, rec: RecordState): string | undefined {
  if (!isRecord(entry) || typeof entry.state !== "string")
    return "change: needs a state name";
  const raw = withCharacter(entry, rec.view);
  const name = String(raw.state);
  const loc = locate(rec.view, name);
  if (!loc.ok)
    return refuseName(
      rec,
      "state",
      name,
      `${name}: ${formatUnresolved(loc, false)}`,
    );

  const ops = CHANGE_OPS.filter(
    (k) => Object.hasOwn(raw, k) && raw[k] !== undefined,
  );
  const listOp =
    ops.length === 1 && (ops[0] === "push" || ops[0] === "remove")
      ? { kind: ops[0], value: raw[ops[0]]! }
      : undefined;

  if (rec.correction && ops.length === 1) {
    const dup = rec.acceptedTargets.some((o) => {
      if (o.state !== loc.state.ref || o.key !== loc.key) return false;
      if (listOp) {
        return (
          o.listOp?.kind === listOp.kind &&
          samePath(o.path, loc.path) &&
          sameJson(o.listOp.value, listOp.value)
        );
      }
      return !o.listOp && pathsOverlap(o.path, loc.path);
    });
    if (dup) return undefined;
  }

  if (
    rec.checkRefusedChanges.some(
      (o) =>
        o.state === loc.state.ref &&
        o.key === loc.key &&
        pathsOverlap(o.path, loc.path),
    )
  ) {
    return dismiss(
      rec,
      `${name}: already refused by a check; do not record it again`,
    );
  }

  // A state made in this turn already starts at the value it has after it.
  const madeIn = rec.draft.state.createdIn.get(loc.state.ref);
  if (
    (madeIn !== undefined && madeIn >= rec.storyTurn) ||
    rec.blocked.some(
      (o) =>
        o.state === loc.state.ref &&
        o.key === loc.key &&
        pathsOverlap(o.path, loc.path),
    )
  ) {
    return dismiss(
      rec,
      `${name}: already recorded by another actor; do not record it again`,
    );
  }

  const res = rec.draft.changeWithOutcome(KEEPER, raw);
  if ("refused" in res) {
    if (!res.byCheck) return `${name}: ${res.reason}`;
    rec.checkRefusedChanges.push({
      state: loc.state.ref,
      key: loc.key,
      path: loc.path,
    });
    const who = loc.key
      ? ` for ${formatHolderLabel(loc.key, rec.view, rec.draft.state, false)}`
      : "";
    const path = loc.path.length > 0 ? `.${loc.path.join(".")}` : "";
    const op =
      ops.length === 1
        ? `${ops[0]!} ${JSON.stringify(raw[ops[0]!])}`
        : "change";
    rec.draft.push({
      type: "tell",
      from: "keeper",
      text: `The story described changing ${oneLine(loc.state.name)} (${loc.state.ref})${who}${path} (${op}), but it was not recorded because: ${res.reason}.`,
    });
    return dismiss(rec, `${name}: ${res.reason} (do not retry)`);
  }
  rec.acceptedTargets.push({
    state: loc.state.ref,
    key: loc.key,
    path: loc.path,
    listOp,
  });
  rec.accepted.push(res.note ? `${name} (${res.note})` : name);
  return undefined;
}

const sameGiveSide = (a: Give, thing: string, from: string, to: string) =>
  a.thing === thing && (a.from === from || a.to === to);

/** The story said it and nothing of it is recorded: the host has to hear that. */
function tellNotRecorded(
  rec: RecordState,
  gives: readonly Give[],
  reason: string,
  unknown: readonly ReportedGive[] = [],
): void {
  if (gives.length + unknown.length === 0) return;
  const described = [
    ...gives.map((g) =>
      formatGiveForHost(g, rec.view, rec.draft.state).replace(/\.$/, ""),
    ),
    ...unknown.map((g) => `"${oneLine(g.thing, 80)}" changing hands`),
  ].join("; ");
  rec.draft.push({
    type: "tell",
    from: "keeper",
    text: `The story described ${described}, but it was not recorded because: ${reason}.`,
  });
}

/** Reads an entry that was refused as far as it can be read, to know its correction again. */
function asReported(
  entry: Readonly<Record<string, Json>>,
  name: string,
  rec: RecordState,
): ReportedGive {
  const thing = rec.view.resolve(name, undefined, ["thing"]);
  const end = (raw: Json | undefined): string => {
    if (typeof raw !== "string") return "";
    const found = resolveHolder(rec.view, raw, {
      allowNone: true,
      players: rec.draft.state.players,
    });
    return found.ok ? found.ref : raw;
  };
  return {
    thing: thing.ok ? thing.ref : name,
    from: end(entry.from),
    to: end(entry.to),
    count: typeof entry.count === "number" ? entry.count : 1,
  };
}

/** `gives` without one whole earlier deal; undefined when it does not contain all of it. */
function withoutDeal(
  gives: readonly Give[],
  deal: readonly Give[],
  state: GameState,
): Give[] | undefined {
  const rest = [...gives];
  for (const d of deal) {
    const i = rest.findIndex((g) => sameGiveExact(d, g, state));
    if (i < 0) return undefined;
    rest.splice(i, 1);
  }
  return rest;
}

/** Same but for one of thing, giver, taker and number: that is what a correction looks like. */
const differsInOne = (
  a: ReportedGive,
  b: ReportedGive,
  state: GameState,
): boolean =>
  [
    a.thing === b.thing,
    canonicalHolder(a.from, state) === canonicalHolder(b.from, state),
    canonicalHolder(a.to, state) === canonicalHolder(b.to, state),
    a.count === b.count,
  ].filter((same) => !same).length <= 1;

/** Pairs entries with those that were sent back, the closest first and each only once. */
function pairWithSentBack(
  gives: readonly Give[],
  rec: RecordState,
  tests: readonly (typeof sameGiveExact)[],
) {
  const open = [...rec.sentBack];
  const corrected = new Set<Give>();
  for (const test of tests)
    for (const g of gives) {
      if (corrected.has(g)) continue;
      const i = open.findIndex((o) => test(o, g, rec.draft.state));
      if (i < 0) continue;
      open.splice(i, 1);
      corrected.add(g);
    }
  return { open, corrected };
}

/**
 * What a call adds to the earlier deals of this keeper. One that repeats such a deal entry for
 * entry adds nothing. A correction may put everything into one call: there each entry counts as
 * the correction of one that was sent back, or as a repeat, in whatever number.
 * `again` is an entry of a stopped deal: nothing that comes with it may be recorded.
 */
function takeFresh(
  gives: readonly Give[],
  complete: boolean,
  rec: RecordState,
): { readonly fresh: readonly Give[]; readonly again?: Give } {
  const { state } = rec.draft;
  // Just what was asked for again, with at most another number, is no repeat of the others.
  const asked =
    rec.correction &&
    pairWithSentBack(gives, rec, [sameGiveExact, sameGiveRoute]).corrected
      .size === gives.length;
  if (complete && !asked) {
    const repeats = (deal: readonly Give[]) =>
      withoutDeal(gives, deal, state)?.length === 0;
    if (rec.recordedDeals.some(repeats)) return { fresh: [] };
    if (rec.stoppedDeals.some(repeats)) return { fresh: [], again: gives[0] };
  }
  if (!rec.correction) return { fresh: gives };

  const pair = (rest: readonly Give[]) =>
    pairWithSentBack(rest, rec, [sameGiveExact, sameGiveRoute, differsInOne]);
  let rest = gives;
  let { open, corrected } = pair(rest);
  if (corrected.size < rest.length) {
    for (const deal of rec.recordedDeals)
      rest = withoutDeal(rest, deal, state) ?? rest;
    ({ open, corrected } = pair(rest));
  }
  rec.sentBack = open;
  const knownFrom = (deals: readonly (readonly Give[])[]) => (g: Give) =>
    !corrected.has(g) && deals.flat().some((o) => sameGiveRoute(o, g, state));
  const recorded = knownFrom(rec.recordedDeals);
  const stopped = knownFrom(rec.stoppedDeals);
  rest = rest.filter((g) => !recorded(g));
  return {
    fresh: rest.filter((g) => !stopped(g)),
    again: rest.find(stopped),
  };
}

/**
 * Commits all `gives` of ONE `record` call as a single atomic exchange: if any
 * entry fails validation, matches a rule/event/reward, or is refused by a
 * check, none of the exchange is recorded.
 */
function addGives(
  entries: readonly Json[],
  summary: string,
  rec: RecordState,
): string[] {
  if (entries.length === 0) return [];
  const entryWhys = entries
    .map((e) => (isRecord(e) && typeof e.why === "string" ? e.why.trim() : ""))
    .filter(Boolean);
  const batchWhy = [...new Set(entryWhys)].join("; ") || summary;

  const { state } = rec.draft;
  const prepared: Give[] = [];
  const unknown: ReportedGive[] = [];
  const lines: string[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.thing !== "string") {
      lines.push("give: needs a thing name");
      continue;
    }
    const label = entry.thing;
    const one = rec.draft.prepareGive(
      KEEPER,
      { gives: [entry], why: batchWhy },
      rec.view,
    );
    if (typeof one !== "string") {
      prepared.push(one.gives[0]!);
      continue;
    }
    unknown.push(asReported(entry, label, rec));
    lines.push(refuseName(rec, "thing", label, `${label}: ${one}`));
  }
  const failed = [...lines];
  const sendBack = (gives: readonly Give[]) => {
    rec.sentBack = [...rec.sentBack, ...gives, ...unknown];
  };

  // 1. What another actor already moved is done: leave it out and record the rest,
  //    or a price paid by a rule would cost the player the goods.
  const leaveOut = (
    gives: readonly Give[],
    done: readonly Give[],
    same: typeof sameGiveExact,
    why: string,
  ): Give[] =>
    gives.filter((g) => {
      if (!done.some((d) => same(d, g, state))) return true;
      lines.push(dismiss(rec, `${g.thing}: ${why}; do not record it again`));
      return false;
    });
  const BY_OTHER = "already recorded by another actor";
  const AFTER_LAST = "already recorded after the previous story";
  let rest: readonly Give[] = leaveOut(
    prepared,
    rec.toldGives,
    sameGiveExact,
    AFTER_LAST,
  );
  rest = leaveOut(rest, rec.blockedGives, sameGiveExact, BY_OTHER);
  if (rest.length === 0) {
    sendBack([]);
    return lines;
  }

  // 2. What this keeper reported before is not recorded again, nor what was stopped.
  const { fresh, again } = takeFresh(rest, failed.length === 0, rec);
  rest = fresh;
  if (again) {
    tellNotRecorded(
      rec,
      rest,
      "it was reported together with something that could not be recorded",
      unknown,
    );
    rec.stoppedDeals.push(rest);
    lines.push(
      dismiss(
        rec,
        `${again.thing}: already refused or left for the host to settle; do not record it again`,
      ),
    );
    return lines;
  }
  if (rest.length === 0) {
    sendBack([]);
    return lines;
  }

  // 3. Collect both event and effect/each hits together so a different-count transfer
  //    or a matching ordinary event never masks a quest/effect step that needs host review.
  const catchUp = rec.storyTurn < rec.draft.turn;
  const catchUpEvents = catchUp ? findAnyGiveEvents(rest, rec.draft) : [];
  const currentEvents = !catchUp
    ? findMatchingGiveEvents(rest, rec.draft, {
        assumeWhenTrue: rec.possibleEvents,
      })
    : [];
  const effectMatched = findMatchingEffectGives(rest, rec.draft, {
    storyTurn: rec.storyTurn,
  });
  if (
    catchUpEvents.length > 0 ||
    currentEvents.length > 0 ||
    effectMatched.length > 0
  ) {
    if (catchUpEvents.length > 0) {
      const desc = rest
        .map((g) => `${g.thing} (${g.from} -> ${g.to})`)
        .join(", ");
      rec.draft.problems.push({
        level: "notice",
        message: `Keeper skipped transfer of ${desc} while catching up turn ${rec.storyTurn} because it matches event ${catchUpEvents.map((t) => t.ref).join(", ")}`,
      });
    }
    for (const m of currentEvents) {
      if (m.kind === "eligible") {
        rec.draft.push({
          type: "trigger",
          trigger: m.trigger.ref,
          ...triggerOwnerMeta(m.trigger),
          status: "held",
        });
      }
    }
    if (effectMatched.length > 0) {
      const desc = rest
        .map((g) => `${g.thing} x${g.count} (${g.from} -> ${g.to})`)
        .join(", ");
      rec.draft.problems.push({
        level: "notice",
        message: `Keeper skipped transfer of ${desc} on turn ${rec.storyTurn} because it matches ${effectMatched.map((m) => m.ref).join(", ")}`,
      });
      if (!catchUp) {
        for (const m of effectMatched) {
          const lastStep = lastStepOfItem(m.item.ref, rec.draft.library);
          if (
            lastStep &&
            triggerIneligibleReason(lastStep, rec.draft) === undefined
          ) {
            rec.draft.push({
              type: "trigger",
              trigger: lastStep.ref,
              status: "held",
            });
          }
        }
      }
    }
    // An event or a step the host is asked about brings its own handovers; the others it must hear of.
    const held = (t: TriggerItem | undefined) =>
      t !== undefined && rec.draft.triggerStatusFor(t).held !== undefined;
    const asked = (g: Give) =>
      findMatchingGiveEvents([g], rec.draft).some((m) => held(m.trigger)) ||
      findMatchingEffectGives([g], rec.draft).some((m) =>
        held(lastStepOfItem(m.item.ref, rec.draft.library)),
      );
    const owners = effectMatched
      .filter((m) => rec.view.items.has(m.item.ref))
      .map((m) => `${oneLine(m.item.name)} (${m.item.ref})`);
    tellNotRecorded(
      rec,
      rest.filter((g) => !asked(g)),
      `only ${[...new Set(owners)].join(", ") || "a rule"} can carry out this exchange`,
      unknown,
    );
    // The whole deal is stopped, so a better name for one entry would not help.
    for (const l of failed) rec.settled.add(l);
    rec.stoppedDeals.push(rest);
    for (const g of rest) {
      rec.deferred.push(`${g.thing} (left for the host to settle)`);
    }
    return lines;
  }

  if (failed.length > 0) {
    // Without the hopeless name the rest of the exchange can still be recorded: worth another try.
    for (const l of failed) rec.settled.delete(l);
    sendBack(rest);
    return lines;
  }

  // 4. Partial overlap with what another actor moved: most likely the same transfer, miscounted.
  const deal = rest;
  rest = leaveOut(
    rest,
    rec.blockedGives,
    (b, g) => sameGiveSide(b, g.thing, g.from, g.to),
    BY_OTHER,
  );
  rest = leaveOut(rest, rec.toldGives, sameGiveRoute, AFTER_LAST);
  if (rest.length === 0) return lines;

  const res = rec.draft.commitGive(KEEPER, {
    gives: rest,
    why: batchWhy,
  });
  if ("lacking" in res) {
    sendBack(rest);
    return [...lines, `${rest.map((g) => g.thing).join(", ")}: ${res.reason}`];
  }
  if ("checkRefused" in res) {
    rec.stoppedDeals.push(deal);
    tellNotRecorded(rec, rest, res.reason);
    return [
      ...lines,
      dismiss(
        rec,
        `${rest.map((g) => g.thing).join(", ")}: ${res.reason} (do not retry)`,
      ),
    ];
  }
  rec.recordedDeals.push(deal);
  for (const g of rest) {
    rec.accepted.push(
      res.note
        ? `give ${g.thing} (${res.note})`
        : `give ${g.thing} (${g.from} -> ${g.to})`,
    );
  }
  return lines;
}

function addMove(entry: Json, rec: RecordState): string | undefined {
  if (
    !isRecord(entry) ||
    typeof entry.who !== "string" ||
    typeof entry.to !== "string"
  )
    return 'move: needs "who" and "to"';
  const prepared = rec.draft.prepareMove(KEEPER, entry, rec.view);
  if (typeof prepared === "string")
    return refuseName(rec, "place", entry.to, `${entry.who}: ${prepared}`);

  if (rec.correction && rec.acceptedMoves.has(prepared.who)) return undefined;
  if (rec.blockedMoves.has(prepared.who))
    return dismiss(
      rec,
      `${entry.who}: already moved by another actor; do not record it again`,
    );

  const res = rec.draft.commitMove(KEEPER, prepared);
  rec.acceptedMoves.add(prepared.who);
  rec.accepted.push(
    res.note
      ? `move ${prepared.who} (${res.note})`
      : `move ${prepared.who} -> ${prepared.to}`,
  );
  return undefined;
}

/**
 * Characters first: the others can name one from the same call. Handovers last:
 * a change or a move can make the event possible that they belong to.
 */
const RECORD_ITEM_FIELDS = [
  ["characters", addCharacter],
  ["changes", addChange],
  ["moves", addMove],
] as const;

export async function runKeeperForStory(opts: KeeperStoryOptions): Promise<{
  readonly ok: boolean;
}> {
  const { settleDraft, story } = opts;
  const storyDraft = settleDraft.fork();
  const initialView = storyDraft.viewFor(KEEPER);
  const without = opts.withoutPackages?.length
    ? [...opts.withoutPackages]
    : undefined;
  const summaryOnly = without !== undefined;
  const visibleItems = [...initialView.items.values()];
  const hasThings =
    !summaryOnly && visibleItems.some((i) => i.type === "thing");
  const hasPlaces =
    !summaryOnly && visibleItems.some((i) => i.type === "place");
  const recordTool = buildRecordTool(
    summaryOnly ? { summaryOnly: true } : { hasThings, hasPlaces },
  );
  const { messages: initialMessages, unseenStates } = buildKeeperMessages(
    initialView,
    storyDraft,
    story,
    { summaryOnly },
  );

  if (unseenStates > 0)
    storyDraft.problems.push({
      level: "notice",
      message: `${unseenStates} states did not fit into the keeper's prompt on turn ${story.turn}, so it cannot record changes of them`,
    });

  const blocked = collectBlocked(storyDraft.state, story.turn);
  const rec: RecordState = {
    draft: storyDraft,
    view: initialView,
    hasThings,
    hasPlaces,
    storyTurn: story.turn,
    blocked: blocked.changes,
    blockedGives: blocked.gives,
    toldGives: lateTriggerGives(storyDraft.state, story.turn - 1),
    blockedMoves: blocked.moved,
    possibleEvents: opts.possibleEvents,
    acceptedTargets: [],
    recordedDeals: [],
    checkRefusedChanges: [],
    stoppedDeals: [],
    sentBack: [],
    acceptedMoves: new Set(),
    acceptedChars: new Set(),
    correction: false,
    accepted: [],
    deferred: [],
    settled: new Set(),
  };

  const summaries: string[] = [];
  let roundStep: number | undefined;
  let rounds = 0;
  let roundRefused = false;

  const runTool = (
    call: ModelToolCall,
    _signal: AbortSignal,
    step: number,
  ): string => {
    if (call.name !== "record") return `Error: unknown tool "${call.name}".`;
    const clean = toJson(call.input);
    if (!clean.ok || !isRecord(clean.value))
      return "Error: record input must be an object.";
    const input = clean.value;

    // All record calls in one model reply belong to the same round.
    if (step !== roundStep) {
      roundStep = step;
      rounds++;
      rec.correction = rounds > 1;
      roundRefused = false;
    }
    rec.accepted = [];
    rec.deferred = [];
    const summary =
      typeof input.summary === "string" ? input.summary.trim() : "";
    // A correction tends to sum up the correction, not the story.
    if (summary && !(rec.correction && summaries.length > 0))
      summaries.push(summary);

    const refused: string[] = [];
    for (const [field, add] of RECORD_ITEM_FIELDS) {
      if (summaryOnly || (field === "moves" && !rec.hasPlaces)) {
        if (Object.hasOwn(input, field) && input[field] !== undefined) {
          const line = `record has no field "${field}"`;
          refused.push(summaryOnly ? dismiss(rec, line) : line);
        }
        continue;
      }
      const entries = input[field] ?? [];
      if (!Array.isArray(entries)) {
        refused.push(`${field}: must be a list`);
        continue;
      }
      for (const entry of entries) {
        const err = add(entry, rec);
        if (err) refused.push(err);
      }
    }

    let exchangeRefused = false;
    // Handovers last (after characters, changes and moves) and as one atomic batch.
    if (summaryOnly || !rec.hasThings) {
      if (Object.hasOwn(input, "gives") && input.gives !== undefined) {
        const line = 'record has no field "gives"';
        refused.push(summaryOnly ? dismiss(rec, line) : line);
      }
    } else if (input.gives !== undefined) {
      if (!Array.isArray(input.gives)) {
        refused.push("gives: must be a list");
      } else {
        const lines = addGives(input.gives, summary, rec);
        refused.push(...lines);
        exchangeRefused =
          input.gives.length > 1 && lines.some((l) => !rec.settled.has(l));
      }
    }

    const correctable = refused.filter((line) => !rec.settled.has(line));
    if (correctable.length > 0) roundRefused = true;
    // No third try: what is still refused is lost, so say it.
    if (rounds >= 2)
      for (const line of correctable)
        storyDraft.problems.push({
          level: "notice",
          message: `Keeper's entry for turn ${story.turn} was refused: ${line}`,
        });
    const lines: string[] = [];
    if (rec.accepted.length > 0)
      lines.push(`Recorded: ${rec.accepted.join(", ")}.`);
    else if (rec.deferred.length === 0)
      lines.push("Nothing recorded by this call.");
    if (rec.deferred.length > 0)
      lines.push(`Left for the host to settle: ${rec.deferred.join(", ")}.`);
    if (refused.length > 0 && rounds < 2) {
      lines.push("Refused:", ...refused.map((line) => `- ${line}`));
      if (correctable.length > 0) {
        lines.push(
          "Call record once more with only the corrected entries (or leave them out).",
        );
        if (exchangeRefused)
          lines.push(
            "The gives of one call are one exchange and none of them was recorded: repeat all of them, without what cannot be recorded.",
          );
      }
    }
    if (summaries.length === 0)
      lines.push("The summary is missing: call record once more with it.");
    return lines.join("\n");
  };

  const beforeProblems = storyDraft.problems.length;
  try {
    await runAgentLoop({
      model: opts.model,
      initialMessages,
      getTools: () => [recordTool],
      getToolChoice: () =>
        summaries.length === 0 ? { tool: "record" } : "auto",
      maxSteps: KEEPER_MAX_STEPS,
      budget: opts.budget,
      signal: opts.signal,
      runTool,
      report: (p) => storyDraft.problems.push(p),
      shouldStop: () => summaries.length > 0 && (!roundRefused || rounds >= 2),
    });
  } catch (err) {
    storyDraft.problems.push({
      level: "error",
      message: `Keeper failed on turn ${story.turn}: ${errorMessage(err)}`,
    });
  }

  if (summaries.length > 0) {
    const summary = [...new Set(summaries)].join(" ");
    storyDraft.push({
      type: "kept",
      turn: story.turn,
      summary,
      ...(without ? { without } : {}),
    });
    settleDraft.absorb(storyDraft);
    return { ok: true };
  }
  if (storyDraft.problems.length === beforeProblems) {
    storyDraft.problems.push({
      level: "error",
      message: `Keeper gave no summary of turn ${story.turn}`,
    });
  }
  settleDraft.problems.push(...storyDraft.problems);
  return { ok: false };
}
