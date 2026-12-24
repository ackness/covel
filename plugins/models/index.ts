import { setTimeout as wait } from "node:timers/promises";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, jsonSchema, streamText, tool, type JSONSchema7 } from "ai";
import { z } from "zod";
import { definePlugin, fail, type Json } from "#kernel";
import { model } from "#contracts/model";

export const modelsSchema = z.strictObject({
  /** Servers with an OpenAI-compatible API. `key` names an environment variable; a key itself never goes into a file. */
  providers: z.record(z.string(), z.strictObject({ url: z.url(), key: z.string().optional() })),
  /** Which model does what, as "provider/model". Purposes that are not listed use the default. */
  text: z.object({ default: z.string() }).catchall(z.string()),
});
export type ModelsConfig = z.infer<typeof modelsSchema>;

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

/** Finds the model for a purpose and asks it, through the Vercel AI SDK. */
export function models(config: ModelsConfig, options: { fetch?: typeof fetch; timeout?: number } = {}) {
  const providers = new Map(
    Object.entries(config.providers).map(([name, { url, key }]) => {
      const apiKey = key === undefined ? undefined : process.env[key];
      if (key !== undefined && !apiKey) throw new Error(`The provider "${name}" needs the environment variable ${key}`);
      return [name, { apiKey, open: createOpenAICompatible({ name, baseURL: url, apiKey, fetch: options.fetch, includeUsage: true }) }];
    }),
  );
  const chosen = new Map(
    Object.entries(config.text).map(([purpose, name]) => {
      const slash = name.indexOf("/"); // Model names may contain more of them.
      const provider = providers.get(name.slice(0, slash));
      if (!provider) throw new Error(`"${name}" for "${purpose}" does not start with a known provider`);
      return [purpose, { name, apiKey: provider.apiKey, model: provider.open(name.slice(slash + 1)) }];
    }),
  );

  return definePlugin({ id: "official.models", scope: "host" }).provide(model, {
    async text({ purpose, messages, tools, preview }, ctx) {
      const { name, apiKey, model } = (chosen.get(purpose) ?? chosen.get("default"))!;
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
