import { z } from "zod";
import { defineContract } from "#kernel";
import { now } from "./values.ts";

export const sheet = defineContract("sheet@1", {
  methods: {
    change: {
      description: "Raise or lower a number from the list of values, when the case described there has just happened.",
      input: z.object({
        id: z.string().describe("Its id from the list"),
        by: z.int().describe("How much, negative to lower it"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
    move: {
      description: "Move something from the list of values to another stage, when the passage has just shown the case described there.",
      input: z.object({
        id: z.string().describe("Its id from the list"),
        to: z.string().describe("The name of the new stage, exactly as listed"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
    set: {
      description: "Correct a visible value by hand to a chosen number or stage.",
      input: z.object({
        id: z.string(),
        value: now,
      }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    hidden: {
      description: "Value ids (including derived .level ids) marked hidden on this sheet.",
      input: z.null(),
      output: z.array(z.string()),
      effect: "read",
    },
    writable: {
      description: "Writable sheet values by id, indicating number or allowed stages and whether forward-only.",
      input: z.null(),
      output: z.record(
        z.string(),
        z.union([
          z.strictObject({ kind: z.literal("number"), min: z.int(), max: z.int(), forward: z.boolean() }),
          z.strictObject({ kind: z.literal("stage"), stages: z.array(z.string()).min(1), forward: z.boolean() }),
        ]),
      ),
      effect: "read",
    },
  },
});
