/** Public, structural types for a plugin server entry module. */
import type { z, ZodType } from "zod";
import type {
  ChannelBridgeInput,
  ChannelBridgeOutput,
  ExtensionAttributeDefinition,
  ExtensionPointId,
  ExtensionWorldModel,
  PluginExtensionApi,
} from "./extension-points.js";
import type { FunctionStoreView } from "./function-runtime.js";
import type { JsonValue, PluginDataReader } from "./types.js";
import type { PluginMediaRef } from "./media.js";
import type { StoryCues, StorySegment, StoryYield } from "./story-output.js";
import type { ToolError } from "./tool-error.js";
import type { withModelView, withPendingProposals } from "./tool-result.js";
import type { PluginMessageContext, PluginMessages } from "./messages.js";
export type { PluginToolResult } from "./tool-result.js";

export type HookEventName =
  | "SessionStart"
  | "TurnStart"
  | "PreCompaction"
  | "PostCompaction"
  | "PreSchedule"
  | "PreRuntime"
  | "PostContextAssembly"
  | "PreStep"
  | "PreLLMCall"
  | "PostLLMResponse"
  | "ReviewAgentOutput"
  | "PostRuntime"
  | "PreToolUse"
  | "PostToolUse"
  | "PreStateCommit"
  | "PostStateCommit"
  | "TurnStop"
  | "SessionEnd";

/** Final model-authored output, after schema and required-work validation. */
export interface ReviewAgentOutputPayload {
  readonly output: Readonly<Record<string, unknown>>;
  /** Provider-issued identity, before hook rewrites. */
  readonly toolCall: { readonly id: string; readonly name: string };
  /** Already-public results of this runtime's own completed calls, excluding submissions. */
  readonly toolResults: readonly {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly output: unknown;
  }[];
  /** The only accepted replacement: ask for a bounded resubmission. */
  readonly correction?: string;
}

export type HookEnforce = "pre" | "normal" | "post";
export interface PluginHookContext {
  readonly signal?: AbortSignal;
  readonly event: HookEventName;
  readonly sessionId: string;
  /** Empty for `SessionStart` and `SessionEnd`, which fire outside a turn. */
  readonly turnId: string;
  /** The session's content locale; a session host always supplies it. */
  readonly locale?: string;
  /** Frozen logical number of the originating input; absent outside execution. */
  readonly logicalTurn?: number;
  /**
   * Plugin of the runtime the event is about, not the plugin that registered
   * the handler. Set together with `runtimeId` for every event that concerns
   * one runtime; payloads do not repeat the identity.
   */
  readonly pluginId?: string;
  /** Runtime the event is about; see `pluginId`. */
  readonly runtimeId?: string;
  readonly activePluginIds?: ReadonlySet<string>;
  readonly getOwnSettings?: () => Readonly<Record<string, unknown>>;
}
export type PluginHookResult<P> =
  | { readonly action: "continue"; readonly replace?: Partial<P> }
  | { readonly action: "abort"; readonly reason: string };
export type PluginHookHandler<P = unknown> = (
  context: PluginHookContext,
  payload: P,
) => Promise<PluginHookResult<P>>;
export interface PluginHookOptions {
  readonly match?: (payload: unknown) => boolean;
  readonly timeoutMs?: number;
  readonly enforce?: HookEnforce;
}

/** A domain write produced by a tool and committed by the kernel. */
export interface PluginProposalPayloads {
  "narrative.append": {
    readonly content: string;
    readonly kind: string;
    readonly segments?: readonly StorySegment[];
    readonly cues?: StoryCues;
    readonly yield?: StoryYield;
  };
  "event.emit": {
    readonly topic: string;
    readonly data: Readonly<Record<string, unknown>>;
  };
  "interaction.request": {
    readonly interactionId: string;
    readonly type: "form" | "choice" | "confirmation";
    readonly title?: string;
    readonly data: Readonly<Record<string, unknown>>;
    readonly narrativeTemplate?: string;
    readonly actionKind?: string;
  };
  "ui.render": {
    readonly parts: readonly {
      readonly id: string;
      readonly type: string;
      readonly status: "pending" | "streaming" | "success" | "error" | "paused";
      readonly content: unknown;
      readonly retry?: { readonly count: number; readonly lastError?: string };
    }[];
    readonly layout?: "stream" | "split" | "overlay";
    readonly status?: "pending" | "streaming" | "success" | "error" | "paused";
  };
  "asset.generate": {
    readonly ref: PluginMediaRef;
    readonly modality: string;
    readonly meta?: Readonly<Record<string, unknown>>;
  };
  "plugin.data": {
    readonly namespace: string;
    readonly key: string;
    readonly value: unknown;
  };
  "plugin.data.batch": {
    readonly items: readonly PluginProposalPayloads["plugin.data"][];
  };
  "plugin.data.delete": { readonly namespace: string; readonly key: string };
  "plugin.data.update": {
    readonly namespace: string;
    readonly key: string;
    readonly ops: readonly import("./data-ops.js").DataOp[];
  };
  "character.upsert": {
    readonly id: string;
    readonly name: string;
    readonly aliases?: readonly string[];
    readonly removeAliases?: readonly string[];
    readonly type?: string;
    readonly description?: string;
    readonly fields?: unknown;
    readonly version?: number;
    readonly expectedVersion?: number;
    readonly createdAt?: string;
  };
  "character.schema.set": {
    readonly types: readonly string[];
    readonly attributes: readonly ExtensionAttributeDefinition[];
  };
  "dimension.initialize": {
    readonly definitions: import("./world-dimensions.js").ExtensionWorldDimensions;
  };
  "dimension.update": {
    readonly updates: readonly {
      readonly id: string;
      readonly expectedVersion: number;
      readonly value: JsonValue;
      readonly reason?: string;
    }[];
    readonly source?: {
      readonly resultId: string;
      readonly turnNumber: number;
    };
    readonly readVersions?: Readonly<Record<string, number>>;
    readonly settlement?: "no-change" | "manual" | "skipped";
  };
  "lorebook.upsert": {
    readonly entries: readonly {
      readonly id: string;
      readonly content: string;
      readonly strategy: "constant" | "selective";
      readonly position?: string;
      readonly insertionOrder?: number;
      readonly enabled?: boolean;
      readonly keys?: readonly string[];
      readonly extra?: unknown;
    }[];
  };
}
export type PluginProposalType = keyof PluginProposalPayloads;
export type PluginProposalFor<K extends PluginProposalType> = {
  readonly id: string;
  readonly type: K;
  readonly source: { readonly pluginId: string; readonly runtimeId: string };
  readonly turnId: string;
  readonly sessionId: string;
  readonly payload: PluginProposalPayloads[K];
  readonly timestamp: string;
};
export type PluginProposal = {
  [K in PluginProposalType]: PluginProposalFor<K>;
}[PluginProposalType];
export type PluginToolStore = FunctionStoreView;
export interface PluginToolContext {
  readonly historyFor?: import("./function-runtime.js").PluginFunctionContext["historyFor"];
  /** Resolved current actions; supplied by the host. */
  readonly playerActions?: readonly import("./actions.js").TurnAction[];
  readonly sessionId: string;
  readonly turnId: string;
  readonly pluginId: string;
  readonly runtimeId: string;
  /**
   * The session's content language. Text a tool stores or returns is written
   * in this language; use `translate(context, "English text")`.
   */
  readonly locale?: string;
  /** This plugin's translations, read by `translate` and `labelText`. */
  readonly messages?: PluginMessages;
  /** Scoped, owned reads including earlier writes; absent in stateless hosts. */
  readonly store?: PluginToolStore;
  readonly world?: ExtensionWorldModel;
  readonly upstreamProposals?: readonly PluginProposal[];
  /** Pass cancellation to external requests and check it before side effects. */
  readonly signal?: AbortSignal;
  /** Authoritative inputs explicitly declared by this runtime. */
  readonly inputSlots?: Readonly<Record<string, PluginInputSlot>>;
  /** Earlier writes in this execution; ordinary scoped reads already include them. */
  readonly pendingProposals?: readonly PluginProposal[];
  /**
   * Player messages recorded in this session, setup-form submissions included;
   * absent outside a turn. Monotonic, but not the scheduler's logical turn
   * (`startTurn` / `every` count committed main-loop player turns).
   */
  readonly turnNumber?: number;
  /**
   * The scheduler's logical turn: committed main-loop player turns plus one.
   * Setup and the opening continuation share turn 1 with the first message;
   * `startTurn` and `every` gates count in these units.
   */
  readonly logicalTurn?: number;
  /** Topics emitted earlier in this tool loop, used for event deduplication. */
  readonly emittedEventTopics?: readonly string[];
  /** Dice and other game rolls. */
  readonly random: import("./function-runtime.js").PluginRandom;
  /**
   * Services of other plugins, with the same rules as a function runtime's
   * `ctx.services`: only active, approved providers answer, a call inherits
   * the tool's deadline and cancellation, and a failure rejects with the
   * service error. Calls still running when the tool returns are cancelled.
   * Absent in hosts without a service registry.
   */
  readonly services?: PluginServiceClient;
}
export type PluginInputSlot =
  | {
      readonly cardinality: "one";
      readonly value: unknown;
      readonly source: PluginInputSource;
    }
  | {
      readonly cardinality: "all";
      readonly items: readonly {
        readonly value: unknown;
        readonly source: PluginInputSource;
      }[];
    };
export interface PluginInputSource {
  readonly pluginId: string;
  readonly runtimeId: string;
  readonly resultId: string;
}
export interface PluginToolAnnotations {
  readonly readOnly: boolean;
  readonly stagesWrites: boolean;
  readonly idempotent: boolean;
  readonly concurrencySafe: boolean;
}
export interface PluginToolModule<
  TParams extends ZodType = ZodType,
  TOutput = unknown,
> {
  readonly _type: "covel-tool";
  readonly name: string;
  readonly description: string;
  readonly parametersSchema: TParams;
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  readonly annotations: Readonly<PluginToolAnnotations>;
  readonly timeoutMs?: number;
  execute(
    params: z.input<TParams>,
    context: PluginToolContext,
  ): Promise<TOutput>;
}
export interface PluginToolDefinition<TParams extends ZodType, TOutput> {
  readonly name: string;
  readonly description: string;
  readonly parameters: TParams;
  readonly annotations?: Partial<PluginToolAnnotations>;
  readonly timeoutMs?: number;
  execute(
    params: z.infer<TParams>,
    context: PluginToolContext,
  ): Promise<TOutput>;
}
export interface PluginToolkit {
  readonly tool: <TParams extends ZodType, TOutput>(
    definition: PluginToolDefinition<TParams, TOutput>,
  ) => PluginToolModule<TParams, TOutput>;
  readonly z: typeof z;
  readonly shortId: (
    prefix: string,
    label: string,
    sessionId: string,
    random: import("./function-runtime.js").PluginRandom,
  ) => string;
  readonly shortIdBatch: (
    prefix: string,
    labels: readonly string[],
    sessionId: string,
    random: import("./function-runtime.js").PluginRandom,
  ) => string[];
  readonly withModelView: typeof withModelView;
  readonly ToolError: typeof ToolError;
  readonly withPendingProposals: typeof withPendingProposals;
}

export interface PluginServiceClient {
  discover(contract: string): Promise<
    readonly {
      readonly pluginId: string;
      readonly name: string;
      readonly contract: string;
      readonly description?: string;
    }[]
  >;
  call(
    request:
      | {
          readonly pluginId: string;
          readonly name: string;
          readonly contract: string;
          readonly input: unknown;
        }
      | {
          readonly pluginId?: never;
          readonly name?: never;
          readonly contract: string;
          readonly input: unknown;
        },
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<unknown>;
}
/** What a read service's handler receives. */
export interface PluginServiceContext {
  readonly callerPluginId: string;
  readonly random: import("./function-runtime.js").PluginRandom;
  readonly sessionId: string;
  readonly scope?: "session" | "instance";
  readonly hostId?: string;
  readonly instanceData?: PluginInstanceDataStore;
  readonly secrets?: PluginSecretStore;
  readonly http?: PluginHttp;
  readonly locale?: string;
  /** The provider's session translations and labels in every shipped language. */
  readonly messages?: PluginMessages;
  readonly pluginData: PluginDataReader;
  readonly world: ExtensionWorldModel;
  readonly getOwnSettings: () => Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  readonly services: PluginServiceClient;
  readonly gateway?: PluginServiceGateway;
  readonly utils?: PluginHttp;
}

/**
 * What a write service's handler receives. It has no model or HTTP access.
 * `pluginData` writes the provider's own data: the writes are staged for the
 * caller and commit with the caller's work, and reads see what earlier calls
 * of the same caller staged. `_` namespaces are refused, and nested
 * `services` calls reach read services only.
 */
export interface PluginWriteServiceContext extends Omit<
  PluginServiceContext,
  "pluginData" | "gateway" | "utils" | "secrets" | "http" | "instanceData"
> {
  readonly pluginData: import("./function-runtime.js").PluginDataWriter;
  readonly random: import("./function-runtime.js").PluginRandom;
  /** The calling execution's turn. */
  readonly turnId: string;
  /**
   * Set when the caller is a scoped retry of an earlier committed turn: the
   * ID of that turn, like `ctx.execution.sourceTurnId` in a runtime. Key a
   * per-turn settlement by it so the retry finds what its source recorded.
   */
  readonly sourceTurnId?: string;
}
export type PluginEvaluationJson =
  | string
  | number
  | boolean
  | null
  | readonly PluginEvaluationJson[]
  | { readonly [key: string]: PluginEvaluationJson };
export type PluginEvaluationValue =
  | string
  | null
  | readonly PluginEvaluationJson[]
  | { readonly [key: string]: PluginEvaluationJson };
export type PluginEvaluationQuestion =
  | {
      readonly type: "boolean";
      readonly instructions?: PluginEvaluationValue;
      readonly criteria?: {
        readonly true?: PluginEvaluationValue;
        readonly false?: PluginEvaluationValue;
      };
    }
  | {
      readonly type: "choice";
      readonly instructions?: PluginEvaluationValue;
      readonly criteria: Readonly<Record<string, PluginEvaluationValue>>;
    }
  | {
      readonly type: "score";
      readonly instructions?: PluginEvaluationValue;
      readonly criteria: readonly PluginEvaluationValue[];
    };
export type PluginEvaluationQuestions = Readonly<
  Record<string, PluginEvaluationQuestion>
>;
export type PluginEvaluationAnswer<Q extends PluginEvaluationQuestion> =
  Q extends { type: "boolean" }
    ? { type: "boolean"; probability: number }
    : Q extends { type: "choice"; criteria: infer C }
      ? {
          type: "choice";
          choice: keyof C & string;
          probabilities?: Record<keyof C & string, number>;
        }
      : {
          type: "score";
          score: number;
          probabilities?: Record<string, number>;
        };
/** Public methods available on the optional service gateway. */
export interface PluginServiceGateway {
  evaluate?<
    const Q extends PluginEvaluationQuestions,
    const R extends "fail" | "omit" = "fail",
  >(input: {
    readonly state: PluginEvaluationValue;
    readonly questions: Q;
    readonly onRefusal?: R;
    readonly presetId?: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly model: string;
    readonly answers: [R] extends ["fail"]
      ? { [K in keyof Q]: PluginEvaluationAnswer<Q[K]> }
      : { [K in keyof Q]?: PluginEvaluationAnswer<Q[K]> };
    readonly refused?: readonly string[];
    readonly usage: PluginUsageSummary;
    readonly providerMetadata?: Record<string, unknown>;
    readonly provider?: string;
  }>;
  generateText(input: {
    readonly presetId?: string;
    readonly prompt?: string;
    readonly system?: string;
    readonly messages?: readonly {
      readonly role: "system" | "user" | "assistant";
      readonly content: string;
    }[];
    readonly defaults?: {
      readonly reasoningEffort?: "disabled";
      readonly toolChoice?: "required" | { readonly name: string };
    };
    /**
     * Ask for a JSON reply of this shape (a JSON Schema). The provider's JSON
     * mode is used where it has one, and the schema is added to the
     * instructions. `text` is still text: parse it and check what it says.
     */
    readonly responseFormat?: {
      readonly type: "json_schema";
      readonly schema: Readonly<Record<string, unknown>>;
    };
    /** Output ceiling for this call; never raises the slot's configured budget. */
    readonly maxOutputTokens?: number;
    readonly providerRequestMetadata?: Readonly<Record<string, unknown>>;
    /**
     * Typed settings by provider ID or protocol ID, for example
     * `{ "anthropic-messages-v1": { thinking: { type: "disabled" } } }`. The
     * gateway checks them and applies those of the target the call reaches.
     */
    readonly providerOptions?: Readonly<
      Record<string, Readonly<Record<string, unknown>>>
    >;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly text: string;
    readonly reasoningContent?: string;
    /**
     * `stop`, `length` (cut at a limit), `tool_calls`, `content_filter`,
     * `error` or `other`: the same words for every provider. Only `stop` and
     * `tool_calls` mark a whole answer; `other` (a reason the provider did
     * not explain) may stop anywhere.
     */
    readonly finishReason: string;
    readonly usage: PluginUsageSummary;
    readonly model?: string;
    readonly provider?: string;
  }>;
  generateObject<T = unknown>(input: {
    readonly presetId?: string;
    readonly schema: Readonly<Record<string, unknown>>;
    readonly prompt?: string;
    readonly system?: string;
    readonly messages?: readonly {
      readonly role: "system" | "user" | "assistant";
      readonly content: string;
    }[];
    readonly defaults?: {
      readonly reasoningEffort?: "disabled";
      readonly toolChoice?: "required" | { readonly name: string };
    };
    /** Output ceiling for this call; never raises the slot's configured budget. */
    readonly maxOutputTokens?: number;
    readonly providerRequestMetadata?: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly object: T;
    readonly reasoningContent?: string;
    readonly finishReason: string;
    readonly usage: PluginUsageSummary;
    readonly model?: string;
    readonly provider?: string;
  }>;
  streamText?(input: {
    readonly presetId?: string;
    readonly prompt?: string;
    readonly system?: string;
    readonly messages?: readonly {
      readonly role: "system" | "user" | "assistant";
      readonly content: string;
    }[];
    readonly defaults?: {
      readonly reasoningEffort?: "disabled";
      readonly toolChoice?: "required" | { readonly name: string };
    };
    readonly responseFormat?: {
      readonly type: "json_schema";
      readonly schema: Readonly<Record<string, unknown>>;
    };
    readonly maxOutputTokens?: number;
    readonly providerRequestMetadata?: Readonly<Record<string, unknown>>;
    readonly providerOptions?: Readonly<
      Record<string, Readonly<Record<string, unknown>>>
    >;
    readonly signal?: AbortSignal;
  }): AsyncIterable<PluginGatewayStreamEvent>;
  resolveSlot(input: {
    readonly presetId?: string;
    readonly fallbackTag?: string;
  }): {
    readonly presetId: string;
    readonly provider: string;
    readonly protocol: string;
    readonly baseUrl?: string;
    readonly apiKey?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly model: string;
    readonly tag: string;
    readonly credentialSource?: PluginProviderSourceCredentialStatus;
    readonly metadata: Readonly<Record<string, unknown>>;
    /** Effective limits, present when the model declares a context window. */
    readonly limits?: {
      readonly contextWindow: number;
      readonly maxOutputTokens: number;
    };
  } | null;
  generateImage?(input: {
    presetId?: string;
    prompt: string;
    negativePrompt?: string;
    size?: string;
    quality?: string;
    n?: number;
    background?: "transparent" | "opaque";
    signal?: AbortSignal;
  }): Promise<{
    target: {
      readonly provider: string;
      readonly model: string;
      readonly protocol: string;
      readonly baseUrl?: string;
      readonly metadata: Readonly<Record<string, unknown>>;
    };
    images: ReadonlyArray<
      | { kind: "bytes"; bytes: Uint8Array; mime: string }
      | { kind: "url"; url: string; mime: string }
    >;
    /** Tokens the provider reported; absent for a model billed another way. */
    usage?: PluginUsageSummary | null;
    model?: string;
    provider?: string;
    warnings: readonly string[];
  }>;
  synthesizeSpeech?(input: {
    presetId?: string;
    text: string;
    voice?: string;
    format?: string;
    signal?: AbortSignal;
  }): Promise<{
    audio: { mimeType: string; data: Uint8Array };
    /** Tokens the provider reported; absent for a model billed another way. */
    usage?: PluginUsageSummary | null;
    model?: string;
    provider?: string;
    warnings: readonly string[];
  }>;
  composeMusic?(input: {
    presetId?: string;
    prompt: string;
    lyrics?: string;
    instrumental?: boolean;
    durationSeconds?: number;
    format?: string;
    signal?: AbortSignal;
  }): Promise<{
    audio: { mimeType: string; data: Uint8Array };
    /** Tokens the provider reported; absent for a model billed another way. */
    usage?: PluginUsageSummary | null;
    model?: string;
    provider?: string;
    warnings: readonly string[];
  }>;
  transcribeAudio?(input: {
    presetId?: string;
    audio: { data: Uint8Array; mimeType: string; fileName?: string };
    signal?: AbortSignal;
  }): Promise<{
    text: string;
    usage?: PluginUsageSummary | null;
    model?: string;
    provider?: string;
    warnings: readonly string[];
  }>;
}
interface PluginServiceDefinitionFields<Input, Output> {
  readonly name: string;
  readonly contract: string;
  /** Required for a model-facing service: the imported tool's description. */
  readonly description?: string;
  /**
   * `true` lets agents import the service as a tool. Declare it the same way
   * in `contributes.services` (`{ contract, modelFacing: true }`). Needs a
   * description and an input that exports JSON Schema: a Zod schema, or
   * `inputSchema`.
   */
  readonly modelFacing?: boolean;
  /**
   * The JSON Schema (root `type: "object"`) the imported tool shows the
   * model, for an input that is not a Zod schema. `input` still validates.
   */
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly input: { parse(value: unknown): Input };
  readonly output: { parse(value: unknown): Output };
}

/** A service that reads. Declare it as a contract, or `access: read`. */
export interface PluginReadServiceDefinition<
  Input,
  Output,
> extends PluginServiceDefinitionFields<Input, Output> {
  readonly access?: "read";
  readonly handler: (
    input: Input,
    context: PluginServiceContext,
  ) => Promise<Output> | Output;
}

/**
 * A service that changes its own plugin's data for the caller. Declare it the
 * same way in `contributes.services` (`{ contract, access: write }`).
 */
export interface PluginWriteServiceDefinition<
  Input,
  Output,
> extends PluginServiceDefinitionFields<Input, Output> {
  readonly access: "write";
  readonly handler: (
    input: Input,
    context: PluginWriteServiceContext,
  ) => Promise<Output> | Output;
}

export type PluginServiceDefinition<Input, Output> =
  | PluginReadServiceDefinition<Input, Output>
  | PluginWriteServiceDefinition<Input, Output>;

export interface PluginRpcStore {
  /** Read the current session's clock, language and setup progress. */
  getSession(): Promise<import("./function-runtime.js").PluginSessionView>;
  /** The most recent committed messages: `limit` of them, at most 200 (also the default). */
  listTurnMessages(limit?: number): Promise<
    ReadonlyArray<{
      readonly turnId: string;
      readonly content: string;
      readonly order: number;
      readonly pendingInput?: unknown;
      readonly name?: string;
    }>
  >;
  getPluginData?(namespace: string, key: string): Promise<unknown>;
  listPluginData?(
    namespace: string,
  ): Promise<ReadonlyArray<{ key: string; value: unknown }>>;
}
export interface PluginRpcContext {
  readonly sessionId: string;
  readonly pluginId: string;
  readonly action?: string;
  readonly runtimeId?: string;
  readonly store: PluginRpcStore;
  /** Dice and other game rolls. */
  readonly random: import("./function-runtime.js").PluginRandom;
  readonly locale?: string;
  /** This plugin's translations, read by `translate` and `labelText`. */
  readonly messages?: PluginMessages;
  readonly command?: {
    readonly command: string;
    readonly canonical: string;
    readonly raw: string;
    readonly argv: readonly string[];
    readonly args: Readonly<Record<string, unknown>>;
    readonly invocationId: string;
    readonly commandId: string;
    readonly source: "composer" | "plugin-ui";
  };
  readonly environment?: {
    readonly capturedAt: string;
    readonly session?: {
      readonly id: string;
      readonly worldId?: string;
      readonly status: string;
      readonly phase?: string;
      readonly locale?: string;
    };
    readonly activeRuntimes?: readonly {
      readonly id: string;
      readonly pluginId: string;
      readonly runtimeType: string;
      readonly outputKind: string;
      readonly stage?: string;
      readonly outputContract?: string;
      readonly model?: {
        readonly slot: string;
        readonly resolved?: string;
        readonly source: "session-override" | "manifest" | "default";
      };
    }[];
  };
  readonly emit?: (event: { type: string; data: unknown }) => void;
  /**
   * Aborts when the action passes its time limit (30 seconds). The action has
   * then already failed and released the session; its read-only `store`
   * refuses every further call (RPC handlers cannot write).
   */
  readonly signal?: AbortSignal;
}
export type PluginRpcHandler = (
  payload: unknown,
  context: PluginRpcContext,
) => Promise<unknown>;
export interface PluginRpcOptions {
  readonly description?: string;
  readonly trustLevel?: "builtin" | "community";
}
/**
 * One reason a form was refused. With a `field` (a field `name` of the form)
 * the message is shown under that field; without one, or when the form has no
 * such field, it is about the form as a whole.
 */
export interface PluginFormIssue {
  readonly field?: string;
  readonly message: string;
}

/**
 * Returns the text shown to the player when the submitted values are refused:
 * a string for the form as a whole, or one or more `{ field, message }` to
 * place a message under a field. Return `undefined` to accept the values.
 * `context` carries the session's language and the plugin's translations for
 * it; pass it to `translate`.
 */
export type PluginFormValidator = (
  values: Readonly<Record<string, unknown>>,
  data: unknown,
  context: PluginMessageContext & { readonly locale: string },
) => string | PluginFormIssue | readonly PluginFormIssue[] | undefined;

export interface PluginHttp {
  validateBaseUrl(url: string): {
    readonly ok: boolean;
    readonly reason?: string;
  };
  fetchWithRetry(
    input: string | URL,
    init?: RequestInit & {
      readonly maxRetries?: number;
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly proxy?: "direct" | "instance-auth";
    },
  ): Promise<Response>;
}

export interface PluginUsageSummary {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
}
export type PluginOperationMode =
  | "text"
  | "object"
  | "stream"
  | "embed"
  | "image"
  | "speech"
  | "transcription"
  | "music"
  | "evaluate";
export type PluginProviderProtocol =
  | "openai-chat-v1"
  | "openai-responses-v1"
  | "anthropic-messages-v1"
  | "google-generative-ai-v1"
  | "typesafe-systemone-v1"
  | "openrouter-decisions-v1"
  | "vercel-evaluation-v4"
  | "openai-decisions-v1";
export interface PluginModelCapability {
  input: ("text" | "image" | "audio" | "video" | "file")[];
  output: ("text" | "image" | "audio" | "video" | "embedding" | "evaluation")[];
  features?: (
    | "function_calling"
    | "structured_output"
    | "streaming"
    | "reasoning"
    | "vision"
    | "prompt_caching"
    | "web_search"
    | "computer_use"
  )[];
  contextWindow?: number;
  maxOutputTokens?: number;
  pricing?: {
    inputPerMToken?: number;
    outputPerMToken?: number;
    imageInputPerMToken?: number;
    audioInputPerMToken?: number;
    audioOutputPerMToken?: number;
    perImage?: number;
  };
}
export interface PluginProviderConfig {
  /** A built-in protocol, or a text wire's `<pluginId>/<wireId>`. */
  protocol?: PluginProviderProtocol | (string & {});
  requestObservation?: {
    provider: string;
    protocol: string;
    onRequest(request: {
      readonly schemaVersion: 1;
      readonly provider: string;
      readonly protocol: string;
      readonly body: Readonly<Record<string, unknown>>;
      readonly complete: boolean;
      readonly omittedFieldCount: number;
      readonly startedAt: string;
      readonly durationMs: number;
      readonly transportAttempt: number;
      readonly statusCode?: number;
      readonly failed?: true;
    }): void;
  };
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  cacheStrategy?: "anthropic-explicit" | "auto-prefix" | "none";
}
export interface PluginModelRequestContext {
  profile: {
    id: string;
    tier: "small" | "medium" | "large" | "embed-default";
    provider: string;
    model: string;
    contextWindow: number;
    latencyClass: string;
    costClass: string;
    supportedModes: PluginOperationMode[];
  };
  preset: {
    id: string;
    name: string;
    provider: string;
    protocol?: PluginProviderProtocol | (string & {});
    model: string;
    tier: "small" | "medium" | "large";
    baseUrl?: string;
    fallbackPresetIds?: string[];
    supportedModes: PluginOperationMode[];
    enabled: boolean;
    isDefault?: boolean;
    scope?: string;
    defaultSlot?: string;
    providerRequestMetadata?: Record<string, unknown>;
    capability?: PluginModelCapability;
    tag?: string;
    embeddingFormat?: "openai" | "nemotron-multimodal";
    requestScoped?: boolean;
  } | null;
  mode: PluginOperationMode;
}
export interface PluginImageWire {
  readonly id: string;
  generate(
    config: PluginProviderConfig,
    params: {
      model: string;
      prompt: string;
      negativePrompt?: string;
      size?: string;
      quality?: string;
      n?: number;
      background?: "transparent" | "opaque";
      providerRequestMetadata?: Record<string, unknown>;
    },
    context?: PluginModelRequestContext,
  ): Promise<{
    images: (
      | { kind: "bytes"; bytes: Uint8Array; mime: string }
      | { kind: "url"; url: string; mime: string }
    )[];
    usage: PluginUsageSummary | null;
    warnings: string[];
  }>;
}
export interface PluginSpeechWire {
  readonly id: string;
  synthesize(
    config: PluginProviderConfig,
    params: {
      model: string;
      text: string;
      voice?: string;
      format?: string;
      providerRequestMetadata?: Record<string, unknown>;
    },
    context?: PluginModelRequestContext,
  ): Promise<{
    audio: { mimeType: string; data: Uint8Array };
    usage: PluginUsageSummary | null;
    warnings: string[];
  }>;
}
export interface PluginTranscriptionWire {
  readonly id: string;
  transcribe(
    config: PluginProviderConfig,
    params: {
      model: string;
      audio: { data: Uint8Array; mimeType: string; fileName?: string };
      providerRequestMetadata?: Record<string, unknown>;
    },
    context?: PluginModelRequestContext,
  ): Promise<{
    text: string;
    usage: PluginUsageSummary | null;
    warnings: string[];
  }>;
}
/**
 * A music provider's request and response format. A provider that answers
 * with a job to poll does the polling inside `compose`, under the abort signal
 * of `config`: the caller gets the finished audio or an error.
 */
export interface PluginMusicWire {
  readonly id: string;
  compose(
    config: PluginProviderConfig,
    params: {
      model: string;
      prompt: string;
      lyrics?: string;
      instrumental?: boolean;
      durationSeconds?: number;
      format?: string;
      providerRequestMetadata?: Record<string, unknown>;
    },
    context?: PluginModelRequestContext,
  ): Promise<{
    audio: { mimeType: string; data: Uint8Array };
    usage: PluginUsageSummary | null;
    warnings: string[];
  }>;
}
export interface PluginLlmDiagnostics {
  readonly warnings?: readonly {
    readonly type: "unsupported" | "compatibility" | "other";
    readonly feature?: string;
    readonly message: string;
  }[];
  readonly sources?: readonly (
    | {
        readonly type: "url";
        readonly id: string;
        readonly url: string;
        readonly title?: string;
      }
    | {
        readonly type: "document";
        readonly id: string;
        readonly title?: string;
        readonly fileName?: string;
        readonly documentIndex?: number;
      }
  )[];
  readonly citations?: readonly {
    readonly sourceId: string;
    readonly location?: "response" | "source";
    readonly citedText?: string;
    readonly startIndex?: number;
    readonly endIndex?: number;
    readonly startPage?: number;
    readonly endPage?: number;
    readonly startBlockIndex?: number;
    readonly endBlockIndex?: number;
  }[];
  readonly refusal?: {
    readonly reason: "refusal" | "content-filter";
    readonly message?: string;
  };
}

export interface PluginProviderContinuation {
  readonly protocol: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly items: readonly Readonly<Record<string, unknown>>[];
}

export type PluginGatewayStreamEvent =
  | {
      readonly type: "tool-argument-delta";
      readonly index?: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta?: string;
      readonly arguments?: string;
    }
  | { readonly type: "stream-reset" }
  | { readonly type: "text-delta"; readonly textDelta: string }
  | { readonly type: "reasoning-delta"; readonly reasoningDelta: string }
  | {
      readonly type: "tool-call";
      readonly id: string;
      readonly name: string;
      readonly arguments: string;
    }
  | {
      readonly type: "done";
      readonly diagnostics?: PluginLlmDiagnostics;
      readonly finishReason: string;
      readonly reasoningContent?: string;
      readonly usage: PluginUsageSummary;
      readonly providerContinuation?: PluginProviderContinuation;
    };

export interface PluginTextMessage {
  role: string;
  content:
    | string
    | null
    | readonly (
        | { type: "text"; text: string }
        /** Base64 data, a `data:` URL or an `http(s)` URL; `mediaType` is for base64. */
        | { type: "image"; image: string; mediaType?: string }
      )[];
  /** Calls the assistant made; the tool's answers follow as `tool` messages. */
  toolCalls?: { id: string; name: string; arguments: string }[];
  toolCallId?: string;
  /** Reasoning of an earlier assistant turn, for providers that want it back. */
  reasoningContent?: string;
  providerContinuation?: PluginProviderContinuation;
}
export interface PluginTextParams {
  model: string;
  /** Host-selected language for adapter instructions. */
  instructionLocale?: "en" | "zh";
  /** Text and text blocks contain no internal prompt-cache markers. */
  messages: PluginTextMessage[];
  tools?: {
    type: "function";
    function: {
      name: string;
      description?: string;
      parameters?: Record<string, unknown>;
    };
  }[];
  /** `toolChoice` the runtime asks for when the slot sets none. */
  defaults?: {
    reasoningEffort?: "disabled";
    toolChoice?: "required" | { name: string };
  };
  responseFormat?: { type: "json_schema"; schema: Record<string, unknown> };
  /** The slot's and the call's native fields, `parameterOverrides` included. */
  providerRequestMetadata?: Record<string, unknown>;
}
export interface PluginTextResult {
  text: string;
  diagnostics?: PluginLlmDiagnostics;
  /** The provider's own word is accepted; the gateway unifies it. */
  finishReason: string;
  usage: PluginUsageSummary;
  toolCalls?: { id: string; name: string; arguments: string }[];
  reasoningContent?: string;
  providerContinuation?: PluginProviderContinuation;
}
export type PluginTextStreamEvent =
  | { type: "text-delta"; textDelta: string }
  | { type: "reasoning-delta"; reasoningDelta: string }
  /**
   * A fragment of a tool call's arguments arrived; the whole call still
   * follows as `tool-call`. `index` keys the call within this response,
   * `argumentsDelta` is the new text, and `arguments`, when present, replaces
   * everything sent so far. A wire that cannot stream arguments may send
   * none of these fields.
   */
  | {
      type: "tool-argument-delta";
      index?: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
      arguments?: string;
    }
  | { type: "tool-call"; id: string; name: string; arguments: string }
  /** Last event of every stream. */
  | {
      type: "done";
      diagnostics?: PluginLlmDiagnostics;
      finishReason: string;
      usage: PluginUsageSummary;
      reasoningContent?: string;
      providerContinuation?: PluginProviderContinuation;
    };
/**
 * A text protocol this plugin provides. A model slot whose `protocol` is
 * `<pluginId>/<id>` sends its text, object and stream calls through it. The
 * wire owns the HTTP (`covel.http.fetchWithRetry`): `config` carries the
 * slot's endpoint and key, which must not reach a result, a log or the UI.
 */
export interface PluginTextWire {
  readonly id: string;
  /** Name in the settings UI. Default: the ID. */
  readonly label?: string;
  generateText(
    config: PluginProviderConfig,
    params: PluginTextParams,
    context?: PluginModelRequestContext,
  ): Promise<PluginTextResult>;
  streamText(
    config: PluginProviderConfig,
    params: PluginTextParams,
    context?: PluginModelRequestContext,
  ): AsyncIterable<PluginTextStreamEvent>;
  /** Model IDs the endpoint offers, for the settings UI. */
  listModels?(
    config: PluginProviderConfig,
    signal?: AbortSignal,
  ): Promise<string[]>;
}
export interface PluginWireModule {
  readonly image?: readonly PluginImageWire[];
  readonly speech?: readonly PluginSpeechWire[];
  readonly transcription?: readonly PluginTranscriptionWire[];
  readonly music?: readonly PluginMusicWire[];
  readonly text?: readonly PluginTextWire[];
}

export interface PluginInstanceDataEntry {
  readonly key: string;
  readonly value: unknown;
  readonly updatedAt?: string;
}

export interface PluginInstanceDataStore {
  get(namespace: string, key: string): Promise<unknown>;
  list(namespace: string): Promise<readonly PluginInstanceDataEntry[]>;
  set(namespace: string, key: string, value: JsonValue): Promise<void>;
  delete(namespace: string, key: string): Promise<boolean>;
}

export interface PluginSecretEntry<T extends JsonValue = JsonValue> {
  readonly value: T;
  readonly generation: number;
  readonly updatedAt: string;
}

export interface PluginSecretSummary {
  readonly key: string;
  readonly generation: number;
  readonly updatedAt: string;
}

export interface PluginSecretStore {
  get<T extends JsonValue = JsonValue>(
    key: string,
  ): Promise<PluginSecretEntry<T> | null>;
  list(): Promise<readonly PluginSecretSummary[]>;
  set<T extends JsonValue = JsonValue>(
    key: string,
    value: T,
  ): Promise<PluginSecretEntry<T>>;
  delete(key: string): Promise<boolean>;
  compareAndSwap<T extends JsonValue = JsonValue>(
    key: string,
    expectedGeneration: number | null,
    nextValue: T,
  ): Promise<
    | { readonly ok: true; readonly entry: PluginSecretEntry<T> }
    | {
        readonly ok: false;
        readonly reason: "generation_mismatch";
        readonly current: PluginSecretEntry<JsonValue> | null;
      }
  >;
  withLock<TResult>(
    key: string,
    fn: (current: PluginSecretEntry<JsonValue> | null) => Promise<TResult>,
  ): Promise<TResult>;
}

export interface PluginSandboxWorkerRunner {
  run<I = unknown, O = unknown>(params: {
    readonly code: string;
    readonly input: I;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    readonly signal?: AbortSignal;
  }): Promise<O>;
}

export interface PluginSchedulerClient {
  scheduleOnce(taskId: string, delayMs: number): Promise<void>;
}

export type PluginAppEventName =
  | "AppStarted"
  | "BeforeShutdown"
  | "SessionCreated"
  | "SessionTurnCommitted"
  | "SessionDeleted"
  | "WorldInstalled"
  | "WorldRemoved";

export interface PluginAppEventPayloads {
  readonly AppStarted: { readonly hostId?: string; readonly startedAt: string };
  readonly BeforeShutdown: {
    readonly hostId?: string;
    readonly reason: string;
  };
  readonly SessionCreated: {
    readonly sessionId: string;
    readonly worldId: string;
    readonly locale: string;
  };
  readonly SessionTurnCommitted: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly logicalTurn: number;
    readonly committedAt: string;
  };
  readonly SessionDeleted: { readonly sessionId: string };
  readonly WorldInstalled: {
    readonly worldId: string;
    readonly source?: string;
  };
  readonly WorldRemoved: { readonly worldId: string };
}

export interface PluginAppEventContext {
  readonly signal: AbortSignal;
  readonly pluginId: string;
  readonly event: PluginAppEventName;
  readonly hostId?: string;
  readonly instanceData?: PluginInstanceDataStore;
  readonly secrets?: PluginSecretStore;
  readonly http: PluginHttp;
}

export type PluginAppEventHandler<
  E extends PluginAppEventName = PluginAppEventName,
> = (
  payload: PluginAppEventPayloads[E],
  context: PluginAppEventContext,
) => void | Promise<void>;

export interface PluginScheduledTaskContext {
  readonly signal: AbortSignal;
  readonly pluginId: string;
  readonly taskId: string;
  readonly hostId?: string;
  readonly instanceData?: PluginInstanceDataStore;
  readonly secrets?: PluginSecretStore;
  readonly sandbox?: PluginSandboxWorkerRunner;
  readonly http: PluginHttp;
}

export type PluginScheduledTaskHandler = (
  context: PluginScheduledTaskContext,
) => void | Promise<void>;

export interface PluginAppActionContext {
  readonly signal: AbortSignal;
  readonly pluginId: string;
  readonly action: string;
  readonly hostId?: string;
  readonly instanceData?: PluginInstanceDataStore;
  readonly secrets?: PluginSecretStore;
  readonly sandbox?: PluginSandboxWorkerRunner;
  readonly scheduler?: PluginSchedulerClient;
  readonly http: PluginHttp;
}

export type PluginAppActionHandler<I = unknown, O = unknown> = (
  input: I,
  context: PluginAppActionContext,
) => O | Promise<O>;

export interface PluginAppActionOptions<I = unknown, O = unknown> {
  readonly description?: string;
  readonly inputSchema?: ZodType<I>;
  readonly outputSchema?: ZodType<O>;
  readonly requiredCapabilities?: readonly string[];
}

export type PluginConfigFlowStepKind =
  "form" | "browser" | "device" | "import" | "confirm" | "done" | "error";

export type PluginConfigFlowText = string | Record<string, string>;

export interface PluginConfigFlowFieldOption {
  value: string;
  label: PluginConfigFlowText;
}

export interface PluginConfigFlowField {
  name: string;
  label: PluginConfigFlowText;
  type: "text" | "secret" | "url" | "number" | "boolean" | "select";
  required?: boolean;
  placeholder?: PluginConfigFlowText;
  description?: PluginConfigFlowText;
  defaultValue?: string | number | boolean;
  options?: PluginConfigFlowFieldOption[];
}

export type PluginConfigFlowStep =
  | {
      kind: "form";
      stepId: string;
      title: PluginConfigFlowText;
      description?: PluginConfigFlowText;
      fields: PluginConfigFlowField[];
      submitLabel?: PluginConfigFlowText;
    }
  | {
      kind: "browser";
      stepId: string;
      title: PluginConfigFlowText;
      description?: PluginConfigFlowText;
      authorizeUrl: string;
      completion: "loopback-or-paste" | "paste" | "loopback";
      callbackUrl?: string;
      expiresAt?: string;
    }
  | {
      kind: "device";
      stepId: string;
      title: PluginConfigFlowText;
      description?: PluginConfigFlowText;
      userCode: string;
      verificationUri: string;
      verificationUriComplete?: string;
      intervalSec?: number;
      expiresAt?: string;
    }
  | {
      kind: "import";
      stepId: string;
      title: PluginConfigFlowText;
      description?: PluginConfigFlowText;
      accept?: string;
      maxBytes?: number;
      placeholder?: PluginConfigFlowText;
    }
  | {
      kind: "confirm";
      stepId: string;
      title: PluginConfigFlowText;
      description?: PluginConfigFlowText;
      confirmLabel?: PluginConfigFlowText;
      cancelLabel?: PluginConfigFlowText;
      destructive?: boolean;
      details?: { label: PluginConfigFlowText; value: string }[];
    }
  | {
      kind: "done";
      title: PluginConfigFlowText;
      description?: PluginConfigFlowText;
      summary?: Record<string, unknown>;
      refreshSections?: string[];
    }
  | {
      kind: "error";
      code?: string;
      title: PluginConfigFlowText;
      message: PluginConfigFlowText;
      retryable?: boolean;
    };

export interface PluginLoopbackCallbackResult {
  readonly callbackUrl: string;
  readonly query: Readonly<Record<string, string>>;
}

export interface PluginLoopbackCallbackSession {
  readonly callbackUrl: string;
  readonly state: string;
  readonly port: number;
  waitForCallback(): Promise<PluginLoopbackCallbackResult>;
  close(): Promise<void>;
}

export interface PluginConfigFlowContext {
  readonly signal: AbortSignal;
  readonly pluginId: string;
  readonly flowId: string;
  readonly runId: string;
  readonly hostId?: string;
  readonly instanceData?: PluginInstanceDataStore;
  readonly secrets?: PluginSecretStore;
  readonly sandbox?: PluginSandboxWorkerRunner;
  readonly http: PluginHttp;
  startLoopbackCallback?(): Promise<PluginLoopbackCallbackSession>;
}

export interface PluginConfigFlowStartInput {
  readonly initial?: JsonValue;
}

export interface PluginConfigFlowStepInput {
  readonly stepId: string;
  readonly data?: Record<string, unknown>;
  readonly callbackUrl?: string;
  readonly cancelled?: boolean;
}

export interface PluginConfigFlowDefinition {
  readonly description?: string;
  readonly requiredCapabilities?: readonly string[];
  start(
    input: PluginConfigFlowStartInput,
    context: PluginConfigFlowContext,
  ): PluginConfigFlowStep | Promise<PluginConfigFlowStep>;
  step(
    input: PluginConfigFlowStepInput,
    context: PluginConfigFlowContext,
  ): PluginConfigFlowStep | Promise<PluginConfigFlowStep>;
  poll?(
    context: PluginConfigFlowContext,
  ): PluginConfigFlowStep | null | Promise<PluginConfigFlowStep | null>;
  cancel?(context: PluginConfigFlowContext): void | Promise<void>;
}

export interface PluginProviderSourceCredentialStatus {
  readonly sourceId: string;
  readonly accountId?: string;
  readonly ready: boolean;
  readonly reason?: string;
}

export interface PluginProviderSourceRequestShape {
  /** Path appended to `baseUrl` by the OpenAI Responses adapter in place of its default path. */
  readonly endpointPath?: string;
  readonly omit?: readonly string[];
  readonly force?: Readonly<Record<string, unknown>>;
  readonly systemAs?: "instructions" | "input";
  readonly transform?: (
    body: Record<string, unknown>,
  ) => Record<string, unknown>;
}

export interface PluginProviderSourceAccountSummary {
  readonly id: string;
  readonly label?: string;
  readonly status: "ready" | "needs_reauth" | "disabled" | "rate_limited";
  readonly isDefault?: boolean;
  readonly expiresAt?: string;
  readonly updatedAt?: string;
  readonly plan?: string;
}

export interface PluginProviderSourceUsageSummary {
  readonly accountId?: string;
  readonly label?: string;
  readonly remaining?: number;
  readonly limit?: number;
  readonly resetAt?: string;
  readonly summary?: string;
  readonly windows?: readonly {
    readonly name: string;
    readonly usedPercent?: number;
    readonly remainingPercent?: number;
    readonly resetAt?: string;
  }[];
}

export interface PluginProviderSourceContext {
  readonly signal: AbortSignal;
  readonly pluginId: string;
  readonly sourceId: string;
  readonly hostId?: string;
  readonly secrets?: PluginSecretStore;
  readonly instanceData?: PluginInstanceDataStore;
  readonly sandbox?: PluginSandboxWorkerRunner;
  readonly http: PluginHttp;
}

export interface PluginProviderSourceResolveRequest {
  readonly mode: PluginOperationMode;
  readonly model: string;
  readonly accountId?: string;
}

export interface PluginProviderSourceResolved {
  readonly baseUrl?: string;
  readonly protocol?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly accountId?: string;
  readonly credentialGeneration?: number;
  readonly requestShape?: PluginProviderSourceRequestShape;
}

export interface PluginProviderSourceRefreshRequest {
  readonly accountId?: string;
  readonly failedGeneration?: number;
  readonly statusCode: number;
}

export interface PluginProviderSourceErrorClassification {
  readonly kind:
    | "auth"
    | "quota"
    | "rate_limited"
    | "overloaded"
    | "not_found"
    | "timeout"
    | "unreachable"
    | "server"
    | "bad_request"
    | "refused"
    | "config"
    | "missing_key"
    | "unknown";
  readonly retryAfterMs?: number;
  readonly message?: string;
}

export interface PluginProviderSource {
  readonly id: string;
  resolve(
    request: PluginProviderSourceResolveRequest,
    context: PluginProviderSourceContext,
  ): Promise<PluginProviderSourceResolved>;
  refresh?(
    request: PluginProviderSourceRefreshRequest,
    context: PluginProviderSourceContext,
  ): Promise<PluginProviderSourceResolved | null>;
  listAccounts?(
    context: PluginProviderSourceContext,
  ): Promise<readonly PluginProviderSourceAccountSummary[]>;
  listModels?(
    request: { readonly accountId?: string },
    context: PluginProviderSourceContext,
  ): Promise<readonly string[]>;
  getUsage?(
    request: { readonly accountId?: string },
    context: PluginProviderSourceContext,
  ): Promise<PluginProviderSourceUsageSummary | null>;
  classifyError?(error: {
    readonly statusCode?: number;
    readonly body?: unknown;
    readonly message: string;
  }): PluginProviderSourceErrorClassification | null | undefined;
}

/** Registrations are valid only while the entry factory is running. */
export interface PluginAPI extends PluginExtensionApi {
  readonly signal: AbortSignal;
  readonly pluginId: string;
  readonly toolkit: PluginToolkit;
  readonly http: PluginHttp;
  readonly hostId?: string;
  readonly instanceData?: PluginInstanceDataStore;
  readonly secrets?: PluginSecretStore;
  readonly sandbox?: PluginSandboxWorkerRunner;
  dispatchChannelBridge?(
    input: ChannelBridgeInput,
    options?: { readonly locale?: string; readonly signal?: AbortSignal },
  ): Promise<readonly ChannelBridgeOutput[]>;
  onDispose(cleanup: () => void | Promise<void>): void;
  registerService<I, O>(definition: PluginServiceDefinition<I, O>): void;
  registerTool(toolModule: PluginToolModule): void;
  on(
    event: HookEventName,
    handler: PluginHookHandler,
    options?: PluginHookOptions,
  ): void;
  registerRpc(
    action: string,
    handler: PluginRpcHandler,
    options?: PluginRpcOptions,
  ): void;
  registerAppAction<I = unknown, O = unknown>(
    action: string,
    handler: PluginAppActionHandler<I, O>,
    options?: PluginAppActionOptions<I, O>,
  ): void;
  registerConfigFlow(
    flowId: string,
    definition: PluginConfigFlowDefinition,
  ): void;
  onAppEvent<E extends PluginAppEventName>(
    event: E,
    handler: PluginAppEventHandler<E>,
  ): void;
  registerScheduledTask(
    taskId: string,
    handler: PluginScheduledTaskHandler,
  ): void;
  registerFormValidator(name: string, validator: PluginFormValidator): void;
  registerWires(wires: PluginWireModule): void;
  registerProviderSources(sources: readonly PluginProviderSource[]): void;
}

export type PluginEntryFactory = (covel: PluginAPI) => void | Promise<void>;

// Keep known point ids visible from this entry surface for editor navigation.
export type PluginKnownExtensionPoint = ExtensionPointId;
