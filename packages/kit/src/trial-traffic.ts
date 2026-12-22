/**
 * Traffic wrapper for `covel trial`: enforces the shared --max-calls hard cap
 * (backed by calls.log), captures model calls, tool outputs, token usage, and
 * derives per-turn records from model traffic plus the game log.
 */
import type {
  Actor,
  AppliedChange,
  Item,
  Json,
  LogEntry,
  Model,
  ModelReply,
  ModelRequest,
} from "@covel/core";

const KERNEL_TOOLS = new Set([
  "look",
  "change",
  "create",
  "plan",
  "happened",
  "record",
]);

export interface TurnToolTrace {
  readonly role: "host" | "keeper";
  readonly name: string;
  readonly input: unknown;
  readonly result?: string;
  readonly isAbility?: boolean;
}

export interface TurnChangeTrace {
  readonly by: Actor;
  readonly change: AppliedChange;
}

export interface TurnCreatedTrace {
  readonly by: Actor;
  readonly type: Item["type"];
  readonly ref: string;
  readonly name: string;
  readonly text: string;
}

export interface TurnKeptTrace {
  readonly turn: number;
  readonly summary: string;
}

export interface TurnAbilityCallTrace {
  readonly by: Actor;
  readonly ability: string;
  readonly input: Json;
  readonly output: Json;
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
  readonly created: readonly TurnCreatedTrace[];
  readonly triggersFired: readonly string[];
  readonly keeperSummaries: readonly TurnKeptTrace[];
  readonly extraAbilityCalls: readonly TurnAbilityCallTrace[];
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

export interface CallMeta {
  readonly arm: string;
  readonly run: number;
  readonly role: "host" | "keeper";
  readonly turn: number;
}

export interface CallCounter {
  count: number;
  readonly max: number;
  stopped: boolean;
  take(meta: CallMeta): void;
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

export interface WrappedRoleModel {
  readonly model: Model;
  /** Pass to modelFromSlot/modelFromGateway so fallback retries hit the cap too. */
  readonly onRequest: () => void;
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
  readonly onCapped: () => void;
}): WrappedRoleModel {
  const {
    arm,
    run,
    role,
    inner,
    counter,
    calls,
    getTurn,
    onRequestTaken,
    onCapped,
  } = params;
  const pendingById = new Map<string, RecordedCall["toolCalls"][number]>();
  let sawFirstProviderRequest = false;

  const take = (): void => {
    try {
      counter.take({ arm, run, role, turn: getTurn() });
      onRequestTaken();
    } catch (err) {
      if (err instanceof MaxCallsError) onCapped();
      throw err;
    }
  };

  // First provider request is already reserved by model() below; any extra
  // request (such as a forced-tool fallback retry) charges another call here.
  const onRequest = (): void => {
    if (!sawFirstProviderRequest) {
      sawFirstProviderRequest = true;
      return;
    }
    take();
  };

  const model: Model = async (req: ModelRequest): Promise<ModelReply> => {
    for (const m of req.messages) {
      if (m.role !== "tool") continue;
      const prev = pendingById.get(m.callId);
      if (prev && prev.result === undefined) prev.result = m.text;
    }
    sawFirstProviderRequest = false;
    take();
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

  return { model, onRequest };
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
  readonly settledOk: boolean;
}): TurnRecord {
  const { turn, turnCalls, entries } = params;
  // A failed attempt writes no turn entries; avoid attributing a prior turn's log.
  const turnEntries = params.ok ? entries.filter((e) => e.turn === turn) : [];

  const changes: TurnChangeTrace[] = [];
  const created: TurnCreatedTrace[] = [];
  const triggersFired: string[] = [];
  const keeperSummaries: TurnKeptTrace[] = [];
  const extraAbilityCalls: TurnAbilityCallTrace[] = [];
  let abilityRan = false;

  for (const e of turnEntries) {
    const ev = e.event;
    if (ev.type === "change") {
      changes.push({ by: ev.by, change: ev.change });
    } else if (ev.type === "create") {
      created.push({
        by: ev.by,
        type: ev.item.type,
        ref: ev.item.ref,
        name: ev.item.name,
        text: ev.item.text,
      });
    } else if (ev.type === "trigger" && ev.status === "fired") {
      triggersFired.push(ev.trigger);
    } else if (ev.type === "kept") {
      keeperSummaries.push({ turn: ev.turn, summary: ev.summary });
    } else if (ev.type === "call") {
      abilityRan = true;
      if (ev.by.kind !== "host") {
        extraAbilityCalls.push({
          by: ev.by,
          ability: ev.ability,
          input: ev.input,
          output: ev.output,
        });
      }
    }
  }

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

  const hasKept = keeperSummaries.some((k) => k.turn === turn);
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
    modelCalls: params.requestCount,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    toolCalls,
    changes,
    created,
    triggersFired,
    keeperSummaries,
    extraAbilityCalls,
    refusedChanges: countRefusedChanges(toolCalls),
    keeperFailed: params.ok && (!hasKept || !params.settledOk),
    abilityRan,
  };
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
              !l.startsWith("- character") &&
              !l.startsWith("- happened"),
          ).length;
      }
    }
  }
  return refused;
}
