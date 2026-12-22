import type {
  InputModality,
  OutputModality,
  ModelFeature,
} from "@covel/shared";
import type { BuiltinProviderProtocol } from "@covel/shared";
import type {
  LLMDiagnostics,
  LLMRequestBudget,
  LLMResponseFormat,
  LLMProviderContinuation,
  LLMProviderRequest,
  LLMRequestDefaults,
  LLMUsageSummary,
} from "@covel/shared";
import type {
  ProviderSourceCredentialStatus,
  ProviderSourceRequestShape,
} from "@covel/shared/platform";
import type { ZodType } from "zod";
import type { ReasoningEffort } from "./reasoning-effort.js";
import type { ProviderRelay } from "./adapters/http/model-relay.js";
import type { StrictToolCapability } from "./capability/strict-tools.js";

// ── Provider Protocol ──────────────────────────────────────────────

/**
 * A built-in protocol, or the ID of a text protocol a plugin registered
 * (`<pluginId>/<wireId>`, see `TextWire`).
 */
export type ProviderProtocol = BuiltinProviderProtocol | (string & {});

// ── Operation Mode ─────────────────────────────────────────────────

export type OperationMode =
  | "text"
  | "object"
  | "stream"
  | "embed"
  | "image"
  | "speech"
  | "transcription"
  | "music"
  | "evaluate";

// ── Model Capability ──────────────────────────────────────────────

export type {
  InputModality,
  OutputModality,
  ModelFeature,
} from "@covel/shared";

/**
 * Pricing information per million tokens (USD).
 *
 * Separate fields for text vs multimodal I/O to reflect real provider pricing.
 */
export interface ModelPricing {
  /** Cost per 1M text input tokens (USD) */
  inputPerMToken?: number;
  cacheReadPerMToken?: number;
  cacheWritePerMToken?: number;
  /** Cost per 1M text output tokens (USD) */
  outputPerMToken?: number;
  /** Cost per 1M image input tokens (USD) — vision models */
  imageInputPerMToken?: number;
  /** Cost per 1M audio input tokens (USD) — audio understanding */
  audioInputPerMToken?: number;
  /** Cost per 1M audio output tokens (USD) — speech synthesis */
  audioOutputPerMToken?: number;
  /** Cost per generated image (USD) — image generation models */
  perImage?: number;
}

/**
 * Describes a model's multimodal capabilities.
 *
 * Follows OpenRouter's directional modality taxonomy:
 * - `input` = what the model ACCEPTS (e.g. vision model accepts image)
 * - `output` = what the model PRODUCES (e.g. image gen model produces image)
 *
 * "image" in input ≠ "image" in output. Same for audio/video.
 *
 * Data sources (priority order):
 * 1. Manual override in llm.toml
 * 2. Known model database (curated from LiteLLM/OpenRouter)
 * 3. Protocol-based defaults
 */
export interface ModelCapability {
  /** Accepted input types (e.g. ["text", "image"] for vision model) */
  input: InputModality[];
  /** Produced output types (e.g. ["text"] for chat, ["image"] for image gen) */
  output: OutputModality[];
  /** Feature flags beyond basic I/O */
  features?: ModelFeature[];
  /** Explicit verified target/protocol/endpoint profile; absent means off. */
  strictTools?: StrictToolCapability;
  /** Maximum input context window (tokens) */
  contextWindow?: number;
  /** Maximum output tokens the model can produce */
  maxOutputTokens?: number;
  /** Pricing info (per million tokens, USD) */
  pricing?: ModelPricing;
}

// ── Model Tier ─────────────────────────────────────────────────────

export type ModelTier = "small" | "medium" | "large" | "embed-default";

// ── Prompt Cache Strategy ─────────────────────────────────

/**
 * How a provider handles prompt caching.
 *
 * Per §A15 of the improvement plan, all major LLM providers support some
 * form of prompt caching but the ergonomics differ:
 *
 * - `anthropic-explicit` — Anthropic Messages API requires the client to
 *   attach `cache_control: { type: 'ephemeral' }` to specific content
 *   blocks. Up to 4 breakpoints are allowed per request. The adapter
 *   turns the sentinel-delimited `systemPrompt` string into a
 *   multi-block `system` array with cache hints on the stable segments.
 * - `auto-prefix` — OpenAI, DeepSeek, and Qwen transparently cache any
 *   prompt prefix they see repeatedly. The adapter needs no change; the
 *   only requirement is that prefixes stay byte-stable across turns,
 *   which the three-tier assembler already guarantees.
 * - `none` — fallback for providers with no prompt caching support.
 *   Adapters behave exactly as they did before cache strategies existed.
 */
export type CacheStrategy = "anthropic-explicit" | "auto-prefix" | "none";

// ── Provider Config ────────────────────────────────────────────────

export interface ProviderConfig {
  protocol?: ProviderProtocol;
  /** Framework observation only; never populated from provider/user metadata. */
  requestObservation?: {
    provider: string;
    protocol: string;
    onRequest: (request: LLMProviderRequest) => void;
  };
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /**
   * The player's browser, for an endpoint on their computer when the server
   * is shared. See `adapters/http/model-relay.ts`.
   */
  relay?: ProviderRelay;
  /**
   * Set by the provider registry when the endpoint came from the request
   * (the player's own settings) and no server-owned key or header is
   * attached. Only such a config may go through {@link relay}.
   */
  relayable?: true;
  /** Abort signal for request cancellation. */
  signal?: AbortSignal;
  /** Shared finite budget across transport, gateway fallback, and runtime retries. */
  requestBudget?: LLMRequestBudget;
  /**
   * False sends each request once. A connection test sets it, so the answer
   * and the time it reports are those of one request.
   */
  transportRetry?: false;
  /**
   * Declarative request shaping applied by a provider source (field omissions,
   * forced fields, system-instruction routing, and optional final transform).
   */
  requestShape?: ProviderSourceRequestShape;
  /** Non-sensitive metadata identifying the active provider source binding. */
  credentialSource?: {
    readonly sourceId: string;
    readonly accountId?: string;
    readonly credentialGeneration?: number;
  };
  /**
   * Prompt cache strategy for this provider.
   *
   * Filled in by the provider registry based on the resolved protocol;
   * callers do not normally set this directly. When omitted or set to
   * `"none"` the adapter uses its default request construction.
   */
  cacheStrategy?: CacheStrategy;
}

// ── Provider Defaults (from TOML [providers.*]) ────────────────────

export interface ProviderDefaults {
  baseUrl?: string;
  protocol?: ProviderProtocol;
  headers?: Record<string, string>;
}

// ── Per-Request Slot Overrides ─────────────────────────────────────

/**
 * Minimal preset definition accepted from untrusted request contexts
 * (browser `X-Slot-Config` header, ping body, etc.). Mirrors the shape
 * the current frontend projects from `llm.providers`.
 */
export interface CustomPresetInput {
  reasoningEffort?: ReasoningEffort;
  id: string;
  name: string;
  provider?: string;
  source?: string;
  account?: string;
  baseUrl?: string;
  model: string;
  protocol?: ProviderProtocol;
}

/** Operational model facts accepted from an untrusted request context. */
export type RequestCapabilityOverride = Omit<
  Partial<ModelCapability>,
  "pricing"
>;

/** Server-selected trust policy. This value is never read from the header. */
export type CapabilityOverridePolicy = "full" | "restrict-only";

/**
 * Per-call overlay that transiently extends the gateway's view of slot
 * and preset configuration. Applied with reference counting so concurrent
 * requests can safely share the overlay ids without racing.
 *
 * Consumed by the gateway (see `applySlotOverlay`). Server-side request
 * middleware populates this from the `X-Slot-Config` header so custom
 * presets/slots that only live in the browser's localStorage propagate
 * into actual LLM calls rather than silently falling back to the first
 * text slot.
 */
export interface SlotOverridesInput {
  /** Explicit local/server bindings, consulted before the server slot registry. */
  slotBindings?: Record<string, import("@covel/shared").LlmModelBinding>;
  /** Slot-name → generation parameter overrides. */
  parameterOverrides?: Record<string, ModelParameterOverrides>;
  /** Preset definitions added for the duration of the call. */
  customPresets?: CustomPresetInput[];
  /** Slot/preset-name → request-scoped operational capability facts. */
  capabilityOverrides?: Record<string, RequestCapabilityOverride>;
}

// ── Model Profile ──────────────────────────────────────────────────

export interface ModelProfile {
  id: string;
  tier: ModelTier;
  provider: string;
  model: string;
  contextWindow: number;
  latencyClass: string;
  costClass: string;
  supportedModes: OperationMode[];
}

// ── Preset Config (from TOML [[presets]]) ──────────────────────────

export interface PresetConfig {
  providerOptions?: import("./provider-options.js").ProviderOptions;
  id: string;
  name: string;
  provider: string;
  source?: string;
  account?: string;
  protocol?: ProviderProtocol;
  model: string;
  tier: Exclude<ModelTier, "embed-default">;
  baseUrl?: string;
  fallbackPresetIds?: string[];
  supportedModes: OperationMode[];
  enabled: boolean;
  isDefault?: boolean;
  scope?: string;
  defaultSlot?: string;
  providerRequestMetadata?: Record<string, unknown>;
  /** Multimodal capability descriptor. Auto-inferred or manually set. */
  capability?: ModelCapability;
  /** Capability tag for slot selection. */
  tag?: string;
  /**
   * Embeddings request body format. Carried from llm.toml `embeddingFormat`
   * field. Only meaningful for embed slots (output includes "embedding").
   * The gateway merges this into providerRequestMetadata.embeddingFormat
   * so adapters can dispatch on it.
   */
  embeddingFormat?: EmbeddingFormat;
  /**
   * Maximum questions per evaluation request before splitting into parallel
   * batches. Follows each target model, so fallbacks keep their own limit.
   */
  maxQuestions?: number;
  /**
   * Provenance marker: true when this preset was registered from an
   * untrusted request context (browser `X-Slot-Config` overlay) rather
   * than trusted config (llm.toml / programmatic registration).
   *
   * Security-relevant: the provider registry refuses to attach
   * server-env/platform API keys to a resolution whose effective baseUrl
   * came from a request-scoped source with a different origin than the
   * trusted provider default — otherwise a request could redirect a
   * built-in provider to an attacker origin and exfiltrate the env key.
   */
  requestScoped?: boolean;
}

// ── Tool Calling ──────────────────────────────────────────────────

/** OpenAI API function tool definition. */
export interface ToolDefinition {
  type: "function";
  /** Gateway policy, consumed before serialization or programmatic dispatch. */
  strict?: "auto";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    /** Selected for the actual target, never inferred from JSON output support. */
    strict?: boolean;
  };
}

/** A tool call returned by the model. */
export interface ToolCallPart {
  id: string;
  name: string;
  arguments: string;
}

export interface TextPart {
  type: "text";
  text: string;
}

/**
 * An image the model reads, in the shape of the Vercel AI SDK `ImagePart`.
 * `image` is base64 data, a `data:` URL, or an `http(s)` URL the provider
 * fetches itself; `mediaType` names the format of base64 data. An adapter
 * never downloads an image.
 */
export interface ImagePart {
  type: "image";
  image: string;
  mediaType?: string;
}

export type TextMessageContentPart = TextPart | ImagePart;
export type TextMessageContent =
  string | null | readonly TextMessageContentPart[];

// ── Text Generation ────────────────────────────────────────────────

export interface TextGenerationParams {
  /** Host-selected instruction language for adapter-authored text. */
  instructionLocale?: "en" | "zh";
  model: string;
  messages: TextMessage[];
  /** Tool definitions to pass to the model (OpenAI function calling format). */
  tools?: ToolDefinition[];
  defaults?: LLMRequestDefaults;
  /** Structured response contract requested by an agent runtime. */
  responseFormat?: LLMResponseFormat;
  providerRequestMetadata?: Record<string, unknown>;
  /**
   * Opaque key shared by the requests expected to repeat a prompt prefix.
   * Only a wire with a cache-routing field reads it (the OpenAI wires send
   * `prompt_cache_key`); see `openAiPromptCacheKeyField`.
   */
  promptCacheKey?: string;
}

export interface TextMessage {
  role: string;
  content: TextMessageContent;
  /** Prompt cache hint for providers that support it (e.g. Anthropic cache_control) */
  cacheControl?: { type: "ephemeral" };
  /** Tool calls made by assistant (present when role === "assistant" and model invoked tools). */
  toolCalls?: ToolCallPart[];
  /** Tool call ID this message responds to (present when role === "tool"). */
  toolCallId?: string;
  /**
   * Thinking-mode reasoning captured on a prior assistant turn. Must be
   * echoed back verbatim on the next request for providers that enforce
   * reasoning round-trip (e.g. DashScope Qwen, DeepSeek v4 thinking). The
   * openai-chat adapter maps this to the `reasoning_content` wire field.
   */
  reasoningContent?: string;
  providerContinuation?: LLMProviderContinuation;
}

/** Provider-layer name for the framework's canonical usage accounting ABI. */
export type UsageSummary = LLMUsageSummary;

export interface TextGenerationResult {
  diagnostics?: LLMDiagnostics;
  text: string;
  /**
   * An adapter may return the provider's own word. The gateway returns the
   * unified `LLMFinishReason` and moves the word to `rawFinishReason`.
   */
  finishReason: string;
  rawFinishReason?: string;
  usage: UsageSummary;
  /** Tool calls requested by the model (present when finishReason involves tool use). */
  toolCalls?: ToolCallPart[];
  /** Provider-exposed reasoning text or summary; never decoded hidden state. */
  reasoningContent?: string;
  providerContinuation?: LLMProviderContinuation;
}

// ── Object Generation ──────────────────────────────────────────────

export interface ObjectGenerationParams<
  TObject = unknown,
> extends TextGenerationParams {
  schema: ZodType<TObject>;
}

export interface ObjectGenerationResult<TObject = unknown> {
  diagnostics?: LLMDiagnostics;
  object: TObject;
  reasoningContent?: string;
  providerContinuation?: LLMProviderContinuation;
  /** Unified by the gateway; see `TextGenerationResult.finishReason`. */
  finishReason: string;
  rawFinishReason?: string;
  usage: UsageSummary;
}

// ── Streaming ──────────────────────────────────────────────────────

export type StreamEvent =
  /**
   * A fragment of a tool call's arguments arrived. The whole call still
   * comes as `tool-call` at the end; this is progress and, where the provider
   * streams arguments, their text so far. `index` keys the call within this
   * response; `arguments`, when present, replaces everything streamed so far.
   */
  | {
      type: "tool-argument-delta";
      index?: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
      arguments?: string;
    }
  /**
   * The gateway is starting this response over (a fallback to another
   * target after output had begun); discard everything streamed so far.
   */
  | { type: "stream-reset" }
  | { type: "text-delta"; textDelta: string }
  | { type: "reasoning-delta"; reasoningDelta: string }
  | { type: "tool-call"; id: string; name: string; arguments: string }
  | {
      type: "done";
      diagnostics?: LLMDiagnostics;
      /** Unified by the gateway; see `TextGenerationResult.finishReason`. */
      finishReason: string;
      rawFinishReason?: string;
      usage: UsageSummary;
      /**
       * Full provider-exposed reasoning text or summary. Preserve it together
       * with providerContinuation when composing a follow-up assistant turn.
       */
      reasoningContent?: string;
      providerContinuation?: LLMProviderContinuation;
    };

// ── Embedding ──────────────────────────────────────────────────────

export interface EmbeddingParams {
  model: string;
  values: string[];
  providerRequestMetadata?: Record<string, unknown>;
}

export interface EmbeddingResult {
  embeddings: number[][];
  usage: UsageSummary;
}

// ── Speech Synthesis ───────────────────────────────────────────────

export interface SpeechSynthesisParams {
  model: string;
  text: string;
  voice?: string;
  format?: string;
  providerRequestMetadata?: Record<string, unknown>;
}

export interface SpeechSynthesisResult {
  audio: { mimeType: string; data: Uint8Array };
  usage: UsageSummary | null;
  /** e.g. "requested format unsupported by this wire, fell back to mp3". */
  warnings: string[];
}

// ── Music ──────────────────────────────────────────────────────────

export interface MusicCompositionParams {
  model: string;
  /** What the music should be: style, instruments, mood, tempo. */
  prompt: string;
  /** Words to sing. Absent: the provider decides, or the piece has none. */
  lyrics?: string;
  /** True asks for a piece without vocals. */
  instrumental?: boolean;
  /** Wanted length. A provider may round it or ignore it. */
  durationSeconds?: number;
  format?: string;
  providerRequestMetadata?: Record<string, unknown>;
}

export interface MusicCompositionResult {
  audio: { mimeType: string; data: Uint8Array };
  usage: UsageSummary | null;
  /** e.g. "requested duration unsupported by this wire, got 30 s". */
  warnings: string[];
}

// ── Transcription ──────────────────────────────────────────────────

export interface TranscriptionParams {
  model: string;
  audio: { data: Uint8Array; mimeType: string; fileName?: string };
  providerRequestMetadata?: Record<string, unknown>;
}

export interface TranscriptionResult {
  text: string;
  usage: UsageSummary | null;
  warnings: string[];
}

// ── Request Context ────────────────────────────────────────────────

export interface ModelRequestContext {
  profile: ModelProfile;
  preset: PresetConfig | null;
  mode: OperationMode;
}

// ── Resolved Target ────────────────────────────────────────────────

export interface ResolvedTarget {
  profile: ModelProfile;
  preset: PresetConfig | null;
}

// ── Lifecycle Hook ─────────────────────────────────────────────────

export interface ProviderLifecycleHook {
  onRequestStart?(event: {
    provider: string;
    protocol: ProviderProtocol;
    mode: OperationMode;
    model: string;
    traceId?: string;
  }): void | Promise<void>;

  onRequestSuccess?(event: {
    provider: string;
    protocol: ProviderProtocol;
    mode: OperationMode;
    model: string;
    usage: UsageSummary | null;
    durationMs: number;
    traceId?: string;
  }): void | Promise<void>;

  onRequestError?(event: {
    provider: string;
    protocol: ProviderProtocol;
    mode: OperationMode;
    model: string;
    error: unknown;
    durationMs: number;
    traceId?: string;
  }): void | Promise<void>;
}

// ── Model Slot ────────────────────────────────────────────────────

// SlotTag was in @covel/shared v1 — inlined here after v2 type refactor
type SlotTag = "text" | "image" | "embed" | "speech" | "music" | string;

/**
 * Public, immutable view of a resolved slot/preset suitable for
 * plugin-side wire calls. Returned by `gateway.resolveSlot(presetId)`.
 *
 * Plugins that own their own wire format (e.g. image generators) use
 * this to grab credentials + endpoint without forcing the call through
 * a built-in adapter. The framework still owns slot resolution,
 * per-request key overlay, and SSRF/observability primitives — the
 * plugin owns the actual HTTP shape and SDK choice.
 *
 * `metadata` is a free-form bag carrying `embeddingFormat` and any
 * future per-slot hints. Plugins are free to inspect it; the framework
 * does not interpret these fields when this surface is used.
 */
export interface ResolvedSlotConfig {
  readonly presetId: string;
  readonly provider: string;
  readonly protocol: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly model: string;
  /** Slot tag (text / image / embedding / speech / transcription). */
  readonly tag: string;
  /** Non-sensitive status when this slot resolves through a plugin provider source. */
  readonly credentialSource?: ProviderSourceCredentialStatus;
  /** Effective request-scoped capability; never mutates the base registry. */
  readonly capability?: ModelCapability;
  /** Free-form fields from the llm.toml preset, plugin-owned semantics. */
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly parameterOverrides?: ModelParameterOverrides;
}

/**
 * Embeddings request body format.
 * - "openai" (default): standard `{input: string[]}` shape accepted by
 *   OpenAI, Ollama (v1), most OpenRouter text-embedding models.
 * - "nemotron-multimodal": OpenRouter NVIDIA Nemotron multimodal embedding
 *   shape `{input: [{content: [{type: "text"|"image_url", ...}]}]}`.
 *   Phase 1 supports only text content parts; Phase 2 will add images.
 */
export type EmbeddingFormat = "openai" | "nemotron-multimodal";

export interface ModelSlotConfig {
  slotId: string;
  presetId: string;
  /** Capability tag — selects fallbacks with the same tag for this slot. */
  tag: SlotTag;
  parameterOverrides?: ModelParameterOverrides;
}

export interface ModelParameterOverrides {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxOutputTokens?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  /** Provider-aware reasoning/thinking selection. */
  reasoningEffort?: ReasoningEffort;
}

export interface ModelSlotMap {
  slots: Record<string, ModelSlotConfig>;
}

// ── AI Config (parsed from TOML) ───────────────────────────────────

export interface AiConfig {
  providers: Record<string, ProviderDefaults>;
  profiles: ModelProfile[];
  presets: PresetConfig[];
}
