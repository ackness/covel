import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { fail } from "#kernel";
import { image } from "#contracts/image";
import { speech } from "#contracts/speech";
import type {
  ConnectionDiagnosticsView,
  DiscoveredModelDetailView,
  ModelCatalogHintView,
  ModelProviderView,
  ModelsView,
} from "../web/messages.ts";
export type { ModelProviderView, ModelsView };
import { generatePicture, synthesizeSpeech, transcribeAudio, type MediaAssetSink } from "../plugins/media-models/index.ts";
import { testConnection } from "../plugins/models/index.ts";
import {
  cleanParams,
  cleanPrice,
  cleanSpec,
  cleanWith,
  computeAutoCompactAtChars,
  describeUpstreamError,
  directProviderTypes,
  effectiveCacheMode,
  effectiveProviderUrl,
  inferCatalogProvider,
  lookupCatalogModel,
  modelParamsSchema,
  modelPriceSchema,
  modelSpecSchema,
  modelsSchema,
  parseModelRef,
  pluginSourceIdSchema,
  providerTypes,
  providerUrlSchema,
  resolveModelPrice,
  resolveModelSpec,
  resolveProviderAuth,
  type DirectProviderType,
  type ModelParams,
  type ModelPrice,
  type ModelSpec,
  type ModelsConfig,
  type ProviderType,
  type SavedKey,
} from "./model-shared.ts";
import { readBodyBuffer, readRegularJson } from "./host-io.ts";
import type { ProviderPluginManager } from "./provider-plugins.ts";
import { commitFilePair, createProxyScrubber, resolveProxyFetch } from "./proxy.ts";

const savedKeysSchema = z.record(z.string(), z.strictObject({ url: providerUrlSchema, key: z.string().min(1), type: z.enum(directProviderTypes).optional() }));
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
        plugin: pluginSourceIdSchema.optional(),
        account: z.string().trim().min(1).max(128).optional(),
      })
      .superRefine((p, ctx) => {
        if (p.type === "plugin") {
          if (!p.plugin) ctx.addIssue({ code: "custom", path: ["plugin"], message: "Plugin providers require a plugin source id" });
          if (p.url !== undefined) ctx.addIssue({ code: "custom", path: ["url"], message: "Plugin providers use the plugin endpoint" });
          if (p.apiKey?.trim()) ctx.addIssue({ code: "custom", path: ["apiKey"], message: "Plugin providers manage credentials through the plugin" });
        } else {
          if (p.type === "openai-compatible" && !p.url) ctx.addIssue({ code: "custom", path: ["url"], message: "OpenAI-compatible providers require a url" });
          if (p.plugin !== undefined) ctx.addIssue({ code: "custom", path: ["plugin"], message: "Only plugin providers may set plugin" });
          if (p.account !== undefined) ctx.addIssue({ code: "custom", path: ["account"], message: "Only plugin providers may set account" });
        }
      }),
  ),
  text: z.record(purposeKey, z.string().trim()),
  params: z.record(purposeKey, modelParamsSchema).optional(),
  specs: z.record(priceKey, modelSpecSchema).optional(),
  prices: z.record(priceKey, modelPriceSchema).optional(),
});

export const discoverModelsSchema = z.strictObject({
  provider: z.string().trim().min(1).max(64),
  type: z.enum(providerTypes).optional(),
  url: z.union([providerUrlSchema, z.literal("")]).optional(),
  apiKey: z.string().max(512).optional(),
  plugin: pluginSourceIdSchema.optional(),
  account: z.string().trim().min(1).max(128).optional(),
});

export const testModelSchema = discoverModelsSchema.extend({
  model: z.string().trim().min(1).max(200),
  kind: z.enum(["text", "decision", "image", "speech", "transcribe"]).optional(),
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

export function describeModels(modelsPath?: string, providerPlugins?: ProviderPluginManager, language = "en"): ModelsView {
  const config = readModelsConfig(modelsPath);
  if (!config) return { providers: [], text: {} };
  const saved = modelsPath ? readSavedKeys(modelsPath) : {};
  const providers = Object.entries(config.providers).map(([name, provider]) => {
    const type = provider.type ?? "openai-compatible";
    if (type === "plugin") {
      const info = provider.plugin ? providerPlugins?.getSourceInfo(provider.plugin) : undefined;
      return {
        name,
        type: "plugin" as const,
        url: info?.baseUrl ?? "",
        hasKey: Boolean(info),
        keySource: "plugin" as const,
        ...(provider.plugin ? { plugin: provider.plugin } : {}),
        ...(provider.account ? { account: provider.account } : {}),
      };
    }
    const { apiKey, source } = resolveProviderKey(name, provider, saved);
    return {
      name,
      type,
      url: provider.url ?? "",
      hasKey: Boolean(apiKey),
      keySource: source,
    };
  });
  const catalogHints: Record<string, ModelCatalogHintView> = {};
  for (const ref of new Set(Object.values(config.text))) {
    const spec = resolveModelSpec(config, ref);
    const price = resolveModelPrice(config, ref);
    const autoCompactAtChars = computeAutoCompactAtChars({ ...config, text: { default: ref } }, "default", language);
    if (!spec && !price && autoCompactAtChars === null) continue;
    const { source: specSource, ...specFields } = spec ?? {};
    const parsedRef = parseModelRef(ref, config.providers);
    const prov = parsedRef ? config.providers[parsedRef.providerName] : undefined;
    const wireType = prov && prov.type !== "plugin" ? (prov.type ?? "openai-compatible") : undefined;
    const normalizedCacheMode = spec?.cacheMode && wireType
      ? effectiveCacheMode(wireType, spec.cacheMode)
      : spec?.cacheMode;
    const { source: priceSource, ...priceFields } = price ?? {};
    catalogHints[ref] = {
      ...specFields,
      ...(normalizedCacheMode ? { cacheMode: normalizedCacheMode } : {}),
      ...(autoCompactAtChars !== null ? { autoCompactAtChars } : {}),
      ...(price ? { price: priceFields as ModelPrice } : {}),
      ...(specSource ? { specSource } : {}),
      ...(priceSource ? { priceSource } : {}),
    };
  }
  return {
    providers,
    text: { ...config.text },
    ...(config.params && Object.keys(config.params).length > 0 ? { params: config.params } : {}),
    ...(config.specs && Object.keys(config.specs).length > 0 ? { specs: config.specs } : {}),
    ...(config.prices && Object.keys(config.prices).length > 0 ? { prices: config.prices } : {}),
    ...(Object.keys(catalogHints).length > 0 ? { catalogHints } : {}),
  };
}

export function saveModels(modelsPath: string, raw: z.input<typeof saveModelsSchema>, providerPlugins?: ProviderPluginManager): ModelsView {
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
    if (item.type === "plugin") {
      providers[item.name] = {
        type: "plugin",
        plugin: item.plugin!,
        ...(item.account ? { account: item.account } : {}),
      };
      continue;
    }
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

  let specs: Record<string, ModelSpec> | undefined = oldConfig?.specs;
  if (input.specs !== undefined) {
    const cleaned: Record<string, ModelSpec> = {};
    for (const [key, value] of Object.entries(input.specs)) {
      const name = key.trim();
      if (!name) continue;
      const spec = cleanSpec(value);
      if (Object.keys(spec).length > 0) cleaned[name] = spec;
    }
    specs = Object.keys(cleaned).length > 0 ? cleaned : undefined;
  }

  let prices: Record<string, ModelPrice> | undefined = oldConfig?.prices;
  if (input.prices !== undefined) {
    const cleaned: Record<string, ModelPrice> = {};
    for (const [key, value] of Object.entries(input.prices)) {
      const name = key.trim();
      if (!name) continue;
      cleaned[name] = cleanPrice(value);
    }
    prices = Object.keys(cleaned).length > 0 ? cleaned : undefined;
  }

  const config = modelsSchema.parse({ providers, text, ...(params ? { params } : {}), ...(specs ? { specs } : {}), ...(prices ? { prices } : {}) });
  commitFilePair([
    { path: modelsPath, content: `${JSON.stringify(config, null, 2)}\n` },
    { path: keysPathOf(modelsPath), content: `${JSON.stringify(nextKeys, null, 2)}\n`, mode: 0o600 },
  ]);
  return describeModels(modelsPath, providerPlugins);
}

type DirectEndpoint = {
  type: DirectProviderType;
  url: string;
  apiKey?: string;
  fetch?: typeof fetch;
  scrub?: (text: string) => string;
};
type ResolvedEndpoint = (DirectEndpoint & { ok: true; pluginCapabilities?: readonly string[] }) | { ok: false; error: string };

function resolvePluginRef(input: { provider: string; plugin?: string; account?: string }, existing: ModelsConfig["providers"][string] | undefined, providerPlugins?: ProviderPluginManager) {
  const saved = existing?.type === "plugin" ? existing : undefined;
  const pluginSource = input.plugin ?? saved?.plugin;
  const account = input.account ?? (saved?.plugin === pluginSource ? saved?.account : undefined);
  if (!pluginSource) return { ok: false as const, error: `Provider "${input.provider}" requires a plugin source` };
  if (!providerPlugins) return { ok: false as const, error: `Provider plugin "${pluginSource}" is not loaded` };
  return { ok: true as const, pluginSource, account, manager: providerPlugins };
}

function resolveEndpointTarget(
  modelsPath: string | undefined,
  input: z.output<typeof discoverModelsSchema>,
  fetchOverride?: typeof fetch,
  providerPlugins?: ProviderPluginManager,
): ResolvedEndpoint {
  const config = readModelsConfig(modelsPath);
  const saved = modelsPath ? readSavedKeys(modelsPath) : {};
  const existing = config && Object.hasOwn(config.providers, input.provider) ? config.providers[input.provider] : undefined;
  const type = input.type ?? existing?.type ?? "openai-compatible";
  const scrub = createProxyScrubber(modelsPath);
  if (type === "plugin") {
    const ref = resolvePluginRef(input, existing, providerPlugins);
    if (!ref.ok) return ref;
    try {
      const transport = ref.manager.resolveTransport(ref.pluginSource, ref.account, fetchOverride);
      const mergedScrub = transport.scrub ? (t: string) => transport.scrub!(scrub(t)) : scrub;
      return { ok: true, type: transport.wireType, url: transport.baseURL, fetch: transport.fetch, scrub: mergedScrub, pluginCapabilities: transport.capabilities };
    } catch (error) {
      return { ok: false, error: ref.manager.scrub(scrub(error instanceof Error ? error.message : String(error))) };
    }
  }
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
  let proxyFetch: typeof fetch | undefined;
  if (!fetchOverride) {
    try { proxyFetch = resolveProxyFetch(modelsPath); }
    catch (error) { return { ok: false, error: scrub(error instanceof Error ? error.message : String(error)) }; }
  }
  return { ok: true, type, url, apiKey: resolved.apiKey, fetch: fetchOverride ?? proxyFetch, scrub };
}

/** Builds a tiny valid 0.1s 8kHz 16-bit mono PCM WAV for transcription connectivity checks. */
function silentWavSample(): Uint8Array {
  const dataLen = 1600;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataLen, 40);
  return new Uint8Array(buf);
}

export async function testModelConnection(
  modelsPath: string | undefined,
  raw: z.input<typeof testModelSchema>,
  options: { fetch?: typeof fetch; timeout?: number; providerPlugins?: ProviderPluginManager } = {},
): Promise<{ ok: true; diagnostics?: ConnectionDiagnosticsView } | { ok: false; error: string }> {
  const input = testModelSchema.parse(raw);
  const target = resolveEndpointTarget(modelsPath, input, options.fetch, options.providerPlugins);
  if (!target.ok) return target;
  const kind = input.kind ?? "text";
  if (target.pluginCapabilities && !target.pluginCapabilities.includes(kind)) {
    return { ok: false, error: `Provider plugin does not support ${kind}` };
  }
  if (kind === "speech" || kind === "image" || kind === "transcribe") {
    const ref = `${input.provider}/${input.model}`;
    const tempSource = () => ({
      config: {
        providers: { [input.provider]: { ...(target.type !== "openai-compatible" ? { type: target.type } : {}), url: target.url } },
        text: { default: ref, [kind]: ref },
      },
      keys: target.apiKey ? { [input.provider]: { url: target.url, key: target.apiKey, ...(target.type !== "openai-compatible" ? { type: target.type } : {}) } } : {},
      fetch: target.fetch,
      scrub: target.scrub,
    });
    try {
      if (kind === "speech") await synthesizeSpeech(tempSource, { text: "OK.", purpose: "speech" }, { timeout: options.timeout ?? 60_000 });
      else if (kind === "image") await generatePicture(tempSource, { prompt: "A single dot.", purpose: "image" }, { timeout: options.timeout ?? 60_000 });
      else await transcribeAudio(tempSource, { audio: silentWavSample(), mime: "audio/wav", purpose: "transcribe" }, { timeout: options.timeout ?? 60_000 });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: cleanWith(target.scrub, target.apiKey)(error instanceof Error ? error.message : String(error)) };
    }
  }
  let savedConfig: ModelsConfig | undefined;
  try { savedConfig = readModelsConfig(modelsPath); } catch {}
  const ref = `${input.provider}/${input.model}`;
  const manualSpec = savedConfig?.specs
    ? (Object.hasOwn(savedConfig.specs, ref) ? savedConfig.specs[ref] : (Object.hasOwn(savedConfig.specs, input.model) ? savedConfig.specs[input.model] : undefined))
    : undefined;
  const res = await testConnection({
    provider: input.provider,
    model: input.model,
    type: target.type,
    url: target.url,
    apiKey: target.apiKey,
    cacheMode: manualSpec?.cacheMode,
    kind,
    fetch: target.fetch,
    scrub: target.scrub,
    timeout: options.timeout,
  });
  if (!res.ok || !res.diagnostics) return res;
  const catalogHit = lookupCatalogModel(inferCatalogProvider({ type: target.type, url: target.url }), input.model);
  const contextTokens = manualSpec?.contextTokens ?? catalogHit?.contextTokens;
  return {
    ok: true,
    diagnostics: {
      ...res.diagnostics,
      ...(catalogHit ? { catalogMatch: true } : {}),
      ...(contextTokens ? { contextTokens } : {}),
    },
  };
}

const MAX_DISCOVER_BYTES = 2 * 1024 * 1024;
const MAX_DISCOVER_PAGES = 4;
const MAX_DISCOVER_MODELS = 500;

const parsePerTokenToPerMillion = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : (typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e12) / 1e6 : undefined;
};
const parsePosInt = (v: unknown, min: number, max: number): number | undefined => {
  const n = typeof v === "number" ? v : (typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : undefined;
};
function extractDiscoveredDetail(r: Record<string, unknown>): DiscoveredModelDetailView | undefined {
  const top = r.top_provider && typeof r.top_provider === "object" && !Array.isArray(r.top_provider) ? (r.top_provider as Record<string, unknown>) : undefined;
  const contextTokens = parsePosInt(r.context_length ?? r.inputTokenLimit ?? r.context_window, 1024, 10_000_000);
  const maxOutputTokens = parsePosInt(top?.max_completion_tokens ?? r.outputTokenLimit ?? r.max_completion_tokens ?? r.max_output_tokens, 1, 1_000_000);
  const pricing = r.pricing && typeof r.pricing === "object" && !Array.isArray(r.pricing) ? (r.pricing as Record<string, unknown>) : undefined;
  let price: ModelPrice | undefined;
  if (pricing) {
    const input = parsePerTokenToPerMillion(pricing.prompt ?? pricing.input);
    const output = parsePerTokenToPerMillion(pricing.completion ?? pricing.output);
    if (input !== undefined && output !== undefined) {
      const cached = parsePerTokenToPerMillion(pricing.input_cache_read ?? pricing.cachedInputTokens ?? pricing.cache_read);
      const cacheWrite = parsePerTokenToPerMillion(pricing.input_cache_write ?? pricing.cacheCreationInputTokens ?? pricing.cache_write);
      price = { input, output, ...(cached !== undefined ? { cached } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}) };
    }
  }
  if (!contextTokens && !maxOutputTokens && !price) return undefined;
  return { ...(contextTokens ? { contextTokens } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}), ...(price ? { price } : {}) };
}

/** Lists available model IDs from one configured or draft provider endpoint (private mode only, no redirects, bounded size/pages). */
export async function discoverModels(
  modelsPath: string | undefined,
  raw: z.input<typeof discoverModelsSchema>,
  options: { fetch?: typeof fetch; timeout?: number; signal?: AbortSignal; providerPlugins?: ProviderPluginManager } = {},
): Promise<{ ok: true; models: string[]; modelDetails?: Record<string, DiscoveredModelDetailView>; truncated?: true } | { ok: false; error: string }> {
  const input = discoverModelsSchema.parse(raw);
  const config = readModelsConfig(modelsPath);
  const existing = config && Object.hasOwn(config.providers, input.provider) ? config.providers[input.provider] : undefined;
  const effectiveType = input.type ?? existing?.type ?? "openai-compatible";
  if (effectiveType === "plugin") {
    const ref = resolvePluginRef(input, existing, options.providerPlugins);
    if (!ref.ok) return ref;
    return ref.manager.discoverModels(ref.pluginSource, ref.account, { fetch: options.fetch, signal: options.signal });
  }
  const target = resolveEndpointTarget(modelsPath, input, options.fetch, options.providerPlugins);
  if (!target.ok) return target;
  return discoverEndpointModels(target, options);
}

/** Query only the supplied transport and base. Visitor calls never resolve host credentials or plugins. */
export async function discoverEndpointModels(
  target: DirectEndpoint, options: { timeout?: number; signal?: AbortSignal; textOnly?: boolean },
): Promise<{ ok: true; models: string[]; modelDetails?: Record<string, DiscoveredModelDetailView>; truncated?: true } | { ok: false; error: string }> {
  const clean = cleanWith(target.scrub, target.apiKey);
  const base = target.url.replace(/\/+$/, "");
  const headers: Record<string, string> = { accept: "application/json" };
  if (target.type === "vercel") {
    headers["ai-gateway-protocol-version"] = "0.0.1";
    if (target.apiKey) headers["ai-gateway-auth-method"] = "api-key";
  }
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
  const found = new Map<string, number>();
  const modelDetails: Record<string, DiscoveredModelDetailView> = {};
  let cursor: string | undefined, truncated = false;
  try {
    for (let page = 0; page < MAX_DISCOVER_PAGES; page++) {
      let endpoint = target.type === "vercel" ? `${base}/config` : `${base}/models`;
      if (target.type === "anthropic") endpoint += `?limit=100${cursor ? `&after_id=${encodeURIComponent(cursor)}` : ""}`;
      if (target.type === "google") endpoint += `?pageSize=100${cursor ? `&pageToken=${encodeURIComponent(cursor)}` : ""}`;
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
      const rows = target.type === "google" || target.type === "vercel" ? data.models : data.data;
      if (!Array.isArray(rows)) return { ok: false, error: "Unexpected model list response format" };
      for (const item of rows) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        if (target.type === "vercel" && r.modelType && r.modelType !== "language") {
          if (options.textOnly || !["image", "speech", "transcription"].includes(String(r.modelType))) continue;
        }
        if (options.textOnly && target.type === "google" && Array.isArray(r.supportedGenerationMethods) && !r.supportedGenerationMethods.includes("generateContent")) continue;
        const id = target.type === "google"
          ? (typeof r.name === "string" ? r.name.replace(/^models\//, "").trim() : "")
          : (typeof r.id === "string" ? r.id.trim() : "");
        if (!id || id.length > 200 || found.has(id) || clean(id) !== id) continue;
        if (found.size >= MAX_DISCOVER_MODELS) { truncated = true; break; }
        const date = typeof r.created_at === "string" ? Date.parse(r.created_at) : NaN;
        const created = typeof r.created === "number" ? r.created * 1000 : date;
        found.set(id, Number.isFinite(created) ? created : 0);
        const detail = extractDiscoveredDetail(r);
        if (detail) modelDetails[id] = detail;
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
    const models = [...found.keys()].sort((a, b) => found.get(b)! - found.get(a)! || a.localeCompare(b));
    return {
      ok: true,
      models,
      ...(Object.keys(modelDetails).length > 0 ? { modelDetails } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (error) {
    return { ok: false, error: clean(describeUpstreamError(error, signal)) };
  }
}

const pluginResolverWithoutDupScrub = (providerPlugins: ProviderPluginManager) =>
  (sourceId: string, accountId?: string, fetchOverride?: typeof fetch) => ({
    ...providerPlugins.resolveTransport(sourceId, accountId, fetchOverride),
    scrub: undefined,
  });

/** Builds a live model source callback backed by `models.json`, saved keys, proxy settings, and trusted host provider plugins. */
export function readLiveModelSource(modelsPath?: string, providerPlugins?: ProviderPluginManager) {
  return () => {
    const config = readModelsConfig(modelsPath);
    if (!config) return {};
    const proxyScrub = createProxyScrubber(modelsPath);
    return {
      config,
      keys: modelsPath ? readSavedKeys(modelsPath) : {},
      fetch: resolveProxyFetch(modelsPath),
      scrub: providerPlugins ? (text: string) => providerPlugins.scrub(proxyScrub(text)) : proxyScrub,
      ...(providerPlugins ? { scrubTerms: providerPlugins.scrubTerms(), resolvePluginProvider: pluginResolverWithoutDupScrub(providerPlugins) } : {}),
    };
  };
}

function mediaContext(modelsPath: string | undefined, emptyMessage: string, fetchOverride?: typeof fetch, providerPlugins?: ProviderPluginManager) {
  const config = readModelsConfig(modelsPath);
  if (!config) throw fail("unavailable", emptyMessage);
  const keys = modelsPath ? readSavedKeys(modelsPath) : {};
  const proxyScrub = createProxyScrubber(modelsPath);
  const scrub = providerPlugins ? (text: string) => providerPlugins.scrub(proxyScrub(text)) : proxyScrub;
  let proxyFetch: typeof fetch | undefined;
  if (!fetchOverride) {
    try { proxyFetch = resolveProxyFetch(modelsPath); }
    catch (error) { throw fail("unavailable", scrub(error instanceof Error ? error.message : String(error))); }
  }
  return () => ({ config, keys, fetch: proxyFetch, scrub, ...(providerPlugins ? { resolvePluginProvider: pluginResolverWithoutDupScrub(providerPlugins) } : {}) });
}

/** Synthesizes speech for an explicit player request using configured models, keys, proxy and asset store. */
export async function generateSpeechAsset(
  modelsPath: string | undefined,
  raw: z.input<typeof speakSchema>,
  options: { assets?: MediaAssetSink; fetch?: typeof fetch; timeout?: number; signal?: AbortSignal; providerPlugins?: ProviderPluginManager } = {},
) {
  const input = speakSchema.parse(raw);
  const source = mediaContext(modelsPath, "No speech model is configured", options.fetch, options.providerPlugins);
  return synthesizeSpeech(source, input, options);
}

/** Transcribes raw speech audio bytes using the configured transcription model, keys, and proxy. */
export async function transcribeAudioAsset(
  modelsPath: string | undefined,
  audio: Uint8Array,
  raw: z.input<typeof transcribeQuerySchema> = {},
  options: { mime?: string; fetch?: typeof fetch; timeout?: number; signal?: AbortSignal; providerPlugins?: ProviderPluginManager } = {},
) {
  const input = transcribeQuerySchema.parse(raw);
  const source = mediaContext(modelsPath, "No transcription model is configured", options.fetch, options.providerPlugins);
  return transcribeAudio(source, { audio, mime: options.mime, language: input.language, prompt: input.prompt, purpose: input.purpose }, options);
}

/** Generates one image for an explicit player request using configured models, keys, proxy and asset store. */
export async function generateImageAsset(
  modelsPath: string | undefined,
  raw: z.input<typeof imageRequestSchema>,
  options: { assets?: MediaAssetSink; fetch?: typeof fetch; timeout?: number; signal?: AbortSignal; providerPlugins?: ProviderPluginManager } = {},
) {
  const input = imageRequestSchema.parse(raw);
  const source = mediaContext(modelsPath, "No image model is configured", options.fetch, options.providerPlugins);
  return generatePicture(source, input, { ...options, allowAsync: true });
}
