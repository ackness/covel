import { describe, expect, it, vi } from "vitest";
import {
  BrowserSyncValidationError,
  validateBrowserCheckpoint,
  validateSessionCommit,
  type BrowserCheckpoint,
} from "../src/browser-sync/browser-sync.js";
import {
  exportSessionCheckpoint,
  replaceSessionFromCheckpoint,
} from "../src/index.js";
import { createMemoryStore } from "../src/memory-entry.js";

import {
  makeCharacter,
  makeEvent,
  makeInteractionRecord,
  makeJobStatus,
  makeLogicalTurnCompletion,
  makeLorebookEntry,
  makeMessage,
  makePlayerInput,
  makeRuntimeExport,
  makeRuntimeOutput,
  makeSession,
  makeSessionSummary,
  makeSetupAttempt,
  makeSnapshot,
  makeSnapshotPayload,
  makeSuspension,
  makeToolCall,
  makeTraceEvent,
  makeTurnMessage,
  makeTurnResult,
  makeWorld,
  makeWorldBinding,
  makeWorldRevision,
  makeSeedCompletion,
} from "../src/contract/test-fixtures.js";

const sessionId = "sess-1";
const timestamp = "2026-08-25T00:00:00.000Z";
const pluginData = {
  id: "plugin-data-1",
  sessionId,
  pluginId: "test-plugin",
  namespace: "test",
  key: "value",
  value: { sessionId: "opaque-business-data", ok: true },
  createdAt: timestamp,
  updatedAt: timestamp,
};
const snapshotRecords = {
  characters: [makeCharacter()],
  runtimeExports: [makeRuntimeExport()],
  pluginData: [pluginData],
  sessionSummaries: [makeSessionSummary()],
  lorebookEntries: [makeLorebookEntry()],
  suspensions: [makeSuspension()],
};
const domainRecords = {
  messages: [makeMessage()],
  turnMessages: [makeTurnMessage()],
  turnResults: [makeTurnResult()],
  toolCalls: [makeToolCall()],
  runtimeOutputs: [makeRuntimeOutput()],
  interactions: [makeInteractionRecord()],
  events: [makeEvent()],
  traceEvents: [makeTraceEvent()],
  characters: [makeCharacter()],
  pluginData: [pluginData],
  lorebookEntries: [makeLorebookEntry()],
  sessionSummaries: [makeSessionSummary()],
  playerInputs: [makePlayerInput()],
  suspensions: [makeSuspension()],
  snapshots: [makeSnapshot({ payload: makeSnapshotPayload(snapshotRecords) })],
  seedCompletions: [makeSeedCompletion()],
  logicalTurnLedger: [makeLogicalTurnCompletion()],
  setupAttempts: [makeSetupAttempt()],
  jobStatus: [makeJobStatus()],
  runtimeExports: [makeRuntimeExport()],
};
const worldRevision = makeWorldRevision({
  manifest: {
    schemaVersion: 2,
    id: "world-1",
    defaultLocale: "zh-CN",
    name: "Harbor",
    summary: "At sea",
  },
});
const worldBinding = makeWorldBinding({
  sessionId,
  worldId: "world-1",
  worldRevisionId: worldRevision.id,
  locale: "zh-CN",
});
const seedCompletion = makeSeedCompletion({
  sessionId,
  worldRevisionId: worldRevision.id,
});
const checkpoint: BrowserCheckpoint = JSON.parse(
  JSON.stringify({
    schemaVersion: 4,
    worldRevision,
    worldBinding,
    sessionId,
    profile: "browser-private",
    session: makeSession({ id: sessionId }),
    world: makeWorld({ id: "world-1" }),
    ...domainRecords,
    seedCompletions: [seedCompletion],
    characterSchema: null,
    revision: 1,
    actionId: "action-1",
    committedAt: timestamp,
  }),
) as BrowserCheckpoint;

describe("checkpoint record validation", () => {
  it.each([-1, 11, 1.5, "3", null])(
    "rejects invalid advancement limits at both checkpoint boundaries (%s)",
    (autoAdvanceLimit) => {
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          session: { ...checkpoint.session, metadata: { autoAdvanceLimit } },
        }),
      ).toThrow(BrowserSyncValidationError);
      const snapshot = checkpoint.snapshots[0]!;
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          snapshots: [
            {
              ...snapshot,
              payload: {
                ...snapshot.payload,
                session: { ...snapshot.payload.session, autoAdvanceLimit },
              },
            },
          ],
        }),
      ).toThrow(BrowserSyncValidationError);
    },
  );
  it("rejects duplicate message IDs at their exact path before any replacement side effect", async () => {
    const store = createMemoryStore();
    await store.createSession(checkpoint.session);
    const original = makeMessage({ sessionId });
    await store.addMessage(original);
    const transaction = vi.spyOn(store, "withTransaction");
    const deletion = vi.spyOn(store, "deleteSession");
    const creation = vi.spyOn(store, "createSession");
    const worldWrite = vi.spyOn(store, "upsertWorld");
    const duplicate = {
      ...checkpoint,
      messages: [original, { ...original, content: "replacement" }],
    };
    expect(() => validateBrowserCheckpoint(duplicate)).toThrow(
      "messages[1].id must be unique within checkpoint.messages",
    );
    await expect(
      replaceSessionFromCheckpoint(store, duplicate, {
        writeWorld: true,
      }),
    ).rejects.toThrow(BrowserSyncValidationError);
    expect(transaction).not.toHaveBeenCalled();
    expect(deletion).not.toHaveBeenCalled();
    expect(creation).not.toHaveBeenCalled();
    expect(worldWrite).not.toHaveBeenCalled();
    expect(await store.getSession(sessionId)).toEqual(checkpoint.session);
    expect(await store.listMessages(sessionId)).toEqual([original]);
    await store.close();
  });

  it("allows the same message ID in a different domain", () => {
    const message = checkpoint.messages[0]!;
    expect(
      validateBrowserCheckpoint({
        ...checkpoint,
        turnMessages: [{ ...checkpoint.turnMessages[0]!, id: message.id }],
      }).messages,
    ).toEqual(checkpoint.messages);
  });

  it("ignores the retired runtimeResults domain in older checkpoints", () => {
    const validated = validateBrowserCheckpoint({
      ...checkpoint,
      runtimeResults: [{ id: "legacy", sessionId: "other" }],
    });
    expect(validated).not.toHaveProperty("runtimeResults");
  });

  it("rejects foreign schema ownership in checkpoints and nested snapshots", () => {
    const schema = {
      sessionId: "other",
      version: 1,
      types: ["npc"],
      attributes: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    expect(() =>
      validateBrowserCheckpoint({ ...checkpoint, characterSchema: schema }),
    ).toThrow("characterSchema.sessionId must match");
    const snapshot = checkpoint.snapshots[0]!;
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        snapshots: [
          {
            ...snapshot,
            payload: { ...snapshot.payload, characterSchema: schema },
          },
        ],
      }),
    ).toThrow("snapshots[0].payload.characterSchema.sessionId must match");
  });

  it("preserves declared suspension inputs and rejects malformed provenance", () => {
    const inputSlots = {
      narrative: {
        cardinality: "one",
        value: "A lamp goes out.",
        source: { pluginId: "story", runtimeId: "story", resultId: "result-1" },
      },
    };
    const value = {
      ...checkpoint,
      suspensions: [
        {
          ...checkpoint.suspensions[0],
          pendingContinuation: {
            ...checkpoint.suspensions[0]!.pendingContinuation,
            inputSlots,
          },
        },
      ],
    };
    expect(
      validateBrowserCheckpoint(value).suspensions[0]?.pendingContinuation
        .inputSlots,
    ).toEqual(inputSlots);
    expect(() =>
      validateBrowserCheckpoint({
        ...value,
        suspensions: [
          {
            ...value.suspensions[0],
            pendingContinuation: {
              ...value.suspensions[0]!.pendingContinuation,
              inputSlots: {
                narrative: {
                  ...inputSlots.narrative,
                  source: { ...inputSlots.narrative.source, resultId: 123 },
                },
              },
            },
          },
        ],
      }),
    ).toThrow(/inputSlots.narrative.source.resultId/);
  });
  it("validates saved run ownership and kernel task provenance", () => {
    const withOwner = {
      ...checkpoint,
      jobStatus: checkpoint.jobStatus.map((row) => ({
        ...row,
        data: {
          _covel: { runId: "child", attemptId: "attempt", settled: true },
        },
      })),
    };
    expect(
      validateBrowserCheckpoint(JSON.parse(JSON.stringify(withOwner)))
        .jobStatus,
    ).toEqual(withOwner.jobStatus);
    expect(() =>
      validateBrowserCheckpoint({
        ...withOwner,
        jobStatus: withOwner.jobStatus.map((row) => ({
          ...row,
          data: {
            _covel: { runId: "child", attemptId: "attempt", settled: "forged" },
          },
        })),
      }),
    ).toThrow("jobStatus[0].data._covel");
    const suspension = checkpoint.suspensions[0]!;
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        suspensions: [
          {
            ...suspension,
            pendingContinuation: {
              ...suspension.pendingContinuation,
              lifecycle: { runId: "", progressRunId: "owner" },
            },
          },
        ],
      }),
    ).toThrow("lifecycle.runId");
  });

  it("accepts a continuation's loop state and prompt segments", () => {
    const suspension = checkpoint.suspensions[0]!;
    const withLoop = (loop: unknown) => ({
      ...checkpoint,
      suspensions: [
        {
          ...suspension,
          pendingContinuation: {
            ...suspension.pendingContinuation,
            loop,
            promptSegments: [{ pluginId: "rules", id: "house-rules" }],
          },
        },
      ],
    });
    const savedLoop = {
      steps: 3,
      maxSteps: 8,
      rejectionAttempts: 1,
      correctionLimits: {
        toolUse: 1,
        review: 2,
        loopPerturbation: 1,
        outputRepair: 1,
      },
      outputContract: {
        toolName: "submit-output",
        schema: { type: "object" },
        schemaSource: "loaded",
        provenance: "model-authored",
        requiredWork: { required: true, toolNames: ["save"] },
      },
      corrections: { toolUse: 1, review: 0 },
      activatedTools: ["lookup"],
    };
    const sourcedOutput = {
      ...savedLoop.outputContract,
      provenance: "tool-result",
      from: { tool: "save" },
    };
    expect(() =>
      validateBrowserCheckpoint(
        withLoop({ ...savedLoop, outputContract: sourcedOutput }),
      ),
    ).not.toThrow();
    for (const outputContract of [
      { ...sourcedOutput, from: undefined },
      { ...sourcedOutput, from: { tool: "" } },
      { ...sourcedOutput, from: { tool: "save", extra: true } },
      { ...sourcedOutput, provenance: "model-authored" },
    ]) {
      expect(() =>
        validateBrowserCheckpoint(withLoop({ ...savedLoop, outputContract })),
      ).toThrow(BrowserSyncValidationError);
    }
    const valid = withLoop(savedLoop);
    expect(validateBrowserCheckpoint(valid).suspensions[0]).toEqual(
      valid.suspensions[0],
    );
    for (const obsolete of ["steeredProse", "completingToolOutput"])
      expect(() =>
        validateBrowserCheckpoint(withLoop({ ...savedLoop, [obsolete]: {} })),
      ).toThrow();
    // Saved nested results are no longer part of a continuation.
    const [saved] = valid.suspensions;
    expect(() =>
      validateBrowserCheckpoint({
        ...valid,
        suspensions: [
          {
            ...saved!,
            pendingContinuation: {
              ...saved!.pendingContinuation,
              nestedResults: [],
            },
          },
        ],
      }),
    ).toThrow(BrowserSyncValidationError);
    expect(() =>
      validateBrowserCheckpoint(withLoop({ corrections: {} })),
    ).toThrow();
    expect(() =>
      validateBrowserCheckpoint(withLoop({ ...savedLoop, steps: 9 })),
    ).toThrow();
    for (const count of [-1, 1.5])
      expect(() =>
        validateBrowserCheckpoint(
          withLoop({ ...savedLoop, corrections: { review: count } }),
        ),
      ).toThrow("suspensions[0].pendingContinuation.loop.corrections.review");
  });

  it("preserves valid records in every durable domain and opaque JSON", () => {
    expect(validateBrowserCheckpoint(checkpoint)).toEqual(checkpoint);
  });

  it.each([null, 123, { text: "invalid" }])(
    "rejects malformed snapshot lore: %j",
    (loreOverride) => {
      const snapshot = checkpoint.snapshots[0]!;
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          snapshots: [
            {
              ...snapshot,
              payload: {
                ...snapshot.payload,
                session: { ...snapshot.payload.session, loreOverride },
              },
            },
          ],
        }),
      ).toThrow(/snapshots\[0\].payload.session.loreOverride/);
    },
  );

  it.each([
    { createdAt: "invalid", ids: ["message"] },
    { createdAt: timestamp, ids: [] },
    { createdAt: timestamp, ids: [false] },
    "message",
  ])("rejects malformed snapshot display boundaries: %j", (boundary) => {
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        snapshots: [
          {
            ...checkpoint.snapshots[0],
            payload: {
              ...checkpoint.snapshots[0]!.payload,
              displayMessagesBoundary: boundary,
            },
          },
        ],
      }),
    ).toThrow(BrowserSyncValidationError);
  });

  it.each(Object.keys(domainRecords) as (keyof typeof domainRecords)[])(
    "rejects foreign session ownership in %s",
    (domain) => {
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          [domain]: [
            { ...checkpoint[domain][0], sessionId: "another-session" },
          ],
        }),
      ).toThrow(`${domain}[0].sessionId must match checkpoint.sessionId`);
    },
  );

  it.each(Object.keys(domainRecords) as (keyof typeof domainRecords)[])(
    "rejects malformed records in %s",
    (domain) => {
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          [domain]: [{ sessionId }],
        }),
      ).toThrow(BrowserSyncValidationError);
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          [domain]: [null],
        }),
      ).toThrow(BrowserSyncValidationError);
    },
  );

  it.each(Object.keys(snapshotRecords) as (keyof typeof snapshotRecords)[])(
    "rejects foreign or malformed snapshot payload %s records",
    (domain) => {
      const snapshot = checkpoint.snapshots[0]!;
      const nestedCheckpoint = (record: unknown) => ({
        ...checkpoint,
        snapshots: [
          {
            ...snapshot,
            payload: { ...snapshot.payload, [domain]: [record] },
          },
        ],
      });
      expect(() =>
        validateBrowserCheckpoint(
          nestedCheckpoint({
            ...snapshotRecords[domain][0],
            sessionId: "another-session",
          }),
        ),
      ).toThrow(
        `snapshots[0].payload.${domain}[0].sessionId must match checkpoint.sessionId`,
      );
      expect(() =>
        validateBrowserCheckpoint(nestedCheckpoint({ sessionId })),
      ).toThrow(BrowserSyncValidationError);
    },
  );

  it.each([
    "runtimeExports",
    "sessionSummaries",
    "compactedMessageSummaryIds",
    "displayMessagesBoundary",
  ])("rejects a snapshot missing current field %s", (field) => {
    const snapshot = checkpoint.snapshots[0]!;
    const incompletePayload = { ...snapshot.payload } as Record<
      string,
      unknown
    >;
    delete incompletePayload[field];
    const incompleteCheckpoint = {
      ...checkpoint,
      snapshots: [{ ...snapshot, payload: incompletePayload }],
    };
    expect(() => validateBrowserCheckpoint(incompleteCheckpoint)).toThrow(
      BrowserSyncValidationError,
    );
  });

  it("validates non-identity fields and nested execution state", () => {
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        messages: [{ ...checkpoint.messages[0], content: 123 }],
      }),
    ).toThrow("messages[0].content");
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        pluginData: [{ ...pluginData, value: undefined }],
      }),
    ).toThrow("pluginData[0].value");
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        session: {
          ...checkpoint.session,
          setupRuntimes: { test: { state: "done" } },
        },
      }),
    ).toThrow("session.setupRuntimes.test");
    const suspension = checkpoint.suspensions[0]!;
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        suspensions: [
          {
            ...suspension,
            pendingContinuation: {
              ...suspension.pendingContinuation,
              messages: {},
            },
          },
        ],
      }),
    ).toThrow("suspensions[0].pendingContinuation.messages");
  });

  it("exports an in-flight suspension claim using the backend claim marker", async () => {
    const store = createMemoryStore();
    await store.createSession(checkpoint.session);
    const suspension = checkpoint.suspensions[0]!;
    await store.saveSuspension(suspension);
    expect(await store.claimSuspension(suspension.id)).not.toBeNull();
    const exported = await exportSessionCheckpoint(store, sessionId, {
      revision: 1,
      actionId: "claimed-suspension",
    });
    expect(exported.suspensions[0]?.resolvedAt).toMatch(/^claimed:/);
  });

  it("rejects malformed and unrelated worlds", () => {
    expect(() =>
      validateBrowserCheckpoint({ ...checkpoint, world: {} }),
    ).toThrow(BrowserSyncValidationError);
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        world: { ...checkpoint.world, id: "another-world" },
      }),
    ).toThrow("world.id must match session.worldId");
  });

  it("preserves locale maps in browser world documents", () => {
    const localizedCheckpoint = {
      ...checkpoint,
      world: {
        ...checkpoint.world,
        name: { "en-US": "Mistport", "zh-CN": "雾港" },
        description: { "en-US": "A port in fog", "zh-CN": "雾中港口" },
        lore: { "en-US": "Port lore", "zh-CN": "港口传说" },
      },
    };
    expect(validateBrowserCheckpoint(localizedCheckpoint)).toEqual(
      localizedCheckpoint,
    );
  });

  it("applies ownership validation to commit envelopes", () => {
    expect(() =>
      validateSessionCommit({
        baseRevision: 0,
        revision: 1,
        actionId: checkpoint.actionId,
        checkpoint: {
          ...checkpoint,
          pluginData: [{ ...pluginData, sessionId: "another-session" }],
        },
      }),
    ).toThrow("pluginData[0].sessionId must match checkpoint.sessionId");
  });

  it("rejects foreign fork payload scope instead of repairing it during export", async () => {
    const store = createMemoryStore();
    const childSessionId = "child-session";
    await store.createSession(makeSession({ id: childSessionId }));
    const snapshot = {
      ...checkpoint.snapshots[0]!,
      kind: "fork" as const,
      sessionId: childSessionId,
    };
    await store.saveSnapshot(snapshot);
    await expect(
      exportSessionCheckpoint(store, childSessionId, {
        revision: 1,
        actionId: "invalid-fork",
      }),
    ).rejects.toThrow("must match checkpoint.sessionId");
    expect(await store.getSnapshot(snapshot.id)).toEqual(snapshot);
  });

  it("rejects a foreign plugin-data write before replacing either session", async () => {
    const store = createMemoryStore();
    const ownSession = makeSession({ id: sessionId });
    const otherSession = makeSession({ id: "another-session" });
    await store.createSession(ownSession);
    await store.createSession(otherSession);
    const ownMessage = makeMessage({ sessionId });
    const otherData = { ...pluginData, sessionId: otherSession.id };
    await store.addMessage(ownMessage);
    await store.setPluginData(otherData);
    const ownCheckpoint = await exportSessionCheckpoint(store, sessionId, {
      revision: 1,
      actionId: "malicious-checkpoint",
    });

    await expect(
      replaceSessionFromCheckpoint(store, {
        ...ownCheckpoint,
        pluginData: [{ ...otherData, value: "overwritten" }],
      }),
    ).rejects.toThrow(BrowserSyncValidationError);

    expect(await store.getSession(sessionId)).toEqual(ownSession);
    expect(await store.getSession(otherSession.id)).toEqual(otherSession);
    expect(await store.listMessages(sessionId)).toEqual([ownMessage]);
    expect(await store.listPluginDataSessionScope(otherSession.id)).toEqual([
      otherData,
    ]);
  });

  it.each(["_hidden.events", "_hidden.planned"])(
    "preserves plugin hidden game-state namespace %s in checkpoints and snapshots",
    (namespace) => {
      const hiddenRow = { ...pluginData, namespace };
      const snapshot = checkpoint.snapshots[0]!;
      const validated = validateBrowserCheckpoint({
        ...checkpoint,
        pluginData: [hiddenRow],
        snapshots: [
          {
            ...snapshot,
            payload: {
              ...snapshot.payload,
              pluginData: [hiddenRow],
            },
          },
        ],
      });
      expect(validated.pluginData).toEqual([hiddenRow]);
      expect(validated.snapshots[0]?.payload.pluginData).toEqual([hiddenRow]);
    },
  );

  it("allows top-level session bookkeeping _logs but rejects it inside snapshots", () => {
    const row = { ...pluginData, namespace: "_logs" };
    expect(
      validateBrowserCheckpoint({
        ...checkpoint,
        pluginData: [row],
      }).pluginData,
    ).toEqual([row]);
    const snapshot = checkpoint.snapshots[0]!;
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        snapshots: [
          {
            ...snapshot,
            payload: {
              ...snapshot.payload,
              pluginData: [row],
            },
          },
        ],
      }),
    ).toThrow(BrowserSyncValidationError);
  });

  it.each(["_hidden.", "_jobs", "_presentation_budget", "_unknown_kernel"])(
    "rejects reserved plugin-data namespace %s in checkpoints and snapshots",
    (namespace) => {
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          pluginData: [{ ...pluginData, namespace }],
        }),
      ).toThrow(BrowserSyncValidationError);
      const snapshot = checkpoint.snapshots[0]!;
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          snapshots: [
            {
              ...snapshot,
              payload: {
                ...snapshot.payload,
                pluginData: [{ ...pluginData, namespace }],
              },
            },
          ],
        }),
      ).toThrow(BrowserSyncValidationError);
    },
  );

  it.each(["_runtime_jobs", "_runtime_job_control"])(
    "rejects %s in snapshots and in upload-scoped checkpoint validation",
    (namespace) => {
      const runtimeJobRow = { ...pluginData, namespace };
      expect(() =>
        validateBrowserCheckpoint(
          {
            ...checkpoint,
            pluginData: [runtimeJobRow],
          },
          { allowRuntimeJobs: false },
        ),
      ).toThrow(BrowserSyncValidationError);
      const snapshot = checkpoint.snapshots[0]!;
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          snapshots: [
            {
              ...snapshot,
              payload: {
                ...snapshot.payload,
                pluginData: [runtimeJobRow],
              },
            },
          ],
        }),
      ).toThrow(BrowserSyncValidationError);
    },
  );
});

describe("orchestration checkpoint boundaries", () => {
  it("keeps settings and consumed delegation state and rejects invalid limits", () => {
    const delegation = {
      scopeId: "root",
      limits: { maxActors: 1, maxSubagentCalls: 2 },
      calls: 1,
      actorIds: ["mara"],
      historySnapshot: {
        messages: [
          {
            presentCharacterIds: ["mara"],
            segments: [{ kind: "narration", text: "Witnessed." }],
          },
        ],
        truncated: false,
      },
    };
    const value = {
      ...checkpoint,
      session: {
        ...checkpoint.session,
        metadata: {
          ...checkpoint.session.metadata,
          orchestration: {
            turnPolicy: { pluginId: "removed", name: "draw" },
            maxActors: 0,
          },
        },
      },
      suspensions: [
        {
          ...checkpoint.suspensions[0]!,
          pendingContinuation: {
            ...checkpoint.suspensions[0]!.pendingContinuation,
            delegation,
          },
        },
      ],
    };
    expect(
      validateBrowserCheckpoint(value).suspensions[0]?.pendingContinuation
        .delegation,
    ).toEqual(delegation);
    expect(() =>
      validateBrowserCheckpoint({
        ...value,
        session: {
          ...value.session,
          metadata: { orchestration: { maxActors: 17 } },
        },
      }),
    ).toThrow();
    expect(() =>
      validateBrowserCheckpoint({
        ...value,
        suspensions: [
          {
            ...value.suspensions[0],
            pendingContinuation: {
              ...value.suspensions[0]!.pendingContinuation,
              delegation: { ...delegation, calls: 3 },
            },
          },
        ],
      }),
    ).toThrow();
  });

  it("refuses schemaVersion 3 and validates schema v4 session and snapshot branch fields", () => {
    expect(() =>
      validateBrowserCheckpoint({ ...checkpoint, schemaVersion: 3 }),
    ).toThrow(BrowserSyncValidationError);

    const valid = validateBrowserCheckpoint({
      ...checkpoint,
      session: {
        ...checkpoint.session,
        activeNodeId: "node-1",
        branchEpoch: 2,
        branchWriteWatermark: 14,
      },
      snapshots: [{ ...checkpoint.snapshots[0]!, branchNodeId: "node-1" }],
    });
    expect(valid.session.activeNodeId).toBe("node-1");
    expect(valid.session.branchEpoch).toBe(2);
    expect(valid.session.branchWriteWatermark).toBe(14);
    expect(valid.snapshots[0]?.branchNodeId).toBe("node-1");

    for (const invalidSession of [
      { ...checkpoint.session, activeNodeId: "" },
      { ...checkpoint.session, activeNodeId: 42 },
      { ...checkpoint.session, branchEpoch: -1 },
      { ...checkpoint.session, branchEpoch: 1.5 },
      { ...checkpoint.session, branchWriteWatermark: -1 },
      { ...checkpoint.session, branchWriteWatermark: "5" },
    ]) {
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          session: invalidSession,
        }),
      ).toThrow(BrowserSyncValidationError);
    }

    for (const invalidBranchNodeId of ["", 123, null]) {
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          snapshots: [
            { ...checkpoint.snapshots[0]!, branchNodeId: invalidBranchNodeId },
          ],
        }),
      ).toThrow(BrowserSyncValidationError);
    }
  });
});

describe("world revision digest and binding integrity", () => {
  it("rejects tampered worldRevision content reusing the original id and digest on both validation and cold restore", async () => {
    const tampered: BrowserCheckpoint = {
      ...checkpoint,
      worldRevision: {
        ...checkpoint.worldRevision!,
        publicContent: {
          ...checkpoint.worldRevision!.publicContent,
          lore: "TAMPERED_LORE",
        },
      },
    };
    expect(() => validateBrowserCheckpoint(tampered)).toThrow(
      BrowserSyncValidationError,
    );
    expect(() => validateBrowserCheckpoint(tampered)).toThrow(/contentDigest/);

    const coldStore = createMemoryStore();
    await expect(
      replaceSessionFromCheckpoint(coldStore, tampered),
    ).rejects.toThrow(BrowserSyncValidationError);
    expect(await coldStore.getWorldRevision(worldRevision.id)).toBeNull();
    expect(await coldStore.getSession(sessionId)).toBeNull();

    // Subsequent authentic publication/import sees the real revision untouched.
    await coldStore.saveWorldRevision(worldRevision);
    expect(
      (await coldStore.getWorldRevision(worldRevision.id))?.publicContent.lore,
    ).toBe("Harbor");
    await coldStore.close();
  });

  it("rejects tampered id, manifest mismatches, and invalid availableLocales", () => {
    const rev = checkpoint.worldRevision!;
    const cases: [string, unknown][] = [
      ["forged id", { ...rev, id: "rev_00000000000000000000000000000000" }],
      ["forged contentDigest", { ...rev, contentDigest: "a".repeat(64) }],
      [
        "manifest.id mismatch",
        makeWorldRevision({
          worldId: "world-1",
          manifest: {
            ...rev.manifest,
            id: "other-world",
          },
        }),
      ],
      ["defaultLocale mismatch", { ...rev, defaultLocale: "en-US" }],
      [
        "defaultLocale inside overlays",
        makeWorldRevision({
          publicContent: {
            ...rev.publicContent,
            localeOverlays: {
              "zh-CN": { locale: "zh-CN", lore: "dup" },
              "en-US": { locale: "en-US", lore: "Port" },
            },
          },
        }),
      ],
      [
        "wrong availableLocales order",
        { ...rev, availableLocales: ["en-US", "zh-CN"] },
      ],
      [
        "missing overlay in availableLocales",
        { ...rev, availableLocales: ["zh-CN"] },
      ],
      [
        "extra locale in availableLocales",
        { ...rev, availableLocales: ["zh-CN", "en-US", "ja-JP"] },
      ],
    ];
    for (const [label, badRevision] of cases) {
      const badBinding =
        typeof badRevision === "object" &&
        badRevision !== null &&
        "id" in badRevision &&
        typeof badRevision.id === "string"
          ? { ...checkpoint.worldBinding!, worldRevisionId: badRevision.id }
          : checkpoint.worldBinding!;
      expect(
        () =>
          validateBrowserCheckpoint({
            ...checkpoint,
            worldRevision: badRevision,
            worldBinding: badBinding,
          }),
        label,
      ).toThrow(BrowserSyncValidationError);
    }
  });

  it("rejects orphaned seedCompletions and mismatched worldBinding / snapshot bindings", () => {
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        worldRevision: null,
        worldBinding: null,
      }),
    ).toThrow(/seedCompletions cannot exist without a worldBinding/);

    // Unbound checkpoint with empty seedCompletions is valid.
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        worldRevision: null,
        worldBinding: null,
        seedCompletions: [],
      }),
    ).not.toThrow();

    // Binding without revision or revision without binding is rejected.
    expect(() =>
      validateBrowserCheckpoint({ ...checkpoint, worldRevision: null }),
    ).toThrow(BrowserSyncValidationError);
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        worldBinding: null,
        seedCompletions: [],
      }),
    ).toThrow(BrowserSyncValidationError);

    // Mismatched worldBinding fields.
    for (const badBinding of [
      { ...worldBinding, worldRevisionId: "rev_other" },
      { ...worldBinding, worldId: "other-world" },
      { ...worldBinding, sessionId: "other-session" },
      { ...worldBinding, locale: "ja-JP" },
    ]) {
      expect(() =>
        validateBrowserCheckpoint({
          ...checkpoint,
          worldBinding: badBinding,
        }),
      ).toThrow(BrowserSyncValidationError);
    }

    // Snapshot worldBinding & seedCompletions validation.
    const snapshot = checkpoint.snapshots[0]!;
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        snapshots: [
          {
            ...snapshot,
            payload: {
              ...snapshot.payload,
              worldBinding,
              seedCompletions: [seedCompletion],
            },
          },
        ],
      }),
    ).not.toThrow();
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        snapshots: [
          {
            ...snapshot,
            payload: {
              ...snapshot.payload,
              worldBinding: { ...worldBinding, sessionId: "foreign" },
            },
          },
        ],
      }),
    ).toThrow(/snapshots\[0\]\.payload\.worldBinding\.sessionId/);
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        snapshots: [
          {
            ...snapshot,
            payload: {
              ...snapshot.payload,
              worldBinding,
              seedCompletions: [{ ...seedCompletion, sessionId: "foreign" }],
            },
          },
        ],
      }),
    ).toThrow(/snapshots\[0\]\.payload\.seedCompletions\[0\]\.sessionId/);
    expect(() =>
      validateBrowserCheckpoint({
        ...checkpoint,
        snapshots: [
          {
            ...snapshot,
            payload: {
              ...snapshot.payload,
              worldBinding: null,
              seedCompletions: [seedCompletion],
            },
          },
        ],
      }),
    ).toThrow(/snapshots\[0\]\.payload\.seedCompletions/);
  });

  it("supports cold restore, repeat idempotent restore, and preserves an existing session intact on tampered or conflicting restore", async () => {
    const store = createMemoryStore();
    try {
      // 1. Cold restore onto empty store succeeds.
      await replaceSessionFromCheckpoint(store, checkpoint);
      expect(await store.getWorldRevision(worldRevision.id)).toEqual(
        worldRevision,
      );
      expect(await store.getSessionWorldBinding(sessionId)).toEqual(
        worldBinding,
      );
      expect(await store.listSessionSeedCompletions(sessionId)).toEqual([
        seedCompletion,
      ]);

      // 2. Repeat idempotent restore succeeds without changing stored data.
      await replaceSessionFromCheckpoint(store, checkpoint);
      expect(await store.getWorldRevision(worldRevision.id)).toEqual(
        worldRevision,
      );

      // 3. Failed tampered restore leaves pre-existing session 100% intact.
      const existingMessage = makeMessage({
        id: "pre-existing-msg",
        sessionId,
        content: "keep me",
      });
      await store.addMessage(existingMessage);
      const txSpy = vi.spyOn(store, "withTransaction");
      await expect(
        replaceSessionFromCheckpoint(store, {
          ...checkpoint,
          worldRevision: {
            ...worldRevision,
            publicContent: {
              ...worldRevision.publicContent,
              lore: "TAMPERED_AGAIN",
            },
          },
        }),
      ).rejects.toThrow(BrowserSyncValidationError);
      expect(txSpy).not.toHaveBeenCalled();
      expect(await store.listMessages(sessionId)).toContainEqual(
        existingMessage,
      );
      expect(await store.getWorldRevision(worldRevision.id)).toEqual(
        worldRevision,
      );

      // 4. Existing store-level conflicting world_revisions row is rejected BEFORE deleteSession.
      const conflictStore = createMemoryStore();
      await conflictStore.createSession(checkpoint.session);
      await conflictStore.addMessage(existingMessage);
      await conflictStore.saveWorldRevision({
        ...worldRevision,
        worldId: "different-world",
      });
      const deleteSpy = vi.spyOn(conflictStore, "deleteSession");
      await expect(
        replaceSessionFromCheckpoint(conflictStore, checkpoint),
      ).rejects.toThrow(/immutable/);
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(await conflictStore.getSession(sessionId)).toEqual(
        checkpoint.session,
      );
      expect(await conflictStore.listMessages(sessionId)).toEqual([
        existingMessage,
      ]);
      await conflictStore.close();
    } finally {
      await store.close();
    }
  });
});
