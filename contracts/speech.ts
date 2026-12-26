import { z } from "zod";
import { defineContract } from "#kernel";
import { assetIdSchema } from "./assets.ts";

export const MAX_SPEECH_TEXT = 4000;
export const MAX_SPEECH_INSTRUCTIONS = 300;
export const speechFormats = ["mp3", "wav"] as const;
export type SpeechFormat = (typeof speechFormats)[number];

export const speech = defineContract("speech@1", {
  methods: {
    speak: {
      description: "Synthesize speech audio for one passage on explicit request, with optional tone/emotion guidance.",
      input: z.object({
        text: z.string().trim().min(1).max(MAX_SPEECH_TEXT),
        voice: z.string().trim().min(1).max(64).optional(),
        format: z.enum(speechFormats).optional(),
        emotion: z.string().trim().min(1).max(40).optional(),
        instructions: z.string().trim().min(1).max(MAX_SPEECH_INSTRUCTIONS).optional(),
        speed: z.number().min(0.25).max(4).optional(),
        language: z.string().trim().min(1).max(16).optional(),
        purpose: z.string().trim().min(1).max(64).default("speech"),
        label: z.string().trim().min(1).max(120).optional(),
      }),
      output: z.object({
        model: z.string(),
        mime: z.string(),
        asset: assetIdSchema.optional(),
        audioBase64: z.string().optional(),
      }),
      // Costs money, so a view may not call it.
      effect: "write",
      callers: ["player", "plugin"],
    },
  },
});
