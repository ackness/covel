/**
 * Traffic wrapper for `covel trial`: enforces the shared --max-calls hard cap,
 * captures model calls, tool outputs, token usage, and derives per-turn metrics
 * including refused changes from model traffic + the game log.
 */
import type {
  Actor,
  AppliedChange,
  LogEntry,
  Model,
  ModelReply,
  ModelRequest,
} from "@covel/core";

export interface TurnToolTrace {
  readonly role: "host" | "keeper";
  readonly name: string;
  readonly input: unknown;
  readonly result?: string;
}

export interface TurnChangeTrace {
  readonly by: Actor;
  readonly change: AppliedChange;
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
  readonly changes: readonly TurnChangeTrace[];
  readonly refusedChanges: number;
  readonly keeperFailed: boolean;
  readonly abilityRan: boolean;
}

export interface GameMetrics {
  readonly arm: string;
  readonly run: number;
  readonly complete: boolean;
  readonly stoppedByMaxCalls?: boolean;
  readonly error?: string;
  readonly turns: readonly TurnRecord[];
}

export interface CallCounter {
  count: number;
  readonly max: number;
  stopped: boolean;
}

export class MaxCallsError extends Error {
  constructor(limit: number) {
    super(`Reached --max-calls limit (${limit})`);
    this.name = "MaxCallsError";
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

export function wrapTrialModel(params: {
  readonly role: "host" | "keeper";
  readonly inner: Model;
  readonly counter: CallCounter;
  readonly calls: RecordedCall[];
  readonly getTurn: () => number;
  readonly onCapped: () => void;
}): Model {
  const { role, inner, counter, calls, getTurn, onCapped } = params;
  const pendingById = new Map<string, RecordedCall["toolCalls"][number]>();
  return async (req: ModelRequest): Promise<ModelReply> => {
    // Backfill tool results sent back to the model on follow-up requests.
    for (const m of req.messages) {
      if (m.role !== "tool") continue;
      const prev = pendingById.get(m.callId);
      if (prev && prev.result === undefined) prev.result = m.text;
    }
    if (counter.count >= counter.max) {
      counter.stopped = true;
      onCapped();
      throw new MaxCallsError(counter.max);
    }
    counter.count += 1;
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
    for (const tc of recorded.toolCalls) pendingById.set(tc.id, tc);
    calls.push(recorded);
    return reply;
  };
}

export function buildTurnRecord(params: {
  readonly turn: number;
  readonly playerLine?: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly story: string;
  readonly storyMs: number;
  readonly settledMs: number;
  readonly turnCalls: readonly RecordedCall[];
  readonly entries: readonly LogEntry[];
  readonly settledOk: boolean;
}): TurnRecord {
  const { turn, turnCalls, entries } = params;
  const turnEntries = entries.filter((e) => e.turn === turn);
  const changes: TurnChangeTrace[] = turnEntries.flatMap((e) =>
    e.event.type === "change"
      ? [{ by: e.event.by, change: e.event.change }]
      : [],
  );

  const toolCalls: TurnToolTrace[] = [];
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  for (const c of turnCalls) {
    if (c.usage) {
      inputTokens += c.usage.input;
      cachedInputTokens += c.usage.cachedInput ?? 0;
      outputTokens += c.usage.output;
    }
    for (const tc of c.toolCalls) {
      toolCalls.push({
        role: c.role,
        name: tc.name,
        input: tc.input,
        ...(tc.result !== undefined ? { result: tc.result } : {}),
      });
    }
  }

  const keeperLogged = changes.filter((c) => c.by.kind === "keeper").length;
  const hasKept = turnEntries.some(
    (e) => e.event.type === "kept" && e.event.turn === turn,
  );
  return {
    turn,
    ...(params.playerLine !== undefined
      ? { playerLine: params.playerLine }
      : {}),
    ok: params.ok,
    ...(params.error !== undefined ? { error: params.error } : {}),
    story: params.story,
    storyMs: params.storyMs,
    settledMs: params.settledMs,
    modelCalls: turnCalls.length,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    toolCalls,
    changes,
    refusedChanges: countRefusedChanges(toolCalls, keeperLogged),
    keeperFailed: params.ok && (!hasKept || !params.settledOk),
    abilityRan: turnEntries.some((e) => e.event.type === "call"),
  };
}

function countRefusedChanges(
  toolCalls: readonly TurnToolTrace[],
  keeperLoggedChanges: number,
): number {
  let refused = 0;
  const recordCalls: TurnToolTrace[] = [];
  for (const tc of toolCalls) {
    if (tc.role === "host" && tc.name === "change" && tc.result) {
      refused += tc.result
        .split("\n")
        .filter((l) => /^Refused\b/.test(l.trim())).length;
    } else if (tc.role === "keeper" && tc.name === "record") {
      recordCalls.push(tc);
    }
  }

  let earlierAccepted = 0;
  for (let i = 0; i < recordCalls.length; i++) {
    const tc = recordCalls[i]!;
    if (tc.result) {
      const m = tc.result.match(/Refused:\n((?:- .*(?:\n|$))*)/);
      if (m) {
        refused += m[1]!
          .split("\n")
          .filter(
            (l) =>
              l.startsWith("- ") &&
              !l.startsWith("- character") &&
              !l.startsWith("- happened"),
          ).length;
      }
      const acc = tc.result.match(/^Accepted \(already recorded\): (.+)\.$/m);
      if (acc) {
        earlierAccepted += acc[1]!
          .split(",")
          .map((s) => s.trim())
          .filter(
            (s) =>
              s && !s.startsWith("character ") && !s.startsWith("happened "),
          ).length;
      }
    } else if (i === recordCalls.length - 1 && recordCalls.length >= 2) {
      // Final correction round ends without a follow-up tool message;
      // any newly requested changes missing from the log were refused.
      const changes = (tc.input as Record<string, unknown> | null)?.changes;
      const requested = Array.isArray(changes) ? changes.length : 0;
      const newlyLogged = Math.max(0, keeperLoggedChanges - earlierAccepted);
      if (requested > newlyLogged) refused += requested - newlyLogged;
    }
  }
  return refused;
}
