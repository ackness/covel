import { setTimeout as wait } from "node:timers/promises";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, generateText, jsonSchema, streamText, tool, type JSONSchema7, type LanguageModel } from "ai";
import { z } from "zod";
import { definePlugin, fail, type Json, type Plugin } from "#kernel";
import { model } from "#contracts/model";

export const providerTypes = ["openai-compatible", "anthropic", "google"] as const;
export type ProviderType = (typeof providerTypes)[number];

export const defaultProviderUrls: Partial<Record<ProviderType, string>> = {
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
  /** Configured providers by name (`openai-compatible`, `anthropic`, or `google`). `key` names an environment variable; a key itself never goes into a file. */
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
export type ModelsSource = ModelsConfig | (() => { config?: ModelsConfig; keys?: Record<string, SavedKey>; fetch?: typeof fetch; scrub?: (text: string) => string });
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

/** A silent provider must not hold up a game for ever. */
const TIMEOUT = 180_000;

/** Providers only accept simple tool names. */
const encode = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_");

/** Removes full keys and long prefix/suffix echoes from provider responses or errors. */
export function scrubKey(text: string, apiKey?: string): string {
  if (!apiKey) return text;
  let out = text.replaceAll(apiKey, "***");
  if (apiKey.length >= 12) {
    out = out.replaceAll(apiKey.slice(0, 6), "***").replaceAll(apiKey.slice(-6), "***");
  }
  return out;
}

function scrubJson(value: Json, apiKey?: string): Json {
  if (!apiKey) return value;
  if (typeof value === "string") return scrubKey(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => scrubJson(item, apiKey));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubJson(v, apiKey)]));
  return value;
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
  anthropic: ({ name, baseURL, apiKey, fetch }) => createAnthropic({ name, baseURL, apiKey: apiKey ?? "", fetch }),
  google: ({ name, baseURL, apiKey, fetch }) => createGoogleGenerativeAI({ name, baseURL, apiKey: apiKey ?? "", fetch }),
};

function createModel(options: {
  type?: ProviderType;
  name: string;
  model: string;
  url?: string;
  apiKey?: string;
  fetch?: typeof fetch;
}): LanguageModel {
  const type = options.type ?? "openai-compatible";
  const baseURL = effectiveProviderUrl({ type, url: options.url });
  if (!baseURL) throw new Error(`The provider "${options.name}" requires a url`);
  return providerFactories[type]({ name: options.name, baseURL, apiKey: options.apiKey, fetch: options.fetch })(options.model);
}

function resolveTarget(
  config: ModelsConfig,
  keys: Record<string, SavedKey>,
  purpose: string,
  fetchImpl?: typeof fetch,
) {
  const name = config.text[purpose] ?? config.text.default;
  const slash = name.indexOf("/"); // Model names may contain more of them.
  const providerName = name.slice(0, slash);
  const provider = config.providers[providerName];
  if (!provider) throw new Error(`"${name}" for "${purpose}" does not start with a known provider`);
  const targetUrl = effectiveProviderUrl(provider);
  if (!targetUrl) throw new Error(`The provider "${providerName}" requires a url`);
  const type = provider.type ?? "openai-compatible";
  const fromEnv = provider.key === undefined ? undefined : process.env[provider.key];
  const savedKey = keys[providerName];
  const fromFile =
    savedKey?.url === targetUrl && (savedKey.type ?? "openai-compatible") === type ? savedKey.key : undefined;
  const apiKey = fromEnv ?? fromFile;
  if (provider.key !== undefined && !apiKey) throw new Error(`The provider "${providerName}" needs the environment variable ${provider.key}`);
  const target = createModel({ type, name: providerName, model: name.slice(slash + 1), url: targetUrl, apiKey, fetch: fetchImpl });
  return { name, apiKey, model: target, params: resolveParams(config, purpose) };
}

/** Tests reachability and credentials for one provider/model through the Vercel AI SDK. */
export async function testConnection(options: {
  provider: string;
  model: string;
  type?: ProviderType;
  url?: string;
  apiKey?: string;
  fetch?: typeof fetch;
  scrub?: (text: string) => string;
  timeout?: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await generateText({
      model: createModel({ type: options.type, name: options.provider, model: options.model, url: options.url, apiKey: options.apiKey, fetch: options.fetch }),
      prompt: "Reply with OK.",
      maxOutputTokens: 8,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(options.timeout ?? 20_000),
    });
    return { ok: true };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const cleaned = scrubKey(rawMessage, options.apiKey);
    return { ok: false, error: options.scrub ? options.scrub(cleaned) : cleaned };
  }
}

/** Finds the model for a purpose and asks it, through the Vercel AI SDK. */
export function models(source: ModelsSource, options: { fetch?: typeof fetch; timeout?: number; fallback?: Plugin } = {}) {
  const demo = options.fallback?.provides.get(model.name)?.methods.text;
  if (typeof source !== "function") {
    for (const purpose of Object.keys(source.text)) resolveTarget(source, {}, purpose, options.fetch);
  }

  return definePlugin({ id: "official.models", scope: "host" }).provide(model, {
    async text(input, ctx) {
      const { config, keys = {}, fetch: sourceFetch, scrub } = typeof source === "function" ? source() : { config: source, keys: {} };
      if (!config) {
        if (!demo) throw fail("unavailable", "No model is configured");
        return (await demo(input, ctx)) as TextOutput;
      }
      const { purpose, messages, tools, preview } = input;
      const { name, apiKey, model, params } = resolveTarget(config, keys, purpose, options.fetch ?? sourceFetch);
      const { reasoningEffort, ...callParams } = params;
      const names = new Map(tools.map((t) => [encode(t.name), t.name]));
      const abortSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(options.timeout ?? TIMEOUT)]);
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
        const needles = apiKey ? (apiKey.length >= 12 ? [apiKey, apiKey.slice(0, 6), apiKey.slice(-6)] : [apiKey]) : [];
        let pending = "";
        for await (const part of result.stream) {
          if (part.type === "text-delta" || part.type === "reasoning-delta" || part.type.startsWith("tool-")) output = true;
          if (part.type === "text-delta" && preview) {
            if (!needles.length) await ctx.preview(part.text);
            else {
              pending = scrubKey(pending + part.text, apiKey);
              let keep = 0;
              for (const n of needles)
                for (let k = Math.min(pending.length, n.length - 1); k > keep; k--)
                  if (pending.endsWith(n.slice(0, k))) { keep = k; break; }
              const safe = pending.slice(0, pending.length - keep);
              pending = pending.slice(pending.length - keep);
              if (safe) await ctx.preview(safe);
            }
          }
        }
        if (preview && pending) await ctx.preview(scrubKey(pending, apiKey));
        if (failure) throw failure;
        const [text, toolCalls, usage, reason] = await Promise.all([result.text, result.toolCalls, result.usage, result.finishReason]);
        if (reason === "length" || reason === "content-filter" || reason === "error") throw new Error(`stopped in the middle: ${reason}`);
        return {
          model: name,
          text: scrubKey(text, apiKey),
          toolCalls: toolCalls.map((call) => ({
            name: names.get(call.toolName) ?? call.toolName,
            input: scrubJson(call.input as Json, apiKey),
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
        // Some providers or middleboxes repeat keys or proxy credentials they refuse.
        const cleaned = scrubKey(message, apiKey);
        throw fail("unavailable", scrub ? scrub(cleaned) : cleaned, { retryable: !output && temporary(error) });
      }
    },
  });
}
