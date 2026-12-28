import { z } from "zod";
import { defineContract } from "#kernel";

export const attributeViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  value: z.int(),
  mod: z.int(),
  min: z.int(),
  max: z.int(),
  kinds: z.array(z.string()),
});

export const character = defineContract("character@1", {
  methods: {
    choose: {
      description: "Answer the question that is open, before the story begins.",
      input: z.object({ option: z.string() }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    adjust: {
      description: "Raise or lower one attribute by 1 during starting point buy.",
      input: z.object({ id: z.string(), by: z.union([z.literal(1), z.literal(-1)]) }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    allocate: {
      description: "Commit the starting attribute scores once point buy is complete.",
      input: z.object({ scores: z.record(z.string(), z.int()) }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    describe: {
      description: "Submit structured character details (or skip) to finish creation and begin the story.",
      input: z.object({
        fields: z.record(z.string(), z.string().max(400)).default({}),
        skip: z.boolean().default(false),
      }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    attributes: {
      description: "Current attribute scores and modifiers for this character.",
      input: z.null(),
      output: z.array(attributeViewSchema),
      effect: "read",
      callers: ["plugin", "player"],
    },
  },
});

export const persona = defineContract("persona@1", {
  methods: {
    name: {
      description: "Read the player character's display name, if set.",
      input: z.null(),
      output: z.string().nullable(),
      effect: "read",
      callers: ["plugin", "player"],
    },
  },
});
