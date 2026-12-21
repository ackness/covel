import { z } from "zod";
import { WORLD_PACKAGE_INFO_KEY } from "../schemas/package-info.js";

export const WORLD_CONTENT_SCHEMA_VERSION = 2;
export const KERNEL_WORLD_CONTENT_CONTRACTS = [
  "world.dimensions@1",
  "world.characters@1",
  "world.lorebook@1",
  "world.conditions@1",
  "world.assets@1",
] as const;

export const WORLD_PUBLIC_METADATA_ALLOWLIST = [
  "defaultLocale",
  "availableLocales",
  "supportedLocales",
  WORLD_PACKAGE_INFO_KEY,
  "pluginPitch",
  "tags",
  "cover",
  "accentColor",
  "themeMusic",
  "defaultViewMode",
] as const;

export const worldContentRecordKeySchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/)
  .refine(
    (key) => !["__proto__", "prototype", "constructor"].includes(key),
    "Reserved record key",
  );
export const worldContentVisibilitySchema = z.enum(["public", "hidden"]);
export const worldContentReadModeSchema = z.enum(["readonly", "seed"]);
export type WorldContentVisibility = z.infer<
  typeof worldContentVisibilitySchema
>;
export type WorldContentReadMode = z.infer<typeof worldContentReadModeSchema>;

export const DATA_REFERENCE_PATH =
  /^(?:\*\*\.)?[A-Za-z_][A-Za-z0-9_]*(?:\[\])?(?:\.(?:\*\*\.)?[A-Za-z_][A-Za-z0-9_]*(?:\[\])?)*$/;

export const worldAssetKindSchema = z.enum(["image", "audio"]);
export const worldAssetPathSchema = z
  .string()
  .regex(
    /^assets\/(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/,
  );
export const worldAssetIdSchema = z
  .string()
  .regex(
    /^(?!media\/|assets\/)[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/,
  );
export const worldAssetReferenceSchema = z.union([
  worldAssetPathSchema,
  worldAssetIdSchema,
]);
export const worldReceiverAssetsSchema = z.strictObject({
  kinds: z
    .array(worldAssetKindSchema)
    .min(1)
    .describe("Kinds of world assets accepted by this receiver."),
  refPaths: z
    .array(z.string().regex(DATA_REFERENCE_PATH))
    .min(1)
    .describe("Record paths containing world asset IDs."),
  maxBytes: z
    .number()
    .int()
    .positive()
    .describe("Maximum size in bytes of each referenced asset.")
    .optional(),
});
export type WorldReceiverAssets = z.infer<typeof worldReceiverAssetsSchema>;
