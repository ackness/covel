import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { recordGeneratedWorldFiles, writeWorldPackage } from "@covel/create";
import { loadWorldForPublication } from "../world-seed-loader.js";
import type { Publication } from "./v2-publisher.js";
import type {
  GeneratedWorld,
  WorldGenerationDataContract,
} from "@covel/create";
import { describeAuthoringSurface } from "../authoring/describe.js";
import { resolveWorldContractSchema } from "./schema-registry.js";
import type { PluginCatalogue } from "./validate-world-package.js";
import { DIMENSION_CONTRACT, worldManifestSchema } from "@covel/shared";
import {
  worldPublicContentSchema,
  type WorldPublicContent,
  type WorldRevisionRecord,
} from "@covel/shared/world-content";
import { CHARACTERS, LOREBOOK } from "./v2-resolver.js";
import { buildPublication } from "./v2-publisher.js";
export async function worldGenerationDataContracts(
  registry: PluginCatalogue | undefined,
  onWarning?: (message: string) => void,
  current?: WorldPublicContent,
): Promise<readonly WorldGenerationDataContract[]> {
  if (!registry) return [];
  const surface = await describeAuthoringSurface(registry);
  for (const issue of surface.diagnostics ?? []) onWarning?.(issue.message);
  const records = current?.records ?? [];
  const result: WorldGenerationDataContract[] = [];
  for (const item of surface.contracts) {
    if (
      item.visibility !== "public" ||
      result.some((r) => r.contract === item.contract) ||
      (!item.generate && !records.some((r) => r.contract === item.contract))
    )
      continue;
    const ref = await resolveWorldContractSchema(item.contract, { registry });
    if (!ref || "level" in ref) {
      onWarning?.("Unresolved schema for " + item.contract);
      continue;
    }
    result.push({
      contract: item.contract,
      schema: ref.validate.schema as Record<string, unknown>,
      validate: (value) => Boolean(ref.validate(value)),
      title: item.title,
      hint: item.hint,
      example: item.example,
      pluginId: item.pluginId,
      lorebook: item.lorebook,
    });
  }
  return result;
}

/** The generator edits only its own public lists and declared public contracts. */
export async function publishGeneratedWorld(
  world: GeneratedWorld,
  registry: PluginCatalogue | undefined,
  contracts: readonly WorldGenerationDataContract[],
  prior?: WorldRevisionRecord,
) {
  const { characters, lorebook, rules, dimensions, contractData } =
    world.packageContent;
  const editable = new Set([
    CHARACTERS,
    LOREBOOK,
    DIMENSION_CONTRACT,
    ...contracts.map((item) => item.contract),
  ]);
  const records = [
    ...Object.entries(dimensions ?? {}).map(([key, value]) => ({
      contract: DIMENSION_CONTRACT,
      key,
      value,
    })),
    ...characters.map((value) => ({
      contract: CHARACTERS,
      key: value.id,
      value,
    })),
    ...[...lorebook, ...rules].map((value) => ({
      contract: LOREBOOK,
      key: value.id,
      value,
    })),
    ...(contractData ?? []).map(({ contract, key, value, visibility }) => {
      if (
        visibility === "hidden" ||
        !contracts.some((item) => item.contract === contract)
      )
        throw new Error("Cannot generate a private or undeclared contract");
      return { contract, key, value };
    }),
  ];
  const publicContent = worldPublicContentSchema.parse({
    lore: world.lore,
    assets: prior?.publicContent.assets ?? [],
    localeOverlays: {},
    records: [
      ...records.map((item, order) => ({
        ...item,
        order,
        visibility: "public",
      })),
      ...(prior?.publicContent.records.filter(
        (item) => !editable.has(item.contract),
      ) ?? []),
    ],
  });
  return buildPublication(
    {
      manifest: worldManifestSchema.parse(world.manifest),
      publicContent,
      hiddenContent: prior?.hiddenContent ?? {
        records: [],
        localeOverlays: {},
      },
      narratorContent: prior?.narratorContent ?? { localeOverlays: {} },
    },
    registry,
  );
}

/** Use the same public records for disk and store-only creation. The writer owns
 * the marker, directory swap and recovery if the database commit fails. */
export async function writeGeneratedWorld(
  directory: string,
  world: GeneratedWorld,
  options: {
    registry?: PluginCatalogue;
    contracts?: readonly WorldGenerationDataContract[];
    prior?: WorldRevisionRecord;
    replace?: boolean;
    signal?: AbortSignal;
    storage?: Record<string, unknown>;
    commit?: (publication: Publication) => Promise<void>;
  } = {},
) {
  const { registry, prior, contracts = [] } = options;
  const { revision } = await publishGeneratedWorld(
    world,
    registry,
    contracts,
    prior,
  );
  let publication!: Publication;
  await writeWorldPackage(
    directory,
    { ...world, packageContent: { characters: [], lorebook: [], rules: [] } },
    {
      replace: options.replace,
      beforePublish: async (staging) => {
        const files: string[] = [];
        async function write(file: string, text: string) {
          const target = path.join(staging, file);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, text);
          files.push(file);
        }
        const { publicContent, hiddenContent, narratorContent } = revision;
        if (publicContent.records.length)
          await write(
            "content/records.json",
            JSON.stringify(publicContent.records, null, 2),
          );
        if (hiddenContent.records.length)
          await write(
            "hidden/records.json",
            JSON.stringify(hiddenContent.records, null, 2),
          );
        if (narratorContent.lore !== undefined)
          await write("narrator.md", narratorContent.lore);
        for (const [locale, text] of Object.entries(
          narratorContent.localeOverlays,
        ))
          await write("locales/" + locale + "/narrator.md", text);
        for (const [locale, overlay] of Object.entries(
          hiddenContent.localeOverlays,
        )) {
          const records = Object.entries(overlay.records ?? {}).flatMap(
            ([contract, group]) =>
              Object.entries(group).map(([key, value]) => ({
                contract,
                key,
                value,
              })),
          );
          if (records.length)
            await write(
              "locales/" + locale + "/hidden/records.json",
              JSON.stringify(records, null, 2),
            );
        }
        if (files.length) await recordGeneratedWorldFiles(staging, files);
        publication = await loadWorldForPublication(staging, {
          registry,
          source: "generated-file",
          storage: options.storage,
        });
        options.signal?.throwIfAborted();
      },
      afterPublish: async () => {
        await options.commit?.(publication);
      },
    },
  );
  return publication;
}
