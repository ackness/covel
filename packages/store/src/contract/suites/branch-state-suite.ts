import { describe, expect, it } from "vitest";
import { SessionNotFoundError } from "../../errors.js";
import type {
  DataStore,
  ReplaceSessionBranchStateInput,
  StoreTransaction,
} from "../../types.js";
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
  makeTurnNode,
  makeTurnResult,
  makeWorldBinding,
  makeSeedCompletion,
  ts,
} from "../test-fixtures.js";

const sessionId = "branch-session";
const otherSessionId = "other-session";
const privateMetadata = {
  ownerTokenHash: "test-owner-hash",
  sessionIncarnationNonce: "test-incarnation",
  approvalScopeNonce: "test-approval",
  approvalScopeRevisions: { other: 2 },
  deletionStartedAt: "test-deletion-marker",
  sessionLifecyclePending: { event: "setup" },
  saveName: "Current save name",
  custom: { flag: true },
};

function branchInput(sourceId: string): ReplaceSessionBranchStateInput {
  const scope = { sessionId: sourceId };
  const summary = makeSessionSummary(scope);
  const compacted = makeTurnMessage(scope);
  const uncompacted = makeTurnMessage({
    ...scope,
    id:
      sourceId === "snapshot-source"
        ? "constructor"
        : `${sourceId}-uncompacted`,
    order: compacted.order + 1,
    compactedAtTurnId: summary.id,
  });
  return {
    activeNodeId: "branch-node",
    branchEpoch: 5,
    session: {
      ...makeSnapshotPayload().session,
      status: "paused",
      locale: "en",
      seats: [
        { id: "main", controller: "human", role: "host", characters: "auto" },
      ],
      autoAdvanceLimit: 0,
      orchestration: { maxActors: 2 },
      loreOverride: "",
      dimensionProviderPluginId: "provider",
    },
    characterSchema: {
      ...scope,
      version: 3,
      types: ["npc"],
      attributes: [],
      createdAt: ts(),
      updatedAt: ts(),
    },
    characters: [makeCharacter({ ...scope, fields: { hp: 100 } })],
    pluginData: [
      {
        ...scope,
        id: `${sourceId}-fact`,
        pluginId: "test-plugin",
        namespace: "_hidden.facts",
        key: "weather",
        value: { text: "clear" },
        createdAt: ts(),
        updatedAt: ts(),
      },
    ],
    lorebookEntries: [makeLorebookEntry({ ...scope, keys: ["city"] })],
    runtimeExports: [makeRuntimeExport(scope)],
    suspensions: [makeSuspension(scope)],
    sessionSummaries: [summary],
    compactedMessageSummaryIds: { [compacted.id]: summary.id },
    messages: [
      makeMessage({ ...scope, id: `${sourceId}-z` }),
      makeMessage({ ...scope, id: `${sourceId}-a` }),
    ],
    turnMessages: [compacted, uncompacted],
    playerInputs: [makePlayerInput(scope)],
    interactionRecords: [makeInteractionRecord(scope)],
  };
}

function readBranchState(store: StoreTransaction, id: string) {
  return Promise.all([
    store.getSession(id),
    store.getCharacterSchema(id),
    store.listCharacters(id),
    store.listPluginDataSessionScope(id),
    store.listSessionLorebookEntries(id),
    store.listRuntimeExports(id),
    store.listSuspensions(id),
    store.listSessionSummaries(id),
    store.listMessages(id),
    store.listTurnMessages(id),
    store.listPlayerInputs(id),
    store.listInteractionRecords(id),
    store.listCompactedTurnMessageTags(id),
    store.getSessionWriteSeq(id),
    store.listRecordChanges(id, { after: null, limit: 100 }),
  ]);
}

async function seedUnprojected(store: DataStore) {
  const scope = { sessionId };
  await store.saveTurnNode(makeTurnNode({ ...scope, id: "branch-node" }));
  await store.saveSnapshot(makeSnapshot(scope));
  await store.saveTurnResult(makeTurnResult(scope));
  await store.saveToolCall(makeToolCall(scope));
  await store.saveEvent(makeEvent(scope));
  await store.addTraceEvent(makeTraceEvent(scope));
  await store.saveRuntimeOutput(makeRuntimeOutput(scope));
  await store.appendJobStatus(makeJobStatus(scope));
  await store.insertSetupAttempt(makeSetupAttempt(scope));
  await store.insertLogicalTurnCompletion(makeLogicalTurnCompletion(scope));
  await store.setSessionWorldBinding(makeWorldBinding(scope));
  await store.markSessionSeedCompleted(makeSeedCompletion(scope));
}

function readUnprojected(store: DataStore) {
  return Promise.all([
    store.listTurnNodes(sessionId),
    store.listSnapshots(sessionId),
    store.listTurnResults(sessionId),
    store.listToolCalls(sessionId),
    store.listEvents(sessionId),
    store.listTraceEvents(sessionId),
    store.listRuntimeOutputs(sessionId),
    store.listJobStatus(sessionId),
    store.listSetupAttempts(sessionId),
    store.listLogicalTurnCompletions(sessionId),
    store.getSessionWorldBinding(sessionId),
    store.listSessionSeedCompletions(sessionId),
  ]);
}

export function registerBranchStateStoreSuite(getStore: () => DataStore): void {
  describe("branch state replacement", () => {
    it("restores every projection and its write watermark while keeping session authority and historical records", async () => {
      const store = getStore();
      await store.createSession(
        makeSession({ id: sessionId, metadata: privateMetadata }),
      );
      await store.createSession(makeSession({ id: otherSessionId }));
      const original = branchInput(sessionId);
      await store.replaceSessionBranchState(sessionId, original);
      const other = branchInput(otherSessionId);
      await store.replaceSessionBranchState(otherSessionId, other);
      const otherBefore = await readBranchState(store, otherSessionId);
      await seedUnprojected(store);
      const historyBefore = await readUnprojected(store);

      const controlRows = [
        "_jobs",
        "_runtime_jobs",
        "_runtime_job_control",
        "_presentation_budget",
        "_logs",
      ].map((namespace) => ({
        ...original.pluginData[0]!,
        id: namespace,
        namespace,
        value: { preserved: namespace },
      }));
      await store.setPluginDataBatch(controlRows);
      await store.updateSession(sessionId, {
        updatedAt: ts(-1000),
        metadata: {
          autoAdvanceLimit: 3,
          orchestration: { maxActors: 4 },
          loreOverride: "other lore",
          _dimensionProviderPluginId: "previous",
        },
        completedPlayerTurns: 23,
        runtimeModelOverrides: { "test-plugin": "fast" },
      });
      const before = await store.getSession(sessionId);
      const beforeSeq = await store.getSessionWriteSeq(sessionId);
      const retainedControlChanges = (
        await store.listRecordChanges(sessionId, { after: null, limit: 100 })
      ).filter(
        (change) =>
          change.kind === "plugin_data" &&
          controlRows.some((row) => row.namespace === change.namespace),
      );

      const input = branchInput("snapshot-source");
      const { writeSeq } = await store.replaceSessionBranchState(sessionId, {
        ...input,
        branchEpoch: 6,
        pluginData: [
          ...input.pluginData,
          ...controlRows.map((row) => ({ ...row, value: "stale" })),
        ],
      });
      const [
        session,
        schema,
        characters,
        pluginData,
        lorebook,
        exports,
        suspensions,
        summaries,
        messages,
        turnMessages,
        playerInputs,
        interactions,
        tags,
        currentSeq,
        changes,
      ] = await readBranchState(store, sessionId);
      const {
        autoAdvanceLimit,
        orchestration,
        loreOverride,
        dimensionProviderPluginId,
        ...sessionFields
      } = input.session;
      expect(session).toEqual({
        ...before,
        ...sessionFields,
        activeNodeId: "branch-node",
        branchEpoch: 6,
        branchWriteWatermark: writeSeq,
        metadata: {
          ...privateMetadata,
          autoAdvanceLimit,
          orchestration,
          loreOverride,
          _dimensionProviderPluginId: dimensionProviderPluginId,
        },
        updatedAt: expect.any(String),
      });
      expect(session?.updatedAt).not.toBe(ts(-1000));
      const rebind = <T>(rows: readonly T[]) =>
        rows.map((row) => ({ ...row, sessionId }));
      expect(schema).toEqual({ ...input.characterSchema, sessionId });
      expect(characters).toEqual(rebind(input.characters));
      expect(pluginData).toHaveLength(
        controlRows.length + input.pluginData.length,
      );
      expect(pluginData).toEqual(
        expect.arrayContaining([...rebind(input.pluginData), ...controlRows]),
      );
      expect(lorebook).toEqual(rebind(input.lorebookEntries));
      expect(exports).toEqual(rebind(input.runtimeExports));
      expect(suspensions).toEqual(rebind(input.suspensions));
      expect(summaries).toEqual(rebind(input.sessionSummaries));
      expect(messages).toEqual(rebind(input.messages));
      expect(turnMessages).toEqual([
        {
          ...input.turnMessages[0],
          sessionId,
          compactedAtTurnId: input.sessionSummaries[0]!.id,
        },
        { ...input.turnMessages[1], sessionId, compactedAtTurnId: undefined },
      ]);
      expect(playerInputs).toEqual(rebind(input.playerInputs));
      expect(interactions).toEqual(rebind(input.interactionRecords));
      expect(tags).toEqual([
        {
          id: input.turnMessages[0]!.id,
          summaryId: input.sessionSummaries[0]!.id,
        },
      ]);
      // Domain rows count deletes and inserts. Append-only journals count inserts.
      expect(writeSeq).toBe(beforeSeq + 12);
      expect(currentSeq).toBe(writeSeq);
      expect(changes).toEqual(expect.arrayContaining(retainedControlChanges));
      expect(
        await store.listRecordChanges(sessionId, {
          after: writeSeq,
          limit: 100,
        }),
      ).toEqual([]);
      expect(
        await store.getMessage(sessionId, original.messages[0]!.id),
      ).toBeNull();
      expect(await store.getMessage(sessionId, input.messages[0]!.id)).toEqual(
        messages[0],
      );
      expect(
        await store.listExistingMessageIds(otherSessionId, [
          other.messages[0]!.id,
        ]),
      ).toEqual([other.messages[0]!.id]);
      expect(await readBranchState(store, otherSessionId)).toEqual(otherBefore);
      expect(await readUnprojected(store)).toEqual(historyBefore);
      await store.upsertCharacter(
        makeCharacter({ sessionId, id: "new-write" }),
      );
      expect(
        await store.listRecordChanges(sessionId, {
          after: writeSeq,
          limit: 100,
        }),
      ).toEqual([{ kind: "character", id: "new-write", seq: writeSeq + 1 }]);

      await store.replaceSessionBranchState(sessionId, {
        ...input,
        activeNodeId: null,
        characterSchema: null,
        session: makeSession({ runtimeModelOverrides: {} }),
      });
      expect(await store.getSession(sessionId)).toMatchObject({
        activeNodeId: null,
        metadata: privateMetadata,
      });
      expect((await store.getSession(sessionId))?.metadata).toEqual(
        privateMetadata,
      );
      expect(
        (await store.getSession(sessionId))?.runtimeModelOverrides,
      ).toBeUndefined();
      expect(await store.getCharacterSchema(sessionId)).toBeNull();
    });

    it("rejects a missing session before writing any projection", async () => {
      const store = getStore();
      await expect(
        store.replaceSessionBranchState(sessionId, branchInput(sessionId)),
      ).rejects.toBeInstanceOf(SessionNotFoundError);
      expect(await store.getSessionWriteSeq(sessionId)).toBe(0);
      expect(await store.listMessages(sessionId)).toEqual([]);
    });

    it("rolls back all projections, counters, tags and the message index when its outer transaction fails", async () => {
      const store = getStore();
      await store.createSession(
        makeSession({ id: sessionId, metadata: privateMetadata }),
      );
      const original = branchInput(sessionId);
      await store.replaceSessionBranchState(sessionId, original);
      const before = await readBranchState(store, sessionId);
      const input = branchInput("replacement");
      await expect(
        store.withTransaction(async (tx) => {
          const { writeSeq } = await tx.replaceSessionBranchState(sessionId, {
            ...input,
            characterSchema: null,
          });
          expect(await tx.getSessionWriteSeq(sessionId)).toBe(writeSeq);
          expect(
            await tx.listExistingMessageIds(
              sessionId,
              input.messages.map(({ id }) => id),
            ),
          ).toHaveLength(2);
          throw new Error("rollback branch");
        }),
      ).rejects.toThrow("rollback branch");
      expect(await readBranchState(store, sessionId)).toEqual(before);
      expect(
        await store.getMessage(sessionId, original.messages[0]!.id),
      ).not.toBeNull();
      expect(
        await store.getMessage(sessionId, input.messages[0]!.id),
      ).toBeNull();
    });

    it.each(["root", "transaction"])(
      "keeps the previous state when a late insert fails on the %s store",
      async (scope) => {
        const store = getStore();
        await store.createSession(
          makeSession({ id: sessionId, metadata: privateMetadata }),
        );
        await store.createSession(makeSession({ id: otherSessionId }));
        await store.replaceSessionBranchState(
          sessionId,
          branchInput(sessionId),
        );
        const occupied = makeInteractionRecord({ sessionId: otherSessionId });
        await store.saveInteractionRecord(occupied);
        const before = await readBranchState(store, sessionId);
        const replacement = branchInput("replacement");
        const attempt = async (target: StoreTransaction) => {
          await expect(
            target.replaceSessionBranchState(sessionId, {
              ...replacement,
              interactionRecords: [...replacement.interactionRecords, occupied],
            }),
          ).rejects.toThrow();
        };
        if (scope === "root") await attempt(store);
        else await store.withTransaction(attempt);
        expect(await readBranchState(store, sessionId)).toEqual(before);
        expect(await store.listInteractionRecords(otherSessionId)).toEqual([
          occupied,
        ]);
      },
    );
  });
}
