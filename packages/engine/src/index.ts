import type { z } from "zod";
import {
  CovelError, createKernel, definePlugin, fail, storage,
  type Ctx, type Game, type Kernel, type Plugin, type Step, type Texts,
} from "#kernel";
import { decision, type DecisionAnswer, type DecisionQuestion } from "#contracts/decision";
import { model } from "#contracts/model";
import { createMemoryStorage, type StorageMemoryLimits } from "../../../plugins/storage-memory/index.ts";

export * from "#kernel";
export * from "../../../plugins/storage-memory/index.ts";

export type TextRequest = z.output<typeof model.methods.text.input>;
export type TextResult = z.output<typeof model.methods.text.output>;
export type DecisionRequest = Omit<z.output<typeof decision.methods.decide.input>, "questions"> & {
  id: string;
  question: DecisionQuestion;
};
export type HostDecision = Partial<Pick<TextResult, "model" | "usage">> & (
  | { refusal: true }
  | { refusal?: false; choice: string | number | boolean; confidence: number }
);

type Reply<T> = T | Promise<T>;
type Budget = typeof model.methods.contextBudget;
export type HostModelAdapter = {
  id?: string;
  supportsParallelText?: boolean;
  contextBudget?(request: z.output<Budget["input"]>, signal: AbortSignal): Reply<z.output<Budget["output"]>>;
  text(request: TextRequest, signal: AbortSignal, callbacks: Pick<Ctx, "preview" | "emit" | "language">): Reply<{ text: string } & Partial<TextResult>>;
  decide?(request: DecisionRequest, signal: AbortSignal): Reply<HostDecision>;
};

async function invoke<T>(signal: AbortSignal, call: () => Reply<T>): Promise<T> {
  signal.throwIfAborted();
  try {
    return await call();
  } catch (error) {
    if (signal.aborted || error instanceof CovelError || (error instanceof Error && error.name === "AbortError")) throw error;
    throw fail("unavailable", error instanceof Error ? error.message : String(error));
  }
}

function answer(question: DecisionQuestion, reply: HostDecision): DecisionAnswer {
  if (reply.refusal === true) return { type: "refusal" };
  const { choice, confidence } = reply;
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)
    throw fail("invalid_input", "Decision confidence must be between 0 and 1");
  if (question.type === "choice" && typeof choice === "string" && Object.hasOwn(question.criteria, choice))
    return { type: "choice", choice, probabilities: { [choice]: confidence } };
  if (question.type === "score" && typeof choice === "number" && Number.isInteger(choice) && choice >= 0 && choice < question.criteria.length)
    return { type: "score", score: choice, probabilities: { [choice]: confidence } };
  if (question.type === "boolean" && typeof choice === "boolean")
    return { type: "boolean", probability: choice ? confidence : 1 - confidence };
  throw fail("invalid_input", "Decision does not match the question");
}

export function createHostModelPlugin(adapter: HostModelAdapter): Plugin {
  const id = adapter.id ?? "host.model";
  const plugin = definePlugin({ id, scope: "host" }).provide(model, {
    supportsParallelText: async () => adapter.supportsParallelText ?? false,
    contextBudget: (request, { signal }) => invoke(signal, () => adapter.contextBudget?.(request, signal) ?? null),
    async text(request, { signal, preview, emit, language }) {
      const reply = await invoke(signal, () => adapter.text(request, signal, { preview, emit, language }));
      return {
        model: reply.model ?? id,
        text: reply.text,
        toolCalls: reply.toolCalls ?? [],
        usage: reply.usage ?? { input: 0, cached: 0, output: 0, reported: false, cacheReported: false },
        ...(reply.reasoning !== undefined ? { reasoning: reply.reasoning } : {}),
      };
    },
  });
  const decide = adapter.decide?.bind(adapter);
  if (!decide) return plugin;
  return plugin.provide(decision, {
    async decide({ purpose, state, questions }, { signal }) {
      const answers: Record<string, DecisionAnswer> = {};
      const usage: z.output<typeof decision.methods.decide.output>["usage"] = { input: 0, cached: 0, output: 0 };
      let model = id;
      for (const [key, question] of Object.entries(questions)) {
        const reply = await invoke(signal, () => decide({ purpose, state, id: key, question }, signal));
        answers[key] = answer(question, reply);
        model = reply.model ?? model;
        if (!reply.usage || reply.usage.reported === false) usage.reported = false;
        if (reply.usage) {
          usage.input += reply.usage.input;
          usage.cached += reply.usage.cached;
          usage.output += reply.usage.output;
        }
      }
      return { model, answers, usage };
    },
  });
}

export type MemoryStorage = ReturnType<typeof createMemoryStorage>;
export type EngineOptions = {
  plugins: readonly Plugin[];
  model?: HostModelAdapter | Plugin;
  storage?: MemoryStorage | Plugin;
  storageLimits?: StorageMemoryLimits;
  texts?: Record<string, Texts>;
};

export type SaveSnapshot = { covel: 1; steps: Step[] };
export type Engine = {
  kernel: Kernel;
  storage: MemoryStorage | Plugin;
  createGame: Kernel["create"];
  openGame: Kernel["open"];
  exportSave(gameId: string): Promise<SaveSnapshot>;
  importSave(gameId: string, snapshot: SaveSnapshot): Promise<Game>;
};

function isPlugin(value: unknown): value is Plugin {
  return !!value && typeof value === "object" && "provides" in value && value.provides instanceof Map;
}

function hostProvider(plugin: Plugin, name: string) {
  if (!isPlugin(plugin) || plugin.scope !== "host" || !plugin.provides.has(name))
    throw fail("invalid_input", `Expected a host plugin providing ${name}`);
  return plugin;
}

export function createEngine(options: EngineOptions): Engine {
  const installed = options.plugins.find((p) => p.scope === "host" && p.provides.has(storage.name));
  if ((options.storage || installed) && options.storageLimits)
    throw fail("invalid_input", "storageLimits only applies to the default memory storage");
  const store = options.storage ?? installed ?? createMemoryStorage(options.storageLimits);
  const plugins: Plugin[] = [];
  const provider = hostProvider(isPlugin(store) ? store : store.plugin, storage.name);
  if (provider !== installed) plugins.push(provider);
  if (options.model) {
    if (isPlugin(options.model)) plugins.push(hostProvider(options.model, model.name));
    else if (typeof options.model.text === "function") plugins.push(createHostModelPlugin(options.model));
    else throw fail("invalid_input", "Expected a model adapter or host plugin");
  }
  const kernel = createKernel({ plugins: [...plugins, ...options.plugins], texts: options.texts });
  return {
    kernel,
    storage: store,
    createGame: kernel.create,
    openGame: kernel.open,
    async exportSave(gameId) {
      return { covel: 1, steps: await kernel.save(gameId) };
    },
    async importSave(gameId, snapshot) {
      if (snapshot?.covel !== 1 || !Array.isArray(snapshot.steps)) throw fail("invalid_input", "Unknown save format");
      return kernel.restore(gameId, snapshot.steps);
    },
  };
}
