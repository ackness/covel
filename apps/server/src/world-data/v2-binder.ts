import { randomUUID } from "node:crypto";
import {
  DIMENSION_DATA_NAMESPACE,
  DIMENSION_CONTRACT,
  characterSchemaSchema,
} from "@covel/shared";
import type {
  StoreTransaction,
  SessionWorldBindingRecord,
  SessionSeedCompletionRecord,
  WorldRevisionRecord,
  PluginDataRecord,
  LorebookEntryRecord,
} from "@covel/store";
import { receiverNamespace, datasetFailure } from "@covel/runtime";
import { capturePluginDatasetPolicy } from "../lib/plugin-dataset-policy.js";
import { isRecord } from "../lib/is-record.js";
import { characterRecordFromValue } from "./character-effects.js";
import {
  lorebookPosition,
  lorebookStrategy,
} from "./session-import/validation.js";
import { dimensionProvidersOf } from "./session-import/dimensions.js";
import {
  DimensionProviderConflictError,
  boundDimensionProviderConflict,
} from "./dimension-provider-conflict.js";
import {
  resolveRevision,
  CHARACTERS,
  LOREBOOK,
  type ResolvedRecord,
} from "./v2-resolver.js";
import { resolveAssets, galleryAsset, type AssetClaims } from "./v2-assets.js";
import type { PluginCatalogue } from "./validate-world-package.js";
import { WorldDataImportError } from "./types.js";

export async function planBinding(
  revision: WorldRevisionRecord,
  locale: string,
  registry: PluginCatalogue,
  active: readonly string[],
  previous?: SessionWorldBindingRecord | null,
) {
  const resolved = await resolveRevision(revision, locale, registry).catch(
    (error) => {
      throw new WorldDataImportError(
        error instanceof Error ? error.message : "Invalid world content",
      );
    },
  );
  const { records, diagnostics, dimensions } = resolved;
  const providers = dimensionProvidersOf(registry, active);
  if (providers.length > 1) throw new DimensionProviderConflictError(providers);
  const provider = providers[0],
    bound = previous?.dimensionProviderPluginId;
  if (bound && provider && bound !== provider)
    throw boundDimensionProviderConflict(bound, [provider]);
  const skippedDimensions = provider ? [] : Object.keys(dimensions);
  if (skippedDimensions.length)
    diagnostics.push({
      level: "warning",
      code: "dimension-provider-missing",
      message: "Dimensions have no active provider.",
    });
  const assets: AssetClaims = new Map();
  for (const entry of revision.publicContent.assets)
    if (
      galleryAsset(entry) ||
      [entry.path, entry.id].includes(revision.manifest.cover ?? "")
    )
      assets.set(entry.id, { entry });
  const policy = capturePluginDatasetPolicy(registry.getAll().values());
  const targets = [];
  const keys = new Set<string>();
  for (const receiver of resolved.receivers) {
    const { pluginId, contract, visibility, namespace, readMode, declaration } =
      receiver;
    if (!active.includes(pluginId)) continue;
    const items = records
      .filter((x) => x.contract === contract && x.visibility === visibility)
      .map((x) => structuredClone(x));
    if (!items.length) continue;
    const importable = items.filter((item) => !item.missing);
    for (const item of items) {
      const identity = JSON.stringify([pluginId, namespace, item.key]);
      if (keys.has(identity))
        throw new WorldDataImportError("Receiver key collision");
      keys.add(identity);
      if (readMode === "seed" && item.missing) continue;

      if (declaration.assets)
        resolveAssets(
          item.value,
          declaration.assets,
          revision.publicContent.assets,
          pluginId,
          assets,
        );
      const failure = datasetFailure(
        "world seed",
        policy(pluginId, namespace),
        readMode === "seed" ? ["set"] : [],
        { value: item.value },
      );
      if (failure)
        throw new WorldDataImportError(failure.error ?? "Invalid dataset");
    }
    targets.push({
      binding: { pluginId, namespace, contract, readMode, visibility },
      items: importable,
      lorebook: declaration.lorebook && importable.length > 0,
      seed: readMode === "seed" && importable.length > 0,
    });
  }
  return {
    receivers: resolved.receivers,
    revision,
    locale,
    provider,
    dimensions,
    records,
    targets,
    assets,
    diagnostics,
    skippedDimensions,
  };
}
export type BindingPlan = Awaited<ReturnType<typeof planBinding>>;

export async function bindWorld(
  tx: StoreTransaction,
  sessionId: string,
  plan: BindingPlan,
  now: string,
  loreOverride?: string,
) {
  const { revision, locale, targets, provider, dimensions, records } = plan;
  const previous = await tx.getSessionWorldBinding(sessionId);
  if (previous && previous.worldRevisionId !== revision.id)
    throw new WorldDataImportError("World binding changed");
  if (!previous) await tx.saveWorldRevision(revision);
  const receiverBindings = [...(previous?.receiverBindings ?? [])];
  const completions = await tx.listSessionSeedCompletions(sessionId);
  const markers: SessionSeedCompletionRecord[] = [];
  const seed = (pluginId: string, contract: string, namespace: string) => {
    if (
      [...completions, ...markers].some(
        (m) =>
          m.pluginId === pluginId &&
          m.contract === contract &&
          m.namespace === namespace,
      )
    )
      return false;
    markers.push({
      sessionId,
      pluginId,
      contract,
      namespace,
      worldRevisionId: revision.id,
      seededAt: now,
    });
    return true;
  };
  const pluginData: PluginDataRecord[] = [],
    lore: LorebookEntryRecord[] = [];
  const addData = (
    pluginId: string,
    namespace: string,
    key: string,
    value: unknown,
  ) =>
    pluginData.push({
      id: randomUUID(),
      sessionId,
      pluginId,
      namespace,
      key,
      value,
      createdAt: now,
      updatedAt: now,
    });
  const addLore = (item: ResolvedRecord, id: string) => {
    const v = isRecord(item.value) ? item.value : { content: item.value };
    const extra = isRecord(v.extra) ? v.extra : {};
    if (typeof v.content !== "string")
      throw new WorldDataImportError("Invalid lorebook content");
    lore.push({
      id,
      sessionId,
      owner: { kind: "world" },
      keys: Array.isArray(v.keys) ? v.keys : [],
      content: v.content,
      strategy: lorebookStrategy(v),
      position: lorebookPosition(v),
      insertionOrder:
        typeof v.insertionOrder === "number"
          ? v.insertionOrder
          : (item.order ?? lore.length),
      enabled: v.enabled !== false,
      extra:
        typeof v.title === "string" ? { title: v.title, ...extra } : v.extra,
      createdAt: now,
      updatedAt: now,
    });
  };
  if (!previous) {
    if (revision.manifest.characterSchema)
      await tx.upsertCharacterSchema({
        ...characterSchemaSchema.parse({
          ...revision.manifest.characterSchema,
          version: 1,
        }),
        sessionId,
        createdAt: now,
        updatedAt: now,
      });
    for (const contract of [CHARACTERS, LOREBOOK]) {
      const items = records.filter((x) => x.contract === contract);
      if (
        !items.length ||
        !seed(
          "kernel",
          contract,
          contract === CHARACTERS ? "characters" : "lorebook",
        )
      )
        continue;
      for (const [index, item] of items.entries()) {
        if (contract === LOREBOOK) addLore(item, item.key);
        else if (isRecord(item.value)) {
          const ch = characterRecordFromValue(
            sessionId,
            { ...item.value, id: item.key },
            now,
            index,
          );
          if (ch) await tx.upsertCharacter(ch);
        }
      }
    }
  }
  if (
    provider &&
    Object.keys(dimensions).length &&
    // Seed markers use logical namespaces. Only the stored rows use the reserved bucket.
    seed(provider, DIMENSION_CONTRACT, "dimensions")
  ) {
    for (const [key, definition] of Object.entries(dimensions))
      addData(provider, DIMENSION_DATA_NAMESPACE, key, {
        definition,
        value: definition.initialValue,
        version: 1,
      });
  }
  for (const target of targets) {
    const { pluginId, contract, namespace } = target.binding;
    const binding = { ...target.binding, boundAt: now };
    const prior = receiverBindings.find(
      (b) =>
        b.pluginId === pluginId &&
        b.namespace === namespace &&
        b.contract === contract,
    );
    if (
      prior &&
      (prior.visibility !== binding.visibility ||
        prior.readMode !== binding.readMode)
    )
      throw new WorldDataImportError("Incompatible receiver");
    if (!prior) receiverBindings.push(binding);
    if (target.seed && seed(pluginId, contract, namespace)) {
      for (const item of target.items)
        addData(pluginId, receiverNamespace(binding), item.key, item.value);
    }
    if (
      target.lorebook &&
      binding.visibility === "public" &&
      seed("kernel", contract, "lorebook")
    ) {
      for (const item of target.items) addLore(item, contract + ":" + item.key);
    }
  }
  if (pluginData.length) await tx.setPluginDataBatch(pluginData);
  if (lore.length) await tx.upsertLorebookEntries(lore);
  await tx.markSessionSeedsCompletedBatch(markers);
  const dimensionProviderPluginId =
    previous?.dimensionProviderPluginId ?? provider;
  await tx.setSessionWorldBinding({
    sessionId,
    worldId: revision.worldId,
    worldRevisionId: revision.id,
    locale,
    receiverBindings,
    dimensionProviderPluginId,
    loreOverride: previous?.loreOverride ?? loreOverride,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  });
  return pluginData.length + lore.length;
}
