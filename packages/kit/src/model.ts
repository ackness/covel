/**
 * Bridges @covel/core's Model contract to @covel/ai-provider's llm.toml
 * gateway. Reads API keys from process.env only and scrubs them from errors.
 */
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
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
  /** Called right before every gateway request, including automatic retries. */
  readonly onRequest?: () => void;
}

type ContinuationPayload = Pick<
  TextMessage,
  "reasoningContent" | "providerContinuation"
>;

let modelDbLoaded = false;

function ensureModelDb(): void {
  if (modelDbLoaded) return;
  modelDbLoaded = true;
  try {
    const raw = readFileSync(BUNDLED_MODEL_DB_PATH, "utf-8");
    setModelDatabase(
      createModelDatabase(
        JSON.parse(raw) as Parameters<typeof createModelDatabase>[0],
      ),
    );
  } catch {
    // Capability DB is optional; protocol defaults still work without it.
  }
}

function loadAiConfig(
  configPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AiConfig {
  ensureModelDb();
  if (configPath) {
    const loaded = loadLlmConfig(configPath);
    if (!loaded)
      throw new Error(`LLM config file not found: ${path.resolve(configPath)}`);
    return loaded.aiConfig;
  }
  const covelHome = env.COVEL_HOME || path.join(os.homedir(), ".covel");
  const candidates = [
    env.COVEL_LLM_TOML ? path.resolve(env.COVEL_LLM_TOML) : undefined,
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

function buildSlotRegistry(aiConfig: AiConfig) {
  const slotRegistry = createSlotRegistry();
  const slots: Record<string, ModelSlotConfig> = {};
  for (const preset of aiConfig.presets) {
    if (preset.defaultSlot && preset.enabled) {
      slots[preset.defaultSlot] = {
        slotId: preset.defaultSlot,
        presetId: preset.id,
        tag: preset.tag ?? "text",
      };
    }
  }
  slotRegistry.configure({ slots });
  return { slotRegistry, slots };
}

function requireSlotPreset(aiConfig: AiConfig, slot: string) {
  const { slotRegistry, slots } = buildSlotRegistry(aiConfig);
  const presetId = slotRegistry.resolveSlot(slot);
  const preset = presetId
    ? aiConfig.presets.find((p) => p.id === presetId)
    : undefined;
  if (!preset) {
    const names = Object.keys(slots);
    const hint = names.length ? ` (available: ${names.join(", ")})` : "";
    throw new Error(`Unknown model slot "${slot}"${hint}`);
  }
  return { slotRegistry, preset };
}

export function listConfiguredTextSlots(
  configPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  return loadAiConfig(configPath, env)
    .presets.filter(
      (p) => p.enabled && p.defaultSlot && p.supportedModes.includes("text"),
    )
    .map((p) => p.defaultSlot!);
}

/** Validates that `slot` exists in llm.toml and returns its provider/model. */
export function inspectSlot(
  slot: string,
  configPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): SlotTarget {
  const { preset } = requireSlotPreset(loadAiConfig(configPath, env), slot);
  return { slot, provider: preset.provider, model: preset.model };
}

/** Creates a @covel/core Model backed by a named slot from llm.toml. */
export function modelFromSlot(
  slot: string,
  configPath?: string,
  options?: ModelBridgeOptions,
): Model {
  const aiConfig = loadAiConfig(configPath, options?.env);
  const { slotRegistry } = requireSlotPreset(aiConfig, slot);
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
  // Once a target rejects a forced tool choice, go straight to auto thereafter.
  let forcedToolRefused = false;

  return async (req: ModelRequest): Promise<ModelReply> => {
    const apiKeys = readEnvApiKeys(getEnv());
    let slotInfo: SlotMeta | undefined;
    if (gateway.resolveSlot) {
      try {
        slotInfo = gateway.resolveSlot(slot, { apiKeys }) ?? undefined;
      } catch {
        slotInfo = undefined;
      }
    }

    const request = buildGatewayInput(
      slot,
      req.messages.map(mapMessage),
      mapTools(req.tools),
      req,
      slotInfo,
      forcedToolRefused,
    );
    const callOptions: GatewayOptions = { apiKeys, signal: req.signal };

    options?.onRequest?.();
    try {
      return mapReply(await gateway.generateText(request, callOptions));
    } catch (err) {
      if (
        request.defaults?.toolChoice &&
        !req.signal.aborted &&
        isForcedToolChoiceRejection(err)
      ) {
        forcedToolRefused = true;
        options?.onRequest?.();
        try {
          return mapReply(
            await gateway.generateText(
              { ...request, defaults: undefined },
              callOptions,
            ),
          );
        } catch (retryErr) {
          throw sanitizeError(retryErr, apiKeys, slotInfo?.apiKey);
        }
      }
      throw sanitizeError(err, apiKeys, slotInfo?.apiKey);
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
    const hasToolHistory = req.messages.some(
      (m) =>
        m.role === "tool" || (m.role === "assistant" && m.toolCalls.length > 0),
    );
    // Anthropic rejects tool_use/tool_result history when `tools` is omitted.
    if (
      hasToolHistory &&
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

  const withTools: TextGatewayInput = {
    presetId: slot,
    messages,
    ...(tools.length > 0 ? { tools } : {}),
  };
  if (req.toolChoice === "auto" || forcedToolRefused) return withTools;

  const toolName = req.toolChoice.tool;
  const canForce =
    req.tools.some((t) => t.name === toolName) &&
    slotInfo?.metadata?.supportsForcedToolChoice !== false &&
    (slotInfo?.capability?.features === undefined ||
      slotInfo.capability.features.includes("function_calling"));
  return canForce
    ? { ...withTools, defaults: { toolChoice: { name: toolName } } }
    : withTools;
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
            arguments:
              typeof c.input === "string"
                ? c.input
                : JSON.stringify(c.input ?? {}),
          })),
        }
      : {}),
    ...(msg.continuation as ContinuationPayload | undefined),
  };
}

function mapReply(res: TextGenerationResult): ModelReply {
  const toolCalls = (res.toolCalls ?? []).map((tc) => ({
    id: tc.id,
    name: tc.name,
    input: parseToolArguments(tc.arguments),
  }));
  const hasContinuation =
    res.reasoningContent !== undefined ||
    res.providerContinuation !== undefined;
  return {
    text: res.text ?? "",
    toolCalls,
    ...(hasContinuation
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

function parseToolArguments(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // Pass malformed JSON as raw string so the core loop answers with an error.
    return raw;
  }
}

function readEnvApiKeys(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const [name, raw] of Object.entries(env)) {
    if (!/^[A-Z0-9_]+_API_KEY$/.test(name)) continue;
    const value = raw?.trim();
    if (!value) continue;
    const provider = name
      .slice(0, -"_API_KEY".length)
      .toLowerCase()
      .replace(/_+/g, "-");
    if (provider) keys[provider] = value;
  }
  return keys;
}

const isForcedToolChoiceRejection = (err: unknown): boolean =>
  /tool[_\s-]?choice|forced tool|function[_\s-]?calling.*not supported/i.test(
    err instanceof Error ? err.message : String(err),
  );

function sanitizeError(
  err: unknown,
  apiKeys: Record<string, string>,
  extraKey?: string,
): Error {
  const secrets = [...Object.values(apiKeys), ...(extraKey ? [extraKey] : [])]
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length);
  let msg = err instanceof Error ? err.message : String(err);
  for (const secret of secrets) msg = msg.split(secret).join("[REDACTED]");
  const clean = new Error(msg);
  if (err instanceof Error && err.name === "AbortError")
    clean.name = "AbortError";
  return clean;
}
