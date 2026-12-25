import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, createGateway, experimental_decide, generateImage, generateSpeech, generateText, jsonSchema, streamText, tool, type Experimental_DecisionModel, type ImageModel, type JSONSchema7, type LanguageModel, type SpeechModel } from "ai";
import { z } from "zod";
import { CovelError, definePlugin, every, fail, toFailure, type Json, type Plugin } from "#kernel";
import { assets, detectMediaMime } from "#contracts/assets";
import { decision } from "#contracts/decision";
import { image } from "#contracts/image";
import { model } from "#contracts/model";
import { speech, type SpeechFormat } from "#contracts/speech";

export const providerTypes = ["openai-compatible", "openai", "anthropic", "google", "vercel"] as const;
export type ProviderType = (typeof providerTypes)[number];
export const defaultProviderUrls: Partial<Record<ProviderType, string>> = {
  openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta", vercel: "https://ai-gateway.vercel.sh/v4/ai",
};
export const effectiveProviderUrl = (provider: { type?: ProviderType; url?: string }): string | undefined =>
  provider.url || defaultProviderUrls[provider.type ?? "openai-compatible"];
export const isSafeProviderUrl = (raw: string): boolean => { const u = URL.parse(raw); return Boolean(u && (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && !u.search && !u.hash && !raw.includes("?") && !raw.includes("#")); };
export const providerUrlSchema = z.url().refine(isSafeProviderUrl, "Provider url must be http(s) without credentials, query or fragment");
export const providerSchema = z.strictObject({ type: z.enum(providerTypes).optional(), url: providerUrlSchema.optional(), key: z.string().optional() })
  .refine((p) => (p.type ?? "openai-compatible") !== "openai-compatible" || Boolean(p.url), "OpenAI-compatible providers require a url");

export const reasoningEfforts = ["provider-default", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];
export const modelParamsSchema = z.strictObject({
  reasoningEffort: z.enum(reasoningEfforts).optional(), maxOutputTokens: z.int().min(1).max(1_000_000).optional(),
  temperature: z.number().min(0).max(2).optional(), topP: z.number().min(0).max(1).optional(), topK: z.int().min(1).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(), frequencyPenalty: z.number().min(-2).max(2).optional(),
  seed: z.int().optional(), stopSequences: z.array(z.string().min(1)).max(16).optional(),
});
export type ModelParams = z.infer<typeof modelParamsSchema>;
export const modelPriceSchema = z.strictObject({ input: z.number().min(0), output: z.number().min(0), cached: z.number().min(0).optional() });
export type ModelPrice = z.infer<typeof modelPriceSchema>;
export const modelsSchema = z.strictObject({
  providers: z.record(z.string(), providerSchema),
  text: z.object({ default: z.string() }).catchall(z.string()),
  params: z.record(z.string(), modelParamsSchema).optional(),
  prices: z.record(z.string(), modelPriceSchema).optional(),
}).refine((c) => Object.values(c.text).every((v) => Boolean(parseModelRef(v, c.providers))), "Model references must use a known provider/model");
export type ModelsConfig = z.infer<typeof modelsSchema>;
export type SavedKey = { url: string; key: string; type?: ProviderType };
export type ModelsSource = ModelsConfig | (() => { config?: ModelsConfig; keys?: Record<string, SavedKey>; fetch?: typeof fetch; scrub?: (text: string) => string; scrubTerms?: readonly string[]; signal?: AbortSignal });
type TextOutput = z.output<typeof model.methods.text.output>;
type DecisionOutput = z.output<typeof decision.methods.decide.output>;

const PARAM_KEYS = ["reasoningEffort", "maxOutputTokens", "temperature", "topP", "topK", "presencePenalty", "frequencyPenalty", "seed"] as const;
/** Drops unset fields and empty stop lists from a parameter block. */
export function cleanParams(params?: ModelParams): ModelParams {
  if (!params) return {};
  const out: Record<string, unknown> = {};
  for (const key of PARAM_KEYS) if (params[key] !== undefined) out[key] = params[key];
  if (params.stopSequences?.length) out.stopSequences = params.stopSequences;
  return out as ModelParams;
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
  const slash = modelName.indexOf("/"), bare = slash > 0 ? modelName.slice(slash + 1) : "";
  return bare && Object.hasOwn(prices, bare) ? prices[bare] : undefined;
}

/** Computes USD cost from token usage and configured prices, or undefined when unpriced. */
export function estimateCost(config: Pick<ModelsConfig, "prices"> | undefined, modelName: string, usage: { input: number; cached: number; output: number }): number | undefined {
  const price = resolvePrice(config, modelName);
  if (!price) return undefined;
  const cached = Math.min(Math.max(0, usage.cached), Math.max(0, usage.input));
  return (Math.max(0, usage.input - cached) * price.input + cached * (price.cached ?? price.input) + Math.max(0, usage.output) * price.output) / 1_000_000;
}

const TIMEOUT = 180_000, SPEECH_TIMEOUT = 60_000, IMAGE_TIMEOUT = 120_000, MAX_REASONING_CHARS = 16_384;
const MAX_SPEECH_BYTES = 15 * 1024 * 1024, MAX_IMAGE_BYTES = 5 * 1024 * 1024, MAX_IMAGE_HTTP_BYTES = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 256 * 1024;
const reasoningSink = new AsyncLocalStorage<(text: string) => void>();
export const withReasoningSink = <T>(fn: (text: string) => void, run: () => T): T => reasoningSink.run(fn, run);

const cappedFetch = (base: typeof fetch | undefined, limit: number): typeof fetch => async (input, init) => {
  const res = await (base ?? fetch)(input, init);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) { void res.body?.cancel().catch(() => {}); throw fail("save_too_large", `Response exceeds ${limit} byte limit`); }
  if (!res.body) return res;
  const reader = res.body.getReader();
  let seen = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) return controller.close();
      if ((seen += value.byteLength) > limit) { void reader.cancel().catch(() => {}); return controller.error(fail("save_too_large", `Response exceeds ${limit} byte limit`)); }
      controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
};

const detectMedia = (kind: "audio" | "image") => (bytes: Uint8Array): string | null => { const hit = detectMediaMime(bytes); return hit?.kind === kind ? hit.mime : null; };
const encode = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_");
function keyNeedles(apiKey?: string): string[] {
  if (!apiKey) return [];
  const enc = encodeURIComponent(apiKey);
  return (enc !== apiKey ? [apiKey, enc] : [apiKey]).sort((a, b) => b.length - a.length);
}
function suffixPrefixLen(text: string, needles: readonly string[]): number {
  let keep = 0;
  for (const n of needles) for (let k = Math.min(text.length, n.length - 1); k > keep; k--) if (text.endsWith(n.slice(0, k))) { keep = k; break; }
  return keep;
}
/** Removes full keys (raw and URL-encoded) from model output or diagnostics without damaging ordinary prose. */
export const scrubKey = (text: string, apiKey?: string): string => (!apiKey ? text : keyNeedles(apiKey).reduce((out, needle) => out.replaceAll(needle, "***"), text));
function scrubJson(value: Json, clean: (text: string) => string): Json {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map((item) => scrubJson(item, clean));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    if (clean(k) !== k) throw fail("not_allowed", "Model tool call contained sensitive text in an argument name");
    return [k, scrubJson(v, clean)];
  }));
}

function errorChain(error: unknown, depth = 0): unknown[] {
  if (!error || depth > 3) return [];
  const out: unknown[] = [error];
  if (typeof error === "object") {
    const rec = error as { cause?: unknown; lastError?: unknown; causes?: unknown };
    if (rec.cause !== undefined) out.push(...errorChain(rec.cause, depth + 1));
    if (rec.lastError !== undefined) out.push(...errorChain(rec.lastError, depth + 1));
    if (Array.isArray(rec.causes)) for (const c of rec.causes) out.push(...errorChain(c, depth + 1));
  }
  return out;
}
const findCovelError = (error: unknown): CovelError | undefined => errorChain(error).find((e): e is CovelError => e instanceof CovelError);

const HTTP_ERRORS: Record<number, string> = {
  401: "authentication failed", 402: "payment required", 403: "access forbidden",
  404: "endpoint or model not found", 407: "proxy authentication failed", 408: "request timed out", 429: "rate limited",
};
const AI_ERRORS: Record<string, string> = {
  AI_NoImageGeneratedError: "no image generated", AI_NoSpeechGeneratedError: "no audio generated",
  AI_NoOutputGeneratedError: "empty response from provider", AI_EmptyResponseBodyError: "empty response from provider",
  AI_JSONParseError: "invalid response from provider", AI_TypeValidationError: "invalid response from provider",
  AI_InvalidResponseDataError: "invalid response from provider", AI_InvalidStreamPartError: "invalid response from provider",
  AI_StreamProviderError: "provider stream error", AI_LoadAPIKeyError: "authentication failed",
  AI_DecisionRefusalError: "decision refused by model", AI_DecisionUnsupportedQuestionTypeError: "unsupported decision question type",
  GatewayAuthenticationError: "authentication failed", GatewayForbiddenError: "access forbidden", GatewayRateLimitError: "rate limited",
  GatewayNotFoundError: "endpoint or model not found", GatewayModelNotFoundError: "endpoint or model not found", GatewayTimeoutError: "request timed out",
};
const NET_CODES = /^(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|EAI_AGAIN|ERR_TLS_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/;

/** Maps upstream provider/network failures to fixed local categories without forwarding raw upstream bodies. */
function describeUpstreamError(error: unknown, signal?: AbortSignal): string {
  const chain = errorChain(error), local = chain.find((e): e is CovelError => e instanceof CovelError);
  if (local) return local.message;
  const api = chain.find((e): e is APICallError => APICallError.isInstance(e));
  if (api?.statusCode !== undefined) {
    const s = api.statusCode;
    if (HTTP_ERRORS[s]) return `${HTTP_ERRORS[s]} (HTTP ${s})`;
    if (s >= 500 && s < 600) return `${api.responseHeaders?.["cf-mitigated"] === "challenge" ? "blocked by challenge" : "upstream server error"} (HTTP ${s})`;
    return `${s >= 400 && s < 500 ? "request rejected" : "invalid response from provider"} (HTTP ${s})`;
  }
  for (const e of chain) {
    if (!(e instanceof Error)) continue;
    if (/^(?:Proxy request failed: )?Proxy authentication failed \(407\)$/.test(e.message)) return "proxy authentication failed (HTTP 407)";
    const connect = /^(?:Proxy request failed: )?Proxy CONNECT rejected with status (\d+)$/.exec(e.message);
    if (connect) return `proxy connection rejected (HTTP ${connect[1]})`;
    if (/^(?:Proxy request failed: )?Proxy closed connection during TLS handshake$/.test(e.message)) return "proxy connection closed";
    if (e.message === "Request body exceeds buffer limit") return "request body too large";
  }
  if ((signal?.reason instanceof Error && signal.reason.name === "TimeoutError") || chain.some((e) => e instanceof Error && e.name === "TimeoutError")) return "request timed out";
  if (signal?.aborted || chain.some((e) => e instanceof Error && e.name === "AbortError")) return "request cancelled";
  for (const e of chain) if (e instanceof Error && AI_ERRORS[e.name]) return AI_ERRORS[e.name]!;
  if (chain.some((e) => e instanceof Error && e.message.startsWith("Proxy request failed:"))) return "proxy connection failed";
  if (api || chain.some((e) => (e instanceof TypeError && /^(fetch failed|terminated)$/i.test(e.message)) || (e instanceof Error && typeof (e as NodeJS.ErrnoException).code === "string" && NET_CODES.test((e as NodeJS.ErrnoException).code!)))) return "network error";
  return "upstream request failed";
}

function temporary(error: unknown): boolean {
  if (findCovelError(error)) return false;
  if (!APICallError.isInstance(error)) return error instanceof TypeError && /^(fetch failed|terminated)$/i.test(error.message);
  if (error.responseHeaders?.["cf-mitigated"] === "challenge") return false;
  return error.statusCode === undefined ? error.isRetryable : error.statusCode === 408 || (error.statusCode >= 500 && error.statusCode < 600);
}

type ProviderInit = { name: string; baseURL: string; apiKey?: string; fetch?: typeof fetch };
type NativeProviderType = Exclude<ProviderType, "openai-compatible">;
type TargetInit = { type?: ProviderType; name: string; model: string; url?: string; apiKey?: string; fetch?: typeof fetch };
/** Explicit baseURL and apiKey prevent SDK fallbacks to ambient host environment variables or OIDC tokens. */
function makeNative(type: NativeProviderType, { name, baseURL, apiKey, fetch }: ProviderInit): {
  text: (m: string) => LanguageModel; decision: (m: string) => Experimental_DecisionModel;
  image?: (m: string) => ImageModel; speech?: (m: string) => SpeechModel;
} {
  if (type === "openai") { const p = createOpenAI({ name, baseURL, apiKey: apiKey ?? "", fetch }); return { text: (m) => p(m), decision: (m) => p.decisionModel(m), image: (m) => p.imageModel(m), speech: (m) => p.speech(m) }; }
  if (type === "anthropic") { const p = createAnthropic({ name, baseURL, apiKey: apiKey ?? "", fetch }); return { text: (m) => p(m), decision: (m) => p.decisionModel(m) }; }
  if (type === "google") { const p = createGoogleGenerativeAI({ name, baseURL, apiKey: apiKey ?? "", fetch }); return { text: (m) => p(m), decision: (m) => p.decisionModel(m), image: (m) => p.imageModel(m) }; }
  const p = createGateway({ baseURL, apiKey: apiKey || (() => ""), fetch });
  return { text: (m) => p(m), decision: (m) => p.decisionModel(m), image: (m) => p.imageModel(m), speech: (m) => p.speechModel(m) };
}

function createModel(options: TargetInit): LanguageModel {
  const type = options.type ?? "openai-compatible", baseURL = effectiveProviderUrl({ type, url: options.url });
  if (!baseURL) throw fail("invalid_input", `The provider "${options.name}" requires a url`);
  const init: ProviderInit = { name: options.name, baseURL, apiKey: options.apiKey, fetch: options.fetch };
  return type === "openai-compatible" ? createOpenAICompatible({ ...init, includeUsage: true })(options.model) : makeNative(type, init).text(options.model);
}

function createDecisionModel(options: TargetInit): Experimental_DecisionModel {
  const type = options.type ?? "openai-compatible";
  if (type === "openai-compatible") throw fail("not_allowed", 'Provider type "openai-compatible" does not support decision models');
  const baseURL = effectiveProviderUrl({ type, url: options.url });
  if (!baseURL) throw fail("invalid_input", `The provider "${options.name}" requires a url`);
  return makeNative(type, { name: options.name, baseURL, apiKey: options.apiKey, fetch: options.fetch }).decision(options.model);
}

export function resolveProviderAuth(name: string, provider: { type?: ProviderType; url?: string; key?: string }, saved: Record<string, SavedKey>, entered?: string): { apiKey?: string; source: "env" | "file" | "none"; missingEnv?: string } {
  const fromEnv = provider.key ? process.env[provider.key] : undefined;
  if (fromEnv) return { apiKey: fromEnv, source: "env" };
  const targetUrl = effectiveProviderUrl(provider), type = provider.type ?? "openai-compatible", fromFile = Object.hasOwn(saved, name) ? saved[name] : undefined;
  if (entered) return { apiKey: entered, source: "none" };
  return fromFile && targetUrl && fromFile.url === targetUrl && (fromFile.type ?? "openai-compatible") === type ? { apiKey: fromFile.key, source: "file" } : { apiKey: undefined, source: "none", ...(provider.key !== undefined ? { missingEnv: provider.key } : {}) };
}
export function parseModelRef(ref: string, providers: Record<string, unknown>): { providerName: string; modelId: string } | undefined {
  const slash = ref.indexOf("/"), providerName = slash > 0 ? ref.slice(0, slash) : "", modelId = slash > 0 ? ref.slice(slash + 1) : "";
  return providerName && modelId.trim() === modelId && modelId.length > 0 && Object.hasOwn(providers, providerName) ? { providerName, modelId } : undefined;
}

function resolveProvider(config: ModelsConfig, keys: Record<string, SavedKey>, purpose: string, fallbackDefault: boolean) {
  const name = Object.hasOwn(config.text, purpose) ? config.text[purpose] : (fallbackDefault ? config.text.default : undefined);
  if (!name) throw fail("unavailable", `No model is configured for "${purpose}"`);
  const parsed = parseModelRef(name, config.providers);
  if (!parsed) throw new Error(`"${name}" for "${purpose}" does not start with a known provider`);
  const provider = config.providers[parsed.providerName]!, targetUrl = effectiveProviderUrl(provider);
  if (!targetUrl) throw new Error(`The provider "${parsed.providerName}" requires a url`);
  const { apiKey, missingEnv } = resolveProviderAuth(parsed.providerName, provider, keys);
  if (missingEnv !== undefined) throw new Error(`The provider "${parsed.providerName}" needs the environment variable ${missingEnv}`);
  return { name, providerName: parsed.providerName, modelId: parsed.modelId, type: provider.type ?? "openai-compatible", targetUrl, apiKey };
}

function resolveTarget(config: ModelsConfig, keys: Record<string, SavedKey>, purpose: string, fetchImpl?: typeof fetch) {
  const { name, providerName, modelId, type, targetUrl, apiKey } = resolveProvider(config, keys, purpose, true);
  return { name, apiKey, model: createModel({ type, name: providerName, model: modelId, url: targetUrl, apiKey, fetch: fetchImpl }), params: resolveParams(config, purpose) };
}

function resolveDecisionTarget(config: ModelsConfig, keys: Record<string, SavedKey>, purpose: string, fetchImpl?: typeof fetch) {
  const role = purpose !== "default" && Object.hasOwn(config.text, purpose) ? purpose : "decision";
  const { name, providerName, modelId, type, targetUrl, apiKey } = resolveProvider(config, keys, role, false);
  const params = config.params && Object.hasOwn(config.params, role) ? cleanParams(config.params[role]) : {};
  return { name, apiKey, model: createDecisionModel({ type, name: providerName, model: modelId, url: targetUrl, apiKey, fetch: fetchImpl }), params };
}

function resolveSpeechTarget(config: ModelsConfig, keys: Record<string, SavedKey>, purpose: string, fetchImpl?: typeof fetch): { name: string; apiKey?: string; model: SpeechModel } {
  if (!Object.hasOwn(config.text, "speech") || !config.text.speech) throw fail("unavailable", 'No model is configured for "speech"');
  const { name, providerName, modelId, type, targetUrl, apiKey } = resolveProvider(config, keys, purpose, false);
  const limited = cappedFetch(fetchImpl, MAX_SPEECH_BYTES);
  if (type === "vercel") return { name, apiKey, model: makeNative("vercel", { name: providerName, baseURL: targetUrl, apiKey, fetch: limited }).speech!(modelId) };
  if (type !== "openai" && type !== "openai-compatible") throw fail("unavailable", `Provider type "${type}" does not support speech`);
  return { name, apiKey, model: createOpenAI({ name: providerName, baseURL: targetUrl, apiKey: apiKey ?? "", fetch: limited }).speech(modelId) };
}

function resolveImageTarget(config: ModelsConfig, keys: Record<string, SavedKey>, purpose: string, fetchImpl?: typeof fetch): { name: string; apiKey?: string; model: ImageModel } {
  if (!Object.hasOwn(config.text, "image") || !config.text.image) throw fail("unavailable", 'No model is configured for "image"');
  const { name, providerName, modelId, type, targetUrl, apiKey } = resolveProvider(config, keys, purpose, false);
  const limited = cappedFetch(fetchImpl, MAX_IMAGE_HTTP_BYTES), init: ProviderInit = { name: providerName, baseURL: targetUrl, apiKey, fetch: limited };
  if (type === "openai-compatible") return { name, apiKey, model: createOpenAICompatible(init).imageModel(modelId) };
  const build = makeNative(type, init).image;
  if (!build) throw fail("unavailable", `Provider type "${type}" does not support image generation`);
  return { name, apiKey, model: build(modelId) };
}

export type MediaAssetSink = {
  reserve(input: { kind: "image" | "audio"; label?: string; gameId?: string }): { id: string } | Promise<{ id: string }>;
  put(input: { id?: string; kind: "image" | "audio"; mime: string; data: string; label?: string; gameId?: string }): { id: string } | Promise<{ id: string }>;
  fail(input: { id: string; reason: string }): unknown | Promise<unknown>;
};

const mediaErrorCode = (error: unknown, aborted?: boolean) => {
  if (aborted) return "cancelled";
  const code = toFailure(error).code, cause = error instanceof Error && error.cause ? toFailure(error.cause).code : undefined;
  return code === "save_too_large" || code === "invalid_input" ? code : cause === "save_too_large" || cause === "invalid_input" ? cause : "unavailable";
};

type MediaOptions = { fetch?: typeof fetch; timeout?: number; signal?: AbortSignal; assets?: MediaAssetSink; allowAsync?: boolean; reserveBefore?: boolean };
type MediaSpec<M> = {
  kind: "audio" | "image"; empty: string; maxBytes: number; defaultTimeout: number; label?: string; gameId?: string; async?: boolean;
  resolve: (config: ModelsConfig, keys: Record<string, SavedKey>, fetchImpl?: typeof fetch) => { name: string; apiKey?: string; model: M };
  produce: (model: M, abortSignal: AbortSignal) => Promise<Uint8Array>;
  detect: (bytes: Uint8Array) => string | null;
};

async function runMedia<M>(source: ModelsSource, spec: MediaSpec<M>, options: MediaOptions) {
  const { config, keys = {}, fetch: sourceFetch, scrub } = typeof source === "function" ? source() : { config: source, keys: {} };
  if (!config) throw fail("unavailable", spec.empty);
  const clean = (text: string, apiKey?: string) => (scrub ? scrub(scrubKey(text, apiKey)) : scrubKey(text, apiKey));
  let target: { name: string; apiKey?: string; model: M };
  try { target = spec.resolve(config, keys, options.fetch ?? sourceFetch); }
  catch (error) { const f = toFailure(error); throw fail(f.code === "internal" ? "unavailable" : f.code, clean(f.message)); }
  if (options.signal?.aborted) throw fail("cancelled", "Stopped");
  const label = spec.label?.trim().slice(0, 120) || undefined, doAsync = Boolean(spec.async && options.assets && options.allowAsync);
  const reserved = options.assets && (doAsync || options.reserveBefore !== false) ? await options.assets.reserve({ kind: spec.kind, label, gameId: spec.gameId }) : undefined;
  const finish = async (): Promise<{ mime: string; base64: string; asset?: string }> => {
    const timeout = AbortSignal.timeout(options.timeout ?? spec.defaultTimeout);
    const abortSignal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const bytes = await spec.produce(target.model, abortSignal);
      if (bytes.length > spec.maxBytes) throw fail("save_too_large", `Asset exceeds ${spec.maxBytes} byte limit`);
      const mime = spec.detect(bytes);
      if (!mime) throw fail("unavailable", `${target.name} returned unsupported ${spec.kind}`);
      const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      if (!options.assets) return { mime, base64 };
      const saved = await options.assets.put({ ...(reserved ? { id: reserved.id } : { label, gameId: spec.gameId }), kind: spec.kind, mime, data: base64 });
      return { mime, base64, asset: reserved?.id ?? saved.id };
    } catch (error) {
      const detail = describeUpstreamError(error, abortSignal);
      const cleaned = clean(detail.startsWith(`${target.name} `) ? detail : `${target.name} failed: ${detail}`, target.apiKey);
      if (reserved && options.assets) try { await options.assets.fail({ id: reserved.id, reason: cleaned.slice(0, 300) }); } catch {}
      throw fail(mediaErrorCode(error, options.signal?.aborted), cleaned, { retryable: !abortSignal.aborted && temporary(error) });
    }
  };
  if (doAsync && reserved) return { model: target.name, asset: reserved.id, pending: true, done: finish().then(() => {}, () => {}) };
  const { mime, base64, asset } = await finish();
  return asset ? { model: target.name, asset, pending: false, mime } : { model: target.name, pending: false, mime, base64 };
}

export function synthesizeSpeech(
  source: ModelsSource, input: { text: string; voice?: string; format?: SpeechFormat; purpose?: string; label?: string; gameId?: string }, options: MediaOptions = {},
): Promise<{ model: string; mime: string; asset?: string; audioBase64?: string }> {
  return runMedia(source, {
    kind: "audio", empty: "No speech model is configured", maxBytes: MAX_SPEECH_BYTES, defaultTimeout: SPEECH_TIMEOUT,
    label: input.label ?? input.text, gameId: input.gameId, resolve: (c, k, f) => resolveSpeechTarget(c, k, input.purpose ?? "speech", f), detect: detectMedia("audio"),
    produce: async (m, abortSignal) => (await generateSpeech({ model: m, text: input.text, maxRetries: 0, abortSignal, ...(input.voice && { voice: input.voice }), ...(input.format && { outputFormat: input.format }) })).audio.uint8Array,
  }, options).then((out) => ({ model: out.model, mime: out.mime!, ...(out.asset ? { asset: out.asset } : { audioBase64: out.base64 }) }));
}

export function generatePicture(
  source: ModelsSource, input: { prompt: string; size?: string; aspectRatio?: string; purpose?: string; label?: string; gameId?: string; async?: boolean }, options: MediaOptions = {},
): Promise<{ model: string; asset?: string; pending: boolean; mime?: string; imageBase64?: string; done?: Promise<void> }> {
  return runMedia(source, {
    kind: "image", empty: "No image model is configured", maxBytes: MAX_IMAGE_BYTES, defaultTimeout: IMAGE_TIMEOUT,
    label: input.label ?? input.prompt, gameId: input.gameId, async: input.async, resolve: (c, k, f) => resolveImageTarget(c, k, input.purpose ?? "image", f), detect: detectMedia("image"),
    produce: async (m, abortSignal) => (await generateImage({ model: m, prompt: input.prompt, maxRetries: 0, abortSignal, ...(input.size && { size: input.size as `${number}x${number}` }), ...(input.aspectRatio && { aspectRatio: input.aspectRatio as `${number}:${number}` }) })).image.uint8Array,
  }, options).then((out) => ({ model: out.model, pending: out.pending, ...(out.asset && { asset: out.asset }), ...(out.mime && { mime: out.mime }), ...(out.base64 && { imageBase64: out.base64 }), ...(out.done && { done: out.done }) }));
}

/** Tests reachability and credentials for one text or decision provider/model through the Vercel AI SDK. */
export async function testConnection(options: {
  provider: string; model: string; type?: ProviderType; url?: string; apiKey?: string;
  kind?: "text" | "decision"; fetch?: typeof fetch; scrub?: (text: string) => string; timeout?: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const abortSignal = AbortSignal.timeout(options.timeout ?? 20_000);
  const init: TargetInit = { type: options.type, name: options.provider, model: options.model, url: options.url, apiKey: options.apiKey, fetch: options.fetch };
  try {
    if (options.kind === "decision") {
      await experimental_decide({
        model: createDecisionModel(init), state: "ping",
        questions: { ok: { type: "boolean", instructions: "Return true if the state is ping." } },
        maxRetries: 0, abortSignal,
      });
    } else {
      await generateText({ model: createModel(init), prompt: "Reply with OK.", maxOutputTokens: 8, maxRetries: 0, abortSignal });
    }
    return { ok: true };
  } catch (error) {
    const cleaned = scrubKey(describeUpstreamError(error, abortSignal), options.apiKey);
    return { ok: false, error: options.scrub ? options.scrub(cleaned) : cleaned };
  }
}

/** Finds the model for a purpose and asks it, through the Vercel AI SDK. */
export function models(
  source: ModelsSource,
  options: { fetch?: typeof fetch; timeout?: number; fallback?: Plugin; assets?: MediaAssetSink; shutdownSignal?: AbortSignal; trackJob?: (done: Promise<unknown>) => void; onReasoning?: (text: string) => void } = {},
) {
  const demo = options.fallback?.provides.get(model.name)?.methods.text;
  const demoDecide = options.fallback?.provides.get(decision.name)?.methods.decide;
  if (typeof source !== "function") for (const purpose of Object.keys(source.text)) resolveTarget(source, {}, purpose, options.fetch);

  return definePlugin({ id: "official.models", scope: "host", uses: { assets: every(assets) } })
    .provide(model, {
      async text(input, ctx) {
        const { config, keys = {}, fetch: sourceFetch, scrub, scrubTerms, signal: sourceSignal } = typeof source === "function" ? source() : { config: source, keys: {} };
        if (!config) { if (!demo) throw fail("unavailable", "No model is configured"); return (await demo(input, ctx)) as TextOutput; }
        const { purpose, messages, tools, preview } = input;
        const { name, apiKey, model, params } = resolveTarget(config, keys, purpose, options.fetch ?? sourceFetch);
        const { reasoningEffort, ...callParams } = params, names = new Map(tools.map((t) => [encode(t.name), t.name]));
        const abortSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(options.timeout ?? TIMEOUT), ...(sourceSignal ? [sourceSignal] : [])]);
        const clean = (s: string) => { const c = scrubKey(s, apiKey); return scrub ? scrub(c) : c; };
        const allNeedles = [...new Set([...keyNeedles(apiKey), ...(scrubTerms ?? []).filter(Boolean)])].sort((a, b) => b.length - a.length);
        const request = {
          model, abortSignal, maxRetries: 0, ...callParams, ...(reasoningEffort && reasoningEffort !== "provider-default" ? { reasoning: reasoningEffort } : {}),
          messages: messages.map(({ role, text }) => ({ role, content: text })), allowSystemInMessages: true,
          tools: Object.fromEntries(tools.map((t) => [encode(t.name), tool({ description: t.description, inputSchema: jsonSchema(t.input as JSONSchema7) })])),
        };
        const emitReasoning = (c: string) => { if (c) { reasoningSink.getStore()?.(c); options.onReasoning?.(c); } };
        const makeStream = (send: (s: string) => Promise<void> | void) => {
          let pending = "";
          const flush = async (all = false) => {
            if (!pending) return;
            let cut = all ? pending.length : pending.length - suffixPrefixLen(pending, allNeedles);
            for (let hit = !all; hit && cut > 0;) { hit = false; for (const n of allNeedles) { const idx = pending.indexOf(n, Math.max(0, cut - n.length + 1)); if (idx >= 0 && idx < cut && idx + n.length > cut) { cut = idx; hit = true; break; } } }
            if (cut > 0) { const piece = clean(pending.slice(0, cut)); pending = pending.slice(cut); if (piece) await send(piece); }
          };
          return { push: async (t: string) => { if (!allNeedles.length && !scrub) await send(t); else { pending += t; await flush(false); } }, end: () => flush(true) };
        };
        let output = false;
        const attempt = async () => {
          let failure: unknown, reasoning = "", reasoningFull = false;
          const result = streamText({ ...request, onError: ({ error }) => { failure = error; } });
          const textOut = preview ? makeStream((s) => ctx.preview(s)) : undefined;
          const thinkOut = makeStream((s) => {
            const left = MAX_REASONING_CHARS - reasoning.length;
            if (left <= 0) { reasoningFull = true; return; }
            const piece = s.length > left ? (reasoningFull = true, s.slice(0, left)) : s;
            reasoning += piece; if (preview) emitReasoning(piece);
          });
          for await (const part of result.stream) {
            if (part.type === "text-delta" || part.type === "reasoning-delta" || part.type.startsWith("tool-")) output = true;
            if (part.type === "text-delta") await textOut?.push(part.text);
            else if (part.type === "reasoning-delta" && !reasoningFull && part.text) await thinkOut.push(part.text);
          }
          await textOut?.end(); await thinkOut.end();
          if (failure) throw failure;
          const [text, toolCalls, usage, reason] = await Promise.all([result.text, result.toolCalls, result.usage, result.finishReason]);
          if (reason === "length" || reason === "content-filter" || reason === "error") throw fail("unavailable", `stopped in the middle: ${reason}`);
          return {
            model: name, text: clean(text), ...(reasoning.trim() ? { reasoning } : {}),
            toolCalls: toolCalls.map((call) => ({ name: names.get(call.toolName) ?? call.toolName, input: apiKey || scrub ? scrubJson(call.input as Json, clean) : (call.input as Json) })),
            usage: { input: usage.inputTokens ?? 0, cached: usage.inputTokenDetails.cacheReadTokens ?? 0, output: usage.outputTokens ?? 0 },
          };
        };
        try {
          for (const delay of [1000, 4000]) {
            try { return await attempt(); }
            catch (error) { if (output || abortSignal.aborted || !temporary(error)) throw error; await wait(delay, undefined, { signal: abortSignal }); }
          }
          return await attempt();
        } catch (error) {
          const detail = describeUpstreamError(error, abortSignal), code = findCovelError(error)?.code ?? toFailure(error).code;
          throw fail(code === "not_allowed" ? "not_allowed" : "unavailable", clean(detail.startsWith(`${name} `) ? detail : `${name} failed: ${detail}`), { retryable: !output && !abortSignal.aborted && temporary(error) });
        }
      },
    })
    .provide(decision, {
      async decide(input, ctx) {
        const { config, keys = {}, fetch: sourceFetch, scrub, signal: sourceSignal } = typeof source === "function" ? source() : { config: source, keys: {} };
        if (!config) { if (!demoDecide) throw fail("unavailable", "No decision model is configured"); return (await demoDecide(input, ctx)) as DecisionOutput; }
        let target: ReturnType<typeof resolveDecisionTarget>;
        try { target = resolveDecisionTarget(config, keys, input.purpose, options.fetch ?? sourceFetch); }
        catch (error) { const f = toFailure(error); throw fail(f.code === "internal" ? "unavailable" : f.code, scrub ? scrub(f.message) : f.message); }
        const { name, apiKey, model: decisionModel, params: { reasoningEffort, maxOutputTokens } } = target;
        const clean = (s: string) => { const c = scrubKey(s, apiKey); return scrub ? scrub(c) : c; };
        const abortSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(options.timeout ?? TIMEOUT), ...(sourceSignal ? [sourceSignal] : [])]);
        try {
          const res = await experimental_decide({
            model: decisionModel, state: input.state, questions: input.questions, maxRetries: 0, abortSignal,
            ...(maxOutputTokens !== undefined && { maxOutputTokens }), ...(reasoningEffort && reasoningEffort !== "provider-default" && { reasoning: reasoningEffort }),
          });
          return { model: name, answers: res.answers as DecisionOutput["answers"], usage: { input: res.usage.inputTokens ?? 0, cached: 0, output: res.usage.outputTokens ?? 0 } };
        } catch (error) {
          const detail = describeUpstreamError(error, abortSignal), code = findCovelError(error)?.code ?? toFailure(error).code;
          throw fail(code === "not_allowed" || code === "invalid_input" ? code : "unavailable", clean(detail.startsWith(`${name} `) ? detail : `${name} failed: ${detail}`), { retryable: !abortSignal.aborted && temporary(error) });
        }
      },
    })
    .provide(speech, {
      speak: (input, ctx) => synthesizeSpeech(source, input, { fetch: options.fetch, timeout: options.timeout, signal: ctx.signal, assets: options.assets ?? ctx.use?.assets?.[0], reserveBefore: false }),
    })
    .provide(image, {
      async generate(input, ctx) {
        const sink = options.assets ?? ctx.use?.assets?.[0], bg = Boolean(options.assets && input.async);
        const { done, ...out } = await generatePicture(source, input, {
          fetch: options.fetch, timeout: options.timeout, signal: bg ? options.shutdownSignal : ctx.signal, assets: sink, allowAsync: Boolean(options.assets), reserveBefore: false,
        });
        if (done) options.trackJob?.(done);
        return out;
      },
    });
}
