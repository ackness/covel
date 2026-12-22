import {
  DEFAULT_LOCALE,
  playerVisibleLore,
  DIMENSION_CONTRACT,
  WORLD_EDITIONS_KEY,
  WORLD_LOCALIZED_TEXT_KEY,
  resolveI18nText,
  worldManifestSchema,
  compareText,
} from "@covel/shared";
import {
  worldRevisionDigest,
  worldRevisionRecordSchema,
  worldRevisionPayloadSchema,
  type WorldRevisionPayload,
  type WorldRevisionRecord,
} from "@covel/shared/world-content";
import type { DataStore, WorldRecord } from "@covel/store";
import { canonicalJson } from "./digest.js";
import { resolveRevision } from "./v2-resolver.js";
import { WorldDataImportError, type WorldDataDiagnostic } from "./types.js";
import type { PluginCatalogue } from "./validate-world-package.js";
import { worldRecordFromManifest } from "./world-record.js";

export interface Publication {
  record: WorldRecord;
  revision: WorldRevisionRecord;
  diagnostics: WorldDataDiagnostic[];
}
export async function buildPublication(
  input: WorldRevisionPayload & { manifest: WorldRevisionRecord["manifest"] },
  registry?: PluginCatalogue,
): Promise<Publication> {
  const manifest = worldManifestSchema.parse(input.manifest);
  const { id: worldId, defaultLocale } = manifest;
  const { publicContent, narratorContent, hiddenContent } =
    worldRevisionPayloadSchema.parse({
      publicContent: input.publicContent,
      narratorContent: input.narratorContent,
      hiddenContent: input.hiddenContent,
    });
  for (const { lore } of [
    publicContent,
    ...Object.values(publicContent.localeOverlays),
  ]) {
    if (lore && playerVisibleLore(lore) !== lore)
      throw new WorldDataImportError("Move narrator-only prose to narrator.md");
  }
  const payload = {
    schemaVersion: 2 as const,
    manifest,
    publicContent,
    narratorContent,
    hiddenContent,
  };
  const overlays = new Set(
    [publicContent, narratorContent, hiddenContent].flatMap((content) =>
      Object.keys(content.localeOverlays),
    ),
  );
  if (overlays.has(defaultLocale))
    throw new WorldDataImportError("Default locale cannot be an overlay");
  const availableLocales = [defaultLocale, ...[...overlays].sort(compareText)];
  const revision = worldRevisionRecordSchema.parse({
    ...payload,
    worldId,
    defaultLocale,
    availableLocales,
    ...worldRevisionDigest(payload),
    createdAt: new Date().toISOString(),
  });
  const { dimensions, diagnostics } = await resolveRevision(
    revision,
    defaultLocale,
    registry,
  );
  const text: Record<string, Record<string, string>> = {};
  for (const locale of availableLocales) {
    const overlay = publicContent.localeOverlays[locale];
    if (locale !== defaultLocale)
      await resolveRevision(revision, locale, registry);
    for (const [field, value] of Object.entries({
      name: overlay?.manifest?.name ?? resolveI18nText(manifest.name, locale),
      description:
        overlay?.manifest?.summary ?? resolveI18nText(manifest.summary, locale),
      lore: overlay?.lore ?? publicContent.lore,
    })) {
      if (value !== undefined) (text[field] ??= {})[locale] = value;
    }
  }
  const pitch = { ...manifest.pluginPitch };
  for (const [locale, overlay] of Object.entries(
    publicContent.localeOverlays,
  )) {
    for (const [k, v] of Object.entries(overlay.manifest?.pluginPitch ?? {})) {
      const key = k as keyof typeof pitch;
      const original = pitch[key];
      if (!original || typeof v !== "string")
        throw new WorldDataImportError("Invalid pluginPitch overlay");
      pitch[key] = {
        ...(typeof original === "string"
          ? { [defaultLocale]: original }
          : original),
        [locale]: v,
      };
    }
  }
  const base = worldRecordFromManifest(
    { ...manifest, pluginPitch: manifest.pluginPitch ? pitch : undefined },
    publicContent.lore,
    {
      ...(availableLocales.length > 1
        ? {
            [WORLD_EDITIONS_KEY]: availableLocales,
            [WORLD_LOCALIZED_TEXT_KEY]: text,
          }
        : {}),
      ...(Object.keys(dimensions).length ? { dimensions } : {}),
    },
    revision.createdAt,
  );
  return {
    record: {
      ...base,
      currentRevisionId: revision.id,
      dimensions: Object.keys(dimensions).length ? dimensions : undefined,
    },
    revision,
    diagnostics,
  };
}
export async function savePublication(
  store: DataStore,
  { record, revision }: Publication,
  create = false,
) {
  return store.withTransaction(async (tx) => {
    if (create && !(await tx.createWorld(record))) return false;
    await tx.saveWorldRevision(revision);
    if (!create) await tx.upsertWorld(record);
    return true;
  });
}
export async function editedPublication(
  world: WorldRecord,
  prior?: WorldRevisionRecord | null,
  registry?: PluginCatalogue,
  patch: Partial<WorldRevisionPayload> = {},
) {
  const metadata = publicWorldMetadata(world);
  const manifest = worldManifestSchema.parse({
    ...prior?.manifest,
    ...Object.fromEntries(
      [
        "plugins",
        "pluginPitch",
        "pluginSettings",
        "characterSchema",
        "defaultViewMode",
        "themeMusic",
        "cover",
        "accentColor",
      ]
        .filter((key) => Object.hasOwn(metadata, key))
        .map((key) => [key, metadata[key] ?? undefined]),
    ),
    id: world.id,
    name: world.name,
    summary: world.description ?? "",
    defaultLocale: world.locale ?? DEFAULT_LOCALE,
    tags: world.tags,
  });
  const publicContent = structuredClone(
    patch.publicContent ??
      prior?.publicContent ?? {
        lore: "",
        records: [],
        assets: [],
        localeOverlays: {},
      },
  );
  // Only a package scan can attest the bytes behind a media digest.
  if (
    patch.publicContent?.assets.some(
      (asset) =>
        !prior?.publicContent.assets.some(
          (original) =>
            original.path === asset.path &&
            original.sha256 === asset.sha256 &&
            original.size === asset.size,
        ),
    )
  )
    throw new WorldDataImportError("Unverified asset");

  if (!patch.publicContent) {
    publicContent.lore = world.lore ?? "";
    const dimensions = world.dimensions ?? metadata.dimensions ?? {};
    const old =
      prior &&
      (await resolveRevision(prior, prior.defaultLocale, registry)).dimensions;
    if (canonicalJson(old) !== canonicalJson(dimensions)) {
      const remaining = new Map(Object.entries(dimensions));
      publicContent.records = publicContent.records.filter((record) => {
        if (record.contract !== DIMENSION_CONTRACT) return true;
        const value = remaining.get(record.key);
        if (!value) return false;
        remaining.delete(record.key);
        if (canonicalJson(old?.[record.key]) !== canonicalJson(value))
          record.value = value;
        return true;
      });
      for (const [key, value] of remaining)
        publicContent.records.push({
          contract: DIMENSION_CONTRACT,
          key,
          value,
          visibility: "public",
        });
      for (const overlay of Object.values(publicContent.localeOverlays)) {
        const group = overlay.records?.[DIMENSION_CONTRACT];
        if (group)
          for (const key of Object.keys(group))
            if (!Object.hasOwn(dimensions, key)) delete group[key];
      }
    }
  }
  const publication = await buildPublication(
    {
      manifest,
      publicContent,
      narratorContent: patch.narratorContent ??
        prior?.narratorContent ?? { localeOverlays: {} },
      hiddenContent: patch.hiddenContent ??
        prior?.hiddenContent ?? { records: [], localeOverlays: {} },
    },
    registry,
  );
  const { record } = publication;
  if (patch.publicContent && !record.dimensions) delete metadata.dimensions;
  for (const key of [WORLD_EDITIONS_KEY, WORLD_LOCALIZED_TEXT_KEY])
    if (prior && !record.metadata?.[key]) delete metadata[key];

  return {
    ...publication,
    record: {
      ...world,
      locale: record.locale,
      currentRevisionId: record.currentRevisionId,
      lore: publicContent.lore,
      dimensions: record.dimensions,
      metadata: {
        ...metadata,
        ...Object.fromEntries(
          Object.entries(record.metadata ?? {}).filter(
            ([, v]) => v !== undefined,
          ),
        ),
      },
    },
  };
}

export async function currentRevision(
  store: DataStore,
  world: WorldRecord,
  registry?: PluginCatalogue,
) {
  if (!world.currentRevisionId)
    return (await editedPublication(world, null, registry)).revision;
  const revision = await store.getWorldRevision(world.currentRevisionId);
  if (!revision || revision.worldId !== world.id)
    throw new WorldDataImportError("Missing world revision");
  return revision;
}

export function publicWorldMetadata(world: WorldRecord) {
  const metadata = { ...world.metadata };
  for (const key of [
    "hiddenContent",
    "narratorContent",
    "narratorLore",
    "hiddenRecords",
    "publicContent",
    "contractData",
    "worldData",
    "worldDataPath",
    "embeddedCharacters",
    "embeddedLorebook",
  ])
    delete metadata[key];
  return metadata;
}
