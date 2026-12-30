import { z } from "zod";
import { defineContract } from "#kernel";

export const time = defineContract("time@1", {
  methods: {
    skip: {
      description:
        "Move the world clock further ahead when the passage clearly skips time, such as sleeping until morning, waiting for a later part of the day, or travelling for whole days. The clock advances automatically on player turns per the world's pacing rule, so do not call this for ordinary actions, plans, memories, or a rest already handled by encounter@1/rest.",
      input: z.object({
        to: z.string().trim().min(1).optional().describe("Part of the day reached, exactly as listed"),
        parts: z.int().min(1).max(1000).optional().describe("Advance by this many clock parts instead of specifying a destination or days"),
        days: z.int().min(0).max(365).optional().describe("Whole days passed; 0 moves to the next matching part of the day"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
    now: {
      description: "Read the current world date, time of day, elapsed clock parts, and clock rules.",
      input: z.null(),
      output: z.object({
        day: z.int().min(1), part: z.string(), days: z.int().min(0), elapsed: z.int().min(0),
        year: z.int().min(1).optional(), month: z.string().optional(), weekday: z.string().optional(), era: z.string().optional(),
        formatted: z.string(), parts: z.array(z.string()), rule: z.string().optional(),
      }),
      effect: "read",
      callers: ["player", "plugin"],
    },
  },
});
