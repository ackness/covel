import { acquireLLMSlot, type LLMSlot } from "@covel/shared";
import { assertProviderCredentials } from "./provider-credentials.js";
import { withTextRequestDefaults } from "./adapters/request-defaults.js";
import { objectResponseFormat } from "./adapters/structured-output.js";
import {
  assertLlmRequestBudget,
  createLlmRequestScope,
  iterateLlmRequest,
  noteLlmRequestProgress,
  estimateTokens,
  getProviderProtocolDescriptor,
  resolveLlmTokenLimits,
  trimTrailingSlashes,
  type LLMResponseFormat,
  type LLMRequestDefaults,
  type LLMProviderWarning,
  type LLMRequestBudget,
} from "@covel/shared";
import type { ImageGenerationTarget } from "@covel/shared/plugin-runtime";
import type { ZodType } from "zod";
import type {
  EvaluationParams,
  EvaluationQuestions,
  EvaluationResult,
} from "@covel/shared";

import { AiProviderError } from "./errors.js";
import {
  describeCrossPluginWireOwner,
  describeUnavailableWire,
} from "./wire-lifecycle.js";
import {
  IMAGE_TOKEN_ESTIMATE,
  messagesForTarget,
  withoutImageBodies,
} from "./gateway-fallback-images.js";
import { readReasoningEffort } from "./reasoning-effort.js";
import {
  extractReasoningRequestFields,
  getProtocolDefinition,
} from "./protocol-registry.js";
import { withProviderWarnings } from "./provider-warnings.js";
import { projectCapabilityForBuiltinAdapter } from "./capability/adapter-support.js";
import { selectStrictTools } from "./capability/strict-tools.js";
import {
  resolveProviderOptions,
  validateParameterMetadata,
  type ProviderOptions,
} from "./provider-options.js";
import {
  assertSuccessfulFinishReason,
  withUnifiedFinishReason,
} from "./adapters/generation-completion.js";
import type { ProviderResolution } from "./provider-registry.js";
import type { SlotRegistry } from "./slot-registry.js";
import {
  applyRequestCapabilityOverlay,
  applySlotOverlay,
} from "./slot-overlay.js";
import {
  notifyStart,
  notifySuccess,
  notifyTargetAttempt,
  targetModel,
  targetProvider,
} from "./gateway-lifecycle.js";
import {
  handleTargetFailure,
  preparationFailure,
  prepareTargetAsync,
  createFailedAccountTracker,
  tryRefreshSourceTarget,
  withProviderSourceAccounts,
  type PreparedTarget,
} from "./gateway-fallback-chain.js";
import type {
  ProviderSourceAttemptContext,
  ProviderSourceResolver,
} from "./provider-source.js";
import {
  activeProviderSources,
  createGatewaySlotResolution,
  targetMetadata,
  resolveGatewayEmbeddingTarget,
} from "./gateway-slot-resolution.js";
import type {
  GatewayOptions,
  GatewaySlotResolutionDependencies,
} from "./gateway-slot-resolution.js";
import { createRunOperation } from "./gateway-run-operation.js";
import { DEFAULT_IMAGE_WIRE, getImageWire } from "./image/wire-registry.js";
import type { ImageGenerationResult } from "./image/types.js";
import { getMusicWire } from "./music/wire-registry.js";
import {
  DEFAULT_SPEECH_WIRE,
  DEFAULT_TRANSCRIPTION_WIRE,
  getSpeechWire,
  getTranscriptionWire,
} from "./speech/wire-registry.js";
import type {
  EmbeddingResult,
  PresetConfig,
  ProviderConfig,
  ProviderProtocol,
  ResolvedTarget,
  SpeechSynthesisResult,
  StreamEvent,
  TextMessage,
  ToolDefinition,
  TranscriptionResult,
  ModelRequestContext,
  MusicCompositionResult,
} from "./types.js";

function assertExplicitMediaWire(
  protocol: ProviderProtocol,
  wire: unknown,
  mode: "image" | "speech" | "transcription",
  provider: string,
): void {
  if (
    getProtocolDefinition(protocol)?.mediaWire === "explicit" &&
    !(typeof wire === "string" && wire)
  ) {
    throw new AiProviderError({
      code: "CONFIG_ERROR",
      message: `${getProviderProtocolDescriptor(protocol)?.label ?? protocol} ${mode} generation requires an explicitly configured ${mode}Wire; the built-in adapter for this protocol supports text generation only.`,
      provider,
      retriable: false,
    });
  }
}

/**
 * The message for a media wire the gateway could not use. A plugin's wire
 * that exists but serves only sessions in which its plugin is enabled names
 * that plugin, so the player knows what to turn on.
 */
function missingMediaWireMessage(
  kind: "image" | "speech" | "transcription" | "music",
  wireId: string,
  unknown: string,
  approvedInstanceOwner?: string,
): string {
  if (approvedInstanceOwner !== undefined) {
    const owner = describeCrossPluginWireOwner(
      kind,
      wireId,
      approvedInstanceOwner,
    );
    if (owner) {
      return `${kind} wire "${wireId}" belongs to plugin "${owner}" and cannot receive credentials from provider source plugin "${approvedInstanceOwner}".`;
    }
  }
  const unavailable = describeUnavailableWire(kind, wireId);
  if (!unavailable) return unknown;
  return unavailable.inSession
    ? `${kind} wire "${wireId}" is provided by the plugin "${unavailable.pluginId}", which is not enabled for this session. Enable that plugin to use this model.`
    : `${kind} wire "${wireId}" is provided by the plugin "${unavailable.pluginId}", which can only be used in a session that has enabled it.`;
}

interface GatewayDependencies {
  providerRegistry: GatewaySlotResolutionDependencies["providerRegistry"];
  providerSources?: ProviderSourceResolver;
  getProviderSources?: () => ProviderSourceResolver | undefined;
  presetRegistry: {
    resolveTextTarget(input: { presetId?: string }): ResolvedTarget;
    resolveEmbeddingTarget(input?: { presetId?: string }): ResolvedTarget;
    resolveTextTargetChain(input: { presetId?: string }): ResolvedTarget[];
    hasPreset?(id: string): boolean;
    addPreset?(preset: PresetConfig): void;
    removePreset?(id: string): void;
  };
  slotRegistry?: SlotRegistry;
}

export type { GatewayOptions } from "./gateway-slot-resolution.js";

/**
 * Create the high-level AI gateway.
 *
 * Provides generation and evaluation operations with shared provider routing.
 */
export function createGateway(deps: GatewayDependencies) {
  /**
   * Tracks which (slot, fallbackTag) pairs we've already warned about so a
   * misconfigured runtime doesn't spam stderr every turn. The set lives in
   * gateway closure — reset on server restart.
   */
  const warnedFallbacks = new Set<string>();

  const { resolveSlotOrPassthrough, withPresetMetadata, resolveSlot } =
    createGatewaySlotResolution(deps, warnedFallbacks);

  const { runOperation } = createRunOperation(deps, resolveSlotOrPassthrough);

  function resolveTextTargets(
    presetId: string | undefined,
    options: GatewayOptions | undefined,
    requestedId?: string,
  ): ResolvedTarget[] {
    const primary = deps.presetRegistry.resolveTextTarget({ presetId });
    if (options?.allowFallback === false) return [primary];

    // Fallback belongs to the requested role, independent of its selected model.
    // Resolve each fallback role through this request's bindings as well.
    const roles = Object.values(deps.slotRegistry?.listSlots() ?? {});
    const baseId = requestedId
      ? deps.slotRegistry?.resolveSlot(requestedId)
      : undefined;
    const policy = deps.presetRegistry.resolveTextTargetChain({
      presetId: baseId ?? presetId,
    });
    const seen = new Set([primary.preset?.id]);
    const targets = [primary];
    for (const fallback of policy.slice(1)) {
      const role = roles.find((slot) => slot.presetId === fallback.preset?.id);
      const id = role
        ? resolveSlotOrPassthrough(role.slotId, role.tag, options)
        : fallback.preset?.id;
      const target = deps.presetRegistry.resolveTextTarget({ presetId: id });
      if ((target.preset?.tag ?? "text") !== (primary.preset?.tag ?? "text"))
        continue;
      if (seen.has(target.preset?.id)) continue;
      seen.add(target.preset?.id);
      targets.push(target);
    }
    return targets;
  }

  async function evaluate<
    const Q extends EvaluationQuestions,
    const R extends "fail" | "omit" = "fail",
  >(
    input: Omit<EvaluationParams<Q, R>, "model"> & { presetId?: string },
    options?: GatewayOptions,
  ): Promise<EvaluationResult<Q, R> & { provider: string }> {
    return runOperation(
      {
        presetId: input.presetId ?? "evaluation",
        mode: "evaluate",
        fallbackTag: "evaluation",
        resolveTargets: (presetId) =>
          resolveTextTargets(presetId, options, input.presetId ?? "evaluation"),
        execute: async (target, resolved) => {
          options?.signal?.throwIfAborted();
          const modes =
            target.preset?.supportedModes ?? target.profile.supportedModes;
          if (!modes.includes("evaluate") || !resolved.adapter.evaluate) {
            throw new AiProviderError({
              code: "CONFIG_ERROR",
              message: "Selected model does not support evaluation.",
              provider: targetProvider(target),
              model: targetModel(target),
              retriable: false,
            });
          }
          const result = await resolved.adapter.evaluate(
            configWithSignal(resolved.config, options, {
              provider: targetProvider(target),
              protocol: resolved.protocol,
            }),
            {
              model: targetModel(target),
              state: input.state,
              questions: input.questions,
              ...(input.onRefusal !== undefined
                ? { onRefusal: input.onRefusal }
                : {}),
            },
            {
              profile: target.profile,
              preset: target.preset,
              mode: "evaluate",
            },
          );
          return { ...result, provider: targetProvider(target) };
        },
        resolveUsage: (result) => result.usage,
      },
      options,
    );
  }

  async function generateText(
    input: {
      presetId?: string;
      messages: TextMessage[];
      instructionLocale?: "en" | "zh";
      tools?: ToolDefinition[];
      defaults?: LLMRequestDefaults;
      responseFormat?: LLMResponseFormat;
      providerRequestMetadata?: Record<string, unknown>;
      providerOptions?: ProviderOptions;
      promptCacheKey?: string;
    },
    options?: GatewayOptions,
  ) {
    let metadataTarget: string | undefined;
    let initialTarget: ResolvedTarget | undefined;
    return runOperation(
      {
        presetId: input.presetId,
        mode: "text",
        fallbackTag: "text",
        resolveTargets: (presetId) =>
          resolveTextTargets(presetId, options, input.presetId),
        execute: async (target, resolved, primary) => {
          metadataTarget ??= metadataTargetIdentity(target, resolved);
          const request = prepareTextMetadata(
            target,
            resolved,
            {
              ...input,
              messages: messagesForTarget(input.messages, target, primary),
            },
            options,
            metadataTarget,
            (initialTarget ??= target),
          );
          const result = await resolved.adapter.generateText(
            configWithSignal(resolved.config, options, {
              provider: targetProvider(target),
              protocol: resolved.protocol,
            }),
            {
              model: targetModel(target),
              messages: request.messages,
              instructionLocale: input.instructionLocale,
              tools: request.tools,
              defaults: input.defaults,
              responseFormat: input.responseFormat,
              providerRequestMetadata: request.metadata,
              promptCacheKey: input.promptCacheKey,
            },
            textContext(target, resolved, "text"),
          );
          assertSuccessfulFinishReason(
            result.finishReason,
            targetProvider(target),
            result.usage,
          );
          return {
            ...withProviderWarnings(
              withUnifiedFinishReason(result),
              request.warnings,
            ),
            model: targetModel(target),
            provider: targetProvider(target),
          };
        },
        resolveUsage: (r) => r.usage,
      },
      options,
    );
  }

  async function generateObject<TObject>(
    input: {
      presetId?: string;
      schema: ZodType<TObject>;
      messages: TextMessage[];
      instructionLocale?: "en" | "zh";
      providerRequestMetadata?: Record<string, unknown>;
      providerOptions?: ProviderOptions;
    },
    options?: GatewayOptions,
  ) {
    let metadataTarget: string | undefined;
    let initialTarget: ResolvedTarget | undefined;
    return runOperation(
      {
        presetId: input.presetId,
        // Object generation shares the text slot's fallback tag — the slot
        // resolver has no separate "object" tag.
        mode: "object",
        fallbackTag: "text",
        resolveTargets: (presetId) =>
          resolveTextTargets(presetId, options, input.presetId),
        execute: async (target, resolved, primary) => {
          metadataTarget ??= metadataTargetIdentity(target, resolved);
          const request = prepareTextMetadata(
            target,
            resolved,
            {
              ...input,
              messages: messagesForTarget(input.messages, target, primary),
            },
            options,
            metadataTarget,
            (initialTarget ??= target),
          );
          const result = await resolved.adapter.generateObject(
            configWithSignal(resolved.config, options, {
              provider: targetProvider(target),
              protocol: resolved.protocol,
            }),
            {
              model: targetModel(target),
              schema: input.schema,
              messages: request.messages,
              instructionLocale: input.instructionLocale,
              providerRequestMetadata: request.metadata,
            },
            textContext(target, resolved, "object"),
          );
          assertSuccessfulFinishReason(
            result.finishReason,
            targetProvider(target),
            result.usage,
          );
          return {
            ...withProviderWarnings(
              withUnifiedFinishReason(result),
              request.warnings,
            ),
            model: targetModel(target),
            provider: targetProvider(target),
          };
        },
        resolveUsage: (r) => r.usage,
      },
      options,
    );
  }

  async function* streamText(
    input: {
      presetId?: string;
      messages: TextMessage[];
      instructionLocale?: "en" | "zh";
      tools?: ToolDefinition[];
      defaults?: LLMRequestDefaults;
      responseFormat?: LLMResponseFormat;
      providerRequestMetadata?: Record<string, unknown>;
      providerOptions?: ProviderOptions;
      promptCacheKey?: string;
    },
    options?: GatewayOptions,
  ): AsyncIterable<StreamEvent> {
    const scope = createLlmRequestScope({
      budget: options?.requestBudget,
      signal: options?.signal,
    });
    let cleanup = () => {};
    let finishedScope = false;
    const finishScope = () => {
      if (finishedScope) return;
      finishedScope = true;
      cleanup();
      scope.dispose();
    };
    try {
      cleanup = applySlotOverlay(deps, options?.slotOverrides);
      for await (const event of streamTextInner(input, {
        ...options,
        requestBudget: scope.budget,
        signal: scope.signal,
      })) {
        // Output keeps the request alive; only silence reaches the deadline.
        if (
          event.type === "tool-call" ||
          event.type === "tool-argument-delta" ||
          (event.type === "text-delta" && event.textDelta.length > 0) ||
          (event.type === "reasoning-delta" && event.reasoningDelta.length > 0)
        )
          noteLlmRequestProgress(scope.budget);
        // `done` is the terminal event after notifySuccess; release the request
        // scope and slot overlay before handing it to the consumer.
        if (event.type === "done") finishScope();
        yield event;
      }
    } finally {
      finishScope();
    }
  }

  async function* streamTextInner(
    input: {
      presetId?: string;
      messages: TextMessage[];
      instructionLocale?: "en" | "zh";
      tools?: ToolDefinition[];
      defaults?: LLMRequestDefaults;
      responseFormat?: LLMResponseFormat;
      providerRequestMetadata?: Record<string, unknown>;
      providerOptions?: ProviderOptions;
      promptCacheKey?: string;
    },
    options: GatewayOptions & {
      signal: AbortSignal;
      requestBudget: LLMRequestBudget;
    },
  ): AsyncIterable<StreamEvent> {
    const resolvedTargets = resolveTextTargets(
      resolveSlotOrPassthrough(input.presetId, "text", options),
      options,
      input.presetId,
    ).map((target, index) =>
      applyRequestCapabilityOverlay(
        target,
        input.presetId,
        options?.slotOverrides,
        options?.capabilityOverridePolicy ?? "restrict-only",
        index === 0,
      ),
    );
    let lastError: AiProviderError | null = null;
    const failedAccounts = createFailedAccountTracker();
    const providerSources = activeProviderSources(deps);
    const targets = await withProviderSourceAccounts(
      resolvedTargets,
      providerSources,
      options.signal,
    );
    const sharedState: {
      metadataTarget: string | undefined;
      initialTarget: ResolvedTarget | undefined;
      // Argument fragments do not stop a fallback, but the consumer must learn
      // that the next target starts the response over.
      streamedArguments: boolean;
    } = {
      metadataTarget: undefined,
      initialTarget: undefined,
      streamedArguments: false,
    };

    async function* streamTargetWithRefresh(args: {
      readonly target: ResolvedTarget;
      readonly primaryTarget: ResolvedTarget;
      readonly provider: string;
      readonly startTime: number;
      readonly targetState: {
        resolved: ProviderResolution;
        sourceAttempt: ProviderSourceAttemptContext | undefined;
        emittedDelta: boolean;
      };
    }): AsyncGenerator<StreamEvent, boolean> {
      const { target, primaryTarget, provider, startTime, targetState } = args;
      notifyTargetAttempt(options?.onTargetAttempt, target);
      assertProviderCredentials(provider, targetState.resolved);
      let refreshedOnce = false;
      let started = false;

      while (true) {
        let slot: LLMSlot | undefined;
        try {
          slot = await acquireLLMSlot(options.signal, options.onQueueStart);
          if (options?.requestBudget) {
            assertLlmRequestBudget(options.requestBudget, {
              signal: options.signal,
              requireAttempt: true,
            });
          }
          const resolved = targetState.resolved;
          sharedState.metadataTarget ??= metadataTargetIdentity(
            target,
            resolved,
          );
          const request = prepareTextMetadata(
            target,
            resolved,
            {
              ...input,
              messages: messagesForTarget(
                input.messages,
                target,
                primaryTarget,
              ),
            },
            options,
            sharedState.metadataTarget,
            (sharedState.initialTarget ??= target),
          );
          if (!started) {
            started = true;
            await notifyStart(
              resolved.hooks,
              provider,
              resolved.protocol,
              "stream",
              targetModel(target),
              options?.traceId,
              options,
            );
          }
          let completion: Extract<StreamEvent, { type: "done" }> | undefined;
          if (sharedState.streamedArguments) {
            sharedState.streamedArguments = false;
            yield { type: "stream-reset" };
          }

          for await (const event of iterateLlmRequest(
            resolved.adapter.streamText(
              configWithSignal(resolved.config, options, {
                provider: targetProvider(target),
                protocol: resolved.protocol,
              }),
              {
                model: targetModel(target),
                messages: request.messages,
                instructionLocale: input.instructionLocale,
                tools: request.tools,
                defaults: input.defaults,
                responseFormat: input.responseFormat,
                providerRequestMetadata: request.metadata,
                promptCacheKey: input.promptCacheKey,
              },
              textContext(target, resolved, "stream"),
            ),
            options?.signal,
          )) {
            if (
              (event.type === "text-delta" && event.textDelta.length > 0) ||
              (event.type === "reasoning-delta" &&
                event.reasoningDelta.length > 0) ||
              event.type === "tool-call"
            ) {
              targetState.emittedDelta = true;
            }
            if (event.type === "tool-argument-delta") {
              sharedState.streamedArguments = true;
            }
            if (event.type === "done") {
              assertSuccessfulFinishReason(
                event.finishReason,
                provider,
                event.usage,
              );
              completion = withProviderWarnings(
                withUnifiedFinishReason(event),
                request.warnings,
              );
              continue;
            }
            yield event;
          }

          if (!completion) {
            throw new AiProviderError({
              code: "PROVIDER_ERROR",
              message: "Provider stream ended without a done event",
              provider,
              model: targetModel(target),
              retriable: true,
            });
          }

          // Release the LLM concurrency slot as soon as the upstream stream ends
          // so slow consumer processing or iterator abandonment after `done`
          // never holds a process-wide slot.
          slot.release();

          await notifySuccess(
            resolved.hooks,
            provider,
            resolved.protocol,
            "stream",
            targetModel(target),
            completion.usage,
            Date.now() - startTime,
            options?.traceId,
            options,
          );
          yield completion;
          return true;
        } catch (error) {
          slot?.release();
          slot = undefined;
          if (
            !targetState.emittedDelta &&
            !sharedState.streamedArguments &&
            !refreshedOnce &&
            targetState.sourceAttempt
          ) {
            const refreshed = await tryRefreshSourceTarget({
              providerRegistry: deps.providerRegistry,
              providerSources,
              provider,
              mode: "stream",
              model: targetModel(target),
              sourceAttempt: targetState.sourceAttempt,
              error,
              signal: options.signal,
            });
            if (refreshed) {
              refreshedOnce = true;
              targetState.resolved = refreshed.resolved;
              targetState.sourceAttempt = refreshed.sourceAttempt;
              continue;
            }
          }
          throw error;
        } finally {
          slot?.release();
        }
      }
    }

    for (const [index, target] of targets.entries()) {
      let prepared;
      try {
        prepared = await prepareTargetAsync(
          deps.providerRegistry,
          providerSources,
          target,
          "stream",
          options,
        );
      } catch (error) {
        lastError = preparationFailure(
          error,
          target,
          options,
          index < targets.length - 1,
        );
        continue;
      }
      const provider = prepared.provider;
      const targetState = {
        resolved: prepared.resolved,
        sourceAttempt: prepared.sourceAttempt,
        emittedDelta: false,
      };
      if (failedAccounts.has(provider, targetState.resolved)) continue;

      const startTime = Date.now();
      try {
        if (
          yield* streamTargetWithRefresh({
            target,
            primaryTarget: targets[0]!,
            provider,
            startTime,
            targetState,
          })
        ) {
          return;
        }
      } catch (error) {
        // Once a delta has been emitted we can no longer retry on another
        // provider — the consumer has already seen partial output.
        lastError = await handleTargetFailure({
          error,
          resolved: targetState.resolved,
          provider,
          mode: "stream",
          target,
          startTime,
          options,
          canFallback: !targetState.emittedDelta && index < targets.length - 1,
          previous: lastError,
          sourceAttempt: targetState.sourceAttempt,
          failedAccounts,
        });
      }
    }

    if (lastError) throw lastError;
  }

  async function embed(
    input: {
      presetId?: string;
      values: string[];
      /** Reject configuration drift before sending vectors to a locked index. */
      expectedModelId?: string;
      expectedConfiguration?: {
        baseUrl?: string;
        protocol: string;
        embeddingFormat?: unknown;
      };
      providerRequestMetadata?: Record<string, unknown>;
    },
    options?: GatewayOptions,
  ): Promise<EmbeddingResult> {
    if (!input.values?.length) {
      throw new AiProviderError({
        code: "CONFIG_ERROR",
        message: "embed() requires at least one value",
        provider: "unknown",
        retriable: false,
      });
    }

    return runOperation(
      {
        presetId: input.presetId,
        mode: "embed",
        fallbackTag: "embedding",
        resolveTargets: (presetId) => {
          const target = resolveGatewayEmbeddingTarget(
            deps.presetRegistry,
            presetId,
            input.presetId,
            options,
          );
          const modelId = `${target.profile.provider}/${target.profile.model}`;
          if (
            input.expectedModelId !== undefined &&
            input.expectedModelId !== modelId
          ) {
            throw new AiProviderError({
              code: "CONFIG_ERROR",
              message: `Embedding model changed: expected ${input.expectedModelId}, resolved ${modelId}`,
              provider: target.profile.provider,
              model: target.profile.model,
              retriable: false,
            });
          }
          return [target];
        },
        // Embed routes differently from the text path: via the preset (which
        // carries baseUrl/protocol) when available, else via the embed
        // profile's bare provider name — the provider registry fills in
        // baseUrl/protocol from its registered defaults. Request keys bind to
        // the profile provider.
        prepare: async (target, opts) => {
          const providerSources = activeProviderSources(deps);
          let prepared: PreparedTarget;
          if (target.preset?.source) {
            prepared = await prepareTargetAsync(
              deps.providerRegistry,
              providerSources,
              target,
              "embed",
              opts,
            );
          } else {
            const routingTarget = target.preset ?? {
              provider: target.profile.provider,
            };
            let resolved = deps.providerRegistry.resolve(routingTarget, {
              mode: "embed",
            });
            if (opts?.apiKeys || opts?.envApiKeys) {
              resolved = deps.providerRegistry.withApiKeys(
                resolved,
                opts.apiKeys ?? {},
                target.profile.provider,
                opts.envApiKeys,
              );
            }
            prepared = { provider: targetProvider(target), resolved };
          }
          const { resolved } = prepared;
          const expected = input.expectedConfiguration;
          if (
            expected &&
            ((typeof resolved.config.baseUrl === "string"
              ? trimTrailingSlashes(resolved.config.baseUrl)
              : undefined) !== expected.baseUrl ||
              resolved.protocol !== expected.protocol ||
              (target.preset?.embeddingFormat ?? "openai") !==
                (expected.embeddingFormat ?? "openai"))
          )
            throw new AiProviderError({
              code: "CONFIG_ERROR",
              message:
                "Embedding endpoint or encoding changed for the locked model",
              provider: targetProvider(target),
              model: targetModel(target),
              retriable: false,
            });
          return prepared;
        },
        execute: async (target, resolved) => {
          // Merge slot-level embeddingFormat into the per-call metadata so the
          // adapter can dispatch (e.g. Nemotron multimodal wrapping).
          const providerRequestMetadata: Record<string, unknown> = {
            ...(target.preset?.embeddingFormat !== undefined
              ? { embeddingFormat: target.preset.embeddingFormat }
              : {}),
            ...input.providerRequestMetadata,
          };
          return resolved.adapter.embed(
            configWithSignal(resolved.config, options),
            {
              model: target.profile.model,
              values: input.values,
              providerRequestMetadata,
            },
            { profile: target.profile, preset: target.preset, mode: "embed" },
          );
        },
      },
      options,
    );
  }

  async function synthesizeSpeech(
    input: {
      presetId?: string;
      text: string;
      voice?: string;
      format?: string;
      providerRequestMetadata?: Record<string, unknown>;
    },
    options?: GatewayOptions,
  ): Promise<SpeechSynthesisResult & { model: string; provider: string }> {
    return runOperation(
      {
        // Default to the conventional "speech" slot so an omitted presetId
        // enters the named-slot → speech-tag fallback chain instead of
        // passing `undefined` through to the default (text) slot.
        presetId: input.presetId ?? "speech",
        mode: "speech",
        fallbackTag: "speech",
        resolveTargets: (presetId) => [
          deps.presetRegistry.resolveTextTarget({ presetId }),
        ],
        execute: async (target, resolved) => {
          const slotMeta = target.preset?.providerRequestMetadata;
          assertExplicitMediaWire(
            resolved.protocol,
            slotMeta?.speechWire,
            "speech",
            targetProvider(target),
          );
          const wireId =
            typeof slotMeta?.speechWire === "string" && slotMeta.speechWire
              ? slotMeta.speechWire
              : DEFAULT_SPEECH_WIRE;
          const wire = getSpeechWire(wireId, resolved.approvedInstanceOwner);
          if (!wire) {
            throw new AiProviderError({
              code: "CONFIG_ERROR",
              message: missingMediaWireMessage(
                "speech",
                wireId,
                `unknown speech wire "${wireId}" — register it via registerSpeechWire() or fix llm.toml providerRequestMetadata.speechWire`,
                resolved.approvedInstanceOwner,
              ),
              provider: targetProvider(target),
              retriable: false,
            });
          }
          const result = await wire.synthesize(
            configWithSignal(resolved.config, options),
            {
              model: targetModel(target),
              text: input.text,
              ...(input.voice ? { voice: input.voice } : {}),
              ...(input.format ? { format: input.format } : {}),
              // Per-call metadata overrides slot defaults. Not routed through
              // withPresetMetadata — that also folds in parameterOverrides,
              // which are text-generation params that don't belong in a
              // speech request body.
              providerRequestMetadata: {
                ...slotMeta,
                ...input.providerRequestMetadata,
              },
            },
            { profile: target.profile, preset: target.preset, mode: "speech" },
          );
          return {
            ...result,
            model: targetModel(target),
            provider: targetProvider(target),
          };
        },
        resolveUsage: (r) => r.usage,
      },
      options,
    );
  }

  async function composeMusic(
    input: {
      presetId?: string;
      prompt: string;
      lyrics?: string;
      instrumental?: boolean;
      durationSeconds?: number;
      format?: string;
      providerRequestMetadata?: Record<string, unknown>;
    },
    options?: GatewayOptions,
  ): Promise<MusicCompositionResult & { model: string; provider: string }> {
    return runOperation(
      {
        // The conventional "music" slot, then any slot tagged `music`. A
        // speech slot also outputs audio, and is never a fallback for this.
        presetId: input.presetId ?? "music",
        mode: "music",
        fallbackTag: "music",
        resolveTargets: (presetId) => [
          deps.presetRegistry.resolveTextTarget({ presetId }),
        ],
        execute: async (target, resolved) => {
          const slotMeta = target.preset?.providerRequestMetadata;
          // No default wire: music providers share no request format.
          const wireId =
            typeof slotMeta?.musicWire === "string" ? slotMeta.musicWire : "";
          const wire = wireId
            ? getMusicWire(wireId, resolved.approvedInstanceOwner)
            : null;
          if (!wire) {
            throw new AiProviderError({
              code: "CONFIG_ERROR",
              message: wireId
                ? missingMediaWireMessage(
                    "music",
                    wireId,
                    `unknown music wire "${wireId}" — register it via registerMusicWire() or fix llm.toml providerRequestMetadata.musicWire`,
                    resolved.approvedInstanceOwner,
                  )
                : "no music wire configured — set llm.toml providerRequestMetadata.musicWire to a registered music wire",
              provider: targetProvider(target),
              retriable: false,
            });
          }
          const result = await wire.compose(
            configWithSignal(resolved.config, options),
            {
              model: targetModel(target),
              prompt: input.prompt,
              ...(input.lyrics ? { lyrics: input.lyrics } : {}),
              ...(input.instrumental !== undefined
                ? { instrumental: input.instrumental }
                : {}),
              ...(input.durationSeconds !== undefined
                ? { durationSeconds: input.durationSeconds }
                : {}),
              ...(input.format ? { format: input.format } : {}),
              // Per-call metadata overrides slot defaults, as for speech.
              providerRequestMetadata: {
                ...slotMeta,
                ...input.providerRequestMetadata,
              },
            },
            { profile: target.profile, preset: target.preset, mode: "music" },
          );
          return {
            ...result,
            model: targetModel(target),
            provider: targetProvider(target),
          };
        },
        resolveUsage: (r) => r.usage,
      },
      options,
    );
  }

  async function transcribeAudio(
    input: {
      presetId?: string;
      audio: { data: Uint8Array; mimeType: string; fileName?: string };
      providerRequestMetadata?: Record<string, unknown>;
    },
    options?: GatewayOptions,
  ): Promise<TranscriptionResult & { model: string; provider: string }> {
    return runOperation(
      {
        presetId: input.presetId ?? "transcription",
        mode: "transcription",
        fallbackTag: "transcription",
        resolveTargets: (presetId) => [
          deps.presetRegistry.resolveTextTarget({ presetId }),
        ],
        execute: async (target, resolved) => {
          const slotMeta = target.preset?.providerRequestMetadata;
          assertExplicitMediaWire(
            resolved.protocol,
            slotMeta?.transcriptionWire,
            "transcription",
            targetProvider(target),
          );
          const wireId =
            typeof slotMeta?.transcriptionWire === "string" &&
            slotMeta.transcriptionWire
              ? slotMeta.transcriptionWire
              : DEFAULT_TRANSCRIPTION_WIRE;
          const wire = getTranscriptionWire(
            wireId,
            resolved.approvedInstanceOwner,
          );
          if (!wire) {
            throw new AiProviderError({
              code: "CONFIG_ERROR",
              message: missingMediaWireMessage(
                "transcription",
                wireId,
                `unknown transcription wire "${wireId}" — register it via registerTranscriptionWire() or fix llm.toml providerRequestMetadata.transcriptionWire`,
                resolved.approvedInstanceOwner,
              ),
              provider: targetProvider(target),
              retriable: false,
            });
          }
          const result = await wire.transcribe(
            configWithSignal(resolved.config, options),
            {
              model: targetModel(target),
              audio: input.audio,
              providerRequestMetadata: {
                ...slotMeta,
                ...input.providerRequestMetadata,
              },
            },
            {
              profile: target.profile,
              preset: target.preset,
              mode: "transcription",
            },
          );
          return {
            ...result,
            model: targetModel(target),
            provider: targetProvider(target),
          };
        },
        resolveUsage: (r) => r.usage,
      },
      options,
    );
  }

  async function generateImage(
    input: {
      presetId?: string;
      prompt: string;
      negativePrompt?: string;
      size?: string;
      quality?: string;
      n?: number;
      background?: "transparent" | "opaque";
      providerRequestMetadata?: Record<string, unknown>;
    },
    options?: GatewayOptions,
  ): Promise<
    ImageGenerationResult & {
      model: string;
      provider: string;
      target: ImageGenerationTarget;
    }
  > {
    return runOperation(
      {
        // The image role is an exact binding, independent of the text default.
        presetId: input.presetId ?? "image",
        mode: "image",
        fallbackTag: "image",
        resolveTargets: (presetId) => [
          deps.presetRegistry.resolveTextTarget({ presetId }),
        ],
        execute: async (target, resolved) => {
          const slotMeta = target.preset?.providerRequestMetadata;
          assertExplicitMediaWire(
            resolved.protocol,
            slotMeta?.imageWire,
            "image",
            targetProvider(target),
          );
          const wireId =
            typeof slotMeta?.imageWire === "string" && slotMeta.imageWire
              ? slotMeta.imageWire
              : DEFAULT_IMAGE_WIRE;
          const wire = getImageWire(wireId, resolved.approvedInstanceOwner);
          if (!wire) {
            throw new AiProviderError({
              code: "CONFIG_ERROR",
              message: missingMediaWireMessage(
                "image",
                wireId,
                `unknown image wire "${wireId}" — register it via registerImageWire() or fix llm.toml providerRequestMetadata.imageWire`,
                resolved.approvedInstanceOwner,
              ),
              provider: targetProvider(target),
              retriable: false,
            });
          }
          const generationTarget: ImageGenerationTarget = {
            provider: targetProvider(target),
            model: targetModel(target),
            protocol: target.preset?.protocol ?? resolved.protocol,
            baseUrl: resolved.config.baseUrl ?? target.preset?.baseUrl,
            metadata: structuredClone(targetMetadata(target)),
          };
          const result = await wire.generate(
            configWithSignal(resolved.config, options),
            {
              model: targetModel(target),
              prompt: input.prompt,
              negativePrompt: input.negativePrompt,
              size: input.size,
              quality: input.quality,
              n: input.n,
              background: input.background,
              // Per-call metadata overrides slot defaults. Not routed through
              // withPresetMetadata — that also folds in parameterOverrides,
              // which are text-generation params that don't belong in an
              // image request body.
              providerRequestMetadata: {
                ...slotMeta,
                ...input.providerRequestMetadata,
              },
            },
            { profile: target.profile, preset: target.preset, mode: "image" },
          );
          return {
            ...result,
            target: generationTarget,
            model: targetModel(target),
            provider: targetProvider(target),
          };
        },
        resolveUsage: (r) => r.usage,
      },
      options,
    );
  }

  return {
    evaluate,
    generateText,
    generateObject,
    streamText,
    embed,
    synthesizeSpeech,
    transcribeAudio,
    composeMusic,
    generateImage,
    resolveSlot,
  };

  // ── Internal helpers ─────────────────────────────────────────────

  function metadataTargetIdentity(
    target: ResolvedTarget,
    resolved: ProviderResolution,
  ): string {
    return JSON.stringify([
      targetProvider(target),
      resolved.protocol,
      resolved.config.baseUrl ?? null,
    ]);
  }

  function textContext(
    target: ResolvedTarget,
    resolved: ProviderResolution,
    mode: "text" | "object" | "stream",
  ): ModelRequestContext {
    const preset = target.preset;
    return {
      profile: target.profile,
      preset:
        resolved.usesBuiltinAdapter && preset?.capability
          ? {
              ...preset,
              capability: projectCapabilityForBuiltinAdapter(
                preset.capability,
                resolved.protocol,
                "text",
              ),
            }
          : preset,
      mode,
    };
  }

  function prepareTextMetadata(
    target: ResolvedTarget,
    resolved: ProviderResolution,
    input: {
      presetId?: string;
      messages: TextMessage[];
      instructionLocale?: "en" | "zh";
      tools?: ToolDefinition[];
      schema?: ZodType;
      defaults?: LLMRequestDefaults;
      responseFormat?: LLMResponseFormat;
      providerRequestMetadata?: Record<string, unknown>;
      providerOptions?: ProviderOptions;
      promptCacheKey?: string;
    },
    options: GatewayOptions | undefined,
    metadataTarget: string,
    initialTarget: ResolvedTarget,
  ): {
    /** The messages this target is sent: see `messagesForTarget`. */
    messages: TextMessage[];
    tools: ToolDefinition[] | undefined;
    metadata: Record<string, unknown>;
    warnings: LLMProviderWarning[];
  } {
    const provider = targetProvider(target);
    const capability = textContext(target, resolved, "text").preset?.capability;
    if (
      input.tools?.length &&
      capability?.features &&
      !capability.features.includes("function_calling")
    ) {
      throw new AiProviderError({
        code: "CONFIG_ERROR",
        provider,
        model: targetModel(target),
        retriable: false,
        message:
          "This target does not support function calling. Select a tool-capable text model for agent submission.",
        details: { unsupportedCapability: "function_calling" },
      });
    }
    const selected = selectStrictTools(
      input.tools,
      capability?.strictTools,
      {
        provider,
        model: targetModel(target),
        protocol: resolved.protocol,
        baseUrl: resolved.config.baseUrl,
      },
      resolved.usesBuiltinAdapter === true,
    );
    const presetOptions = resolveProviderOptions(
      target.preset?.providerOptions,
      provider,
      resolved.protocol,
    );
    const callOptions = resolveProviderOptions(
      input.providerOptions,
      provider,
      resolved.protocol,
    );
    const warnings = [
      ...presetOptions.warnings,
      ...callOptions.warnings,
      ...selected.warnings,
    ];
    let callMetadata = input.providerRequestMetadata;
    if (
      metadataTarget !== metadataTargetIdentity(target, resolved) &&
      callMetadata
    ) {
      // Unscoped wire extensions belong to the original target. Portable
      // generation settings can cross providers; native fields cannot.
      const { parameterOverrides, ...native } = callMetadata;
      callMetadata =
        parameterOverrides === undefined ? {} : { parameterOverrides };
      if (Object.keys(native).length)
        warnings.push({
          type: "compatibility",
          feature: "providerRequestMetadata",
          message:
            "Unscoped provider metadata was omitted after fallback changed the provider, protocol or endpoint. Use providerOptions to configure each target.",
        });
    }
    let metadata =
      withPresetMetadata(
        target,
        { ...callMetadata, ...callOptions.metadata },
        input.presetId,
        options,
        {
          ...target.preset?.providerRequestMetadata,
          ...presetOptions.metadata,
        },
      ) ?? {};
    warnings.push(
      ...validateParameterMetadata(metadata, provider, resolved.protocol),
    );
    if (initialTarget !== target) {
      const parameters = metadata.parameterOverrides as
        { maxOutputTokens?: number } | undefined;
      const limits = resolveLlmTokenLimits({
        ...target.preset?.capability,
        contextWindow:
          target.preset?.capability?.contextWindow ??
          target.profile.contextWindow,
        requestedMaxOutputTokens: parameters?.maxOutputTokens,
      });
      // An image is not text: its base64 body would count as hundreds of
      // thousands of tokens and no fallback model would ever fit.
      const images = withoutImageBodies(input.messages);
      const inputTokens =
        images.count * IMAGE_TOKEN_ESTIMATE +
        estimateTokens(
          JSON.stringify({
            messages: images.messages,
            tools: input.tools,
            responseFormat:
              input.responseFormat ??
              (input.schema
                ? objectResponseFormat(input.schema, provider)
                : undefined),
          }),
        );
      if (inputTokens + limits.maxOutputTokens > limits.contextWindow) {
        throw new AiProviderError({
          code: "PROVIDER_ERROR",
          provider,
          model: targetModel(target),
          retriable: false,
          message: `Fallback model ${targetModel(target)} cannot fit the request: estimated ${inputTokens} input tokens plus ${limits.maxOutputTokens} output tokens exceed its ${limits.contextWindow} context window.`,
          details: {
            fallbackSkipped: true,
            inputTokens,
            contextWindow: limits.contextWindow,
            maxOutputTokens: limits.maxOutputTokens,
          },
        });
      }
    }
    if (resolved.usesBuiltinAdapter) {
      metadata =
        withTextRequestDefaults(
          {
            model: targetModel(target),
            messages: input.messages,
            defaults: input.defaults,
            providerRequestMetadata: metadata,
          },
          textContext(target, resolved, "text"),
          resolved.protocol,
          (message) =>
            warnings.push({
              type: "compatibility",
              feature: "reasoningEffort",
              message,
            }),
        ).providerRequestMetadata ?? metadata;
    }
    const reasoningEffort = readReasoningEffort(metadata);
    if (
      resolved.usesBuiltinAdapter &&
      reasoningEffort &&
      reasoningEffort !== "provider-default" &&
      Object.keys(
        extractReasoningRequestFields(
          metadata,
          textContext(target, resolved, "text"),
          resolved.protocol,
          targetModel(target),
        ),
      ).length === 0
    ) {
      warnings.push({
        type: "unsupported",
        feature: "reasoningEffort",
        message:
          "The selected model does not use this reasoning effort setting; the provider default applies.",
      });
    }
    return {
      messages: input.messages,
      tools: selected.tools,
      metadata,
      warnings,
    };
  }

  /** Merge abort signal from gateway options into provider config. */
  function configWithSignal(
    config: ProviderConfig,
    options?: GatewayOptions,
    requestTarget?: { provider: string; protocol: string },
  ): ProviderConfig {
    return {
      ...config,
      ...(options?.signal
        ? {
            signal:
              config.signal && config.signal !== options.signal
                ? AbortSignal.any([config.signal, options.signal])
                : options.signal,
          }
        : {}),
      requestBudget: options?.requestBudget ?? config.requestBudget,
      ...(options?.transportRetry === false ? { transportRetry: false } : {}),
      ...(options?.relay ? { relay: options.relay } : {}),
      ...(requestTarget && options?.onProviderRequest
        ? {
            requestObservation: {
              ...requestTarget,
              onRequest: options.onProviderRequest,
            },
          }
        : {}),
    };
  }
}
