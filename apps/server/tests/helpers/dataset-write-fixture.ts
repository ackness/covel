import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createPluginRegistry,
  discoverPluginAt,
  loadPluginDefinition,
} from "@covel/plugin-loader";
import type { DataOpKind } from "@covel/shared";
import type { DataStore } from "@covel/store";
import { loadWorldForPublication } from "../../src/world-seed-loader.js";
import { planBinding, bindWorld } from "../../src/world-data/v2-binder.js";
const DATASET_NOW = "2026-10-31T00:00:00.000Z";
export const RECORD_SCHEMA = {
  type: "object",
  required: ["id", "text"],
  properties: { id: { type: "string" }, text: { type: "string" } },
};

/** A discovered runtime-less package, and a world using its source convention. */
export async function datasetWriteFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "dataset-write-"));
  const pluginRoot = path.join(root, "probe");
  const worldRoot = path.join(root, "worlds", "dataset-world");
  await mkdir(path.join(pluginRoot, "schemas"), { recursive: true });
  await mkdir(path.join(worldRoot, "content"), { recursive: true });
  await writeFile(path.join(worldRoot, "WORLD.md"), "Public");
  await writeFile(
    path.join(pluginRoot, "schemas/notes.json"),
    JSON.stringify(RECORD_SCHEMA),
  );
  await writeFile(
    path.join(pluginRoot, "PLUGIN.md"),
    `---\n${JSON.stringify({ id: "probe", kind: "plugin", version: "0.1.0", description: "Dataset writer", contracts: { "probe.notes@1": { schema: "./schemas/notes.json" } }, contributes: { data: { notes: { accepts: ["probe.notes@1"], schema: "./schemas/notes.json", readMode: "seed", authoring: { title: "Notes" } } }, datasets: { notes: { schema: "./schemas/notes.json", key: "id", ops: ["set", "delete"] } } } })}\n---\n`,
  );
  const discovery = await discoverPluginAt(pluginRoot);
  if (!discovery) throw new Error("Fixture discovery failed");
  const definition = await loadPluginDefinition(discovery);
  const registry = createPluginRegistry();
  const entry = {
    id: "probe",
    source: "builtin" as const,
    rootPath: pluginRoot,
    packageManifest: definition.packageManifest,
    manifests: definition.manifests,
    summary: {
      id: "probe",
      name: "Probe",
      description: "Fixture",
      kind: "plugin" as const,
      runtimeCount: 0,
    },
    status: "registered" as const,
  };
  registry.register(entry);
  const policy = (
    ops: readonly DataOpKind[],
    schema: Readonly<Record<string, unknown>> | null = RECORD_SCHEMA,
  ) => {
    registry.register({
      ...registry.get("probe")!,
      datasets: { notes: { ...registry.get("probe")!.datasets!.notes!, ops } },
      packageManifest: {
        ...registry.get("probe")!.packageManifest!,
        datasetSchemas: schema === null ? {} : { notes: schema },
      },
    });
  };
  await writeFile(
    path.join(worldRoot, "world.yaml"),
    "id: dataset-world\nname: Dataset World\nsummary: Dataset fixture\ndefaultLocale: en-US\n",
  );
  await writeFile(
    path.join(worldRoot, "content/kernel.json"),
    JSON.stringify([
      {
        contract: "world.characters@1",
        key: "hero",
        value: { name: "Hero", type: "npc" },
      },
      {
        contract: "world.lorebook@1",
        key: "lore",
        value: { content: "A valid world rule." },
      },
    ]),
  );
  const records = async (values: readonly { id: string; text: string }[]) =>
    writeFile(
      path.join(worldRoot, "content/notes.json"),
      JSON.stringify(
        values.map((value) => ({
          contract: "probe.notes@1",
          key: value.id,
          value,
        })),
      ),
    );
  await records([
    { id: "a", text: "before" },
    { id: "b", text: "before" },
  ]);
  const preflight = { registry, activePlugins: ["probe"] };
  const options = {
    sessionId: "dataset-session",
    worldId: "dataset-world",
    worldsDirs: [path.dirname(worldRoot)],
    now: DATASET_NOW,
    locale: "en-US",
    preflight,
  };
  const session = (id = options.sessionId) => ({
    id,
    worldId: options.worldId,
    locale: "en-US",
    status: "active" as const,
    phase: "playing" as const,
    setupRuntimes: {},
    seats: [
      {
        id: "main",
        controller: "human" as const,
        role: "player" as const,
        characters: "auto" as const,
      },
    ],
    completedPlayerTurns: 0,
    activePlugins: ["probe"],
    createdAt: DATASET_NOW,
    updatedAt: DATASET_NOW,
  });
  const prepare = async () =>
    planBinding(
      (await loadWorldForPublication(worldRoot, { registry })).revision,
      options.locale,
      registry,
      preflight.activePlugins,
    );
  const create = async (store: DataStore) => {
    const prepared = await prepare();
    await store.withTransaction(async (tx) => {
      await tx.createSession(session());
      await tx.upsertCharacterSchema({
        sessionId: options.sessionId,
        version: 1,
        types: ["npc"],
        attributes: [],
        createdAt: DATASET_NOW,
        updatedAt: DATASET_NOW,
      });
      await bindWorld(tx, options.sessionId, prepared, options.now);
    });
    return prepared;
  };
  const rows = (store: DataStore) =>
    store.listPluginData(options.sessionId, "probe", "notes");
  return {
    root,
    pluginRoot,
    worldRoot,
    registry,
    policy,
    records,
    options,
    session,
    prepare,
    create,

    rows,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
