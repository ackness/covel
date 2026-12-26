import { z } from "zod";
import { defineContract } from "#kernel";

export const MAX_TRANSCRIBE_BYTES = 10 * 1024 * 1024;
export const MAX_TRANSCRIBE_BASE64 = Math.ceil((MAX_TRANSCRIBE_BYTES * 4) / 3) + 64;

export const transcribe = defineContract("transcribe@1", {
  methods: {
    transcribe: {
      description: "Transcribe short speech audio (base64) into text using the configured speech-to-text model.",
      input: z.object({
        audioBase64: z.string().min(1).max(MAX_TRANSCRIBE_BASE64),
        mime: z.string().trim().min(1).max(80).optional(),
        language: z.string().trim().min(1).max(16).optional(),
        prompt: z.string().trim().min(1).max(500).optional(),
        purpose: z.string().trim().min(1).max(64).default("transcribe"),
      }),
      output: z.object({
        model: z.string(),
        text: z.string(),
        language: z.string().optional(),
      }),
      // Costs money, so a view may not call it.
      effect: "write",
      callers: ["player", "plugin"],
    },
  },
});
