import { z } from "zod";
import { CovelError, defineContract, type Json } from "#kernel";

const json = z.json() as z.ZodType<Json>;

// QuickJS guests can import this contract without Intl support.
const englishNames = typeof Intl === "undefined" ? undefined : new Intl.DisplayNames("en", { type: "language" });
export const languageName = (tag: string) => englishNames?.of(tag) ?? tag;

export const messageSchema = z.object({ role: z.enum(["system", "user", "assistant"]), text: z.string() });
export type Message = z.infer<typeof messageSchema>;
export const messageChars = (messages: readonly Message[]) => messages.reduce((sum, m) => sum + m.text.length, 0);

/** A prompt rejected before any output. The caller may safely try a shorter context. */
export const CONTEXT_LIMIT = "context length exceeded";
export const isContextLimit = (error: unknown) =>
  error instanceof CovelError && error.code === "unavailable" && error.message === CONTEXT_LIMIT;

export const model = defineContract("model@1", {
  methods: {
    supportsParallelText: { input: z.null(), output: z.boolean(), effect: "read", optional: true },
    contextBudget: {
      description: "Read-only auto-compaction character budget hint for a purpose, or null when unknown.",
      input: z.object({ purpose: z.string().default("narrate") }),
      output: z.object({ compactAtChars: z.int().min(1000).max(500_000) }).nullable(),
      effect: "read",
      optional: true,
    },
    text: {
      description: "Continue a conversation. The caller runs the tool calls it gets back.",
      input: z.object({
        /** What the text is for; the provider picks the model. */
        purpose: z.string(),
        /** Shorten the first-token / stream-idle timeout, including retries before output. */
        timeoutMs: z.int().positive().optional(),
        /** Shorten the overall request deadline. */
        maxTimeoutMs: z.int().positive().optional(),
        messages: z.array(messageSchema),
        tools: z.array(z.object({ name: z.string(), description: z.string(), input: json })).default([]),
        /** Optional tool choice constraint ("auto", "required", "none", or a specific tool name). */
        toolChoice: z.union([z.enum(["auto", "required", "none"]), z.strictObject({ tool: z.string().min(1) })]).optional(),
        /** Show the text to the player while it is being written. */
        preview: z.boolean().default(false),
      }),
      output: z.object({
        /** The model that answered. */
        model: z.string(),
        text: z.string(),
        reasoning: z.string().optional(),
        toolCalls: z.array(z.object({ name: z.string(), input: json })),
        usage: z.object({
          input: z.number(),
          cached: z.number(),
          cacheWrite: z.number().optional(),
          output: z.number(),
          reported: z.boolean().optional(),
          cacheReported: z.boolean().optional(),
        }),
      }),
      // Costs money, so a view may not call it.
      effect: "write",
    },
  },
});
