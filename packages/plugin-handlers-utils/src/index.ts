/**
 * Public plugin author contracts and helpers. Host packages reuse these
 * contracts without exposing database, discovery or provider internals.
 */

import type {
  PluginProposalFor,
  PluginProposalPayloads,
  PluginProposalType,
} from "./plugin-api.js";

export type {
  JsonValue,
  ImageGenerationResult,
  PluginDataEntry,
  PluginDataReader,
} from "./types.js";
export {
  getModelView,
  withModelView,
  getToolContent,
  getPendingProposals,
  getEmittedEvents,
  withPendingProposals,
  withEmittedEvents,
} from "./tool-result.js";
export { TOOL_ERROR_CODES, ToolError, isToolError } from "./tool-error.js";
export type { PluginToolErrorCode } from "./tool-error.js";
export type { ToolModelView, EmittedEvent } from "./tool-result.js";
export type {
  PluginAPI,
  PluginEntryFactory,
  PluginInstanceDataEntry,
  PluginInstanceDataStore,
  PluginSecretEntry,
  PluginSecretSummary,
  PluginSecretStore,
  PluginSandboxWorkerRunner,
  PluginAppActionContext,
  PluginAppActionHandler,
  PluginAppActionOptions,
  PluginAppEventContext,
  PluginAppEventHandler,
  PluginAppEventName,
  PluginAppEventPayloads,
  PluginSchedulerClient,
  PluginScheduledTaskContext,
  PluginScheduledTaskHandler,
  PluginConfigFlowContext,
  PluginConfigFlowDefinition,
  PluginConfigFlowField,
  PluginConfigFlowFieldOption,
  PluginConfigFlowStartInput,
  PluginConfigFlowStep,
  PluginConfigFlowStepInput,
  PluginConfigFlowStepKind,
  PluginConfigFlowText,
  PluginLoopbackCallbackResult,
  PluginLoopbackCallbackSession,
  PluginToolkit,
  PluginToolDefinition,
  PluginToolAnnotations,
  PluginToolModule,
  PluginToolContext,
  PluginToolStore,
  PluginToolResult,
  PluginProposal,
  PluginProposalFor,
  PluginProposalPayloads,
  PluginProposalType,
  PluginInputSlot,
  PluginInputSource,
  PluginHookContext,
  ReviewAgentOutputPayload,
  PluginHookHandler,
  PluginHookResult,
  PluginHookOptions,
  HookEventName,
  HookEnforce,
  PluginRpcContext,
  PluginRpcStore,
  PluginRpcHandler,
  PluginRpcOptions,
  PluginFormIssue,
  PluginFormValidator,
  PluginServiceDefinition,
  PluginReadServiceDefinition,
  PluginWriteServiceDefinition,
  PluginWriteServiceContext,
  PluginServiceContext,
  PluginServiceClient,
  PluginServiceGateway,
  PluginGatewayStreamEvent,
  PluginLlmDiagnostics,
  PluginProviderContinuation,
  PluginProviderSource,
  PluginProviderSourceAccountSummary,
  PluginProviderSourceContext,
  PluginProviderSourceCredentialStatus,
  PluginProviderSourceErrorClassification,
  PluginProviderSourceRefreshRequest,
  PluginProviderSourceRequestShape,
  PluginProviderSourceResolveRequest,
  PluginProviderSourceResolved,
  PluginProviderSourceUsageSummary,
  PluginEvaluationJson,
  PluginEvaluationValue,
  PluginEvaluationQuestion,
  PluginEvaluationQuestions,
  PluginEvaluationAnswer,
  PluginHttp,
  PluginWireModule,
  PluginImageWire,
  PluginSpeechWire,
  PluginTranscriptionWire,
  PluginMusicWire,
  PluginTextWire,
  PluginTextParams,
  PluginTextResult,
  PluginTextMessage,
  PluginTextStreamEvent,
  PluginProviderProtocol,
  PluginProviderConfig,
  PluginModelCapability,
  PluginModelRequestContext,
  PluginUsageSummary,
} from "./plugin-api.js";

export type {
  ExtensionPointIo,
  ExtensionPointId,
  ExtensionPointHandler,
  ExtensionHandlerContext,
  ExtensionServiceClient,
  ExtensionServiceDescriptor,
  ExtensionWorldModel,
  ExtensionWorldRecord,
  ExtensionWorldDimensions,
  ExtensionWorldI18nText,
  ExtensionDimensionValueSchema,
  ExtensionDimensionDefinition,
  ExtensionDimensionSnapshot,
  ExtensionDimensionSnapshotEntry,
  ExtensionWorldCharacter,
  ExtensionCharacterSchema,
  ExtensionAttributeDefinition,
  PluginExtensionApi,
  PluginExtensionDefinition,
  I18nText,
  PromptSegment,
  PromptSegmentInput,
  PromptFactValue,
  PromptWhen,
  PromptWhenClause,
  ChannelBridgeInput,
  ChannelBridgeOutput,
  ExtensionHistoryMessage,
  PromptHistoryTransformInput,
  PromptHistoryTransformOutput,
  HistoryCompactInput,
  HistoryCompactOutput,
  HistoryCompactSummary,
  MediaImageFlow,
  SessionWorldContextOutput,
  UiSlotName,
  UiSlotValue,
  UiSlotProjectionInput,
  StageBackdropModel,
  StageCastModel,
  StageChoicesModel,
  CharacterVisualModel,
  CharacterVisualCollectionModel,
  SessionSummaryEntry,
  SessionSummaryModel,
  StageMusicModel,
} from "./extension-points.js";
export { appendSummaryEntries } from "./session-summary.js";
export { mentionedCharacterIds } from "./character-mentions.js";
export type { MentionableCharacter } from "./character-mentions.js";
export { characterSheetSegments } from "./character-sheets.js";
export {
  actingCharacterOf,
  currentCharacterOf,
  primarySeat,
  seatCharacterIds,
} from "./seats.js";
export type { Seat, SeatCharacter, SeatController, SeatRole } from "./seats.js";
export type { TurnAction, TurnActionInteraction } from "./actions.js";
export {
  characterLabel,
  characterNameKey,
  describeUnresolvedCharacter,
  findCharacterAliasConflict,
  mergeCharacterAliases,
  resolveCharacter,
} from "./character-names.js";
export type { CharacterResolution, NamedCharacter } from "./character-names.js";

export type {
  StoryCues,
  StoryMessageSegment,
  StoryOutput,
  StorySegment,
  StorySegmentKind,
  StoryYield,
} from "./story-output.js";

export {
  createNarrativeReview,
  outsideDialogue,
  perspectiveError,
} from "./narrative-review.js";
export type { NarrativePerspective } from "./narrative-review.js";

/**
 * Bound provider work by a timeout while preserving the turn's cancellation
 * signal. The returned signal aborts as soon as either source aborts.
 */
export function abortSignalWithTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// ── String / list helpers ────────────────────────────────────────

/**
 * Coerce a value to a trimmed non-empty string or throw a descriptive error.
 *
 * @param value - Candidate value (typically from a manual payload / form).
 * @param field - Field name used in the error message.
 * @returns The trimmed string.
 */
export function normalizeRequiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * Trim a string and return it, or `undefined` when blank / non-string.
 */
export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

/**
 * Parse a finite number from a number or numeric string, else `undefined`.
 */
export function optionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Parse an integer from a number or numeric string, else `undefined`.
 */
export function optionalInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : undefined;
}

/**
 * Normalize a value into a trimmed, de-blanked string list (capped at 32
 * entries). Strings are split on comma / fullwidth-comma / newline; arrays keep
 * their string items. Anything else yields an empty list.
 */
export function splitList(value: unknown): string[] {
  const parts = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : typeof value === "string"
      ? value.split(/[,，\n]/)
      : [];
  return parts
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 32);
}

// ── Record helpers ───────────────────────────────────────────────

export interface CompactRecordOptions {
  /**
   * When `true`, empty arrays are dropped in addition to `undefined` values.
   * Defaults to `false` (only `undefined` values are dropped).
   */
  readonly dropEmptyArrays?: boolean;
}

/**
 * Return a new object with `undefined` values removed. When
 * `dropEmptyArrays` is set, empty-array values are removed too.
 */
export function compactRecord<T extends Record<string, unknown>>(
  value: T,
  options: CompactRecordOptions = {},
): Record<string, unknown> {
  const dropEmptyArrays = options.dropEmptyArrays === true;
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => {
      if (entry === undefined) return false;
      if (dropEmptyArrays && Array.isArray(entry)) return entry.length > 0;
      return true;
    }),
  );
}

// ── Manual-entity helpers ────────────────────────────────────────

/**
 * Dispatch a manual RPC payload to one of three entity shapes:
 *   1. `{entity}Json` — a JSON string (parsed; throws on invalid JSON)
 *   2. `{entity}Form` — a form object (converted via `fromForm`)
 *   3. `{entity}`     — a raw object
 *
 * Returns `undefined` when `payload` is not a plain object. Previously
 * copy-pasted as `read<Entity>Payload` across the manual-entity handlers.
 *
 * @param payload - The manual RPC payload (`ctx.manualPayload`).
 * @param entity - Entity name, e.g. `"blueprint"` reads `blueprintJson` /
 *   `blueprintForm` / `blueprint`.
 * @param fromForm - Converts a `{entity}Form` object into the raw entity shape.
 */
export function readManualEntity(
  payload: unknown,
  entity: string,
  fromForm: (form: Record<string, unknown>) => unknown,
): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const json = record[`${entity}Json`];
  if (typeof json === "string" && json.trim().length > 0) {
    try {
      return JSON.parse(json);
    } catch {
      throw new Error(`manualPayload.${entity}Json must be valid JSON`);
    }
  }
  const form = record[`${entity}Form`];
  if (form && typeof form === "object") {
    return fromForm(form as Record<string, unknown>);
  }
  return record[entity];
}

export interface EntityEnvelopeOptions {
  /** Entity name used in every error message, e.g. `"blueprint"`. */
  readonly entity: string;
  /** Identifier field name. Defaults to `"id"`. */
  readonly idField?: string;
  /** Pattern the identifier must match. */
  readonly idPattern: RegExp;
  /** Error message thrown when the identifier fails `idPattern`. */
  readonly idError: string;
  /**
   * Layer entity-specific fields onto the validated
   * `{ ...value, schemaVersion: 1, [idField]: id }` base before the size guard.
   */
  readonly build?: (base: Record<string, unknown>) => Record<string, unknown>;
}

/**
 * Validate the shared manual-entity envelope and return the normalized object.
 * Runs the checks every manual-entity handler repeats:
 *   1. `value` is a plain object (else `manualPayload.<entity> must be an object`)
 *   2. `value[idField]` is a non-empty string matching `idPattern`
 *   3. `value.schemaVersion` is absent or exactly 1
 *   4. the built object serializes to <= 64KB
 */
export function assertEntityEnvelope(
  value: unknown,
  options: EntityEnvelopeOptions,
): Record<string, unknown> {
  const { entity, idField = "id", idPattern, idError, build } = options;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`manualPayload.${entity} must be an object`);
  }
  const input = value as Record<string, unknown>;
  const id = normalizeRequiredString(input[idField], `${entity}.${idField}`);
  if (!idPattern.test(id)) {
    throw new Error(idError);
  }
  const schemaVersion = input.schemaVersion ?? 1;
  if (schemaVersion !== 1) {
    throw new Error(`${entity}.schemaVersion must be 1`);
  }
  const base: Record<string, unknown> = {
    ...input,
    schemaVersion: 1,
    [idField]: id,
  };
  const built = build ? build(base) : base;
  if (JSON.stringify(built).length > 65_536) {
    throw new Error(`${entity} is too large; max serialized size is 64KB`);
  }
  return built;
}

export { pickLocaleText } from "./locale-text.js";

// ── Proposal factory ─────────────────────────────────────────────

/**
 * Minimal handler-context shape required to build a proposal. A structural
 * subset of `FunctionHandlerContext` from the public runtime contract — kept local
 * so this package stays dependency-light and Public-API-only.
 */
export interface ProposalContext {
  readonly pluginId: string;
  readonly runtimeId?: string;
  readonly turnId: string;
  readonly sessionId: string;
}

/**
 * Construct a kernel `Proposal` envelope from a handler context.
 *
 * Mirrors the verbatim `makeProposal(ctx, now, type, payload)` helper that was
 * previously copy-pasted into multiple handlers.
 *
 * @param ctx - Handler context (provides ids).
 * @param now - ISO timestamp for the proposal.
 * @param type - Proposal type.
 * @param payload - Proposal payload.
 */
export function makeProposal<
  const T extends PluginProposalType,
  P extends PluginProposalPayloads[T],
>(
  ctx: ProposalContext,
  now: string,
  type: T,
  payload: P,
): PluginProposalFor<T> & { readonly payload: P } {
  // Type-check the payload; the host still validates the domain write at runtime.
  return {
    id: crypto.randomUUID(),
    type,
    source: {
      pluginId: ctx.pluginId,
      runtimeId: ctx.runtimeId ?? ctx.pluginId,
    },
    turnId: ctx.turnId,
    sessionId: ctx.sessionId,
    payload,
    timestamp: now,
  };
}

export { validateRandomIntRange } from "./random.js";

export type {
  FunctionStoreView,
  PluginTurnMessage,
  PluginDataWriter,
  PluginLogger,
  PluginRandom,
  JobStatusState,
  ProgressEffect,
  ProgressReporter,
  PluginFunctionContext,
  PluginFunctionHandler,
  PluginAgentGuardResult,
  PluginAgentGuard,
  PluginSessionView,
  PluginSetupRuntimeState,
  PluginExecutionOrigin,
  PluginExecutionInfo,
  PluginRuntimeActivation,
  PluginPlayerInputSubmission,
  PluginTurnDigest,
  PluginRecursiveCallDelta,
  PluginRuntimeStatus,
  PluginNestedRuntimeResult,
  PluginNestedTurnResult,
  PluginStopReason,
  PluginSubagentTarget,
  PluginSubagentRequest,
  PluginSubagentErrorCode,
  PluginSubagentResult,
  PluginAgents,
} from "./function-runtime.js";
export type {
  PluginMediaRef,
  PluginIngestUrlOptions,
  PluginMedia,
  PluginImageGenerateInput,
  PluginImageGenerateOutput,
  PluginImages,
  PluginSpeechGenerateInput,
  PluginSpeechGenerateOutput,
  PluginSpeechTranscribeInput,
  PluginSpeech,
  PluginMusicGenerateInput,
  PluginMusicGenerateOutput,
  PluginMusic,
  PluginAssetProgress,
} from "./media.js";
export type {
  HandlerResult,
  JsonSchema,
  JobStatusEffect,
  PluginFormInteraction,
  RuntimeDiagnostic,
  ObservabilityEffects,
  RuntimeEffects,
} from "./handler-result.js";

export { shortId, shortIdBatch, wordId, wordSlug } from "./short-id.js";
export {
  modelFacingJson,
  modelHiddenPaths,
  type ModelHiddenPath,
  type ModelHiddenReason,
} from "./model-facing.js";

export { labelText, translate } from "./messages.js";
export type {
  MessageParams,
  PluginMessageContext,
  PluginMessages,
} from "./messages.js";

export {
  overlayPluginDataValue,
  overlayPluginDataRows,
  type PluginDataOverlayRow,
} from "./proposal-overlay.js";

export { compareText } from "./compare-text.js";
export {
  isObjectiveAlias,
  normalizeObjectiveText,
  objectiveTextSimilarity,
} from "./objective-matching.js";
export { estimateTokens } from "./token-estimation.js";
export { rankTexts, searchExcerpt, searchTerms } from "./text-search.js";
export type { RankedText, RankTextsOptions } from "./text-search.js";

export {
  FRAMEWORK_TOOL_NAMES,
  FRAMEWORK_TOOL_CAPABILITIES,
  isDeclarativeFrameworkTool,
} from "./framework-tool-names.js";

export * from "./i18n.js";
export * from "./locale-registry.js";
export * from "./instruction-locale.js";
export * from "./character-schema.js";
export * from "./character-fields.js";
export * from "./json-text.js";
export * from "./tool.js";
export * from "./ui-tools.js";
export { fillNarrativeTemplate } from "./fill-narrative-template.js";

export * from "./character-field-values.js";
export type { MediaReference } from "./types.js";
export * from "./prompt-text.js";
export {
  DATA_OP_KINDS,
  applyDataOps,
  dataOpSchema,
  dataOpsSchema,
  type DataOp,
  type DataOpError,
  type DataOpErrorCode,
  type DataOpKind,
  type DataOpsCurrent,
  type DataOpsResult,
} from "./data-ops.js";
export { datasetKey } from "./dataset-key.js";
export type { SimpleCompletionAdapter } from "./completion-adapter.js";
export type TokenEstimator = (text: string) => number;

export * from "./action-schemas.js";
export * from "./story-schemas.js";
export * from "./story-context.js";
export * from "./orchestration-contracts.js";

export * from "./presentation.js";
