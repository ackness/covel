import { z } from "zod";
import { defineContract } from "#kernel";

export const journal = defineContract("journal@1", {
  methods: {
    note: {
      description:
        "Write down the one thing in this passage that the player will need much later and could forget: who holds what, a promise, a number, a lie. Not what the lists already say or another tool records, not what merely happened. Most passages have nothing like that.",
      input: z.object({
        text: z.string().min(1).max(300).describe("One short sentence of at most 25 words, naming who holds, did or said it, in the language of the passage"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
  },
});
