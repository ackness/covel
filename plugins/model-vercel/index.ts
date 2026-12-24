import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { jsonSchema, streamText, tool, type JSONSchema7 } from "ai";
import { definePlugin, fail, type Json } from "#kernel";
import { model } from "#contracts/model";

export type ModelOptions = {
  baseURL: string;
  apiKey?: string;
  model: string;
  /** For tests. */
  fetch?: typeof fetch;
};

/** Providers only accept simple tool names. */
const encode = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_");

/** Any server with an OpenAI-compatible API, through the Vercel AI SDK. */
export function modelVercel(options: ModelOptions) {
  const provider = createOpenAICompatible({
    name: "covel",
    baseURL: options.baseURL,
    apiKey: options.apiKey,
    fetch: options.fetch,
    includeUsage: true,
  });

  return definePlugin({ id: "official.model-vercel", scope: "host" }).provide(model, {
    async text({ messages, tools, preview }, ctx) {
      const names = new Map(tools.map((t) => [encode(t.name), t.name]));
      let failure: unknown;
      const result = streamText({
        model: provider(options.model),
        messages: messages.map(({ role, text }) => ({ role, content: text })),
        allowSystemInMessages: true,
        tools: Object.fromEntries(
          tools.map((t) => [
            encode(t.name),
            tool({ description: t.description, inputSchema: jsonSchema(t.input as JSONSchema7) }),
          ]),
        ),
        onError: ({ error }) => {
          failure = error;
        },
      });
      try {
        for await (const part of result.stream)
          if (part.type === "text-delta" && preview) await ctx.preview(part.text);
        if (failure) throw failure;
        const [text, toolCalls, usage] = await Promise.all([result.text, result.toolCalls, result.usage]);
        return {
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
      } catch (error) {
        throw fail("unavailable", `The model failed: ${error instanceof Error ? error.message : error}`, {
          retryable: true,
        });
      }
    },
  });
}
