/** Helpers for tests of this package and of packages built on it. */
export { memoryStore, silentJudge } from "./memory-store.js";
import type {
  DecisionModel,
  DecisionReply,
  DecisionRequest,
  Model,
  ModelReply,
  ModelRequest,
} from "./types.js";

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

const toReply = (raw: ScriptedStepResult, idx: number): ModelReply =>
  typeof raw === "string"
    ? { text: raw, toolCalls: [] }
    : {
        text: raw.text ?? "",
        toolCalls: (raw.toolCalls ?? []).map((c, i) => ({
          id: c.id ?? `call-${idx + 1}-${i + 1}`,
          name: c.name,
          input: c.input,
        })),
        continuation: raw.continuation,
        usage: raw.usage,
      };

/** Deterministic Model that replays scripted replies, records requests, and fails loudly when empty. */
export function scriptedModel(steps: readonly ScriptedStep[]): ScriptedModel {
  const queue = [...steps];
  const requests: ModelRequest[] = [];
  let cursor = 0;

  const model = (async (req: ModelRequest): Promise<ModelReply> => {
    requests.push(req);
    if (cursor >= queue.length) {
      const last = [...req.messages].reverse().find((m) => m.role === "user");
      throw new Error(
        `scriptedModel ran out of replies after ${queue.length} step(s): ${last?.text.slice(0, 120) ?? "(no user message)"}`,
      );
    }
    const idx = cursor++;
    const step = queue[idx]!;
    if (typeof step === "function") return toReply(await step(req, idx), idx);
    if (req.signal.aborted) {
      throw req.signal.reason instanceof Error
        ? req.signal.reason
        : new Error("Aborted");
    }
    return toReply(step, idx);
  }) as ScriptedModel;

  Object.defineProperties(model, {
    requests: { get: () => requests, enumerable: true },
    remaining: {
      get: () => Math.max(0, queue.length - cursor),
      enumerable: true,
    },
    assertDone: {
      value() {
        if (cursor < queue.length) {
          throw new Error(
            `scriptedModel expected all ${queue.length} step(s) to be used, but ${queue.length - cursor} remained`,
          );
        }
      },
      enumerable: true,
    },
  });
  return model;
}

export type ScriptedDecisionStep =
  | DecisionReply
  | ((
      request: DecisionRequest,
      index: number,
    ) => DecisionReply | Promise<DecisionReply>);

export interface ScriptedDecisionModel extends DecisionModel {
  readonly requests: readonly DecisionRequest[];
  assertDone(): void;
}

/** Deterministic DecisionModel that replays scripted replies and records requests. */
export function scriptedDecisionModel(
  steps: readonly ScriptedDecisionStep[],
  threshold?: number,
): ScriptedDecisionModel {
  const queue = [...steps];
  const requests: DecisionRequest[] = [];
  let cursor = 0;

  return {
    ...(threshold !== undefined ? { threshold } : {}),
    get requests() {
      return requests;
    },
    assertDone() {
      if (cursor < queue.length) {
        throw new Error(
          `scriptedDecisionModel expected all ${queue.length} step(s) to be used, but ${queue.length - cursor} remained`,
        );
      }
    },
    async decide(req: DecisionRequest): Promise<DecisionReply> {
      requests.push(req);
      if (cursor >= queue.length) {
        throw new Error(
          `scriptedDecisionModel ran out of replies after ${queue.length} step(s)`,
        );
      }
      const idx = cursor++;
      const step = queue[idx]!;
      if (typeof step === "function") return step(req, idx);
      if (req.signal.aborted) {
        throw req.signal.reason instanceof Error
          ? req.signal.reason
          : new Error("Aborted");
      }
      return step;
    },
  };
}
