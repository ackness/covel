import { z } from "zod";
import { defineContract } from "#kernel";

export const review = defineContract("review@1", {
  methods: {
    review: {
      description:
        "Turn what was just told into changes of the game. The story itself stays as it is. Reviewers run side by side: two that change the same value conflict, and the later one is lost, so each thing has one reviewer.",
      input: z.object({
        /** The story just before, already reviewed. */
        before: z.string(),
        /** As in `facts@1/tell`: "[player] ..." or "[event] ...". */
        news: z.string(),
        story: z.string(),
      }),
      output: z.null(),
      effect: "write",
    },
  },
});
