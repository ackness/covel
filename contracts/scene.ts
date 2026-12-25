import { z } from "zod";
import { defineContract } from "#kernel";

export const presentPersonSchema = z.object({
  id: z.string(),
  name: z.string(),
  aliases: z.array(z.string()).default([]),
  image: z.string().optional(),
  expression: z.string().optional(),
});
export type PresentPerson = z.infer<typeof presentPersonSchema>;

export const sceneStateSchema = z.object({
  place: z.string().nullable(),
  placeName: z.string().optional(),
  timeOfDay: z.string().nullable(),
  mood: z.string().nullable(),
  backdrop: z.string().optional(),
  present: z.array(presentPersonSchema),
});
export type SceneState = z.infer<typeof sceneStateSchema>;

export const scene = defineContract("scene@1", {
  methods: {
    current: {
      description: "Current scene place, time of day, mood, backdrop and characters present.",
      input: z.null(),
      output: sceneStateSchema,
      effect: "read",
      callers: ["plugin", "player"],
    },
    move: {
      description:
        "Move the scene to another place when the characters actually arrive there in this passage, optionally updating mood, time of day, or who is present. Do not call for places only mentioned or planned.",
      input: z.object({
        place: z.string().trim().min(1).describe("Place id or name from the scene list"),
        mood: z.string().trim().optional().describe("Optional scene mood; empty string clears the current mood"),
        timeOfDay: z.string().trim().min(1).optional().describe("Optional time of day when no world clock is active"),
        present: z
          .array(z.string().trim().min(1))
          .max(12)
          .optional()
          .describe("Character ids or names present in the new scene; omit to clear previous actors when moving to a new place"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin", "player"],
    },
    cast: {
      description:
        "Update who is present in the current scene, their expressions, or the scene mood when characters arrive, leave, or clearly shift tone in this passage.",
      input: z.object({
        enter: z.array(z.string().trim().min(1)).max(12).default([]).describe("Character ids or names who just entered the scene"),
        leave: z.array(z.string().trim().min(1)).max(12).default([]).describe("Character ids or names who just left the scene"),
        expressions: z
          .record(z.string(), z.string().trim())
          .default({})
          .describe("Expression name by character id or name; empty string resets to default"),
        mood: z.string().trim().optional().describe("Optional scene mood; empty string clears the current mood"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
  },
});
