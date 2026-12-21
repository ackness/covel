import {
  characterSchemaRecordSchema,
  compareText,
  i18nTextSchema,
  worldDimensionsSchema,
} from "@covel/shared";
import { z } from "zod";
import {
  worldRevisionDigest,
  worldRevisionRecordSchema,
  sessionWorldBindingRecordSchema,
} from "@covel/shared/world-content";
import {
  checkpointRecordArrays,
  jsonObject,
  nonEmptyString,
  timestamp,
} from "./checkpoint-record-schemas.js";
import {
  checkpointLifecycleArrays,
  session,
  snapshotRecordArrays,
} from "./checkpoint-lifecycle-schemas.js";

const recordArrays = {
  ...checkpointRecordArrays,
  ...checkpointLifecycleArrays,
};
/** Validate every durable record before any checkpoint transaction starts. */
export const checkpointDomainsSchema = z
  .object({
    session,
    world: z
      .looseObject({
        id: nonEmptyString,
        currentRevisionId: nonEmptyString.optional(),
        name: i18nTextSchema,
        description: i18nTextSchema,
        lore: i18nTextSchema.optional(),
        tags: z.array(z.string()).optional(),
        locale: z.string().optional(),
        dimensions: worldDimensionsSchema.optional(),
        metadata: jsonObject.optional(),
        createdAt: timestamp,
        updatedAt: timestamp.optional(),
      })
      .nullable(),
    worldRevision: worldRevisionRecordSchema.nullable(),
    worldBinding: sessionWorldBindingRecordSchema.nullable(),
    ...recordArrays,
    characterSchema: characterSchemaRecordSchema.nullable(),
  })
  .superRefine((checkpoint, context) => {
    const sessionId = checkpoint.session.id;
    const messageIds = new Set<string>();
    checkpoint.messages.forEach((message, index) => {
      if (messageIds.has(message.id)) {
        context.addIssue({
          code: "custom",
          path: ["messages", index, "id"],
          message: "must be unique within checkpoint.messages",
        });
      }
      messageIds.add(message.id);
    });
    const validateOwnership = (
      records: readonly { readonly sessionId: string }[],
      path: (string | number)[],
    ): void => {
      records.forEach((record, index) => {
        if (record.sessionId !== sessionId) {
          context.addIssue({
            code: "custom",
            path: [...path, index, "sessionId"],
            message: "must match checkpoint.sessionId",
          });
        }
      });
    };

    if (
      checkpoint.world &&
      checkpoint.world.id !== checkpoint.session.worldId
    ) {
      context.addIssue({
        code: "custom",
        path: ["world", "id"],
        message: "must match session.worldId",
      });
    }
    const { worldBinding: binding, worldRevision: revision } = checkpoint;
    if (revision) {
      if (revision.manifest.defaultLocale !== revision.defaultLocale) {
        context.addIssue({
          code: "custom",
          path: ["worldRevision", "defaultLocale"],
          message: "must match worldRevision.manifest.defaultLocale",
        });
      }
      if (
        revision.manifest.id !== undefined &&
        revision.manifest.id !== revision.worldId
      ) {
        context.addIssue({
          code: "custom",
          path: ["worldRevision", "manifest", "id"],
          message: "must match worldRevision.worldId",
        });
      }
      const overlays = new Set(
        [
          revision.publicContent,
          revision.narratorContent,
          revision.hiddenContent,
        ].flatMap((content) => Object.keys(content.localeOverlays)),
      );
      if (overlays.has(revision.defaultLocale)) {
        context.addIssue({
          code: "custom",
          path: ["worldRevision", "defaultLocale"],
          message: "cannot appear as a locale overlay",
        });
      }
      const expectedLocales = [
        revision.defaultLocale,
        ...[...overlays].sort(compareText),
      ];
      if (
        revision.availableLocales.length !== expectedLocales.length ||
        revision.availableLocales.some(
          (locale, index) => locale !== expectedLocales[index],
        )
      ) {
        context.addIssue({
          code: "custom",
          path: ["worldRevision", "availableLocales"],
          message: "must match [defaultLocale, ...sortedOverlayLocales]",
        });
      }
      const expectedDigest = worldRevisionDigest({
        schemaVersion: revision.schemaVersion,
        manifest: revision.manifest,
        publicContent: revision.publicContent,
        narratorContent: revision.narratorContent,
        hiddenContent: revision.hiddenContent,
      });
      if (revision.contentDigest !== expectedDigest.contentDigest) {
        context.addIssue({
          code: "custom",
          path: ["worldRevision", "contentDigest"],
          message: "must match computed world revision digest",
        });
      }
      if (revision.id !== expectedDigest.id) {
        context.addIssue({
          code: "custom",
          path: ["worldRevision", "id"],
          message: "must match computed world revision id",
        });
      }
    }
    if (
      binding?.worldRevisionId !== revision?.id ||
      binding?.worldId !== revision?.worldId
    )
      context.addIssue({
        code: "custom",
        path: ["worldRevision"],
        message: "must match the bound world revision",
      });
    if (binding) {
      if (
        binding.sessionId !== sessionId ||
        binding.worldId !== checkpoint.session.worldId ||
        binding.locale !== checkpoint.session.locale ||
        !revision?.availableLocales.includes(binding.locale)
      ) {
        context.addIssue({
          code: "custom",
          path: ["worldBinding"],
          message: "must match the session, world and locale",
        });
      }
      if (checkpoint.world && checkpoint.world.id !== binding.worldId) {
        context.addIssue({
          code: "custom",
          path: ["world", "id"],
          message: "must match worldBinding.worldId",
        });
      }
    } else if (checkpoint.seedCompletions.length > 0) {
      context.addIssue({
        code: "custom",
        path: ["seedCompletions"],
        message: "cannot exist without a worldBinding",
      });
    }
    for (const key of Object.keys(
      recordArrays,
    ) as (keyof typeof recordArrays)[]) {
      validateOwnership(checkpoint[key], [key]);
    }
    if (
      checkpoint.characterSchema &&
      checkpoint.characterSchema.sessionId !== sessionId
    ) {
      context.addIssue({
        code: "custom",
        path: ["characterSchema", "sessionId"],
        message: "must match checkpoint.sessionId",
      });
    }
    checkpoint.snapshots.forEach((snapshot, index) => {
      if (
        snapshot.payload.characterSchema &&
        snapshot.payload.characterSchema.sessionId !== sessionId
      ) {
        context.addIssue({
          code: "custom",
          path: ["snapshots", index, "payload", "characterSchema", "sessionId"],
          message: "must match checkpoint.sessionId",
        });
      }
      if (
        snapshot.payload.worldBinding &&
        snapshot.payload.worldBinding.sessionId !== sessionId
      ) {
        context.addIssue({
          code: "custom",
          path: ["snapshots", index, "payload", "worldBinding", "sessionId"],
          message: "must match checkpoint.sessionId",
        });
      }
      if (snapshot.payload.seedCompletions) {
        validateOwnership(snapshot.payload.seedCompletions, [
          "snapshots",
          index,
          "payload",
          "seedCompletions",
        ]);
        if (
          !snapshot.payload.worldBinding &&
          snapshot.payload.seedCompletions.length > 0
        ) {
          context.addIssue({
            code: "custom",
            path: ["snapshots", index, "payload", "seedCompletions"],
            message: "cannot exist without a worldBinding",
          });
        }
      }
      for (const key of Object.keys(
        snapshotRecordArrays,
      ) as (keyof typeof snapshotRecordArrays)[]) {
        validateOwnership(snapshot.payload[key] ?? [], [
          "snapshots",
          index,
          "payload",
          key,
        ]);
      }
    });
  });
