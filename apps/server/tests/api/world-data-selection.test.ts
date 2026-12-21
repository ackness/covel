import { it } from "vitest";
import { discoverPluginAt, loadRuntime } from "@covel/plugin-loader";
import { executeTurn } from "@covel/runtime";
import { createMemoryStore } from "@covel/store/memory";
import { createSqliteStore } from "@covel/store/sqlite";
import { worldDataSelectionScenario } from "../helpers/world-data-selection-scenario.js";
for (const [backend, create] of [
  ["memory", createMemoryStore],
  ["sqlite", () => createSqliteStore(":memory:")],
] as const) {
  it.each([true, false])(
    backend +
      " binds the original revision on late enable and never replays seeds (portable=%s)",
    async (portable) => {
      const store = create();
      try {
        await worldDataSelectionScenario(store, portable);
      } finally {
        await store.close();
      }
    },
  );
}

import { expect, afterAll, beforeAll } from "vitest";
import path from "node:path";
import { createMemoryMediaStore } from "@covel/store/memory";
import {
  bootstrapApi,
  type ApiBootstrapResult,
} from "../../src/routes/api/bootstrap.js";
import { closeTestApi } from "../helpers/close-api.js";
import { loadWorldForPublication } from "../../src/world-seed-loader.js";
import { savePublication } from "../../src/world-data/v2-publisher.js";
import type { WorldPluginPlan } from "@covel/shared";
const bundled = {
  "haruka-academy": {
    activePlugins: [
      "affinity",
      "branch-reply",
      "char-creator",
      "character-blueprint",
      "chat-mode-narrator",
      "core-quest",
      "guide",
      "history-compaction",
      "living-world-rules",
      "memory",
      "pregame",
      "scene-stage",
      "story-events",
      "world-flow",
      "world-init",
      "world-ir",
      "world-time",
    ],
    requiredContracts: ["world.dimensions@1", "world.flow@1"],
    requiredDataContracts: [
      "character.affinity@1",
      "character.blueprints@1",
      "character.portraits@1",
      "character.secrets@1",
      "memory.blocks@1",
      "quests@1",
      "stage.scenes@1",
      "story.events@1",
      "world.flow@1",
      "world.rules@1",
      "world.time-definition@1",
    ],
  },
  "lantern-barrow": {
    activePlugins: [
      "affinity",
      "char-creator",
      "character-blueprint",
      "codex",
      "core-quest",
      "dice-check",
      "encounter",
      "guide",
      "history-compaction",
      "inventory",
      "living-world-rules",
      "memory",
      "narrator",
      "npc-graph",
      "pregame",
      "story-events",
      "tabletop-rules",
      "world-flow",
      "world-init",
      "world-ir",
      "world-time",
    ],
    requiredContracts: ["action-check@1", "world.dimensions@1", "world.flow@1"],
    requiredDataContracts: [
      "character.affinity@1",
      "character.blueprints@1",
      "character.portraits@1",
      "check.clocks@1",
      "check.consequences@1",
      "check.system@1",
      "encounter.foes@1",
      "encounter.rules@1",
      "inventory.items@1",
      "memory.blocks@1",
      "quests@1",
      "story.events@1",
      "tabletop-rules.rules.initial@1",
      "world.flow@1",
      "world.rules@1",
      "world.time-definition@1",
    ],
  },
  "last-train": {
    activePlugins: [
      "affinity",
      "char-creator",
      "character-blueprint",
      "codex",
      "core-quest",
      "dice-check",
      "guide",
      "history-compaction",
      "inventory",
      "living-world-rules",
      "memory",
      "narrator",
      "npc-graph",
      "pregame",
      "story-events",
      "world-flow",
      "world-init",
      "world-ir",
      "world-time",
    ],
    requiredContracts: ["world.dimensions@1", "world.flow@1"],
    requiredDataContracts: [
      "character.affinity@1",
      "character.blueprints@1",
      "character.portraits@1",
      "check.clocks@1",
      "check.consequences@1",
      "inventory.items@1",
      "memory.blocks@1",
      "quests@1",
      "story.events@1",
      "world.flow@1",
      "world.rules@1",
      "world.time-definition@1",
    ],
  },
  mistport: {
    activePlugins: [
      "char-creator",
      "character-blueprint",
      "codex",
      "core-quest",
      "guide",
      "history-compaction",
      "living-world-rules",
      "memory",
      "narrator",
      "npc-graph",
      "pregame",
      "story-events",
      "world-flow",
      "world-init",
      "world-ir",
      "world-time",
    ],
    requiredContracts: ["world.dimensions@1", "world.flow@1"],
    requiredDataContracts: [
      "character.blueprints@1",
      "character.portraits@1",
      "character.secrets@1",
      "memory.blocks@1",
      "quests@1",
      "story.events@1",
      "world.flow@1",
      "world.rules@1",
      "world.time-definition@1",
    ],
  },
};
const repo = path.resolve(import.meta.dirname, "../../../..");
let boot: ApiBootstrapResult;
beforeAll(async () => {
  boot = await bootstrapApi({
    pluginsDir: path.join(repo, "plugins"),
    worldsDirs: [path.join(repo, "worlds")],
    store: createMemoryStore(),
    storeBackend: "memory",
    mediaStore: createMemoryMediaStore(),
    llmAdapter: {
      async generate() {
        throw new Error("No execution during world binding");
      },
    },
  });
});
afterAll(async () => {
  await closeTestApi(boot);
  await boot?.store.close();
});
it.each(Object.entries(bundled))(
  "binds the declared receivers and survives every single dimension deletion in %s",
  async (id, expected) => {
    const { store, app, registry } = boot;
    const publication = await loadWorldForPublication(
      path.join(repo, "worlds", id),
      { registry },
    );
    await savePublication(store, publication);
    const plan = (await (
      await app.request("/api/worlds/" + id + "/plugin-plan")
    ).json()) as WorldPluginPlan;
    expect([...(plan.selection.requiredDataContracts ?? [])].sort()).toEqual(
      expected.requiredDataContracts,
    );
    expect([...plan.selection.requiredContracts].sort()).toEqual(
      expected.requiredContracts,
    );
    const create = async (sessionId: string) => {
      const response = await app.request("/api/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: sessionId,
          worldId: id,
          plugins: plan.defaultPluginIds,
        }),
      });
      expect(
        response.status,
        sessionId + " " + (await response.clone().text()),
      ).toBe(201);
      return response.json();
    };
    const session = await create(id);
    expect([...session.activePlugins].sort()).toEqual(expected.activePlugins);
    expect((await store.listCharacters(id)).length).toBeGreaterThan(0);
    const binding = await store.getSessionWorldBinding(id);
    for (const contract of expected.requiredDataContracts) {
      const targets = binding!.receiverBindings.filter(
        (r) => r.contract === contract,
      );
      expect(targets.length, contract).toBeGreaterThan(0);
      for (const b of targets) {
        const namespace =
          b.visibility === "hidden" ? "_hidden." + b.namespace : b.namespace;
        expect(
          (await store.listPluginData(id, b.pluginId, namespace)).length,
          contract,
        ).toBeGreaterThan(0);
        if (b.readMode === "readonly")
          expect(
            (await store.listPluginDataSessionScope(id)).filter(
              (row) =>
                row.pluginId === b.pluginId && row.namespace === namespace,
            ),
          ).toHaveLength(0);
      }
    }
    const questKeys = publication.revision.publicContent.records
      .filter((record) => record.contract === "quests@1")
      .map((record) => record.key)
      .sort();
    for (const key of Object.keys(publication.record.dimensions ?? {})) {
      const dimensions = { ...publication.record.dimensions };
      delete dimensions[key];
      const patch = await app.request("/api/worlds/" + id, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dimensions }),
      });
      expect(patch.status, await patch.clone().text()).toBe(200);
      const sessionId = id + "-" + key.toLowerCase();
      const edited = await create(sessionId);
      const quests = await store.listPluginData(
        sessionId,
        "core-quest",
        "quests",
      );
      expect(quests.map((row) => row.key).sort(), sessionId).toEqual(questKeys);
      if (["floodline", "deepWithdrawal", "barrowAlarm"].includes(key)) {
        const discovery = await discoverPluginAt(
          path.join(repo, "plugins/core-quest"),
        );
        const deadline = await loadRuntime(discovery!, "core-quest/deadline");
        await store.updateSession(sessionId, { phase: "playing" });
        const { result } = await executeTurn(
          {
            sessionId,
            turnId: sessionId,
            playerMessage: "Wait",
            origin: "player",
          },
          [deadline.manifest],
          {
            store,
            loadRuntime: async () => deadline,
            llm: {
              async generate() {
                throw new Error("Unexpected model call");
              },
            },
          },
        );
        expect(edited.worldDataNotices).toContainEqual(
          expect.objectContaining({ code: "dimension-reference" }),
        );
        expect(result.runtimeResults).toMatchObject([
          { status: "success", output: { failed: 0 } },
        ]);
        expect(result.runtimeResults[0]!.output?.due).toBeGreaterThan(0);
      }
      if ((await patch.json()).reverseReferenceWarnings.length)
        expect(edited.worldDataNotices).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ level: "warning" }),
          ]),
        );
    }
    expect((await store.getSessionWorldBinding(id))?.worldRevisionId).toBe(
      publication.revision.id,
    );
  },
  60000,
);
