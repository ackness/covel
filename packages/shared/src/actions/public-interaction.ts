import { z } from "zod";

const text = z.string().max(8192);
const option = z.union([text, z.object({ value: text, label: text })]);
// These are public display fields. Executable validation and action maps stay
// with the host, even when nested inside otherwise valid interaction data.
const field = z.object({
  name: z.string().min(1).max(128),
  label: text,
  description: text.optional(),
  type: z.enum(["text", "textarea", "select", "checkbox", "number"]),
  placeholder: text.optional(),
  required: z.boolean().optional(),
  defaultValue: z.union([text, z.number().finite(), z.boolean()]).optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  step: z.number().finite().positive().optional(),
  control: z.enum(["input", "stepper", "slider"]).optional(),
  options: z.array(option).max(128).optional(),
});
const formBudget = z.object({
  total: z.number().int().min(0),
  mode: z.enum(["exact", "max"]).optional(),
  label: text.optional(),
  fields: z
    .array(
      z.object({
        name: z.string().min(1).max(128),
        base: z.number().finite().optional(),
        weight: z.number().finite().positive().optional(),
        costs: z.array(z.number().finite().min(0)).min(1).max(1000).optional(),
      }),
    )
    .min(1)
    .max(64),
});
export const publicInteractionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("form"),
    title: text.optional(),
    description: text.optional(),
    budget: formBudget.optional(),
    submitLabel: text.optional(),
    fields: z.array(field).min(1).max(64),
  }),
  z.object({
    type: z.literal("choice"),
    title: text.optional(),
    prompt: text.optional(),
    choices: z
      .array(z.object({ id: text, label: text, description: text.optional() }))
      .min(1)
      .max(128),
  }),
  z.object({
    type: z.literal("confirmation"),
    title: text.optional(),
    prompt: text.optional(),
    confirmLabel: text.optional(),
    cancelLabel: text.optional(),
  }),
  z.strictObject({ type: z.literal("unavailable") }),
]);
export type PublicInteraction = z.infer<typeof publicInteractionSchema>;
export function publicInteraction(
  block: Record<string, unknown>,
): PublicInteraction {
  const data = block.data ?? block;
  if (!data || typeof data !== "object" || Array.isArray(data))
    return { type: "unavailable" };
  const record = data as Record<string, unknown>;
  const type =
    typeof block.type === "string" && block.type.startsWith("interactive_")
      ? block.type.slice("interactive_".length)
      : record.type;
  if (type !== "form" && type !== "choice" && type !== "confirmation")
    return { type: "unavailable" };
  const result = publicInteractionSchema.safeParse({ ...record, type });
  return result.success ? result.data : { type: "unavailable" };
}

/**
 * The turn and interaction a message block answers to, as an answering
 * action of `submit_actions` names them. One reader for the form that submits and for the restore
 * that matches the server's record back to blocks.
 */
export function readBlockInteractionRef(
  block: Record<string, unknown>,
  messageTurnId: string | undefined,
): { turnId: string; interactionId: string } {
  const data = (block.data ?? block) as Record<string, unknown>;
  const meta = (block.meta ?? {}) as Record<string, unknown>;
  return {
    turnId: (meta.turnId as string | undefined) ?? messageTurnId ?? "",
    interactionId:
      (data.interactionId as string | undefined) ??
      (data.formId as string | undefined) ??
      "form",
  };
}
