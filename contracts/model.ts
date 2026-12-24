import { z } from "zod";
import { defineContract, type Json } from "#kernel";

const json = z.json() as z.ZodType<Json>;

const toolCall = z.object({ id: z.string(), name: z.string(), input: json });

export const messageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), text: z.string() }),
  z.object({ role: z.literal("user"), text: z.string() }),
  z.object({
    role: z.literal("assistant"),
    text: z.string(),
    toolCalls: z.array(toolCall),
    /** What the provider wants back unchanged, such as reasoning. Only the provider reads it. */
    raw: json.optional(),
  }),
  z.object({ role: z.literal("tool"), id: z.string(), name: z.string(), result: json }),
]);
export type Message = z.infer<typeof messageSchema>;

export const model = defineContract("model@1", {
  methods: {
    text: {
      description: "Continue a conversation. The caller runs the tool calls it gets back.",
      input: z.object({
        /** What the text is for; the provider picks the model. */
        purpose: z.string(),
        messages: z.array(messageSchema),
        tools: z.array(z.object({ name: z.string(), description: z.string(), input: json })),
        /** Show the text to the player while it is being written. */
        preview: z.boolean().default(false),
      }),
      output: z.object({
        message: messageSchema.options[2],
        usage: z.object({ input: z.number(), cached: z.number(), output: z.number() }),
      }),
      // Costs money, so a view may not call it.
      effect: "write",
    },
  },
});
