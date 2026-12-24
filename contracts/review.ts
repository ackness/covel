import { z } from "zod";
import { defineContract } from "#kernel";

export const review = defineContract("review@1", {
  methods: {
    review: {
      description: "Turn what was just told into changes of the game. The story itself stays as it is.",
      input: z.object({
        /** What the player said or what the game reported. */
        news: z.string(),
        story: z.string(),
      }),
      output: z.null(),
      effect: "write",
    },
  },
});
