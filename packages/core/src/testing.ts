/** Helpers for tests of this package and of packages built on it. */
import {
  StaleGameError,
  type GameStore,
  type LogEntry,
  type Model,
  type ModelReply,
  type ModelRequest,
} from "./types.js";

/** In-memory GameStore with atomic revision checks; revisions are never reused. */
export function memoryStore(): GameStore {
  const logs = new Map<string, { revision: string; entries: LogEntry[] }>();
  let revCounter = 0;

  return {
    async read(game) {
      const record = logs.get(game);
      return record
        ? { revision: record.revision, entries: [...record.entries] }
        : { revision: "0", entries: [] };
    },

    async append(game, revision, newEntries) {
      const cur = logs.get(game) ?? { revision: "0", entries: [] };
      if (cur.revision !== revision) throw new StaleGameError();
      const start = (cur.entries.at(-1)?.seq ?? 0) + 1;
      for (let i = 0; i < newEntries.length; i++) {
        if (newEntries[i]!.seq !== start + i) {
          throw new Error(
            `Invalid log sequence: expected ${start + i}, got ${newEntries[i]!.seq}`,
          );
        }
      }
      const next = String(++revCounter);
      logs.set(game, {
        revision: next,
        entries: [...cur.entries, ...newEntries],
      });
      return next;
    },

    async truncate(game, revision, seq) {
      const cur = logs.get(game) ?? { revision: "0", entries: [] };
      if (cur.revision !== revision) throw new StaleGameError();
      const next = String(++revCounter);
      logs.set(game, {
        revision: next,
        entries: cur.entries.filter((e) => e.seq <= seq),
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
  readonly requests: readonly ModelRequest[];
  readonly remaining: number;
  assertDone(): void;
}

function normalizeReply(
  raw: ScriptedStepResult,
  stepIndex: number,
): ModelReply {
  if (typeof raw === "string") return { text: raw, toolCalls: [] };
  return {
    text: raw.text ?? "",
    toolCalls: (raw.toolCalls ?? []).map((call, i) => ({
      id: call.id ?? `call-${stepIndex + 1}-${i + 1}`,
      name: call.name,
      input: call.input,
    })),
    continuation: raw.continuation,
    usage: raw.usage,
  };
}

/** Deterministic Model that replays scripted replies, records requests, and fails loudly when empty. */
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
      throw new Error(
        `scriptedModel ran out of replies after ${queue.length} step(s): ${lastUser?.text.slice(0, 120) ?? "(no user message)"}`,
      );
    }
    const idx = cursor++;
    const step = queue[idx]!;
    if (typeof step === "function")
      return normalizeReply(await step(request, idx), idx);
    if (request.signal.aborted) {
      throw request.signal.reason instanceof Error
        ? request.signal.reason
        : new Error("Aborted");
    }
    return normalizeReply(step, idx);
  }) as ScriptedModel;

  return Object.assign(model, {
    get requests() {
      return requests;
    },
    get remaining() {
      return Math.max(0, queue.length - cursor);
    },
    assertDone() {
      if (cursor < queue.length) {
        throw new Error(
          `scriptedModel expected all ${queue.length} step(s) to be used, but ${queue.length - cursor} remained`,
        );
      }
    },
  });
}
