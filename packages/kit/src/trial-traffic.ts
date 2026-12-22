/**
 * Traffic wrapper for `covel trial`: counts provider requests in `onRequest`
 * only, notices fatal provider status codes (401/402/403/429) to stop the
 * whole trial, matches tool results strictly to the preceding assistant reply,
 * and attributes log records per story via recordsByStory().
 */
import type {
  Actor,
  DecisionModel,
  DecisionReply,
  DecisionRequest,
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
  "verdict",
  "record",
]);
const FATAL_STATUSES = new Set([401, 402, 403, 429]);

export type TrafficRole = "host" | "keeper" | "judge";

export interface TurnToolTrace {
  readonly role: TrafficRole;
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
  readonly judgeCalls: number;
  readonly judgeMs: number;
  readonly judgeCaught: number;
  readonly judgeUnsure: number;
  readonly judgeHeldDenied: number;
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
  readonly role: TrafficRole;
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
  readonly role: TrafficRole;
  readonly turn: number;
  readonly toolCalls: {
    readonly id: string;
    readonly name: string;
    readonly input: unknown;
    result?: string;
  }[];
  readonly usage?: ModelReply["usage"];
  readonly durationMs?: number;
}

interface WrapperBaseParams {
  readonly arm: string;
  readonly run: number;
  readonly role: TrafficRole;
  readonly counter: CallCounter;
  readonly calls: RecordedCall[];
  readonly getTurn: () => number;
  readonly onRequestTaken: () => void;
  readonly onStopped: (reason: string) => void;
}

function makeOnRequest(params: WrapperBaseParams): () => void {
  return () => {
    try {
      params.counter.take({
        arm: params.arm,
        run: params.run,
        role: params.role,
        turn: params.getTurn(),
      });
      params.onRequestTaken();
    } catch (err) {
      if (err instanceof TrialStoppedError) params.onStopped(err.reason);
      throw err;
    }
  };
}

function noteFatalStatus(err: unknown, params: WrapperBaseParams): void {
  const status = (err as { statusCode?: number } | null)?.statusCode;
  if (status !== undefined && FATAL_STATUSES.has(status)) {
    const reason = `the provider refused with ${status}`;
    params.counter.stop(reason);
    params.onStopped(reason);
  }
}

export function createRoleWrapper(
  params: WrapperBaseParams & { readonly inner: Model },
): { readonly model: Model; readonly onRequest: () => void } {
  const { role, inner, calls, getTurn } = params;
  const onRequest = makeOnRequest(params);
  let lastCalls: RecordedCall["toolCalls"] = [];

  const model: Model = async (req: ModelRequest): Promise<ModelReply> => {
    // Match tool results only from messages after the last assistant turn so
    // repeated call IDs never collide and interleaved ctx.ask calls keep lastCalls.
    if (lastCalls.length > 0 && matchToolResults(req.messages, lastCalls)) {
      lastCalls = [];
    }
    const t0 = Date.now();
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
        durationMs: Date.now() - t0,
      };
      if (recorded.toolCalls.length > 0) lastCalls = recorded.toolCalls;
      calls.push(recorded);
      return reply;
    } catch (err) {
      noteFatalStatus(err, params);
      throw err;
    }
  };

  return { model, onRequest };
}

/** Wraps either a text Model or a DecisionModel judge using the shared traffic hooks. */
export function createJudgeWrapper(
  params: Omit<WrapperBaseParams, "role"> & {
    readonly inner: Model | DecisionModel;
  },
): {
  readonly judge: Model | DecisionModel;
  readonly onRequest: () => void;
} {
  const full = { ...params, role: "judge" as const };
  if (typeof params.inner === "function") {
    const wrapped = createRoleWrapper({ ...full, inner: params.inner });
    return { judge: wrapped.model, onRequest: wrapped.onRequest };
  }
  const decisionInner = params.inner;
  const onRequest = makeOnRequest(full);
  const judge: DecisionModel = {
    ...(decisionInner.threshold !== undefined
      ? { threshold: decisionInner.threshold }
      : {}),
    async decide(req: DecisionRequest): Promise<DecisionReply> {
      const t0 = Date.now();
      try {
        const reply = await decisionInner.decide(req);
        params.calls.push({
          role: "judge",
          turn: params.getTurn(),
          toolCalls: [],
          usage: reply.usage,
          durationMs: Date.now() - t0,
        });
        return reply;
      } catch (err) {
        noteFatalStatus(err, full);
        throw err;
      }
    },
  };
  return { judge, onRequest };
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
  readonly judgeRequestCount: number;
  readonly turnCalls: readonly RecordedCall[];
  readonly settledProblems: readonly Problem[];
}): TurnRecord {
  const toolCalls: TurnToolTrace[] = [];
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let judgeMs = 0;
  for (const c of params.turnCalls) {
    if (c.role === "judge" && c.durationMs !== undefined) {
      judgeMs += c.durationMs;
    }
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
    judgeCalls: params.judgeRequestCount,
    judgeMs,
    judgeCaught: 0,
    judgeUnsure: 0,
    judgeHeldDenied: 0,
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
    keeperFailed: false,
    abilityRan: false,
  };
}

/** Populates each succeeded turn's log-backed records using recordsByStory(). */
export function attachStoryRecords(
  turns: readonly TurnRecord[],
  entries: readonly LogEntry[],
): TurnRecord[] {
  const byStory = recordsByStory(entries);
  const judgeStats = collectJudgeCountsByTurn(entries);
  return turns.map((t) => {
    const rec = t.ok ? byStory.get(t.turn) : undefined;
    if (!rec) return t.ok ? { ...t, keeperFailed: true } : t;
    const stats = judgeStats.get(t.turn);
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
      keeperFailed: rec.summary === undefined,
      abilityRan: rec.abilityRan,
      judgeCaught: stats?.caught ?? 0,
      judgeUnsure: stats?.unsure ?? 0,
      judgeHeldDenied: stats?.heldDenied ?? 0,
    };
  });
}

function collectJudgeCountsByTurn(
  entries: readonly LogEntry[],
): Map<number, { caught: number; unsure: number; heldDenied: number }> {
  const byTurn = new Map<
    number,
    { caught: number; unsure: number; heldDenied: number }
  >();
  const get = (turn: number) => {
    let row = byTurn.get(turn);
    if (!row) {
      row = { caught: 0, unsure: 0, heldDenied: 0 };
      byTurn.set(turn, row);
    }
    return row;
  };
  const heldByJudge = new Map<string, boolean>();
  for (const e of entries) {
    if (e.event.type !== "trigger") continue;
    const ev = e.event;
    if (ev.status === "held") {
      heldByJudge.set(ev.trigger, ev.basis?.by === "judge");
    } else if (ev.status === "dropped") {
      if (heldByJudge.get(ev.trigger) && ev.basis?.by === "host") {
        get(e.turn).heldDenied += 1;
      }
      heldByJudge.delete(ev.trigger);
    } else if (
      ev.status === "fired" ||
      ev.status === "missed" ||
      ev.status === "refused"
    ) {
      if (ev.basis?.by === "judge") get(e.turn).caught += 1;
      heldByJudge.delete(ev.trigger);
    } else if (ev.status === "unsure") {
      if (ev.basis?.by === "judge") get(e.turn).unsure += 1;
    }
  }
  return byTurn;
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
