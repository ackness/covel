import { z } from "zod";
import { defineContract, fail } from "#kernel";
import { watchIdSchema } from "./watch.ts";

const DICE = /^(\d{0,2})[dD](\d{1,4})([+-]\d{1,3})?$/;

export function parseDice(spec: string): { count: number; sides: number; mod: number } | null {
  const match = DICE.exec(spec.trim());
  if (!match) return null;
  const count = match[1] ? Number(match[1]) : 1;
  const sides = Number(match[2]);
  const mod = match[3] ? Number(match[3]) : 0;
  return count >= 1 && count <= 20 && sides >= 2 && sides <= 1000 ? { count, sides, mod } : null;
}

export const diceSchema = z.string().trim().regex(DICE).refine((value) => parseDice(value) !== null, "invalid dice expression");

/** Damage, recovery and consumables use the same dice. A critical doubles only the dice. */
export function rollEffect(spec: number | string, random: () => number, crit = false, extra = 0): number {
  if (typeof spec === "number") return spec;
  const dice = parseDice(spec);
  if (!dice) throw fail("invalid_input", `Invalid dice expression: ${spec}`);
  let total = dice.mod + extra;
  for (let i = 0; i < dice.count * (crit ? 2 : 1); i++) total += 1 + Math.floor(random() * dice.sides);
  return Math.max(1, total);
}

export const publicItemEffectSchema = z.strictObject({
  damage: diceSchema.optional().describe("Weapon damage dice when equipped, such as 1d6 or 1d8+1"),
  armor: z.int().min(1).max(20).optional().describe("Armor class bonus when equipped"),
  check: z.strictObject({
    attribute: z.string().trim().min(1),
    modifier: z.int().min(-10).max(10).refine((n) => n !== 0, "modifier cannot be 0"),
  }).optional().describe("Modifier added to checks of one attribute"),
  heal: z.union([z.int().min(1).max(1000), diceSchema]).optional().describe("Hit points restored when used, as an integer or dice like 2d4+2"),
});
export const itemEffectSchema = publicItemEffectSchema.extend({
  clears: z.array(watchIdSchema).min(1).max(40).optional().describe("Active watch ids cleared on use, scoped to the player"),
  change: z.record(z.string(), z.int()).optional().describe("Numeric sheet values changed when used, by value id"),
  move: z.record(z.string(), z.string()).optional().describe("Staged sheet values moved when used, by value id"),
});
export type ItemEffects = z.infer<typeof itemEffectSchema>;

export const itemGrantSchema = z.strictObject({
  name: z.string().trim().min(1).max(60),
  about: z.string().max(120).default(""),
  count: z.int().min(1).max(9999).default(1),
});

export const itemViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  about: z.string(),
  count: z.int().min(1),
  slot: z.string().optional(),
  equipped: z.boolean(),
  usable: z.boolean(),
  price: z.int().min(1).optional(),
  effects: publicItemEffectSchema.optional(),
});
export type ItemView = z.infer<typeof itemViewSchema>;

export const items = defineContract("items@1", {
  methods: {
    list: {
      description: "Every item the player carries, including equipped status, slot and effects.",
      input: z.null(),
      output: z.array(itemViewSchema),
      effect: "read",
      callers: ["plugin", "player"],
    },
    gain: {
      description:
        "In this passage something has just come into the player's own hands to keep: given, found and taken, or made. Money counts too, and so does a thing of their own that shows up for the first time. Do not call this for purchases handled by items@1/buy or sale proceeds handled by items@1/sell. Not what is only seen, offered, shown or lent for a moment, not what others hold, and not what the list of belongings already has, unless there is now more of it.",
      input: z.object({
        name: itemGrantSchema.shape.name.describe("Its short name in the language of the passage; for more of something in the list, exactly the name there"),
        about: itemGrantSchema.shape.about.describe("What it is or is good for, a few words the player already knows; may be empty"),
        count: itemGrantSchema.shape.count.describe("How many were added"),
        slot: z.string().trim().min(1).max(40).optional().describe("Equipment slot if it can be worn or wielded, such as weapon or armor"),
        usable: z.boolean().optional().describe("True if it is a consumable that can be used up"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "model"],
    },
    lose: {
      description:
        "An item was given away, paid, lost, broken or stolen in this passage. Do not call this for consumed items handled by items@1/use, sales handled by items@1/sell, or purchase payments handled by items@1/buy. Ignore temporary use, display or placement.",
      input: z.object({
        id: z.string().describe("Its id from the list"),
        count: z.int().min(1).max(9999).default(1).describe("How many are gone"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "model"],
    },
    equip: {
      description: "The player has just put on, drawn or equipped an item from their belongings.",
      input: z.object({
        id: z.string().describe("Its id from the list"),
        slot: z.string().trim().min(1).max(40).optional().describe("Equipment slot if the item does not already name one"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "player", "model"],
    },
    unequip: {
      description: "The player has just taken off, sheathed or stowed an equipped item without losing it.",
      input: z.object({
        id: z.string().describe("Its id from the list"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "player", "model"],
    },
    use: {
      description: "The player just consumed an item such as a potion or ration. Apply this before any later check or fight in the passage. This also deducts the item.",
      input: z.object({
        id: z.string().describe("Its id from the list"),
        count: z.int().min(1).max(9999).default(1).describe("How many were used"),
      }),
      output: z.object({
        name: z.string(),
        healed: z.int().optional(),
      }),
      effect: "write",
      callers: ["plugin", "player", "model"],
    },
    drop: {
      description: "Drop a chosen number of an item from the player's belongings.",
      input: z.object({
        id: z.string().describe("Its id from the list"),
        count: z.int().min(1).max(9999).default(1).describe("How many to drop"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "player"],
    },
    buy: {
      description: "The player buys an item and pays its price in currency; automatically updates both currency and inventory (never also call items@1/gain, items@1/lose, or sheet@1/change for the same purchase). Refused without any change when it costs more than they have.",
      input: z.object({
        name: z.string().trim().min(1).max(60).describe("Short name of the item bought"),
        price: z.int().min(1).max(1_000_000).optional().describe("Price for one item; must match the world's catalog price when listed"),
        count: z.int().min(1).max(9999).default(1).describe("How many are bought"),
        about: z.string().max(120).default("").describe("Short description of the item; may be empty"),
        slot: z.string().trim().min(1).max(40).optional().describe("Equipment slot if it can be worn or wielded"),
        usable: z.boolean().optional().describe("True if it is a consumable that can be used up"),
        currency: z.string().trim().min(1).max(60).optional().describe("Optional confirmation of the world's configured currency"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "player", "model"],
    },
    sell: {
      description: "The player sells an item from their belongings in exchange for currency; automatically updates both inventory and currency (never also call items@1/gain, items@1/lose, or sheet@1/change for the same sale).",
      input: z.object({
        id: z.string().describe("Its id from the list"),
        price: z.int().min(1).max(1_000_000).optional().describe("Price received for one item; uses the item's value when omitted"),
        count: z.int().min(1).max(9999).default(1).describe("How many are sold"),
        currency: z.string().trim().min(1).max(60).optional().describe("Optional confirmation of the world's configured currency"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["plugin", "player", "model"],
    },
  },
});
