import { z } from "zod";
import { defineContract } from "#kernel";

export const assetIdSchema = z.string().regex(/^asset-[a-z0-9]{4,32}$/);
export type AssetId = z.infer<typeof assetIdSchema>;

export const assetKindSchema = z.enum(["image", "audio"]);
export type AssetKind = z.infer<typeof assetKindSchema>;

export const assetStatusSchema = z.enum(["pending", "ready", "failed"]);
export type AssetStatus = z.infer<typeof assetStatusSchema>;

export const assetInfoSchema = z.object({
  id: assetIdSchema,
  kind: assetKindSchema,
  status: assetStatusSchema,
  mime: z.string().optional(),
  bytes: z.int().min(0).optional(),
  label: z.string().optional(),
  gameId: z.string().optional(),
  reason: z.string().optional(),
  createdAt: z.string(),
});
export type AssetInfo = z.infer<typeof assetInfoSchema>;

export const assets = defineContract("assets@1", {
  methods: {
    reserve: {
      description: "Allocate an opaque asset id immediately in pending state so a step can reference it before bytes arrive.",
      input: z.object({
        kind: assetKindSchema,
        label: z.string().trim().min(1).max(120).optional(),
        gameId: z.string().trim().min(1).max(120).optional(),
      }),
      output: assetInfoSchema,
      effect: "write",
      callers: ["plugin", "player"],
    },
    put: {
      description: "Store validated image or audio bytes (base64) for a reserved or new asset id and mark it ready.",
      input: z.object({
        id: assetIdSchema.optional(),
        kind: assetKindSchema.optional(),
        mime: z.string().trim().min(1).max(80).optional(),
        data: z.string().min(1),
        label: z.string().trim().min(1).max(120).optional(),
        gameId: z.string().trim().min(1).max(120).optional(),
      }),
      output: assetInfoSchema,
      effect: "write",
      callers: ["plugin", "player"],
    },
    fail: {
      description: "Mark a pending asset as failed so clients clear its placeholder cleanly.",
      input: z.object({
        id: assetIdSchema,
        reason: z.string().trim().min(1).max(300),
      }),
      output: assetInfoSchema,
      effect: "write",
      callers: ["plugin"],
    },
    info: {
      description: "Read current status and metadata for one asset id, or null if absent.",
      input: z.object({ id: assetIdSchema }),
      output: assetInfoSchema.nullable(),
      effect: "read",
      callers: ["plugin", "player"],
    },
    list: {
      description: "List stored assets and total byte usage, optionally filtered by game, kind or status.",
      input: z
        .object({
          gameId: z.string().optional(),
          kind: assetKindSchema.optional(),
          status: assetStatusSchema.optional(),
        })
        .nullable()
        .default(null),
      output: z.object({
        items: z.array(assetInfoSchema),
        totalBytes: z.int().min(0),
        maxTotalBytes: z.int().min(0),
      }),
      effect: "read",
      callers: ["player", "plugin"],
    },
    delete: {
      description: "Delete one stored asset and free its bytes.",
      input: z.object({ id: assetIdSchema }),
      output: z.null(),
      effect: "write",
      callers: ["player"],
    },
  },
});
