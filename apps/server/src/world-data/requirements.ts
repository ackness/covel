import { DIMENSION_CONTRACT, resolveI18nText } from "@covel/shared";
import type { WorldRecord, DataStore, WorldRevisionRecord } from "@covel/store";
import { WorldDataImportError, type WorldDataDiagnostic } from "./types.js";
import { resolveWorldRoot } from "./session-import/utils.js";
import { readWorldPackage } from "./v2-reader.js";
import { buildPublication, currentRevision } from "./v2-publisher.js";
import { contentRecords, kernelContracts, receivers } from "./v2-resolver.js";
import type { PluginCatalogue } from "./validate-world-package.js";
export { worldDataRequirementNotices } from "./notices.js";

export interface WorldDataRequirements {
  requiredContracts: string[];
  requiredDataContracts: string[];
  sources: {
    sourceId: string;
    contracts: string[];
    hidden: boolean;
    publicLabel?: string;
  }[];
  diagnostics: WorldDataDiagnostic[];
  revision?: WorldRevisionRecord;
}

export async function inventoryWorldData(options: {
  store?: DataStore;
  world?: WorldRecord | null;
  worldRoot?: string;
  worldId: string;
  worldsDirs?: readonly string[];
  registry?: PluginCatalogue;
  locale?: string;
  revision?: WorldRevisionRecord | null;
  covelHome?: string;
}): Promise<WorldDataRequirements> {
  const { world, store, registry } = options;
  let revision = options.revision ?? undefined;
  try {
    if (!revision && store && world?.currentRevisionId)
      revision =
        (await store.getWorldRevision(world.currentRevisionId)) ?? undefined;
    if (!revision) {
      const root =
        options.worldRoot ??
        (options.worldsDirs &&
          (await resolveWorldRoot(options.worldId, options.worldsDirs)));
      if (
        root &&
        (!world ||
          world.currentRevisionId ||
          world.metadata?.source === "file" ||
          world.metadata?.source === "generated-file")
      )
        revision = (
          await buildPublication(await readWorldPackage(root), registry)
        ).revision;
      else if (store && world)
        revision = await currentRevision(store, world, registry);
    }
    if (
      revision &&
      (revision.worldId !== options.worldId ||
        (!options.revision &&
          world?.currentRevisionId &&
          world.currentRevisionId !== revision.id))
    )
      throw new Error("Revision mismatch");
  } catch {
    throw new WorldDataImportError("Invalid world revision");
  }
  const records = revision ? contentRecords(revision) : [];
  const declared = receivers(registry);
  const requiredDataContracts = [
    ...new Set(
      records.map((r) => r.contract).filter((c) => !kernelContracts.has(c)),
    ),
  ];
  return {
    revision,
    requiredDataContracts,
    requiredContracts: records.some((r) => r.contract === DIMENSION_CONTRACT)
      ? [DIMENSION_CONTRACT]
      : [],
    diagnostics: [],
    sources: requiredDataContracts.map((contract) => {
      const hidden = records.some(
        (r) => r.contract === contract && r.visibility === "hidden",
      );
      const title = declared.find(
        (r) => r.contract === contract && r.visibility === "public",
      )?.declaration.authoring?.title;
      return {
        sourceId: contract,
        contracts: [contract],
        hidden,
        publicLabel:
          !hidden && title ? resolveI18nText(title, options.locale) : undefined,
      };
    }),
  };
}
