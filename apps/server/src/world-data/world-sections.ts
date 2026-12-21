import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { WorldSections } from "@covel/create";
import {
  DEFAULT_LOCALE,
  WORLD_PACKAGE_INFO_KEY,
  packageInfoOf,
  pluginPitchSchema,
  resolveI18nText,
  resolveWorldDimensionsLocale,
  validateWorldManifest,
  type WorldDimensions,
} from "@covel/shared";
import type { WorldRecord } from "@covel/store";
import type { WorldPublicContent } from "@covel/shared/world-content";
import { CHARACTERS, LOREBOOK } from "./v2-resolver.js";
/**
 * A world as the three sections the world generator writes, so that a
 * revision can start from what the world is now.
 *
 * Only explicitly editable public records may enter a model request.
 */

type Entry = Record<string, unknown>;

function isEntry(value: unknown): value is Entry {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface PackageContent {
  characters: Entry[];
  lorebook: Entry[];
  rules: Entry[];
  contractData: Entry[];
}

/** The generator marks each lorebook entry with the list it came from. */
function addLorebook(content: PackageContent, entries: readonly unknown[]) {
  for (const entry of entries) {
    if (!isEntry(entry)) continue;
    const kind = isEntry(entry.extra) ? entry.extra.sourceKind : undefined;
    (kind === "rule" ? content.rules : content.lorebook).push(entry);
  }
}

function packageLists(
  publicContent: WorldPublicContent | undefined,
  contracts: readonly string[],
): PackageContent {
  const content: PackageContent = {
    characters: [],
    lorebook: [],
    rules: [],
    contractData: [],
  };
  for (const { contract, key, value } of publicContent?.records ?? []) {
    if (!isEntry(value)) continue;
    if (contract === CHARACTERS) content.characters.push({ ...value, id: key });
    else if (contract === LOREBOOK)
      addLorebook(content, [{ ...value, id: key }]);
    else if (contracts.includes(contract))
      content.contractData.push({ contract, key, value });
  }
  return content;
}

/** Strict `world.yaml` of the record, in one language. */
function manifestOf(record: WorldRecord): Entry {
  const metadata = record.metadata ?? {};
  const locale = record.locale ?? DEFAULT_LOCALE;
  const pitch = pluginPitchSchema.safeParse(metadata.pluginPitch);
  const storedInfo = metadata[WORLD_PACKAGE_INFO_KEY];
  const packageInfo = isEntry(storedInfo)
    ? packageInfoOf(storedInfo)
    : undefined;
  const keep = (key: string) =>
    metadata[key] === undefined || metadata[key] === null
      ? {}
      : { [key]: metadata[key] };
  return {
    id: record.id,
    name: record.name,
    summary: record.description,
    defaultLocale: locale,
    ...packageInfo,
    ...(record.tags?.length ? { tags: record.tags } : {}),
    ...keep("plugins"),
    ...(pitch.success
      ? {
          pluginPitch: Object.fromEntries(
            Object.entries(pitch.data).map(([key, text]) => [
              key,
              resolveI18nText(text, locale),
            ]),
          ),
        }
      : {}),
    ...keep("pluginSettings"),
    ...keep("characterSchema"),
    ...keep("defaultViewMode"),
    ...keep("themeMusic"),
    ...keep("cover"),
    ...keep("accentColor"),
  };
}

/**
 * The manifest of a package: `world.yaml` as its author wrote it, so that
 * fields the record does not keep (`version`) survive a revision. The data
 * stays in the package section. A revision replaces the package, and its locale files with
 * it, so the revised world has its own language only.
 */
async function manifestOfPackage(
  record: WorldRecord,
  worldRoot: string,
): Promise<Entry> {
  const fromRecord = manifestOf(record);
  let written: unknown;
  try {
    written = parseYaml(
      await readFile(path.join(worldRoot, "world.yaml"), "utf-8"),
    );
  } catch {
    return fromRecord;
  }
  if (!isEntry(written)) return fromRecord;
  const validation = validateWorldManifest(written, {
    ignoreUnknownRootFields: true,
  });
  if (!validation.valid) return fromRecord;
  const {
    plugins: _plugins,
    pluginPitch: _pluginPitch,
    ...manifest
  } = validation.data as Entry;
  return {
    // A package that writes no `id` is named by its directory.
    id: record.id,
    ...manifest,
    // Selection is editable record data, including an author's removal.
    ...(fromRecord.plugins !== undefined
      ? { plugins: fromRecord.plugins }
      : {}),
    ...(fromRecord.pluginPitch !== undefined
      ? { pluginPitch: fromRecord.pluginPitch }
      : {}),
  };
}

/**
 * The manifest of a revised world, in the world's own language only. The
 * model is given one edition, and a revision writes no locale files.
 */
export function ownEditionManifest<T extends Record<string, unknown>>(
  manifest: T,
  locale: string,
): T {
  return { ...manifest, defaultLocale: locale };
}

export async function worldSectionsOf(
  record: WorldRecord,
  /** The package directory, for a world that has one. */
  worldRoot?: string,
  publicContent?: WorldPublicContent,
  contracts: readonly string[] = [],
): Promise<WorldSections> {
  const content = packageLists(publicContent, contracts);
  const manifest = worldRoot
    ? await manifestOfPackage(record, worldRoot)
    : manifestOf(record);
  const filled = Object.fromEntries(
    Object.entries(content).filter(([, items]) => items.length > 0),
  );
  const dimensions = (record.dimensions ?? record.metadata?.dimensions) as
    WorldDimensions | undefined;
  if (dimensions !== undefined)
    filled.dimensions = resolveWorldDimensionsLocale(
      dimensions,
      record.locale ?? DEFAULT_LOCALE,
    );
  return {
    yaml: stringifyYaml(manifest, { lineWidth: 0 }),
    lore: record.lore ?? "",
    ...(Object.keys(filled).length
      ? { packageYaml: stringifyYaml(filled, { lineWidth: 0 }) }
      : {}),
  };
}
