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
  /** The exchanges of the first reply: one that comes again there, entry for entry, is a repeat. */
  readonly reported: (readonly Json[])[];
  /** Refused exchanges that the keeper may still correct, by number, and why each was refused. */
  readonly open: Map<number, string>;
  /** Targets already refused by a `check`: never retry on round 2. */
  readonly checkRefusedChanges: {
    readonly state: string;
    readonly key?: string;
    readonly path: readonly string[];
  }[];
  readonly acceptedMoves: Set<string>;
  readonly acceptedChars: Set<string>;
  /** The first reply is in: from here on only refused exchanges count, each under its number. */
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

/** Whether something of this type is called anything like it. */
function couldMean(view: Library, type: Item["type"], name: string): boolean {
  const label = name.toLowerCase();
  const { items } = view;
  const found = view.resolve(name, undefined, [type]);
  return found.ok
    ? items.get(found.ref)!.type === type
    : found.candidates.some((ref) => items.get(ref)?.type === type) ||
        [...items.values()].some(
          (i) =>
            i.type === type &&
            (label.includes(i.name.toLowerCase()) || label.includes(i.id)),
        );
}

/** Refuses a name; for good when it could mean nothing known. */
const refuseName = (
  rec: RecordState,
  type: Item["type"],
  name: string,
  line: string,
): string => (couldMean(rec.view, type, name) ? line : dismiss(rec, line));

const samePath = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((p, i) => p === b[i]);

function collectBlocked(draft: Draft, storyTurn: number, view: Library) {
  const { state } = draft;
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
  // Where the story leaves somebody counts, also after a move of the host in the same turn:
  // it may have recorded only the first leg. Not once a later story started from there,
  // and not if the host left them in a place the keeper cannot see.
  const catchUp = storyTurn < draft.turn;
  const moved = new Set<string>();
  for (const [turn, list] of state.movesByTurn) {
    if (turn < storyTurn) continue;
    for (const { by, who, to } of list) {
      if (by.kind === "keeper") continue;
      const holder = canonicalHolder(who, state);
      const hidden = to !== NONE && !view.items.has(to);
      if (catchUp || hidden) moved.add(holder);
      else moved.delete(holder);
    }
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
  unknown: readonly string[] = [],
): void {
  if (gives.length + unknown.length === 0) return;
  const described = [
    ...gives.map((g) =>
      formatGiveForHost(g, rec.view, rec.draft.state).replace(/\.$/, ""),
    ),
    ...unknown.map((name) => `"${oneLine(name, 80)}" changing hands`),
  ].join("; ");
  rec.draft.push({
    type: "tell",
    from: "keeper",
    text: `The story described ${described}, but it was not recorded because: ${reason}.`,
  });
}

/** An entry with its names resolved. What cannot be read stays as it was written, a wrong count too. */
function asReported(entry: Json, rec: RecordState): Json {
  if (!isRecord(entry)) return entry;
  const { state } = rec.draft;
  const thing =
    typeof entry.thing === "string"
      ? rec.view.resolve(entry.thing, undefined, ["thing"])
      : undefined;
  const end = (name: Json | undefined): Json => {
    if (typeof name !== "string") return name ?? null;
    const found = resolveHolder(rec.view, name, {
      allowNone: true,
      players: state.players,
    });
    return found.ok ? canonicalHolder(found.ref, state) : name;
  };
  return [
    thing?.ok ? thing.ref : (entry.thing ?? null),
    end(entry.from),
    end(entry.to),
    entry.count === undefined ? 1 : entry.count,
  ];
}

/** What a model gave where a list belongs, as a list. */
const asList = (value: Json | undefined): readonly Json[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

interface GivesResult {
  /** Refusals that are final. */
  readonly settled: readonly string[];
  /** Why none of the exchange was recorded, when other words could still help. */
  readonly again?: string;
}

/**
 * Commits the gives of ONE exchange as a whole: if any entry fails validation,
 * matches a rule/event/reward, or is refused by a check, none is recorded.
 */
function addGives(
  entries: readonly Json[],
  summary: string,
  rec: RecordState,
): GivesResult {
  if (entries.length === 0) return { settled: [] };
  const { state } = rec.draft;
  if (!rec.correction) {
    // Both are read now: a name can have come to mean somebody since the earlier one.
    const read = (list: readonly Json[]) =>
      list.map((entry) => asReported(entry, rec));
    const now = read(entries);
    if (rec.reported.some((earlier) => sameJson(read(earlier), now)))
      return { settled: [] };
    rec.reported.push(entries);
  }
  const entryWhys = entries
    .map((e) => (isRecord(e) && typeof e.why === "string" ? e.why.trim() : ""))
    .filter(Boolean);
  const batchWhy = [...new Set(entryWhys)].join("; ") || summary;

  const prepared: Give[] = [];
  const unknown: string[] = [];
  const failed: string[] = [];
  // Asking again only helps when one of the names could be meant for something known.
  // A correction is the last word, so whatever is wrong with it gets reported.
  let worthAnother = rec.correction;
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.thing !== "string") {
      failed.push("give: needs a thing name");
      worthAnother = true;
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
    unknown.push(label);
    failed.push(`${label}: ${one}`);
    worthAnother ||= couldMean(rec.view, "thing", label);
  }

  // 1. What another actor already moved is done: leave it out and record the rest,
  //    or a price paid by a rule would cost the player the goods.
  const settled: string[] = [];
  const leaveOut = (
    gives: readonly Give[],
    done: readonly Give[],
    same: typeof sameGiveExact,
    why: string,
  ): Give[] =>
    gives.filter((g) => {
      if (!done.some((d) => same(d, g, state))) return true;
      settled.push(`${g.thing}: ${why}; do not record it again`);
      return false;
    });
  const BY_OTHER = "already recorded by another actor";
  const AFTER_LAST = "already recorded after the previous story";
  let rest = leaveOut(prepared, rec.toldGives, sameGiveExact, AFTER_LAST);
  rest = leaveOut(rest, rec.blockedGives, sameGiveExact, BY_OTHER);
  if (rest.length === 0)
    return failed.length > 0 && worthAnother
      ? { settled, again: failed.join("; ") }
      : { settled: [...settled, ...failed] };

  // 2. Collect both event and effect/each hits together so a different-count transfer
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
    for (const g of rest) {
      rec.deferred.push(`${g.thing} (left for the host to settle)`);
    }
    // The whole exchange is stopped, so a better name for one entry would not help.
    return { settled: [...settled, ...failed] };
  }

  // Even without a hopeless name the rest of the exchange can still be recorded: worth another try.
  if (failed.length > 0) return { settled, again: failed.join("; ") };

  // 3. Partial overlap with what another actor moved: most likely the same transfer, miscounted.
  rest = leaveOut(
    rest,
    rec.blockedGives,
    (b, g) => sameGiveSide(b, g.thing, g.from, g.to),
    BY_OTHER,
  );
  rest = leaveOut(rest, rec.toldGives, sameGiveRoute, AFTER_LAST);
  if (rest.length === 0) return { settled };

  const res = rec.draft.commitGive(KEEPER, {
    gives: rest,
    why: batchWhy,
  });
  const things = rest.map((g) => g.thing).join(", ");
  if ("lacking" in res) return { settled, again: `${things}: ${res.reason}` };
  if ("checkRefused" in res) {
    tellNotRecorded(rec, rest, res.reason);
    return {
      settled: [...settled, `${things}: ${res.reason} (do not retry)`],
    };
  }
  for (const g of rest) {
    rec.accepted.push(
      res.note
        ? `give ${g.thing} (${res.note})`
        : `give ${g.thing} (${g.from} -> ${g.to})`,
    );
  }
  return { settled };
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
  // The answer is the same for one that does not count, or it would give a secret place away.
  const note = rec.blockedMoves.has(prepared.who)
    ? undefined
    : rec.draft.commitMove(KEEPER, prepared).note;
  rec.acceptedMoves.add(prepared.who);
  rec.accepted.push(
    note
      ? `move ${prepared.who} (${note})`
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

  const blocked = collectBlocked(storyDraft, story.turn, initialView);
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
    reported: [],
    open: new Map(),
    checkRefusedChanges: [],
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

    /** Records one exchange; `n` is the number it was refused under before. */
    const exchange = (entries: readonly Json[], n = rec.open.size + 1) => {
      const { settled, again } = addGives(entries, summary, rec);
      refused.push(...settled.map((line) => dismiss(rec, line)));
      if (again === undefined) return;
      const line = `exchange ${n}: ${again}`;
      if (!rec.correction) rec.open.set(n, line);
      refused.push(line);
    };
    // Handovers last (after characters, changes and moves), every exchange as one atomic batch.
    if (summaryOnly || !rec.hasThings) {
      if (Object.hasOwn(input, "gives") && input.gives !== undefined) {
        const line = 'record has no field "gives"';
        refused.push(summaryOnly ? dismiss(rec, line) : line);
      }
    } else if (!rec.correction) {
      exchange(asList(input.gives));
    } else {
      // Anything but a numbered correction would have to be guessed: a repeat, or a second deal?
      if (
        asList(input.gives).length > 0 &&
        (rec.open.size > 0 || rec.reported.length === 0)
      )
        refused.push(
          'gives: only the first reply reports them; a correction goes into "exchanges"',
        );
      for (const entry of asList(input.exchanges)) {
        if (
          !isRecord(entry) ||
          typeof entry.exchange !== "number" ||
          !Array.isArray(entry.gives)
        )
          refused.push(
            'exchanges: each needs "exchange" and a list of "gives"',
          );
        // Nothing in place of it is no correction: it stays open and gets reported.
        else if (entry.gives.length === 0) continue;
        else if (rec.open.delete(entry.exchange))
          exchange(entry.gives, entry.exchange);
        else refused.push(`exchange ${entry.exchange}: not open to correct`);
      }
    }

    const correctable = refused.filter((line) => !rec.settled.has(line));
    if (correctable.length > 0) roundRefused = true;
    if (rounds >= 2) correctable.forEach(reportLost);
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
        if (correctable.some((line) => line.startsWith("exchange ")))
          lines.push(
            'None of a refused exchange was recorded. Correct it in "exchanges", under its number and with all of its gives except what cannot be recorded.',
          );
      }
    }
    if (summaries.length === 0)
      lines.push("The summary is missing: call record once more with it.");
    return lines.join("\n");
  };

  const beforeProblems = storyDraft.problems.length;
  // No third try: what is still refused is lost, so say it.
  const reportLost = (line: string) =>
    storyDraft.problems.push({
      level: "notice",
      message: `Keeper's entry for turn ${story.turn} was refused: ${line}`,
    });
  try {
    await runAgentLoop({
      model: opts.model,
      initialMessages,
      getTools: () => [
        buildRecordTool(
          summaryOnly
            ? { summaryOnly: true }
            : {
                hasThings,
                hasPlaces,
                ...(rounds > 0 ? { refusedExchanges: rec.open.size } : {}),
              },
        ),
      ],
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
    for (const line of rec.open.values()) reportLost(line);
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
