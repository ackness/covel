import { z } from "zod";
import { defineContract } from "#kernel";

export const journal = defineContract("journal@1", {
  methods: {
    note: {
      description:
        "Write down a clue, a promise or a contradiction that the player has just learned and that will matter later. Not for moods, places or things already in the notes. Most passages need none.",
      input: z.object({
        text: z.string().min(1).max(200).describe("One sentence, with who said it or where it was found, in the language of the passage"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
  },
});
