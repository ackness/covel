import { z } from "zod";
import { defineContract } from "#kernel";

export const character = defineContract("character@1", {
  methods: {
    choose: {
      description: "Answer the question that is open, before the story begins.",
      input: z.object({ option: z.string() }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
  },
});
