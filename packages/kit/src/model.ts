/**
 * Bridges @covel/core's Model contract to @covel/ai-provider's llm.toml
 * gateway. Each onRequest corresponds to one wire request: the gateway's
 * fallback and transport retries are off, and this bridge owns retries
 * (forced-tool fallback + 2 transient retries after 1 s and 4 s).
 */
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import timers from "node:timers/promises";
import {
  AiProviderError,
  BUNDLED_MODEL_DB_PATH,
  createGateway,
  createModelDatabase,
  createPresetRegistry,
  createProviderRegistry,
  createSlotRegistry,
  loadLlmConfig,
  setModelDatabase,
  type AiConfig,
  type EvaluationQuestion,
  type EvaluationQuestions,
  type EvaluationResult,
  type EvaluationValue,
  type GatewayOptions,
  type ModelSlotConfig,
  type ResolvedSlotConfig,
  type StreamEvent,
  type TextGenerationResult,
  type TextMessage,
  type ToolCallPart,
  type ToolDefinition,
  type UsageSummary,
} from "@covel/ai-provider";
import type {
  DecisionAnswer,
  DecisionModel,
  DecisionQuestion,
  DecisionReply,
  DecisionRequest,
  Model,
  ModelMessage,
  ModelReply,
  ModelRequest,
  ModelTool,
} from "@covel/core";

const RETRY_DELAYS_MS = [1_000, 4_000] as const;
const NO_RETRY_STATUSES = new Set([401, 402, 403, 429]);
const SINGLE_CALL_TIMEOUT_MS = 120_000;

export interface TextGatewayInput {
  readonly presetId?: string;
  readonly messages: TextMessage[];
  readonly tools?: ToolDefinition[];
  readonly defaults?: {
    readonly toolChoice?: "required" | { readonly name: string };
  };
  readonly providerRequestMetadata?: Record<string, unknown>;
}

type SlotMeta = Pick<
  ResolvedSlotConfig,
  "protocol" | "capability" | "metadata" | "apiKey"
>;

export interface TextGateway {
  generateText(
    input: TextGatewayInput,
    options?: GatewayOptions,
  ): Promise<TextGenerationResult>;
  /** Used when somebody is waiting to read the text. */
  streamText?(
    input: TextGatewayInput,
    options?: GatewayOptions,
  ): AsyncIterable<StreamEvent>;
  resolveSlot?(presetId?: string, options?: GatewayOptions): SlotMeta | null;
}

export interface EvaluationGateway {
  evaluate(
    input: {
      readonly presetId?: string;
      readonly state: EvaluationValue;
      readonly questions: EvaluationQuestions;
      readonly onRefusal?: "omit";
    },
    options?: GatewayOptions,
  ): Promise<EvaluationResult<EvaluationQuestions, "omit">>;
  resolveSlot?(presetId?: string, options?: GatewayOptions): SlotMeta | null;
}

export interface SlotTarget {
  readonly slot: string;
  readonly provider: string;
  readonly model: string;
  readonly protocol: string;
}

export interface ModelBridgeOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Called once right before each wire request is sent. Throwing aborts the
   * attempt before sending and propagates verbatim without retrying or redacting.
   */
  readonly onRequest?: () => void;
}

export class ModelError extends Error {
  readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.statusCode = statusCode;
  }
}

type ContinuationPayload = Pick<
  TextMessage,
  "reasoningContent" | "providerContinuation"
>;

let modelDbLoaded = false;

function loadAiConfig(
  configPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AiConfig {
  if (!modelDbLoaded) {
    modelDbLoaded = true;
    try {
      const data = JSON.parse(readFileSync(BUNDLED_MODEL_DB_PATH, "utf-8"));
      setModelDatabase(createModelDatabase(data));
    } catch {
      // Capability DB is optional; protocol defaults still work without it.
    }
  }
  if (configPath) {
    const loaded = loadLlmConfig(configPath);
    if (!loaded)
      throw new Error(`LLM config file not found: ${path.resolve(configPath)}`);
    return loaded.aiConfig;
  }
  const covelHome = env.COVEL_HOME || path.join(os.homedir(), ".covel");
  const candidates = [
    env.COVEL_LLM_TOML && path.resolve(env.COVEL_LLM_TOML),
    path.resolve(process.cwd(), "llm.toml"),
    path.join(covelHome, "llm.toml"),
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const loaded = loadLlmConfig(candidate);
    if (loaded) return loaded.aiConfig;
  }
  throw new Error(
    "No llm.toml found (checked COVEL_LLM_TOML, ./llm.toml, and ~/.covel/llm.toml)",
  );
}

function resolveConfiguredSlot(
  aiConfig: AiConfig,
  slot: string,
  allowedModes: readonly ("text" | "evaluate")[],
) {
  const slotRegistry = createSlotRegistry();
  const slots: Record<string, ModelSlotConfig> = {};
  for (const p of aiConfig.presets) {
    if (p.defaultSlot && p.enabled) {
      slots[p.defaultSlot] = {
        slotId: p.defaultSlot,
        presetId: p.id,
        tag: p.tag ?? "text",
      };
    }
  }
  slotRegistry.configure({ slots });

  const presetId = slotRegistry.resolveSlot(slot);
  const preset = presetId
    ? aiConfig.presets.find((p) => p.id === presetId)
    : undefined;
  if (!preset) {
    const names = Object.keys(slots);
    throw new Error(
      `Unknown model slot "${slot}"${names.length ? ` (available: ${names.join(", ")})` : ""}`,
    );
  }
  const mode = allowedModes.find((m) => preset.supportedModes.includes(m));
  if (!mode) {
    throw new Error(
      `Model slot "${slot}" does not support ${allowedModes.join(" or ")}`,
    );
  }
  return { slotRegistry, preset, mode };
}

function createAiGateway(
  aiConfig: AiConfig,
  slotRegistry: ReturnType<typeof createSlotRegistry>,
) {
  return createGateway({
    providerRegistry: createProviderRegistry({
      providerDefaults: aiConfig.providers,
    }),
    presetRegistry: createPresetRegistry({
      profiles: aiConfig.profiles,
      presets: aiConfig.presets,
    }),
    slotRegistry,
  });
}

export const listConfiguredTextSlots = (
  configPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] =>
  loadAiConfig(configPath, env)
    .presets.filter(
      (p) => p.enabled && p.defaultSlot && p.supportedModes.includes("text"),
    )
    .map((p) => p.defaultSlot!);

const toSlotTarget = (
  slot: string,
  preset: AiConfig["presets"][number],
): SlotTarget => ({
  slot,
  provider: preset.provider,
  model: preset.model,
  protocol: preset.protocol ?? "openai-chat-v1",
});

/** Validates that `slot` exists, supports text, and returns its target. */
export function inspectSlot(
  slot: string,
  configPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): SlotTarget {
  const { preset } = resolveConfiguredSlot(
    loadAiConfig(configPath, env),
    slot,
    ["text"],
  );
  return toSlotTarget(slot, preset);
}

/** Validates that `slot` exists and supports either evaluation or text generation. */
export function inspectJudgeSlot(
  slot: string,
  configPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): SlotTarget {
  const { preset } = resolveConfiguredSlot(
    loadAiConfig(configPath, env),
    slot,
    ["evaluate", "text"],
  );
  return toSlotTarget(slot, preset);
}

/** Creates a @covel/core Model backed by a named text slot from llm.toml. */
export function modelFromSlot(
  slot: string,
  configPath?: string,
  options?: ModelBridgeOptions,
): Model {
  const aiConfig = loadAiConfig(configPath, options?.env);
  const { slotRegistry } = resolveConfiguredSlot(aiConfig, slot, ["text"]);
  return modelFromGateway(
    createAiGateway(aiConfig, slotRegistry),
    slot,
    options,
  );
}

export interface ModelChoice {
  readonly modelSlot?: string;
  readonly configPath?: string;
  /** Injected model for tests (skips llm.toml loading). */
  readonly model?: Model;
}

/** The model a command was asked to use, reporting every request it makes. */
export function countedModel(
  { model, modelSlot, configPath }: ModelChoice,
  onRequest: () => void,
): Model {
  if (model) return (request) => (onRequest(), model(request));
  return modelFromSlot(modelSlot!, configPath, { onRequest });
}

/**
 * Creates a judge backed by a named slot from llm.toml: returns a DecisionModel
 * for evaluation slots (`gateway.evaluate`) and a normal Model for text slots.
 */
export function judgeFromSlot(
  slot: string,
  configPath?: string,
  options?: ModelBridgeOptions,
): Model | DecisionModel {
  const aiConfig = loadAiConfig(configPath, options?.env);
  const { slotRegistry, mode } = resolveConfiguredSlot(aiConfig, slot, [
    "evaluate",
    "text",
  ]);
  const gateway = createAiGateway(aiConfig, slotRegistry);
  return mode === "evaluate"
    ? decisionModelFromGateway(gateway, slot, options)
    : modelFromGateway(gateway, slot, options);
}

/** Shared retry, request counting, timeout, and key-redaction runner for text & evaluation calls. */
async function callGatewayWithRetry<T>(params: {
  readonly gateway: { resolveSlot?: TextGateway["resolveSlot"] };
  readonly slot: string;
  readonly signal: AbortSignal;
  readonly options?: ModelBridgeOptions;
  readonly prepare?: (slotInfo: SlotMeta | undefined) => void;
  readonly run: (callOptions: GatewayOptions) => Promise<T>;
  readonly onError?: (err: unknown, statusCode: number | undefined) => boolean;
}): Promise<T> {
  const apiKeys = readEnvApiKeys(params.options?.env ?? process.env);
  let slotInfo: SlotMeta | undefined;
  try {
    slotInfo =
      params.gateway.resolveSlot?.(params.slot, { apiKeys }) ?? undefined;
  } catch {
    slotInfo = undefined;
  }
  params.prepare?.(slotInfo);

  let retries = 0;
  for (;;) {
    params.signal.throwIfAborted();
    let requestError: { readonly error: unknown } | undefined;
    const onRequest = params.options?.onRequest;
    const onAttempt = onRequest
      ? () => {
          try {
            onRequest();
          } catch (err) {
            requestError ??= { error: err };
            throw err;
          }
        }
      : undefined;
    const deadline = Date.now() + SINGLE_CALL_TIMEOUT_MS;
    // The second attempt is for adapters that repeat once internally (e.g. Responses).
    const budget: NonNullable<GatewayOptions["requestBudget"]> = {
      maxAttempts: 2,
      attempts: 0,
      deadline,
      ceiling: deadline,
      ...(onAttempt ? { onAttempt } : {}),
    };
    const callOptions: GatewayOptions = {
      apiKeys,
      signal: params.signal,
      allowFallback: false,
      transportRetry: false,
      requestBudget: budget,
    };

    try {
      return await params.run(callOptions);
    } catch (err) {
      if (requestError) throw requestError.error;
      params.signal.throwIfAborted();
      const statusCode = readStatusCode(err);

      if (params.onError?.(err, statusCode)) continue;
      if (
        isTransientFailure(err, statusCode) &&
        retries < RETRY_DELAYS_MS.length
      ) {
        await timers.setTimeout(RETRY_DELAYS_MS[retries++]!, undefined, {
          signal: params.signal,
        });
        continue;
      }
      throw sanitizeError(err, apiKeys, slotInfo?.apiKey, statusCode);
    }
  }
}

/** Wraps an ai-provider TextGateway as a @covel/core Model. Used by tests too. */
export function modelFromGateway(
  gateway: TextGateway,
  slot: string,
  options?: ModelBridgeOptions,
): Model {
  let forcedToolRefused = false;

  return async (req: ModelRequest): Promise<ModelReply> => {
    let request!: TextGatewayInput;
    const res = await callGatewayWithRetry({
      gateway,
      slot,
      signal: req.signal,
      options,
      prepare: (slotInfo) => {
        request = buildGatewayInput(
          slot,
          req.messages.map(mapMessage),
          mapTools(req.tools),
          req,
          slotInfo,
          forcedToolRefused,
        );
      },
      run: (callOptions) =>
        req.onText && gateway.streamText
          ? readStream(gateway.streamText(request, callOptions), req.onText)
          : gateway.generateText(request, callOptions),
      onError: (err, statusCode) => {
        if (
          request.defaults?.toolChoice &&
          !NO_RETRY_STATUSES.has(statusCode ?? 0) &&
          isForcedToolChoiceRejection(err)
        ) {
          forcedToolRefused = true;
          request = { ...request, defaults: undefined };
          return true;
        }
        return false;
      },
    });
    return mapReply(res);
  };
}

/** Collects a streamed reply, handing on its text as it grows. */
async function readStream(
  events: AsyncIterable<StreamEvent>,
  onText: (soFar: string) => void,
): Promise<TextGenerationResult> {
  let text = "";
  let toolCalls: ToolCallPart[] = [];
  for await (const event of events) {
    if (event.type === "text-delta" && event.textDelta) {
      text += event.textDelta;
      onText(text);
    } else if (event.type === "tool-call") {
      toolCalls.push(event);
    } else if (event.type === "stream-reset") {
      text = "";
      toolCalls = [];
    } else if (event.type === "done") {
      return { ...event, text, toolCalls };
    }
  }
  throw new ModelError("The model stopped before its reply was complete.");
}

/** Wraps an ai-provider EvaluationGateway as a @covel/core DecisionModel using `onRefusal: "omit"`. */
export function decisionModelFromGateway(
  gateway: EvaluationGateway,
  slot: string,
  options?: ModelBridgeOptions,
): DecisionModel {
  return {
    async decide(req: DecisionRequest): Promise<DecisionReply> {
      const questions = mapDecisionQuestions(req.questions);
      const res = await callGatewayWithRetry({
        gateway,
        slot,
        signal: req.signal,
        options,
        run: async (callOptions) => {
          try {
            return await gateway.evaluate(
              {
                presetId: slot,
                state: req.state,
                questions,
                onRefusal: "omit",
              },
              callOptions,
            );
          } catch (err) {
            // "omit" still throws when no question was answered. That is an
            // answer about these questions, and asking again would not help.
            if (err instanceof AiProviderError && err.code === "REFUSAL")
              return undefined;
            throw err;
          }
        },
      });
      if (!res) return { answers: {} };
      const answers: Record<string, DecisionAnswer | undefined> = {};
      for (const [id, ans] of Object.entries(res.answers)) {
        if (!ans) continue;
        if (ans.type === "boolean") {
          answers[id] = { kind: "boolean", probability: ans.probability };
        } else if (ans.type === "choice") {
          answers[id] = { kind: "choice", choice: ans.choice };
        }
      }
      return {
        answers,
        ...(res.usage ? { usage: mapUsage(res.usage) } : {}),
      };
    },
  };
}

function mapDecisionQuestions(
  questions: Readonly<Record<string, DecisionQuestion>>,
): EvaluationQuestions {
  const out: Record<string, EvaluationQuestion> = {};
  for (const [id, q] of Object.entries(questions)) {
    out[id] =
      q.kind === "boolean"
        ? { type: "boolean", instructions: q.text }
        : { type: "choice", instructions: q.text, criteria: q.options };
  }
  return out;
}

function buildGatewayInput(
  slot: string,
  messages: TextMessage[],
  tools: ToolDefinition[],
  req: ModelRequest,
  slotInfo: SlotMeta | undefined,
  forcedToolRefused: boolean,
): TextGatewayInput {
  if (req.toolChoice === "none") {
    const hasHistory = req.messages.some(
      (m) =>
        m.role === "tool" || (m.role === "assistant" && m.toolCalls.length > 0),
    );
    // Anthropic rejects tool_use/tool_result history when `tools` is omitted.
    if (
      hasHistory &&
      slotInfo?.protocol === "anthropic-messages-v1" &&
      tools.length > 0
    ) {
      return {
        presetId: slot,
        messages,
        tools,
        providerRequestMetadata: { tool_choice: { type: "none" } },
      };
    }
    return { presetId: slot, messages };
  }

  const base: TextGatewayInput = {
    presetId: slot,
    messages,
    ...(tools.length > 0 ? { tools } : {}),
  };
  if (req.toolChoice === "auto" || forcedToolRefused) return base;

  const toolChoice =
    req.toolChoice === "required"
      ? req.toolChoice
      : { name: req.toolChoice.tool };
  const canForce =
    (toolChoice === "required"
      ? req.tools.length > 0
      : req.tools.some((t) => t.name === toolChoice.name)) &&
    slotInfo?.metadata?.supportsForcedToolChoice !== false &&
    (slotInfo?.capability?.features === undefined ||
      slotInfo.capability.features.includes("function_calling"));
  return canForce ? { ...base, defaults: { toolChoice } } : base;
}

const mapTools = (tools: readonly ModelTool[]): ToolDefinition[] =>
  tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input as Record<string, unknown>,
    },
  }));

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function mapMessage(msg: ModelMessage): TextMessage {
  if (msg.role === "tool")
    return { role: "tool", toolCallId: msg.callId, content: msg.text };
  if (msg.role !== "assistant") return { role: msg.role, content: msg.text };
  return {
    role: "assistant",
    content: msg.text,
    ...(msg.toolCalls.length > 0
      ? {
          toolCalls: msg.toolCalls.map((c) => ({
            id: c.id,
            name: c.name,
            // Replayed tool arguments are always a JSON object.
            arguments: isPlainObject(c.input) ? JSON.stringify(c.input) : "{}",
          })),
        }
      : {}),
    ...(msg.continuation as ContinuationPayload | undefined),
  };
}

const mapUsage = (usage: UsageSummary): NonNullable<ModelReply["usage"]> => ({
  input: usage.inputTokens,
  ...(usage.cachedInputTokens !== undefined
    ? { cachedInput: usage.cachedInputTokens }
    : {}),
  output: usage.outputTokens,
});

function mapReply(res: TextGenerationResult): ModelReply {
  const toolCalls = (res.toolCalls ?? []).map((tc) => {
    let input: unknown = tc.arguments;
    try {
      input = JSON.parse(tc.arguments);
    } catch {
      // Malformed JSON reaches core as raw string for a readable tool error.
    }
    return { id: tc.id, name: tc.name, input };
  });
  const hasCont =
    res.reasoningContent !== undefined ||
    res.providerContinuation !== undefined;
  return {
    text: res.text ?? "",
    toolCalls,
    ...(hasCont
      ? {
          continuation: {
            reasoningContent: res.reasoningContent,
            providerContinuation: res.providerContinuation,
          },
        }
      : {}),
    ...(res.usage ? { usage: mapUsage(res.usage) } : {}),
  };
}

function readEnvApiKeys(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const [name, raw] of Object.entries(env)) {
    const value = raw?.trim();
    if (!value || !/^[A-Z0-9_]+_API_KEY$/.test(name)) continue;
    const provider = name
      .slice(0, -"_API_KEY".length)
      .toLowerCase()
      .replace(/_+/g, "-");
    if (provider) keys[provider] = value;
  }
  return keys;
}

function readStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const { statusCode, cause } = err as {
    statusCode?: unknown;
    cause?: unknown;
  };
  if (typeof statusCode === "number" && Number.isInteger(statusCode))
    return statusCode;
  return cause && cause !== err ? readStatusCode(cause) : undefined;
}

/** A lost connection or a 5xx; the gateway marks the former as retriable. */
const isTransientFailure = (
  err: unknown,
  statusCode: number | undefined,
): boolean =>
  statusCode === undefined
    ? err instanceof AiProviderError &&
      err.code === "PROVIDER_ERROR" &&
      err.retriable
    : statusCode >= 500 && statusCode <= 599;

const isForcedToolChoiceRejection = (err: unknown): boolean =>
  /tool[_\s-]?choice|forced tool|function[_\s-]?calling.*not supported/i.test(
    err instanceof Error ? err.message : String(err),
  );

function sanitizeError(
  err: unknown,
  apiKeys: Record<string, string>,
  extraKey: string | undefined,
  statusCode: number | undefined,
): ModelError {
  const secrets = [...Object.values(apiKeys), ...(extraKey ? [extraKey] : [])]
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length);
  let msg = err instanceof Error ? err.message : String(err);
  for (const s of secrets) msg = msg.split(s).join("[REDACTED]");
  return new ModelError(msg, statusCode);
}
