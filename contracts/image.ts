import { z } from "zod";
import { defineContract } from "#kernel";
import { assetIdSchema, assetTagsSchema } from "./assets.ts";

export const MAX_IMAGE_PROMPT = 2000;
export const imageSizeSchema = z.string().regex(/^\d{2,4}x\d{2,4}$/);
export const aspectRatioSchema = z.string().regex(/^\d{1,2}:\d{1,2}$/);

export const image = defineContract("image@1", {
  methods: {
    generate: {
      description: "Generate one picture on explicit request and store it in assets@1 when available.",
      input: z.object({
        prompt: z.string().trim().min(1).max(MAX_IMAGE_PROMPT),
        size: imageSizeSchema.optional(),
        aspectRatio: aspectRatioSchema.optional(),
        purpose: z.string().trim().min(1).max(64).default("image"),
        label: z.string().trim().min(1).max(120).optional(),
        tags: assetTagsSchema.optional(),
        /** When true and assets@1 supports background writes, returns the reserved asset id immediately. */
        async: z.boolean().default(false),
      }),
      output: z.object({
        model: z.string(),
        asset: assetIdSchema.optional(),
        pending: z.boolean(),
        mime: z.string().optional(),
        imageBase64: z.string().optional(),
      }),
      // Costs money, so a view may not call it.
      effect: "write",
      callers: ["player", "plugin"],
    },
  },
});
