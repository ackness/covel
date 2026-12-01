import { describe, expect, it } from "vitest";
import {
  exportSessionCheckpoint,
  replaceSessionFromCheckpoint,
  type CharacterRecord,
  type PluginDataRecord,
} from "../src/index.js";
import { createMemoryStore } from "../src/memory-entry.js";
import { createSqliteStore } from "../src/sqlite-entry.js";

import {
  makeCharacter,
  makeEvent,
  makeMessage,
  makeLorebookEntry,
  makeRuntimeExport,
  makeRuntimeOutput,
  makeSession,
  makeSnapshot,
  makeToolCall,
  makeTurnMessage,
  makeTurnResult,
  makeTraceEvent,
  makeWorld,
} from "../src/contract/test-fixtures.js";

describe("session checkpoint transfer", () => {
  it.each(["memory", "sqlite"])(
    "keeps presentation spend off the wire and preserves live hydration spend on %s",
    async (backend) => {
      const store =
        backend === "memory"
          ? createMemoryStore()
          : createSqliteStore(":memory:");
      const session = makeSession({
        metadata: { sessionIncarnationNonce: "live-incarnation" },
      });
      try {
        await store.createSession(session);
        const row: PluginDataRecord = {
          id: "spend",
          sessionId: session.id,
          pluginId: "__kernel:presentation",
          namespace: "_presentation_budget",
          key: "source-runtime",
          value: {
            version: 1,
            limits: { calls: 2, generations: 0 },
            used: { calls: 1, generations: 0 },
          },
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        };
        await store.setPluginData(row);
        const checkpoint = await exportSessionCheckpoint(store, session.id, {
          revision: 1,
          actionId: "export",
        });
        expect(checkpoint.pluginData).toEqual([]);
        await replaceSessionFromCheckpoint(store, checkpoint);
        expect(
          await store.getPluginData(
            session.id,
            row.pluginId,
            row.namespace,
            row.key,
          ),
        ).toEqual(row);
        await expect(
          replaceSessionFromCheckpoint(store, {
            ...checkpoint,
            pluginData: [row],
          }),
        ).rejects.toThrow(/kernel bookkeeping/);
        const snapshot = makeSnapshot({ sessionId: session.id });
        await expect(
          replaceSessionFromCheckpoint(store, {
            ...checkpoint,
            snapshots: [
              {
                ...snapshot,
                payload: { ...snapshot.payload, pluginData: [row] },
              },
            ],
          }),
        ).rejects.toThrow(/kernel bookkeeping/);
        await replaceSessionFromCheckpoint(store, checkpoint, {
          session: {
            ...session,
            metadata: { sessionIncarnationNonce: "reset-incarnation" },
          },
        });
        expect(
          await store.getPluginData(
            session.id,
            row.pluginId,
            row.namespace,
            row.key,
          ),
        ).toBeNull();
        await store.setPluginData(row);
        await store.deleteSession(session.id);
        expect(await store.listPluginDataSessionScope(session.id)).toEqual([]);
      } finally {
        await store.close();
      }
    },
  );
  it("keeps _runtime_job_control sequence counters off exported checkpoints while preserving live incarnation counters", async () => {
    const store = createMemoryStore();
    const session = makeSession({
      metadata: { sessionIncarnationNonce: "live-incarnation" },
    });
    await store.createSession(session);
    const counterRow: PluginDataRecord = {
      id: `${session.id}:mod:_runtime_job_control:sequence`,
      sessionId: session.id,
      pluginId: "mod",
      namespace: "_runtime_job_control",
      key: "sequence",
      value: { sequence: 3 },
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
    await store.setPluginData(counterRow);

    const checkpoint = await exportSessionCheckpoint(store, session.id, {
      revision: 1,
      actionId: "export",
    });
    expect(checkpoint.pluginData).toEqual([]);

    await replaceSessionFromCheckpoint(store, checkpoint);
    expect(
      await store.getPluginData(
        session.id,
        counterRow.pluginId,
        counterRow.namespace,
        counterRow.key,
      ),
    ).toEqual(counterRow);

    await replaceSessionFromCheckpoint(store, checkpoint, {
      session: {
        ...session,
        metadata: { sessionIncarnationNonce: "fresh-incarnation" },
      },
    });
    expect(
      await store.getPluginData(
        session.id,
        counterRow.pluginId,
        counterRow.namespace,
        counterRow.key,
      ),
    ).toBeNull();
  });
  it("keeps recovery records without copying model diagnostics into a private checkpoint", async () => {
    const store = createMemoryStore();
    const session = makeSession({
      metadata: { autoAdvanceLimit: 7, retained: true },
    });
    await store.createSession(session);
    const payload = {
      request: { messages: [{ content: "x".repeat(1_000_000) }] },
    };
    await store.addTraceEvent(
      makeTraceEvent({ sessionId: session.id, type: "llm.calling", payload }),
    );
    await store.saveEvent(
      makeEvent({ sessionId: session.id, topic: "trace", payload }),
    );
    await store.addTraceEvent(
      makeTraceEvent({
        sessionId: session.id,
        id: "recovery",
        type: "turn.started",
        payload: { recoveryAction: { type: "submit_actions" } },
      }),
    );
    const checkpoint = await exportSessionCheckpoint(store, session.id, {
      revision: 1,
      actionId: "test",
    });
    expect(checkpoint.traceEvents.map((event) => event.id)).toEqual([
      "recovery",
    ]);
    expect(checkpoint.events).toEqual([]);
    expect(checkpoint.session.metadata).toMatchObject({
      autoAdvanceLimit: 7,
      retained: true,
    });
    expect(JSON.stringify(checkpoint).length).toBeLessThan(10_000);
    expect(await store.listTraceEvents(session.id)).toHaveLength(2);
  });
  it("keeps the journals of the latest executions and all of the conversation", async () => {
    const store = createMemoryStore();
    const session = makeSession();
    await store.createSession(session);
    const turns = 60;
    for (let turn = 0; turn < turns; turn += 1) {
      const turnId = `turn-${turn}`;
      const createdAt = new Date(Date.UTC(2026, 9, 7, 0, turn)).toISOString();
      const at = { sessionId: session.id, turnId, createdAt };
      await store.addMessage(
        makeMessage({
          sessionId: session.id,
          id: `message-${turn}`,
          createdAt,
        }),
      );
      await store.appendTurnMessage(
        makeTurnMessage({ ...at, id: `turn-message-${turn}` }),
      );
      await store.saveTurnResult(
        makeTurnResult({ ...at, id: `result-${turn}` }),
      );
      await store.saveRuntimeOutput(
        makeRuntimeOutput({
          ...at,
          id: `output-${turn}`,
          timestamp: createdAt,
        }),
      );
      await store.saveToolCall(makeToolCall({ ...at, id: `call-${turn}` }));
      await store.saveEvent(makeEvent({ ...at, id: `event-${turn}` }));
      for (const type of [
        "turn.started",
        "runtime.completed",
        "turn.completed",
      ])
        await store.addTraceEvent(
          makeTraceEvent({ ...at, id: `${type}-${turn}`, type }),
        );
    }
    const checkpoint = await exportSessionCheckpoint(store, session.id, {
      revision: 1,
      actionId: "test",
    });
    // What a later turn reads is whole.
    expect(checkpoint.messages).toHaveLength(turns);
    expect(checkpoint.turnMessages).toHaveLength(turns);
    // The status of every execution can still be read.
    expect(checkpoint.traceEvents.map((event) => event.type).sort()).toEqual([
      ...Array.from({ length: turns }, () => "turn.completed"),
      ...Array.from({ length: turns }, () => "turn.started"),
    ]);
    // Results and outputs are those of the latest executions.
    expect(checkpoint.turnResults).toHaveLength(40);
    expect(checkpoint.turnResults.at(-1)?.turnId).toBe(`turn-${turns - 1}`);
    expect(checkpoint.runtimeOutputs.map((output) => output.turnId)).toEqual(
      expect.arrayContaining(["turn-20", `turn-${turns - 1}`]),
    );
    expect(checkpoint.runtimeOutputs).toHaveLength(40);
    // Logs that nothing reads stay behind.
    expect(checkpoint.toolCalls).toEqual([]);
    expect(checkpoint.events).toEqual([]);
  });

  it.each(["memory", "sqlite"])(
    "retains the latest run correction and an independent twin on %s",
    async (backend) => {
      const store =
        backend === "memory"
          ? createMemoryStore()
          : createSqliteStore(":memory:");
      const session = makeSession();
      try {
        await store.createSession(session);
        await store.saveTurnResult(
          makeTurnResult({ sessionId: session.id, turnId: "turn" }),
        );
        const statuses = [
          ["child", "success"],
          ["top", "success"],
          ["child", "suspended"],
          ["child", "failed"],
        ];
        for (const [index, [runId, status]] of statuses.entries())
          await store.addTraceEvent(
            makeTraceEvent({
              sessionId: session.id,
              turnId: "turn",
              type:
                status === "failed" ? "runtime.failed" : "runtime.completed",
              payload: {
                pluginId: "probe",
                runtimeId: "probe/child",
                runId,
                status,
              },
              createdAt: new Date(
                Date.UTC(2026, 9, 7, 0, 0, index),
              ).toISOString(),
            }),
          );
        const checkpoint = await exportSessionCheckpoint(store, session.id, {
          revision: 1,
          actionId: "reload",
        });
        expect(checkpoint.traceEvents.map((row) => row.payload)).toEqual([
          expect.objectContaining({ runId: "top", status: "success" }),
          expect.objectContaining({ runId: "child", status: "failed" }),
        ]);
        await replaceSessionFromCheckpoint(
          store,
          JSON.parse(JSON.stringify(checkpoint)),
        );
        expect(
          (await store.listTraceEvents(session.id)).map((row) => row.payload),
        ).toEqual(checkpoint.traceEvents.map((row) => row.payload));
      } finally {
        await store.close();
      }
    },
  );

  it("carries only the newest revision of each runtime export", async () => {
    const store = createMemoryStore();
    const session = makeSession();
    await store.createSession(session);
    for (const revision of [1, 2, 3]) {
      await store.appendRuntimeExport(
        makeRuntimeExport({
          sessionId: session.id,
          recordAs: "world.facts",
          revision,
          value: { revision },
        }),
      );
    }
    await store.appendRuntimeExport(
      makeRuntimeExport({
        sessionId: session.id,
        recordAs: "quest.log",
        revision: 1,
        value: { revision: 1 },
      }),
    );
    const checkpoint = await exportSessionCheckpoint(store, session.id, {
      revision: 1,
      actionId: "test",
    });
    expect(
      checkpoint.runtimeExports
        .map((record) => `${record.recordAs}@${record.revision}`)
        .sort(),
    ).toEqual(["quest.log@1", "world.facts@3"]);
  });

  it("keeps the export revision a queued job reads, across export and restore", async () => {
    const source = createMemoryStore();
    const session = makeSession();
    await source.createSession(session);
    const at = (minute: number) => `2026-08-25T00:0${minute}:00.000Z`;
    for (const revision of [1, 2, 3, 4]) {
      await source.appendRuntimeExport(
        makeRuntimeExport({
          sessionId: session.id,
          recordAs: "world.facts",
          revision,
          value: { revision },
          committedAt: at(revision),
        }),
      );
    }
    await source.appendRuntimeExport(
      makeRuntimeExport({
        sessionId: session.id,
        recordAs: "quest.log",
        revision: 1,
        value: { revision: 1 },
        committedAt: at(4),
      }),
    );
    // The job's source execution began after revision 2 and before 3.
    const jobSourceStart = "2026-08-25T00:02:30.000Z";
    const frozenRead = async (
      checkpoint: Awaited<ReturnType<typeof exportSessionCheckpoint>>,
    ) => {
      const target = createMemoryStore();
      await replaceSessionFromCheckpoint(target, checkpoint);
      const producer = checkpoint.runtimeExports[0]!.producerRuntimeId;
      return (
        await target.getLatestRuntimeExport(
          session.id,
          producer,
          "world.facts",
          { atOrBefore: jobSourceStart },
        )
      )?.revision;
    };

    const withJob = await exportSessionCheckpoint(source, session.id, {
      revision: 1,
      actionId: "test",
      exportsReadableFrom: jobSourceStart,
    });
    expect(
      withJob.runtimeExports
        .map((record) => `${record.recordAs}@${record.revision}`)
        .sort(),
    ).toEqual([
      "quest.log@1",
      "world.facts@2",
      "world.facts@3",
      "world.facts@4",
    ]);
    expect(await frozenRead(withJob)).toBe(2);

    // Without a job nothing reads the past, and that read finds nothing.
    const idle = await exportSessionCheckpoint(source, session.id, {
      revision: 1,
      actionId: "test",
    });
    expect(await frozenRead(idle)).toBeUndefined();
  });

  it("exports and atomically restores durable session domains", async () => {
    const source = createMemoryStore();
    const target = createMemoryStore();
    const sessionId = "browser-session";
    const world = makeWorld({ id: "browser-world" });
    const session = makeSession({ id: sessionId, worldId: world.id });
    const character: CharacterRecord = makeCharacter({
      sessionId,
      id: "character-1",
    });
    const pluginData: PluginDataRecord = {
      id: "plugin-data-1",
      sessionId,
      pluginId: "test-plugin",
      namespace: "test",
      key: "value",
      value: { ok: true },
      createdAt: "2026-08-25T00:00:00.000Z",
      updatedAt: "2026-08-25T00:00:00.000Z",
    };

    await source.upsertWorld(world);
    await source.createSession(session);
    await source.addMessage(makeMessage({ sessionId, id: "message-1" }));
    await source.appendTurnMessage(
      makeTurnMessage({ sessionId, id: "turn-message-1" }),
    );
    await source.saveEvent(makeEvent({ sessionId, id: "event-1" }));
    await source.upsertCharacter(character);
    await source.upsertCharacterSchema({
      sessionId,
      version: 2,
      types: ["enemy"],
      attributes: [],
      createdAt: "2026-08-25T00:00:00.000Z",
      updatedAt: "2026-08-25T00:00:00.000Z",
    });
    await source.upsertLorebookEntries([
      makeLorebookEntry({ sessionId, id: "same", owner: { kind: "world" } }),
      makeLorebookEntry({
        sessionId,
        id: "same",
        owner: { kind: "plugin", pluginId: "writer" },
      }),
    ]);
    await source.setPluginData(pluginData);

    await source.saveSnapshot(makeSnapshot({ sessionId }));
    const checkpoint = await exportSessionCheckpoint(source, sessionId, {
      revision: 1,
      actionId: "bootstrap",
      committedAt: "2026-08-25T00:00:00.000Z",
    });
    expect(checkpoint.characters).toEqual([character]);
    expect(checkpoint.pluginData).toEqual([pluginData]);
    expect(checkpoint).not.toHaveProperty("state");
    expect(checkpoint.snapshots).toHaveLength(1);
    for (const snapshot of checkpoint.snapshots) {
      expect(snapshot.payload).not.toHaveProperty("stateSchemas");
      expect(snapshot.payload).not.toHaveProperty("stateEntries");
    }
    await replaceSessionFromCheckpoint(target, checkpoint, {
      writeWorld: true,
    });

    expect(await target.getSession(sessionId)).toEqual(session);
    expect(await target.getWorld(world.id)).toEqual(world);
    expect(await target.listMessages(sessionId)).toEqual(checkpoint.messages);
    expect(await target.listTurnMessages(sessionId)).toEqual(
      checkpoint.turnMessages,
    );
    expect(await target.listEvents(sessionId)).toEqual(checkpoint.events);
    expect(await target.listCharacters(sessionId)).toEqual([character]);
    expect(await target.getCharacterSchema(sessionId)).toEqual(
      checkpoint.characterSchema,
    );
    expect(await target.listSessionLorebookEntries(sessionId)).toEqual(
      checkpoint.lorebookEntries,
    );
    expect(await target.listPluginDataSessionScope(sessionId)).toEqual([
      pluginData,
    ]);
  });

  it("allows the server to preserve private session metadata", async () => {
    const source = createMemoryStore();
    const target = createMemoryStore();
    const session = makeSession({ id: "browser-session", metadata: { ui: 1 } });
    await source.createSession(session);
    await target.createSession(
      makeSession({
        id: session.id,
        metadata: { ownerTokenHash: "server-private" },
      }),
    );
    const checkpoint = await exportSessionCheckpoint(source, session.id, {
      revision: 1,
      actionId: "bootstrap",
    });

    await replaceSessionFromCheckpoint(target, checkpoint, {
      session: {
        ...checkpoint.session,
        metadata: {
          ...checkpoint.session.metadata,
          ...(await target.getSession(session.id))?.metadata,
        },
      },
    });

    expect((await target.getSession(session.id))?.metadata).toEqual({
      ui: 1,
      ownerTokenHash: "server-private",
    });
  });

  it("preserves shared worlds unless world writes are explicitly authorized", async () => {
    const source = createMemoryStore();
    const target = createMemoryStore();
    const world = makeWorld({ id: "shared-world", name: "Shared world" });
    const session = makeSession({ id: "browser-session", worldId: world.id });
    await target.upsertWorld(world);
    await source.upsertWorld({ ...world, name: "Browser edit" });
    await source.createSession(session);
    const checkpoint = await exportSessionCheckpoint(source, session.id, {
      revision: 1,
      actionId: "bootstrap",
    });

    await replaceSessionFromCheckpoint(target, checkpoint);

    expect(await target.getWorld(world.id)).toEqual(world);
    expect(await target.getSession(session.id)).toEqual(session);
  });
});

it.each(["memory", "sqlite"])(
  "preserves host story annotations through JSON checkpoint validation and replacement on %s",
  async (backend) => {
    const store =
      backend === "memory"
        ? createMemoryStore()
        : createSqliteStore(":memory:");
    try {
      const session = makeSession();
      await store.createSession(session);
      const message = makeMessage({
        id: "story-with-notice",
        sessionId: session.id,
        role: "assistant",
        metadata: { kind: "story", operationFailures: { count: 2 } },
      });
      await store.addMessage(message);
      const checkpoint = await exportSessionCheckpoint(store, session.id, {
        revision: 1,
        actionId: "notice-export",
      });
      await store.addMessage(
        makeMessage({ id: "later-message", sessionId: session.id }),
      );
      await replaceSessionFromCheckpoint(
        store,
        JSON.parse(JSON.stringify(checkpoint)),
      );
      expect(await store.listMessages(session.id)).toEqual([message]);
      await store.deleteSession(session.id);
      expect(await store.listMessages(session.id)).toEqual([]);
    } finally {
      await store.close();
    }
  },
);

it("clears backend-local embeddingModelId and embeddingLockedAt on checkpoint export and restore so target stores re-lock cleanly", async () => {
  const source = createMemoryStore();
  const target = createMemoryStore();
  try {
    const session = makeSession({ id: "sess-embed-checkpoint" });
    await source.createSession(session);
    const model = await source.ensureVectorModel({
      modelId: "embed/source",
      provider: "test",
      modelName: "embed",
      dim: 2,
    });
    await source.lockSessionEmbeddingModel(session.id, model);
    expect((await source.getSession(session.id))?.embeddingModelId).toBe(
      model.modelRegistryId,
    );

    const checkpoint = await exportSessionCheckpoint(source, session.id, {
      revision: 1,
      actionId: "embed-export",
    });
    expect(checkpoint.session.embeddingModelId).toBeUndefined();
    expect(checkpoint.session.embeddingLockedAt).toBeUndefined();

    // Even if a caller passes a session override carrying stale lock fields,
    // restore strips them so the target backend re-locks cleanly.
    await replaceSessionFromCheckpoint(target, checkpoint, {
      session: {
        ...checkpoint.session,
        embeddingModelId: 999,
        embeddingLockedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const restored = await target.getSession(session.id);
    expect(restored?.embeddingModelId).toBeUndefined();
    expect(restored?.embeddingLockedAt).toBeUndefined();
    expect(await target.resolveSessionVectorTarget(session.id)).toBeNull();

    const targetModel = await target.ensureVectorModel({
      modelId: "embed/target",
      provider: "test",
      modelName: "embed",
      dim: 2,
    });
    await target.lockSessionEmbeddingModel(session.id, targetModel);
    expect(await target.resolveSessionVectorTarget(session.id)).toEqual(
      targetModel,
    );
  } finally {
    await source.close();
    await target.close();
  }
});

it.each(["memory", "sqlite"] as const)(
  "strips unbacked session and snapshot branch pointers across %s checkpoint transfer",
  async (backend) => {
    const source =
      backend === "memory"
        ? createMemoryStore()
        : createSqliteStore(":memory:");
    const target =
      backend === "memory"
        ? createMemoryStore()
        : createSqliteStore(":memory:");
    const session = makeSession({
      activeNodeId: "node-leaf",
      branchEpoch: 3,
      branchWriteWatermark: 42,
    });
    const snapshot = makeSnapshot({
      sessionId: session.id,
      branchNodeId: "node-leaf",
    });
    try {
      await source.createSession(session);
      await source.saveSnapshot(snapshot);

      const checkpoint = await exportSessionCheckpoint(source, session.id, {
        revision: 1,
        actionId: "branch-export",
      });
      expect(checkpoint.session.activeNodeId).toBeUndefined();
      expect(checkpoint.session.branchEpoch).toBeUndefined();
      expect(checkpoint.session.branchWriteWatermark).toBeUndefined();
      expect(checkpoint.snapshots[0]?.branchNodeId).toBeUndefined();

      // Even if a checkpoint payload or session override carries branch pointers,
      // restore strips them because turn_nodes are excluded from checkpoints.
      await replaceSessionFromCheckpoint(
        target,
        {
          ...checkpoint,
          session: {
            ...checkpoint.session,
            activeNodeId: "dangling-node",
            branchEpoch: 4,
            branchWriteWatermark: 99,
          },
          snapshots: [
            { ...checkpoint.snapshots[0]!, branchNodeId: "dangling-node" },
          ],
        },
        {
          session: {
            ...checkpoint.session,
            activeNodeId: "override-node",
            branchEpoch: 5,
            branchWriteWatermark: 100,
          },
        },
      );
      const restoredSession = await target.getSession(session.id);
      expect(restoredSession?.activeNodeId).toBeNull();
      expect(restoredSession?.branchEpoch).toBe(0);
      expect(restoredSession?.branchWriteWatermark).toBe(0);
      expect(
        (await target.getSnapshot(snapshot.id))?.branchNodeId,
      ).toBeUndefined();
    } finally {
      await source.close();
      await target.close();
    }
  },
);
