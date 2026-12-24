import { z } from "zod";
import { defineContract } from "#kernel";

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
  },
});
