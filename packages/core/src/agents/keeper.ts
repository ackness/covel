/**
 * Keeper agent execution for ONE uncovered story at a time.
 * - Never sees secrets, byCode states, or change reasons.
 * - Refuses any change overlapping a non-keeper change in story.turn or later.
 * - Unknown and hidden names return the exact same error with no candidates.
 * - Allows one correction round where only new entries count and a second
 *   summary replaces the first. Accepted changes and `kept` are stored together,
 *   even if the correction round fails or times out.
 */
import {
  buildKeeperMessages,
  getWatchablePublicTriggers,
} from "../context/index.js";
import type { CoreDeps } from "../deps.js";
import {
  pathsOverlap,
  type Draft,
  type GameState,
  type StoryTurn,
} from "../state/index.js";
import type {
  AppliedChange,
  ChangeRequest,
  CharacterItem,
  Model,
  ModelTool,
  ModelToolCall,
  Problem,
} from "../types.js";
import { isRecord, toJson } from "../values.js";
import type { TurnBudget } from "./budget.js";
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
      changes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            state: { type: "string" },
            set: {},
            add: { type: "number" },
            push: {},
            remove: {},
            why: { type: "string" },
          },
          required: ["state", "why"],
        },
      },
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
    if (turn < storyTurn) continue;
    for (const rec of list) {
      if (rec.by.kind !== "keeper") blocked.push(rec.change);
    }
  }
  for (const event of settleDraft.events) {
    if (event.type === "change" && event.by.kind !== "keeper") {
      blocked.push(event.change);
    }
  }
  return blocked;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runKeeperForStory(
  options: KeeperStoryOptions,
): Promise<KeeperStoryResult> {
  const { state, settleDraft, story, model, deps, budget, signal } = options;
  const publicTriggers = getWatchablePublicTriggers(settleDraft);
  const allowedTriggers = new Set(publicTriggers.map((t) => t.ref));
  const blockedChanges = collectBlockedChanges(state, settleDraft, story.turn);

  const storyDraft = settleDraft.fork();
  const initialMessages = buildKeeperMessages(
    state,
    storyDraft,
    story,
    publicTriggers,
  );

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
  const acceptedCharKeys = new Set<string>();

  const runTool = (call: ModelToolCall): LoopToolResult => {
    if (call.name !== "record") {
      return { text: `Error: unknown tool "${call.name}".` };
    }
    const clean = toJson(call.input);
    if (!clean.ok || !isRecord(clean.value)) {
      return { text: "Error: record input must be an object." };
    }
    const input = clean.value;

    const rawSummary = typeof input.summary === "string" ? input.summary.trim() : "";
    if (!hasValidRecord && !rawSummary) {
      return { text: "Error: record requires a non-empty summary." };
    }
    if (input.changes !== undefined && !Array.isArray(input.changes)) {
      return { text: "Error: changes must be a list." };
    }
    if (input.characters !== undefined && !Array.isArray(input.characters)) {
      return { text: "Error: characters must be a list." };
    }
    if (input.happened !== undefined && !Array.isArray(input.happened)) {
      return { text: "Error: happened must be a list." };
    }

    const isCorrection = hasValidRecord;
    recordCalls++;
    hasValidRecord = true;
    if (rawSummary) summary = rawSummary;

    const acceptedLines: string[] = [];
    const refusedLines: string[] = [];

    // 1. Characters first so changes in the same record can reference them.
    const characters = Array.isArray(input.characters) ? input.characters : [];
    for (const rawChar of characters) {
      if (!isRecord(rawChar) || typeof rawChar.name !== "string" || !rawChar.name.trim()) {
        refusedLines.push("character: needs a non-empty name");
        continue;
      }
      const normName = rawChar.name.trim().toLowerCase();
      if (isCorrection && acceptedCharKeys.has(normName)) continue;

      const existingPublic = storyDraft
        .allItems()
        .filter(
          (i): i is CharacterItem => i.type === "character" && !i.secret,
        )
        .find(
          (c) =>
            c.name.trim().toLowerCase() === normName ||
            (typeof rawChar.id === "string" && c.id === rawChar.id.trim()),
        );
      if (existingPublic) {
        refusedLines.push(
          `character "${rawChar.name}": already exists as ${existingPublic.ref}`,
        );
        continue;
      }

      const created = deps.parseCreated(
        { ...rawChar, type: "character", secret: false },
        (ref) => storyDraft.hasItem(ref),
      );
      if (!created.ok) {
        refusedLines.push(`character "${rawChar.name}": ${created.reason}`);
        continue;
      }
      storyDraft.create({ kind: "keeper" }, created.item);
      acceptedCharKeys.add(normName);
      acceptedLines.push(`character ${created.item.ref}`);
    }

    // 2. Changes
    const changes = Array.isArray(input.changes) ? input.changes : [];
    for (const rawChange of changes) {
      if (!isRecord(rawChange) || typeof rawChange.state !== "string") {
        refusedLines.push("change: needs a state name");
        continue;
      }
      const targetRes = storyDraft.resolveChangeTarget(
        { kind: "keeper" },
        rawChange.state,
      );
      if (!targetRes.ok) {
        refusedLines.push(`${rawChange.state}: ${targetRes.reason}`);
        continue;
      }
      const { target } = targetRes;

      // In correction round, ignore re-sent entries already accepted in round 1.
      if (
        isCorrection &&
        acceptedTargets.some(
          (prev) =>
            prev.state === target.state.ref &&
            prev.key === target.key &&
            pathsOverlap(prev.path, target.path),
        )
      ) {
        continue;
      }

      // Refuse any state/character/overlapping path changed by non-keeper in story.turn or later.
      const blocked = blockedChanges.some(
        (bc) =>
          bc.state === target.state.ref &&
          bc.key === target.key &&
          pathsOverlap(bc.path, target.path),
      );
      if (blocked) {
        refusedLines.push(
          `${rawChange.state}: already recorded by another actor; do not record it again`,
        );
        continue;
      }

      const req: ChangeRequest = {
        state: rawChange.state,
        ...(rawChange.set !== undefined ? { set: rawChange.set } : {}),
        ...(typeof rawChange.add === "number" ? { add: rawChange.add } : {}),
        ...(rawChange.push !== undefined ? { push: rawChange.push } : {}),
        ...(rawChange.remove !== undefined ? { remove: rawChange.remove } : {}),
        why: typeof rawChange.why === "string" ? rawChange.why : "",
      };
      const res = storyDraft.change({ kind: "keeper" }, req);
      if (!res.ok) {
        refusedLines.push(`${rawChange.state}: ${res.reason}`);
        continue;
      }
      acceptedTargets.push({
        state: target.state.ref,
        ...(target.key ? { key: target.key } : {}),
        path: target.path,
      });
      const note = res.note ? ` (${res.note})` : "";
      acceptedLines.push(`${rawChange.state}${note}`);
    }

    // 3. Happened: only exact names from the "Did this happen?" list given in this request.
    const happened = Array.isArray(input.happened) ? input.happened : [];
    for (const rawName of happened) {
      if (typeof rawName !== "string") {
        refusedLines.push("happened: event name must be text");
        continue;
      }
      const trimmed = rawName.trim();
      if (!allowedTriggers.has(trimmed)) {
        refusedLines.push(`happened "${rawName}": unknown event`);
        continue;
      }
      if (isCorrection && acceptedHappened.has(trimmed)) continue;
      acceptedHappened.add(trimmed);
      acceptedLines.push(`happened ${trimmed}`);
    }

    if (refusedLines.length === 0 || recordCalls >= 2) {
      done = true;
      return {
        text:
          acceptedLines.length > 0
            ? `Recorded: ${acceptedLines.join(", ")}.`
            : "Recorded.",
      };
    }

    return {
      text: [
        acceptedLines.length > 0
          ? `Accepted (already recorded): ${acceptedLines.join(", ")}.`
          : "Nothing accepted yet.",
        "Refused:",
        ...refusedLines.map((line) => `- ${line}`),
        "Call record once more with only the corrected entries (or leave them out).",
      ].join("\n"),
    };
  };

  const problems: Problem[] = [];
  try {
    const loopRes = await runAgentLoop({
      model,
      initialMessages,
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
      code: "keeper-error",
      message: `Keeper failed on turn ${story.turn}: ${errorMessage(err)}`,
    });
  }

  // Accepted entries and kept are stored together, even if the correction round failed/timed out.
  if (hasValidRecord) {
    storyDraft.recordKept(story.turn, summary);
    settleDraft.absorb(storyDraft);
    return { ok: true, happened: acceptedHappened, problems };
  }

  if (problems.length === 0) {
    problems.push({
      level: "error",
      code: "keeper-error",
      message: `Keeper did not call record for turn ${story.turn}`,
    });
  }
  return { ok: false, happened: new Set(), problems };
}
