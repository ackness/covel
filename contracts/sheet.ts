import { z } from "zod";
import { defineContract } from "#kernel";

/** A number, or the name of a stage. */
export const now = z.union([z.int(), z.string()]);

export const sheet = defineContract("sheet@1", {
  methods: {
    values: {
      description: "Every value by its id, also those the player does not see.",
      input: z.null(),
      output: z.record(z.string(), now),
      effect: "read",
    },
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
  },
});
