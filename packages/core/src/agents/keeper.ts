/** Keeper agent for ONE story: no secrets, no double-recording, one correction round. */
import {
  buildKeeperMessages,
  watchableSentenceTriggers,
} from "../context/index.js";
import type { CoreDeps } from "../deps.js";
import {
  errorMessage,
  pathsOverlap,
  type Draft,
  type GameState,
  type StoryTurn,
} from "../state/index.js";
import type {
  AppliedChange,
  CharacterItem,
  Model,
  ModelTool,
  ModelToolCall,
  Problem,
} from "../types.js";
import { isRecord, toJson } from "../values.js";
import type { TurnBudget } from "./budget.js";
import { CHANGE_ITEM_SCHEMA, toChangeRequest } from "./host.js";
import { runAgentLoop, type LoopToolResult } from "./loop.js";
import { TOOL_TEXT } from "./prompts.js";

const KEEPER_MAX_STEPS = 3;

export interface KeeperStoryOptions {
  readonly state: GameState;
  readonly settleDraft: Draft;
  readonly story: StoryTurn;
  readonly model: Model;
  readonly deps: CoreDeps;
  readonly budget: TurnBudget;
  readonly signal: AbortSignal;
}

export interface KeeperStoryResult {
  readonly ok: boolean;
  readonly happened: ReadonlySet<string>;
  readonly problems: readonly Problem[];
}

const RECORD_TOOL: ModelTool = {
  name: "record",
  description: TOOL_TEXT.record,
  input: {
    type: "object",
    properties: {
      changes: { type: "array", items: CHANGE_ITEM_SCHEMA },
      characters: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            text: { type: "string" },
          },
          required: ["name"],
        },
      },
      happened: { type: "array", items: { type: "string" } },
      summary: { type: "string" },
    },
    required: ["summary"],
  },
};

function collectBlockedChanges(
  state: GameState,
  settleDraft: Draft,
  storyTurn: number,
): AppliedChange[] {
  const blocked: AppliedChange[] = [];
  for (const [turn, list] of state.changesByTurn) {
    if (turn >= storyTurn) {
      for (const rec of list)
        if (rec.by.kind !== "keeper") blocked.push(rec.change);
    }
  }
  for (const e of settleDraft.events) {
    if (e.type === "change" && e.by.kind !== "keeper") blocked.push(e.change);
  }
  return blocked;
}

export async function runKeeperForStory(
  options: KeeperStoryOptions,
): Promise<KeeperStoryResult> {
  const { state, settleDraft, story, model, deps, budget, signal } = options;
  const publicTriggers = watchableSentenceTriggers(settleDraft, false);
  const allowedTriggers = new Set(publicTriggers.map((t) => t.ref));
  const blockedChanges = collectBlockedChanges(state, settleDraft, story.turn);
  const storyDraft = settleDraft.fork();

  let hasValidRecord = false;
  let recordCalls = 0;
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
    if (!hasValidRecord && !rawSummary)
      return { text: "Error: record requires a non-empty summary." };
    for (const key of ["changes", "characters", "happened"] as const) {
      if (input[key] !== undefined && !Array.isArray(input[key]))
        return { text: `Error: ${key} must be a list.` };
    }

    const isCorrection = hasValidRecord;
    recordCalls++;
    hasValidRecord = true;
    if (rawSummary) summary = rawSummary;

    const accepted: string[] = [];
    const refused: string[] = [];

    for (const raw of Array.isArray(input.characters) ? input.characters : []) {
      if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim()) {
        refused.push("character: needs a non-empty name");
        continue;
      }
      const norm = raw.name.trim().toLowerCase();
      if (isCorrection && acceptedChars.has(norm)) continue;
      const dup = storyDraft
        .allItems()
        .filter((i): i is CharacterItem => i.type === "character" && !i.secret)
        .find(
          (c) =>
            c.name.trim().toLowerCase() === norm ||
            (typeof raw.id === "string" && c.id === raw.id.trim()),
        );
      if (dup) {
        refused.push(`character "${raw.name}": already exists as ${dup.ref}`);
        continue;
      }
      const created = deps.parseCreated(
        { ...raw, type: "character", secret: false },
        (ref) => storyDraft.hasItem(ref),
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

    for (const raw of Array.isArray(input.changes) ? input.changes : []) {
      if (!isRecord(raw) || typeof raw.state !== "string") {
        refused.push("change: needs a state name");
        continue;
      }
      const target = storyDraft.resolveTarget({ kind: "keeper" }, raw.state);
      if (typeof target === "string") {
        refused.push(`${raw.state}: ${target}`);
        continue;
      }
      const overlaps = (o: {
        state: string;
        key?: string;
        path: readonly string[];
      }) =>
        o.state === target.state.ref &&
        o.key === target.key &&
        pathsOverlap(o.path, target.path);
      if (isCorrection && acceptedTargets.some(overlaps)) continue;
      if (blockedChanges.some(overlaps)) {
        refused.push(
          `${raw.state}: already recorded by another actor; do not record it again`,
        );
        continue;
      }
      const res = storyDraft.change({ kind: "keeper" }, toChangeRequest(raw));
      if (typeof res === "string") {
        refused.push(`${raw.state}: ${res}`);
        continue;
      }
      acceptedTargets.push({
        state: target.state.ref,
        key: target.key,
        path: target.path,
      });
      accepted.push(res.note ? `${raw.state} (${res.note})` : raw.state);
    }

    for (const rawName of Array.isArray(input.happened) ? input.happened : []) {
      if (typeof rawName !== "string") {
        refused.push("happened: event name must be text");
        continue;
      }
      const trimmed = rawName.trim();
      if (!allowedTriggers.has(trimmed)) {
        refused.push(`happened "${rawName}": unknown event`);
        continue;
      }
      if (isCorrection && acceptedHappened.has(trimmed)) continue;
      acceptedHappened.add(trimmed);
      accepted.push(`happened ${trimmed}`);
    }

    if (refused.length === 0 || recordCalls >= 2) {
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
    const loopRes = await runAgentLoop({
      model,
      initialMessages: buildKeeperMessages(
        state,
        storyDraft,
        story,
        publicTriggers,
      ),
      getTools: () => [RECORD_TOOL],
      getToolChoice: () => (!hasValidRecord ? { tool: "record" } : "auto"),
      maxSteps: KEEPER_MAX_STEPS,
      budget,
      signal,
      runTool,
      shouldStop: () => done,
    });
    problems.push(...loopRes.problems);
  } catch (err) {
    problems.push({
      level: "error",
      message: `Keeper failed on turn ${story.turn}: ${errorMessage(err)}`,
    });
  }

  if (hasValidRecord) {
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
