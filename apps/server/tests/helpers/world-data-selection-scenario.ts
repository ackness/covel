import { Hono } from "hono";
import { expect } from "vitest";
import { createRpcApprovalGate } from "@covel/approval";
import type { DataStore } from "@covel/store";
import { sessionRoutes } from "../../src/routes/api/session.js";
import { worldRoutes } from "../../src/routes/api/worlds.js";
import { createInProcessSessionLock } from "../../src/lib/session-lock.js";
import { datasetWriteFixture } from "./dataset-write-fixture.js";
import { loadWorldForPublication } from "../../src/world-seed-loader.js";
import { savePublication } from "../../src/world-data/v2-publisher.js";
import { makeErrorHandler } from "../../src/api-error.js";

export async function worldDataSelectionScenario(
  store: DataStore,
  portable: boolean,
) {
  const f = await datasetWriteFixture();
  const app = new Hono();
  const lock = createInProcessSessionLock(),
    gate = createRpcApprovalGate();
  const worldId = f.options.worldId;
  app.onError(makeErrorHandler("world", false));
  app.use("*", async (c, next) => {
    c.set("store", store);
    c.set("pluginRegistry", f.registry);
    c.set("sessionLock", lock);
    c.set("rpcApprovalGate", gate);
    c.set("activatePluginServerCode", async () => {});
    c.set("worldsDirs", portable ? [] : f.options.worldsDirs);
    await next();
  });
  app.route("/sessions", sessionRoutes);
  app.route("/worlds", worldRoutes);
  try {
    const publication = await loadWorldForPublication(f.worldRoot, {
      registry: f.registry,
    });
    await savePublication(store, publication);
    const start = (id: string, excludedPlugins: string[]) =>
      app.request("/sessions", {
        method: "POST",
        body: JSON.stringify({ worldId, id, excludedPlugins }),
      });
    expect((await start("first", [])).status).toBe(201);
    expect((await store.getSession("first"))?.activePlugins).toEqual(["probe"]);
    expect(await store.listPluginData("first", "probe")).toHaveLength(2);
    expect((await start("second", ["probe"])).status).toBe(201);
    expect(await store.listPluginData("second", "probe")).toEqual([]);
    await f.records([{ id: "later", text: "after" }]);
    await savePublication(
      store,
      await loadWorldForPublication(f.worldRoot, { registry: f.registry }),
    );
    const toggle = (method: string) =>
      app.request("/sessions/second/plugins/probe", { method });
    f.policy(["delete"]);
    expect((await toggle("PUT")).status).toBe(422);
    expect((await store.getSession("second"))?.activePlugins).toEqual([]);
    f.policy(["set"]);
    expect((await toggle("PUT")).status).toBe(200);
    expect(
      (await store.listPluginData("second", "probe")).map((row) => row.key),
    ).toEqual(["a", "b"]);
    await store.deletePluginData("second", "probe", "notes", "a");
    expect((await toggle("DELETE")).status).toBe(200);
    expect((await toggle("PUT")).status).toBe(200);
    expect(
      (await store.listPluginData("second", "probe")).map((row) => row.key),
    ).toEqual(["b"]);
    expect(
      (await store.listSessionSeedCompletions("second")).filter(
        (row) => row.pluginId === "probe",
      ),
    ).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
}
