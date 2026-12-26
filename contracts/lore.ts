import { z } from "zod";
import { defineContract } from "#kernel";

export const loreCategorySchema = z.enum(["person", "place", "item", "legend"]);
export type LoreCategory = z.infer<typeof loreCategorySchema>;

export const loreEntryViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: loreCategorySchema,
  about: z.string(),
  keys: z.array(z.string()),
  image: z.string().optional(),
});
export type LoreEntryView = z.infer<typeof loreEntryViewSchema>;

export const loreProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  keys: z.array(z.string()),
  text: z.string(),
  voice: z.string().optional(),
  rules: z.array(z.string()).default([]),
  secrets: z.array(z.string()).default([]),
});
export type LoreProfile = z.infer<typeof loreProfileSchema>;

const countsSchema = z.object({
  person: z.int().min(0),
  place: z.int().min(0),
  item: z.int().min(0),
  legend: z.int().min(0),
});

export const lore = defineContract("lore@1", {
  methods: {
    learn: {
      description:
        "Record a named place, person, item or legend that the player has just clearly learned about in this passage, unlock a listed almanac entry when revealed, or append newly confirmed player-known facts to an existing entry. Never include secrets the player has not learned yet.",
      input: z.object({
        id: z.string().trim().min(1).max(60).optional().describe("Existing entry id from the list when unlocking or updating a known entry"),
        name: z.string().trim().min(1).max(60).describe("Short canonical name in the language of the passage"),
        category: loreCategorySchema.describe("Kind of entry: person, place, item or legend"),
        about: z.string().trim().max(240).default("").describe("Brief player-safe summary of what was just learned; omit only when unlocking a listed entry that already has a summary"),
        keys: z.array(z.string().trim().min(1).max(40)).max(6).default([]).describe("Other names or aliases used for this entry"),
      }),
      output: z.object({
        id: z.string(),
        created: z.boolean(),
      }),
      effect: "write",
      callers: ["model", "plugin"],
    },
    search: {
      description: "Search learned almanac entries by optional category and keyword. Never returns unlearned entries or hidden narrator notes.",
      input: z.object({
        category: loreCategorySchema.optional(),
        query: z.string().trim().max(100).optional(),
      }).default({}),
      output: z.object({
        total: z.int().min(0),
        counts: countsSchema,
        entries: z.array(loreEntryViewSchema),
      }),
      effect: "read",
      callers: ["player", "plugin"],
    },
    filter: {
      description: "Filter the almanac panel by category and/or search query; pass null to clear.",
      input: z.object({
        category: z.union([loreCategorySchema, z.literal("")]).nullable().optional(),
        query: z.string().trim().max(100).nullable().optional(),
      }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
    profiles: {
      description: "Read character profiles (including private secrets) for other plugins. Never callable by players or models.",
      input: z.object({ ids: z.array(z.string()).optional() }).default({}),
      output: z.array(loreProfileSchema),
      effect: "read",
      callers: ["plugin"],
    },
  },
});
