import { z } from "zod";
import { defineContract } from "#kernel";

export const time = defineContract("time@1", {
  methods: {
    skip: {
      description:
        "Move the world clock further ahead when the passage clearly skips time, such as sleeping until morning, waiting for a later part of the day, or travelling for whole days. Each player turn already advances one part of the day automatically, so do not call this for ordinary actions, plans, or memories.",
      input: z.object({
        to: z.string().trim().min(1).optional().describe("Part of the day reached, exactly as listed"),
        days: z.int().min(0).max(365).default(0).describe("Whole days passed; 0 moves to the next matching part of the day"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
  },
});
