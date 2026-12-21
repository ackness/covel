import type { RuntimeStatus } from "@covel/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runTurnPipeline } from "../src/turn-executor/turn-executor.js";
import { createEventBus, type EventBus } from "@covel/events";
import { createMemoryStore } from "@covel/store/memory";
import { createSqliteStore } from "@covel/store/sqlite";
import type { DataStore } from "@covel/store";
import {
  DIMENSION_CONTRACT,
  DIMENSION_DATA_NAMESPACE,
  DIMENSION_SETTLEMENT_NAMESPACE,
  dimensionSnapshotFromRecords,
  type DimensionRecord,
  type HandlerResult,
  type Proposal,
  type RuntimeManifest,
} from "@covel/shared";
import { registerDimensionSettlements } from "../src/commit/dimension-finalization.js";
import { finalizeExecution } from "../src/commit/finalize-execution.js";
import { createHookPipeline } from "../src/hooks/pipeline.js";
import { createCommitPipeline } from "../src/session/session-kernel.js";
import { dimensionExecutionBarrier } from "../src/turn-executor/dimension-barrier.js";
import { createWorldModelView } from "../src/function-runtime/world-model-view.js";
import { buildSessionSnapshot } from "../src/snapshot/snapshot-builder.js";

const at = "2026-10-02T00:00:00.000Z";
const definition = {
  name: "Reputation",
  schema: { type: "integer" as const, minimum: 0, maximum: 100 },
  initialValue: 0,
  updateRule: "Completed commissions add five.",
};
const initial: DimensionRecord = { definition, value: 0, version: 1 };
const runtimes = [
  {
    name: "owner/context",
    pluginId: "owner",
    outputKind: "system",
    outputContract: DIMENSION_CONTRACT,
  },
  { name: "story", pluginId: "story", outputKind: "story" },
  { name: "owner/tracker", pluginId: "owner", outputKind: "system" },
] as RuntimeManifest[];
const open: DataStore[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((store) => store.close()));
});
async function setup(create: () => DataStore = createMemoryStore) {
  const store = create();
  open.push(store);
  await store.createSession({
    id: "s",
    status: "active",
    phase: "playing",
    completedPlayerTurns: 0,
    setupRuntimes: {},
    seats: [
      { id: "main", controller: "human", role: "player", characters: "auto" },
    ],
    activePlugins: ["owner", "story"],
    metadata: { _dimensionProviderPluginId: "owner" },
    locale: "en-US",
    createdAt: at,
    updatedAt: at,
  });
  await store.compareAndSetPluginDataBatch("s", "owner", [
    {
      namespace: DIMENSION_DATA_NAMESPACE,
      key: "reputation",
      expectedVersion: null,
      value: initial,
      timestamp: at,
    },
  ]);
  return store;
}
function proposal(payload: unknown, type = "dimension.update"): Proposal {
  return {
    id: crypto.randomUUID(),
    type,
    source: { pluginId: "owner", runtimeId: "owner/tracker" },
    sessionId: "s",
    turnId: "t",
    timestamp: at,
    payload,
  } as Proposal;
}
it("rejects a later initialization that closes a cycle before writing any rows", async () => {
  const store = await setup();
  const pipeline = createCommitPipeline(store);
  const initialize = (id: string, dimension: string) =>
    pipeline.commitAll([
      proposal(
        {
          definitions: {
            [id]: {
              name: id,
              schema: { type: "object", properties: { x: { type: "number" } } },
              initialValue: { x: 0 },
              transitions: [
                {
                  id: "read",
                  set: [
                    {
                      path: ["x"],
                      value: { add: [{ ref: { dimension, path: "x" } }, 1] },
                    },
                  ],
                },
              ],
            },
          },
        },
        "dimension.initialize",
      ),
    ]);
  expect(await initialize("a", "b")).toMatchObject([{ committed: true }]);
  const rows = () =>
    store.listPluginData("s", "owner", DIMENSION_DATA_NAMESPACE);
  const before = await rows();
  expect(await initialize("b", "a")).toMatchObject([
    { committed: false, error: expect.stringContaining("Cyclic") },
  ]);
  expect(await rows()).toEqual(before);
});

function tracked(value?: number) {
  return proposal({
    source: { resultId: "narrative-result", turnNumber: 1 },
    readVersions: { reputation: 1 },
    updates:
      value === undefined
        ? []
        : [{ id: "reputation", expectedVersion: 1, value }],
    ...(value === undefined ? { settlement: "no-change" } : {}),
  });
}
async function finalize(
  store: DataStore,
  update?: Proposal | readonly Proposal[],
  options: {
    trackerStatus?: RuntimeStatus;
    irStatus?: RuntimeStatus;
    records?: Record<string, DimensionRecord>;
    eventBus?: EventBus;
    continuationLogicalTurn?: number;
  } = {},
) {
  await store.saveTurnResult({
    id: "artifact",
    sessionId: "s",
    turnId: "t",
    origin:
      options.continuationLogicalTurn === undefined ? "player" : "continuation",
    runtimeResults: [],
    commitStatus: "pending",
    durationMs: 1,
    createdAt: at,
  });
  const result = (
    runtimeId: string,
    pluginId: string,
    output: Record<string, unknown>,
    status: RuntimeStatus = "success",
  ) => ({
    runtimeId,
    pluginId,
    runId: runtimeId === "story" ? "narrative-result" : runtimeId,
    turnId: "t",
    status,
    output,
  });
  return finalizeExecution({
    store,
    ...(options.eventBus ? { eventBus: options.eventBus } : {}),
    sessionId: "s",
    turnIds: ["t"],
    executionContext: {
      executionId: "execution",
      origin:
        options.continuationLogicalTurn === undefined
          ? "player"
          : "continuation",
      countPolicy:
        options.continuationLogicalTurn === undefined
          ? "complete-player-turn"
          : "none",
      logicalTurnId: "logical",
      logicalTurn: options.continuationLogicalTurn,
    },
    runtimes: [
      ...runtimes,
      ...(options.irStatus
        ? [
            {
              name: "facts",
              pluginId: "facts",
              description: "facts",
              outputKind: "system",
              outputContract: "world-ir@2",
            } as RuntimeManifest,
          ]
        : []),
    ],
    results: [
      result(
        "owner/context",
        "owner",
        dimensionSnapshotFromRecords(
          options.records ?? { reputation: initial },
        ),
      ),
      result("story", "story", {
        narrativeOutput: "The commission was completed.",
      }),
      {
        ...result("owner/tracker", "owner", {}, options.trackerStatus),
        pendingProposals: update
          ? Array.isArray(update)
            ? update
            : [update]
          : [],
      },
      ...(options.irStatus
        ? [result("facts", "facts", {}, options.irStatus)]
        : []),
    ],
  });
}
const record = async (store: DataStore) =>
  (
    await store.getPluginData(
      "s",
      "owner",
      DIMENSION_DATA_NAMESPACE,
      "reputation",
    )
  )?.value as DimensionRecord;
const receipt = async (store: DataStore) =>
  (
    await store.getPluginData(
      "s",
      "owner",
      DIMENSION_SETTLEMENT_NAMESPACE,
      "narrative-result",
    )
  )?.value as Record<string, unknown> | undefined;

for (const [backend, create] of [
  ["memory", createMemoryStore],
  ["sqlite", () => createSqliteStore(":memory:")],
] as const) {
  describe(`dimension finalization: ${backend}`, () => {
    it("settles an automatic story using its originating input's frozen number", async () => {
      const store = await setup(create);
      await store.updateSession("s", { completedPlayerTurns: 5 });
      const result = await finalize(store, undefined, {
        continuationLogicalTurn: 5,
      });
      expect(result.status).toBe("committed");
      expect(await receipt(store)).toMatchObject({
        source: { resultId: "narrative-result", turnNumber: 5 },
      });
      expect((await store.getSession("s"))?.completedPlayerTurns).toBe(5);
    });
    it("commits story, values, frozen definitions and receipt together; source retries are deduplicated", async () => {
      const store = await setup(create);
      expect((await finalize(store, tracked(5))).status).toBe("committed");
      expect(await record(store)).toMatchObject({ value: 5, version: 2 });
      expect(await receipt(store)).toMatchObject({
        status: "settled",
        definitions: {},
        readVersions: {},
      });
      expect(await receipt(store)).not.toHaveProperty("narrative");
      expect(
        (await buildSessionSnapshot(store, "s"))?.dimensions.reputation?.value,
      ).toBe(5);
      expect(
        (await buildSessionSnapshot(store, "s"))?.dimensions.reputation,
      ).not.toHaveProperty("initialValue");
      const repeated = await createCommitPipeline(store).commitAll([
        tracked(5),
      ]);
      expect(repeated.every((entry) => entry.committed)).toBe(true);
      expect(await record(store)).toMatchObject({ value: 5, version: 2 });
      expect(await receipt(store)).toMatchObject({
        status: "settled",
        version: 2,
      });
    });
    it("records the settlement event once when it is published", async () => {
      const store = await setup(create);
      const eventBus = createEventBus(store);
      const published: string[] = [];
      eventBus.onEmit((event) => published.push(event.type));
      const failures = vi.spyOn(console, "error");
      await finalize(store, undefined, { eventBus });
      await eventBus.flush();
      expect(
        published.filter((type) => type === "dimensions.settlement.changed"),
      ).toHaveLength(1);
      expect(failures).not.toHaveBeenCalled();
      failures.mockRestore();
      await eventBus.close();
    });

    it("registers obligations when initialization and narrative share one commit", async () => {
      const store = await setup(create);
      await store.deletePluginData(
        "s",
        "owner",
        DIMENSION_DATA_NAMESPACE,
        "reputation",
      );
      expect(
        (
          await finalize(
            store,
            [
              proposal(
                { definitions: { reputation: definition } },
                "dimension.initialize",
              ),
              tracked(5),
            ],
            { records: {} },
          )
        ).status,
      ).toBe("committed");
      expect(await record(store)).toMatchObject({ value: 5, version: 2 });
      expect(await receipt(store)).toMatchObject({
        status: "settled",
        definitions: {},
      });
    });
    it("records explicit no-change without incrementing the value version", async () => {
      const store = await setup(create);
      expect((await finalize(store, tracked())).status).toBe("committed");
      expect(await receipt(store)).toMatchObject({ status: "no-change" });
      expect(await record(store)).toMatchObject({ value: 0, version: 1 });
    });
    it.each(["failed", "skipped", "success"] as const)(
      "registers debt even when tracker is %s or never submits a proposal",
      async (trackerStatus) => {
        const store = await setup(create);
        expect(
          (await finalize(store, undefined, { trackerStatus })).status,
        ).toBe("committed");
        expect(await receipt(store)).toMatchObject({
          status: "pending-settlement",
        });
        expect(
          (await store.listMessages("s")).some((message) =>
            message.content.includes("commission"),
          ),
        ).toBe(true);
        expect(
          await dimensionExecutionBarrier({
            session: await store.getSession("s"),
            store,
            sessionId: "s",
            runtimes,
            willNarrate: true,
          }),
        ).toContain("pending");
        expect(
          await dimensionExecutionBarrier({
            session: await store.getSession("s"),
            store,
            sessionId: "s",
            runtimes,
            willNarrate: false,
          }),
        ).toBeUndefined();
      },
    );
    it.each([5, undefined])(
      "keeps a player correction on stale updates/no-change, while committing the story",
      async (value) => {
        const store = await setup(create);
        await store.compareAndSetPluginDataBatch("s", "owner", [
          {
            namespace: DIMENSION_DATA_NAMESPACE,
            key: "reputation",
            expectedVersion: 1,
            value: { ...initial, value: 42, version: 2 },
            timestamp: at,
          },
        ]);
        expect((await finalize(store, tracked(value))).status).toBe(
          "committed",
        );
        expect(await record(store)).toMatchObject({ value: 42, version: 2 });
        // Stale read set surfaces as pending-settlement; the authoritative
        // records-first baseline makes the receipt carry the post-correction
        // version, so the stale update is rejected at the read-set check rather
        // than the value CAS. Either pending reason is correct — assert the
        // terminal state, not a specific message.
        expect(await receipt(store)).toMatchObject({
          status: "pending-settlement",
        });
        expect((await receipt(store))?.error).toBeTruthy();
        expect((await store.listMessages("s")).length).toBe(1);
      },
    );
    it.each(["manual", "skipped"])(
      "allows explicit %s recovery after restart without an automatic success receipt",
      async (settlement) => {
        const store = await setup(create);
        await finalize(store, undefined, { trackerStatus: "failed" });
        const result = await createCommitPipeline(store).commitAll([
          proposal({
            source: { resultId: "narrative-result", turnNumber: 1 },
            readVersions: { reputation: 1 },
            updates: [],
            settlement,
          }),
        ]);
        expect(result.every((entry) => entry.committed)).toBe(true);
        expect(await receipt(store)).toMatchObject({ status: settlement });
        expect(
          await dimensionExecutionBarrier({
            session: await store.getSession("s"),
            store,
            sessionId: "s",
            runtimes,
            willNarrate: true,
          }),
        ).toBeUndefined();
      },
    );
    it("settles from the narrative when the shared extraction failed", async () => {
      // The extraction is supporting evidence. A retry never had it either,
      // so holding the settlement back only stopped the next turn.
      const store = await setup(create);
      expect(
        (await finalize(store, tracked(3), { irStatus: "failed" })).status,
      ).toBe("committed");
      expect(await receipt(store)).toMatchObject({ status: "settled" });
      expect(await record(store)).toMatchObject({ value: 3 });
      expect(
        await dimensionExecutionBarrier({
          session: await store.getSession("s"),
          store,
          sessionId: "s",
          runtimes,
          willNarrate: true,
        }),
      ).toBeUndefined();
    });
    it("keeps invalid rule output as pending, never a schema-invalid value", async () => {
      const store = await setup(create);
      expect((await finalize(store, tracked(101))).status).toBe("committed");
      expect(await receipt(store)).toMatchObject({
        status: "pending-settlement",
      });
      expect(await record(store)).toMatchObject({ value: 0, version: 1 });
    });
    it("drops only the tracker's writes when its proposal is rejected", async () => {
      const store = await setup(create);
      const bad = proposal(
        {
          namespace: DIMENSION_DATA_NAMESPACE,
          key: "reputation",
          value: { ...initial, value: 99 },
        },
        "plugin.data",
      );
      const outcome = await finalize(store, bad);
      expect(outcome).toMatchObject({
        status: "committed",
        isolatedRuntimes: [
          { runtimeId: "owner/tracker", error: expect.any(String) },
        ],
      });
      expect(outcome.failedProposals.map((fp) => fp.proposal.id)).toEqual([
        bad.id,
      ]);
      expect(await record(store)).toMatchObject({ value: 0, version: 1 });
      // The narrative committed, so its obligation stays open for recovery.
      expect(await receipt(store)).toMatchObject({
        status: "pending-settlement",
      });
    });
    it("never resets evolved values on repeated initialization", async () => {
      const store = await setup(create);
      await finalize(store, tracked(5));
      const result = await createCommitPipeline(store).commitAll([
        proposal(
          { definitions: { reputation: definition } },
          "dimension.initialize",
        ),
      ]);
      expect(result.every((entry) => entry.committed)).toBe(true);
      expect(await record(store)).toMatchObject({ value: 5, version: 2 });
    });
    describe("initialization from an optional runtime", () => {
      // A story committed beside an optional initializer: the initializer's
      // write must obey the commit policy and its own savepoint.
      async function initialize(
        store: DataStore,
        options: {
          policy?: "veto" | "rewrite";
          extra?: readonly Proposal[];
        } = {},
      ) {
        await store.deletePluginData(
          "s",
          "owner",
          DIMENSION_DATA_NAMESPACE,
          "reputation",
        );
        const hookPipeline = createHookPipeline();
        hookPipeline.register({
          id: "dimension-policy",
          event: "PreStateCommit",
          handler: async (_ctx, payload) => {
            const { proposal: seen } = payload as { proposal: Proposal };
            if (seen.type !== "dimension.initialize" || !options.policy)
              return { action: "continue" };
            if (options.policy === "veto")
              return { action: "abort", reason: "Policy forbids it" };
            return {
              action: "continue",
              replace: {
                proposal: {
                  ...seen,
                  payload: {
                    definitions: {
                      reputation: { ...definition, initialValue: 7 },
                    },
                  },
                },
              },
            };
          },
        });
        const result = (
          runtimeId: string,
          pluginId: string,
          output: Record<string, unknown>,
        ) => ({
          runtimeId,
          pluginId,
          runId: runtimeId === "story" ? "narrative-result" : runtimeId,
          turnId: "t",
          status: "success" as const,
          output,
        });
        return finalizeExecution({
          store,
          hookPipeline,
          sessionId: "s",
          turnIds: [],
          executionContext: {
            executionId: "execution",
            origin: "player",
            countPolicy: "complete-player-turn",
            logicalTurnId: "logical",
          },
          runtimes: [
            ...runtimes.slice(0, 2),
            {
              name: "owner/initializer",
              pluginId: "owner",
              outputKind: "system",
            },
          ] as RuntimeManifest[],
          results: [
            result("owner/context", "owner", {}),
            result("story", "story", {
              narrativeOutput: "The commission was completed.",
            }),
            {
              ...result("owner/initializer", "owner", {}),
              pendingProposals: [
                proposal(
                  { definitions: { reputation: definition } },
                  "dimension.initialize",
                ),
                ...(options.extra ?? []),
              ],
            },
          ],
        });
      }
      const dropped = {
        status: "committed",
        isolatedRuntimes: [
          { runtimeId: "owner/initializer", error: expect.any(String) },
        ],
      };

      it("writes the initial value and freezes it in the receipt", async () => {
        const store = await setup(create);
        const outcome = await initialize(store);
        expect(outcome.status).toBe("committed");
        expect(outcome.isolatedRuntimes).toBeUndefined();
        expect(await record(store)).toMatchObject({ value: 0, version: 1 });
        expect(await receipt(store)).toMatchObject({
          status: "pending-settlement",
          definitions: { reputation: definition },
          readVersions: { reputation: 1 },
        });
      });
      it("writes nothing when the policy vetoes initialization", async () => {
        const store = await setup(create);
        expect(await initialize(store, { policy: "veto" })).toMatchObject(
          dropped,
        );
        expect(await record(store)).toBeUndefined();
        // No committed dimension has a rule, so the story owes no settlement.
        expect(await receipt(store)).toBeUndefined();
        expect((await store.listMessages("s")).length).toBe(1);
      });
      it("writes the rewritten definition, never the one first proposed", async () => {
        const store = await setup(create);
        const outcome = await initialize(store, { policy: "rewrite" });
        expect(outcome.status).toBe("committed");
        expect(outcome.isolatedRuntimes).toBeUndefined();
        expect(await record(store)).toMatchObject({ value: 7, version: 1 });
        expect(await receipt(store)).toMatchObject({
          status: "pending-settlement",
          definitions: { reputation: { initialValue: 7 } },
          readVersions: { reputation: 1 },
        });
      });
      it("rolls initialization back with a later rejected write of the same runtime", async () => {
        const store = await setup(create);
        const rejected = proposal(
          {
            namespace: DIMENSION_DATA_NAMESPACE,
            key: "reputation",
            value: { ...initial, value: 99 },
          },
          "plugin.data",
        );
        expect(await initialize(store, { extra: [rejected] })).toMatchObject(
          dropped,
        );
        expect(await record(store)).toBeUndefined();
        expect(await receipt(store)).toBeUndefined();
      });
    });
    // P0-2 regression: a retry replays the original narrative result, whose
    // runId is the frozen source.resultId. The tracker resolves the receipt
    // by `narrative.source.resultId` — the SAME key the obligation was
    // registered under — so a retried settlement must find the pending
    // receipt, not be reported as an unknown source, and must not double-apply.
    it("retried settlement finds the pending receipt keyed by the narrative source id", async () => {
      const store = await setup(create);
      // First turn: narrative commits, tracker fails → pending obligation under
      // the narrative's source id ("narrative-result", its runId).
      expect(
        (await finalize(store, undefined, { trackerStatus: "failed" })).status,
      ).toBe("committed");
      expect(await receipt(store)).toMatchObject({
        status: "pending-settlement",
      });
      // Retry: the tracker submits updates referencing the same narrative
      // source.resultId (replayed frozen turn) — must settle, not error.
      const result = await createCommitPipeline(store).commitAll([
        proposal({
          source: { resultId: "narrative-result", turnNumber: 1 },
          readVersions: { reputation: 1 },
          updates: [{ id: "reputation", expectedVersion: 1, value: 7 }],
        }),
      ]);
      expect(result.every((entry) => entry.committed)).toBe(true);
      expect(await record(store)).toMatchObject({ value: 7, version: 2 });
      expect(await receipt(store)).toMatchObject({
        status: "settled",
        definitions: {},
        readVersions: {},
      });
      // A second retry against the now-settled source is a deduplicated no-op,
      // not a double-application.
      const again = await createCommitPipeline(store).commitAll([
        proposal({
          source: { resultId: "narrative-result", turnNumber: 1 },
          readVersions: { reputation: 1 },
          updates: [{ id: "reputation", expectedVersion: 1, value: 7 }],
        }),
      ]);
      expect(again.every((entry) => entry.committed)).toBe(true);
      expect(await record(store)).toMatchObject({ value: 7, version: 2 });
    });
  });
}
it("keeps frozen public reads separate from later writes, and publishes committed values afterward", async () => {
  const store = await setup();
  const baseline = await createWorldModelView(store, "s");
  await finalize(store, tracked(5));
  const frozen = await createWorldModelView(store, "s", [], [], undefined, {
    dimensionProviderPluginId: "owner",
    dimensions: baseline.dimensions,
  });
  expect(frozen.dimensions.reputation?.value).toBe(0);
  expect(
    (await createWorldModelView(store, "s")).dimensions.reputation?.value,
  ).toBe(5);
});

describe("story gate on the dimension provider", () => {
  const manifests = (providerFails: boolean): RuntimeManifest[] => [
    {
      name: "owner/context",
      pluginId: "owner",
      description: "provider",
      stage: "pre-turn",
      runtimeType: "function",
      handler: "./context.js",
      trigger: { type: "auto" },
      outputKind: "system",
      outputContract: DIMENSION_CONTRACT,
      ...(providerFails ? { maxRetries: 0 } : {}),
    },
    {
      name: "story/manual",
      pluginId: "story",
      description: "story",
      runtimeType: "function",
      handler: "./story.js",
      trigger: { type: "manual" },
      outputKind: "story",
    },
    {
      name: "story/auto",
      pluginId: "story",
      description: "story",
      stage: "narrative",
      runtimeType: "function",
      handler: "./story.js",
      trigger: { type: "auto" },
      outputKind: "story",
    },
  ];
  const run = async (
    providerFails: boolean,
    manualTrigger?: { runtimeId: string },
  ) => {
    const store = await setup();
    const seen: unknown[] = [];
    const result = await runTurnPipeline(
      {
        origin: "player",
        sessionId: "s",
        turnId: "t",
        playerMessage: "go",
        ...(manualTrigger ? { manualTrigger } : {}),
      },
      manifests(providerFails),
      {
        store,
        // The host's world-context provider publishes committed dimensions.
        extensionExecution: {
          run: async () => ({
            dimensionProviderPluginId: "owner",
            dimensions: (await createWorldModelView(store, "s")).dimensions,
          }),
        } as never,
        llm: {
          generate: async () => {
            throw new Error("Function runtimes do not use the LLM");
          },
        },
        loadRuntime: async (manifest) => ({
          manifest,
          promptTemplate: "",
          handler: async (ctx): Promise<HandlerResult> => {
            if (manifest.outputContract === DIMENSION_CONTRACT) {
              if (providerFails) throw new Error("provider down");
              return {
                outcome: "success",
                value: JSON.parse(JSON.stringify(ctx.world!.dimensions)),
              };
            }
            seen.push(ctx.world?.dimensions.reputation?.value);
            return { outcome: "success", value: { narrativeOutput: "ok" } };
          },
        }),
      },
    );
    return { result, seen };
  };

  it("narrates a targeted manual story run from the frozen committed snapshot", async () => {
    const { result, seen } = await run(false, { runtimeId: "story/manual" });
    expect(
      result.runtimeResults.map((entry) => [entry.runtimeId, entry.status]),
    ).toEqual([["story/manual", "success"]]);
    expect(seen).toEqual([0]);
  });

  it("narrates from the frozen committed snapshot when the provider ran and failed", async () => {
    const { result, seen } = await run(true);
    const status = (runtimeId: string) =>
      result.runtimeResults.find((entry) => entry.runtimeId === runtimeId)
        ?.status;
    expect(result.abortReason).toBeUndefined();
    expect(status("owner/context")).toBe("failed");
    expect(status("story/auto")).toBe("success");
    // The values the provider would have republished, not a stale copy.
    expect(seen).toEqual([0]);
  });

  it("narrates while the bound provider is not running, with its dimensions as they were", async () => {
    // The session bound "owner", which is uninstalled now: only the story
    // plugin runs, and no world-context provider answers.
    const store = await setup();
    const seen: unknown[] = [];
    const result = await runTurnPipeline(
      { origin: "player", sessionId: "s", turnId: "t", playerMessage: "go" },
      manifests(false).filter((manifest) => manifest.pluginId === "story"),
      {
        store,
        // No plugin provides an extension: each point gives back its input.
        extensionExecution: {
          run: async (_point: unknown, input: unknown) => input,
        } as never,
        llm: {
          generate: async () => {
            throw new Error("Function runtimes do not use the LLM");
          },
        },
        loadRuntime: async (manifest) => ({
          manifest,
          promptTemplate: "",
          handler: async (ctx): Promise<HandlerResult> => {
            seen.push(ctx.world?.dimensions.reputation?.value);
            return { outcome: "success", value: { narrativeOutput: "ok" } };
          },
        }),
      },
    );
    expect(result.abortReason).toBeUndefined();
    expect(
      result.runtimeResults.find((entry) => entry.runtimeId === "story/auto"),
    ).toMatchObject({ status: "success" });
    expect(seen).toEqual([0]);
  });
});

describe("dimension execution barrier", () => {
  const provider = (pluginId: string) =>
    ({
      name: `${pluginId}/context`,
      pluginId,
      outputKind: "system",
      outputContract: DIMENSION_CONTRACT,
    }) as RuntimeManifest;
  const story = runtimes.filter((runtime) => runtime.pluginId === "story");
  const barrier = async (active: readonly RuntimeManifest[]) => {
    const store = await setup();
    return dimensionExecutionBarrier({
      session: await store.getSession("s"),
      store,
      sessionId: "s",
      runtimes: active,
      willNarrate: true,
    });
  };

  it("lets the story run when the bound provider is not running", async () => {
    expect(await barrier(story)).toBeUndefined();
  });

  it("names a provider that would take the bound one's place", async () => {
    const reason = await barrier([...story, provider("other")]);
    expect(reason).toContain('"owner"');
    expect(reason).toContain('"other"');
  });

  it("names every provider when several run", async () => {
    expect(
      await barrier([...story, provider("owner"), provider("other")]),
    ).toContain("(owner, other)");
  });
});

describe("settlement receipt retention", () => {
  it("keeps the newest resolved receipts and every pending one", async () => {
    const store = await setup();
    const receipt = (status: string, n: number) => ({
      source: { resultId: `old-${n}`, turnNumber: n },
      status,
      readVersions: { reputation: 1 },
      definitions: {},
      sourceTurnId: `t${n}`,
      version: 1,
    });
    // Oldest first: one unresolved receipt, then 25 resolved ones.
    for (let n = 0; n < 26; n++)
      await store.compareAndSetPluginDataBatch("s", "owner", [
        {
          namespace: DIMENSION_SETTLEMENT_NAMESPACE,
          key: `old-${n}`,
          expectedVersion: null,
          value: receipt(n === 0 ? "pending-settlement" : "settled", n),
          timestamp: `2026-10-02T00:00:${String(n).padStart(2, "0")}.000Z`,
        },
      ]);

    await store.withTransaction((tx) =>
      registerDimensionSettlements({
        sink: tx,
        sessionId: "s",
        scope: {
          provider: "owner",
          publisher: "owner/context",
          locale: "en-US",
          turnNumber: 27,
        },
        runtimes,
        results: [
          {
            runtimeId: "story",
            turnId: "t",
            runId: "new",
            status: "success" as const,
            output: null,
          },
        ],
      }),
    );

    const keys = (
      await store.listPluginData("s", "owner", DIMENSION_SETTLEMENT_NAMESPACE)
    ).map((row) => row.key);
    expect(keys).toContain("old-0");
    expect(keys).toContain("new");
    expect(keys).not.toContain("old-1");
    expect(keys).not.toContain("old-5");
    expect(keys).toContain("old-6");
    expect(keys).toHaveLength(22);
  });

  it("persists transitionState atomically under CAS, keeps it out of public events, and preserves it across tracker updates", async () => {
    const store = await setup(() => createSqliteStore(":memory:"));
    const pipeline = createCommitPipeline(store);

    // 1. Transition-state-only commit persists under CAS, bumps version, and emits no public dimensions.changed event.
    const [stateOnly] = await pipeline.commitAll([
      proposal({
        updates: [
          {
            id: "reputation",
            expectedVersion: 1,
            value: 0,
            transitionState: { lastElapsed: 7, remainders: { drain: -0.1 } },
          },
        ],
      }),
    ]);
    expect(stateOnly!.committed).toBe(true);
    expect(stateOnly!.event).toBeUndefined();
    const afterStateOnly = (await store.getPluginData(
      "s",
      "owner",
      DIMENSION_DATA_NAMESPACE,
      "reputation",
    ))!.value as DimensionRecord;
    expect(afterStateOnly.version).toBe(2);
    expect(afterStateOnly.transitionState).toEqual({
      lastElapsed: 7,
      remainders: { drain: -0.1 },
    });

    // 2. Stale expectedVersion fails with dimension-version-conflict.
    const [stale] = await pipeline.commitAll([
      proposal({
        updates: [
          {
            id: "reputation",
            expectedVersion: 1,
            value: 5,
            transitionState: { lastElapsed: 10 },
          },
        ],
      }),
    ]);
    expect(stale!.committed).toBe(false);
    expect(stale!.code).toBe("dimension-version-conflict");

    // 3. Value update without transitionState preserves persisted transitionState and never leaks it in dimensions.changed.
    const [valueChange] = await pipeline.commitAll([
      proposal({
        updates: [{ id: "reputation", expectedVersion: 2, value: 10 }],
      }),
    ]);
    expect(valueChange!.committed).toBe(true);
    expect(valueChange!.event?.type).toBe("dimensions.changed");
    const publicDim = (
      valueChange!.event!.payload as {
        dimensions: Record<string, Record<string, unknown>>;
      }
    ).dimensions.reputation!;
    expect(publicDim.value).toBe(10);
    expect("transitionState" in publicDim).toBe(false);

    const afterValueChange = (await store.getPluginData(
      "s",
      "owner",
      DIMENSION_DATA_NAMESPACE,
      "reputation",
    ))!.value as DimensionRecord;
    expect(afterValueChange.version).toBe(3);
    expect(afterValueChange.value).toBe(10);
    expect(afterValueChange.transitionState).toEqual({
      lastElapsed: 7,
      remainders: { drain: -0.1 },
    });
  });
});
