import { z } from "zod";
import type { JsonValue } from "../types/runtime-scheduling.js";
import { isJsonValue } from "../utils/json-value.js";
import {
  contractIdSchema,
  pluginDataNamespaceSchema,
} from "../schemas/plugin-schemas.js";
import { pluginIdSchema } from "../schemas/plugin-manifest.js";
import { saveNameSchema } from "../schemas/session-save-name.js";
import {
  i18nTextSchema,
  localeCodeSchema,
  pluginPitchSchema,
  worldManifestSchema,
} from "../schemas/world.js";
import {
  WORLD_CONTENT_SCHEMA_VERSION,
  worldAssetIdSchema,
  worldAssetKindSchema,
  worldAssetPathSchema,
  worldContentReadModeSchema,
  worldContentRecordKeySchema,
  worldContentVisibilitySchema,
} from "./fields.js";

export * from "./fields.js";
export {
  worldRevisionDigest,
  type WorldRevisionDigestInput,
} from "./digest.js";

const jsonValue = z.custom<JsonValue>(isJsonValue);
export const worldContentRecordSchema = z
  .strictObject({
    contract: contractIdSchema,
    key: worldContentRecordKeySchema,
    visibility: worldContentVisibilitySchema,
    order: z.number().optional(),
    value: jsonValue,
    sourcePath: z.string().min(1).optional(),
  })
  .refine(
    ({ key, value }) =>
      value === null ||
      typeof value !== "object" ||
      !("id" in value) ||
      value.id === key,
    { path: ["value", "id"], message: "Record id must match its key" },
  );
export type WorldContentRecord = z.infer<typeof worldContentRecordSchema>;

export const worldAssetEntrySchema = z.strictObject({
  id: worldAssetIdSchema,
  path: worldAssetPathSchema,
  kind: worldAssetKindSchema,
  category: z
    .enum([
      "cover",
      "theme-music",
      "gallery",
      "portrait",
      "scene",
      "music",
      "other",
    ])
    .optional(),
  mime: z.string().min(1),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  title: i18nTextSchema.optional(),
  caption: i18nTextSchema.optional(),
  tags: z.array(z.string()).optional(),
});
export type WorldAssetEntry = z.infer<typeof worldAssetEntrySchema>;

const overlayRecords = z.record(
  contractIdSchema,
  z.record(worldContentRecordKeySchema, jsonValue),
);
export const worldHiddenLocaleOverlaySchema = z.strictObject({
  locale: localeCodeSchema,
  records: overlayRecords.optional(),
});
export const worldPublicLocaleOverlaySchema =
  worldHiddenLocaleOverlaySchema.extend({
    manifest: z
      .strictObject({
        name: z.string().optional(),
        summary: z.string().optional(),
        pluginPitch: pluginPitchSchema.optional(),
      })
      .optional(),
    lore: z.string().optional(),
  });
export type WorldPublicLocaleOverlay = z.infer<
  typeof worldPublicLocaleOverlaySchema
>;
export type WorldHiddenLocaleOverlay = z.infer<
  typeof worldHiddenLocaleOverlaySchema
>;

export const worldPublicContentSchema = z.strictObject({
  lore: z.string(),
  records: z.array(
    worldContentRecordSchema.safeExtend({ visibility: z.literal("public") }),
  ),
  assets: z.array(worldAssetEntrySchema),
  localeOverlays: z.record(localeCodeSchema, worldPublicLocaleOverlaySchema),
});
export const worldNarratorContentSchema = z.strictObject({
  lore: z.string().optional(),
  localeOverlays: z.record(localeCodeSchema, z.string()),
});
export const worldHiddenContentSchema = z.strictObject({
  records: z.array(
    worldContentRecordSchema.safeExtend({ visibility: z.literal("hidden") }),
  ),
  localeOverlays: z.record(localeCodeSchema, worldHiddenLocaleOverlaySchema),
});
export type WorldPublicContent = z.infer<typeof worldPublicContentSchema>;
export type WorldNarratorContent = z.infer<typeof worldNarratorContentSchema>;
export type WorldHiddenContent = z.infer<typeof worldHiddenContentSchema>;

export const worldRevisionPayloadSchema = z
  .strictObject({
    publicContent: worldPublicContentSchema,
    narratorContent: worldNarratorContentSchema,
    hiddenContent: worldHiddenContentSchema,
  })
  .superRefine(({ publicContent, hiddenContent }, ctx) => {
    const identities = new Map<string, string>();
    const domains = Object.entries({ publicContent, hiddenContent });
    for (const [domain, content] of domains) {
      content.records.forEach(({ contract, key }, index) => {
        const identity = contract + "/" + key;
        if (identities.has(identity))
          ctx.addIssue({
            code: "custom",
            path: [domain, "records", index, "key"],
            message: "Duplicate contract and record key",
          });
        identities.set(identity, domain);
      });
    }
    // A public translation must not attach to a hidden or nonexistent record.
    for (const [domain, content] of domains) {
      for (const [locale, overlay] of Object.entries(content.localeOverlays)) {
        const path = [domain, "localeOverlays", locale];
        if (overlay.locale !== locale)
          ctx.addIssue({
            code: "custom",
            path: [...path, "locale"],
            message: "Overlay locale must match its key",
          });
        for (const [contract, records] of Object.entries(overlay.records ?? {}))
          for (const key of Object.keys(records))
            if (identities.get(contract + "/" + key) !== domain)
              ctx.addIssue({
                code: "custom",
                path: [...path, "records", contract, key],
                message:
                  "Overlay must name a record in the same visibility domain",
              });
      }
    }
  });
const id = z.string().min(1);
const timestamp = id.refine(
  (value) => Number.isFinite(Date.parse(value)),
  "Invalid timestamp",
);
export const worldRevisionRecordSchema = worldRevisionPayloadSchema.safeExtend({
  id,
  worldId: id,
  schemaVersion: z.literal(WORLD_CONTENT_SCHEMA_VERSION),
  contentDigest: id,
  defaultLocale: localeCodeSchema,
  availableLocales: z.array(localeCodeSchema).min(1),
  manifest: worldManifestSchema,
  createdAt: timestamp,
});
export type WorldRevisionPayload = z.infer<typeof worldRevisionPayloadSchema>;
export type WorldRevisionRecord = z.infer<typeof worldRevisionRecordSchema>;

const receiver = {
  pluginId: pluginIdSchema,
  namespace: pluginDataNamespaceSchema,
  contract: contractIdSchema,
};
export const sessionReceiverBindingSchema = z.strictObject({
  ...receiver,
  visibility: worldContentVisibilitySchema,
  readMode: worldContentReadModeSchema,
  boundAt: timestamp,
});
export const sessionWorldBindingRecordSchema = z.strictObject({
  sessionId: id,
  worldId: id,
  worldRevisionId: id,
  locale: localeCodeSchema,
  receiverBindings: z.array(sessionReceiverBindingSchema),
  dimensionProviderPluginId: pluginIdSchema.optional(),
  loreOverride: z.string().optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const sessionSeedCompletionRecordSchema = z.strictObject({
  sessionId: id,
  ...receiver,
  worldRevisionId: id,
  seededAt: timestamp,
});
export type SessionReceiverBinding = z.infer<
  typeof sessionReceiverBindingSchema
>;
export type SessionWorldBindingRecord = z.infer<
  typeof sessionWorldBindingRecordSchema
>;
export type SessionSeedCompletionRecord = z.infer<
  typeof sessionSeedCompletionRecordSchema
>;

export const worldConditionDefinitionSchema = z.strictObject({
  description: i18nTextSchema.optional(),
  condition: z
    .record(z.string(), jsonValue)
    .refine((value) => Object.keys(value).length > 0),
});
export type WorldConditionDefinition = z.infer<
  typeof worldConditionDefinitionSchema
>;

export const trialForkRequestSchema = z.strictObject({
  fromSnapshotId: id,
  saveName: saveNameSchema.optional(),
  targetWorldRevisionId: id.optional(),
  dryRun: z.boolean().optional(),
});
export const trialForkCheckResultSchema = z.strictObject({
  eligible: z.boolean(),
  targetWorldRevisionId: id,
  issues: z.array(
    z.strictObject({ code: id, message: id, path: z.string().optional() }),
  ),
});
export type TrialForkRequest = z.infer<typeof trialForkRequestSchema>;
export type TrialForkCheckResult = z.infer<typeof trialForkCheckResultSchema>;
