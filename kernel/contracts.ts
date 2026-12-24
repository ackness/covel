import { z } from "zod";
import { defineContract, type Json } from "./contract.ts";

/** The contracts the kernel itself relies on. */

const json = z.json() as z.ZodType<Json>;

/** A call a player can make by picking an option. */
export const optionSchema = z.object({ label: z.string(), call: z.string(), input: json });

export const blockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("card"), title: z.string(), rows: z.array(z.tuple([z.string(), z.string()])) }),
  z.object({ type: z.literal("choices"), options: z.array(optionSchema) }),
]);
export type Block = z.infer<typeof blockSchema>;

export const main = defineContract("main@1", {
  methods: {
    respond: {
      description: "Answer the player, or take over after a handoff (data).",
      input: z.object({ text: z.string().min(1).optional(), data: json.optional() }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
  },
});

export const view = defineContract("view@1", {
  methods: {
    show: {
      description: "What the player sees between steps.",
      input: z.null(),
      output: z.array(z.object({ place: z.enum(["panel", "focus"]), block: blockSchema })),
      effect: "read",
    },
  },
});

export const kernel = defineContract("kernel@1", {
  methods: {
    goto: {
      description: "Continue from an earlier step. Nothing is deleted.",
      input: z.object({ step: z.int().min(0) }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    handoff: {
      description: "Let another plugin answer the player; without `to`, give it back.",
      input: z.object({ to: z.string().optional(), data: json }),
      output: z.null(),
      effect: "write",
    },
    holder: {
      description: "The plugin that answers the player now.",
      input: z.null(),
      output: z.string(),
      effect: "read",
    },
    tools: {
      description: "Methods a model may call in this game.",
      input: z.null(),
      output: z.array(z.object({ name: z.string(), description: z.string(), input: json })),
      effect: "read",
    },
    useTool: {
      description: "Call one of those methods on behalf of a model.",
      input: z.object({ name: z.string(), input: json }),
      output: json,
      effect: "write",
    },
  },
});

export const stepSchema = z.object({
  v: z.literal(1),
  seq: z.int().min(0),
  /** The step this one continues from. Undo and branches are only this. */
  parent: z.int().min(0).nullable(),
  time: z.string(),
  call: z.object({
    name: z.string(),
    input: json,
    from: z.object({ type: z.enum(["player", "kernel"]), id: z.string() }),
  }),
  changes: z.array(
    z.object({ plugin: z.string(), key: z.string(), op: z.enum(["set", "append"]), value: json }),
  ),
  shows: z.array(blockSchema),
});
export type Step = z.infer<typeof stepSchema>;
export type Change = Step["changes"][number];

export const storage = defineContract("storage@1", {
  scope: "host",
  methods: {
    append: {
      description: "Add one step. `expected` is the number of steps already stored.",
      input: z.object({ game: z.string(), expected: z.int().min(0), step: stepSchema }),
      output: z.null(),
      effect: "write",
    },
    read: {
      description: "All steps of a game, oldest first; empty when it does not exist.",
      input: z.object({ game: z.string() }),
      output: z.array(stepSchema),
      effect: "read",
    },
  },
});
