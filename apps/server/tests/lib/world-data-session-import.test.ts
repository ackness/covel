import { importWorldDataForSession } from "../helpers/world-data-import.js";
import { createHash } from "node:crypto";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  createPluginRegistry,
  discoverPlugins,
  loadPluginDefinition,
} from "@covel/plugin-loader";
import type { PluginRegistryEntry } from "@covel/plugin-loader";
import {
  dimensionRecordSchema,
  MAX_PLUGIN_DATA_VALUE_BYTES,
  MEDIA_PIN_REF_PREFIX,
} from "@covel/shared";
import { type DataStore } from "@covel/store";
import { createSqliteStore } from "@covel/store/sqlite";
import { createMemoryMediaStore, createMemoryStore } from "@covel/store/memory";
import {
  applyPreparedWorldDataImportForSession,
  finalizeWorldDataMediaRefs,
  WorldDataSyncConflictError,
  prepareWorldDataImportForSession,
  prepareWorldDataSyncForSession,
  preflightWorldDataForSession,
  syncWorldDataForSession,
} from "../../src/world-data/session-import.js";
import { registerDimensionProvider } from "../helpers/dimension-provider.js";
import { buildImportPlan } from "../../src/world-data/session-import/planning.js";
import { BUILTIN_PLUGIN_PACKS } from "../../src/config/plugin-packs.js";
import { resolveSessionPluginPlan } from "../../src/routes/api/session/plugins.js";
import { sessionRoutes } from "../../src/routes/api/session.js";
import { createInProcessSessionLock } from "../../src/lib/session-lock.js";
import { loadSingleWorld } from "../../src/world-seed-loader.js";
import { conventionsOfPlugins } from "../../src/world-data/conventions.js";
import { loadWorldDataDescriptor } from "../../src/world-data/descriptor.js";
import { collectMediaSourceFiles } from "../../src/world-data/media.js";
import {
  makePackageManifest,
  makePlugin,
  registry as registryEntries,
} from "./world-data-projection-fixtures.js";

const NOW = "2026-01-01T00:00:00.000Z";

async function makeWorld(options: {
  readonly id?: string;
  readonly descriptor: string;
  readonly files: Readonly<Record<string, string>>;
}): Promise<{ worldsDir: string; worldRoot: string; worldId: string }> {
  const worldsDir = await mkdtemp(path.join(tmpdir(), "covel-import-worlds-"));
  const worldId = options.id ?? "demo-world";
  const worldRoot = path.join(worldsDir, worldId);
  await mkdir(path.join(worldRoot, "data"), { recursive: true });
  await writeFile(
    path.join(worldRoot, "world.yaml"),
    `id: ${worldId}
name: Demo
summary: Demo world
defaultLocale: zh-CN
worldData: data/world.data.yaml
`,
  );
  await writeFile(
    path.join(worldRoot, "data/world.data.yaml"),
    options.descriptor,
  );
  for (const [relativePath, content] of Object.entries(options.files)) {
    await mkdir(path.dirname(path.join(worldRoot, relativePath)), {
      recursive: true,
    });
    await writeFile(path.join(worldRoot, relativePath), content);
  }
  return { worldsDir, worldRoot, worldId };
}

async function makeStore(activePlugins: readonly string[]): Promise<DataStore> {
  const store = createMemoryStore();
  await store.createSession({
    phase: "playing",
    setupRuntimes: {},
    seats: [
      { id: "main", controller: "human", role: "player", characters: "auto" },
    ],
    metadata: {
      approvalScopeNonce: globalThis.crypto.randomUUID(),
      sessionIncarnationNonce: globalThis.crypto.randomUUID(),
    },
    id: "sess-1",
    worldId: "demo-world",
    status: "active",
    completedPlayerTurns: 0,

    locale: "zh-CN",
    activePlugins,
    createdAt: NOW,
    updatedAt: NOW,
  });
  return store;
}

async function addSession(
  store: DataStore,
  id: string,
  activePlugins: readonly string[],
  worldId = "demo-world",
): Promise<void> {
  await store.createSession({
    phase: "playing",
    setupRuntimes: {},
    seats: [
      { id: "main", controller: "human", role: "player", characters: "auto" },
    ],
    metadata: {
      approvalScopeNonce: globalThis.crypto.randomUUID(),
      sessionIncarnationNonce: globalThis.crypto.randomUUID(),
    },
    id,
    worldId,
    status: "active",
    completedPlayerTurns: 0,

    locale: "zh-CN",
    activePlugins,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function registry(entries: Record<string, readonly string[]>) {
  return registryEntries(
    Object.entries(entries).map(([id, namespaces]): PluginRegistryEntry => ({
      id,
      rootPath: "",
      source: "builtin",
      summary: {
        id,
        name: id,
        description: "",
        kind: "plugin",
        runtimeCount: 0,
      },
      packageManifest: makePackageManifest(id, namespaces, "."),
      dataSchemas: Object.fromEntries(
        namespaces.map((namespace) => [
          namespace,
          {
            namespace,
            schemaVersion: 1,
            acceptsWorldData: true,
            // An empty path declares no plugin schema for the namespace.
            schema: "",
          },
        ]),
      ),
      status: "registered",
    })),
  );
}

function registryWithSchema(entries: {
  readonly [pluginId: string]: {
    readonly rootPath: string;
    readonly namespaces: readonly string[];
  };
}) {
  return registryEntries(
    Object.entries(entries).map(([id, entry]): PluginRegistryEntry => ({
      id,
      rootPath: entry.rootPath,
      source: "builtin",
      summary: {
        id,
        name: id,
        description: "",
        kind: "plugin",
        runtimeCount: 0,
      },
      packageManifest: makePackageManifest(
        id,
        entry.namespaces,
        entry.rootPath,
      ),
      dataSchemas: Object.fromEntries(
        entry.namespaces.map((namespace) => [
          namespace,
          {
            namespace,
            schemaVersion: 1,
            acceptsWorldData: true,
            schema: `./schemas/${namespace}.schema.json`,
          },
        ]),
      ),
      status: "registered",
    })),
  );
}

async function builtinPluginRegistry() {
  const pluginsRoot = path.resolve(import.meta.dirname, "../../../../plugins");
  const discoveries = await discoverPlugins(pluginsRoot);
  const registry = createPluginRegistry();

  for (const discovery of discoveries) {
    const { manifests, packageManifest } =
      await loadPluginDefinition(discovery);
    registry.register({
      id: discovery.id,
      summary: {
        id: discovery.id,
        name: discovery.id,
        description: "",
        kind: "plugin",
        runtimeCount: manifests.length,
      },
      rootPath: discovery.rootPath,
      source: "builtin",
      manifests,
      packageManifest,
      status: "registered",
    });
  }

  return registry;
}

describe("world data session importer", () => {
  it.each(["haruka-academy", "mistport"])(
    "imports %s time definitions before narration",
    async (worldId) => {
      const registry = await builtinPluginRegistry();
      const store = await makeStore(["world-init", "world-time"]);
      const result = await importWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [path.resolve(import.meta.dirname, "../../../../worlds")],
        now: NOW,
        preflight: { registry, activePlugins: ["world-init", "world-time"] },
      });
      expect(
        result.diagnostics.filter((item) => item.level === "error"),
      ).toEqual([]);
      expect(
        (
          await store.getPluginData(
            "sess-1",
            "world-time",
            "definitions",
            "world",
          )
        )?.value,
      ).toMatchObject({
        id: "world",
        definition: {
          kind: worldId === "mistport" ? "phases" : "calendar",
          initial:
            worldId === "mistport"
              ? { cycle: 1, phase: 2 }
              : { year: 1, month: 4, day: 8, hour: 8, minute: 20, weekday: 0 },
        },
      });
      expect(
        await store.getPluginData("sess-1", "world-time", "clock", "current"),
      ).toBeNull();
    },
  );

  it("rejects a bundled world's invalid condition candidates before writing any records", async () => {
    const catalogue = await builtinPluginRegistry();
    const worldsDir = await mkdtemp(
      path.join(tmpdir(), "covel-condition-import-"),
    );
    const worldRoot = path.join(worldsDir, "last-train");
    await cp(
      path.resolve(import.meta.dirname, "../../../../worlds/last-train"),
      worldRoot,
      { recursive: true },
    );
    const file = path.join(worldRoot, "data/hidden/story-events.yaml");
    const original = await readFile(file, "utf8");
    const world = await loadSingleWorld(worldRoot);
    const activePlugins = ["world-init", "story-events"];
    const store = await makeStore(activePlugins);
    if (!world) throw new Error("Bundled world did not load");
    await store.createWorld(world);
    const options = {
      store,
      sessionId: "sess-1",
      worldId: "last-train",
      world,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: { registry: catalogue, activePlugins },
      locale: "en-US",
    };
    expect(
      (await preflightWorldDataForSession(options)).diagnostics.filter(
        (item) => item.level === "error",
      ),
    ).toEqual([]);
    await writeFile(
      file,
      original.replace("in: [ankle, knee]", "in: [ankle, impossible-depth]"),
    );
    expect(
      (await preflightWorldDataForSession(options)).diagnostics,
    ).toContainEqual(
      expect.objectContaining({
        code: "dimension-reference",
        level: "error",
        pointer: "[0].when.all[0].in[1]",
      }),
    );
    await expect(importWorldDataForSession(options)).rejects.toThrow(/enum/);
    expect(
      await store.listPluginData("sess-1", "story-events", "_hidden.events"),
    ).toEqual([]);
    expect(
      await store.listPluginData("sess-1", "world-init", "_dimensions"),
    ).toEqual([]);
    await writeFile(file, original);
    await importWorldDataForSession(options);
    expect(
      await store.getPluginData(
        "sess-1",
        "story-events",
        "_hidden.events",
        "second-train",
      ),
    ).not.toBeNull();
  });

  it("imports Last Train Under Calder's calendar time, which its floodline countdown is counted against", async () => {
    const registry = await builtinPluginRegistry();
    const store = await makeStore(["world-init", "world-time"]);
    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId: "last-train",
      worldsDirs: [path.resolve(import.meta.dirname, "../../../../worlds")],
      now: NOW,
      preflight: { registry, activePlugins: ["world-init", "world-time"] },
    });
    expect(result.diagnostics.filter((item) => item.level === "error")).toEqual(
      [],
    );
    expect(
      (
        await store.getPluginData(
          "sess-1",
          "world-time",
          "definitions",
          "world",
        )
      )?.value,
    ).toMatchObject({
      id: "world",
      definition: {
        kind: "calendar",
        initial: { year: 2026, month: 1, day: 16, hour: 0, minute: 6 },
      },
    });
  });

  it("imports Last Train Under Calder's Chinese affinity seeds under the localized character names", async () => {
    const registry = await builtinPluginRegistry();
    const activePlugins = ["world-init", "affinity"];
    const store = await makeStore(activePlugins);
    const sessionId = "sess-1";
    const result = await importWorldDataForSession({
      store,
      sessionId,
      worldId: "last-train",
      worldsDirs: [path.resolve(import.meta.dirname, "../../../../worlds")],
      now: NOW,
      locale: "zh-CN",
      preflight: { registry, activePlugins },
    });
    expect(result.diagnostics.filter((item) => item.level === "error")).toEqual(
      [],
    );
    const names = new Map(
      (await store.listCharacters(sessionId)).map(({ id, name }) => [id, name]),
    );
    const affinity = await store.listPluginData(
      sessionId,
      "affinity",
      "affinity",
    );
    expect(affinity).toHaveLength(5);
    for (const { key, value } of affinity) {
      const name = names.get(`npc-${key}`);
      expect(name).toBeDefined();
      expect(value).toMatchObject({ name });
    }
  });

  it.each(["last-train", "haruka-academy", "lantern-barrow", "mistport"])(
    "starts %s with the narrative-only pack and only the narrator active",
    async (worldId) => {
      const registry = await builtinPluginRegistry();
      const pack = BUILTIN_PLUGIN_PACKS.find(
        (item) => item.id === "narrative-only",
      )!;
      const activePlugins = resolveSessionPluginPlan(pack.requested, registry, {
        excluded: pack.excluded,
        authorized: [...registry.getAll().keys()],
      }).active;
      expect(pack.requested).toEqual(["narrator"]);
      expect(pack.excluded).toContain("world-init");
      expect(activePlugins).toEqual(["narrator"]);
      const worldsDir = path.resolve(import.meta.dirname, "../../../../worlds");
      const world = await loadSingleWorld(path.join(worldsDir, worldId));
      if (!world) throw new Error(`Bundled world ${worldId} is missing`);
      const result = await preflightWorldDataForSession({
        world,
        sessionId: "preview",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight: { registry, activePlugins },
      });
      expect(
        result.diagnostics.filter((item) => item.level === "error"),
      ).toEqual([]);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          level: "warning",
          code: "dimension-provider-missing",
        }),
      );

      // Exercise session creation too. Explicitly turn off world dependencies
      // as well, so even a world that requires dice starts with narration only.
      const store = createMemoryStore();
      await store.createWorld(world);
      const sessionLock = createInProcessSessionLock();
      const mediaStore = createMemoryMediaStore();
      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("store", store);
        c.set("pluginRegistry", registry);
        c.set("sessionLock", sessionLock);
        c.set("worldsDirs", [worldsDir]);
        c.set("mediaStore", mediaStore);
        await next();
      });
      app.route("/api/sessions", sessionRoutes);
      const response = await app.request("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "narrative-only",
          worldId,
          plugins: pack.requested,
          excludedPlugins: [...registry.getAll().keys()].filter(
            (id) => !pack.requested.includes(id),
          ),
        }),
      });
      expect(response.status, await response.clone().text()).toBe(201);
      expect(await response.json()).toMatchObject({
        activePlugins: ["narrator"],
        phase: "playing",
        setupRuntimes: {},
        ignoredDimensions: expect.arrayContaining([expect.any(String)]),
      });
      expect((await store.getSession("narrative-only"))?.activePlugins).toEqual(
        ["narrator"],
      );
      await store.close();
    },
  );

  it("leaves time data out when its receiver is not active", async () => {
    const registry = await builtinPluginRegistry();
    const result = await preflightWorldDataForSession({
      sessionId: "preview",
      worldId: "mistport",
      worldsDirs: [path.resolve(import.meta.dirname, "../../../../worlds")],
      now: NOW,
      preflight: { registry, activePlugins: ["world-init"] },
    });
    expect(result.diagnostics.filter((item) => item.level === "error")).toEqual(
      [],
    );
    // data/time.yaml is read by convention of world-time: without that plugin
    // the file is no source, so nothing is planned for it.
    expect(
      result.targets.some((target) => target.pluginId === "world-time"),
    ).toBe(false);
  });

  it("compiles bundled plugin dataSchemas with Ajv", async () => {
    const pluginsRoot = path.resolve(
      import.meta.dirname,
      "../../../../plugins",
    );
    const discoveries = await discoverPlugins(pluginsRoot);
    const ajv = new Ajv2020({ strict: false });
    const compiled: string[] = [];
    const compiledSchemaPaths = new Set<string>();

    for (const discovery of discoveries) {
      const { packageManifest } = await loadPluginDefinition(discovery);
      for (const parsed of [packageManifest]) {
        for (const [namespace, decl] of Object.entries(
          parsed.manifest.dataSchemas ?? {},
        )) {
          const schemaPath = path.resolve(discovery.rootPath, decl.schema);
          const relative = path.relative(discovery.rootPath, schemaPath);
          expect(relative.startsWith("..")).toBe(false);
          expect(path.isAbsolute(relative)).toBe(false);
          if (!compiledSchemaPaths.has(schemaPath)) {
            const raw = JSON.parse(await readFile(schemaPath, "utf-8"));
            expect(() => ajv.compile(raw)).not.toThrow();
            compiledSchemaPaths.add(schemaPath);
          }
          compiled.push(`${discovery.id}/${namespace}`);
        }
      }
    }

    expect(compiled.sort()).toEqual([
      "affinity/affinity",
      "character-blueprint/assets",
      "character-blueprint/blueprints",
      "character-blueprint/presence",
      "core-quest/quests",
      "dice-check/clocks",
      "dice-check/consequences",
      "dice-check/system",
      "encounter/combat",
      "encounter/foes",
      "inventory/items",
      "living-world-rules/rules",
      "memory/blocks",
      "memory/definitions",
      "memory/facts",
      "scene-stage/assets",
      "scene-stage/scenes",
      "soundtrack/assets",
      "soundtrack/tracks",
      "story-events/events",
      "tabletop-rules/rules",
      "tabletop-rules/system",
      "world-time/definitions",
    ]);
  });

  it("imports generic plugin-data records from JSON arrays", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/facts.json
    to: contract:world-notes.facts@1
    key: id
`,
      files: {
        "data/facts.json": JSON.stringify([
          { id: "rain", content: "Rain matters." },
          { id: "gate", content: "The gate is locked." },
        ]),
      },
    });
    const store = await makeStore(["world-notes"]);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["world-notes"],
        registry: registry({ "world-notes": ["facts"] }),
      },
    });

    expect(result.written).toBe(2);
    // One import writes its rows at one time; they list by key.
    expect(
      (await store.listPluginData("sess-1", "world-notes", "facts")).map(
        (row) => row.key,
      ),
    ).toEqual(["gate", "rain"]);
    expect(await store.listWorldDataImportLedger("sess-1")).toHaveLength(2);
  });

  it("rejects a record over the one-value plugin-data limit", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/facts.json
    to: contract:world-notes.facts@1
    key: id
`,
      files: {
        "data/facts.json": JSON.stringify([
          { id: "small", content: "ok" },
          { id: "huge", content: "x".repeat(MAX_PLUGIN_DATA_VALUE_BYTES) },
        ]),
      },
    });
    const store = await makeStore(["world-notes"]);

    await expect(
      importWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight: {
          activePlugins: ["world-notes"],
          registry: registry({ "world-notes": ["facts"] }),
        },
      }),
    ).rejects.toThrow(/over the 262144-byte limit/);
    expect(
      await store.listPluginData("sess-1", "world-notes", "facts"),
    ).toEqual([]);
  });

  it("imports hidden sources into the receiver's reserved hidden namespace", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  secrets:
    kind: json
    path: data/hidden/facts.json
    to: contract:world-notes.facts@1
    key: id
    visibility: hidden
`,
      files: {
        "data/hidden/facts.json": JSON.stringify([
          { id: "heir", content: "The keeper's child is the heir." },
        ]),
      },
    });
    const store = await makeStore(["world-notes"]);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["world-notes"],
        registry: registry({ "world-notes": ["facts"] }),
      },
    });

    expect(result.written).toBe(1);
    expect(
      await store.listPluginData("sess-1", "world-notes", "facts"),
    ).toEqual([]);
    expect(
      (
        await store.listPluginData("sess-1", "world-notes", "_hidden.facts")
      ).map((row) => row.key),
    ).toEqual(["heir"]);
    expect(await store.listSessionLorebookEntries("sess-1")).toEqual([]);
  });

  it.each([
    [
      "contract:world-notes.facts@1+lorebook",
      /cannot project into the lorebook/,
    ],
    ["characters", /must target a data contract/],
  ])("rejects a hidden source targeting %s", async (to, message) => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  secrets:
    kind: json
    path: data/hidden/facts.json
    to: ${to}
    key: id
    visibility: hidden
`,
      files: {
        "data/hidden/facts.json": JSON.stringify([
          { id: "heir", content: "x" },
        ]),
      },
    });
    const store = await makeStore(["world-notes"]);

    await expect(
      importWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight: {
          activePlugins: ["world-notes"],
          registry: registry({ "world-notes": ["facts"] }),
        },
      }),
    ).rejects.toThrow(message);
    expect(
      await store.listPluginData("sess-1", "world-notes", "_hidden.facts"),
    ).toEqual([]);
  });

  it("reads the source variant named with the exact locale and ignores a bare-language one", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/facts.json
    to: contract:world-notes.facts@1
    key: id
`,
      files: {
        "data/facts.json": JSON.stringify([
          { id: "gate", content: "闸门锁着。" },
        ]),
        "data/facts.en.json": JSON.stringify([
          { id: "gate", content: "Generic English gate." },
        ]),
        "data/facts.en-US.json": JSON.stringify([
          { id: "gate", content: "The gate is locked." },
        ]),
      },
    });
    const store = await makeStore(["world-notes"]);

    await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      locale: "en-US",
      preflight: {
        activePlugins: ["world-notes"],
        registry: registry({ "world-notes": ["facts"] }),
      },
    });

    const rows = await store.listPluginData("sess-1", "world-notes", "facts");
    expect(rows[0]).toBeDefined();
    expect((rows[0]!.value as { content: string }).content).toBe(
      "The gate is locked.",
    );
  });

  it("does not load a Simplified Chinese source variant for zh-Hant", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/facts.json
    to: contract:world-notes.facts@1
    key: id
`,
      files: {
        "data/facts.json": JSON.stringify([
          { id: "gate", content: "canonical" },
        ]),
        "data/facts.zh.json": JSON.stringify([
          { id: "gate", content: "simplified" },
        ]),
      },
    });
    const store = await makeStore(["world-notes"]);

    await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      locale: "zh-Hant-TW",
      preflight: {
        activePlugins: ["world-notes"],
        registry: registry({ "world-notes": ["facts"] }),
      },
    });

    const rows = await store.listPluginData("sess-1", "world-notes", "facts");
    expect((rows[0]!.value as { content: string }).content).toBe("canonical");
  });

  it("falls back to the declared source when no locale variant exists", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/facts.json
    to: contract:world-notes.facts@1
    key: id
`,
      // Only the zh default exists — an en-US session must fall back to it,
      // not error.
      files: {
        "data/facts.json": JSON.stringify([
          { id: "gate", content: "闸门锁着。" },
        ]),
      },
    });
    const store = await makeStore(["world-notes"]);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      locale: "en-US",
      preflight: {
        activePlugins: ["world-notes"],
        registry: registry({ "world-notes": ["facts"] }),
      },
    });

    expect(result.written).toBe(1);
    const rows = await store.listPluginData("sess-1", "world-notes", "facts");
    expect(rows[0]).toBeDefined();
    expect((rows[0]!.value as { content: string }).content).toBe("闸门锁着。");
  });

  it("ignores a locale overlay that is a symlink out of the world root", async () => {
    const descriptor = `sources:
  facts:
    kind: json
    path: data/facts.json
    to: contract:world-notes.facts@1
    key: id
`;
    const base = JSON.stringify([{ id: "gate", content: "safe" }]);
    const overlay = JSON.stringify([{ id: "gate", content: "overlay" }]);
    const contentFor = async (
      files: Readonly<Record<string, string>>,
      link?: string,
    ): Promise<string> => {
      const { worldsDir, worldRoot, worldId } = await makeWorld({
        descriptor,
        files: { "data/facts.json": base, ...files },
      });
      if (link) {
        const outside = await mkdtemp(path.join(tmpdir(), "covel-outside-"));
        await writeFile(path.join(outside, "facts.en-US.json"), link);
        await symlink(
          path.join(outside, "facts.en-US.json"),
          path.join(worldRoot, "data/facts.en-US.json"),
        );
      }
      const store = await makeStore(["world-notes"]);
      await importWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        locale: "en-US",
        preflight: {
          activePlugins: ["world-notes"],
          registry: registry({ "world-notes": ["facts"] }),
        },
      });
      const rows = await store.listPluginData("sess-1", "world-notes", "facts");
      return (rows[0]!.value as { content: string }).content;
    };

    // Control: a regular overlay in the same place is applied.
    expect(await contentFor({ "data/facts.en-US.json": overlay })).toBe(
      "overlay",
    );
    // The same file reached through a link leaving the root is not.
    expect(await contentFor({}, overlay)).toBe("safe");
  });

  it("reports invalid indexTo even when the direct receiver is missing", async () => {
    const plan = await buildImportPlan({
      sessionId: "sess-1",
      worldId: "demo-world",
      now: NOW,
      deps: { registry: registry({}), activePlugins: [] },
      sources: [
        {
          id: "unreceived",
          descriptor: {
            kind: "json",
            path: "data/facts.json",
            to: "contract:missing.facts@1",
            indexTo: "not-a-contract",
          },
          order: 0,
          resolvedOrder: 0,
          origin: "world",
          overridden: false,
          pathOrigin: { descriptorRoot: ".", origin: "world" },
        },
      ],
    });
    expect(plan.writes).toEqual([]);
    expect(plan.diagnostics).toContainEqual({
      level: "error",
      sourceId: "unreceived",
      message: "invalid indexTo URI: not-a-contract",
    });
  });

  it.each(["preflight", "import", "sync"])(
    "skips uninstalled receivers and their explicit schema during %s",
    async (operation) => {
      const { worldsDir, worldId } = await makeWorld({
        descriptor: `sources:
  facts:
    kind: json
    path: data/fact.json
    schema: contract:missing-plugin.facts@1
    to: contract:missing-plugin.facts@1
    key: id
  characters:
    kind: json
    path: characters/characters.json
    to: characters
    key: id
`,
        files: {
          "data/fact.json": JSON.stringify({ id: "one" }),
          "characters/characters.json": JSON.stringify([
            { id: "guide", name: "Guide", type: "npc" },
          ]),
        },
      });
      const store = await makeStore([]);
      const options = {
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight: {
          activePlugins: [],
          registry: registry({}),
        },
      };
      const result =
        operation === "preflight"
          ? await preflightWorldDataForSession(options)
          : operation === "import"
            ? await importWorldDataForSession(options)
            : await syncWorldDataForSession({ ...options, dryRun: false });
      expect(result).toMatchObject({ imported: true, planned: 1 });
      expect(result.diagnostics).toEqual([
        {
          level: "warning",
          sourceId: "facts",
          code: "receiver-missing",
          message:
            'No registered receiver for data contract "missing-plugin.facts@1"; contract writes skipped',
        },
      ]);
      expect(await store.listCharacters("sess-1")).toEqual(
        operation === "preflight"
          ? []
          : [expect.objectContaining({ id: "guide", name: "Guide" })],
      );
      expect(await store.listWorldDataImportLedger("sess-1")).toHaveLength(
        operation === "preflight" ? 0 : 1,
      );
    },
  );

  it.each(["uninstalled", "inactive"])(
    "preserves previously imported data when its receiver is %s during sync",
    async (receiverState) => {
      const { worldsDir, worldId, worldRoot } = await makeWorld({
        descriptor: `sources:
  facts:
    kind: json
    path: data/fact.json
    to: contract:world-notes.facts@1
    key: id
`,
        files: { "data/fact.json": JSON.stringify({ id: "one" }) },
      });
      const store = await makeStore(["world-notes"]);
      const options = {
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
      };
      await importWorldDataForSession({
        ...options,
        preflight: {
          activePlugins: ["world-notes"],
          registry: registry({ "world-notes": ["facts"] }),
        },
      });
      const originalData = await store.listPluginData(
        "sess-1",
        "world-notes",
        "facts",
      );
      const originalLedger = await store.listWorldDataImportLedger("sess-1");
      expect(originalData).toHaveLength(1);
      expect(originalLedger).toHaveLength(1);
      const skipped = await syncWorldDataForSession({
        ...options,
        force: true,
        preflight: {
          activePlugins: [],
          registry: registry(
            receiverState === "uninstalled" ? {} : { "world-notes": ["facts"] },
          ),
        },
      });
      expect(skipped).toMatchObject({ planned: 0, deleted: 0 });
      expect(
        await store.listPluginData("sess-1", "world-notes", "facts"),
      ).toEqual(originalData);
      expect(await store.listWorldDataImportLedger("sess-1")).toEqual(
        originalLedger,
      );

      // Once the receiver returns, an actual empty source still deletes its
      // managed records. Skipping a source is different from reading no rows.
      await writeFile(path.join(worldRoot, "data/fact.json"), "[]");
      const emptied = await syncWorldDataForSession({
        ...options,
        preflight: {
          activePlugins: ["world-notes"],
          registry: registry({ "world-notes": ["facts"] }),
        },
      });
      expect(emptied.deleted).toBe(1);
      expect(
        await store.listPluginData("sess-1", "world-notes", "facts"),
      ).toEqual([]);
      expect(await store.listWorldDataImportLedger("sess-1")).toEqual([]);
    },
  );

  it.each(["uninstalled", "inactive"])(
    "syncs active projections independently while the primary receiver is %s",
    async (receiverState) => {
      const sourceSchema = "schemas/fact.schema.json";
      const { worldsDir, worldId, worldRoot } = await makeWorld({
        descriptor: `sources:
  facts:
    kind: json
    path: data/fact.json
    schema: ${sourceSchema}
    to: contract:world-notes.facts@1+lorebook
    key: id
    effects: [characters, projections]
`,
        files: {
          "data/fact.json": JSON.stringify({
            id: "one",
            name: "One",
            content: "Original",
          }),
          [sourceSchema]: JSON.stringify({ type: "object", required: ["id"] }),
        },
      });
      const projector = await makePlugin({
        root: await mkdtemp(path.join(tmpdir(), "covel-receiver-projection-")),
        id: "projector",
        namespaces: ["facts"],
        handlers: {
          "main.mjs": `export default ({ value }) => ({ facts: Array.isArray(value) ? value : [value] });`,
        },
        projections: {
          main: {
            from: sourceSchema,
            handler: "./handlers/main.mjs",
            outputs: { facts: { namespace: "facts", key: "id" } },
          },
        },
      });
      const primaryRegistry = registry({ "world-notes": ["facts"] });
      const allEntries = [...primaryRegistry.getAll().values(), projector];
      const store = await makeStore(["world-notes", "projector"]);
      const options = {
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
      };
      const allReceivers = {
        activePlugins: ["world-notes", "projector"],
        registry: registryEntries(allEntries),
      };
      expect(
        await importWorldDataForSession({
          ...options,
          preflight: allReceivers,
        }),
      ).toMatchObject({ written: 4 });
      const originalLedger = await store.listWorldDataImportLedger("sess-1");
      const originalData = await store.listPluginData(
        "sess-1",
        "world-notes",
        "facts",
      );
      const originalCharacters = await store.listCharacters("sess-1");
      const originalLorebook = await store.listSessionLorebookEntries("sess-1");
      const availableRegistry = registryEntries(
        receiverState === "uninstalled" ? [projector] : allEntries,
      );

      // No consumers: even previously projected rows remain managed and intact.
      expect(
        await syncWorldDataForSession({
          ...options,
          force: true,
          preflight: { activePlugins: [], registry: availableRegistry },
        }),
      ).toMatchObject({ planned: 0, deleted: 0, unchanged: 4 });
      expect(await store.listWorldDataImportLedger("sess-1")).toEqual(
        originalLedger,
      );

      const projectionOnly = {
        activePlugins: ["projector"],
        registry: availableRegistry,
      };
      await writeFile(
        path.join(worldRoot, "data/fact.json"),
        JSON.stringify({ id: "one", name: "One", content: "Updated" }),
      );
      expect(
        await syncWorldDataForSession({
          ...options,
          preflight: projectionOnly,
        }),
      ).toMatchObject({ planned: 1, upserted: 1, deleted: 0, unchanged: 3 });
      expect(
        await store.getPluginData("sess-1", "projector", "facts", "one"),
      ).toMatchObject({ value: { content: "Updated" } });

      // A successful empty projection may delete only its own records.
      await writeFile(path.join(worldRoot, "data/fact.json"), "[]");
      expect(
        await syncWorldDataForSession({
          ...options,
          force: true,
          preflight: projectionOnly,
        }),
      ).toMatchObject({ planned: 0, deleted: 1, unchanged: 3 });
      expect(
        await store.listPluginData("sess-1", "projector", "facts"),
      ).toEqual([]);
      expect(
        await store.listPluginData("sess-1", "world-notes", "facts"),
      ).toEqual(originalData);
      expect(await store.listCharacters("sess-1")).toEqual(originalCharacters);
      expect(await store.listSessionLorebookEntries("sess-1")).toEqual(
        originalLorebook,
      );
      expect(await store.listWorldDataImportLedger("sess-1")).toEqual(
        originalLedger.filter((row) => row.pluginId !== "projector"),
      );

      expect(
        await syncWorldDataForSession({ ...options, preflight: allReceivers }),
      ).toMatchObject({ deleted: 3 });
      expect(await store.listWorldDataImportLedger("sess-1")).toEqual([]);
      expect(
        await store.listPluginData("sess-1", "world-notes", "facts"),
      ).toEqual([]);
      expect(await store.listCharacters("sess-1")).toEqual([]);
      expect(await store.listSessionLorebookEntries("sess-1")).toEqual([]);
    },
  );

  it("skips sources targeting plugins outside final activePlugins (warning, not a session-blocking error)", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/fact.json
    to: contract:world-notes.facts@1
    key: id
`,
      files: { "data/fact.json": JSON.stringify({ id: "one" }) },
    });
    const store = await makeStore([]);

    // The player deselected world-notes at session creation — the source has
    // no consumer, so it must be skipped, never fail the whole import.
    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: [],
        registry: registry({ "world-notes": ["facts"] }),
      },
    });

    expect(result.written).toBe(0);
    expect(
      result.diagnostics.some(
        (d) => d.level === "warning" && /No active receiver/.test(d.message),
      ),
    ).toBe(true);
    expect(result.diagnostics.some((d) => d.level === "error")).toBe(false);
  });

  it("rejects values that fail a plugin data schema", async () => {
    const pluginRoot = await mkdtemp(
      path.join(tmpdir(), "covel-schema-plugin-"),
    );
    await mkdir(path.join(pluginRoot, "schemas"), { recursive: true });
    await writeFile(
      path.join(pluginRoot, "schemas/facts.schema.json"),
      JSON.stringify({
        type: "object",
        required: ["id", "content"],
        properties: {
          id: { type: "string" },
          content: { type: "string" },
        },
        additionalProperties: true,
      }),
    );
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/fact.json
    to: contract:world-notes.facts@1
    key: id
`,
      files: { "data/fact.json": JSON.stringify({ id: "one" }) },
    });
    const store = await makeStore(["world-notes"]);

    await expect(
      importWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight: {
          activePlugins: ["world-notes"],
          registry: registryWithSchema({
            "world-notes": { rootPath: pluginRoot, namespaces: ["facts"] },
          }),
        },
      }),
    ).rejects.toThrow(/failed schema validation/);
    expect(
      await store.listPluginData("sess-1", "world-notes", "facts"),
    ).toEqual([]);
  });

  it("rejects plugin schema symlink escapes", async () => {
    const pluginRoot = await mkdtemp(
      path.join(tmpdir(), "covel-schema-plugin-"),
    );
    const outside = await mkdtemp(path.join(tmpdir(), "covel-schema-outside-"));
    await mkdir(path.join(pluginRoot, "schemas"), { recursive: true });
    await writeFile(
      path.join(outside, "facts.schema.json"),
      JSON.stringify({
        type: "object",
        required: ["id", "content"],
        properties: {
          id: { type: "string" },
          content: { type: "string" },
        },
      }),
    );
    await symlink(
      path.join(outside, "facts.schema.json"),
      path.join(pluginRoot, "schemas/facts.schema.json"),
    );
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/fact.json
    to: contract:world-notes.facts@1
    key: id
`,
      files: { "data/fact.json": JSON.stringify({ id: "one" }) },
    });
    const store = await makeStore(["world-notes"]);

    await expect(
      importWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight: {
          activePlugins: ["world-notes"],
          registry: registryWithSchema({
            "world-notes": { rootPath: pluginRoot, namespaces: ["facts"] },
          }),
        },
      }),
      // The source names no schema, so it is checked by the schema of its
      // contract, and that path is where the link is refused.
    ).rejects.toThrow(/Invalid schema path for contract "world-notes.facts@1"/);
    expect(
      await store.listPluginData("sess-1", "world-notes", "facts"),
    ).toEqual([]);
  });

  it("accepts an independently declared compatible source schema and receiver contract", async () => {
    const pluginRoot = await mkdtemp(
      path.join(tmpdir(), "covel-schema-plugin-"),
    );
    await mkdir(path.join(pluginRoot, "schemas"), { recursive: true });
    await writeFile(
      path.join(pluginRoot, "schemas/ns.schema.json"),
      JSON.stringify({ type: "object" }),
    );
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/fact.json
    schema: contract:a.ns@1
    to: contract:b.ns@1
    key: id
`,
      files: { "data/fact.json": JSON.stringify({ id: "one" }) },
    });
    const store = await makeStore(["b"]);

    await expect(
      importWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight: {
          activePlugins: ["b"],
          registry: registryWithSchema({
            a: { rootPath: pluginRoot, namespaces: ["ns"] },
            b: { rootPath: pluginRoot, namespaces: ["ns"] },
          }),
        },
      }),
    ).resolves.toMatchObject({ written: 1 });
  });

  it("validates and rejects source values with world-local schema paths", async () => {
    const descriptor = `sources:
  facts:
    kind: json
    path: data/facts.json
    schema: schemas/fact.schema.json
    to: contract:world-notes.facts@1
    key: id
`;
    const schema = JSON.stringify({
      type: "object",
      required: ["id", "content"],
      properties: {
        id: { type: "string" },
        content: { type: "string" },
      },
      additionalProperties: true,
    });
    const valid = await makeWorld({
      id: "valid-world",
      descriptor,
      files: {
        "data/facts.json": JSON.stringify([
          { id: "rain", content: "Rain matters." },
        ]),
        "schemas/fact.schema.json": schema,
      },
    });
    const validStore = await makeStore(["world-notes"]);

    const result = await importWorldDataForSession({
      store: validStore,
      sessionId: "sess-1",
      worldId: valid.worldId,
      worldsDirs: [valid.worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["world-notes"],
        registry: registry({ "world-notes": ["facts"] }),
      },
    });

    expect(result.written).toBe(1);

    const invalid = await makeWorld({
      id: "invalid-world",
      descriptor,
      files: {
        "data/facts.json": JSON.stringify([{ id: "rain" }]),
        "schemas/fact.schema.json": schema,
      },
    });
    const invalidStore = await makeStore(["world-notes"]);

    await expect(
      importWorldDataForSession({
        store: invalidStore,
        sessionId: "sess-1",
        worldId: invalid.worldId,
        worldsDirs: [invalid.worldsDir],
        now: NOW,
        preflight: {
          activePlugins: ["world-notes"],
          registry: registry({ "world-notes": ["facts"] }),
        },
      }),
    ).rejects.toThrow(
      /record \[0\] \(id "rain"\) of source "facts" failed schema validation/,
    );
  });

  it("supports explicit draft-07 world-local schemas", async () => {
    const descriptor = `sources:
  facts:
    kind: json
    path: data/fact.json
    schema: schemas/fact.schema.json
    to: contract:world-notes.facts@1
    key: id
`;
    const { worldsDir, worldId } = await makeWorld({
      id: "draft-seven-world",
      descriptor,
      files: {
        "data/fact.json": JSON.stringify({
          id: "legacy",
          tuple: ["one"],
        }),
        "schemas/fact.schema.json": JSON.stringify({
          $schema: "http://json-schema.org/draft-07/schema#",
          type: "object",
          required: ["id", "tuple"],
          properties: {
            id: { type: "string" },
            tuple: {
              type: "array",
              items: [{ type: "string" }],
              additionalItems: false,
            },
          },
        }),
      },
    });

    const result = await importWorldDataForSession({
      store: await makeStore(["world-notes"]),
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["world-notes"],
        registry: registry({ "world-notes": ["facts"] }),
      },
    });

    expect(result.written).toBe(1);
  });

  it("recompiles a world-local schema when the file changes", async () => {
    const descriptor = `sources:
  facts:
    kind: json
    path: data/fact.json
    schema: schemas/fact.schema.json
    to: contract:world-notes.facts@1
    key: id
`;
    const initialSchema = {
      $id: "https://covel.test/schemas/fact",
      type: "object",
      required: ["id"],
      properties: { id: { type: "string" } },
    };
    const { worldsDir, worldId } = await makeWorld({
      id: "schema-refresh-world",
      descriptor,
      files: {
        "data/fact.json": JSON.stringify({ id: "fact" }),
        "schemas/fact.schema.json": JSON.stringify(initialSchema),
      },
    });
    const store = await makeStore(["world-notes"]);
    const options = {
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["world-notes"],
        registry: registry({ "world-notes": ["facts"] }),
      },
    } as const;

    await expect(importWorldDataForSession(options)).resolves.toMatchObject({
      written: 1,
    });
    await writeFile(
      path.join(worldsDir, worldId, "schemas/fact.schema.json"),
      JSON.stringify({
        ...initialSchema,
        required: ["id", "newRequiredField"],
        properties: {
          ...initialSchema.properties,
          newRequiredField: { type: "string" },
        },
      }),
    );

    await expect(importWorldDataForSession(options)).rejects.toThrow(
      /failed schema validation/,
    );
  });

  it("rejects invalid covel world dimensions during session import", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  dimensions:
    kind: yaml
    path: data/dimensions.yaml
    schema: covel://world/dimensions
    to: world:metadata.dimensions
`,
      files: {
        "data/dimensions.yaml": "tone:\n  genres: []\n  contentRating: teen\n",
      },
    });
    const store = await makeStore([]);

    await expect(
      importWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
      }),
    ).rejects.toThrow(/invalid world dimensions/);
  });

  it("leaves unclaimed media for GC when later store writes fail", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
      files: {
        "media/portraits/mio.png": "png-ish",
      },
    });
    const mediaStore = createMemoryMediaStore();
    const baseStore = await makeStore(["character-presence"]);
    const failingStore = new Proxy(baseStore, {
      get(target, prop, receiver) {
        if (prop === "setPluginDataBatch") {
          return async () => {
            throw new Error("simulated plugin-data failure");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as DataStore;

    await expect(
      importWorldDataForSession({
        store: failingStore,
        mediaStore,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight: {
          activePlugins: ["character-presence"],
          registry: registry({ "character-presence": ["assets"] }),
        },
      }),
    ).rejects.toThrow(/simulated plugin-data failure/);

    expect(await mediaStore.listAssets()).toEqual([
      expect.objectContaining({ ownerSessionId: null }),
    ]);
    await mediaStore.cleanup(new Set(), { maxAgeMs: 0 });
    expect(await mediaStore.listAssets()).toEqual([]);
    expect(await mediaStore.listRefs()).toEqual([]);
  });

  it("materializes prepared media before the database transaction", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
      files: {
        "media/portraits/mio.png": "png-ish",
      },
    });
    const mediaStore = createMemoryMediaStore();
    let transactionOpen = false;
    const guardedMediaStore = new Proxy(mediaStore, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (...args: Parameters<typeof target.put>) => {
            if (transactionOpen) {
              throw new Error("media put ran inside the database transaction");
            }
            return target.put(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const store = await makeStore(["character-presence"]);
    const prepared = await prepareWorldDataImportForSession({
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      mediaStore: guardedMediaStore,
      now: NOW,
      preflight: {
        activePlugins: ["character-presence"],
        registry: registry({ "character-presence": ["assets"] }),
      },
    });
    expect(await mediaStore.listAssets()).toHaveLength(1);

    const imported = await store.withTransaction(async (tx) => {
      transactionOpen = true;
      try {
        return await applyPreparedWorldDataImportForSession({
          store: tx,
          mediaStore: guardedMediaStore,
          sessionId: "sess-1",
          worldId,
          now: NOW,
          prepared,
          deferMediaFinalize: true,
        });
      } finally {
        transactionOpen = false;
      }
    });
    await finalizeWorldDataMediaRefs({
      mediaStore: guardedMediaStore,
      refs: imported.mediaRefs,
    });

    expect(imported.written).toBe(1);
    expect(
      await store.getPluginData(
        "sess-1",
        "character-presence",
        "assets",
        "mio.png",
      ),
    ).toBeTruthy();
  });

  it("writes character effects to the domain without mirroring to active plugin namespaces", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  cast:
    kind: json
    path: data/cast.json
    to: contract:character.blueprints@1
    key: id
    effects:
      - characters
`,
      files: {
        "data/cast.json": JSON.stringify({
          schemaVersion: 1,
          id: "mio",
          name: "Mio",
        }),
      },
    });
    const store = await makeStore(["character-blueprint", "third-party-cast"]);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["character-blueprint", "third-party-cast"],
        registry: registry({
          "character-blueprint": ["blueprints", "characters"],
          "char-creator": ["characters"],
          "third-party-cast": ["characters"],
        }),
      },
    });

    expect(result.written).toBe(2);
    expect(await store.listCharacters("sess-1")).toMatchObject([
      { id: "mio", name: "Mio" },
    ]);
    expect(
      await store.listPluginData("sess-1", "third-party-cast", "characters"),
    ).toEqual([]);
    expect(
      await store.listPluginData("sess-1", "char-creator", "characters"),
    ).toEqual([]);
  });

  it("creates character domain effects from concise contract records", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  cast:
    kind: json
    path: data/cast.json
    to: contract:world-cast.cast@1
    key: id
    effects:
      - characters
`,
      files: {
        "data/cast.json": JSON.stringify({
          id: "mio",
          name: "Mio",
          type: "npc",
          description: "Keeps the archive keys.",
          fields: { mood: "focused" },
        }),
      },
    });
    const store = await makeStore([
      "world-cast",
      "char-creator",
      "third-party-cast",
    ]);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["world-cast", "char-creator", "third-party-cast"],
        registry: registry({
          "world-cast": ["cast"],
          "char-creator": ["characters"],
          "third-party-cast": ["characters"],
        }),
      },
    });

    expect(result.written).toBe(2);
    expect(await store.listCharacters("sess-1")).toMatchObject([
      {
        id: "mio",
        name: "Mio",
        type: "npc",
        description: "Keeps the archive keys.",
        fields: { mood: "focused" },
      },
    ]);
    expect(
      await store.listPluginData("sess-1", "char-creator", "characters"),
    ).toEqual([]);
    expect(
      await store.listPluginData("sess-1", "third-party-cast", "characters"),
    ).toEqual([]);
  });

  it("uses persisted character IDs for skipExisting and sync ledger deletion", async () => {
    const { worldsDir, worldRoot, worldId } = await makeWorld({
      descriptor: `sources:
  cast:
    kind: json
    path: data/cast.json
    to: characters
    key: id
    merge: skipExisting
`,
      files: {
        "data/cast.json": JSON.stringify([
          { id: "npc", name: "Original", type: "npc" },
        ]),
      },
    });
    const store = await makeStore([]);
    const options = {
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
    };
    expect((await importWorldDataForSession(options)).written).toBe(1);
    expect((await store.listWorldDataImportLedger("sess-1"))[0]?.key).toBe(
      "npc",
    );
    expect((await importWorldDataForSession(options)).skipped).toBe(1);
    expect(await syncWorldDataForSession(options)).toMatchObject({
      unchanged: 1,
      conflicts: [],
    });
    const character = (await store.listCharacters("sess-1"))[0]!;
    await store.upsertCharacter({ ...character, name: "Player edit" });
    await writeFile(
      path.join(worldRoot, "data/cast.json"),
      JSON.stringify([{ id: "npc", name: "Source edit", type: "npc" }]),
    );
    expect((await importWorldDataForSession(options)).skipped).toBe(1);
    expect((await store.listCharacters("sess-1"))[0]?.name).toBe("Player edit");
    expect(await syncWorldDataForSession(options)).toMatchObject({
      conflicts: [{ reason: "modified", key: "npc" }],
    });
    await store.upsertCharacter(character);
    await writeFile(path.join(worldRoot, "data/cast.json"), "[]");
    expect(await syncWorldDataForSession(options)).toMatchObject({
      deleted: 1,
      conflicts: [],
    });
    expect(await store.listCharacters("sess-1")).toEqual([]);
  });

  it("rejects invalid kernel records before writing any import rows", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  lore:
    kind: json
    path: data/lore.json
    to: lorebook
    key: id
  cast:
    kind: json
    path: data/cast.json
    to: characters
    key: id
`,
      files: {
        "data/lore.json": JSON.stringify([
          { id: "good", content: "Good lore." },
        ]),
        "data/cast.json": JSON.stringify([
          { id: "bad", name: "Bad", type: "unknown" },
        ]),
      },
    });
    const store = await makeStore([]);
    const options = {
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
    };
    const preview = await preflightWorldDataForSession(options);
    expect(preview.diagnostics).toContainEqual(
      expect.objectContaining({
        level: "error",
        path: "data/cast.json",
        pointer: "[0]",
        message: expect.stringContaining('id "bad"'),
      }),
    );
    await expect(importWorldDataForSession(options)).rejects.toThrow(
      "Unknown character type",
    );
    expect(await store.listCharacters("sess-1")).toEqual([]);
    expect(await store.listSessionLorebookEntries("sess-1")).toEqual([]);
  });

  it("validates character effects and projected lorebook fields before import", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/facts.json
    to: contract:world-notes.facts@1+lorebook
    key: id
    effects: [characters]
`,
      files: {
        "data/facts.json": JSON.stringify([
          {
            id: "silent",
            name: "Silent",
            content: "Hidden without keys",
            strategy: "selective",
          },
          {
            id: "bad-type",
            name: "Wrong type",
            type: "ghost",
            content: "Visible lore",
          },
        ]),
      },
    });
    const result = await preflightWorldDataForSession({
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        registry: registry({ "world-notes": ["facts"] }),
        activePlugins: ["world-notes"],
      },
    });
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: "error",
          pointer: "[0]",
          message: expect.stringContaining("has no key"),
        }),
        expect.objectContaining({
          level: "error",
          pointer: "[1]",
          message: expect.stringContaining("Unknown character type: ghost"),
        }),
      ]),
    );
  });

  it("syncs the rows that are not in conflict and keeps the ones that are", async () => {
    const { worldsDir, worldRoot, worldId } = await makeWorld({
      descriptor: `sources:
  cast:
    kind: json
    path: data/cast.json
    to: characters
    key: id
`,
      files: {
        "data/cast.json": JSON.stringify([
          { id: "npc", name: "Original", type: "npc" },
        ]),
      },
    });
    const store = await makeStore([]);
    const options = {
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
    };
    expect((await importWorldDataForSession(options)).written).toBe(1);
    // Play changed one character; the world package then changed it too and
    // gained another.
    const character = (await store.listCharacters("sess-1"))[0]!;
    await store.upsertCharacter({ ...character, name: "Player edit" });
    await writeFile(
      path.join(worldRoot, "data/cast.json"),
      JSON.stringify([
        { id: "npc", name: "Source edit", type: "npc" },
        { id: "guide", name: "New in the package", type: "npc" },
      ]),
    );

    expect(await syncWorldDataForSession(options)).toMatchObject({
      dryRun: false,
      upserted: 1,
      conflicts: [{ reason: "modified", key: "npc" }],
    });
    const names = Object.fromEntries(
      (await store.listCharacters("sess-1")).map((row) => [row.id, row.name]),
    );
    expect(names).toEqual({
      npc: "Player edit",
      guide: "New in the package",
    });
    // The new row is on the ledger: the next sync has nothing left to add.
    expect(await syncWorldDataForSession(options)).toMatchObject({
      upserted: 0,
      unchanged: 1,
      conflicts: [{ reason: "modified", key: "npc" }],
    });
  });

  it("lists imported characters as the author wrote them, and a sync keeps each one's place", async () => {
    const { worldsDir, worldRoot, worldId } = await makeWorld({
      descriptor: `sources:
  cast:
    kind: json
    path: data/cast.json
    to: characters
    key: id
`,
      files: {
        // Against the order of the IDs.
        "data/cast.json": JSON.stringify([
          { id: "npc-zoe", name: "Zoe", type: "npc" },
          { id: "npc-adam", name: "Adam", type: "npc" },
          { id: "npc-mira", name: "Mira", type: "npc" },
        ]),
      },
    });
    const store = await makeStore([]);
    const options = {
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
    };
    await importWorldDataForSession(options);
    const roster = async () =>
      (await store.listCharacters("sess-1")).map((row) => row.name);
    expect(await roster()).toEqual(["Zoe", "Adam", "Mira"]);

    // Play changed one character, so the sync leaves it alone; the package
    // changed another and gained one. The rewritten character is not a new
    // one: it stays where it was.
    const adam = (await store.listCharacters("sess-1"))[1]!;
    await store.upsertCharacter({ ...adam, name: "Adam, wounded" });
    await writeFile(
      path.join(worldRoot, "data/cast.json"),
      JSON.stringify([
        { id: "npc-zoe", name: "Zoe Hale", type: "npc" },
        { id: "npc-adam", name: "Adam", type: "npc" },
        { id: "npc-mira", name: "Mira", type: "npc" },
        { id: "npc-bao", name: "Bao", type: "npc" },
      ]),
    );
    expect(
      await syncWorldDataForSession({
        ...options,
        now: "2026-02-01T00:00:00.000Z",
      }),
    ).toMatchObject({ conflicts: [{ reason: "modified", key: "npc-adam" }] });
    expect(await roster()).toEqual([
      "Zoe Hale",
      "Adam, wounded",
      "Mira",
      "Bao",
    ]);
  });

  it("skips existing rows with merge skipExisting", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/fact.json
    to: contract:world-notes.facts@1
    key: id
    merge: skipExisting
`,
      files: {
        "data/fact.json": JSON.stringify({ id: "one", content: "new" }),
      },
    });
    const store = await makeStore(["world-notes"]);
    await store.setPluginData({
      id: "existing",
      sessionId: "sess-1",
      pluginId: "world-notes",
      namespace: "facts",
      key: "one",
      value: { id: "one", content: "old" },
      createdAt: NOW,
      updatedAt: NOW,
    });

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["world-notes"],
        registry: registry({ "world-notes": ["facts"] }),
      },
    });

    expect(result.skipped).toBe(1);
    expect(
      await store.getPluginData("sess-1", "world-notes", "facts", "one"),
    ).toMatchObject({ value: { id: "one", content: "old" } });
  });

  it.each([
    ["memory", createMemoryStore],
    ["sqlite", () => createSqliteStore(":memory:")],
  ] as const)(
    "syncs projected lorebook entries with nullable metadata on %s",
    async (_, create) => {
      const records = (content: string) =>
        JSON.stringify([
          { id: "empty", content, extra: null },
          { id: "plain", content },
          { id: "named", content, extra: { title: "Title" } },
          { id: "titled", title: "Rule A", content, extra: null },
        ]);
      const { worldRoot, worldId, worldsDir } = await makeWorld({
        descriptor: `sources:
  rules:
    kind: json
    path: data/rules.json
    to: contract:world-rules.rules@1+lorebook
    key: id
`,
        files: { "data/rules.json": records("old") },
      });
      const store = create();
      const sessionId = "sess-1";
      const activePlugins = ["world-rules"];
      const options = {
        store,
        sessionId,
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight: {
          activePlugins,
          registry: registry({ "world-rules": ["rules"] }),
        },
      };
      try {
        await addSession(store, sessionId, activePlugins);
        expect((await importWorldDataForSession(options)).written).toBe(8);
        await writeFile(
          path.join(worldRoot, "data/rules.json"),
          records("new"),
        );
        const updated = await syncWorldDataForSession({
          ...options,
          dryRun: false,
        });
        expect(updated.conflicts).toEqual([]);
        expect(updated.upserted).toBe(8);
        const entries = await store.listSessionLorebookEntries(sessionId);
        expect(entries.map((entry) => entry.content)).toEqual([
          "new",
          "new",
          "new",
          "new",
        ]);
        expect(
          entries.find((entry) => entry.id === "rules:named")?.extra,
        ).toEqual({ title: "Title" });
        expect(
          entries.find((entry) => entry.id === "rules:titled")?.extra,
        ).toEqual({ title: "Rule A" });
        expect(
          (
            await store.getPluginData(
              sessionId,
              "world-rules",
              "rules",
              "empty",
            )
          )?.value,
        ).toMatchObject({ content: "new", extra: null });
        expect(
          (
            await store.getPluginData(
              sessionId,
              "world-rules",
              "rules",
              "titled",
            )
          )?.value,
        ).toMatchObject({ content: "new", title: "Rule A", extra: null });
      } finally {
        await store.close();
      }
    },
  );

  it("imports plugin-data plus lorebook for +lorebook targets", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  rules:
    kind: yaml
    path: data/rules.yaml
    to: contract:world-rules.rules@1+lorebook
    key: id
`,
      files: {
        "data/rules.yaml":
          "id: rain-market\ntitle: The Rain Market\ncontent: Never reveal true names.\nkind: triggered\nkeys: [rain, market]\ncoordinate:\n  position: before_plugin\n",
      },
    });
    const store = await makeStore(["world-rules"]);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["world-rules"],
        registry: registry({ "world-rules": ["rules"] }),
      },
    });

    expect(result.written).toBe(2);
    expect(
      await store.getPluginData(
        "sess-1",
        "world-rules",
        "rules",
        "rain-market",
      ),
    ).toBeTruthy();
    expect(await store.listSessionLorebookEntries("sess-1")).toMatchObject([
      {
        id: "rules:rain-market",
        owner: { kind: "world" },
        content: "Never reveal true names.",
        keys: ["rain", "market"],
        strategy: "selective",
        position: "before_plugin",
        // The prompt names the rule by this; without it the model reads
        // "rules:rain-market" or the first keyword as the rule's title.
        extra: { title: "The Rain Market" },
      },
    ]);
  });

  it("keeps imported blueprint records separate from character domain effects", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  cast:
    kind: json
    path: data/cast.json
    to: contract:character.blueprints@1
    key: id
    effects:
      - characters
`,
      files: {
        "data/cast.json": JSON.stringify([
          {
            schemaVersion: 1,
            id: "mio",
            name: "Mio",
            role: "npc",
            attributes: { mood: "focused" },
          },
        ]),
      },
    });
    const store = await makeStore(["character-blueprint", "char-creator"]);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["character-blueprint", "char-creator"],
        registry: registry({
          "character-blueprint": ["blueprints", "characters"],
          "char-creator": ["characters"],
        }),
      },
    });

    expect(result.written).toBe(2);
    expect(await store.listCharacters("sess-1")).toMatchObject([
      { id: "mio", name: "Mio" },
    ]);
    expect(
      await store.getPluginData(
        "sess-1",
        "character-blueprint",
        "blueprints",
        "mio",
      ),
    ).toBeTruthy();
    expect(
      await store.listPluginData("sess-1", "char-creator", "characters"),
    ).toEqual([]);
  });

  it("accepts concise world-authored character records for char-creator", async () => {
    const pluginRoot = await mkdtemp(
      path.join(tmpdir(), "covel-char-creator-plugin-"),
    );
    await mkdir(path.join(pluginRoot, "schemas"), { recursive: true });
    await writeFile(
      path.join(pluginRoot, "schemas/characters.schema.json"),
      JSON.stringify({
        type: "object",
        required: ["id", "name"],
        properties: {
          id: { type: "string", minLength: 1 },
          name: { type: "string", minLength: 1 },
          type: { type: "string" },
        },
        additionalProperties: true,
      }),
    );
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  cast:
    kind: json
    path: data/cast.json
    to: contract:char-creator.characters@1
    key: id
`,
      files: {
        "data/cast.json": JSON.stringify({
          id: "mio",
          name: "Mio",
          type: "npc",
        }),
      },
    });
    const store = await makeStore(["char-creator"]);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["char-creator"],
        registry: registryWithSchema({
          "char-creator": { rootPath: pluginRoot, namespaces: ["characters"] },
        }),
      },
    });

    expect(result.written).toBe(1);
    expect(
      await store.getPluginData("sess-1", "char-creator", "characters", "mio"),
    ).toMatchObject({
      value: { id: "mio", name: "Mio", type: "npc" },
    });
  });

  it("skips disallowed media files before writing media index data", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
      files: {
        "media/portraits/readme.bin": "binary-ish",
      },
    });
    const store = await makeStore(["character-presence"]);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: ["character-presence"],
        registry: registry({ "character-presence": ["assets"] }),
      },
    });

    expect(result.written).toBe(0);
    expect(
      await store.listPluginData("sess-1", "character-presence", "assets"),
    ).toEqual([]);
  });

  it("skips media index writes when the indexTo plugin is inactive (warning, media unaffected)", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
      files: {
        "media/portraits/mio.png": "png-ish",
      },
    });
    const store = await makeStore([]);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins: [],
        registry: registry({ "character-presence": ["assets"] }),
      },
    });

    expect(result.diagnostics.some((d) => d.level === "error")).toBe(false);
    expect(
      result.diagnostics.some(
        (d) => d.level === "warning" && /No active receiver/.test(d.message),
      ),
    ).toBe(true);
    expect(
      await store.listPluginData("sess-1", "character-presence", "assets"),
    ).toEqual([]);
  });

  it.each(["uninstalled", "inactive"])(
    "preserves managed media and its references while the index receiver is %s",
    async (receiverState) => {
      const { worldsDir, worldRoot, worldId } = await makeWorld({
        descriptor: `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
        files: { "media/portraits/mio.png": "png-ish" },
      });
      const store = await makeStore(["character-presence"]);
      const mediaStore = createMemoryMediaStore();
      const options = {
        store,
        mediaStore,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
      };
      const preflight = {
        activePlugins: ["character-presence"],
        registry: registry({ "character-presence": ["assets"] }),
      };
      expect(
        await importWorldDataForSession({ ...options, preflight }),
      ).toMatchObject({ written: 1 });
      const data = await store.listPluginData(
        "sess-1",
        "character-presence",
        "assets",
      );
      const ledger = await store.listWorldDataImportLedger("sess-1");
      const refs = await mediaStore.listRefs();
      const assets = await mediaStore.listAssets();
      expect(refs).toHaveLength(1);
      expect(assets).toHaveLength(1);
      await rm(path.join(worldRoot, "media/portraits/mio.png"));
      for (const dryRun of [true, false]) {
        expect(
          await syncWorldDataForSession({
            ...options,
            dryRun,
            force: true,
            preflight: {
              activePlugins: [],
              registry:
                receiverState === "uninstalled"
                  ? registry({})
                  : preflight.registry,
            },
          }),
        ).toMatchObject({ planned: 0, deleted: 0, unchanged: 1 });
        expect(
          await store.listPluginData("sess-1", "character-presence", "assets"),
        ).toEqual(data);
        expect(await store.listWorldDataImportLedger("sess-1")).toEqual(ledger);
        expect(await mediaStore.listRefs()).toEqual(refs);
        expect(await mediaStore.listAssets()).toEqual(assets);
      }

      expect(
        await syncWorldDataForSession({ ...options, preflight }),
      ).toMatchObject({ deleted: 1 });
      expect(
        await store.listPluginData("sess-1", "character-presence", "assets"),
      ).toEqual([]);
      expect(await store.listWorldDataImportLedger("sess-1")).toEqual([]);
      expect(await mediaStore.listRefs()).toEqual([]);
    },
  );

  it("sync deletion removes only the current session ref for shared imported media", async () => {
    const { worldsDir, worldRoot, worldId } = await makeWorld({
      descriptor: `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
      files: {
        "media/portraits/mio.png": "png-ish",
      },
    });
    const store = createMemoryStore();
    await addSession(store, "sess-a", ["character-presence"], worldId);
    await addSession(store, "sess-b", ["character-presence"], worldId);
    const mediaStore = createMemoryMediaStore();
    const preflight = {
      activePlugins: ["character-presence"],
      registry: registry({ "character-presence": ["assets"] }),
    };

    for (const sessionId of ["sess-a", "sess-b"]) {
      const result = await importWorldDataForSession({
        store,
        mediaStore,
        sessionId,
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight,
      });
      expect(result.written).toBe(1);
    }

    const mediaRowB = await store.getPluginData(
      "sess-b",
      "character-presence",
      "assets",
      "mio.png",
    );
    const mediaValue = mediaRowB?.value as
      { ref?: { id?: unknown } } | undefined;
    const mediaId =
      typeof mediaValue?.ref?.id === "string" ? mediaValue.ref.id : undefined;
    expect(mediaId).toEqual(expect.any(String));
    expect(await mediaStore.isReferencedBy(mediaId!, "sess-a")).toBe(true);
    expect(await mediaStore.isReferencedBy(mediaId!, "sess-b")).toBe(true);

    await writeFile(
      path.join(worldRoot, "data/world.data.yaml"),
      `sources: {}
`,
    );
    const sync = await syncWorldDataForSession({
      store,
      mediaStore,
      sessionId: "sess-a",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      dryRun: false,
      preflight,
    });

    expect(sync).toMatchObject({
      imported: true,
      dryRun: false,
      upserted: 0,
      deleted: 1,
      conflicts: [],
    });
    expect(
      await store.getPluginData(
        "sess-a",
        "character-presence",
        "assets",
        "mio.png",
      ),
    ).toBeNull();
    expect(
      await store.getPluginData(
        "sess-b",
        "character-presence",
        "assets",
        "mio.png",
      ),
    ).toBeTruthy();
    expect(await mediaStore.lookup(mediaId!)).not.toBeNull();
    expect(await mediaStore.exists(mediaId!)).toBe(true);
    expect(await mediaStore.isReferencedBy(mediaId!, "sess-b")).toBe(true);
    expect(
      (await mediaStore.listRefs()).filter((ref) => ref.mediaId === mediaId),
    ).not.toContainEqual(expect.objectContaining({ sessionId: "sess-a" }));
  });

  it("sync keeps the reference of a picture the session's history still shows (F-165)", async () => {
    const { worldsDir, worldRoot, worldId } = await makeWorld({
      descriptor: `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
      files: { "media/portraits/mio.png": "png-ish" },
    });
    const store = createMemoryStore();
    await addSession(store, "sess-a", ["character-presence"], worldId);
    await addSession(store, "sess-b", ["character-presence"], worldId);
    const mediaStore = createMemoryMediaStore();
    const preflight = {
      activePlugins: ["character-presence"],
      registry: registry({ "character-presence": ["assets"] }),
    };
    for (const sessionId of ["sess-a", "sess-b"]) {
      await importWorldDataForSession({
        store,
        mediaStore,
        sessionId,
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight,
      });
    }
    const row = await store.getPluginData(
      "sess-b",
      "character-presence",
      "assets",
      "mio.png",
    );
    if (!row) throw new Error("expected the imported portrait row");
    const ref = (
      row.value as { ref: { id: string; mime: string; size: number } }
    ).ref;
    // sess-b only references the asset (sess-a owns it) and showed it once.
    await store.addMessage({
      id: "shown-portrait",
      sessionId: "sess-b",
      role: "assistant",
      content: "Mio waves.",
      metadata: { block: { image: ref } },
      createdAt: NOW,
    });
    await writeFile(
      path.join(worldRoot, "data/world.data.yaml"),
      `sources: {}
`,
    );

    const sync = await syncWorldDataForSession({
      store,
      mediaStore,
      sessionId: "sess-b",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      dryRun: false,
      preflight,
    });

    expect(sync).toMatchObject({ imported: true, deleted: 1 });
    expect(
      await store.getPluginData(
        "sess-b",
        "character-presence",
        "assets",
        "mio.png",
      ),
    ).toBeNull();
    expect((await mediaStore.lookup(ref.id))?.ownerSessionId).toBe("sess-a");
    expect(await mediaStore.isReferencedBy(ref.id, "sess-b")).toBe(true);
  });

  it("sync keeps the reference another index row with identical bytes still needs (F-165)", async () => {
    const { worldsDir, worldRoot, worldId } = await makeWorld({
      descriptor: `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
  extras:
    kind: media
    path: media/extras
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
      files: {
        "media/portraits/mio.png": "same-bytes",
        "media/extras/mio-copy.png": "same-bytes",
      },
    });
    const store = createMemoryStore();
    await addSession(store, "sess-a", ["character-presence"], worldId);
    await addSession(store, "sess-b", ["character-presence"], worldId);
    const mediaStore = createMemoryMediaStore();
    const preflight = {
      activePlugins: ["character-presence"],
      registry: registry({ "character-presence": ["assets"] }),
    };
    for (const sessionId of ["sess-a", "sess-b"]) {
      await importWorldDataForSession({
        store,
        mediaStore,
        sessionId,
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight,
      });
    }
    const kept = await store.getPluginData(
      "sess-b",
      "character-presence",
      "assets",
      "mio.png",
    );
    if (!kept) throw new Error("expected the imported portrait row");
    const mediaId = (kept.value as { ref: { id: string } }).ref.id;
    // A later version drops the second source; its file had the same bytes.
    await writeFile(
      path.join(worldRoot, "data/world.data.yaml"),
      `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
    );

    const sync = await syncWorldDataForSession({
      store,
      mediaStore,
      sessionId: "sess-b",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      dryRun: false,
      preflight,
    });

    expect(sync).toMatchObject({ imported: true, deleted: 1, upserted: 0 });
    expect(
      await store.getPluginData(
        "sess-b",
        "character-presence",
        "assets",
        "mio.png",
      ),
    ).toBeTruthy();
    expect(await mediaStore.isReferencedBy(mediaId, "sess-b")).toBe(true);
  });

  it("keeps media undeleted when a delete-sync transaction aborts", async () => {
    const { worldsDir, worldId, worldRoot } = await makeWorld({
      descriptor: `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
      files: { "media/portraits/mio.png": "png-ish" },
    });
    const store = createMemoryStore();
    await addSession(store, "sess-a", ["character-presence"], worldId);
    const mediaStore = createMemoryMediaStore();
    const preflight = {
      activePlugins: ["character-presence"],
      registry: registry({ "character-presence": ["assets"] }),
    };

    await importWorldDataForSession({
      store,
      mediaStore,
      sessionId: "sess-a",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight,
    });
    const assetsBefore = (await mediaStore.listAssets()).map((a) => a.id);
    expect(assetsBefore).toHaveLength(1);

    // Empty sources ⇒ the imported media's ledger goes to ledgersToDelete.
    await writeFile(
      path.join(worldRoot, "data/world.data.yaml"),
      `sources: {}
`,
    );

    // Fail the ledger delete INSIDE the transaction, after deleteLedgerTarget
    // has collected the media for post-commit deletion. A pre-fix build deleted
    // the file inside the transaction, so the rollback left the committed DB
    // row pointing at a now-missing asset.
    const failingStore = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "withTransaction") {
          return async (fn: (tx: unknown) => Promise<unknown>) =>
            store.withTransaction!(async (tx) => {
              const failingTx = new Proxy(tx as object, {
                get(t, p, r) {
                  if (p === "deleteWorldDataImportLedger") {
                    return async () => {
                      throw new Error("simulated ledger delete failure");
                    };
                  }
                  return Reflect.get(t, p, r);
                },
              });
              return fn(failingTx);
            });
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as DataStore;

    await expect(
      syncWorldDataForSession({
        store: failingStore,
        mediaStore,
        sessionId: "sess-a",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        dryRun: false,
        preflight,
      }),
    ).rejects.toThrow(/simulated ledger delete failure/);

    // The media survived: deletion was deferred to post-commit and the
    // transaction never committed, so the rolled-back DB row still resolves.
    expect((await mediaStore.listAssets()).map((a) => a.id)).toEqual(
      assetsBefore,
    );
  });

  it("imports bundled haruka academy data with real plugin schemas", async () => {
    const worldsDir = path.resolve(import.meta.dirname, "../../../../worlds");
    const worldId = "haruka-academy";
    const activePlugins = [
      "world-init",
      "chat-mode-narrator",
      "scene-stage",
      "guide",
      "character-blueprint",
      "living-world-rules",
      "branch-reply",
      "char-creator",
    ];
    const store = createMemoryStore();
    await store.createSession({
      phase: "playing",
      setupRuntimes: {},
      seats: [
        { id: "main", controller: "human", role: "player", characters: "auto" },
      ],
      metadata: {
        approvalScopeNonce: globalThis.crypto.randomUUID(),
        sessionIncarnationNonce: globalThis.crypto.randomUUID(),
      },
      id: "sess-haruka",
      worldId,
      status: "active",
      completedPlayerTurns: 0,

      locale: "zh-CN",
      activePlugins,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const pluginRegistry = await builtinPluginRegistry();
    const world = await loadSingleWorld(path.join(worldsDir, worldId));
    if (!world) throw new Error("Bundled world did not load");
    await store.createWorld(world);

    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-haruka",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins,
        registry: pluginRegistry,
      },
    });

    expect(result.written).toBeGreaterThan(0);
    expect(result.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(await store.listCharacters("sess-haruka")).not.toHaveLength(0);
    const festival = dimensionRecordSchema.parse(
      (
        await store.getPluginData(
          "sess-haruka",
          "world-init",
          "_dimensions",
          "festival",
        )
      )?.value,
    );
    const derive =
      festival.definition.schema.properties?.daysRemaining?.["x-derive"];
    if (derive?.start === undefined || derive.perUnit === undefined)
      throw new Error("Missing festival countdown derivation");
    const { start, perUnit } = derive;
    const remaining = (minute: number) => Math.round(start + perUnit * minute);
    for (let day = 0; day < 21; day += 1) {
      const midnight = 940 + day * 1440;
      expect(remaining(midnight - 1)).toBe(21 - day);
      expect(remaining(midnight)).toBe(20 - day);
    }
    expect(
      await store.listPluginData(
        "sess-haruka",
        "character-blueprint",
        "blueprints",
      ),
    ).not.toHaveLength(0);
    expect(
      await store.listPluginData("sess-haruka", "char-creator", "characters"),
    ).toHaveLength(0);
    expect(await store.listWorldDataImportLedger("sess-haruka")).toHaveLength(
      result.written,
    );
  });

  it("imports bundled world rule sources with real plugin schemas", async () => {
    const worldsDir = path.resolve(import.meta.dirname, "../../../../worlds");
    const pluginRegistry = await builtinPluginRegistry();

    // mistport ships a living-world-rules rule set, a character-blueprint cast
    // and portraits (media + presence); activate the plugins all its sources
    // target so the import is clean.
    const worldId = "mistport";
    const ruleSourceId = "rules-tide-mystery";
    const activePlugins = [
      "world-init",
      "living-world-rules",
      "character-blueprint",
      "char-creator",
    ];
    const sessionId = `sess-${worldId}`;
    const store = createMemoryStore();
    await store.createSession({
      phase: "playing",
      setupRuntimes: {},
      seats: [
        { id: "main", controller: "human", role: "player", characters: "auto" },
      ],
      metadata: {
        approvalScopeNonce: globalThis.crypto.randomUUID(),
        sessionIncarnationNonce: globalThis.crypto.randomUUID(),
      },
      id: sessionId,
      worldId,
      status: "active",
      completedPlayerTurns: 0,

      locale: "zh-CN",
      activePlugins,
      createdAt: NOW,
      updatedAt: NOW,
    });

    const result = await importWorldDataForSession({
      store,
      sessionId,
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight: {
        activePlugins,
        registry: pluginRegistry,
      },
    });

    expect(result.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(result.written).toBeGreaterThanOrEqual(6);
    expect(
      await store.listPluginData(sessionId, "living-world-rules", "rules"),
    ).toHaveLength(9);
    expect(await store.listSessionLorebookEntries(sessionId)).toHaveLength(22);
    expect(
      (await store.listWorldDataImportLedger(sessionId)).map(
        (row) => row.sourceId,
      ),
    ).toContain(ruleSourceId);
    expect(await store.listCharacters(sessionId)).not.toHaveLength(0);
  });

  it.each([
    ["lantern-barrow", "zh-CN", 6],
    ["mistport", "zh-CN", 7],
    ["mistport", "en-US", 7],
    ["haruka-academy", "zh-CN", 8],
    ["last-train", "en-US", 5],
    ["last-train", "zh-CN", 5],
  ] as const)(
    "materializes bundled %s portraits (%s) into the media store and links presence",
    async (worldId, locale, portraitCount) => {
      const worldsDir = path.resolve(import.meta.dirname, "../../../../worlds");
      const pluginRegistry = await builtinPluginRegistry();
      const activePlugins = [
        "world-init",
        "living-world-rules",
        "character-blueprint",
        "char-creator",
        "scene-stage",
      ];
      const sessionId = `sess-portraits-${worldId}-${locale}`;
      const worldRoot = path.join(worldsDir, worldId);
      // Bundled portrait assets are read through world-data conventions.
      const descriptor = await loadWorldDataDescriptor({
        worldRoot,
        worldId,
        conventions: conventionsOfPlugins(pluginRegistry),
      });
      expect(
        descriptor.diagnostics.filter(
          (diagnostic) => diagnostic.level === "error",
        ),
      ).toEqual([]);
      const mediaCollections = await Promise.all(
        descriptor.sources
          .filter((source) => source.descriptor.kind === "media")
          .map((source) =>
            collectMediaSourceFiles(
              source,
              path.resolve(
                source.pathOrigin.descriptorRoot,
                source.descriptor.path,
              ),
            ),
          ),
      );
      expect(
        mediaCollections.flatMap((collection) =>
          collection.diagnostics.filter(
            (diagnostic) => diagnostic.level === "error",
          ),
        ),
      ).toEqual([]);
      const expectedAssetIds = new Set(
        await Promise.all(
          mediaCollections
            .flatMap((collection) => collection.files)
            .map(async (file) =>
              createHash("sha256")
                .update(await readFile(file))
                .digest("hex"),
            ),
        ),
      );
      const store = createMemoryStore();
      const mediaStore = createMemoryMediaStore();
      await store.createSession({
        phase: "playing",
        setupRuntimes: {},
        seats: [
          {
            id: "main",
            controller: "human",
            role: "player",
            characters: "auto",
          },
        ],
        metadata: {
          approvalScopeNonce: globalThis.crypto.randomUUID(),
          sessionIncarnationNonce: globalThis.crypto.randomUUID(),
        },
        id: sessionId,
        worldId,
        status: "active",
        completedPlayerTurns: 0,

        locale,
        activePlugins,
        createdAt: NOW,
        updatedAt: NOW,
      });

      const result = await importWorldDataForSession({
        store,
        mediaStore,
        sessionId,
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        locale,
        preflight: { activePlugins, registry: pluginRegistry },
      });

      expect(result.diagnostics.filter((d) => d.level === "error")).toEqual([]);

      // Every portrait is content-addressed into the media store.
      const assetIds = new Set(
        (await mediaStore.listAssets()).map((a) => a.id),
      );
      expect(assetIds).toEqual(expectedAssetIds);

      // Every character has a presence record whose avatar + sprite resolve to a
      // stored asset — i.e. the portrait actually displays for that character.
      const presence = await store.listPluginData(
        sessionId,
        "character-blueprint",
        "presence",
      );
      expect(presence).toHaveLength(portraitCount);
      if (worldId === "mistport" && locale === "en-US") {
        expect(presence.map((record) => record.value)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ displayName: "Lin Yuanzhou" }),
          ]),
        );
      }
      for (const rec of presence) {
        const value = rec.value as {
          avatar?: { id?: string };
          sprite?: { id?: string };
        };
        expect(assetIds.has(value.avatar?.id ?? "")).toBe(true);
        expect(assetIds.has(value.sprite?.id ?? "")).toBe(true);
      }
    },
  );
});

describe("world data sync compare-and-swap", () => {
  // The conflict scan runs before the apply transaction opens. Anything it
  // declared unmodified can be edited in that window — by a turn, or by
  // another HTTP writer — and a `force: false` sync would then overwrite an
  // edit it just cleared. The transaction re-reads each target's hash and
  // aborts if it moved.
  async function seedManagedRow() {
    const { worldsDir, worldId, worldRoot } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/facts.json
    to: contract:world-notes.facts@1
    key: id
`,
      files: {
        "data/facts.json": JSON.stringify([{ id: "gate", content: "v1" }]),
      },
    });
    const store = await makeStore(["world-notes"]);
    const preflight = {
      activePlugins: ["world-notes"],
      registry: registry({ "world-notes": ["facts"] }),
    };

    await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      preflight,
    });

    // World package moves on, so the sync has real work to do.
    await writeFile(
      path.join(worldRoot, "data/facts.json"),
      JSON.stringify([{ id: "gate", content: "v2" }]),
    );
    return { store, worldsDir, worldId, preflight };
  }

  it("aborts when a managed row changes between the scan and the transaction", async () => {
    const { store, worldsDir, worldId, preflight } = await seedManagedRow();

    // Simulate the racing edit: the conflict scan reads the row through the
    // store, so mutate it the moment that read happens.
    const realGet = store.getPluginData.bind(store);
    let raced = false;
    store.getPluginData = (async (...args: Parameters<typeof realGet>) => {
      const row = await realGet(...args);
      if (!raced && row) {
        raced = true;
        const now = new Date().toISOString();
        await realGet(...args); // keep ordering readable
        await store.setPluginData({
          id: `sess-1:world-notes:facts:gate`,
          sessionId: "sess-1",
          pluginId: "world-notes",
          namespace: "facts",
          key: "gate",
          value: { id: "gate", content: "player edit" },
          createdAt: now,
          updatedAt: now,
        });
      }
      return row;
    }) as typeof store.getPluginData;

    await expect(
      syncWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        dryRun: false,
        force: false,
        preflight,
      }),
    ).rejects.toBeInstanceOf(WorldDataSyncConflictError);

    // The racing edit survives — the sync rolled back rather than clobbering it.
    const row = await realGet("sess-1", "world-notes", "facts", "gate");
    expect(row).not.toBeNull();
    expect((row!.value as { content: string }).content).toBe("player edit");
  });

  it("applies normally when nothing races", async () => {
    const { store, worldsDir, worldId, preflight } = await seedManagedRow();

    const sync = await syncWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId,
      worldsDirs: [worldsDir],
      now: NOW,
      dryRun: false,
      force: false,
      preflight,
    });

    expect(sync.conflicts).toEqual([]);
    const row = await store.getPluginData(
      "sess-1",
      "world-notes",
      "facts",
      "gate",
    );
    expect(row).not.toBeNull();
    expect((row!.value as { content: string }).content).toBe("v2");
  });
});

describe("plugin data in character records", () => {
  /** The bundled plugin that names `blueprint` for its roleplay notes. */
  async function notesRegistry() {
    const pluginsRoot = path.resolve(
      import.meta.dirname,
      "../../../../plugins",
    );
    const registry = createPluginRegistry();
    for (const discovery of await discoverPlugins(pluginsRoot)) {
      if (discovery.id !== "character-blueprint") continue;
      const { manifests, packageManifest } =
        await loadPluginDefinition(discovery);
      registry.register({
        id: discovery.id,
        summary: {
          id: discovery.id,
          name: discovery.id,
          description: "",
          kind: "plugin",
          runtimeCount: manifests.length,
        },
        rootPath: discovery.rootPath,
        source: "builtin",
        manifests,
        packageManifest,
        status: "registered",
      });
    }
    return registry;
  }

  const mara = {
    id: "npc-mara",
    name: "玛拉",
    type: "npc",
    description: "港务局书记。",
    fields: { faction: "港务局" },
    blueprint: {
      persona: { voice: "短句，先要证据。", secrets: ["她烧了旧账。"] },
      dialogueExamples: [{ id: "first", character: "先给我看那一页。" }],
      scenarioDefaults: { relationships: { "npc-rook": "对手" } },
    },
  };
  const rook = { id: "npc-rook", name: "鲁克", type: "npc" };

  async function castWorld(
    characters: readonly unknown[],
    overlay?: readonly unknown[],
  ): Promise<{ worldsDir: string; worldId: string }> {
    const worldsDir = await mkdtemp(path.join(tmpdir(), "covel-cast-world-"));
    const worldId = "cast-world";
    const worldRoot = path.join(worldsDir, worldId);
    await mkdir(path.join(worldRoot, "characters"), { recursive: true });
    await writeFile(
      path.join(worldRoot, "world.yaml"),
      "name: 港口\nsummary: 港口\ndefaultLocale: zh-CN\n",
    );
    await writeFile(path.join(worldRoot, "WORLD.md"), "# 港口\n");
    await writeFile(
      path.join(worldRoot, "characters/characters.json"),
      JSON.stringify(characters),
    );
    if (overlay) {
      await writeFile(
        path.join(worldRoot, "world.en-US.yaml"),
        "name: Harbor\nsummary: Harbor\n",
      );
      await writeFile(path.join(worldRoot, "WORLD.en-US.md"), "# Harbor\n");
      await writeFile(
        path.join(worldRoot, "characters/characters.en-US.json"),
        JSON.stringify(overlay),
      );
    }
    return { worldsDir, worldId };
  }

  async function importCast(
    world: { worldsDir: string; worldId: string },
    activePlugins: readonly string[],
    locale = "zh-CN",
    store?: DataStore,
  ) {
    store ??= await makeStore(activePlugins);
    const result = await importWorldDataForSession({
      store,
      sessionId: "sess-1",
      worldId: world.worldId,
      worldsDirs: [world.worldsDir],
      now: NOW,
      locale,
      preflight: { registry: await notesRegistry(), activePlugins },
    });
    return { store, result };
  }

  it("delivers a character's notes to the plugin that names them, keyed by the character's id", async () => {
    const { store, result } = await importCast(await castWorld([mara, rook]), [
      "character-blueprint",
    ]);
    expect(result.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    const characters = await store.listCharacters("sess-1");
    expect(characters.map(({ id }) => id)).toEqual(["npc-mara", "npc-rook"]);
    // The record keeps the kernel's fields; the notes are the plugin's.
    expect(characters[0]).toMatchObject({
      name: "玛拉",
      description: "港务局书记。",
      fields: { faction: "港务局" },
    });
    expect(characters[0]).not.toHaveProperty("blueprint");
    expect(
      await store.listPluginData("sess-1", "character-blueprint", "blueprints"),
    ).toEqual([
      expect.objectContaining({ key: "npc-mara", value: mara.blueprint }),
    ]);
    expect(
      (await store.listWorldDataImportLedger("sess-1")).map(
        ({ target, key }) => `${target}:${key}`,
      ),
    ).toEqual(
      expect.arrayContaining([
        "characters:npc-mara",
        "characters:npc-rook",
        "contract:character.blueprints@1:npc-mara",
      ]),
    );
  });

  it("imports several player characters across the world's sources", async () => {
    const { store, result } = await importCast(
      await castWorld([
        { id: "pc-ada", name: "艾达", type: "player" },
        { id: "pc-lin", name: "林", type: "player" },
        rook,
      ]),
      [],
    );
    expect(result.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(
      (await store.listCharacters("sess-1")).map(({ id, type }) => [id, type]),
    ).toEqual([
      ["pc-ada", "player"],
      ["pc-lin", "player"],
      ["npc-rook", "npc"],
    ]);
  });

  it("creates the same characters without the plugin, and leaves the notes out", async () => {
    const { store, result } = await importCast(
      await castWorld([mara, rook]),
      [],
    );
    expect(result.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    const characters = await store.listCharacters("sess-1");
    expect(characters).toEqual([
      expect.objectContaining({
        id: "npc-mara",
        name: "玛拉",
        fields: { faction: "港务局" },
      }),
      expect.objectContaining({ id: "npc-rook", name: "鲁克" }),
    ]);
    expect(characters[0]).not.toHaveProperty("blueprint");
    expect(
      await store.listPluginData("sess-1", "character-blueprint", "blueprints"),
    ).toEqual([]);
  });

  it("imports the translation of the notes for a session in the overlay's language", async () => {
    const { store, result } = await importCast(
      await castWorld(
        [mara, rook],
        [
          {
            id: "npc-mara",
            name: "Mara",
            description: "Harbor clerk.",
            blueprint: {
              persona: {
                voice: "Short sentences; evidence first.",
                secrets: ["She burned the old ledger."],
              },
              dialogueExamples: [
                { id: "first", character: "Show me the page first." },
              ],
              scenarioDefaults: { relationships: { "npc-rook": "rival" } },
            },
          },
          { id: "npc-rook", name: "Rook" },
        ],
      ),
      ["character-blueprint"],
      "en-US",
    );
    expect(result.diagnostics.filter((d) => d.level === "error")).toEqual([]);
    expect(
      (await store.listCharacters("sess-1")).map(({ name }) => name),
    ).toEqual(["Mara", "Rook"]);
    expect(
      (
        await store.getPluginData(
          "sess-1",
          "character-blueprint",
          "blueprints",
          "npc-mara",
        )
      )?.value,
    ).toEqual({
      persona: {
        voice: "Short sentences; evidence first.",
        secrets: ["She burned the old ledger."],
      },
      dialogueExamples: [{ id: "first", character: "Show me the page first." }],
      scenarioDefaults: { relationships: { "npc-rook": "rival" } },
    });
  });

  it("rejects notes that repeat the record's name, before writing anything", async () => {
    const store = await makeStore(["character-blueprint"]);
    await expect(
      importCast(
        await castWorld([
          { ...mara, blueprint: { ...mara.blueprint, name: "玛拉" } },
          rook,
        ]),
        ["character-blueprint"],
        "zh-CN",
        store,
      ),
    ).rejects.toThrow(
      /\(id "npc-mara"\) field "blueprint" of source "characters", for plugin "character-blueprint" namespace "blueprints", failed schema validation/,
    );
    expect(await store.listCharacters("sess-1")).toEqual([]);
  });
});

describe("syncWorldDataForSession dimensionOnly and deferMediaFinalize", () => {
  it("ignores non-dimension writes when dimensionOnly is true with a full prepared plan", async () => {
    const { worldsDir, worldRoot, worldId } = await makeWorld({
      descriptor: `sources:
  facts:
    kind: json
    path: data/fact.json
    to: contract:world-notes.facts@1+lorebook
    key: id
    effects: [characters]
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
      files: {
        "data/fact.json": JSON.stringify({
          id: "hero",
          name: "Original Hero",
          content: "Original lore",
        }),
        "media/portraits/mio.png": "png-v1",
      },
    });
    const dimRegistry = createPluginRegistry();
    await registerDimensionProvider(dimRegistry);
    const fullRegistry = registryEntries([
      ...dimRegistry.getAll().values(),
      ...registry({
        "world-notes": ["facts"],
        "character-presence": ["assets"],
      })
        .getAll()
        .values(),
    ]);
    const activePlugins = ["world-init", "world-notes", "character-presence"];
    const store = await makeStore(activePlugins);
    const mediaStore = createMemoryMediaStore();
    const staminaDef = (initialValue: number) => ({
      name: "Stamina",
      schema: { type: "integer", minimum: 0 },
      initialValue,
    });
    try {
      await store.upsertWorld({
        id: worldId,
        name: "Demo",
        description: "",
        metadata: { dimensions: { stamina: staminaDef(3) } },
        createdAt: NOW,
      });
      const preflight = { activePlugins, registry: fullRegistry };
      const baseOptions = {
        store,
        mediaStore,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        preflight,
      };
      const initial = await importWorldDataForSession(baseOptions);
      expect(initial.written).toBe(5);

      // Edit live non-dimension session records (character, lorebook, plugin-data).
      const existingChar = (await store.listCharacters("sess-1"))[0]!;
      await store.upsertCharacter({ ...existingChar, name: "Edited Hero" });
      const existingLore = (
        await store.listSessionLorebookEntries("sess-1")
      )[0]!;
      await store.upsertLorebookEntries([
        { ...existingLore, content: "Edited lore" },
      ]);
      await store.setPluginData({
        id: "edited-note",
        sessionId: "sess-1",
        pluginId: "world-notes",
        namespace: "facts",
        key: "hero",
        value: { id: "hero", name: "Edited Hero", content: "Edited note" },
        createdAt: NOW,
        updatedAt: NOW,
      });
      const mediaBefore = await store.getPluginData(
        "sess-1",
        "character-presence",
        "assets",
        "mio.png",
      );
      const nonDimLedgersBefore = (
        await store.listWorldDataImportLedger("sess-1")
      ).filter((row) => row.namespace !== "_dimensions");

      // Update world files AND dimension definition so a full prepared plan has
      // writes across characters, lorebook, plugin-data, media-index, and dimensions.
      await writeFile(
        path.join(worldRoot, "data/fact.json"),
        JSON.stringify({
          id: "hero",
          name: "World Hero v2",
          content: "World lore v2",
        }),
      );
      await writeFile(
        path.join(worldRoot, "media/portraits/mio.png"),
        "png-v2",
      );
      await store.upsertWorld({
        id: worldId,
        name: "Demo",
        description: "",
        metadata: { dimensions: { stamina: staminaDef(5) } },
        createdAt: NOW,
      });

      const fullPrepared = await prepareWorldDataSyncForSession({
        ...baseOptions,
        dimensionOnly: false,
      });
      expect(new Set(fullPrepared.plan.writes.map((w) => w.kind))).toEqual(
        new Set(["character", "lorebook", "plugin-data", "media-index"]),
      );
      expect(fullPrepared.plan.writes.length).toBe(5);

      const drySync = await syncWorldDataForSession({
        ...baseOptions,
        prepared: fullPrepared,
        dimensionOnly: true,
        dryRun: true,
      });
      expect(drySync).toMatchObject({
        planned: 1,
        upserted: 1,
        deleted: 0,
        unchanged: 0,
        conflicts: [],
      });

      const appliedSync = await syncWorldDataForSession({
        ...baseOptions,
        prepared: fullPrepared,
        dimensionOnly: true,
        dryRun: false,
      });
      expect(appliedSync).toMatchObject({
        planned: 1,
        upserted: 1,
        deleted: 0,
        unchanged: 0,
        conflicts: [],
      });

      // Dimension updated to initialValue 5.
      expect(
        (
          await store.getPluginData(
            "sess-1",
            "world-init",
            "_dimensions",
            "stamina",
          )
        )?.value,
      ).toMatchObject({ value: 5, version: 2 });

      // Non-dimension live session records and their ledgers were untouched.
      expect((await store.listCharacters("sess-1"))[0]?.name).toBe(
        "Edited Hero",
      );
      expect(
        (await store.listSessionLorebookEntries("sess-1"))[0]?.content,
      ).toBe("Edited lore");
      expect(
        (await store.getPluginData("sess-1", "world-notes", "facts", "hero"))
          ?.value,
      ).toEqual({ id: "hero", name: "Edited Hero", content: "Edited note" });
      expect(
        await store.getPluginData(
          "sess-1",
          "character-presence",
          "assets",
          "mio.png",
        ),
      ).toEqual(mediaBefore);
      expect(
        (await store.listWorldDataImportLedger("sess-1")).filter(
          (row) => row.namespace !== "_dimensions",
        ),
      ).toEqual(nonDimLedgersBefore);
    } finally {
      await store.close();
      await rm(worldsDir, { recursive: true, force: true });
    }
  });

  it("defers media finalization during syncWorldDataForSession when deferMediaFinalize is true", async () => {
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  portraits:
    kind: media
    path: media/portraits
    to: media
    indexTo: contract:character.portrait-assets@1
    key: filename
`,
      files: {
        "media/portraits/mio.png": "png-deferred",
      },
    });
    const store = await makeStore(["character-presence"]);
    const mediaStore = createMemoryMediaStore();
    const claimSpy = vi.spyOn(mediaStore, "claimAssets");
    const preflight = {
      activePlugins: ["character-presence"],
      registry: registry({ "character-presence": ["assets"] }),
    };
    try {
      const result = await syncWorldDataForSession({
        store,
        mediaStore,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        dryRun: false,
        deferMediaFinalize: true,
        preflight,
      });

      expect(result.upserted).toBe(1);
      expect(result.mediaRefs).toHaveLength(1);
      const ref = result.mediaRefs[0]!;
      expect(ref.temporarySessionId.startsWith(MEDIA_PIN_REF_PREFIX)).toBe(
        true,
      );
      expect(claimSpy).not.toHaveBeenCalled();
      expect(await mediaStore.isReferencedBy(ref.id, "sess-1")).toBe(false);
      expect(
        await mediaStore.isReferencedBy(ref.id, ref.temporarySessionId),
      ).toBe(true);
      expect(
        (await mediaStore.cleanup(new Set(), { maxAgeMs: 0 })).deleted,
      ).toBe(0);

      // Caller explicitly finalizes the deferred media refs afterwards.
      await finalizeWorldDataMediaRefs({ mediaStore, refs: result.mediaRefs });
      expect(claimSpy).toHaveBeenCalledTimes(1);
      expect(await mediaStore.isReferencedBy(ref.id, "sess-1")).toBe(true);
      expect(
        await mediaStore.isReferencedBy(ref.id, ref.temporarySessionId),
      ).toBe(false);
    } finally {
      await store.close();
      await rm(worldsDir, { recursive: true, force: true });
    }
  });

  it("prefetches session characters and lorebook once across bulk imports and syncs", async () => {
    const characters = Array.from({ length: 12 }, (_, idx) => ({
      id: `npc-${idx}`,
      name: `Traveler ${idx}`,
      type: "npc",
      description: `Member ${idx}`,
    }));
    const lorebook = Array.from({ length: 12 }, (_, idx) => ({
      id: `lore-${idx}`,
      keys: [`key-${idx}`],
      content: `Fact ${idx}`,
      strategy: "selective",
    }));
    const { worldsDir, worldId } = await makeWorld({
      descriptor: `sources:
  characters:
    kind: json
    path: data/characters.json
    to: characters
    key: id
  lorebook:
    kind: json
    path: data/lorebook.json
    to: lorebook
    key: id
`,
      files: {
        "data/characters.json": JSON.stringify(characters),
        "data/lorebook.json": JSON.stringify(lorebook),
      },
    });
    const store = await makeStore([]);
    const listCharsSpy = vi.spyOn(store, "listCharacters");
    const listLoreSpy = vi.spyOn(store, "listSessionLorebookEntries");
    const preflight = {
      activePlugins: [],
      registry: registry({}),
    };
    try {
      const synced = await syncWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        dryRun: false,
        preflight,
      });
      expect(synced.upserted).toBe(24);
      // Bounded constant reads (pre-scan + transaction cache), never O(N) per row.
      expect(listCharsSpy.mock.calls.length).toBeLessThanOrEqual(4);
      expect(listLoreSpy.mock.calls.length).toBeLessThanOrEqual(4);

      listCharsSpy.mockClear();
      listLoreSpy.mockClear();

      // Re-sync with modified entries exercises CAS reads inside ledger checks.
      await writeFile(
        path.join(worldsDir, worldId, "data/characters.json"),
        JSON.stringify(
          characters.map((c) => ({ ...c, description: `${c.description} v2` })),
        ),
      );
      await writeFile(
        path.join(worldsDir, worldId, "data/lorebook.json"),
        JSON.stringify(
          lorebook.map((l) => ({ ...l, content: `${l.content} v2` })),
        ),
      );
      const updated = await syncWorldDataForSession({
        store,
        sessionId: "sess-1",
        worldId,
        worldsDirs: [worldsDir],
        now: NOW,
        dryRun: false,
        preflight,
      });
      expect(updated.upserted).toBe(24);
      expect(listCharsSpy.mock.calls.length).toBeLessThanOrEqual(4);
      expect(listLoreSpy.mock.calls.length).toBeLessThanOrEqual(4);
    } finally {
      await store.close();
      await rm(worldsDir, { recursive: true, force: true });
    }
  });
});
