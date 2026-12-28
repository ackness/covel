import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { fail } from "#kernel";
import { image } from "#contracts/image";
import { speech } from "#contracts/speech";
import type { ModelProviderView, ModelsView } from "../web/messages.ts";
export type { ModelProviderView, ModelsView };
import { generatePicture, synthesizeSpeech, transcribeAudio, type MediaAssetSink } from "../plugins/media-models/index.ts";
import { testConnection } from "../plugins/models/index.ts";
import {
  cleanParams,
  cleanWith,
  describeUpstreamError,
  effectiveProviderUrl,
  modelParamsSchema,
  modelPriceSchema,
  modelsSchema,
  parseModelRef,
  providerTypes,
  providerUrlSchema,
  resolveProviderAuth,
  type ModelParams,
  type ModelPrice,
  type ModelsConfig,
  type ProviderType,
  type SavedKey,
} from "./model-shared.ts";
import { readBodyBuffer, readRegularJson } from "./host-io.ts";
import { commitFilePair, createProxyScrubber, resolveProxyFetch } from "./proxy.ts";

const savedKeysSchema = z.record(z.string(), z.strictObject({ url: providerUrlSchema, key: z.string().min(1), type: z.enum(providerTypes).optional() }));
const safeKey = (schema: z.ZodString) => schema.refine((k) => k !== "__proto__" && k !== "constructor" && k !== "prototype");
const purposeKey = safeKey(z.string().trim().min(1).max(64).regex(/^[\w.-]+$/));
const priceKey = safeKey(z.string().trim().min(1).max(200));

export const saveModelsSchema = z.strictObject({
  providers: z.array(
    z
      .strictObject({
        name: purposeKey,
        type: z.enum(providerTypes).default("openai-compatible"),
        url: providerUrlSchema.optional(),
        apiKey: z.string().max(512).optional(),
      })
      .refine((p) => p.type !== "openai-compatible" || Boolean(p.url), "OpenAI-compatible providers require a url"),
  ),
  text: z.record(purposeKey, z.string().trim()),
  params: z.record(purposeKey, modelParamsSchema).optional(),
  prices: z.record(priceKey, modelPriceSchema).optional(),
});

export const discoverModelsSchema = z.strictObject({
  provider: z.string().trim().min(1).max(64),
  type: z.enum(providerTypes).optional(),
  url: z.union([providerUrlSchema, z.literal("")]).optional(),
  apiKey: z.string().max(512).optional(),
});

export const testModelSchema = discoverModelsSchema.extend({
  model: z.string().trim().min(1).max(200),
  kind: z.enum(["text", "decision"]).optional(),
});

const optionalGameId = z.string().trim().min(1).max(120).optional();

export const speakSchema = z.strictObject({
  ...speech.methods.speak.input.shape,
  purpose: purposeKey.default("speech"),
  gameId: optionalGameId,
});

export const transcribeQuerySchema = z.strictObject({
  language: z.string().trim().min(1).max(16).optional(),
  prompt: z.string().trim().min(1).max(500).optional(),
  purpose: purposeKey.default("transcribe"),
});

export const imageRequestSchema = z.strictObject({
  ...image.methods.generate.input.shape,
  purpose: purposeKey.default("image"),
  gameId: optionalGameId,
  async: z.boolean().default(true),
});

export function keysPathOf(modelsPath: string): string {
  const base = basename(modelsPath);
  if (base === "models.json") return join(dirname(modelsPath), "keys.json");
  return join(dirname(modelsPath), `${base}.keys.json`);
}

export const readSavedKeys = (modelsPath: string): Record<string, SavedKey> =>
  readRegularJson(keysPathOf(modelsPath), (v) => savedKeysSchema.parse(v), "Saved keys file") ?? {};

export const readModelsConfig = (modelsPath?: string): ModelsConfig | undefined =>
  modelsPath ? readRegularJson(modelsPath, (v) => modelsSchema.parse(v), "Models config file") : undefined;

export function inspectModelsConfig(modelsPath?: string): { config?: ModelsConfig; error?: string } {
  try {
    const config = readModelsConfig(modelsPath);
    if (config && modelsPath) readSavedKeys(modelsPath);
    return { config };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Models config file is invalid" };
  }
}

export const resolveProviderKey = resolveProviderAuth;

export function describeModels(modelsPath?: string): ModelsView {
  const config = readModelsConfig(modelsPath);
  if (!config) return { providers: [], text: {} };
  const saved = modelsPath ? readSavedKeys(modelsPath) : {};
  const providers = Object.entries(config.providers).map(([name, provider]) => {
    const { apiKey, source } = resolveProviderKey(name, provider, saved);
    return {
      name,
      type: provider.type ?? "openai-compatible",
      url: provider.url ?? "",
      hasKey: Boolean(apiKey),
      keySource: source,
    };
  });
  return {
    providers,
    text: { ...config.text },
    ...(config.params && Object.keys(config.params).length > 0 ? { params: config.params } : {}),
    ...(config.prices && Object.keys(config.prices).length > 0 ? { prices: config.prices } : {}),
  };
}

export function saveModels(modelsPath: string, raw: z.input<typeof saveModelsSchema>): ModelsView {
  const input = saveModelsSchema.parse(raw);
  const oldConfig = readModelsConfig(modelsPath);
  const oldKeys = readSavedKeys(modelsPath);

  if (input.providers.length === 0 && Object.values(input.text).every((v) => !v)) {
    commitFilePair([
      { path: modelsPath, content: undefined },
      { path: keysPathOf(modelsPath), content: undefined },
    ]);
    return { providers: [], text: {} };
  }

  const providers: ModelsConfig["providers"] = {};
  const nextKeys: Record<string, SavedKey> = {};
  for (const item of input.providers) {
    if (Object.hasOwn(providers, item.name)) throw fail("invalid_input", `Duplicate provider "${item.name}"`);
    const targetUrl = effectiveProviderUrl({ type: item.type, url: item.url });
    if (!targetUrl) throw fail("invalid_input", `Provider "${item.name}" requires a url`);
    const prev = oldConfig && Object.hasOwn(oldConfig.providers, item.name) ? oldConfig.providers[item.name] : undefined;
    // Preserve env var reference and saved key only when provider name, type and effective URL are unchanged.
    const sameTarget = Boolean(prev && (prev.type ?? "openai-compatible") === item.type && effectiveProviderUrl(prev) === targetUrl);
    const keepEnv = sameTarget && prev?.key ? prev.key : undefined;
    providers[item.name] = {
      ...(item.type !== "openai-compatible" ? { type: item.type } : {}),
      ...(item.url ? { url: item.url } : {}),
      ...(keepEnv ? { key: keepEnv } : {}),
    };
    const entered = item.apiKey?.trim();
    const oldSaved = Object.hasOwn(oldKeys, item.name) ? oldKeys[item.name] : undefined;
    if (entered) nextKeys[item.name] = { url: targetUrl, key: entered, ...(item.type !== "openai-compatible" ? { type: item.type } : {}) };
    else if (sameTarget && oldSaved?.url === targetUrl && (oldSaved.type ?? "openai-compatible") === item.type) {
      nextKeys[item.name] = oldSaved;
    }
  }

  // Merge with existing extra roles (e.g. author) not present in the submitted form.
  const mergedText: Record<string, string> = { ...(oldConfig?.text ?? {}) };
  for (const [purpose, value] of Object.entries(input.text)) {
    if (value) mergedText[purpose] = value;
    else delete mergedText[purpose];
  }

  const text: Record<string, string> = {};
  for (const [purpose, value] of Object.entries(mergedText)) {
    if (!parseModelRef(value, providers))
      throw fail("invalid_input", `"${value}" for "${purpose}" must be provider/model`);
    text[purpose] = value;
  }
  if (!text.default) throw fail("invalid_input", 'A "default" model is required');

  // Merge optional generation params; an empty object clears one purpose, omitting `params` preserves existing ones.
  const mergedParams: Record<string, ModelParams> = { ...(oldConfig?.params ?? {}) };
  if (input.params !== undefined) {
    for (const [purpose, value] of Object.entries(input.params)) {
      const cleaned = cleanParams(value);
      if (Object.keys(cleaned).length > 0) mergedParams[purpose] = cleaned;
      else delete mergedParams[purpose];
    }
  }
  const params = Object.keys(mergedParams).length > 0 ? mergedParams : undefined;

  let prices: Record<string, ModelPrice> | undefined = oldConfig?.prices;
  if (input.prices !== undefined) {
    const cleaned: Record<string, ModelPrice> = {};
    for (const [key, value] of Object.entries(input.prices)) {
      const name = key.trim();
      if (!name) continue;
      cleaned[name] = { input: value.input, output: value.output, ...(value.cached !== undefined ? { cached: value.cached } : {}) };
    }
    prices = Object.keys(cleaned).length > 0 ? cleaned : undefined;
  }

  const config = modelsSchema.parse({ providers, text, ...(params ? { params } : {}), ...(prices ? { prices } : {}) });
  commitFilePair([
    { path: modelsPath, content: `${JSON.stringify(config, null, 2)}\n` },
    { path: keysPathOf(modelsPath), content: `${JSON.stringify(nextKeys, null, 2)}\n`, mode: 0o600 },
  ]);
  return describeModels(modelsPath);
}

type ResolvedEndpoint =
  | { ok: true; type: ProviderType; url: string; apiKey?: string; fetch?: typeof fetch; scrub: (text: string) => string }
  | { ok: false; error: string };

function resolveEndpointTarget(
  modelsPath: string | undefined,
  input: z.output<typeof discoverModelsSchema>,
  fetchOverride?: typeof fetch,
): ResolvedEndpoint {
  const config = readModelsConfig(modelsPath);
  const saved = modelsPath ? readSavedKeys(modelsPath) : {};
  const existing = config && Object.hasOwn(config.providers, input.provider) ? config.providers[input.provider] : undefined;
  const type = input.type ?? existing?.type ?? "openai-compatible";
  const existingSameType = existing && (existing.type ?? "openai-compatible") === type ? existing : undefined;
  const url =
    input.url !== undefined
      ? input.url === ""
        ? effectiveProviderUrl({ type })
        : input.url
      : effectiveProviderUrl({ type, url: existingSameType?.url });
  if (!url) return { ok: false, error: existing ? `Provider "${input.provider}" requires a url` : `Unknown provider "${input.provider}"` };
  // Match game runtime key precedence and required-env checks: env wins for matching type + URL, then entered key, then saved key.
  const sameTarget = Boolean(existingSameType && effectiveProviderUrl(existingSameType) === url);
  const entered = input.apiKey?.trim() || undefined;
  const resolved = sameTarget && existingSameType
    ? resolveProviderKey(input.provider, existingSameType, saved, entered)
    : { apiKey: entered, source: "none" as const };
  if (resolved.missingEnv !== undefined) {
    return { ok: false, error: `The provider "${input.provider}" needs the environment variable ${resolved.missingEnv}` };
  }
  const scrub = createProxyScrubber(modelsPath);
  let proxyFetch: typeof fetch | undefined;
  if (!fetchOverride) {
    try { proxyFetch = resolveProxyFetch(modelsPath); }
    catch (error) { return { ok: false, error: scrub(error instanceof Error ? error.message : String(error)) }; }
  }
  return { ok: true, type, url, apiKey: resolved.apiKey, fetch: fetchOverride ?? proxyFetch, scrub };
}

export async function testModelConnection(
  modelsPath: string | undefined,
  raw: z.input<typeof testModelSchema>,
  options: { fetch?: typeof fetch; timeout?: number } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const input = testModelSchema.parse(raw);
  const target = resolveEndpointTarget(modelsPath, input, options.fetch);
  if (!target.ok) return target;
  return testConnection({
    provider: input.provider,
    model: input.model,
    type: target.type,
    url: target.url,
    apiKey: target.apiKey,
    kind: input.kind,
    fetch: target.fetch,
    scrub: target.scrub,
    timeout: options.timeout,
  });
}

const MAX_DISCOVER_BYTES = 2 * 1024 * 1024;
const MAX_DISCOVER_PAGES = 4;
const MAX_DISCOVER_MODELS = 500;

/** Lists available model IDs from one configured or draft provider endpoint (private mode only, no redirects, bounded size/pages). */
export async function discoverModels(
  modelsPath: string | undefined,
  raw: z.input<typeof discoverModelsSchema>,
  options: { fetch?: typeof fetch; timeout?: number; signal?: AbortSignal } = {},
): Promise<{ ok: true; models: string[]; truncated?: true } | { ok: false; error: string }> {
  const input = discoverModelsSchema.parse(raw);
  const target = resolveEndpointTarget(modelsPath, input, options.fetch);
  if (!target.ok) return target;
  if (target.type === "vercel") {
    return { ok: false, error: "Model discovery is not supported for Vercel AI Gateway; enter the model id manually" };
  }
  const clean = cleanWith(target.scrub, target.apiKey);
  const base = target.url.replace(/\/+$/, "");
  const headers: Record<string, string> = { accept: "application/json" };
  if (target.type === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (target.apiKey) headers["x-api-key"] = target.apiKey;
  } else if (target.type === "google") {
    if (target.apiKey) headers["x-goog-api-key"] = target.apiKey;
  } else if (target.apiKey) {
    headers.authorization = `Bearer ${target.apiKey}`;
  }
  const timeout = AbortSignal.timeout(options.timeout ?? 15_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const doFetch = target.fetch ?? globalThis.fetch;
  const found = new Set<string>();
  let cursor: string | undefined, truncated = false;
  try {
    for (let page = 0; page < MAX_DISCOVER_PAGES; page++) {
      const endpoint =
        target.type === "anthropic"
          ? `${base}/models?limit=100${cursor ? `&after_id=${encodeURIComponent(cursor)}` : ""}`
          : target.type === "google"
            ? `${base}/models?pageSize=100${cursor ? `&pageToken=${encodeURIComponent(cursor)}` : ""}`
            : `${base}/models`;
      const res = await doFetch(endpoint, { method: "GET", headers, redirect: "error", signal });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, error: clean(`Model list request failed with HTTP ${res.status}`) };
      }
      const declared = Number(res.headers.get("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > MAX_DISCOVER_BYTES) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, error: "Model list response exceeded size limit" };
      }
      const rawBuf = await readBodyBuffer(res.body, MAX_DISCOVER_BYTES, { onLimit: () => fail("unavailable", "Model list response exceeded size limit"), signal });
      const data = JSON.parse((rawBuf ?? Buffer.alloc(0)).toString("utf8")) as Record<string, unknown>;
      const rows = target.type === "google" ? data.models : data.data;
      if (!Array.isArray(rows)) return { ok: false, error: "Unexpected model list response format" };
      for (const item of rows) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        const id = target.type === "google"
          ? (typeof r.name === "string" ? r.name.replace(/^models\//, "").trim() : "")
          : (typeof r.id === "string" ? r.id.trim() : "");
        if (!id || id.length > 200 || found.has(id)) continue;
        if (found.size >= MAX_DISCOVER_MODELS) { truncated = true; break; }
        found.add(id);
      }
      if (truncated) break;
      if (target.type === "anthropic" && data.has_more === true && typeof data.last_id === "string" && data.last_id && data.last_id !== cursor) {
        if (page === MAX_DISCOVER_PAGES - 1) { truncated = true; break; }
        cursor = data.last_id;
      } else if (target.type === "google" && typeof data.nextPageToken === "string" && data.nextPageToken && data.nextPageToken !== cursor) {
        if (page === MAX_DISCOVER_PAGES - 1) { truncated = true; break; }
        cursor = data.nextPageToken;
      } else {
        break;
      }
    }
    return { ok: true, models: [...found].sort(), ...(truncated ? { truncated: true } : {}) };
  } catch (error) {
    return { ok: false, error: clean(describeUpstreamError(error, signal)) };
  }
}

/** Builds a live model source callback backed by `models.json`, saved keys, and proxy settings. */
export function readLiveModelSource(modelsPath?: string) {
  return () => {
    const config = readModelsConfig(modelsPath);
    if (!config) return {};
    return {
      config,
      keys: modelsPath ? readSavedKeys(modelsPath) : {},
      fetch: resolveProxyFetch(modelsPath),
      scrub: createProxyScrubber(modelsPath),
    };
  };
}

function mediaContext(modelsPath: string | undefined, emptyMessage: string, fetchOverride?: typeof fetch) {
  const config = readModelsConfig(modelsPath);
  if (!config) throw fail("unavailable", emptyMessage);
  const keys = modelsPath ? readSavedKeys(modelsPath) : {};
  const scrub = createProxyScrubber(modelsPath);
  let proxyFetch: typeof fetch | undefined;
  if (!fetchOverride) {
    try { proxyFetch = resolveProxyFetch(modelsPath); }
    catch (error) { throw fail("unavailable", scrub(error instanceof Error ? error.message : String(error))); }
  }
  return () => ({ config, keys, fetch: proxyFetch, scrub });
}

/** Synthesizes speech for an explicit player request using configured models, keys, proxy and asset store. */
export async function generateSpeechAsset(
  modelsPath: string | undefined,
  raw: z.input<typeof speakSchema>,
  options: { assets?: MediaAssetSink; fetch?: typeof fetch; timeout?: number; signal?: AbortSignal } = {},
) {
  const input = speakSchema.parse(raw);
  const source = mediaContext(modelsPath, "No speech model is configured", options.fetch);
  return synthesizeSpeech(source, input, options);
}

/** Transcribes raw speech audio bytes using the configured transcription model, keys, and proxy. */
export async function transcribeAudioAsset(
  modelsPath: string | undefined,
  audio: Uint8Array,
  raw: z.input<typeof transcribeQuerySchema> = {},
  options: { mime?: string; fetch?: typeof fetch; timeout?: number; signal?: AbortSignal } = {},
) {
  const input = transcribeQuerySchema.parse(raw);
  const source = mediaContext(modelsPath, "No transcription model is configured", options.fetch);
  return transcribeAudio(source, { audio, mime: options.mime, language: input.language, prompt: input.prompt, purpose: input.purpose }, options);
}

/** Generates one image for an explicit player request using configured models, keys, proxy and asset store. */
export async function generateImageAsset(
  modelsPath: string | undefined,
  raw: z.input<typeof imageRequestSchema>,
  options: { assets?: MediaAssetSink; fetch?: typeof fetch; timeout?: number; signal?: AbortSignal } = {},
) {
  const input = imageRequestSchema.parse(raw);
  const source = mediaContext(modelsPath, "No image model is configured", options.fetch);
  return generatePicture(source, input, { ...options, allowAsync: true });
}
