import { setTimeout as wait } from "node:timers/promises";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, generateText, jsonSchema, streamText, tool, type JSONSchema7 } from "ai";
import { z } from "zod";
import { definePlugin, fail, type Json, type Plugin } from "#kernel";
import { model } from "#contracts/model";

export const modelsSchema = z.strictObject({
  /** Servers with an OpenAI-compatible API. `key` names an environment variable; a key itself never goes into a file. */
  providers: z.record(z.string(), z.strictObject({ url: z.url(), key: z.string().optional() })),
  /** Which model does what, as "provider/model". Purposes that are not listed use the default. */
  text: z.object({ default: z.string() }).catchall(z.string()),
});
export type ModelsConfig = z.infer<typeof modelsSchema>;
export type SavedKey = { url: string; key: string };
export type ModelsSource = ModelsConfig | (() => { config?: ModelsConfig; keys?: Record<string, SavedKey> });
type TextOutput = z.output<typeof model.methods.text.output>;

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
  const fromEnv = provider.key === undefined ? undefined : process.env[provider.key];
  const fromFile = keys[providerName]?.url === provider.url ? keys[providerName]!.key : undefined;
  const apiKey = fromEnv ?? fromFile;
  if (provider.key !== undefined && !apiKey) throw new Error(`The provider "${providerName}" needs the environment variable ${provider.key}`);
  const open = createOpenAICompatible({ name: providerName, baseURL: provider.url, apiKey, fetch: fetchImpl, includeUsage: true });
  return { name, apiKey, model: open(name.slice(slash + 1)) };
}

/** Tests reachability and credentials for one provider/model through the Vercel AI SDK. */
export async function testConnection(options: {
  provider: string;
  model: string;
  url: string;
  apiKey?: string;
  fetch?: typeof fetch;
  timeout?: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const client = createOpenAICompatible({ name: options.provider, baseURL: options.url, apiKey: options.apiKey, fetch: options.fetch });
    await generateText({
      model: client(options.model),
      prompt: "Reply with OK.",
      maxOutputTokens: 8,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(options.timeout ?? 20_000),
    });
    return { ok: true };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    return { ok: false, error: scrubKey(rawMessage, options.apiKey) };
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
      const { config, keys = {} } = typeof source === "function" ? source() : { config: source, keys: {} };
      if (!config) {
        if (!demo) throw fail("unavailable", "No model is configured");
        return (await demo(input, ctx)) as TextOutput;
      }
      const { purpose, messages, tools, preview } = input;
      const { name, apiKey, model } = resolveTarget(config, keys, purpose, options.fetch);
      const names = new Map(tools.map((t) => [encode(t.name), t.name]));
      const abortSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(options.timeout ?? TIMEOUT)]);
      const request = {
        model,
        abortSignal,
        maxRetries: 0,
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
        // Some providers repeat the key they refuse.
        throw fail("unavailable", scrubKey(message, apiKey), { retryable: !output && temporary(error) });
      }
    },
  });
}
