import { z } from "zod";
import { defineContract } from "#kernel";

export const health = defineContract("health@1", {
  methods: {
    get: {
      description: "The player's health, or null when this world does not count it.",
      input: z.null(),
      output: z.object({ now: z.int(), max: z.int() }).nullable(),
      effect: "read",
    },
    set: { input: z.object({ now: z.int().min(0) }), output: z.null(), effect: "write" },
  },
});
