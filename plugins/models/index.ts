import { setTimeout as wait } from "node:timers/promises";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, jsonSchema, streamText, tool, type JSONSchema7 } from "ai";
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
        for await (const part of result.stream) {
          if (part.type === "text-delta" || part.type === "reasoning-delta" || part.type.startsWith("tool-")) output = true;
          if (part.type === "text-delta" && preview) await ctx.preview(part.text);
        }
        if (failure) throw failure;
        const [text, toolCalls, usage, reason] = await Promise.all([result.text, result.toolCalls, result.usage, result.finishReason]);
        if (reason === "length" || reason === "content-filter" || reason === "error") throw new Error(`stopped in the middle: ${reason}`);
        return {
          model: name,
          text,
          toolCalls: toolCalls.map((call) => ({
            name: names.get(call.toolName) ?? call.toolName,
            input: call.input as Json,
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
        throw fail("unavailable", apiKey ? message.replaceAll(apiKey, "***") : message, { retryable: !output && temporary(error) });
      }
    },
  });
}
