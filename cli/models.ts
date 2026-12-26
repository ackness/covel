import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { fail } from "#kernel";
import { assetTagsSchema } from "#contracts/assets";
import { MAX_IMAGE_PROMPT, aspectRatioSchema, imageSizeSchema } from "#contracts/image";
import { MAX_SPEECH_INSTRUCTIONS, MAX_SPEECH_TEXT, speechFormats } from "#contracts/speech";
import { generatePicture, synthesizeSpeech, transcribeAudio, type MediaAssetSink } from "../plugins/media-models/index.ts";
import { testConnection } from "../plugins/models/index.ts";
import {
  cleanParams,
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
import { statNoFollow } from "./host-io.ts";
import { commitFilePair, createProxyScrubber, resolveProxyFetch } from "./proxy.ts";

const savedKeysSchema = z.record(z.string(), z.strictObject({ url: providerUrlSchema, key: z.string().min(1), type: z.enum(providerTypes).optional() }));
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
        url: providerUrlSchema.optional(),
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
  url: z.union([providerUrlSchema, z.literal("")]).optional(),
  apiKey: z.string().max(512).optional(),
  kind: z.enum(["text", "decision"]).optional(),
});

export const speakSchema = z.strictObject({
  text: z.string().trim().min(1).max(MAX_SPEECH_TEXT),
  voice: z.string().trim().min(1).max(64).optional(),
  format: z.enum(speechFormats).optional(),
  emotion: z.string().trim().min(1).max(40).optional(),
  instructions: z.string().trim().min(1).max(MAX_SPEECH_INSTRUCTIONS).optional(),
  speed: z.number().min(0.25).max(4).optional(),
  language: z.string().trim().min(1).max(16).optional(),
  purpose: purposeKey.default("speech"),
  gameId: z.string().trim().min(1).max(120).optional(),
  label: z.string().trim().min(1).max(120).optional(),
});

export const transcribeQuerySchema = z.strictObject({
  language: z.string().trim().min(1).max(16).optional(),
  prompt: z.string().trim().min(1).max(500).optional(),
  purpose: purposeKey.default("transcribe"),
});

export const imageRequestSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(MAX_IMAGE_PROMPT),
  size: imageSizeSchema.optional(),
  aspectRatio: aspectRatioSchema.optional(),
  purpose: purposeKey.default("image"),
  gameId: z.string().trim().min(1).max(120).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  tags: assetTagsSchema.optional(),
  async: z.boolean().default(true),
});

export function keysPathOf(modelsPath: string): string {
  const base = basename(modelsPath);
  if (base === "models.json") return join(dirname(modelsPath), "keys.json");
  return join(dirname(modelsPath), `${base}.keys.json`);
}

export function readSavedKeys(modelsPath: string): Record<string, SavedKey> {
  const path = keysPathOf(modelsPath);
  const st = statNoFollow(path, "Saved keys file");
  if (!st) return {};
  if (!st.isFile()) throw fail("internal", "Saved keys file must be a regular file");
  try {
    return savedKeysSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw fail("internal", "Saved keys file is invalid");
  }
}

export function readModelsConfig(modelsPath?: string): ModelsConfig | undefined {
  if (!modelsPath) return undefined;
  const st = statNoFollow(modelsPath, "Models config file");
  if (!st) return undefined;
  if (!st.isFile()) throw fail("internal", "Models config file must be a regular file");
  try {
    return modelsSchema.parse(JSON.parse(readFileSync(modelsPath, "utf8")));
  } catch {
    throw fail("internal", "Models config file is invalid");
  }
}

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

export async function testModelConnection(
  modelsPath: string | undefined,
  raw: z.input<typeof testModelSchema>,
  options: { fetch?: typeof fetch; timeout?: number } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const input = testModelSchema.parse(raw);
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
  const apiKey = resolved.apiKey;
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
    kind: input.kind,
    fetch: options.fetch ?? proxyFetch,
    scrub,
    timeout: options.timeout,
  });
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
