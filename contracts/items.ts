import { z } from "zod";
import { defineContract } from "#kernel";

export const items = defineContract("items@1", {
  methods: {
    gain: {
      description:
        "In this passage something has just come into the player's own hands to keep: given, bought, found and taken, or made. Money counts too, and so does a thing of their own that shows up for the first time. Not what is only seen, offered, shown or lent for a moment, not what others hold, and not what the list of belongings already has, unless there is now more of it.",
      input: z.object({
        name: z.string().trim().min(1).max(60).describe("Its short name in the language of the passage; for more of something in the list, exactly the name there"),
        about: z.string().max(120).default("").describe("What it is or is good for, a few words the player already knows; may be empty"),
        count: z.int().min(1).max(9999).default(1).describe("How many were added"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "model"],
    },
    lose: {
      description:
        "Something from the list of belongings has just left the player for good in this passage: given away, paid, used up, lost, broken or stolen. Not what is only used, shown or put down for a moment.",
      input: z.object({
        id: z.string().describe("Its id from the list"),
        count: z.int().min(1).max(9999).default(1).describe("How many are gone"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "model"],
    },
  },
});
