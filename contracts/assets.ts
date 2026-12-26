import { z } from "zod";
import { defineContract } from "#kernel";

export const assetIdSchema = z.string().regex(/^asset-[a-z0-9]{4,32}$/);
export type AssetId = z.infer<typeof assetIdSchema>;

export const assetKindSchema = z.enum(["image", "audio"]);
export type AssetKind = z.infer<typeof assetKindSchema>;

export const assetStatusSchema = z.enum(["pending", "ready", "failed"]);
export type AssetStatus = z.infer<typeof assetStatusSchema>;

export const assetTagSchema = z.string().trim().min(1).max(40);
export const assetTagsSchema = z.array(assetTagSchema).max(16);

export const assetInfoSchema = z.object({
  id: assetIdSchema,
  kind: assetKindSchema,
  status: assetStatusSchema,
  mime: z.string().optional(),
  bytes: z.int().min(0).optional(),
  label: z.string().optional(),
  tags: assetTagsSchema.optional(),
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
        tags: assetTagsSchema.optional(),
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
        tags: assetTagsSchema.optional(),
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
          tag: assetTagSchema.optional(),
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

export const ALLOWED_MEDIA_MIMES: Readonly<Record<string, { kind: AssetKind; ext: string }>> = {
  "image/png": { kind: "image", ext: "png" },
  "image/jpeg": { kind: "image", ext: "jpg" },
  "image/webp": { kind: "image", ext: "webp" },
  "audio/mpeg": { kind: "audio", ext: "mp3" },
  "audio/wav": { kind: "audio", ext: "wav" },
  "audio/ogg": { kind: "audio", ext: "ogg" },
  "audio/webm": { kind: "audio", ext: "webm" },
  "audio/mp4": { kind: "audio", ext: "m4a" },
};

const hasBytesAt = (b: Uint8Array, off: number, seq: readonly number[]): boolean =>
  off + seq.length <= b.length && seq.every((v, i) => b[off + i] === v);
const containsBytes = (b: Uint8Array, seq: readonly number[]): boolean => {
  const limit = b.length - seq.length;
  for (let i = 0; i <= limit; i++) if (hasBytesAt(b, i, seq)) return true;
  return false;
};
const MP4_SOUN = [0x73, 0x6f, 0x75, 0x6e] as const;
const MP4_VIDE = [0x76, 0x69, 0x64, 0x65] as const;

function isMpegFrameAt(b: Uint8Array, off: number): boolean {
  return off + 4 <= b.length && b[off] === 0xff && (b[off + 1]! & 0xe0) === 0xe0 && (b[off + 1]! & 0x18) !== 0x08 &&
    (b[off + 1]! & 0x06) !== 0x00 && (b[off + 2]! & 0xf0) !== 0x00 && (b[off + 2]! & 0xf0) !== 0xf0 &&
    (b[off + 2]! & 0x0c) !== 0x0c && (b[off + 3]! & 0x03) !== 0x02;
}

/** Strictly identifies allowlisted image/audio formats from raw magic bytes alone (no Node deps). */
export function detectMediaMime(b: Uint8Array): { mime: string; kind: AssetKind; ext: string } | null {
  const hit = (mime: string) => ({ mime, ...ALLOWED_MEDIA_MIMES[mime]! });
  if (hasBytesAt(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return hit("image/png");
  if (hasBytesAt(b, 0, [0xff, 0xd8, 0xff])) return hit("image/jpeg");
  if (hasBytesAt(b, 0, [0x52, 0x49, 0x46, 0x46]) && b.length >= 12) {
    if (hasBytesAt(b, 8, [0x57, 0x45, 0x42, 0x50])) return hit("image/webp");
    if (hasBytesAt(b, 8, [0x57, 0x41, 0x56, 0x45])) return hit("audio/wav");
  }
  if (hasBytesAt(b, 0, [0x4f, 0x67, 0x67, 0x53])) return hit("audio/ogg");
  if (b.length >= 12 && hasBytesAt(b, 4, [0x66, 0x74, 0x79, 0x70]) && !containsBytes(b, MP4_VIDE)) {
    const isM4a = hasBytesAt(b, 8, [0x4d, 0x34, 0x41, 0x20]);
    const isMp4 = hasBytesAt(b, 8, [0x6d, 0x70, 0x34, 0x32]) || hasBytesAt(b, 8, [0x69, 0x73, 0x6f, 0x6d]) || hasBytesAt(b, 8, [0x6d, 0x70, 0x34, 0x31]);
    if (isM4a || (isMp4 && containsBytes(b, MP4_SOUN))) return hit("audio/mp4");
  }
  if (hasBytesAt(b, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    const end = Math.min(b.length, 64) - 4;
    for (let i = 4; i <= end; i++) if (hasBytesAt(b, i, [0x77, 0x65, 0x62, 0x6d])) return hit("audio/webm");
  }
  if (isMpegFrameAt(b, 0)) return hit("audio/mpeg");
  if (b.length >= 14 && hasBytesAt(b, 0, [0x49, 0x44, 0x33]) && b[3]! < 0xff && b[4]! < 0xff && (b[6]! | b[7]! | b[8]! | b[9]!) < 0x80) {
    const tagSize = ((b[6]! & 0x7f) << 21) | ((b[7]! & 0x7f) << 14) | ((b[8]! & 0x7f) << 7) | (b[9]! & 0x7f);
    if (isMpegFrameAt(b, 10 + tagSize + (b[3]! >= 4 && (b[5]! & 0x10) !== 0 ? 10 : 0))) return hit("audio/mpeg");
  }
  return null;
}
