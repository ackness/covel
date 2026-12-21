import type { DataStore } from "@covel/store";
import {
  createPluginRegistry,
  type PluginRegistry,
} from "@covel/plugin-loader";
import {
  buildPublication,
  savePublication,
} from "../../src/world-data/v2-publisher.js";
import { bindWorld, planBinding } from "../../src/world-data/v2-binder.js";
import { inventoryWorldData } from "../../src/world-data/requirements.js";
import { worldContentRecordSchema } from "@covel/shared/world-content";

export async function publishTestWorld(
  store: DataStore,
  id: string,
  input: {
    characters?: { id: string; name: string; type: string }[];
    lorebook?: { id: string; content: string; [k: string]: unknown }[];
    records?: unknown[];
  },
) {
  const publication = await buildPublication({
    manifest: { id, name: id, summary: "Fixture", defaultLocale: "en-US" },
    publicContent: {
      lore: "Public",
      localeOverlays: {},
      assets: [],
      records: [
        ...(input.records ?? []),
        ...(input.characters ?? []).map((value) => ({
          contract: "world.characters@1",
          key: value.id,
          value,
        })),
        ...(input.lorebook ?? []).map((value) => ({
          contract: "world.lorebook@1",
          key: value.id,
          value,
        })),
      ]
        .map((raw) =>
          worldContentRecordSchema.parse({
            ...(raw as object),
            visibility: "public",
          }),
        )
        .map((r) => ({ ...r, visibility: "public" })),
    },
    hiddenContent: { records: [], localeOverlays: {} },
    narratorContent: { localeOverlays: {} },
  });
  await savePublication(store, publication);
  return publication.revision;
}
export async function importWorldDataForSession(options: {
  store: DataStore;
  worldId: string;
  worldsDirs: string[];
  sessionId: string;
  covelHome?: string;
  now: string;
  preflight?: { registry: PluginRegistry; activePlugins: string[] };
}) {
  const { store, worldId, worldsDirs, sessionId, preflight, now } = options;
  const registry = preflight?.registry ?? createPluginRegistry();
  const { revision } = await inventoryWorldData({
    store,
    worldId,
    worldsDirs,
    world: await store.getWorld(worldId),
    registry,
  });
  if (!revision) throw new Error("Missing test revision");
  const plan = await planBinding(
    revision,
    revision.defaultLocale,
    registry,
    preflight?.activePlugins ?? [],
  );
  const written = await store.withTransaction((tx) =>
    bindWorld(tx, sessionId, plan, now),
  );
  return { written, diagnostics: plan.diagnostics };
}
