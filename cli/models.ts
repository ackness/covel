import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { fail } from "#kernel";
import { MAX_IMAGE_PROMPT, aspectRatioSchema, imageSizeSchema } from "#contracts/image";
import { MAX_SPEECH_TEXT, speechFormats } from "#contracts/speech";
import {
  cleanParams,
  effectiveProviderUrl,
  generatePicture,
  modelParamsSchema,
  modelPriceSchema,
  modelsSchema,
  providerTypes,
  synthesizeSpeech,
  testConnection,
  type MediaAssetSink,
  type ModelParams,
  type ModelPrice,
  type ModelsConfig,
  type ProviderType,
  type SavedKey,
} from "../plugins/models/index.ts";
import { commitFilePair, createProxyScrubber, resolveProxyFetch } from "./proxy.ts";

const savedKeysSchema = z.record(z.string(), z.strictObject({ url: z.url(), key: z.string().min(1), type: z.enum(providerTypes).optional() }));
const safeKey = (schema: z.ZodString) => schema.refine((k) => k !== "__proto__" && k !== "constructor" && k !== "prototype");
const purposeKey = safeKey(z.string().trim().min(1).max(64).regex(/^[\w.-]+$/));
const priceKey = safeKey(z.string().trim().min(1).max(200));

export type ModelProviderView = {
  name: string;
  type: ProviderType;
  url: string;
  hasKey: boolean;
  keySource: "env" | "file" | "none";
};

export type ModelsView = {
  providers: ModelProviderView[];
  text: Record<string, string>;
  params?: Record<string, ModelParams>;
  prices?: Record<string, ModelPrice>;
};

export const saveModelsSchema = z.strictObject({
  providers: z.array(
    z
      .strictObject({
        name: purposeKey,
        type: z.enum(providerTypes).default("openai-compatible"),
        url: z.url().optional(),
        apiKey: z.string().max(512).optional(),
      })
      .refine((p) => p.type !== "openai-compatible" || Boolean(p.url), "OpenAI-compatible providers require a url"),
  ),
  text: z.record(purposeKey, z.string().trim()),
  params: z.record(purposeKey, modelParamsSchema).optional(),
  prices: z.record(priceKey, modelPriceSchema).optional(),
});

export const testModelSchema = z.strictObject({
  provider: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(200),
  type: z.enum(providerTypes).optional(),
  url: z.union([z.url(), z.literal("")]).optional(),
  apiKey: z.string().max(512).optional(),
});

export const speakSchema = z.strictObject({
  text: z.string().trim().min(1).max(MAX_SPEECH_TEXT),
  voice: z.string().trim().min(1).max(64).optional(),
  format: z.enum(speechFormats).optional(),
  purpose: purposeKey.default("speech"),
  gameId: z.string().trim().min(1).max(120).optional(),
  label: z.string().trim().min(1).max(120).optional(),
});

export const imageRequestSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(MAX_IMAGE_PROMPT),
  size: imageSizeSchema.optional(),
  aspectRatio: aspectRatioSchema.optional(),
  purpose: purposeKey.default("image"),
  gameId: z.string().trim().min(1).max(120).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  async: z.boolean().default(true),
});

export function keysPathOf(modelsPath: string): string {
  const base = basename(modelsPath);
  if (base === "models.json") return join(dirname(modelsPath), "keys.json");
  return join(dirname(modelsPath), `${base}.keys.json`);
}

export function readSavedKeys(modelsPath: string): Record<string, SavedKey> {
  const path = keysPathOf(modelsPath);
  if (!existsSync(path)) return {};
  try {
    return savedKeysSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw fail("internal", "Saved keys file is invalid");
  }
}

export function readModelsConfig(modelsPath?: string): ModelsConfig | undefined {
  if (!modelsPath || !existsSync(modelsPath)) return undefined;
  try {
    return modelsSchema.parse(JSON.parse(readFileSync(modelsPath, "utf8")));
  } catch {
    throw fail("internal", "Models config file is invalid");
  }
}

export function resolveProviderKey(
  name: string,
  provider: { type?: ProviderType; url?: string; key?: string },
  saved: Record<string, SavedKey>,
): { apiKey?: string; source: "env" | "file" | "none" } {
  const fromEnv = provider.key ? process.env[provider.key] : undefined;
  if (fromEnv) return { apiKey: fromEnv, source: "env" };
  const type = provider.type ?? "openai-compatible";
  const targetUrl = effectiveProviderUrl(provider);
  const fromFile = saved[name];
  if (fromFile && targetUrl && fromFile.url === targetUrl && (fromFile.type ?? "openai-compatible") === type) {
    return { apiKey: fromFile.key, source: "file" };
  }
  return { apiKey: undefined, source: "none" };
}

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
    if (item.name in providers) throw fail("invalid_input", `Duplicate provider "${item.name}"`);
    const targetUrl = effectiveProviderUrl({ type: item.type, url: item.url });
    if (!targetUrl) throw fail("invalid_input", `Provider "${item.name}" requires a url`);
    const prev = oldConfig?.providers[item.name];
    // Preserve env var reference and saved key only when provider name, type and effective URL are unchanged.
    const sameTarget = Boolean(prev && (prev.type ?? "openai-compatible") === item.type && effectiveProviderUrl(prev) === targetUrl);
    const keepEnv = sameTarget && prev?.key ? prev.key : undefined;
    providers[item.name] = {
      ...(item.type !== "openai-compatible" ? { type: item.type } : {}),
      ...(item.url ? { url: item.url } : {}),
      ...(keepEnv ? { key: keepEnv } : {}),
    };
    const entered = item.apiKey?.trim();
    if (entered) nextKeys[item.name] = { url: targetUrl, key: entered, ...(item.type !== "openai-compatible" ? { type: item.type } : {}) };
    else if (sameTarget && oldKeys[item.name]?.url === targetUrl && (oldKeys[item.name]!.type ?? "openai-compatible") === item.type) {
      nextKeys[item.name] = oldKeys[item.name]!;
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
    const slash = value.indexOf("/");
    const providerName = slash > 0 ? value.slice(0, slash) : "";
    if (!providerName || !(providerName in providers) || !value.slice(slash + 1))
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

export async function testModelConnection(
  modelsPath: string | undefined,
  raw: z.input<typeof testModelSchema>,
  options: { fetch?: typeof fetch; timeout?: number } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const input = testModelSchema.parse(raw);
  const config = readModelsConfig(modelsPath);
  const saved = modelsPath ? readSavedKeys(modelsPath) : {};
  const existing = config?.providers[input.provider];
  const type = input.type ?? existing?.type ?? "openai-compatible";
  const existingSameType = existing && (existing.type ?? "openai-compatible") === type ? existing : undefined;
  const url =
    input.url !== undefined
      ? input.url === ""
        ? effectiveProviderUrl({ type })
        : input.url
      : effectiveProviderUrl({ type, url: existingSameType?.url });
  if (!url) return { ok: false, error: existing ? `Provider "${input.provider}" requires a url` : `Unknown provider "${input.provider}"` };
  // Match game runtime key precedence: env wins for matching type + URL, then entered key, then saved key for matching type + URL.
  const sameTarget = Boolean(existingSameType && effectiveProviderUrl(existingSameType) === url);
  const resolved = sameTarget && existingSameType ? resolveProviderKey(input.provider, existingSameType, saved) : { apiKey: undefined, source: "none" as const };
  const apiKey = resolved.source === "env" ? resolved.apiKey : input.apiKey?.trim() || resolved.apiKey;
  const scrub = createProxyScrubber(modelsPath);
  let proxyFetch: typeof fetch | undefined;
  if (!options.fetch) {
    try {
      proxyFetch = resolveProxyFetch(modelsPath);
    } catch (error) {
      return { ok: false, error: scrub(error instanceof Error ? error.message : String(error)) };
    }
  }
  return testConnection({
    provider: input.provider,
    model: input.model,
    type,
    url,
    apiKey,
    fetch: options.fetch ?? proxyFetch,
    scrub,
    timeout: options.timeout,
  });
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
