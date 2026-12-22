/** Keeper agent for ONE story: restricted view, no double-recording, one correction round. */
import {
  buildKeeperMessages,
  watchableSentenceTriggers,
} from "../context/index.js";
import { locate, parseCreated } from "../items/index.js";
import { idFromName } from "../refs.js";
import {
  errorMessage,
  formatUnresolved,
  pathsOverlap,
  type Draft,
  type GameState,
  type StoryTurn,
} from "../state/index.js";
import type {
  AppliedChange,
  CharacterItem,
  Json,
  Model,
  ModelToolCall,
  TriggerItem,
} from "../types.js";
import { isRecord, sameJson, toJson } from "../values.js";
import type { CallBudget } from "./budget.js";
import { runAgentLoop } from "./loop.js";
import {
  matchAllowedTrigger,
  RECORD_TOOL,
  withCharacter,
  withoutId,
} from "./schemas.js";

const KEEPER_MAX_STEPS = 3;
const KEEPER = { kind: "keeper" } as const;
const CHANGE_OPS = ["set", "add", "push", "remove"] as const;

export interface KeeperStoryOptions {
  readonly state: GameState;
  readonly settleDraft: Draft;
  readonly story: StoryTurn;
  readonly model: Model;
  readonly budget: CallBudget;
  readonly signal: AbortSignal;
}

interface AcceptedChange {
  readonly state: string;
  readonly key?: string;
  readonly path: readonly string[];
  readonly listOp?: { readonly kind: "push" | "remove"; readonly value: Json };
}

interface RecordState {
  readonly draft: Draft;
  readonly storyTurn: number;
  readonly blocked: readonly AppliedChange[];
  readonly allowedTriggers: ReadonlyMap<string, TriggerItem>;
  readonly acceptedTargets: AcceptedChange[];
  readonly acceptedChars: Set<string>;
  readonly acceptedHappened: Set<string>;
  correction: boolean;
  accepted: string[];
}

const samePath = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((p, i) => p === b[i]);

function collectBlocked(state: GameState, storyTurn: number): AppliedChange[] {
  const out: AppliedChange[] = [];
  for (const [turn, list] of state.changesByTurn) {
    if (turn >= storyTurn)
      for (const r of list) if (r.by.kind !== "keeper") out.push(r.change);
  }
  return out;
}

function addCharacter(raw: Json, rec: RecordState): string | undefined {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim())
    return "character: needs a non-empty name";
  const label = raw.name.trim();
  const norm = label.toLowerCase();
  if (rec.correction && rec.acceptedChars.has(norm)) return undefined;

  const derivedId = idFromName(label);
  const matches = (c: CharacterItem) => c.name.trim().toLowerCase() === norm;

  const view = rec.draft.viewFor(KEEPER);
  const dup = [...view.items.values()]
    .filter((i): i is CharacterItem => i.type === "character")
    .find(matches);
  if (dup) return `character "${label}": already exists as ${dup.ref}`;

  // Hidden character already exists: create nothing and reply as if recorded.
  const hidden = [...rec.draft.library.items.values()].some(
    (i) =>
      i.type === "character" &&
      i.secret &&
      (matches(i) || (derivedId !== "" && i.id === derivedId)),
  );
  if (hidden) {
    rec.acceptedChars.add(norm);
    rec.accepted.push(`character ${label}`);
    return undefined;
  }

  const created = parseCreated(
    { ...withoutId(raw), type: "character", secret: false },
    (ref) => rec.draft.library.items.has(ref),
  );
  if (!created.ok) return `character "${label}": ${created.reason}`;
  rec.draft.push({ type: "create", by: KEEPER, item: created.item });
  rec.acceptedChars.add(norm);
  rec.accepted.push(`character ${label}`);
  return undefined;
}

function addChange(entry: Json, rec: RecordState): string | undefined {
  if (!isRecord(entry) || typeof entry.state !== "string")
    return "change: needs a state name";
  const view = rec.draft.viewFor(KEEPER);
  const raw = withCharacter(entry, view);
  const name = String(raw.state);
  const loc = locate(view, name);
  if (!loc.ok) return `${name}: ${formatUnresolved(loc, false)}`;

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
    return `${name}: already recorded by another actor; do not record it again`;
  }

  const res = rec.draft.change(KEEPER, raw);
  if (typeof res === "string") return `${name}: ${res}`;
  rec.acceptedTargets.push({
    state: loc.state.ref,
    key: loc.key,
    path: loc.path,
    listOp,
  });
  rec.accepted.push(res.note ? `${name} (${res.note})` : name);
  return undefined;
}

function addHappened(raw: Json, rec: RecordState): string | undefined {
  if (typeof raw !== "string") return "happened: event name must be text";
  const trigger = matchAllowedTrigger(raw, rec.allowedTriggers);
  if (!trigger) return `happened "${raw}": unknown event`;
  if (rec.correction && rec.acceptedHappened.has(trigger.ref)) return undefined;
  rec.acceptedHappened.add(trigger.ref);
  rec.accepted.push(`happened ${trigger.ref}`);
  return undefined;
}

/** Characters first: a change can name one from the same call. */
const RECORD_FIELDS = [
  ["characters", addCharacter],
  ["changes", addChange],
  ["happened", addHappened],
] as const;

export async function runKeeperForStory(opts: KeeperStoryOptions): Promise<{
  readonly ok: boolean;
  readonly watched: ReadonlySet<string>;
  readonly happened: ReadonlySet<string>;
}> {
  const { state, settleDraft, story } = opts;
  const storyDraft = settleDraft.fork();
  const initialView = storyDraft.viewFor(KEEPER);
  const publicTriggers = watchableSentenceTriggers(
    initialView,
    storyDraft,
    false,
  );
  const {
    messages: initialMessages,
    watched,
    unseenStates,
  } = buildKeeperMessages(
    initialView,
    state,
    storyDraft,
    story,
    publicTriggers,
  );

  if (unseenStates > 0)
    storyDraft.problems.push({
      level: "notice",
      message: `${unseenStates} states did not fit into the keeper's prompt on turn ${story.turn}, so it cannot record changes of them`,
    });

  const rec: RecordState = {
    draft: storyDraft,
    storyTurn: story.turn,
    blocked: collectBlocked(state, story.turn),
    allowedTriggers: new Map(watched.map((t) => [t.ref, t])),
    acceptedTargets: [],
    acceptedChars: new Set(),
    acceptedHappened: new Set(),
    correction: false,
    accepted: [],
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
    const summary =
      typeof input.summary === "string" ? input.summary.trim() : "";
    // A correction tends to sum up the correction, not the story.
    if (summary && !(rec.correction && summaries.length > 0))
      summaries.push(summary);

    const refused: string[] = [];
    for (const [field, add] of RECORD_FIELDS) {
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

    if (refused.length > 0) roundRefused = true;
    // No third try: what is still refused is lost, so say it.
    if (rounds >= 2)
      for (const line of refused)
        storyDraft.problems.push({
          level: "notice",
          message: `Keeper's entry for turn ${story.turn} was refused: ${line}`,
        });
    const lines = [
      rec.accepted.length > 0
        ? `Recorded: ${rec.accepted.join(", ")}.`
        : "Nothing recorded by this call.",
    ];
    if (refused.length > 0 && rounds < 2)
      lines.push(
        "Refused:",
        ...refused.map((line) => `- ${line}`),
        "Call record once more with only the corrected entries (or leave them out).",
      );
    if (summaries.length === 0)
      lines.push("The summary is missing: call record once more with it.");
    return lines.join("\n");
  };

  const beforeProblems = storyDraft.problems.length;
  try {
    await runAgentLoop({
      model: opts.model,
      initialMessages,
      getTools: () => [RECORD_TOOL],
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
    storyDraft.push({ type: "kept", turn: story.turn, summary });
    settleDraft.absorb(storyDraft);
    return {
      ok: true,
      watched: new Set(watched.map((t) => t.ref)),
      happened: rec.acceptedHappened,
    };
  }
  if (storyDraft.problems.length === beforeProblems) {
    storyDraft.problems.push({
      level: "error",
      message: `Keeper gave no summary of turn ${story.turn}`,
    });
  }
  settleDraft.problems.push(...storyDraft.problems);
  return { ok: false, watched: new Set(), happened: new Set() };
}
