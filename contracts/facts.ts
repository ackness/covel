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
      description: "What the bookkeeper has to look out for. Give fixed rules separately from current facts so they can be cached.",
      input: z.null(),
      output: z.union([z.string(), z.object({ rules: z.string(), current: z.string() })]),
      effect: "read",
    },
  },
});
