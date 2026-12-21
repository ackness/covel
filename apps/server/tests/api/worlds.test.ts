import { publishTestWorld } from "../helpers/world-data-import.js";
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { access, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createEventBus } from "@covel/events";
import type { MemorySystem } from "@covel/memory";
import { type DataStore, type MediaStore } from "@covel/store";
import { createMemoryStore } from "@covel/store/memory";
import {
  createPluginRegistry,
  parsePluginMd,
  type PluginRegistry,
} from "@covel/plugin-loader";
import { worldRoutes } from "../../src/routes/api/worlds.js";
import {
  createInProcessSessionLock,
  type SessionLock,
} from "../../src/lib/session-lock.js";

type Env = {
  Variables: {
    store: DataStore;
    eventBus: ReturnType<typeof createEventBus>;
    pluginRegistry: PluginRegistry;
    mediaStore?: MediaStore;
    memorySystem?: MemorySystem;
    worldsDirs?: readonly string[];
    covelHome?: string;
    sessionLock: SessionLock;
  };
};

function createTestApp(
  store: DataStore,
  pluginRegistry: PluginRegistry,
  options: {
    mediaStore?: MediaStore;
    memorySystem?: MemorySystem;
    sessionLock?: SessionLock;
    worldsDirs?: readonly string[];
    covelHome?: string;
  } = {},
): Hono<Env> {
  const eventBus = createEventBus();
  const sessionLock = options.sessionLock ?? createInProcessSessionLock();
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("store", store);
    c.set("eventBus", eventBus);
    c.set("pluginRegistry", pluginRegistry);
    c.set("sessionLock", sessionLock);
    if (options.mediaStore) c.set("mediaStore", options.mediaStore);
    if (options.memorySystem) c.set("memorySystem", options.memorySystem);
    if (options.worldsDirs) c.set("worldsDirs", options.worldsDirs);
    if (options.covelHome) c.set("covelHome", options.covelHome);
    await next();
  });
  app.route("/api/worlds", worldRoutes);
  return app;
}

function makeDimensions(regionName: string, factionName: string) {
  return {
    geography: {
      name: "geography",
      schema: {},
      initialValue: {
        regions: [
          {
            name: regionName,
            description: `${regionName} description`,
            climate: "temperate",
          },
        ],
      },
    },
    factions: {
      name: "factions",
      schema: {},
      initialValue: [
        {
          id: "guild",
          name: factionName,
          description: `${factionName} description`,
          type: "guild" as const,
          influence: "minor" as const,
        },
      ],
    },
  };
}

async function registryWithDataPlugin(
  id: string,
  namespace: string,
  contract: string,
): Promise<PluginRegistry> {
  const rootPath = await mkdtemp(path.join(tmpdir(), "covel-data-plugin-"));
  await mkdir(path.join(rootPath, "schemas"));
  await writeFile(
    path.join(rootPath, "schemas", `${namespace}.schema.json`),
    "{}",
  );
  const registry = createPluginRegistry();
  registry.register({
    id,
    rootPath,
    source: "builtin",
    summary: {
      id,
      name: id,
      description: "",
      kind: "plugin",
      runtimeCount: 0,
    },
    packageManifest: parsePluginMd(
      `---\nid: ${id}\nkind: plugin\ndescription: Fixture\ncontributes:\n  data:\n    ${namespace}:\n      version: 1\n      schema: ./schemas/${namespace}.schema.json\n      accepts: [${contract}]\n---\n`,
      `${id}/PLUGIN.md`,
    ),
    status: "registered",
  });
  return registry;
}

describe("world routes", () => {
  let store: DataStore;
  let app: Hono<Env>;

  beforeEach(() => {
    store = createMemoryStore();
    const pluginRegistry = createPluginRegistry();
    app = createTestApp(store, pluginRegistry);
  });

  it("GET /api/worlds lists summaries and GET /api/worlds/:id returns the full record", async () => {
    const now = new Date().toISOString();
    await store.upsertWorld({
      id: "world-full",
      name: "Full",
      description: "Summary text",
      lore: "The long lore.",
      dimensions: makeDimensions("Reach", "Guild"),
      metadata: {
        source: "file",
        accentColor: "#336699",
        embeddedCharacters: [{ id: "c1", name: "C" }],
        localizedText: { name: { en: "Full" }, lore: { en: "Lore" } },
      },
      createdAt: now,
      updatedAt: now,
    });

    const listed = (await (await app.request("/api/worlds")).json()) as {
      items: Record<string, unknown>[];
    };
    const item = listed.items.find((world) => world.id === "world-full")!;
    expect(item).not.toHaveProperty("lore");
    expect(item).not.toHaveProperty("dimensions");
    expect(item.metadata).toEqual({
      source: "file",
      accentColor: "#336699",
      localizedText: { name: { en: "Full" } },
    });

    const full = (await (
      await app.request("/api/worlds/world-full")
    ).json()) as {
      lore: string;
      metadata: Record<string, unknown>;
    };
    expect(full.lore).toBe("The long lore.");
    expect(full.metadata).not.toHaveProperty("embeddedCharacters");
  });

  it("POST /api/worlds mints an id when omitted", async () => {
    const res = await app.request("/api/worlds", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Player World", description: "Created" }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; name: string };
    expect(body).toMatchObject({ name: "Player World" });
    expect(body.id).toMatch(/^world-[a-f0-9]{8}$/);
    expect(await store.getWorld(body.id)).not.toBeNull();
  });

  it("POST /api/worlds does not overwrite an existing id", async () => {
    const now = new Date().toISOString();
    await store.upsertWorld({
      id: "world-1",
      name: "Original",
      description: "Keep me",
      createdAt: now,
      updatedAt: now,
    });

    const res = await app.request("/api/worlds", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "world-1",
        name: "Replacement",
        description: "Overwrite",
      }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "world_already_exists",
    });
    expect(await store.getWorld("world-1")).toMatchObject({
      name: "Original",
      description: "Keep me",
    });
  });

  it("PATCH /api/worlds/:id accepts top-level dimensions and preserves sibling metadata", async () => {
    const now = new Date().toISOString();
    await store.upsertWorld({
      id: "world-1",
      name: "World 1",
      description: "desc",
      metadata: {
        dimensions: makeDimensions("Old Reach", "Old Guild"),
        publishing: { status: "draft" },
      },
      createdAt: now,
      updatedAt: now,
    });

    const res = await app.request("/api/worlds/world-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dimensions: makeDimensions("New Reach", "Guild"),
      }),
    });

    expect(res.status).toBe(200);
    const world = await store.getWorld("world-1");
    const metadata = world?.metadata as Record<string, unknown>;
    expect(metadata.publishing).toEqual({ status: "draft" });
    expect(metadata.dimensions).toEqual(makeDimensions("New Reach", "Guild"));
    expect(world?.dimensions).toEqual(makeDimensions("New Reach", "Guild"));
    expect((await res.json()).dimensions).toEqual(
      makeDimensions("New Reach", "Guild"),
    );
  });

  it("DELETE /api/worlds/:id removes generated-file world packages", async () => {
    const worldsDir = await mkdtemp(path.join(tmpdir(), "covel-delete-world-"));
    const worldRoot = path.join(worldsDir, "generated-world");
    await mkdir(worldRoot, { recursive: true });
    await writeFile(
      path.join(worldRoot, "world.yaml"),
      "id: generated-world\n",
      "utf8",
    );
    app = createTestApp(store, {} as PluginRegistry, {
      worldsDirs: [worldsDir],
    });
    const now = new Date().toISOString();
    await store.upsertWorld({
      id: "generated-world",
      name: "Generated",
      description: "desc",
      metadata: {
        source: "generated-file",
        storage: { scope: "server", backend: "file", path: worldsDir },
      },
      createdAt: now,
      updatedAt: now,
    });

    const res = await app.request("/api/worlds/generated-world", {
      method: "DELETE",
    });

    expect(res.status).toBe(200);
    await expect(access(worldRoot)).rejects.toThrow();
    expect(await store.getWorld("generated-world")).toBeNull();
  });

  it("DELETE /api/worlds/:id removes a world created through the API", async () => {
    const create = await app.request("/api/worlds", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "player-world",
        name: "Player World",
        description: "Created from the world endpoint",
      }),
    });
    expect(create.status).toBe(201);

    const remove = await app.request("/api/worlds/player-world", {
      method: "DELETE",
    });

    expect(remove.status).toBe(200);
    expect(await store.getWorld("player-world")).toBeNull();
  });

  it("DELETE /api/worlds/:id rejects a built-in file world", async () => {
    const now = new Date().toISOString();
    await store.upsertWorld({
      id: "built-in-world",
      name: "Built-in",
      description: "Repository managed",
      metadata: { source: "file" },
      createdAt: now,
      updatedAt: now,
    });

    const patch = await app.request("/api/worlds/built-in-world", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Edited",
        metadata: { source: "generated", storage: { backend: "memory" } },
      }),
    });
    expect(patch.status).toBe(200);
    // The origin stays; the edit marks the record so a reload keeps it.
    expect((await patch.json()).metadata).toEqual({
      source: "file",
      packageModified: true,
    });

    const remove = await app.request("/api/worlds/built-in-world", {
      method: "DELETE",
    });

    expect(remove.status).toBe(403);
    expect(await store.getWorld("built-in-world")).not.toBeNull();
  });

  it.each(["world-data/preflight"])(
    "rejects null body for %s",
    async (suffix) => {
      const response = await app.request(`/api/worlds/test-world/${suffix}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null",
      });
      expect(response.status).toBe(400);
    },
  );

  it("POST /api/worlds/:id/world-data/preflight reports a read-only import plan", async () => {
    await publishTestWorld(store, "preflight-world", {
      records: [
        { contract: "world.facts@1", key: "one", value: { text: "test" } },
      ],
    });
    const pluginRegistry = await registryWithDataPlugin(
      "world-notes",
      "facts",
      "world.facts@1",
    );
    // Record every store call so the read-only claim covers any write the
    // route might make, whatever session id it used.
    const storeCalls: string[] = [];
    const recordingStore = new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== "function" || typeof prop !== "string") {
          return value;
        }
        return (...args: unknown[]) => {
          storeCalls.push(prop);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    app = createTestApp(recordingStore, pluginRegistry, {});

    const res = await app.request(
      "/api/worlds/preflight-world/world-data/preflight",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plugins: ["world-notes"] }),
      },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      imported: boolean;
      planned: number;
      diagnostics: Array<{ level: string; message: string }>;
      targets: Array<{ target: string; pluginId?: string; namespace?: string }>;
    };
    expect(body.imported).toBe(true);
    expect(body.planned).toBe(1);
    expect(body.diagnostics.filter((item) => item.level === "error")).toEqual(
      [],
    );
    expect(body.targets).toMatchObject([
      {
        target: "contract:world.facts@1",
        pluginId: "world-notes",
        namespace: "facts",
      },
    ]);
    expect(storeCalls.length).toBeGreaterThan(0);
    expect(
      storeCalls.filter((name) => !/^(get|list|has|find)/.test(name)),
    ).toEqual([]);
    expect(await store.listSessions()).toEqual([]);
  });
});
