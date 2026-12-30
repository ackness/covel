import { setTimeout as wait } from "node:timers/promises";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, createGateway, experimental_decide, generateText, jsonSchema, StreamProviderError, streamText, tool, TypeValidationError, type Experimental_DecisionModel, type JSONSchema7, type LanguageModel } from "ai";
import type { z } from "zod";
import { definePlugin, fail, toFailure, type Json, type Plugin } from "#kernel";
import { decision } from "#contracts/decision";
import { CONTEXT_LIMIT, model } from "#contracts/model";
import {
  cleanParams, cleanWith, computeAutoCompactAtChars, describeUpstreamError, effectiveProviderUrl, errorChain,
  findCovelError, formatUpstream, inferCatalogProvider, keyNeedles, lookupCatalogModel, readSource, resolveModelSpec,
  resolveOrFail, resolveParams, resolveProviderSpec, temporary,
  type CacheMode, type DirectProviderType, type ModelsConfig, type ModelsSource, type ResolvePluginProvider, type SavedKey,
} from "../../cli/model-shared.ts";

export * from "../../cli/model-shared.ts";

type TextOutput = z.output<typeof model.methods.text.output>;
type DecisionOutput = z.output<typeof decision.methods.decide.output>;

const IDLE_TIMEOUT = 90_000, MAX_STREAM_TIMEOUT = 30 * 60_000, TIMEOUT = 180_000, TEST_TIMEOUT = 60_000, MAX_REASONING_CHARS = 16_384;
const SUGGEST_TIMEOUT = 8_000;
const CONCISE_PURPOSES = new Set(["judge", "suggest", "compact"]);

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const firstNum = (...values: unknown[]): number | undefined => {
  for (const v of values) if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  return undefined;
};
const hasNum = (r: Record<string, unknown>, keys: readonly string[]) =>
  keys.some((k) => typeof r[k] === "number" && Number.isFinite(r[k]));
function isUsageReported(usage: { inputTokens?: number; outputTokens?: number; raw?: unknown }): boolean {
  if (typeof usage.inputTokens !== "number" || typeof usage.outputTokens !== "number") return false;
  const raw = obj(usage.raw);
  if (raw) {
    if (Array.isArray(raw.iterations) && raw.iterations.length > 0) return true;
    return (
      hasNum(raw, ["prompt_tokens", "input_tokens", "promptTokenCount", "total_input_tokens", "inputTokens"]) &&
      hasNum(raw, ["completion_tokens", "output_tokens", "candidatesTokenCount", "thoughtsTokenCount", "total_output_tokens", "total_thought_tokens", "outputTokens"])
    );
  }
  return true;
}

type SdkUsageLike = {
  inputTokens?: number;
  outputTokens?: number;
  inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number };
  raw?: unknown;
};

/** Extracts normalized token usage & cache telemetry across OpenAI, DeepSeek, Anthropic, Google, and gateway payloads. */
function extractUsage(usage: SdkUsageLike): TextOutput["usage"] {
  if (!isUsageReported(usage)) return { input: 0, cached: 0, output: 0, reported: false, cacheReported: false };
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const raw = obj(usage.raw);
  const details = usage.inputTokenDetails;
  if (raw) {
    const promptDetails = obj(raw.prompt_tokens_details);
    const inputDetails = obj(raw.input_tokens_details);
    const rawCached = firstNum(
      raw.prompt_cache_hit_tokens,
      promptDetails?.cached_tokens,
      inputDetails?.cached_tokens,
      raw.cache_read_input_tokens,
      raw.cachedContentTokenCount,
      raw.total_cached_tokens,
    );
    const rawWrite = firstNum(
      raw.cache_creation_input_tokens,
      promptDetails?.cache_write_tokens,
      inputDetails?.cache_write_tokens,
    );
    const rawHasCache = rawCached !== undefined || rawWrite !== undefined || firstNum(raw.prompt_cache_miss_tokens) !== undefined;
    const sdkRead = firstNum(details?.cacheReadTokens);
    const sdkWrite = firstNum(details?.cacheWriteTokens);
    const cached = rawCached ?? sdkRead ?? 0;
    const cacheWrite = rawWrite ?? (sdkWrite && sdkWrite > 0 ? sdkWrite : undefined);
    const cacheReported = rawHasCache || Boolean(sdkRead && sdkRead > 0) || Boolean(sdkWrite && sdkWrite > 0);
    return { input, cached, ...(cacheWrite && cacheWrite > 0 ? { cacheWrite } : {}), output, cacheReported };
  }
  const sdkRead = firstNum(details?.cacheReadTokens);
  const sdkWrite = firstNum(details?.cacheWriteTokens);
  const cacheReported = sdkRead !== undefined || sdkWrite !== undefined;
  return { input, cached: sdkRead ?? 0, ...(sdkWrite && sdkWrite > 0 ? { cacheWrite: sdkWrite } : {}), output, cacheReported };
}

function effectiveCacheMode(type: DirectProviderType, specMode?: CacheMode): Exclude<CacheMode, "auto"> {
  if (specMode && specMode !== "auto") return specMode;
  if (type === "anthropic") return "anthropic";
  if (type === "openai" || type === "google") return "implicit";
  return "none";
}

// Validation errors can quote player text after the diagnostic.
function contextLimit(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const text = value.trimStart().replace(/[_-]/g, " ").replace(/^(?:your|the|this) /i, "");
  return /^(?:context (?:length|window|size) exceeded|(?:model's )?maximum context length|prompt (?:is )?too long|input token count[\d (),]*exceeds)\b/i.test(text)
    || /^(?:(?:request|input|prompt)(?: \([\d,]+ tokens?\))? )?exceeds? (?:the )?(?:available )?context (?:size|window|length)\b/i.test(text);
}
function contextRejected(error: unknown): boolean {
  let body: unknown = error;
  if (TypeValidationError.isInstance(error)) body = (error.value as { error?: unknown } | null)?.error;
  else if (StreamProviderError.isInstance(error) || APICallError.isInstance(error)) {
    if (error.statusCode === 413) return true;
    if (error.statusCode !== undefined && ![200, 400, 422].includes(error.statusCode)) return false;
    if ("responseBody" in error && error.responseBody) {
      try { body = JSON.parse(error.responseBody); }
      catch { return contextLimit(error.responseBody); }
    }
  } else return false;
  return [body, (body as { error?: unknown } | null)?.error].some((item) => {
    if (!item || typeof item !== "object") return contextLimit(item);
    const { type, code, message, detail } = item as Record<string, unknown>;
    return [type, code, message, detail].some(contextLimit);
  });
}

function createIdleAbort(idleMs: number, maxMs: number, external: AbortSignal[]) {
  const ac = new AbortController();
  const fire = () => ac.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  const idle = setTimeout(fire, idleMs).unref();
  const max = setTimeout(fire, maxMs).unref();
  return {
    signal: AbortSignal.any([ac.signal, ...external]),
    touch: () => idle.refresh(),
    clear: () => { clearTimeout(idle); clearTimeout(max); },
  };
}

const encode = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_");
function suffixPrefixLen(text: string, needles: readonly string[]): number {
  let keep = 0;
  for (const n of needles) for (let k = Math.min(text.length, n.length - 1); k > keep; k--) if (text.endsWith(n.slice(0, k))) { keep = k; break; }
  return keep;
}
function scrubJson(value: Json, clean: (text: string) => string): Json {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map((item) => scrubJson(item, clean));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    if (clean(k) !== k) throw fail("not_allowed", "Model tool call contained sensitive text in an argument name");
    return [k, scrubJson(v, clean)];
  }));
}

type TargetInit = { type?: DirectProviderType; name: string; model: string; url?: string; apiKey?: string; fetch?: typeof fetch };
type NativeProvider = { (model: string): LanguageModel; decisionModel(model: string): Experimental_DecisionModel };
/** Explicit baseURL and apiKey prevent SDK fallbacks to ambient host environment variables or OIDC tokens. */
function nativeProvider({ type, name, url, apiKey, fetch }: TargetInit): NativeProvider {
  if (!type || type === "openai-compatible") throw fail("not_allowed", 'Provider type "openai-compatible" does not support decision models');
  const baseURL = effectiveProviderUrl({ type, url });
  if (!baseURL) throw fail("invalid_input", `The provider "${name}" requires a url`);
  const init = { name, baseURL, apiKey: apiKey ?? "", fetch };
  if (type === "openai") return createOpenAI(init);
  if (type === "anthropic") return createAnthropic(init);
  if (type === "google") return createGoogleGenerativeAI(init);
  return createGateway({ baseURL, apiKey: apiKey || (() => ""), fetch });
}
function createModel(o: TargetInit): LanguageModel {
  if (o.type && o.type !== "openai-compatible") return nativeProvider(o)(o.model);
  if (!o.url) throw fail("invalid_input", `The provider "${o.name}" requires a url`);
  return createOpenAICompatible({ name: o.name, baseURL: o.url, apiKey: o.apiKey, fetch: o.fetch, includeUsage: true })(o.model);
}
const createDecisionModel = (o: TargetInit): Experimental_DecisionModel => nativeProvider(o).decisionModel(o.model);

function combineScrubs(a?: (text: string) => string, b?: (text: string) => string): ((text: string) => string) | undefined {
  if (!a || a === b) return b;
  if (!b) return a;
  return (text) => b(a(text));
}

function resolveTarget(config: ModelsConfig, keys: Record<string, SavedKey>, purpose: string, fetchImpl?: typeof fetch, resolvePluginProvider?: ResolvePluginProvider) {
  const { name, providerName, modelId, type, baseURL, apiKey, fetch: targetFetch, scrub, scrubTerms } = resolveProviderSpec(config, keys, purpose, true, {
    resolvePluginProvider, fetchOverride: fetchImpl, capability: "text",
  });
  const cacheMode = effectiveCacheMode(type, resolveModelSpec(config, name)?.cacheMode);
  return { name, type, cacheMode, apiKey, scrub, scrubTerms, model: createModel({ type, name: providerName, model: modelId, url: baseURL, apiKey, fetch: targetFetch }), params: resolveParams(config, purpose) };
}

function resolveDecisionTarget(config: ModelsConfig, keys: Record<string, SavedKey>, purpose: string, fetchImpl?: typeof fetch, resolvePluginProvider?: ResolvePluginProvider) {
  const role = purpose !== "default" && Object.hasOwn(config.text, purpose) ? purpose : "decision";
  const { name, providerName, modelId, type, baseURL, apiKey, fetch: targetFetch, scrub } = resolveProviderSpec(config, keys, role, false, {
    resolvePluginProvider, fetchOverride: fetchImpl, capability: "decision",
  });
  const params = config.params && Object.hasOwn(config.params, role) ? cleanParams(config.params[role]) : {};
  return { name, apiKey, scrub, model: createDecisionModel({ type, name: providerName, model: modelId, url: baseURL, apiKey, fetch: targetFetch }), params };
}

export type ConnectionDiagnostics = {
  protocol: DirectProviderType;
  cacheMode: Exclude<CacheMode, "auto">;
  usageReported: boolean;
  cacheReported: boolean;
  catalogMatch?: boolean;
  contextTokens?: number;
};

/** Tests reachability and credentials for one text or decision provider/model through the Vercel AI SDK. */
export async function testConnection(options: {
  provider: string; model: string; type?: DirectProviderType; url?: string; apiKey?: string; cacheMode?: CacheMode;
  kind?: "text" | "decision"; fetch?: typeof fetch; scrub?: (text: string) => string; timeout?: number;
}): Promise<{ ok: true; diagnostics?: ConnectionDiagnostics } | { ok: false; error: string }> {
  const abortSignal = AbortSignal.timeout(options.timeout ?? TEST_TIMEOUT);
  const protocol: DirectProviderType = options.type ?? "openai-compatible";
  const init: TargetInit = { type: options.type, name: options.provider, model: options.model, url: options.url, apiKey: options.apiKey, fetch: options.fetch };
  const catalogHit = lookupCatalogModel(inferCatalogProvider({ type: protocol, url: options.url }), options.model);
  const cacheMode = effectiveCacheMode(protocol, options.cacheMode ?? catalogHit?.cacheMode);
  try {
    if (options.kind === "decision") {
      await experimental_decide({ model: createDecisionModel(init), state: "ping", questions: { ok: { type: "boolean", instructions: "Return true if the state is ping." } }, maxRetries: 0, abortSignal });
      return { ok: true };
    }
    const res = await generateText({
      model: createModel(init), prompt: "Reply with OK.", maxOutputTokens: 8, maxRetries: 0, abortSignal,
      ...(protocol === "anthropic" && cacheMode !== "none" ? { providerOptions: { anthropic: { cacheControl: { type: "ephemeral" as const } } } } : {}),
    });
    const usage = extractUsage(res.usage);
    return {
      ok: true,
      diagnostics: { protocol, cacheMode, usageReported: usage.reported !== false, cacheReported: Boolean(usage.cacheReported) },
    };
  } catch (error) { return { ok: false, error: cleanWith(options.scrub, options.apiKey)(describeUpstreamError(error, abortSignal)) }; }
}

/** Finds the model for a purpose and asks it, through the Vercel AI SDK. */
export function models(
  source: ModelsSource,
  options: { fetch?: typeof fetch; timeout?: number; fallback?: Plugin; onReasoning?: (text: string) => void } = {},
) {
  const fallback = options.fallback?.provides.get(model.name)?.methods;
  const demoDecide = options.fallback?.provides.get(decision.name)?.methods.decide;
  const noAutoReasoning = new Set<string>();
  if (typeof source !== "function") for (const purpose of Object.keys(source.text)) resolveTarget(source, {}, purpose, options.fetch);

  return definePlugin({ id: "official.models", scope: "host" })
    .provide(model, {
      async supportsParallelText(_, ctx) {
        return Boolean(readSource(source).config) || await fallback?.supportsParallelText?.(null, ctx) === true;
      },
      async contextBudget({ purpose }, ctx) {
        const { config } = readSource(source);
        if (!config) return ((await fallback?.contextBudget?.({ purpose }, ctx)) as { compactAtChars: number } | null | undefined) ?? null;
        const compactAtChars = computeAutoCompactAtChars(config, purpose, ctx.language ?? "en");
        return compactAtChars ? { compactAtChars } : null;
      },
      async text(input, ctx) {
        const { config, keys = {}, fetch: sourceFetch, scrub, scrubTerms, signal: sourceSignal, resolvePluginProvider } = readSource(source);
        if (!config) { if (!fallback?.text) throw fail("unavailable", "No model is configured"); return (await fallback.text(input, ctx)) as TextOutput; }
        const { purpose, messages, tools, toolChoice, preview } = input;
        const { name, type, cacheMode, apiKey, scrub: targetScrub, scrubTerms: targetNeedles, model, params } = resolveTarget(config, keys, purpose, options.fetch ?? sourceFetch, resolvePluginProvider);
        const { reasoningEffort, ...callParams } = params, names = new Map(tools.map((t) => [encode(t.name), t.name]));
        const maxMs = purpose === "suggest" ? SUGGEST_TIMEOUT : MAX_STREAM_TIMEOUT;
        const idleAbort = createIdleAbort(options.timeout ?? IDLE_TIMEOUT, maxMs, [ctx.signal, ...(sourceSignal ? [sourceSignal] : [])]);
        const abortSignal = idleAbort.signal;
        const clean = cleanWith(combineScrubs(scrub, targetScrub), apiKey);
        const baseNeedles = [...new Set([...keyNeedles(apiKey), ...(scrubTerms ?? []).filter(Boolean)])];
        const sortedBase = baseNeedles.toSorted((a, b) => b.length - a.length);
        let lastTargetRef: readonly string[] | undefined, cachedNeedles: readonly string[] = sortedBase;
        const getNeedles = (): readonly string[] => {
          const next = targetNeedles?.();
          if (next === lastTargetRef) return cachedNeedles;
          lastTargetRef = next;
          cachedNeedles = next?.length ? [...new Set([...baseNeedles, ...next.filter(Boolean)])].sort((a, b) => b.length - a.length) : sortedBase;
          return cachedNeedles;
        };
        let autoReasoning = reasoningEffort === undefined && CONCISE_PURPOSES.has(purpose) && !noAutoReasoning.has(name);
        const buildRequest = () => {
          const eff = reasoningEffort === undefined ? (autoReasoning ? "low" : undefined) : reasoningEffort === "provider-default" ? undefined : reasoningEffort;
          const activeThinking = Boolean(eff && eff !== "none");
          const mappedChoice = toolChoice && tools.length > 0 && !activeThinking
            ? (typeof toolChoice === "string" ? toolChoice : { type: "tool" as const, toolName: encode(toolChoice.tool) })
            : undefined;
          return {
            model, abortSignal, maxRetries: 0, ...callParams,
            ...(eff ? { reasoning: eff } : {}),
            ...(mappedChoice ? { toolChoice: mappedChoice } : {}),
            ...(type === "anthropic" && cacheMode !== "none" ? { providerOptions: { anthropic: { cacheControl: { type: "ephemeral" as const } } } } : {}),
            messages: messages.map(({ role, text }) => ({ role, content: text })), allowSystemInMessages: true,
            tools: Object.fromEntries(tools.map((t) => [encode(t.name), tool({ description: t.description, inputSchema: jsonSchema(t.input as JSONSchema7) })])),
          };
        };
        const emitReasoning = (c: string) => { if (c) { void ctx.emit?.("reasoning", c); options.onReasoning?.(c); } };
        const makeStream = (send: (s: string) => Promise<void> | void) => {
          let pending = "";
          const flush = async (all = false, needles = getNeedles()) => {
            if (!pending) return;
            let cut = all ? pending.length : pending.length - suffixPrefixLen(pending, needles);
            for (let hit = !all; hit && cut > 0;) { hit = false; for (const n of needles) { const idx = pending.indexOf(n, Math.max(0, cut - n.length + 1)); if (idx >= 0 && idx < cut && idx + n.length > cut) { cut = idx; hit = true; break; } } }
            if (cut > 0) { const piece = clean(pending.slice(0, cut)); pending = pending.slice(cut); if (piece) await send(piece); }
          };
          return {
            push: async (t: string) => {
              const needles = getNeedles();
              if (!needles.length && !scrub && !targetScrub) await send(t);
              else { pending += t; await flush(false, needles); }
            },
            end: () => flush(true),
          };
        };
        let output = false;
        const attempt = async () => {
          let failure: unknown, reasoning = "", reasoningFull = false;
          const result = streamText({ ...buildRequest(), onError: ({ error }) => { failure = error; } });
          const textOut = preview ? makeStream((s) => ctx.preview(s)) : undefined;
          const thinkOut = makeStream((s) => {
            const left = MAX_REASONING_CHARS - reasoning.length;
            if (left <= 0) { reasoningFull = true; return; }
            const piece = s.length > left ? (reasoningFull = true, s.slice(0, left)) : s;
            reasoning += piece; if (preview) emitReasoning(piece);
          });
          for await (const part of result.stream) {
            idleAbort.touch();
            if (part.type === "text-delta" || part.type === "reasoning-delta" || part.type.startsWith("tool-")) output = true;
            if (part.type === "text-delta") await textOut?.push(part.text);
            else if (part.type === "reasoning-delta" && !reasoningFull && part.text) await thinkOut.push(part.text);
          }
          abortSignal.throwIfAborted();
          await textOut?.end(); await thinkOut.end();
          if (failure) throw failure;
          const [text, toolCalls, usage, reason] = await Promise.all([result.text, result.toolCalls, result.usage, result.finishReason]);
          if (reason === "length" || reason === "content-filter" || reason === "error") throw fail("unavailable", `stopped in the middle: ${reason}`);
          return {
            model: name, text: clean(text), ...(reasoning.trim() ? { reasoning } : {}),
            toolCalls: toolCalls.map((call) => ({ name: names.get(call.toolName) ?? call.toolName, input: apiKey || scrub || targetScrub ? scrubJson(call.input as Json, clean) : (call.input as Json) })),
            usage: extractUsage(usage),
          };
        };
        try {
          for (const delay of [1000, 4000]) {
            try { return await attempt(); }
            catch (error) {
              const chain = errorChain(error);
              if (!output && !abortSignal.aborted && chain.some(contextRejected)) throw error;
              const apiErr = chain.find((e): e is APICallError => APICallError.isInstance(e));
              if (autoReasoning && !output && !abortSignal.aborted && apiErr?.statusCode === 400) {
                noAutoReasoning.add(name); autoReasoning = false; continue;
              }
              if (output || abortSignal.aborted || !temporary(error)) throw error;
              await wait(delay, undefined, { signal: abortSignal });
            }
          }
          return await attempt();
        } catch (error) {
          if (!output && !abortSignal.aborted && errorChain(error).some(contextRejected)) throw fail("unavailable", CONTEXT_LIMIT);
          const code = findCovelError(error)?.code ?? toFailure(error).code;
          throw fail(code === "not_allowed" ? "not_allowed" : "unavailable", formatUpstream(name, error, abortSignal, clean), { retryable: !output && !abortSignal.aborted && temporary(error) });
        } finally { idleAbort.clear(); }
      },
    })
    .provide(decision, {
      async decide(input, ctx) {
        const { config, keys = {}, fetch: sourceFetch, scrub, signal: sourceSignal, resolvePluginProvider } = readSource(source);
        if (!config) { if (!demoDecide) throw fail("unavailable", "No decision model is configured"); return (await demoDecide(input, ctx)) as DecisionOutput; }
        const { name, apiKey, scrub: targetScrub, model: decisionModel, params: { reasoningEffort, maxOutputTokens } } = resolveOrFail(() => resolveDecisionTarget(config, keys, input.purpose, options.fetch ?? sourceFetch, resolvePluginProvider), cleanWith(scrub));
        const clean = cleanWith(combineScrubs(scrub, targetScrub), apiKey);
        const abortSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(options.timeout ?? TIMEOUT), ...(sourceSignal ? [sourceSignal] : [])]);
        try {
          const res = await experimental_decide({
            model: decisionModel, state: input.state, questions: input.questions, maxRetries: 0, abortSignal,
            ...(maxOutputTokens !== undefined && { maxOutputTokens }), ...(reasoningEffort && reasoningEffort !== "provider-default" && { reasoning: reasoningEffort }),
          });
          const reported = isUsageReported(res.usage);
          return {
            model: name, answers: res.answers as DecisionOutput["answers"],
            usage: reported
              ? { input: res.usage.inputTokens ?? 0, cached: 0, output: res.usage.outputTokens ?? 0 }
              : { input: 0, cached: 0, output: 0, reported: false },
          };
        } catch (error) {
          const code = findCovelError(error)?.code ?? toFailure(error).code;
          throw fail(code === "not_allowed" || code === "invalid_input" ? code : "unavailable", formatUpstream(name, error, abortSignal, clean), { retryable: !abortSignal.aborted && temporary(error) });
        }
      },
    });
}
