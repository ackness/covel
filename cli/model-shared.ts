import { z } from "zod";
import { CovelError, fail, toFailure } from "#kernel";
import catalogJson from "./model-catalog.json" with { type: "json" };

export const directProviderTypes = ["openai-compatible", "openai", "anthropic", "google", "vercel"] as const;
export type DirectProviderType = (typeof directProviderTypes)[number];
export const providerTypes = [...directProviderTypes, "plugin"] as const;
export type ProviderType = (typeof providerTypes)[number];
export const providerCapabilities = ["text", "decision", "image", "speech", "transcribe"] as const;
export type ProviderCapability = (typeof providerCapabilities)[number];
export const pluginProviderProtocols = ["openai-responses", "openai-chat", "anthropic", "google"] as const;
export type PluginProviderProtocol = (typeof pluginProviderProtocols)[number];
export const pluginSourceIdSchema = z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+\/[a-z0-9][a-z0-9-]{0,63}$/, "Plugin source must be <pluginId>/<providerId>");
export const defaultProviderUrls: Partial<Record<DirectProviderType, string>> = {
  openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta", vercel: "https://ai-gateway.vercel.sh/v4/ai",
};
export const effectiveProviderUrl = (provider: { type?: ProviderType; url?: string }): string | undefined => {
  const type = provider.type ?? "openai-compatible";
  if (type === "plugin") return undefined;
  return provider.url || defaultProviderUrls[type];
};
/** Normalizes cache mode to what the active wire protocol can actually send/use. */
export function effectiveCacheMode(type: DirectProviderType, specMode?: CacheMode): Exclude<CacheMode, "auto"> {
  if (specMode === "none") return "none";
  if (type === "anthropic") return specMode === "implicit" ? "implicit" : "anthropic";
  if (specMode === "anthropic" || specMode === "implicit") return "implicit";
  if (type === "openai" || type === "google") return "implicit";
  return "none";
}
export const isSafeProviderUrl = (raw: string): boolean => {
  const u = URL.parse(raw);
  return Boolean(u && (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && !u.search && !u.hash && !raw.includes("?") && !raw.includes("#"));
};
export const providerUrlSchema = z.url().refine(isSafeProviderUrl, "Provider url must be http(s) without credentials, query or fragment");
export const providerSchema = z.strictObject({
  type: z.enum(providerTypes).optional(),
  url: providerUrlSchema.optional(),
  key: z.string().optional(),
  plugin: pluginSourceIdSchema.optional(),
  account: z.string().trim().min(1).max(128).optional(),
}).superRefine((p, ctx) => {
  const type = p.type ?? "openai-compatible";
  if (type === "plugin") {
    if (!p.plugin) ctx.addIssue({ code: "custom", path: ["plugin"], message: "Plugin providers require a plugin source id" });
    if (p.url !== undefined) ctx.addIssue({ code: "custom", path: ["url"], message: "Plugin providers use the plugin endpoint" });
    if (p.key !== undefined) ctx.addIssue({ code: "custom", path: ["key"], message: "Plugin providers manage credentials through the plugin" });
  } else {
    if (type === "openai-compatible" && !p.url) ctx.addIssue({ code: "custom", path: ["url"], message: "OpenAI-compatible providers require a url" });
    if (p.plugin !== undefined) ctx.addIssue({ code: "custom", path: ["plugin"], message: "Only plugin providers may set plugin" });
    if (p.account !== undefined) ctx.addIssue({ code: "custom", path: ["account"], message: "Only plugin providers may set account" });
  }
});

export const reasoningEfforts = ["provider-default", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];
export const modelParamsSchema = z.strictObject({
  reasoningEffort: z.enum(reasoningEfforts).optional(), maxOutputTokens: z.int().min(1).max(1_000_000).optional(),
  temperature: z.number().min(0).max(2).optional(), topP: z.number().min(0).max(1).optional(), topK: z.int().min(1).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(), frequencyPenalty: z.number().min(-2).max(2).optional(),
  seed: z.int().optional(), stopSequences: z.array(z.string().min(1)).max(16).optional(),
});
export type ModelParams = z.infer<typeof modelParamsSchema>;
export const priceTierSchema = z.strictObject({
  aboveTokens: z.int().min(1000).max(10_000_000),
  input: z.number().min(0),
  output: z.number().min(0),
  cached: z.number().min(0).optional(),
  cacheWrite: z.number().min(0).optional(),
});
export type PriceTier = z.infer<typeof priceTierSchema>;
export const modelPriceSchema = z.strictObject({
  input: z.number().min(0),
  output: z.number().min(0),
  cached: z.number().min(0).optional(),
  cacheWrite: z.number().min(0).optional(),
  tiers: z.array(priceTierSchema).max(6).optional(),
});
export type ModelPrice = z.infer<typeof modelPriceSchema>;
export const cacheModes = ["auto", "implicit", "anthropic", "none"] as const;
export type CacheMode = (typeof cacheModes)[number];
export const modelSpecSchema = z.strictObject({
  contextTokens: z.int().min(1024).max(10_000_000).optional(),
  maxOutputTokens: z.int().min(1).max(1_000_000).optional(),
  compactCapTokens: z.int().min(2000).max(1_000_000).optional(),
  cacheMode: z.enum(cacheModes).optional(),
});
export type ModelSpec = z.infer<typeof modelSpecSchema>;
export type ModelCatalogEntry = {
  contextTokens: number;
  maxOutputTokens?: number;
  compactCapTokens?: number;
  cacheMode?: Exclude<CacheMode, "auto">;
  price?: ModelPrice;
};
export type ModelCatalog = {
  version: 1;
  providers: Record<string, Record<string, ModelCatalogEntry>>;
};
export const modelsSchema = z.strictObject({
  providers: z.record(z.string(), providerSchema),
  text: z.object({ default: z.string() }).catchall(z.string()),
  params: z.record(z.string(), modelParamsSchema).optional(),
  specs: z.record(z.string(), modelSpecSchema).optional(),
  prices: z.record(z.string(), modelPriceSchema).optional(),
}).refine((c) => Object.values(c.text).every((v) => Boolean(parseModelRef(v, c.providers))), "Model references must use a known provider/model");
export type ModelsConfig = z.infer<typeof modelsSchema>;
export type SavedKey = { url: string; key: string; type?: DirectProviderType };
export type PluginProviderTransport = {
  wireType: Exclude<DirectProviderType, "vercel">;
  baseURL: string;
  fetch: typeof fetch;
  capabilities: readonly ProviderCapability[];
  scrub?: (text: string) => string;
  scrubTerms?: () => readonly string[];
};
export type ResolvePluginProvider = (sourceId: string, accountId?: string, fetchOverride?: typeof fetch) => PluginProviderTransport;
export type ModelsSource =
  | ModelsConfig
  | (() => {
      config?: ModelsConfig;
      keys?: Record<string, SavedKey>;
      fetch?: typeof fetch;
      scrub?: (text: string) => string;
      scrubTerms?: readonly string[];
      signal?: AbortSignal;
      resolvePluginProvider?: ResolvePluginProvider;
    });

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

const MODEL_CATALOG = catalogJson as unknown as ModelCatalog;
const CATALOG_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  "api.openai.com": "openai",
  "api.anthropic.com": "anthropic",
  "generativelanguage.googleapis.com": "google",
  "ai-gateway.vercel.sh": "vercel",
  "api.deepseek.com": "deepseek",
  "dashscope.aliyuncs.com": "dashscope",
  "dashscope-intl.aliyuncs.com": "dashscope",
  "coding.dashscope.aliyuncs.com": "dashscope",
  "token-plan.cn-beijing.maas.aliyuncs.com": "dashscope",
  "openrouter.ai": "openrouter",
  "api.groq.com": "groq",
  "api.moonshot.cn": "moonshot",
  "api.moonshot.ai": "moonshot",
  "open.bigmodel.cn": "zhipu",
  "api.z.ai": "zhipu",
  "api.minimax.cn": "minimax",
  "api.minimax.io": "minimax",
  "api.x.ai": "xai",
  "api.mistral.ai": "mistral",
  "ark.cn-beijing.volces.com": "volcengine",
  "api.siliconflow.cn": "siliconflow",
  "api.siliconflow.com": "siliconflow",
  "api.together.xyz": "together",
  "api.fireworks.ai": "fireworks",
});
const GATEWAY_VENDOR_SLUGS: Readonly<Record<string, string>> = Object.freeze({
  openai: "openai",
  anthropic: "anthropic",
  google: "google",
  deepseek: "deepseek",
  qwen: "dashscope",
  dashscope: "dashscope",
  groq: "groq",
  moonshotai: "moonshot",
  moonshot: "moonshot",
  "z-ai": "zhipu",
  "zai-org": "zhipu",
  zhipu: "zhipu",
  minimax: "minimax",
  "x-ai": "xai",
  xai: "xai",
  mistralai: "mistral",
  mistral: "mistral",
});
const DATED_MODEL_SUFFIX = /(?:-\d{4}-\d{2}-\d{2}|-\d{8}|@\d{8})$/;

/** Drops unset fields from a manual model spec block. */
export function cleanSpec(spec?: ModelSpec): ModelSpec {
  if (!spec) return {};
  return {
    ...(spec.contextTokens !== undefined ? { contextTokens: spec.contextTokens } : {}),
    ...(spec.maxOutputTokens !== undefined ? { maxOutputTokens: spec.maxOutputTokens } : {}),
    ...(spec.compactCapTokens !== undefined ? { compactCapTokens: spec.compactCapTokens } : {}),
    ...(spec.cacheMode !== undefined ? { cacheMode: spec.cacheMode } : {}),
  };
}

/** Normalizes a price block, omitting unset optional fields and sorting long-context tiers ascending. */
export function cleanPrice(price: ModelPrice): ModelPrice {
  const tiers = price.tiers?.length
    ? [...price.tiers]
        .sort((a, b) => a.aboveTokens - b.aboveTokens)
        .map((t) => ({
          aboveTokens: t.aboveTokens,
          input: t.input,
          output: t.output,
          ...(t.cached !== undefined ? { cached: t.cached } : {}),
          ...(t.cacheWrite !== undefined ? { cacheWrite: t.cacheWrite } : {}),
        }))
    : undefined;
  return {
    input: price.input,
    output: price.output,
    ...(price.cached !== undefined ? { cached: price.cached } : {}),
    ...(price.cacheWrite !== undefined ? { cacheWrite: price.cacheWrite } : {}),
    ...(tiers ? { tiers } : {}),
  };
}

/** Maps a provider config to a canonical offline catalog slug only for verified official hosts/types. */
export function inferCatalogProvider(provider: { type?: ProviderType; url?: string } | undefined): string | undefined {
  if (!provider || provider.type === "plugin") return undefined;
  const type = provider.type ?? "openai-compatible";
  if (provider.url) {
    const host = URL.parse(provider.url)?.hostname.toLowerCase();
    return host && Object.hasOwn(CATALOG_HOSTS, host) ? CATALOG_HOSTS[host] : undefined;
  }
  return type === "openai" || type === "anthropic" || type === "google" || type === "vercel" ? type : undefined;
}

function lookupInBucket(slug: string, rawId: string): ModelCatalogEntry | undefined {
  const bucket = Object.hasOwn(MODEL_CATALOG.providers, slug) ? MODEL_CATALOG.providers[slug] : undefined;
  if (!bucket) return undefined;
  const find = (id: string): ModelCatalogEntry | undefined => {
    if (!id) return undefined;
    if (Object.hasOwn(bucket, id)) return bucket[id];
    const lower = id.toLowerCase();
    for (const [k, v] of Object.entries(bucket)) if (k.toLowerCase() === lower) return v;
    return undefined;
  };
  const exact = find(rawId);
  if (exact) return exact;
  const stripped = rawId.replace(DATED_MODEL_SUFFIX, "");
  if (stripped !== rawId) {
    const hit = find(stripped);
    if (hit) return hit;
  }
  if (rawId.endsWith("-latest")) return find(rawId.slice(0, -"-latest".length));
  return undefined;
}

/** Looks up a model in the pruned offline catalog with dated-snapshot and gateway vendor/model fallback. */
export function lookupCatalogModel(providerSlug: string | undefined, modelId: string): ModelCatalogEntry | undefined {
  if (!providerSlug || !modelId) return undefined;
  const direct = lookupInBucket(providerSlug, modelId);
  if (direct) return direct;
  if (providerSlug !== "openrouter" && providerSlug !== "vercel") return undefined;
  const slash = modelId.indexOf("/");
  if (slash <= 0) return undefined;
  const vendor = modelId.slice(0, slash).toLowerCase();
  const subId = modelId.slice(slash + 1);
  const mapped = Object.hasOwn(GATEWAY_VENDOR_SLUGS, vendor) ? GATEWAY_VENDOR_SLUGS[vendor] : undefined;
  if (!mapped) return undefined;
  const vendorHit = lookupInBucket(mapped, subId);
  if (vendorHit) return vendorHit;
  if (mapped === "anthropic") {
    const hyphenated = subId.replace(/(\d+)\.(\d+)/g, "$1-$2");
    if (hyphenated !== subId) return lookupInBucket("anthropic", hyphenated);
  }
  return undefined;
}

function lookupCatalogForRef(providers: ModelsConfig["providers"] | undefined, modelRef: string): ModelCatalogEntry | undefined {
  if (!providers) return undefined;
  const parsed = parseModelRef(modelRef, providers);
  if (!parsed) return undefined;
  const slug = inferCatalogProvider(providers[parsed.providerName]);
  return lookupCatalogModel(slug, parsed.modelId);
}

/** Finds configured per-1M-token prices by exact "provider/model" or bare "model" name. */
export function resolvePrice(config: Pick<ModelsConfig, "prices"> | undefined, modelName: string): ModelPrice | undefined {
  const prices = config?.prices;
  if (!prices) return undefined;
  if (Object.hasOwn(prices, modelName)) return prices[modelName];
  const slash = modelName.indexOf("/"), bare = slash > 0 ? modelName.slice(slash + 1) : "";
  return bare && Object.hasOwn(prices, bare) ? prices[bare] : undefined;
}

/** Resolves manual model specs overlaid onto any verified offline catalog match (manual wins). */
export function resolveModelSpec(
  config: Partial<Pick<ModelsConfig, "providers" | "specs">> | undefined,
  modelRef: string,
): (ModelSpec & { source: "manual" | "catalog" }) | undefined {
  const specs = config?.specs;
  const slash = modelRef.indexOf("/"), bare = slash > 0 ? modelRef.slice(slash + 1) : "";
  const rawManual = specs
    ? (Object.hasOwn(specs, modelRef) ? specs[modelRef] : (bare && Object.hasOwn(specs, bare) ? specs[bare] : undefined))
    : undefined;
  const manual = cleanSpec(rawManual);
  const hasManual = Object.keys(manual).length > 0;
  const cat = lookupCatalogForRef(config?.providers, modelRef);
  const fromCatalog: ModelSpec | undefined = cat
    ? cleanSpec({
        contextTokens: cat.contextTokens,
        maxOutputTokens: cat.maxOutputTokens,
        compactCapTokens: cat.compactCapTokens,
        cacheMode: cat.cacheMode,
      })
    : undefined;
  if (hasManual && fromCatalog) return { ...fromCatalog, ...manual, source: "manual" };
  if (hasManual) return { ...manual, source: "manual" };
  if (fromCatalog) return { ...fromCatalog, source: "catalog" };
  return undefined;
}

/** Resolves per-1M-token pricing: manual config.prices first, then verified offline catalog match. */
export function resolveModelPrice(
  config: Partial<Pick<ModelsConfig, "providers" | "prices">> | undefined,
  modelRef: string,
): (ModelPrice & { source: "manual" | "catalog" }) | undefined {
  const manual = resolvePrice(config, modelRef);
  if (manual) return { ...manual, source: "manual" };
  const cat = lookupCatalogForRef(config?.providers, modelRef);
  return cat?.price ? { ...cat.price, source: "catalog" } : undefined;
}

/** Computes USD cost from token usage, long-context tiers, and manual or catalog pricing; undefined when unpriced. */
export function estimateCost(
  config: (Pick<ModelsConfig, "prices"> & Partial<Pick<ModelsConfig, "providers">>) | undefined,
  modelName: string,
  usage: { input: number; cached: number; cacheWrite?: number; output: number },
): number | undefined {
  const price = resolveModelPrice(config, modelName);
  if (!price) return undefined;
  const input = Math.max(0, usage.input);
  let rate: { input: number; output: number; cached?: number; cacheWrite?: number } = price;
  if (price.tiers?.length) {
    let bestAbove = -1;
    for (const tier of price.tiers) {
      if (input > tier.aboveTokens && tier.aboveTokens > bestAbove) {
        bestAbove = tier.aboveTokens;
        rate = tier;
      }
    }
  }
  const cached = Math.min(Math.max(0, usage.cached), input);
  const cacheWrite = Math.min(Math.max(0, usage.cacheWrite ?? 0), Math.max(0, input - cached));
  const uncached = Math.max(0, input - cached - cacheWrite);
  const output = Math.max(0, usage.output);
  return (
    uncached * rate.input +
    cached * (rate.cached ?? rate.input) +
    cacheWrite * (rate.cacheWrite ?? rate.input) +
    output * rate.output
  ) / 1_000_000;
}

/** Computes a conservative auto-compaction character threshold from verified context window & tier cliffs, or null when unknown. */
export function computeAutoCompactAtChars(
  config: Pick<ModelsConfig, "providers" | "text" | "specs" | "prices"> | undefined,
  purpose = "narrate",
  language = "en",
): number | null {
  if (!config) return null;
  const ref = Object.hasOwn(config.text, purpose) ? config.text[purpose] : config.text.default;
  if (!ref) return null;
  const spec = resolveModelSpec(config, ref);
  if (!spec?.contextTokens) return null;
  const price = resolveModelPrice(config, ref);
  const usableInput = spec.maxOutputTokens && spec.maxOutputTokens < spec.contextTokens
    ? Math.max(4_000, spec.contextTokens - Math.min(spec.maxOutputTokens, Math.floor(spec.contextTokens * 0.25)))
    : spec.contextTokens;
  const firstTierAbove = price?.tiers?.length ? Math.min(...price.tiers.map((t) => t.aboveTokens)) : undefined;
  const cap = spec.compactCapTokens ?? 160_000;
  const targetTokens = Math.min(
    Math.floor(usableInput * 0.80),
    firstTierAbove ? Math.floor(firstTierAbove * 0.85) : Infinity,
    cap,
  );
  const charsPerToken = /^(?:zh|ja|ko)\b/i.test(language) ? 1.5 : 3.0;
  return Math.min(500_000, Math.max(8_000, Math.round((targetTokens * charsPerToken) / 1000) * 1000));
}

export function keyNeedles(apiKey?: string): string[] {
  if (!apiKey) return [];
  const enc = encodeURIComponent(apiKey);
  return (enc !== apiKey ? [apiKey, enc] : [apiKey]).sort((a, b) => b.length - a.length);
}
/** Removes full keys (raw and URL-encoded) from model output or diagnostics without damaging ordinary prose. */
export const scrubKey = (text: string, apiKey?: string): string => (!apiKey ? text : keyNeedles(apiKey).reduce((out, needle) => out.replaceAll(needle, "***"), text));
export const readSource = (source: ModelsSource) => (typeof source === "function" ? source() : { config: source, keys: {} });
export const cleanWith = (scrub?: (text: string) => string, apiKey?: string) => (text: string) => { const c = scrubKey(text, apiKey); return scrub ? scrub(c) : c; };

export function parseModelRef(ref: string, providers: Record<string, unknown>): { providerName: string; modelId: string } | undefined {
  const slash = ref.indexOf("/"), providerName = slash > 0 ? ref.slice(0, slash) : "", modelId = slash > 0 ? ref.slice(slash + 1) : "";
  return providerName && modelId.trim() === modelId && modelId.length > 0 && Object.hasOwn(providers, providerName) ? { providerName, modelId } : undefined;
}

export function resolveProviderAuth(name: string, provider: { type?: ProviderType; url?: string; key?: string }, saved: Record<string, SavedKey>, entered?: string): { apiKey?: string; source: "env" | "file" | "none"; missingEnv?: string } {
  const fromEnv = provider.key ? process.env[provider.key] : undefined;
  if (fromEnv) return { apiKey: fromEnv, source: "env" };
  const targetUrl = effectiveProviderUrl(provider), type = provider.type ?? "openai-compatible", fromFile = Object.hasOwn(saved, name) ? saved[name] : undefined;
  if (entered) return { apiKey: entered, source: "none" };
  return fromFile && targetUrl && fromFile.url === targetUrl && (fromFile.type ?? "openai-compatible") === type ? { apiKey: fromFile.key, source: "file" } : { apiKey: undefined, source: "none", ...(provider.key !== undefined ? { missingEnv: provider.key } : {}) };
}

export const protocolToWireType = (protocol: PluginProviderProtocol): Exclude<DirectProviderType, "vercel"> =>
  protocol === "openai-responses" ? "openai" : protocol === "openai-chat" ? "openai-compatible" : protocol;

/** Resolves a configured provider/model target and its auth without binding to any concrete AI SDK adapter. */
export function resolveProviderSpec(
  config: Pick<ModelsConfig, "providers" | "text">,
  keys: Record<string, SavedKey>,
  purpose: string,
  fallbackDefault: boolean,
  options: { resolvePluginProvider?: ResolvePluginProvider; fetchOverride?: typeof fetch; capability?: ProviderCapability } = {},
): {
  name: string; providerName: string; modelId: string; type: DirectProviderType; baseURL: string;
  apiKey?: string; fetch?: typeof fetch; scrub?: (text: string) => string; scrubTerms?: () => readonly string[];
} {
  const name = Object.hasOwn(config.text, purpose) ? config.text[purpose] : (fallbackDefault ? config.text.default : undefined);
  if (!name) throw fail("unavailable", `No model is configured for "${purpose}"`);
  const parsed = parseModelRef(name, config.providers);
  if (!parsed) throw fail("unavailable", `"${name}" for "${purpose}" does not start with a known provider`);
  const provider = config.providers[parsed.providerName]!;
  const type = provider.type ?? "openai-compatible";
  if (type === "plugin") {
    if (!provider.plugin) throw fail("unavailable", `Provider "${parsed.providerName}" is missing a plugin source`);
    if (!options.resolvePluginProvider) throw fail("unavailable", `Provider plugin "${provider.plugin}" is not loaded`);
    const transport = options.resolvePluginProvider(provider.plugin, provider.account, options.fetchOverride);
    const cap = options.capability ?? "text";
    if (!transport.capabilities.includes(cap)) throw fail("not_allowed", `Provider plugin "${provider.plugin}" does not support ${cap}`);
    return {
      name, providerName: parsed.providerName, modelId: parsed.modelId, type: transport.wireType,
      baseURL: transport.baseURL, fetch: transport.fetch, scrub: transport.scrub, scrubTerms: transport.scrubTerms,
    };
  }
  const baseURL = effectiveProviderUrl(provider);
  if (!baseURL) throw fail("unavailable", `The provider "${parsed.providerName}" requires a url`);
  const { apiKey, missingEnv } = resolveProviderAuth(parsed.providerName, provider, keys);
  if (missingEnv !== undefined) throw fail("unavailable", `The provider "${parsed.providerName}" needs the environment variable ${missingEnv}`);
  return { name, providerName: parsed.providerName, modelId: parsed.modelId, type, baseURL, apiKey, fetch: options.fetchOverride };
}

export type ApiCallErrorLike = Error & { statusCode?: number; responseHeaders?: Record<string, string>; isRetryable?: boolean };
export const isApiCallError = (e: unknown): e is ApiCallErrorLike =>
  e instanceof Error && (e.name === "AI_APICallError" || Object.getOwnPropertySymbols(e).some((s) => s.description === "vercel.ai.error.AI_APICallError"));

export function errorChain(error: unknown, depth = 0): unknown[] {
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
export const findCovelError = (error: unknown): CovelError | undefined => errorChain(error).find((e): e is CovelError => e instanceof CovelError);

const HTTP_ERRORS: Record<number, string> = {
  401: "authentication failed", 402: "payment required", 403: "access forbidden",
  404: "endpoint or model not found", 407: "proxy authentication failed", 408: "request timed out", 429: "rate limited",
};
const AI_ERRORS: Record<string, string> = {
  AI_NoImageGeneratedError: "no image generated", AI_NoSpeechGeneratedError: "no audio generated",
  AI_NoTranscriptGeneratedError: "no transcript generated",
  AI_NoOutputGeneratedError: "empty response from provider", AI_EmptyResponseBodyError: "empty response from provider",
  AI_JSONParseError: "invalid response from provider", AI_TypeValidationError: "invalid response from provider",
  AI_InvalidResponseDataError: "invalid response from provider", AI_InvalidStreamPartError: "invalid response from provider",
  AI_StreamProviderError: "provider stream error", AI_LoadAPIKeyError: "authentication failed",
  AI_ToolChoiceViolationError: "model did not call the required tool",
  AI_DecisionRefusalError: "decision refused by model", AI_DecisionUnsupportedQuestionTypeError: "unsupported decision question type",
  GatewayAuthenticationError: "authentication failed", GatewayForbiddenError: "access forbidden", GatewayRateLimitError: "rate limited",
  GatewayNotFoundError: "endpoint or model not found", GatewayModelNotFoundError: "endpoint or model not found", GatewayTimeoutError: "request timed out",
};
const NET_CODES = /^(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|EAI_AGAIN|ERR_TLS_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/;
const isNetworkTypeError = (e: unknown) => e instanceof TypeError && /^(fetch failed|terminated)$/i.test(e.message);

export const formatUpstream = (name: string, error: unknown, signal: AbortSignal, clean: (text: string) => string) => {
  const d = describeUpstreamError(error, signal);
  return clean(d.startsWith(`${name} `) ? d : `${name} failed: ${d}`);
};
export const resolveOrFail = <T>(fn: () => T, clean: (text: string) => string): T => {
  try { return fn(); } catch (error) { const f = toFailure(error); throw fail(f.code === "internal" ? "unavailable" : f.code, clean(f.message)); }
};

/** Maps upstream provider/network failures to fixed local categories without forwarding raw upstream bodies. */
export function describeUpstreamError(error: unknown, signal?: AbortSignal): string {
  const chain = errorChain(error), local = chain.find((e): e is CovelError => e instanceof CovelError);
  if (local) return local.message;
  const api = chain.find(isApiCallError);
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
  if (api || chain.some((e) => isNetworkTypeError(e) || (e instanceof Error && typeof (e as NodeJS.ErrnoException).code === "string" && NET_CODES.test((e as NodeJS.ErrnoException).code!)))) return "network error";
  return "upstream request failed";
}

export function temporary(error: unknown): boolean {
  const chain = errorChain(error);
  if (chain.some((e) => e instanceof CovelError)) return false;
  const api = chain.find(isApiCallError);
  if (api) return api.responseHeaders?.["cf-mitigated"] !== "challenge" && (api.statusCode === undefined ? Boolean(api.isRetryable) : api.statusCode === 408 || (api.statusCode >= 500 && api.statusCode < 600));
  return chain.some((e) => isNetworkTypeError(e) || (e instanceof Error && (e.name === "GatewayTimeoutError" || e.name === "GatewayInternalServerError")));
}
