/** Helpers for tests of this package and of packages built on it. */
import {
  StaleGameError,
  type GameStore,
  type LogEntry,
  type Model,
  type ModelReply,
  type ModelRequest,
  type ModelToolCall,
} from "./types.js";

/**
 * In-memory GameStore with atomic revision-checked append and truncate.
 * Revisions are monotonic and never reused, even after truncate.
 */
export function memoryStore(): GameStore {
  const logs = new Map<string, { revision: string; entries: LogEntry[] }>();
  let nextRevision = 0;

  return {
    async read(game) {
      const record = logs.get(game);
      if (!record) return { revision: "0", entries: [] };
      return { revision: record.revision, entries: [...record.entries] };
    },

    async append(game, revision, newEntries) {
      const current = logs.get(game) ?? { revision: "0", entries: [] };
      if (current.revision !== revision) throw new StaleGameError();

      const expectedStart = (current.entries.at(-1)?.seq ?? 0) + 1;
      for (let i = 0; i < newEntries.length; i++) {
        if (newEntries[i]!.seq !== expectedStart + i) {
          throw new Error(
            `Invalid log sequence: expected ${expectedStart + i}, got ${newEntries[i]!.seq}`,
          );
        }
      }

      const next = String(++nextRevision);
      logs.set(game, {
        revision: next,
        entries: [...current.entries, ...newEntries],
      });
      return next;
    },

    async truncate(game, revision, seq) {
      const current = logs.get(game) ?? { revision: "0", entries: [] };
      if (current.revision !== revision) throw new StaleGameError();

      const next = String(++nextRevision);
      logs.set(game, {
        revision: next,
        entries: current.entries.filter((entry) => entry.seq <= seq),
      });
      return next;
    },
  };
}

export interface ScriptedToolCall {
  readonly id?: string;
  readonly name: string;
  readonly input: unknown;
}

export interface ScriptedReply {
  readonly text?: string;
  readonly toolCalls?: readonly ScriptedToolCall[];
  readonly continuation?: unknown;
  readonly usage?: ModelReply["usage"];
}

export type ScriptedStepResult = string | ScriptedReply;

export type ScriptedStep =
  | ScriptedStepResult
  | ((
      request: ModelRequest,
      index: number,
    ) => ScriptedStepResult | Promise<ScriptedStepResult>);

export interface ScriptedModel extends Model {
  /** Every request received so far, in order. */
  readonly requests: readonly ModelRequest[];
  /** Number of scripted replies not yet consumed. */
  readonly remaining: number;
  /** Throws when any scripted step was not consumed. */
  assertDone(): void;
}

function normalizeReply(
  raw: ScriptedStepResult,
  stepIndex: number,
): ModelReply {
  if (typeof raw === "string") {
    return { text: raw, toolCalls: [] };
  }
  const toolCalls: ModelToolCall[] = (raw.toolCalls ?? []).map((call, i) => ({
    id: call.id ?? `call-${stepIndex + 1}-${i + 1}`,
    name: call.name,
    input: call.input,
  }));
  return {
    text: raw.text ?? "",
    toolCalls,
    ...(raw.continuation !== undefined
      ? { continuation: raw.continuation }
      : {}),
    ...(raw.usage !== undefined ? { usage: raw.usage } : {}),
  };
}

/**
 * Deterministic Model for tests: answers from a script of replies or functions
 * of the request, records every request, and fails loudly when the script runs out.
 */
export function scriptedModel(steps: readonly ScriptedStep[]): ScriptedModel {
  const queue = [...steps];
  const requests: ModelRequest[] = [];
  let cursor = 0;

  const model = (async (request: ModelRequest): Promise<ModelReply> => {
    requests.push(request);
    if (cursor >= queue.length) {
      const lastUser = [...request.messages]
        .reverse()
        .find((m) => m.role === "user");
      const preview = lastUser ? lastUser.text.slice(0, 120) : "(no user message)";
      throw new Error(
        `scriptedModel ran out of replies after ${queue.length} step(s). Unexpected request: ${preview}`,
      );
    }
    const stepIndex = cursor++;
    const step = queue[stepIndex]!;
    if (typeof step === "function") {
      const result = await step(request, stepIndex);
      return normalizeReply(result, stepIndex);
    }
    if (request.signal.aborted) {
      throw request.signal.reason instanceof Error
        ? request.signal.reason
        : new Error("Aborted");
    }
    return normalizeReply(step, stepIndex);
  }) as ScriptedModel;

  Object.defineProperties(model, {
    requests: {
      get: () => requests,
      enumerable: true,
    },
    remaining: {
      get: () => Math.max(0, queue.length - cursor),
      enumerable: true,
    },
    assertDone: {
      value: () => {
        const left = queue.length - cursor;
        if (left > 0) {
          throw new Error(
            `scriptedModel expected all ${queue.length} step(s) to be used, but ${left} remained`,
          );
        }
      },
      enumerable: true,
    },
  });

  return model;
}
