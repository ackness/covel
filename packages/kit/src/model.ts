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
  type GatewayOptions,
  type ModelSlotConfig,
  type ResolvedSlotConfig,
  type TextGenerationResult,
  type TextMessage,
  type ToolDefinition,
} from "@covel/ai-provider";
import type {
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
  resolveSlot?(presetId?: string, options?: GatewayOptions): SlotMeta | null;
}

export interface SlotTarget {
  readonly slot: string;
  readonly provider: string;
  readonly model: string;
}

export interface ModelBridgeOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Called once per wire request, before it is sent. The one request an adapter
   * may repeat on its own is reported right after it.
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

function requireTextSlot(aiConfig: AiConfig, slot: string) {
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
  if (!preset.supportedModes.includes("text")) {
    throw new Error(`Model slot "${slot}" does not support text generation`);
  }
  return { slotRegistry, preset };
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

/** Validates that `slot` exists, supports text, and returns its provider/model. */
export function inspectSlot(
  slot: string,
  configPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): SlotTarget {
  const { preset } = requireTextSlot(loadAiConfig(configPath, env), slot);
  return { slot, provider: preset.provider, model: preset.model };
}

/** Creates a @covel/core Model backed by a named text slot from llm.toml. */
export function modelFromSlot(
  slot: string,
  configPath?: string,
  options?: ModelBridgeOptions,
): Model {
  const aiConfig = loadAiConfig(configPath, options?.env);
  const { slotRegistry } = requireTextSlot(aiConfig, slot);
  const gateway = createGateway({
    providerRegistry: createProviderRegistry({
      providerDefaults: aiConfig.providers,
    }),
    presetRegistry: createPresetRegistry({
      profiles: aiConfig.profiles,
      presets: aiConfig.presets,
    }),
    slotRegistry,
  });
  return modelFromGateway(gateway, slot, options);
}

/** Wraps an ai-provider TextGateway as a @covel/core Model. Used by tests too. */
export function modelFromGateway(
  gateway: TextGateway,
  slot: string,
  options?: ModelBridgeOptions,
): Model {
  const getEnv = () => options?.env ?? process.env;
  let forcedToolRefused = false;

  return async (req: ModelRequest): Promise<ModelReply> => {
    const apiKeys = readEnvApiKeys(getEnv());
    let slotInfo: SlotMeta | undefined;
    try {
      slotInfo = gateway.resolveSlot?.(slot, { apiKeys }) ?? undefined;
    } catch {
      slotInfo = undefined;
    }

    let request = buildGatewayInput(
      slot,
      req.messages.map(mapMessage),
      mapTools(req.tools),
      req,
      slotInfo,
      forcedToolRefused,
    );

    let retries = 0;
    for (;;) {
      req.signal.throwIfAborted();
      options?.onRequest?.();
      const deadline = Date.now() + SINGLE_CALL_TIMEOUT_MS;
      // The second attempt is for the Responses adapter, which sends a request
      // again without encrypted reasoning when the model refuses it.
      const budget = {
        maxAttempts: 2,
        attempts: 0,
        deadline,
        ceiling: deadline,
      };
      const callOptions: GatewayOptions = {
        apiKeys,
        signal: req.signal,
        allowFallback: false,
        transportRetry: false,
        requestBudget: budget,
      };

      try {
        return mapReply(await gateway.generateText(request, callOptions));
      } catch (err) {
        req.signal.throwIfAborted();
        const statusCode = readStatusCode(err);

        if (
          request.defaults?.toolChoice &&
          !NO_RETRY_STATUSES.has(statusCode ?? 0) &&
          isForcedToolChoiceRejection(err)
        ) {
          forcedToolRefused = true;
          request = { ...request, defaults: undefined };
          continue;
        }
        if (
          isTransientFailure(err, statusCode) &&
          retries < RETRY_DELAYS_MS.length
        ) {
          await timers.setTimeout(RETRY_DELAYS_MS[retries++]!, undefined, {
            signal: req.signal,
          });
          continue;
        }
        throw sanitizeError(err, apiKeys, slotInfo?.apiKey, statusCode);
      } finally {
        if (budget.attempts > 1) options?.onRequest?.();
      }
    }
  };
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

  const toolName = req.toolChoice.tool;
  const canForce =
    req.tools.some((t) => t.name === toolName) &&
    slotInfo?.metadata?.supportsForcedToolChoice !== false &&
    (slotInfo?.capability?.features === undefined ||
      slotInfo.capability.features.includes("function_calling"));
  return canForce
    ? { ...base, defaults: { toolChoice: { name: toolName } } }
    : base;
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
    ...(res.usage
      ? {
          usage: {
            input: res.usage.inputTokens,
            ...(res.usage.cachedInputTokens !== undefined
              ? { cachedInput: res.usage.cachedInputTokens }
              : {}),
            output: res.usage.outputTokens,
          },
        }
      : {}),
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
