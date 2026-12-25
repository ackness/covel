import { z } from "zod";
import { defineContract } from "#kernel";

const difficulty = z.enum(["easy", "normal", "hard", "extreme"]);
const outcome = z.enum(["critical-success", "success", "cost", "failure", "critical-failure"]);
const checkInput = z.object({
  what: z.string().trim().min(1).max(80).describe("What is tried, a few words in the language of the passage, such as: force the rusty lock"),
  difficulty: difficulty.describe("How hard the task and the scene make it for an ordinary person; normal unless the story shows otherwise"),
  kind: z.string().trim().max(40).default("").describe("The check kind id from the world's list, if one fits; empty if none is listed or none fits"),
  person: z.string().trim().max(60).default("").describe("The named person whose help, trust or agreement this action needs, if any; empty otherwise"),
  edge: z.enum(["none", "advantage", "disadvantage"]).default("none").describe("Whether the situation clearly gives advantage or disadvantage on its own; none unless clearly favoured or hindered"),
  helps: z.string().trim().max(60).default("").describe("The one belonging, strength or good value of the character that clearly makes it easier, by its name in the lists. Never one the player does not know. Not the scene, that is part of the difficulty; empty if there is none"),
  hinders: z.string().trim().max(60).default("").describe("The one wound, weakness, bad value or burden of the character that clearly makes it harder. Never one the player does not know, and not the scene; empty if there is none"),
});

export const check = defineContract("check@1", {
  methods: {
    attempt: {
      description:
        "The passage stops while something the player's character just tried is still undecided, and it is hard or risky: force a lock, climb, sneak past somebody, convince somebody unwilling. The game then rolls and reports the result. What the try costs or brings comes with the result, so record none of it now. Not when the passage already tells how it went, not for looking, asking, walking or anything that simply works, not for what nobody can do, and not for a fight.",
      input: checkInput,
      output: z.null(),
      effect: "write",
      callers: ["plugin", "model"],
    },
    start: {
      description: "Starts a check directly as the player under the world's rules, modifiers, and failure costs.",
      input: checkInput.extend({ difficulty: difficulty.default("normal") }),
      output: z.strictObject({ outcome, dice: z.string(), target: z.int(), cost: z.string().optional() }),
      effect: "write",
      callers: ["player"],
    },
    roll: {
      description: "Rolls a dice expression directly as the player and records it in the check log.",
      input: z.object({
        dice: z.string().trim().min(1).max(32),
        label: z.string().trim().max(80).default(""),
      }),
      output: z.strictObject({
        dice: z.string(),
        rolls: z.array(z.int()),
        kept: z.array(z.int()),
        total: z.int(),
      }),
      effect: "write",
      callers: ["player", "plugin"],
    },
  },
});
