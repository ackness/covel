import { z } from "zod";
import { defineContract } from "#kernel";

/** Whoever keeps something that a model has to know. Empty text means nothing to say. */
export const facts = defineContract("facts@1", {
  methods: {
    tell: {
      description: "What the narrator needs for the next passage. It stays in the conversation, so say only what is new.",
      input: z.object({
        /** What the player said or the game reported. */
        news: z.string(),
        /** The passage before that. */
        before: z.string(),
      }),
      output: z.string(),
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
