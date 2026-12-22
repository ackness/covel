/** Keeper agent for ONE story: restricted public view, no double-recording, one correction round. */
import {
  buildKeeperMessages,
  watchableSentenceTriggers,
} from "../context/index.js";
import { locate, parseCreated, restrictLibrary } from "../items/index.js";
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
  Library,
  Model,
  ModelTool,
  ModelToolCall,
  Problem,
} from "../types.js";
import { isRecord, toJson } from "../values.js";
import type { TurnBudget } from "./budget.js";
import { CHANGE_ITEM_SCHEMA, objSchema, toChangeRequest } from "./host.js";
import { runAgentLoop, type LoopToolResult } from "./loop.js";
import { TOOL_TEXT } from "./prompts.js";

const KEEPER_MAX_STEPS = 3;
const STR = { type: "string" } as const;

const RECORD_TOOL: ModelTool = {
  name: "record",
  description: TOOL_TEXT.record,
  input: objSchema(
    {
      changes: { type: "array", items: CHANGE_ITEM_SCHEMA },
      characters: {
        type: "array",
        items: objSchema({ id: STR, name: STR, text: STR }, ["name"]),
      },
      happened: { type: "array", items: STR },
      summary: STR,
    },
    ["summary"],
  ),
};

export interface KeeperStoryOptions {
  readonly state: GameState;
  readonly settleDraft: Draft;
  readonly story: StoryTurn;
  readonly model: Model;
  readonly budget: TurnBudget;
  readonly signal: AbortSignal;
}

const restrictForKeeper = (lib: Library): Library =>
  restrictLibrary(lib, (i) => !i.secret && (i.type !== "state" || !i.byCode));

function collectBlocked(
  state: GameState,
  settleDraft: Draft,
  storyTurn: number,
): AppliedChange[] {
  const out: AppliedChange[] = [];
  for (const [turn, list] of state.changesByTurn) {
    if (turn >= storyTurn)
      for (const r of list) if (r.by.kind !== "keeper") out.push(r.change);
  }
  for (const e of settleDraft.events) {
    if (e.type === "change" && e.by.kind !== "keeper") out.push(e.change);
  }
  return out;
}

export async function runKeeperForStory(opts: KeeperStoryOptions): Promise<{
  readonly ok: boolean;
  readonly happened: ReadonlySet<string>;
  readonly problems: readonly Problem[];
}> {
  const { state, settleDraft, story } = opts;
  const storyDraft = settleDraft.fork();
  const initialView = restrictForKeeper(storyDraft.library);
  const publicTriggers = watchableSentenceTriggers(
    initialView,
    storyDraft,
    false,
  );
  const allowedTriggers = new Set(publicTriggers.map((t) => t.ref));
  const blocked = collectBlocked(state, settleDraft, story.turn);

  let hasValid = false;
  let calls = 0;
  let done = false;
  let summary = "";
  const acceptedHappened = new Set<string>();
  const acceptedTargets: {
    state: string;
    key?: string;
    path: readonly string[];
  }[] = [];
  const acceptedChars = new Set<string>();

  const runTool = (call: ModelToolCall): LoopToolResult => {
    if (call.name !== "record")
      return { text: `Error: unknown tool "${call.name}".` };
    const clean = toJson(call.input);
    if (!clean.ok || !isRecord(clean.value))
      return { text: "Error: record input must be an object." };
    const input = clean.value;

    const rawSummary =
      typeof input.summary === "string" ? input.summary.trim() : "";
    if (!hasValid && !rawSummary)
      return { text: "Error: record requires a non-empty summary." };
    for (const k of ["changes", "characters", "happened"] as const) {
      if (input[k] !== undefined && !Array.isArray(input[k]))
        return { text: `Error: ${k} must be a list.` };
    }

    const correction = hasValid;
    calls++;
    hasValid = true;
    if (rawSummary) summary = rawSummary;
    const accepted: string[] = [];
    const refused: string[] = [];

    for (const raw of Array.isArray(input.characters) ? input.characters : []) {
      if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim()) {
        refused.push("character: needs a non-empty name");
        continue;
      }
      const norm = raw.name.trim().toLowerCase();
      if (correction && acceptedChars.has(norm)) continue;
      const view = restrictForKeeper(storyDraft.library);
      const dup = [...view.items.values()]
        .filter((i): i is CharacterItem => i.type === "character")
        .find(
          (c) =>
            c.name.trim().toLowerCase() === norm ||
            (typeof raw.id === "string" && c.id === raw.id.trim()),
        );
      if (dup) {
        refused.push(`character "${raw.name}": already exists as ${dup.ref}`);
        continue;
      }
      const created = parseCreated(
        { ...raw, type: "character", secret: false },
        (ref) => storyDraft.library.items.has(ref),
      );
      if (!created.ok) {
        refused.push(`character "${raw.name}": ${created.reason}`);
        continue;
      }
      storyDraft.push({
        type: "create",
        by: { kind: "keeper" },
        item: created.item,
      });
      acceptedChars.add(norm);
      accepted.push(`character ${created.item.ref}`);
    }

    const view = restrictForKeeper(storyDraft.library);
    for (const raw of Array.isArray(input.changes) ? input.changes : []) {
      if (!isRecord(raw) || typeof raw.state !== "string") {
        refused.push("change: needs a state name");
        continue;
      }
      const loc = locate(view, raw.state);
      if (!loc.ok) {
        refused.push(`${raw.state}: ${formatUnresolved(loc, false)}`);
        continue;
      }
      const overlaps = (o: {
        state: string;
        key?: string;
        path: readonly string[];
      }) =>
        o.state === loc.state.ref &&
        o.key === loc.key &&
        pathsOverlap(o.path, loc.path);
      if (correction && acceptedTargets.some(overlaps)) continue;
      if (blocked.some(overlaps)) {
        refused.push(
          `${raw.state}: already recorded by another actor; do not record it again`,
        );
        continue;
      }
      const res = storyDraft.change(
        { kind: "keeper" },
        toChangeRequest(raw),
        view,
      );
      if (typeof res === "string") {
        refused.push(`${raw.state}: ${res}`);
        continue;
      }
      acceptedTargets.push({
        state: loc.state.ref,
        key: loc.key,
        path: loc.path,
      });
      accepted.push(res.note ? `${raw.state} (${res.note})` : raw.state);
    }

    for (const raw of Array.isArray(input.happened) ? input.happened : []) {
      if (typeof raw !== "string") {
        refused.push("happened: event name must be text");
        continue;
      }
      const name = raw.trim();
      if (!allowedTriggers.has(name)) {
        refused.push(`happened "${raw}": unknown event`);
        continue;
      }
      if (correction && acceptedHappened.has(name)) continue;
      acceptedHappened.add(name);
      accepted.push(`happened ${name}`);
    }

    if (refused.length === 0 || calls >= 2) {
      done = true;
      return {
        text:
          accepted.length > 0
            ? `Recorded: ${accepted.join(", ")}.`
            : "Recorded.",
      };
    }
    return {
      text: [
        accepted.length > 0
          ? `Accepted (already recorded): ${accepted.join(", ")}.`
          : "Nothing accepted yet.",
        "Refused:",
        ...refused.map((line) => `- ${line}`),
        "Call record once more with only the corrected entries (or leave them out).",
      ].join("\n"),
    };
  };

  const problems: Problem[] = [];
  try {
    const res = await runAgentLoop({
      model: opts.model,
      initialMessages: buildKeeperMessages(
        initialView,
        state,
        storyDraft,
        story,
        publicTriggers,
      ),
      getTools: () => [RECORD_TOOL],
      getToolChoice: () => (!hasValid ? { tool: "record" } : "auto"),
      maxSteps: KEEPER_MAX_STEPS,
      budget: opts.budget,
      signal: opts.signal,
      runTool,
      shouldStop: () => done,
    });
    problems.push(...res.problems);
  } catch (err) {
    problems.push({
      level: "error",
      message: `Keeper failed on turn ${story.turn}: ${errorMessage(err)}`,
    });
  }

  if (hasValid) {
    storyDraft.push({ type: "kept", turn: story.turn, summary });
    settleDraft.absorb(storyDraft);
    return { ok: true, happened: acceptedHappened, problems };
  }
  if (problems.length === 0) {
    problems.push({
      level: "error",
      message: `Keeper did not call record for turn ${story.turn}`,
    });
  }
  return { ok: false, happened: new Set(), problems };
}
