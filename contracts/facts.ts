import { z } from "zod";
import { defineContract } from "#kernel";

/** Whoever keeps something that a model has to know. */
export const facts = defineContract("facts@1", {
  methods: {
    tell: {
      description: "All current facts for the narrator, by stable id prefixed with the subject. Each text stands on its own.",
      input: z.object({
        /** Begins with "[player]" when the player said or did something, with "[event]" when the game reported it. */
        news: z.string(),
        /** The passage before that. */
        before: z.string(),
      }),
      output: z.record(z.string(), z.string()),
      effect: "write",
    },
    check: {
      description: "What the bookkeeper has to look out for in the passage just told.",
      input: z.null(),
      output: z.string(),
      effect: "read",
    },
  },
});
