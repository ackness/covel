/**
 * Traffic wrapper for `covel trial`: counts provider requests in `onRequest`
 * only, notices fatal provider status codes (401/402/403/429) to stop the
 * whole trial, matches tool results strictly to the preceding assistant reply,
 * and attributes log records per story via recordsByStory().
 */
import type {
  Actor,
  Item,
  LogEntry,
  Model,
  ModelMessage,
  ModelReply,
  ModelRequest,
  Problem,
} from "@covel/core";
import {
  recordsByStory,
  type StoryAbilityCall,
  type StoryChange,
  type StoryEnding,
  type StoryReveal,
  type StoryTrigger,
} from "./log-records.js";

const KERNEL_TOOLS = new Set([
  "look",
  "change",
  "give",
  "move",
  "create",
  "plan",
  "settle",
  "record",
]);
const FATAL_STATUSES = new Set([401, 402, 403, 429]);

export interface TurnToolTrace {
  readonly role: "host" | "keeper";
  readonly name: string;
  readonly input: unknown;
  readonly result?: string;
  readonly isAbility?: boolean;
}

export interface TurnCreatedTrace {
  readonly by: Actor;
  readonly type: Item["type"];
  readonly ref: string;
  readonly name: string;
  readonly text: string;
}

export interface TurnRecord {
  readonly turn: number;
  readonly playerLine?: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly story: string;
  readonly storyMs: number;
  readonly settledMs: number;
  readonly modelCalls: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly toolCalls: readonly TurnToolTrace[];
  readonly changes: readonly StoryChange[];
  readonly created: readonly TurnCreatedTrace[];
  readonly triggers: readonly StoryTrigger[];
  readonly triggersFired: readonly string[];
  readonly reveals: readonly StoryReveal[];
  readonly endings: readonly StoryEnding[];
  readonly keeperSummary?: string;
  readonly extraAbilityCalls: readonly StoryAbilityCall[];
  readonly problems: readonly string[];
  readonly refusedChanges: number;
  readonly keeperFailed: boolean;
  readonly abilityRan: boolean;
}

export interface GameMetrics {
  readonly arm: string;
  readonly run: number;
  readonly complete: boolean;
  readonly stopped?: string;
  readonly error?: string;
  readonly turns: readonly TurnRecord[];
}

export interface CallMeta {
  readonly arm: string;
  readonly run: number;
  readonly role: "host" | "keeper";
  readonly turn: number;
}

export interface CallCounter {
  count: number;
  readonly max: number;
  stopped?: string;
  stop(reason: string): void;
  take(meta: CallMeta): void;
}

export class TrialStoppedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "TrialStoppedError";
    this.reason = reason;
  }
}

export interface RecordedCall {
  readonly role: "host" | "keeper";
  readonly turn: number;
  readonly toolCalls: {
    readonly id: string;
    readonly name: string;
    readonly input: unknown;
    result?: string;
  }[];
  readonly usage?: ModelReply["usage"];
}

export function createRoleWrapper(params: {
  readonly arm: string;
  readonly run: number;
  readonly role: "host" | "keeper";
  readonly inner: Model;
  readonly counter: CallCounter;
  readonly calls: RecordedCall[];
  readonly getTurn: () => number;
  readonly onRequestTaken: () => void;
  readonly onStopped: (reason: string) => void;
}): { readonly model: Model; readonly onRequest: () => void } {
  const {
    arm,
    run,
    role,
    inner,
    counter,
    calls,
    getTurn,
    onRequestTaken,
    onStopped,
  } = params;
  let lastCalls: RecordedCall["toolCalls"] = [];

  const onRequest = (): void => {
    try {
      counter.take({ arm, run, role, turn: getTurn() });
      onRequestTaken();
    } catch (err) {
      if (err instanceof TrialStoppedError) onStopped(err.reason);
      throw err;
    }
  };

  const model: Model = async (req: ModelRequest): Promise<ModelReply> => {
    // Match tool results only from messages after the last assistant turn so
    // repeated call IDs never collide and interleaved ctx.ask calls keep lastCalls.
    if (lastCalls.length > 0 && matchToolResults(req.messages, lastCalls)) {
      lastCalls = [];
    }
    try {
      const reply = await inner(req);
      const recorded: RecordedCall = {
        role,
        turn: getTurn(),
        toolCalls: reply.toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.name,
          input: tc.input,
        })),
        usage: reply.usage,
      };
      if (recorded.toolCalls.length > 0) lastCalls = recorded.toolCalls;
      calls.push(recorded);
      return reply;
    } catch (err) {
      const status = (err as { statusCode?: number } | null)?.statusCode;
      if (status !== undefined && FATAL_STATUSES.has(status)) {
        const reason = `the provider refused with ${status}`;
        counter.stop(reason);
        onStopped(reason);
      }
      throw err;
    }
  };

  return { model, onRequest };
}

function matchToolResults(
  messages: readonly ModelMessage[],
  calls: RecordedCall["toolCalls"],
): boolean {
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  if (lastAssistant < 0) return false;
  const toolMsgs = messages
    .slice(lastAssistant + 1)
    .filter(
      (m): m is Extract<ModelMessage, { role: "tool" }> => m.role === "tool",
    );
  if (toolMsgs.length === 0) return false;
  let cursor = 0;
  for (const tc of calls) {
    for (let j = cursor; j < toolMsgs.length; j++) {
      if (toolMsgs[j]!.callId === tc.id) {
        tc.result = toolMsgs[j]!.text;
        cursor = j + 1;
        break;
      }
    }
  }
  return true;
}

export function buildTurnRecord(params: {
  readonly turn: number;
  readonly playerLine?: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly story: string;
  readonly storyMs: number;
  readonly settledMs: number;
  readonly requestCount: number;
  readonly turnCalls: readonly RecordedCall[];
  readonly entries: readonly LogEntry[];
  readonly settledProblems: readonly Problem[];
}): TurnRecord {
  const toolCalls: TurnToolTrace[] = [];
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  for (const c of params.turnCalls) {
    if (c.usage) {
      inputTokens += c.usage.input;
      cachedInputTokens += c.usage.cachedInput ?? 0;
      outputTokens += c.usage.output;
    }
    for (const tc of c.toolCalls) {
      const isAbility = c.role === "host" && !KERNEL_TOOLS.has(tc.name);
      toolCalls.push({
        role: c.role,
        name: tc.name,
        input: tc.input,
        ...(tc.result !== undefined ? { result: tc.result } : {}),
        ...(isAbility ? { isAbility: true } : {}),
      });
    }
  }
  const keptNow =
    params.ok &&
    params.entries.some(
      (e) => e.event.type === "kept" && e.event.turn === params.turn,
    );
  return {
    turn: params.turn,
    ...(params.playerLine !== undefined
      ? { playerLine: params.playerLine }
      : {}),
    ok: params.ok,
    ...(params.error !== undefined ? { error: params.error } : {}),
    story: params.story,
    storyMs: params.storyMs,
    settledMs: params.settledMs,
    modelCalls: params.requestCount,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    toolCalls,
    changes: [],
    created: [],
    triggers: [],
    triggersFired: [],
    reveals: [],
    endings: [],
    extraAbilityCalls: [],
    problems: params.settledProblems.map((p) => p.message),
    refusedChanges: countRefusedChanges(toolCalls),
    keeperFailed: params.ok && !keptNow,
    abilityRan: false,
  };
}

/** Populates each succeeded turn's log-backed records using recordsByStory(). */
export function attachStoryRecords(
  turns: readonly TurnRecord[],
  entries: readonly LogEntry[],
): TurnRecord[] {
  const byStory = recordsByStory(entries);
  return turns.map((t) => {
    const rec = t.ok ? byStory.get(t.turn) : undefined;
    if (!rec) return t;
    return {
      ...t,
      changes: rec.changes,
      created: rec.created.map(({ by, item }) => ({
        by,
        type: item.type,
        ref: item.ref,
        name: item.name,
        text: item.text,
      })),
      triggers: rec.triggers,
      triggersFired: rec.triggersFired,
      reveals: rec.reveals,
      endings: rec.endings,
      ...(rec.summary !== undefined ? { keeperSummary: rec.summary } : {}),
      extraAbilityCalls: rec.extraAbilityCalls,
      abilityRan: rec.abilityRan,
    };
  });
}

// Counts only refusals explicitly reported in tool results. A keeper refusal
// on its final correction round ends the loop with no follow-up tool message,
// so it is not counted here.
function countRefusedChanges(toolCalls: readonly TurnToolTrace[]): number {
  let refused = 0;
  for (const tc of toolCalls) {
    if (!tc.result) continue;
    if (tc.role === "host" && tc.name === "change") {
      refused += tc.result
        .split("\n")
        .filter((l) => /^Refused\b/.test(l.trim())).length;
    } else if (tc.role === "keeper" && tc.name === "record") {
      const m = tc.result.match(/Refused:\n((?:- .*(?:\n|$))*)/);
      if (m) {
        refused += m[1]!
          .split("\n")
          .filter(
            (l) =>
              l.startsWith("- ") &&
              !l.startsWith('- character "') &&
              !l.startsWith("- character:"),
          ).length;
      }
    }
  }
  return refused;
}
