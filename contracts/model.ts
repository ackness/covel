import { z } from "zod";
import { defineContract, type Json } from "#kernel";

const json = z.json() as z.ZodType<Json>;

export const messageSchema = z.object({ role: z.enum(["system", "user", "assistant"]), text: z.string() });
export type Message = z.infer<typeof messageSchema>;

export const model = defineContract("model@1", {
  methods: {
    text: {
      description: "Continue a conversation. The caller runs the tool calls it gets back.",
      input: z.object({
        /** What the text is for; the provider picks the model. */
        purpose: z.string(),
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
        usage: z.object({ input: z.number(), cached: z.number(), output: z.number() }),
      }),
      // Costs money, so a view may not call it.
      effect: "write",
    },
  },
});
