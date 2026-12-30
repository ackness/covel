import { z } from "zod";
import { defineContract } from "#kernel";

export const entityKindSchema = z.enum(["person", "faction"]);
export const attitudeSchema = z.enum(["ally", "friendly", "neutral", "tense", "hostile"]);

export const relationNodeSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: entityKindSchema,
  about: z.string().optional(),
});

export const relationEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  label: z.string(),
  attitude: attitudeSchema,
  mutual: z.boolean(),
  note: z.string().optional(),
});

export const relations = defineContract("relations@1", {
  methods: {
    set: {
      description:
        "Record or update a relationship between two people or factions only when this passage clearly establishes or changes how they relate (alliance, rivalry, debt, patronage, enmity). Existing ids must match the exact person in the passage; never borrow an unrelated id from another list. Use exact names for new people. Skip one-off advice, passing remarks, unchanged relations, and speculative trait labels.",
      input: z.object({
        from: z.string().trim().min(1).max(80).describe("Name or id of the first person or faction"),
        to: z.string().trim().min(1).max(80).describe("Name or id of the second person or faction"),
        label: z.string().trim().min(1).max(60).describe("Short relationship label in the language of the passage, such as mentor, rival, or debtor"),
        attitude: attitudeSchema.default("neutral").describe("Overall tone of the relation: ally, friendly, neutral, tense, or hostile"),
        mutual: z.boolean().default(true).describe("True when both sides share this relation; false when it is one-way from first to second"),
        note: z.string().trim().max(200).optional().describe("Short sentence recording the story event or reason behind this relationship"),
        fromKind: entityKindSchema.optional().describe("Kind of the first side when newly introduced: person or faction"),
        toKind: entityKindSchema.optional().describe("Kind of the second side when newly introduced: person or faction"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
    remove: {
      description:
        "End or remove an existing relationship between two people or factions when this passage clearly breaks or resolves it.",
      input: z.object({
        from: z.string().trim().min(1).max(80).describe("Name or id of the first person or faction"),
        to: z.string().trim().min(1).max(80).describe("Name or id of the second person or faction"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
    list: {
      description: "Return all visible people, factions and relationships for display.",
      input: z.null(),
      output: z.object({
        nodes: z.array(relationNodeSchema),
        edges: z.array(relationEdgeSchema),
      }),
      effect: "read",
      callers: ["player", "plugin"],
    },
  },
});
