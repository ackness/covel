import { z } from "zod";
import { defineContract } from "#kernel";

const action = (description: string) =>
  ({ description, input: z.null(), output: z.null(), effect: "write", callers: ["player"] }) as const;

export const combat = defineContract("combat@1", {
  methods: {
    start: {
      description:
        "Start a fight as soon as somebody or some creature and the player come to blows. Not for danger that cannot be hit, such as water, and not for a fight that [event] reports: that one is over and its wounds are counted. The combat system then plays it with the player and reports the result. Never decide the outcome of a fight yourself.",
      input: z.object({
        enemy: z.string().min(1).describe("Name of the enemy"),
        hp: z.int().min(1).max(60).describe("Health; a common enemy has about 12"),
        attack: z.int().min(1).max(12).describe("Highest damage of one hit; a common enemy has about 4"),
      }),
      output: z.object({ started: z.literal(true) }),
      effect: "write",
      callers: ["plugin", "model"],
    },
    attack: action("Hit the enemy."),
    defend: action("Take half the damage and strike back lightly."),
    flee: action("Try to get away."),
  },
});
