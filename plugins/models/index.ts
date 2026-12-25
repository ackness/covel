import { setTimeout as wait } from "node:timers/promises";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, generateSpeech, generateText, jsonSchema, streamText, tool, type JSONSchema7, type LanguageModel, type SpeechModel } from "ai";
import { z } from "zod";
import { definePlugin, every, fail, toFailure, type Json, type Plugin } from "#kernel";
import { assets } from "#contracts/assets";
import { model } from "#contracts/model";
import { speech, type SpeechFormat } from "#contracts/speech";

export const providerTypes = ["openai-compatible", "openai", "anthropic", "google"] as const;
export type ProviderType = (typeof providerTypes)[number];

export const defaultProviderUrls: Partial<Record<ProviderType, string>> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
};

export const effectiveProviderUrl = (provider: { type?: ProviderType; url?: string }): string | undefined =>
  provider.url || defaultProviderUrls[provider.type ?? "openai-compatible"];

export const providerSchema = z
  .strictObject({
    type: z.enum(providerTypes).optional(),
    url: z.url().optional(),
    key: z.string().optional(),
  })
  .refine((p) => (p.type ?? "openai-compatible") !== "openai-compatible" || Boolean(p.url), "OpenAI-compatible providers require a url");

export const reasoningEfforts = ["provider-default", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];

export const modelParamsSchema = z.strictObject({
  reasoningEffort: z.enum(reasoningEfforts).optional(),
  maxOutputTokens: z.int().min(1).max(1_000_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  topK: z.int().min(1).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(),
  frequencyPenalty: z.number().min(-2).max(2).optional(),
  seed: z.int().optional(),
  stopSequences: z.array(z.string().min(1)).max(16).optional(),
});
export type ModelParams = z.infer<typeof modelParamsSchema>;

export const modelPriceSchema = z.strictObject({
  /** USD per 1M uncached input tokens. */
  input: z.number().min(0),
  /** USD per 1M output tokens. */
  output: z.number().min(0),
  /** USD per 1M cached input tokens (defaults to `input` when omitted). */
  cached: z.number().min(0).optional(),
});
export type ModelPrice = z.infer<typeof modelPriceSchema>;

export const modelsSchema = z.strictObject({
  /** Configured providers by name (`openai-compatible`, `openai`, `anthropic`, or `google`). `key` names an environment variable; a key itself never goes into a file. */
  providers: z.record(z.string(), providerSchema),
  /** Which model does what, as "provider/model". Purposes that are not listed use the default. */
  text: z.object({ default: z.string() }).catchall(z.string()),
  /** Optional generation parameters per purpose ("default", "narrate", "judge", ...). Purpose fields override "default". */
  params: z.record(z.string(), modelParamsSchema).optional(),
  /** Optional USD prices per 1M tokens, keyed by "provider/model" or bare "model". */
  prices: z.record(z.string(), modelPriceSchema).optional(),
});
export type ModelsConfig = z.infer<typeof modelsSchema>;
export type SavedKey = { url: string; key: string; type?: ProviderType };
export type ModelsSource = ModelsConfig | (() => { config?: ModelsConfig; keys?: Record<string, SavedKey>; fetch?: typeof fetch; scrub?: (text: string) => string; scrubTerms?: readonly string[]; signal?: AbortSignal });
type TextOutput = z.output<typeof model.methods.text.output>;

/** Drops unset fields and empty stop lists from a parameter block. */
export function cleanParams(params?: ModelParams): ModelParams {
  if (!params) return {};
  const out: ModelParams = {};
  if (params.reasoningEffort !== undefined) out.reasoningEffort = params.reasoningEffort;
  if (params.maxOutputTokens !== undefined) out.maxOutputTokens = params.maxOutputTokens;
  if (params.temperature !== undefined) out.temperature = params.temperature;
  if (params.topP !== undefined) out.topP = params.topP;
  if (params.topK !== undefined) out.topK = params.topK;
  if (params.presencePenalty !== undefined) out.presencePenalty = params.presencePenalty;
  if (params.frequencyPenalty !== undefined) out.frequencyPenalty = params.frequencyPenalty;
  if (params.seed !== undefined) out.seed = params.seed;
  if (params.stopSequences && params.stopSequences.length > 0) out.stopSequences = params.stopSequences;
  return out;
}

/** Merges default parameters with any override for one purpose. */
export function resolveParams(config: Pick<ModelsConfig, "params">, purpose: string): ModelParams {
  const base = config.params && Object.hasOwn(config.params, "default") ? config.params.default : undefined;
  const own = purpose !== "default" && config.params && Object.hasOwn(config.params, purpose) ? config.params[purpose] : undefined;
  return cleanParams({ ...base, ...own });
}

/** Finds configured per-1M-token prices by exact "provider/model" or bare "model" name. */
export function resolvePrice(config: Pick<ModelsConfig, "prices"> | undefined, modelName: string): ModelPrice | undefined {
  const prices = config?.prices;
  if (!prices) return undefined;
  if (Object.hasOwn(prices, modelName)) return prices[modelName];
  const slash = modelName.indexOf("/");
  const bare = slash > 0 ? modelName.slice(slash + 1) : "";
  return bare && Object.hasOwn(prices, bare) ? prices[bare] : undefined;
}

/** Computes USD cost from token usage and configured prices, or undefined when unpriced. */
export function estimateCost(
  config: Pick<ModelsConfig, "prices"> | undefined,
  modelName: string,
  usage: { input: number; cached: number; output: number },
): number | undefined {
  const price = resolvePrice(config, modelName);
  if (!price) return undefined;
  const cached = Math.min(Math.max(0, usage.cached), Math.max(0, usage.input));
  const uncached = Math.max(0, usage.input - cached);
  const output = Math.max(0, usage.output);
  return (uncached * price.input + cached * (price.cached ?? price.input) + output * price.output) / 1_000_000;
}

const TIMEOUT = 180_000;
const SPEECH_TIMEOUT = 60_000;
const MAX_SPEECH_BYTES = 15 * 1024 * 1024;

function detectAudioMime(bytes: Uint8Array): string | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WAVE") return "audio/wav";
  if (b.length >= 4 && b.subarray(0, 4).toString("ascii") === "OggS") return "audio/ogg";
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 && b.subarray(0, Math.min(b.length, 64)).includes("webm"))
    return "audio/webm";
  if (b.length >= 10 && b.subarray(0, 3).toString("ascii") === "ID3" && b[3]! < 0xff && b[4]! < 0xff && (b[6]! | b[7]! | b[8]! | b[9]!) < 0x80)
    return "audio/mpeg";
  if (b.length >= 3 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && (b[1]! & 0x18) !== 0x08 && (b[1]! & 0x06) !== 0x00) return "audio/mpeg";
  return null;
}

/** Providers only accept simple tool names. */
const encode = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_");

function keyNeedles(apiKey?: string): { full: string[]; short: string[] } {
  if (!apiKey) return { full: [], short: [] };
  const enc = encodeURIComponent(apiKey);
  const full = (enc !== apiKey ? [apiKey, enc] : [apiKey]).sort((a, b) => b.length - a.length);
  const short = [...new Set(full.flatMap((s) => (s.length >= 12 ? [s.slice(0, 6), s.slice(-6)] : [])).filter((p) => !full.includes(p)))];
  return { full, short };
}

function suffixPrefixLen(text: string, needles: readonly string[]): number {
  let keep = 0;
  for (const n of needles) for (let k = Math.min(text.length, n.length - 1); k > keep; k--) if (text.endsWith(n.slice(0, k))) { keep = k; break; }
  return keep;
}

/** Removes full keys (raw and URL-encoded) and long prefix/suffix echoes from provider responses or errors. */
export function scrubKey(text: string, apiKey?: string): string {
  if (!apiKey) return text;
  const { full, short } = keyNeedles(apiKey);
  return [...full, ...short].reduce((out, needle) => out.replaceAll(needle, "***"), text);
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

function temporary(error: unknown): boolean {
  if (!APICallError.isInstance(error))
    return error instanceof TypeError && /^(fetch failed|terminated)$/i.test(error.message);
  if (error.responseHeaders?.["cf-mitigated"] === "challenge") return false;
  const status = error.statusCode;
  return status === undefined ? error.isRetryable : status === 408 || (status >= 500 && status < 600);
}

type ProviderInit = { name: string; baseURL: string; apiKey?: string; fetch?: typeof fetch };
/** Explicit baseURL and apiKey prevent SDK fallbacks to ambient host environment variables. */
const providerFactories: Record<ProviderType, (init: ProviderInit) => (modelId: string) => LanguageModel> = {
  "openai-compatible": ({ name, baseURL, apiKey, fetch }) => createOpenAICompatible({ name, baseURL, apiKey, fetch, includeUsage: true }),
  openai: ({ name, baseURL, apiKey, fetch }) => createOpenAI({ name, baseURL, apiKey: apiKey ?? "", fetch }),
  anthropic: ({ name, baseURL, apiKey, fetch }) => createAnthropic({ name, baseURL, apiKey: apiKey ?? "", fetch }),
  google: ({ name, baseURL, apiKey, fetch }) => createGoogleGenerativeAI({ name, baseURL, apiKey: apiKey ?? "", fetch }),
};

function createModel(options: { type?: ProviderType; name: string; model: string; url?: string; apiKey?: string; fetch?: typeof fetch }): LanguageModel {
  const type = options.type ?? "openai-compatible";
  const baseURL = effectiveProviderUrl({ type, url: options.url });
  if (!baseURL) throw new Error(`The provider "${options.name}" requires a url`);
  return providerFactories[type]({ name: options.name, baseURL, apiKey: options.apiKey, fetch: options.fetch })(options.model);
}

function resolveProvider(config: ModelsConfig, keys: Record<string, SavedKey>, purpose: string, fallbackDefault: boolean) {
  const name = Object.hasOwn(config.text, purpose) ? config.text[purpose] : (fallbackDefault ? config.text.default : undefined);
  if (!name) throw fail("unavailable", `No model is configured for "${purpose}"`);
  const slash = name.indexOf("/"); // Model names may contain more of them.
  const providerName = name.slice(0, slash);
  const provider = Object.hasOwn(config.providers, providerName) ? config.providers[providerName] : undefined;
  if (!provider) throw new Error(`"${name}" for "${purpose}" does not start with a known provider`);
  const targetUrl = effectiveProviderUrl(provider);
  if (!targetUrl) throw new Error(`The provider "${providerName}" requires a url`);
  const type = provider.type ?? "openai-compatible";
  const savedKey = Object.hasOwn(keys, providerName) ? keys[providerName] : undefined;
  const fromFile = savedKey?.url === targetUrl && (savedKey.type ?? "openai-compatible") === type ? savedKey.key : undefined;
  const apiKey = (provider.key === undefined ? undefined : process.env[provider.key]) ?? fromFile;
  if (provider.key !== undefined && !apiKey) throw new Error(`The provider "${providerName}" needs the environment variable ${provider.key}`);
  return { name, providerName, modelId: name.slice(slash + 1), type, targetUrl, apiKey };
}

function resolveTarget(config: ModelsConfig, keys: Record<string, SavedKey>, purpose: string, fetchImpl?: typeof fetch) {
  const { name, providerName, modelId, type, targetUrl, apiKey } = resolveProvider(config, keys, purpose, true);
  return { name, apiKey, model: createModel({ type, name: providerName, model: modelId, url: targetUrl, apiKey, fetch: fetchImpl }), params: resolveParams(config, purpose) };
}

function resolveSpeechTarget(config: ModelsConfig, keys: Record<string, SavedKey>, purpose: string, fetchImpl?: typeof fetch): { name: string; apiKey?: string; model: SpeechModel } {
  const { name, providerName, modelId, type, targetUrl, apiKey } = resolveProvider(config, keys, purpose, false);
  if (type !== "openai" && type !== "openai-compatible") throw fail("unavailable", `Provider type "${type}" does not support speech`);
  return { name, apiKey, model: createOpenAI({ name: providerName, baseURL: targetUrl, apiKey: apiKey ?? "", fetch: fetchImpl }).speech(modelId) };
}

export type SpeechAssetSink = {
  reserve(input: { kind: "audio"; label?: string; gameId?: string }): { id: string } | Promise<{ id: string }>;
  put(input: { id: string; kind: "audio"; mime: string; data: string }): unknown | Promise<unknown>;
  fail(input: { id: string; reason: string }): unknown | Promise<unknown>;
};

/** Generates speech audio on explicit request through the Vercel AI SDK, optionally storing it in assets@1. */
export async function synthesizeSpeech(
  source: ModelsSource,
  input: { text: string; voice?: string; format?: SpeechFormat; purpose?: string; label?: string; gameId?: string },
  options: { fetch?: typeof fetch; timeout?: number; signal?: AbortSignal; assets?: SpeechAssetSink } = {},
): Promise<{ model: string; mime: string; asset?: string; audioBase64?: string }> {
  const { config, keys = {}, fetch: sourceFetch, scrub } = typeof source === "function" ? source() : { config: source, keys: {} };
  if (!config) throw fail("unavailable", "No speech model is configured");
  const clean = (text: string, apiKey?: string) => (scrub ? scrub(scrubKey(text, apiKey)) : scrubKey(text, apiKey));
  let target: { name: string; apiKey?: string; model: SpeechModel };
  try { target = resolveSpeechTarget(config, keys, input.purpose ?? "speech", options.fetch ?? sourceFetch); }
  catch (error) { const f = toFailure(error); throw fail(f.code === "internal" ? "unavailable" : f.code, clean(f.message)); }
  if (options.signal?.aborted) throw fail("cancelled", "Stopped");
  const reserved = options.assets
    ? await options.assets.reserve({ kind: "audio", label: (input.label ?? input.text).trim().slice(0, 120) || undefined, gameId: input.gameId })
    : undefined;
  const timeout = AbortSignal.timeout(options.timeout ?? SPEECH_TIMEOUT);
  const abortSignal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const { audio } = await generateSpeech({
      model: target.model, text: input.text, maxRetries: 0, abortSignal,
      ...(input.voice ? { voice: input.voice } : {}), ...(input.format ? { outputFormat: input.format } : {}),
    });
    const bytes = audio.uint8Array;
    if (bytes.length > MAX_SPEECH_BYTES) throw fail("save_too_large", `Audio exceeds ${MAX_SPEECH_BYTES} byte limit`);
    const mime = detectAudioMime(bytes);
    if (!mime) throw fail("unavailable", `${target.name} returned unsupported audio`);
    const audioBase64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    if (reserved && options.assets) {
      await options.assets.put({ id: reserved.id, kind: "audio", mime, data: audioBase64 });
      return { model: target.name, mime, asset: reserved.id };
    }
    return { model: target.name, mime, audioBase64 };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const cleaned = clean(raw.startsWith(`${target.name} `) ? raw : `${target.name} failed: ${raw}`, target.apiKey);
    if (reserved && options.assets) try { await options.assets.fail({ id: reserved.id, reason: cleaned.slice(0, 300) }); } catch {}
    const { code } = toFailure(error);
    const outCode = options.signal?.aborted ? "cancelled" : code === "save_too_large" || code === "invalid_input" ? code : "unavailable";
    throw fail(outCode, cleaned, { retryable: !abortSignal.aborted && temporary(error) });
  }
}

/** Tests reachability and credentials for one provider/model through the Vercel AI SDK. */
export async function testConnection(options: {
  provider: string; model: string; type?: ProviderType; url?: string; apiKey?: string; fetch?: typeof fetch; scrub?: (text: string) => string; timeout?: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await generateText({
      model: createModel({ type: options.type, name: options.provider, model: options.model, url: options.url, apiKey: options.apiKey, fetch: options.fetch }),
      prompt: "Reply with OK.", maxOutputTokens: 8, maxRetries: 0, abortSignal: AbortSignal.timeout(options.timeout ?? 20_000),
    });
    return { ok: true };
  } catch (error) {
    const cleaned = scrubKey(error instanceof Error ? error.message : String(error), options.apiKey);
    return { ok: false, error: options.scrub ? options.scrub(cleaned) : cleaned };
  }
}

/** Finds the model for a purpose and asks it, through the Vercel AI SDK. */
export function models(source: ModelsSource, options: { fetch?: typeof fetch; timeout?: number; fallback?: Plugin } = {}) {
  const demo = options.fallback?.provides.get(model.name)?.methods.text;
  if (typeof source !== "function") {
    for (const purpose of Object.keys(source.text)) resolveTarget(source, {}, purpose, options.fetch);
  }

  return definePlugin({ id: "official.models", scope: "host", uses: { assets: every(assets) } })
    .provide(model, {
    async text(input, ctx) {
      const { config, keys = {}, fetch: sourceFetch, scrub, scrubTerms, signal: sourceSignal } = typeof source === "function" ? source() : { config: source, keys: {} };
      if (!config) {
        if (!demo) throw fail("unavailable", "No model is configured");
        return (await demo(input, ctx)) as TextOutput;
      }
      const { purpose, messages, tools, preview } = input;
      const { name, apiKey, model, params } = resolveTarget(config, keys, purpose, options.fetch ?? sourceFetch);
      const { reasoningEffort, ...callParams } = params;
      const names = new Map(tools.map((t) => [encode(t.name), t.name]));
      const abortSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(options.timeout ?? TIMEOUT), ...(sourceSignal ? [sourceSignal] : [])]);
      const clean = (s: string) => { const c = scrubKey(s, apiKey); return scrub ? scrub(c) : c; };
      const { full: fullKeys, short: shortKeys } = keyNeedles(apiKey);
      const longer = [...new Set([...fullKeys, ...(scrubTerms ?? []).filter(Boolean)])].sort((a, b) => b.length - a.length);
      const allNeedles = [...new Set([...longer, ...shortKeys])].sort((a, b) => b.length - a.length);
      const request = {
        model,
        abortSignal,
        maxRetries: 0,
        ...callParams,
        ...(reasoningEffort && reasoningEffort !== "provider-default" ? { reasoning: reasoningEffort } : {}),
        messages: messages.map(({ role, text }) => ({ role, content: text })),
        allowSystemInMessages: true,
        tools: Object.fromEntries(
          tools.map((t) => [
            encode(t.name),
            tool({ description: t.description, inputSchema: jsonSchema(t.input as JSONSchema7) }),
          ]),
        ),
      };
      let output = false;
      const attempt = async () => {
        let failure: unknown;
        const result = streamText({ ...request, onError: ({ error }) => { failure = error; } });
        let pending = "";
        for await (const part of result.stream) {
          if (part.type === "text-delta" || part.type === "reasoning-delta" || part.type.startsWith("tool-")) output = true;
          if (part.type === "text-delta" && preview) {
            if (!allNeedles.length && !scrub) await ctx.preview(part.text);
            else {
              pending = fullKeys.reduce((acc, n) => acc.replaceAll(n, "***"), pending + part.text);
              const headEnd = pending.length - suffixPrefixLen(pending, longer);
              pending = shortKeys.reduce((acc, n) => acc.replaceAll(n, "***"), pending.slice(0, headEnd)) + pending.slice(headEnd);
              const tailStart = pending.length - suffixPrefixLen(pending, longer);
              let cut = pending.length - suffixPrefixLen(pending, allNeedles);
              for (let hit = true; hit && cut > 0;) {
                hit = false;
                for (const n of allNeedles) {
                  const idx = pending.indexOf(n, Math.max(0, cut - n.length + 1));
                  if (idx >= 0 && idx < cut && idx + n.length > cut) { cut = idx + n.length <= tailStart ? idx + n.length : idx; hit = true; break; }
                }
              }
              if (cut > 0) { await ctx.preview(clean(pending.slice(0, cut))); pending = pending.slice(cut); }
            }
          }
        }
        if (preview && pending) await ctx.preview(clean(pending));
        if (failure) throw failure;
        const [text, toolCalls, usage, reason] = await Promise.all([result.text, result.toolCalls, result.usage, result.finishReason]);
        if (reason === "length" || reason === "content-filter" || reason === "error") throw new Error(`stopped in the middle: ${reason}`);
        return {
          model: name,
          text: clean(text),
          toolCalls: toolCalls.map((call) => ({
            name: names.get(call.toolName) ?? call.toolName,
            input: apiKey || scrub ? scrubJson(call.input as Json, clean) : (call.input as Json),
          })),
          usage: {
            input: usage.inputTokens ?? 0,
            cached: usage.inputTokenDetails.cacheReadTokens ?? 0,
            output: usage.outputTokens ?? 0,
          },
        };
      };
      try {
        for (const delay of [1000, 4000]) {
          try {
            return await attempt();
          } catch (error) {
            if (output || abortSignal.aborted || !temporary(error)) throw error;
            await wait(delay, undefined, { signal: abortSignal });
          }
        }
        return await attempt();
      } catch (error) {
        const message = `${name} failed: ${error instanceof Error ? error.message : error}`;
        const { code } = toFailure(error);
        // Some providers or middleboxes repeat keys or proxy credentials they refuse.
        throw fail(code === "not_allowed" ? "not_allowed" : "unavailable", clean(message), { retryable: !output && !abortSignal.aborted && temporary(error) });
      }
    },
  })
    .provide(speech, {
      speak: (input, ctx) => synthesizeSpeech(source, input, { fetch: options.fetch, timeout: options.timeout, signal: ctx.signal, assets: ctx.use?.assets?.[0] }),
    });
}
