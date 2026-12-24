import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { jsonSchema, streamText, tool, type JSONSchema7, type ModelMessage } from "ai";
import { definePlugin, fail, type Json } from "#kernel";
import { model, type Message } from "#contracts/model";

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

  function convert(message: Message): ModelMessage[] {
    switch (message.role) {
      case "system":
      case "user":
        return [{ role: message.role, content: message.text }];
      case "tool":
        return [
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: message.id,
                toolName: encode(message.name),
                output: { type: "json", value: message.result },
              },
            ],
          },
        ];
      case "assistant": {
        const raw = message.raw as { model: string; messages: ModelMessage[] } | undefined;
        if (raw?.model === options.model) return raw.messages;
        return [
          {
            role: "assistant",
            content: [
              ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
              ...message.toolCalls.map((call) => ({
                type: "tool-call" as const,
                toolCallId: call.id,
                toolName: encode(call.name),
                input: call.input,
              })),
            ],
          },
        ];
      }
    }
  }

  return definePlugin({ id: "official.model-vercel", scope: "host" }).provide(model, {
    async text({ messages, tools, preview }, ctx) {
      const names = new Map(tools.map((t) => [encode(t.name), t.name]));
      let failure: unknown;
      const result = streamText({
        model: provider(options.model),
        messages: messages.flatMap(convert),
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
        const [text, toolCalls, usage, response] = await Promise.all([
          result.text,
          result.toolCalls,
          result.usage,
          result.response,
        ]);
        // Providers use long ids, which every later request would repeat.
        const taken = new Set(messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((call) => call.id) : [])));
        const ids = new Map<string, string>();
        for (const { toolCallId } of toolCalls) {
          const id = ctx.id("call", (id) => taken.has(id));
          taken.add(id);
          ids.set(toolCallId, id);
        }
        const said = response.messages.filter((m) => m.role === "assistant");
        for (const { content } of said)
          for (const part of typeof content === "string" ? [] : content)
            if (part.type === "tool-call") part.toolCallId = ids.get(part.toolCallId) ?? part.toolCallId;
        return {
          message: {
            role: "assistant" as const,
            text,
            toolCalls: toolCalls.map((call) => ({
              id: ids.get(call.toolCallId)!,
              name: names.get(call.toolName) ?? call.toolName,
              input: call.input as Json,
            })),
            // With its reasoning kept, a model uses tools far more reliably: 24 of 24 against 15 of 24.
            raw: { model: options.model, messages: said as unknown as Json },
          },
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
