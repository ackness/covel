import { z } from "zod";
import { defineContract } from "#kernel";
import { diceSchema } from "./items.ts";

const action = (description: string) =>
  ({ description, input: z.null(), output: z.null(), effect: "write", callers: ["player"] }) as const;

export const conditionSchema = z.enum(["prone", "poisoned", "frightened", "stunned"]);
export type Condition = z.infer<typeof conditionSchema>;

export const onHitSchema = z.strictObject({
  condition: conditionSchema,
  save: z.string().trim().min(1),
  dc: z.int().min(5).max(30),
});

export const foeStartSchema = z.object({
  name: z.string().trim().min(1),
  hp: z.int().min(1).max(200).optional(),
  attack: z.int().min(-5).max(20).optional(),
  ac: z.int().min(5).max(30).optional(),
  damage: diceSchema.optional(),
  morale: z.int().min(0).max(200).optional(),
  initiative: z.int().min(-10).max(20).optional(),
  parley: z.boolean().optional(),
  onHit: onHitSchema.optional(),
});

export const combat = defineContract("combat@1", {
  methods: {
    start: {
      description:
        "Start a fight as soon as somebody or some creature and the player come to blows. Not for danger that cannot be hit, such as water, and not for a fight that [event] reports: that one is over and its wounds are counted. The combat system then plays it with the player and reports the result. Never decide the outcome of a fight yourself.",
      input: z.object({
        enemy: z.string().min(1).describe("Name of the enemy (or the lead enemy when several attack)"),
        hp: z.int().min(1).max(200).describe("Health; a common enemy has about 12"),
        attack: z.int().min(1).max(20).describe("Highest damage or attack bonus of one hit; a common enemy has about 4"),
        enemies: z.array(foeStartSchema).min(1).max(8).optional().describe("Optional list of enemies in a multi-foe fight"),
        ac: z.int().min(5).max(30).optional().describe("Optional armor class"),
        damage: diceSchema.optional().describe("Optional enemy damage dice, such as 1d6+2"),
        morale: z.int().min(0).max(200).optional().describe("Optional HP threshold at or below which the enemy flees"),
        initiative: z.int().min(-10).max(20).optional().describe("Optional enemy initiative bonus"),
        parley: z.boolean().optional().describe("Whether the enemy can be talked down"),
        onHit: onHitSchema.optional().describe("Optional condition inflicted on a failed saving throw when hit"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "model"],
    },
    attack: {
      description: "Hit the enemy (optionally choosing a target id and/or equipped weapon id).",
      input: z.union([z.null(), z.object({ target: z.string().optional(), weapon: z.string().optional() })]),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    defend: action("Take half the damage and strike back lightly."),
    flee: action("Try to get away."),
  },
});

export const encounter = defineContract("encounter@1", {
  methods: {
    reassess: action("Retry unresolved attack and weapon judgements without spending a combat round."),
    parley: action("Try to talk the fight to a stop."),
    rest: {
      description: "Apply a completed short or long rest before any later check or fight. Recovery and time passage follow the world's rules; do not duplicate time via time@1/skip or HP/resource recovery via items@1/use or sheet@1/change.",
      input: z.object({ kind: z.enum(["short", "long"]).describe("Rest type: short or long") }),
      output: z.null(),
      effect: "write",
      callers: ["player", "model", "plugin"],
    },
  },
});
