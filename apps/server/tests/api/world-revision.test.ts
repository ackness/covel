import { DIMENSION_SETTLEMENT_NAMESPACE } from "@covel/shared";
import { worldGenerationDataContracts } from "../../src/world-data/generation-contracts.js";
import { resolveRevision } from "../../src/world-data/v2-resolver.js";
import { planBinding } from "../../src/world-data/v2-binder.js";
import { sha256 } from "../../src/world-data/v2-assets.js";
import { vi, it, expect, onTestFinished } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { createPluginRegistry, parsePluginMd } from "@covel/plugin-loader";
import { createRpcApprovalGate } from "@covel/approval";
import { planFork } from "../../src/world-data/trial-fork.js";
import {
  conditionFingerprint,
  outcomeConditionFingerprint,
  buildSessionContextSnapshot,
} from "@covel/context";
import { buildSnapshotPayload, createWorldModelView } from "@covel/runtime";
import { createMemoryStore, createMemoryMediaStore } from "@covel/store/memory";
import {
  exportSessionCheckpoint,
  validateBrowserCheckpoint,
} from "@covel/store/session";
import { makeErrorHandler } from "../../src/api-error.js";
import { worldRoutes } from "../../src/routes/api/worlds.js";
import { sessionRoutes } from "../../src/routes/api/session.js";
import { snapshotRoutes } from "../../src/routes/api/snapshots.js";
import { createInProcessSessionLock } from "../../src/lib/session-lock.js";
import { worldReadonlyView } from "../../src/world-data/v2-readonly-view.js";
import { savePublication } from "../../src/world-data/v2-publisher.js";
import { loadWorldForPublication } from "../../src/world-seed-loader.js";
import { validateWorldPackage } from "../../src/world-data/validate-world-package.js";

async function setup(hiddenMode: "seed" | "readonly" = "readonly") {
  const root = await mkdtemp(path.join(tmpdir(), "revision-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const registry = createPluginRegistry();
  const write = async (file: string, data: unknown) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(
      target,
      typeof data === "string" ? data : JSON.stringify(data),
    );
  };
  await write("schema.json", {
    type: "object",
    required: ["id"],
    properties: { mode: { enum: ["open", "closed"] } },
  });
  const data = Object.fromEntries(
    ["flows", "events", "items", "unused", "publicEvents"].map(
      (namespace, i) => [
        namespace,
        {
          accepts: [
            [
              "world.flow@1",
              "story.events@1",
              "test.items@1",
              "test.unused@1",
              "story.events@1",
            ][i],
          ],
          schema: "schema.json",
          visibility: i === 1 ? "hidden" : "public",
          readMode: i === 2 ? "seed" : i === 1 ? hiddenMode : "readonly",
          authoring: { title: "Example", translatablePaths: ["title"] },
          assets: {
            kinds: ["image"],
            refPaths: ["avatar.assetId"],
            maxBytes: 100,
          },
        },
      ],
    ),
  );
  for (const [id, names] of [
    ["reader", ["flows", "events", "items", "publicEvents"]],
    ["excluded", ["unused"]],
  ] as const) {
    const packageManifest = parsePluginMd(
      "---\n" +
        JSON.stringify({
          id,
          description: "Receiver",
          contributes: {
            data: Object.fromEntries(names.map((k) => [k, data[k]])),
          },
        }) +
        "\n---",
      id + "/PLUGIN.md",
    );
    registry.register({
      id,
      packageManifest,
      rootPath: root,
      source: "builtin",
      status: "registered",
      summary: {
        id,
        name: id,
        description: id,
        kind: "plugin",
        runtimeCount: 0,
      },
      manifests: [],
    });
  }
  await write("world/world.yaml", {
    name: "First",
    summary: "Sample",
    defaultLocale: "en-US",
  });
  await write("world/WORLD.md", "PUBLIC_MARK");
  await write("world/narrator.md", "NARRATOR_MARK");
  await write("world/assets/avatar.png", "Avatar");
  await write("world/assets/skip.png", "Skip");
  await write("world/content/records.json", [
    {
      contract: "world.flow@1",
      key: "main",
      value: {
        title: "Gate",
        stages: [{ id: "start" }],
        when: { conditionRef: "gate" },
        avatar: { assetId: "avatar.png" },
      },
    },
    {
      contract: "world.conditions@1",
      key: "gate",
      value: { condition: { dimension: "signal", equals: true } },
    },
    {
      contract: "world.dimensions@1",
      key: "signal",
      value: {
        name: "Signal",
        schema: { type: "boolean" },
        initialValue: true,
      },
    },
    {
      contract: "test.items@1",
      key: "one",
      value: { title: "Seed", avatar: { assetId: "avatar.png" } },
    },
    {
      contract: "test.unused@1",
      key: "skip",
      value: { avatar: { assetId: "skip.png" } },
    },
    { contract: "opaque@1", key: "unknown", value: { marker: "OPAQUE_MARK" } },
  ]);
  await write("world/hidden/events.yaml", [
    {
      contract: "story.events@1",
      key: "bell",
      value: { title: "HIDDEN_MARK", when: { judge: "First?" } },
    },
  ]);
  await write("world/locales/ja-JP/content/flow.json", [
    { contract: "world.flow@1", key: "main", value: { title: "門" } },
  ]);
  const worldDir = path.join(root, "world");
  const publication = await loadWorldForPublication(worldDir, { registry });
  const physical = createMemoryStore(),
    mediaStore = createMemoryMediaStore();
  let granted = true;
  const store = worldReadonlyView(physical, registry, async () => granted);
  await savePublication(store, publication);
  const lock = createInProcessSessionLock(),
    gate = createRpcApprovalGate();
  const app = new Hono();
  app.onError(makeErrorHandler("world", false));
  app.use("*", async (c, next) => {
    c.set("store", store);
    c.set("mediaStore", mediaStore);
    c.set("pluginRegistry", registry);
    c.set("worldsDirs", [root]);
    c.set("sessionLock", lock);
    c.set("rpcApprovalGate", gate);
    c.set("activatePluginServerCode", async () => {});
    await next();
  });
  app.route("/worlds", worldRoutes);
  app.route("/sessions", sessionRoutes);
  app.route("/sessions", snapshotRoutes);
  const request = async (
    url: string,
    body?: unknown,
    status = 200,
    method = body ? "POST" : "GET",
  ) => {
    const res = await app.request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    expect(res.status, text).toBe(status);
    expect(text).not.toMatch(/NARRATOR_MARK|HIDDEN_MARK|OPAQUE_MARK/);
    return JSON.parse(text);
  };
  const start = (loreOverride: string | null = "Override") =>
    request(
      "/sessions",
      {
        worldId: "world",
        id: "parent",
        plugins: ["reader"],
        excludedPlugins: ["excluded"],
        locale: "ja-JP",
        loreOverride: loreOverride ?? undefined,
      },
      201,
    );
  return {
    worldDir,
    publication,
    store,
    physical,
    mediaStore,
    registry,
    write,
    start,
    request,
    revoke: () => {
      granted = false;
    },
  };
}
it("keeps all public surfaces on public lore and revokes a warmed hidden read", async () => {
  const { store, physical, publication, request, start, revoke, mediaStore } =
    await setup();
  expect((await request("/worlds/world")).lore).toBe("PUBLIC_MARK");
  await request("/worlds/world/world-data/preflight", { plugins: ["reader"] });
  expect(await mediaStore.listRefs()).toEqual([]);
  await start();
  expect(await physical.listPluginData("parent", "reader")).toHaveLength(1);
  const assets = await mediaStore.listAssets();
  expect(assets).toHaveLength(1);
  const avatar = {
    assetId: "avatar.png",
    id: assets[0]!.id,
    size: 6,
    mime: "image/png",
  };
  expect(
    (await store.getPluginData("parent", "reader", "items", "one"))?.value,
  ).toMatchObject({ avatar });
  expect(
    (await store.listPluginData("parent", "reader", "flows"))[0]?.value,
  ).toMatchObject({
    avatar,
    title: "門",
    when: { dimension: "signal", equals: true },
  });
  expect(
    await store.listPluginData("parent", "reader", "publicEvents"),
  ).toEqual([]);
  const hidden = () =>
    store.getPluginData("parent", "reader", "_hidden.events", "bell");
  expect((await hidden())?.value).toMatchObject({ title: "HIDDEN_MARK" });
  await expect(store.setPluginData((await hidden())!)).rejects.toThrow(
    "Read-only",
  );
  await request("/sessions/parent/view");
  await request("/sessions/parent/archive");
  const snapshot = await request("/sessions/parent/snapshots", {}, 201);
  for (const response of [
    snapshot,
    await request("/sessions/parent/snapshots/" + snapshot.id),
  ]) {
    expect(response.payload).not.toHaveProperty("worldBinding");
    expect(response.payload).not.toHaveProperty("seedCompletions");
  }
  await request(
    "/worlds/world",
    { name: "Second", dimensions: {} },
    200,
    "PATCH",
  );
  const view = await createWorldModelView(store, "parent");
  expect(view.worldRecord?.name).toBe("First");
  expect(JSON.stringify(view)).not.toMatch(
    /HIDDEN_MARK|NARRATOR_MARK|OPAQUE_MARK/,
  );
  const context = await buildSessionContextSnapshot(store, "parent", {
    turnNumber: 1,
    locale: "ja-JP",
    worldId: "world",
  });
  expect(context.world.lore).toBe("Override\n\nNARRATOR_MARK");
  expect(JSON.stringify(context.world.extra)).not.toMatch(
    /HIDDEN_MARK|NARRATOR_MARK|OPAQUE_MARK/,
  );
  expect((await store.getSessionWorldBinding("parent"))?.worldRevisionId).toBe(
    publication.revision.id,
  );
  revoke();
  expect(await hidden()).toBeNull();
});
it("switches definitions only on compatible trial forks, keeping claims and the parent intact", async () => {
  const { store, request, start, publication } = await setup();
  await start();
  const row = (await store.getPluginData("parent", "reader", "items", "one"))!;
  await store.deletePluginData("parent", "reader", "items", "one");
  for (const [namespace, key, value] of [
    ["progress", "main", { stageId: "start", stageIndex: 0 }],
    [
      "_hidden.judgments",
      "bell#leaf",
      { questionFingerprint: sha256(JSON.stringify({ judge: "First?" })) },
    ],
    [
      "_hidden.pending_options",
      "reward",
      { eventId: "bell", rewardKey: "reward" },
    ],
    [
      "_hidden.armed",
      "bell",
      { fingerprint: sha256(JSON.stringify({ judge: "First?" })) },
    ],
    ["_hidden.revealed", "bell", { revealed: true }],
  ] as const)
    await store.setPluginData({
      ...row,
      id: crypto.randomUUID(),
      namespace,
      key,
      value,
    });
  const { id: fromSnapshotId } = await request(
    "/sessions/parent/snapshots",
    {},
    201,
  );
  const url = "/sessions/parent/fork";
  const previous = await request(url, { fromSnapshotId }, 201);
  expect(
    (await store.getSessionWorldBinding(previous.sessionId))?.worldRevisionId,
  ).toBe(publication.revision.id);
  const { publicContent, hiddenContent } = structuredClone(
    publication.revision,
  );
  hiddenContent.records[0]!.value = {
    title: "Updated",
    when: { judge: "Second?" },
  };
  publicContent.records.find((r) => r.contract === "world.flow@1")!.value = {
    title: "Moved",
    stages: [{ id: "added" }, { id: "start" }],
    when: { conditionRef: "gate" },
  };
  const { currentRevisionId: targetWorldRevisionId } = await request(
    "/worlds/world",
    { hiddenContent, publicContent },
    200,
    "PATCH",
  );
  const trial = { fromSnapshotId, targetWorldRevisionId };
  expect(await request(url, { ...trial, dryRun: true })).toMatchObject({
    eligible: true,
  });
  expect(await store.listSessions()).toHaveLength(2);
  const { sessionId: child } = await request(url, trial, 201);
  expect(
    (await store.getPluginData(child, "reader", "_hidden.events", "bell"))
      ?.value,
  ).toMatchObject({ title: "Updated" });
  expect(await store.listPluginData(child, "reader", "items")).toEqual([]);
  expect(
    (await store.getPluginData(child, "reader", "progress", "main"))?.value,
  ).toMatchObject({ stageId: "start", stageIndex: 1 });
  for (const namespace of [
    "_hidden.armed",
    "_hidden.judgments",
    "_hidden.pending_options",
  ]) {
    expect(await store.listPluginData(child, "reader", namespace)).toEqual([]);
    expect(
      await store.listPluginData("parent", "reader", namespace),
    ).toHaveLength(1);
    expect(
      await store.listPluginData(previous.sessionId, "reader", namespace),
    ).toHaveLength(1);
  }
  expect(
    await store.listPluginData(child, "reader", "_hidden.revealed"),
  ).toHaveLength(1);
  expect(await store.listSessionSeedCompletions(child)).toEqual(
    (await store.listSessionSeedCompletions("parent")).map((m) => ({
      ...m,
      sessionId: child,
    })),
  );
  publicContent.records.find((r) => r.contract === "world.flow@1")!.value = {
    title: "Replacement",
    stages: [{ id: "gone" }],
  };
  const changed = await request(
    "/worlds/world",
    { publicContent },
    200,
    "PATCH",
  );
  expect(
    (
      await request(
        url,
        { fromSnapshotId, targetWorldRevisionId: changed.currentRevisionId },
        409,
      )
    ).issues,
  ).toContainEqual(expect.objectContaining({ code: "flow_stage_removed" }));
  expect(await store.listSessions()).toHaveLength(3);
});
it.each([
  "duplicate",
  "cycle",
  "cross-domain",
  "opaque-cross-domain",
  "overlay",
  "enum",
  "asset",
  "asset-size",
  "alias",
  "id",
  "visibility",
  "bad-path",
  "duplicate-asset",
] as const)("rejects %s without publication", async (kind) => {
  const { worldDir, write, registry } = await setup();
  const invalid = {
    contract: "world.flow@1",
    key: "other",
    value: {} as Record<string, unknown>,
  };
  if (kind === "duplicate") invalid.key = "main";
  if (kind === "cycle") {
    invalid.contract = "world.conditions@1";
    invalid.value = { condition: { conditionRef: "other" } };
  }
  if (kind === "opaque-cross-domain") invalid.contract = "opaque@1";
  if (kind === "cross-domain" || kind === "opaque-cross-domain") {
    invalid.value = { when: { conditionRef: "secret" } };
    await write("world/hidden/more.json", [
      {
        contract: "world.conditions@1",
        key: "secret",
        value: { condition: { turn: true } },
      },
    ]);
  }
  if (kind === "enum")
    invalid.value = { mode: "other", when: { conditionRef: "missing" } };
  if (kind === "asset-size") {
    await write("world/assets/large.png", "a".repeat(101));
    invalid.value = { avatar: { assetId: "large.png" } };
  }
  if (kind === "alias")
    await write("world/content/people.yaml", [
      {
        contract: "world.characters@1",
        key: "one",
        value: { name: "Ada", type: "npc", aliases: ["Z"] },
      },
      {
        contract: "world.characters@1",
        key: "two",
        value: { name: "Z", type: "npc" },
      },
    ]);
  if (kind === "id") invalid.value = { id: "different" };
  if (kind === "visibility") Object.assign(invalid, { visibility: "hidden" });
  if (kind === "bad-path")
    await write("world/assets/manifest.json", [{ path: "../schema.json" }]);
  if (kind === "duplicate-asset")
    await write("world/assets/manifest.json", [
      { path: "assets/skip.png", id: "avatar.png" },
    ]);
  if (kind === "asset") invalid.value = { avatar: { assetId: "missing" } };
  if (kind === "overlay")
    await write("world/locales/ja-JP/content/bad.json", [
      {
        contract: "world.flow@1",
        key: "main",
        value: { when: { conditionRef: "other" } },
      },
    ]);
  await write("world/content/bad.json", [invalid]);
  await expect(
    loadWorldForPublication(worldDir, { registry }),
  ).rejects.toThrow();
  expect(
    (
      await validateWorldPackage({ worldDir, catalogue: registry })
    ).diagnostics.some((d) => d.level === "error"),
  ).toBe(true);
});

it("keeps revisions immutable and deterministic across edits, including private translations", async () => {
  const { store, publication, worldDir, write, registry, request } =
    await setup();
  const reload = () => loadWorldForPublication(worldDir, { registry });
  expect((await reload()).revision.id).toBe(publication.revision.id);
  await write("world/locales/ja-JP/narrator.md", "NARRATOR_MARK");
  expect((await reload()).revision.id).not.toBe(publication.revision.id);
  const { currentRevisionId } = await request(
    "/worlds/world",
    { name: "Renamed" },
    200,
    "PATCH",
  );
  const updated = await store.getWorldRevision(currentRevisionId);
  expect(updated?.publicContent.records).toEqual(
    publication.revision.publicContent.records,
  );
  expect(updated?.hiddenContent).toEqual(publication.revision.hiddenContent);
  expect(
    (await store.getWorldRevision(publication.revision.id))?.manifest.name,
  ).toBe("First");
  const invalid = structuredClone(publication.revision.publicContent);
  invalid.records.push(invalid.records[0]!);
  await request("/worlds/world", { publicContent: invalid }, 422, "PATCH");
  expect((await store.getWorld("world"))?.currentRevisionId).toBe(
    currentRevisionId,
  );
  expect(await store.listWorldRevisions("world")).toHaveLength(2);
});

it("warns about a missing prerequisite and leaves that seed unclaimed", async () => {
  const { store, start, request, publication } = await setup();
  const publicContent = structuredClone(publication.revision.publicContent);
  publicContent.records.find((r) => r.contract === "test.items@1")!.value = {
    when: { conditionRef: "missing" },
  };
  const edited = await request(
    "/worlds/world",
    { publicContent },
    200,
    "PATCH",
  );
  const warning = expect.objectContaining({
    level: "warning",
    code: "condition-reference",
  });
  expect(edited.reverseReferenceWarnings).toContainEqual(warning);
  expect(
    (
      await request("/worlds/world/world-data/preflight", {
        plugins: ["reader"],
      })
    ).diagnostics,
  ).toContainEqual(warning);
  expect((await start()).worldDataNotices).toContainEqual(warning);
  expect(await store.listPluginData("parent", "reader", "items")).toEqual([]);
  expect(await store.listSessionSeedCompletions("parent")).not.toContainEqual(
    expect.objectContaining({ contract: "test.items@1" }),
  );
});

it("rejects schema conflicts independently of registration order and excludes hidden generators", async () => {
  const { registry, publication, write, worldDir } = await setup();
  await write("conflict.json", { type: "string" });
  await write("example.json", { id: "private", text: "HIDDEN_MARK" });
  const conflicting = parsePluginMd(
    "---\ndescription: Conflict\ncontributes:\n  data:\n    other:\n      schema: conflict.json\n      accepts: [test.items@1]\n    secret:\n      schema: schema.json\n      visibility: hidden\n      accepts: [private.notes@1]\n      authoring: { title: Private, generate: offer, example: example.json }\n---",
    "different/PLUGIN.md",
  );
  registry.register({
    ...registry.get("reader")!,
    id: "different",
    rootPath: path.dirname(worldDir),
    packageManifest: conflicting,
  });
  expect(await worldGenerationDataContracts(registry)).not.toContainEqual(
    expect.objectContaining({ contract: "private.notes@1" }),
  );
  for (const ordered of [
    [...registry.getAll()],
    [...registry.getAll()].reverse(),
  ]) {
    const entries = new Map(ordered);
    const plan = await planBinding(
      publication.revision,
      "en-US",
      { get: (id) => entries.get(id), getAll: () => entries },
      ["reader", "different"],
    );
    expect(plan.diagnostics).toContainEqual(
      expect.objectContaining({ code: "schema-conflict" }),
    );
    expect(
      plan.targets.some((target) => target.binding.contract === "test.items@1"),
    ).toBe(false);
  }
});

it("compensates session creation when media finalization fails", async () => {
  const { store, mediaStore, request } = await setup();
  vi.spyOn(mediaStore, "claimAssets").mockRejectedValueOnce(
    new Error("storage unavailable"),
  );
  await request(
    "/sessions",
    { worldId: "world", id: "rollback", plugins: ["reader"] },
    500,
  );
  expect(await store.getSession("rollback")).toBeNull();
  expect(await store.getSessionWorldBinding("rollback")).toBeNull();
  expect(await store.listSessionSeedCompletions("rollback")).toEqual([]);
  expect(await mediaStore.listRefs()).toEqual([]);
});

it("rejects unsettled trials without writing a child or changing the snapshot", async () => {
  const { store, request, start, publication } = await setup();
  await start();
  const row = (await store.getPluginData("parent", "reader", "items", "one"))!;
  await store.setPluginData({
    ...row,
    id: crypto.randomUUID(),
    namespace: DIMENSION_SETTLEMENT_NAMESPACE,
    value: { status: "pending-settlement" },
  });
  const { id: fromSnapshotId } = await request(
    "/sessions/parent/snapshots",
    {},
    201,
  );
  const original = structuredClone(await store.getSnapshot(fromSnapshotId));
  const trial = {
    fromSnapshotId,
    targetWorldRevisionId: publication.revision.id,
  };
  for (const dryRun of [true, false]) {
    const result = await request(
      "/sessions/parent/fork",
      { ...trial, dryRun },
      dryRun ? 200 : 409,
    );
    expect(result.eligible).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: "pending_settlement" }),
    );
  }
  expect(await store.listSessions()).toHaveLength(1);
  expect(await store.getSnapshot(fromSnapshotId)).toEqual(original);
});

it.each(["revoked", "inactive", "undeclared"])(
  "protects hidden seed reads after the receiver is %s",
  async (reason) => {
    const { store, start, revoke, registry } = await setup("seed");
    await start();
    const ns = "_hidden.events";
    const get = () => store.getPluginData("parent", "reader", ns, "bell");
    const list = (namespace?: string) =>
      store.listPluginData("parent", "reader", namespace);
    expect((await get())?.value).toMatchObject({ title: "HIDDEN_MARK" });
    expect(await list(ns)).toHaveLength(1);
    expect(await list()).toContainEqual(
      expect.objectContaining({ key: "bell" }),
    );
    if (reason === "revoked") revoke();
    if (reason === "inactive")
      await store.updateSession("parent", { activePlugins: [] });
    if (reason === "undeclared")
      registry.register({
        ...registry.get("reader")!,
        packageManifest: undefined,
      });
    expect(await get()).toBeNull();
    expect(await list(ns)).toEqual([]);
    expect((await list()).map((r) => r.key)).not.toContain("bell");
    expect(await list()).toContainEqual(
      expect.objectContaining({ key: "one" }),
    );
  },
);

it.each(["section.mode", "**"])(
  "does not interpret the translatable property %s as a pattern",
  async (key) => {
    const { write, worldDir, registry } = await setup();
    const record = { contract: "world.dimensions@1", key: "panel" };
    await write("world/content/panel.json", [
      {
        ...record,
        value: {
          name: "Panel",
          schema: {
            type: "object",
            properties: {
              [key]: { type: "string", "x-i18n": true },
              section: {
                type: "object",
                properties: {
                  mode: { type: "string", enum: ["open", "closed"] },
                },
              },
            },
          },
          initialValue: { [key]: "Open", section: { mode: "open" } },
        },
      },
    ]);
    const overlay = (initialValue: unknown) =>
      write("world/locales/ja-JP/content/panel.json", [
        { ...record, value: { initialValue } },
      ]);
    await overlay({ [key]: "開く" });
    const published = await loadWorldForPublication(worldDir, { registry });
    expect(
      (await resolveRevision(published.revision, "ja-JP", registry)).dimensions
        .panel?.initialValue,
    ).toMatchObject({ [key]: "開く" });
    await overlay({ section: { mode: "closed" } });
    await expect(
      loadWorldForPublication(worldDir, { registry }),
    ).rejects.toThrow("Invalid locale overlay");
  },
);

it("isolates a broken seed record without losing its siblings", async () => {
  const { request, start, store, publication } = await setup();
  const publicContent = structuredClone(publication.revision.publicContent);
  publicContent.records.push({
    contract: "test.items@1",
    visibility: "public",
    key: "broken",
    value: { when: { conditionRef: "missing" } },
  });
  await request("/worlds/world", { publicContent }, 200, "PATCH");
  await start();
  expect(
    (await store.listPluginData("parent", "reader", "items")).map(
      (row) => row.key,
    ),
  ).toEqual(["one"]);
});

it.each([null, "My lore"])(
  "projects the bound edition on both sides of a trial (override %s)",
  async (override) => {
    const { start, publication, request } = await setup();
    expect((await start(override)).worldRevisionId).toBe(
      publication.revision.id,
    );
    const { id: fromSnapshotId } = await request(
      "/sessions/parent/snapshots",
      {},
      201,
    );
    const publicContent = structuredClone(publication.revision.publicContent);
    publicContent.localeOverlays["ja-JP"]!.lore = "新しい世界";
    const { currentRevisionId: targetWorldRevisionId } = await request(
      "/worlds/world",
      { name: "Second", publicContent },
      200,
      "PATCH",
    );
    const { sessionId } = await request(
      "/sessions/parent/fork",
      { fromSnapshotId, targetWorldRevisionId },
      201,
    );
    const { items } = await request("/sessions");
    for (const [id, worldRevisionId, name, lore] of [
      ["parent", publication.revision.id, "First", "PUBLIC_MARK"],
      [sessionId, targetWorldRevisionId, "Second", "新しい世界"],
    ]) {
      expect(items).toContainEqual(
        expect.objectContaining({ id, worldRevisionId }),
      );
      expect(await request("/sessions/" + id)).toMatchObject({
        id,
        worldRevisionId,
      });
      expect(await request("/sessions/" + id + "/view")).toMatchObject({
        worldRevisionId,
        session: { id, worldRevisionId },
        boundWorld: {
          id: "world",
          worldRevisionId,
          name,
          description: "Sample",
          lore: override ?? lore,
          locale: "ja-JP",
        },
      });
    }
  },
);

it("binds and pins a newly added readonly target on the trial only", async () => {
  const { start, publication, request, store, mediaStore } = await setup();
  await start();
  const { id: fromSnapshotId } = await request(
    "/sessions/parent/snapshots",
    {},
    201,
  );
  const publicContent = structuredClone(publication.revision.publicContent);
  publicContent.records.push({
    key: "new",
    visibility: "public",
    contract: "story.events@1",
    value: { avatar: { assetId: "skip.png" } },
  });
  const { currentRevisionId: targetWorldRevisionId } = await request(
    "/worlds/world",
    { publicContent },
    200,
    "PATCH",
  );
  const { sessionId, forkSnapshotId } = await request(
    "/sessions/parent/fork",
    { fromSnapshotId, targetWorldRevisionId },
    201,
  );
  const binding = await store.getSessionWorldBinding(sessionId);
  expect(binding?.receiverBindings).toContainEqual(
    expect.objectContaining({
      namespace: "publicEvents",
      readMode: "readonly",
    }),
  );
  expect(
    (await store.getSnapshot(forkSnapshotId))?.payload.worldBinding,
  ).toEqual(binding);
  const asset = publicContent.assets.find((a) => a.id === "skip.png")!;
  expect(await mediaStore.isReferencedBy(asset.sha256, sessionId)).toBe(true);
  expect(await mediaStore.isReferencedBy(asset.sha256, "parent")).toBe(false);
  expect(
    (await store.getPluginData(sessionId, "reader", "publicEvents", "new"))
      ?.value,
  ).toMatchObject({ avatar: { id: asset.sha256 } });
  expect(
    await store.listPluginData("parent", "reader", "publicEvents"),
  ).toEqual([]);
});

it("preserves authored condition references in dimension transitions on a rename", async () => {
  const { publication, request, store } = await setup();
  const publicContent = structuredClone(publication.revision.publicContent);
  const lamp = {
    key: "lamp",
    visibility: "public" as const,
    contract: "world.dimensions@1",
    value: {
      name: "Lamp",
      schema: { type: "object", properties: { on: { type: "boolean" } } },
      initialValue: { on: false },
      transitions: [
        {
          id: "light",
          when: { conditionRef: "x" },
          set: [{ path: ["on"], value: true }],
        },
      ],
    },
  };
  publicContent.records.push(
    {
      key: "x",
      visibility: "public",
      contract: "world.conditions@1",
      value: { condition: { dimension: "signal", equals: true } },
    },
    lamp,
  );
  await request("/worlds/world", { publicContent }, 200, "PATCH");
  const renamed = await request(
    "/worlds/world",
    { name: "New title" },
    200,
    "PATCH",
  );
  expect(
    (await store.getWorldRevision(renamed.currentRevisionId))?.publicContent
      .records,
  ).toContainEqual(lamp);
});

it.each([
  ["content", false],
  ["content", true],
  ["hidden", false],
  ["hidden", true],
] as const)(
  "rejects a cross-domain condition from %s (indirect=%s)",
  async (source, indirect) => {
    const { write, worldDir, registry } = await setup();
    const condition = (key: string, value: object) => ({
      contract: "world.conditions@1",
      key,
      value: { condition: value },
    });
    const target = source === "content" ? "hidden" : "content";
    await write("world/" + target + "/target.json", [
      condition("other", { turnGte: 2 }),
    ]);
    await write("world/" + source + "/refs.json", [
      {
        contract: "story.events@1",
        key: "door",
        value: { when: { conditionRef: indirect ? "bridge" : "other" } },
      },
      ...(indirect
        ? [condition("bridge", { not: { conditionRef: "other" } })]
        : []),
    ]);
    await expect(
      loadWorldForPublication(worldDir, { registry }),
    ).rejects.toThrow("Cross-domain condition reference");
  },
);

it("indexes conditions with linear record visits, independent of timing", async () => {
  const { publication } = await setup();
  const revision = structuredClone(publication.revision);
  revision.hiddenContent.records = [];
  for (const count of [100, 400]) {
    let visits = 0;
    revision.publicContent.records = Array.from(
      { length: count },
      (_, index) => ({
        get contract() {
          visits++;
          return "world.conditions@1";
        },
        key: "c" + index,
        visibility: "public" as const,
        value: { condition: { turnGte: index + 1 } },
      }),
    );
    expect((await resolveRevision(revision, "en-US")).records).toHaveLength(
      count,
    );
    expect(visits).toBeLessThan(count * 10);
  }
});

it.each(["title", "option", "outcome"])(
  "scopes trial fingerprints to the exact event, option and reward on a %s edit",
  async (edit) => {
    const { publication, start, request, store, registry } = await setup();
    const hiddenContent = structuredClone(publication.revision.hiddenContent);
    const reward = {
      id: "coin",
      requireOutcome: true,
      outcome: { "ja-JP": "受け取った？", "en-US": "Received?" },
    };
    const option = {
      id: "take",
      when: { all: ["First?", { judge: "Ready?", id: "ready" }] },
      rewards: [reward],
    };
    const event = { when: "First?", options: [option] };
    hiddenContent.records[0]!.value = event;
    await request("/worlds/world", { hiddenContent }, 200, "PATCH");
    await start();
    const item = (await store.getPluginData(
      "parent",
      "reader",
      "items",
      "one",
    ))!;
    const put = (namespace: string, key: string, value: unknown) =>
      store.setPluginData({
        ...item,
        id: crypto.randomUUID(),
        namespace,
        key,
        value,
      });
    const fp = (node: unknown) => conditionFingerprint(node, "ja-JP");
    const judgment = {
      met: true,
      questionFingerprint: fp({ judge: "First?" }),
    };
    await put("_hidden.judgments", "bell#0", judgment);
    await put("_hidden.judgments", "bell:take#0.0", judgment);
    await put("_hidden.judgments", "bell:take#ready", {
      met: true,
      questionFingerprint: fp(option.when.all[1]),
    });
    await put("_hidden.judgments", "bell#unrelated", judgment);
    const selection = { eventId: "bell", optionId: "take" };
    await put("_hidden.armed", "bell:take", {
      ...selection,
      fingerprint: fp(option.when),
    });
    await put("_hidden.pending_options", "bell:take:coin", {
      ...selection,
      rewardId: "coin",
      rewardKey: "bell:take:coin",
      fingerprint: outcomeConditionFingerprint(
        event.when,
        option,
        reward,
        "ja-JP",
      ),
    });
    await put("_hidden.revealed", "bell", { revealed: true });
    await put("claimed_rewards", "bell:take:claimed", {
      rewardKey: "bell:take:claimed",
    });
    const snapshot = await buildSnapshotPayload(store, "parent", "before");
    if (edit === "option") option.when.all[0] = "Changed?";
    if (edit === "outcome") reward.outcome["ja-JP"] = "売った？";
    const { currentRevisionId: targetWorldRevisionId } = await request(
      "/worlds/world",
      { name: "Second", hiddenContent },
      200,
      "PATCH",
    );
    const parent = (await store.getSession("parent"))!;
    const trial = await planFork(
      store,
      parent,
      snapshot,
      registry,
      parent.activePlugins,
      targetWorldRevisionId,
    );
    expect(trial.check.issues).toEqual([]);
    const keys = (ns: string) =>
      trial.pluginData
        .filter((r) => r.pluginId === "reader" && r.namespace === ns)
        .map((r) => r.key)
        .sort();
    expect(keys("_hidden.judgments")).toEqual([
      "bell#0",
      ...(edit === "option" ? [] : ["bell:take#0.0"]),
      "bell:take#ready",
    ]);
    expect(keys("_hidden.armed")).toEqual(
      edit === "option" ? [] : ["bell:take"],
    );
    expect(keys("_hidden.pending_options")).toEqual(
      edit === "title" ? ["bell:take:coin"] : [],
    );
    expect(keys("_hidden.revealed")).toEqual(["bell"]);
    expect(keys("claimed_rewards")).toEqual(["bell:take:claimed"]);
    expect(keys("items")).toEqual(["one"]);
  },
);

it("persists defaultLocale on worlds created without locale and exports a valid browser checkpoint for other requested locales", async () => {
  const { physical, request } = await setup();
  const createdWorld = await request(
    "/worlds",
    {
      id: "implicit-locale-world",
      name: "Implicit locale",
      description: "No explicit locale field",
    },
    201,
  );
  expect(createdWorld.locale).toBe("zh-CN");
  const createdSession = await request(
    "/sessions",
    {
      id: "implicit-locale-session",
      worldId: "implicit-locale-world",
      locale: "en-US",
      plugins: [],
    },
    201,
  );
  expect(createdSession.locale).toBe("zh-CN");
  expect(createdSession.requestedLocale).toBe("en-US");
  const checkpoint = await exportSessionCheckpoint(
    physical,
    "implicit-locale-session",
    { actionId: "init", revision: 1 },
  );
  expect(checkpoint).toBeTruthy();
  const validated = validateBrowserCheckpoint(checkpoint);
  expect(validated.session.locale).toBe("zh-CN");
  expect(validated.worldBinding?.locale).toBe("zh-CN");
  expect(validated.worldRevision?.availableLocales).toEqual(["zh-CN"]);
});
