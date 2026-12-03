/**
 * Branch capture pipeline regression tests.
 *
 * Drives the same lifecycle functions the server commit uses
 * (flushActiveNodeTailDelta / appendCommittedPlayerTurnNode /
 * checkoutSessionBranchNode / deleteSessionBranchSubtree) against real
 * memory and SQLite stores and compares materialized branch state with the
 * live projections.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DataStore, TurnNodeRecord } from "@covel/store";
import {
  PENDING_BRANCH_REWRITE_KEY,
  PENDING_INTERACTION_ANSWERS_KEY,
} from "@covel/store/session";
import { createMemoryStore } from "@covel/store/memory";
import { createSqliteStore } from "@covel/store/sqlite";
import {
  makeCharacter,
  makeLorebookEntry,
  makeMessage,
  makeSession,
  makeSessionSummary,
  makeTurnMessage,
} from "@covel/store/testing";
import {
  appendCommittedPlayerTurnNode,
  buildSessionSnapshot,
  captureBranchBasePayload,
  captureIncrementalDelta,
  checkoutSessionBranchNode,
  deleteSessionBranchSubtree,
  flushActiveNodeTailDelta,
  materializeBranchState,
  resolveActiveBranchTurnIds,
  restoreSessionBranchAfterRewrite,
  type TurnStateDelta,
} from "@covel/runtime";

const backends = ["memory", "sqlite"] as const;

function openStore(backend: (typeof backends)[number]): DataStore {
  return backend === "memory"
    ? createMemoryStore()
    : createSqliteStore(":memory:");
}

const WRITE_TIME = "2026-01-01T00:00:00.000Z";

/** Capture the pre-turn watermark, then land the turn and its node together. */
async function commitPlayerTurn(
  store: DataStore,
  sessionId: string,
  index: number,
  rewrite?: { readonly writeSeq: number; readonly parentTailDelta?: TurnStateDelta | null },
): Promise<TurnNodeRecord> {
  const turnId = `turn-${index}`;
  const { writeSeq: preTurnWatermark } = rewrite ?? await store.withTransaction((tx) =>
    flushActiveNodeTailDelta(tx, sessionId, { initializeRoot: true }),
  );
  return store.withTransaction(async (tx) => {
    const content = `player input ${index}`;
    await tx.addMessage(
      makeMessage({
        id: `msg-${turnId}`,
        sessionId,
        content,
        role: "user",
        metadata: { turnId },
        createdAt: WRITE_TIME,
      }),
    );
    await tx.appendTurnMessage(
      makeTurnMessage({
        id: `tm-${turnId}`,
        sessionId,
        turnId,
        content,
        sourceType: "player",
        role: "user",
        order: 0,
        createdAt: WRITE_TIME,
      }),
    );
    const session = (await tx.getSession(sessionId))!;
    await tx.updateSession(sessionId, {
      completedPlayerTurns: session.completedPlayerTurns + 1,
    });
    return appendCommittedPlayerTurnNode(tx, {
      sessionId,
      turnId,
      preTurnWatermark,
      parentTailDelta: rewrite?.parentTailDelta,
    });
  });
}

async function materialize(
  store: DataStore,
  sessionId: string,
  nodeId: string,
) {
  return materializeBranchState(await store.listTurnNodes(sessionId), nodeId);
}

async function seedSession(backend: (typeof backends)[number]) {
  const store = openStore(backend);
  const session = makeSession({
    id: `branch-capture-${backend}`,
    phase: "playing",
  });
  await store.createSession(session);
  return { store, sessionId: session.id };
}

it("recovers an interrupted branch rewrite on the first flush after reopening SQLite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "covel-branch-rewrite-"));
  const dbPath = join(directory, "session.db");
  const sessionId = "interrupted-rewrite";
  let store: DataStore | undefined;
  try {
    store = createSqliteStore(dbPath);
    await store.createSession(makeSession({ id: sessionId, phase: "playing" }));
    const parent = await commitPlayerTurn(store, sessionId, 1);
    const hero = makeCharacter({ id: "hero", sessionId, name: "Original" });
    await store.upsertCharacter(hero);
    const child = await commitPlayerTurn(store, sessionId, 2);
    const keptChildState = await materialize(store, sessionId, child.id);
    await checkoutSessionBranchNode(store, sessionId, parent.id);
    await store.upsertCharacter({ ...hero, name: "Edited parent" });
    const keptParentState = (await captureBranchBasePayload(store, sessionId))
      .payload;

    const rewrite = await checkoutSessionBranchNode(
      store,
      sessionId,
      parent.id,
      { beforeNodeId: child.id },
    );
    const parentTail = (await store.getTurnNode(parent.id))?.tailDelta;
    expect(parentTail).toMatchObject({
      characters: {
        upserts: [expect.objectContaining({ name: "Edited parent" })],
      },
    });
    await store.close();
    store = undefined;

    store = createSqliteStore(dbPath);
    const marker = {
      activeNodeId: parent.id,
      branchEpoch: rewrite.branchEpoch,
      parentTurnCount: parent.turnIds.length,
    };
    expect(await store.getSession(sessionId)).toMatchObject({
      activeNodeId: marker.activeNodeId,
      branchEpoch: marker.branchEpoch,
      metadata: { [PENDING_BRANCH_REWRITE_KEY]: marker },
    });
    expect(await store.listCharacters(sessionId)).toEqual([hero]);
    expect(await materialize(store, sessionId, parent.id)).toEqual(
      keptParentState,
    );

    for (const attempt of [1, 2]) {
      const { activeNode } = await store.withTransaction((tx) =>
        flushActiveNodeTailDelta(tx, sessionId),
      );
      expect(activeNode?.id, `flush ${attempt}`).toBe(parent.id);
      expect(activeNode?.tailDelta).toEqual(parentTail);
      const restored = await store.getSession(sessionId);
      expect(restored).toMatchObject({
        activeNodeId: parent.id,
        branchEpoch: rewrite.branchEpoch + 1,
      });
      expect(restored?.metadata?.[PENDING_BRANCH_REWRITE_KEY]).toBeUndefined();
      const live = (await captureBranchBasePayload(store, sessionId)).payload;
      expect(live).toEqual(keptParentState);
      expect(await materialize(store, sessionId, parent.id)).toEqual(live);
    }
    expect(await materialize(store, sessionId, child.id)).toEqual(keptChildState);
  } finally {
    await store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

describe.each(backends)("branch capture pipeline (%s)", (backend) => {
  it("captures sequential commits across the keyframe interval and materializes the live state at every turn", async () => {
    const { store, sessionId } = await seedSession(backend);
    try {
      const nodesByTurn: TurnNodeRecord[] = [];
      for (let index = 1; index <= 13; index += 1) {
        const node = await commitPlayerTurn(store, sessionId, index);
        nodesByTurn.push(node);

        const materialized = await materialize(store, sessionId, node.id);
        expect(materialized).toEqual(
          (await captureBranchBasePayload(store, sessionId)).payload,
        );
      }

      // Keyframes: turn 10 reaches depth 10 and carries a full base
      // checkpoint; the rest are incremental deltas.
      expect(nodesByTurn.map((node) => node.checkpointKind)).toEqual([
        ...Array.from({ length: 9 }, () => "delta" as const),
        "base" as const,
        "delta" as const,
        "delta" as const,
        "delta" as const,
      ]);
      expect(nodesByTurn[9]!.baseNodeId).toBe(nodesByTurn[9]!.id);

      // Historical materialization replays the lineage exactly: turn 5's
      // branch predates every later write.
      const turn5Materialized = await materialize(
        store,
        sessionId,
        nodesByTurn[4]!.id,
      );
      expect(turn5Materialized.messages).toHaveLength(5);
      expect(turn5Materialized.session.completedPlayerTurns).toBe(5);

      // Branch from turn 5 (a delta node) and from turn 11 (child of the
      // keyframe): both alternatives replay only their own committed rows.
      for (const forkIndex of [5, 11]) {
        const forkNode = nodesByTurn[forkIndex - 1]!;
        await checkoutSessionBranchNode(store, sessionId, forkNode.id);
        expect((await store.getSession(sessionId))!.completedPlayerTurns).toBe(
          forkIndex,
        );
        const alternative = await commitPlayerTurn(
          store,
          sessionId,
          100 + forkIndex,
        );
        const materialized = await materialize(
          store,
          sessionId,
          alternative.id,
        );
        expect(materialized).toEqual(
          (await captureBranchBasePayload(store, sessionId)).payload,
        );
        expect(materialized.messages).toHaveLength(forkIndex + 1);
        // The main line's later turns stay out of the alternative branch.
        expect(materialized.messages).not.toContainEqual(
          expect.objectContaining({ id: "msg-turn-13" }),
        );
      }
    } finally {
      await store.close();
    }
  });

  it.each([
    { turn: 2, kind: "delta", hasTail: false },
    { turn: 10, kind: "base", hasTail: true },
  ])("rewrites turn $turn from its frozen $kind starting point", async ({ turn, kind, hasTail }) => {
    const { store, sessionId } = await seedSession(backend);
    try {
      let parent = await commitPlayerTurn(store, sessionId, 1);
      for (let i = 2; i < turn; i++) parent = await commitPlayerTurn(store, sessionId, i);
      const hero = makeCharacter({ id: "hero", sessionId, name: "Before" });
      if (hasTail) {
        await store.upsertCharacter(hero);
        await store.withTransaction((tx) =>
          flushActiveNodeTailDelta(tx, sessionId, { appendTurnId: "before" }),
        );
      }
      const before = await store.listCharacters(sessionId);
      const child = await commitPlayerTurn(store, sessionId, turn);
      expect(child.checkpointKind).toBe(kind);
      await checkoutSessionBranchNode(store, sessionId, parent.id);
      await store.upsertCharacter({ ...hero, name: "Later" });
      await store.withTransaction((tx) =>
        flushActiveNodeTailDelta(tx, sessionId, { appendTurnId: "later" }),
      );
      const after = await store.listCharacters(sessionId);
      const rewrite = () => checkoutSessionBranchNode(store, sessionId, parent.id, { beforeNodeId: child.id });
      const expectLineage = async (latest: string, includesLater: boolean) => {
        const ids = [...(await resolveActiveBranchTurnIds(store, sessionId))!];
        expect(ids[0]).toBe(latest);
        expect(ids.includes("before")).toBe(hasTail);
        expect(ids.includes("later")).toBe(includesLater);
      };
      await expectLineage("later", true);

      const failed = await rewrite();
      await expectLineage(hasTail ? "before" : parent.turnId, false);
      expect(await store.listCharacters(sessionId)).toEqual(before);
      expect(await restoreSessionBranchAfterRewrite(store, sessionId, failed)).toBe(true);
      expect(await store.listCharacters(sessionId)).toEqual(after);

      const retry = await rewrite();
      expect(await restoreSessionBranchAfterRewrite(store, sessionId, failed)).toBe(false);
      expect(await store.listCharacters(sessionId)).toEqual(before);
      const sibling = await commitPlayerTurn(store, sessionId, 99, retry);
      expect(await restoreSessionBranchAfterRewrite(store, sessionId, retry)).toBe(false);
      for (const [node, characters] of [[parent, after], [child, before], [sibling, before]] as const) {
        await checkoutSessionBranchNode(store, sessionId, node.id);
        expect(await store.listCharacters(sessionId)).toEqual(characters);
      }
      await expectLineage(sibling.turnId, false);
      await checkoutSessionBranchNode(store, sessionId, child.id);
      await expectLineage(child.turnId, false);
      await checkoutSessionBranchNode(store, sessionId, parent.id);
      const fresh = await commitPlayerTurn(store, sessionId, 100);
      await expectLineage(fresh.turnId, true);
      expect((await materialize(store, sessionId, child.id)).messages.at(-1)?.content).toBe(`player input ${turn}`);
      expect((await materialize(store, sessionId, sibling.id)).messages.at(-1)?.content).toBe("player input 99");
    } finally {
      await store.close();
    }
  });

  it("freezes the parent tail for existing children when out-of-turn edits land on the parent", async () => {
    const { store, sessionId } = await seedSession(backend);
    try {
      const n1 = await commitPlayerTurn(store, sessionId, 1);
      const character = makeCharacter({ id: "hero", sessionId });
      const lore = makeLorebookEntry({ id: "city", sessionId });
      const fact = {
        id: "fact",
        sessionId,
        pluginId: "mod",
        namespace: "facts",
        key: "old",
        value: "old fact",
        createdAt: WRITE_TIME,
        updatedAt: WRITE_TIME,
      };
      const note = makeMessage({
        id: "note",
        sessionId,
        createdAt: WRITE_TIME,
      });
      await store.upsertCharacter(character);
      await store.upsertLorebookEntries([lore]);
      await store.setPluginData(fact);
      await store.addMessage(note);
      const b1 = await commitPlayerTurn(store, sessionId, 2);
      const original = await materialize(store, sessionId, b1.id);
      expect(original.characters).toEqual([character]);
      expect(original.lorebookEntries).toEqual([lore]);
      expect(original.pluginData).toEqual([fact]);
      expect(original.messages).toContainEqual(note);

      await checkoutSessionBranchNode(store, sessionId, n1.id);
      await store.deleteCharacter(sessionId, character.id);
      await store.deleteLorebookEntry(sessionId, lore.owner, lore.id);
      await store.deletePluginData(
        sessionId,
        fact.pluginId,
        fact.namespace,
        fact.key,
      );
      await store.upsertCharacter(makeCharacter({ id: "new-hero", sessionId }));
      await store.upsertLorebookEntries([
        makeLorebookEntry({ id: "new-city", sessionId }),
      ]);
      await store.setPluginData({
        ...fact,
        id: "new-fact",
        key: "new",
        value: "new fact",
      });
      // Messages are append-only: an out-of-turn append lands on the parent.
      await store.addMessage(
        makeMessage({ id: "late-note", sessionId, createdAt: WRITE_TIME }),
      );
      const editedParent = (await captureBranchBasePayload(store, sessionId))
        .payload;
      await store.withTransaction((tx) =>
        flushActiveNodeTailDelta(tx, sessionId, { appendTurnId: "late-execution" }),
      );
      const b2 = await commitPlayerTurn(store, sessionId, 3);

      expect(await materialize(store, sessionId, b1.id)).toEqual(original);
      expect(await materialize(store, sessionId, n1.id)).toEqual(editedParent);
      expect(await materialize(store, sessionId, b2.id)).toEqual(
        (await captureBranchBasePayload(store, sessionId)).payload,
      );
      const switched = await checkoutSessionBranchNode(store, sessionId, b1.id);
      for (const [turnId, branchEpoch] of [
        [n1.turnId, 0],
        [b1.turnId, 0],
        ["late-execution", switched.branchEpoch - 1],
        ["failed-here", switched.branchEpoch],
      ] as const) {
        await store.addTraceEvent({
          id: turnId,
          traceId: turnId,
          sessionId,
          turnId,
          type: "turn.started",
          payload: { branchEpoch },
          createdAt: WRITE_TIME,
        });
      }
      const snapshot = await buildSessionSnapshot(store, sessionId);
      expect(new Set(snapshot?.executionSteps.map((step) => step.turnId))).toEqual(
        new Set([n1.turnId, b1.turnId, "failed-here"]),
      );
    } finally {
      await store.close();
    }
  });
});

describe.each(backends)("branch capture edge cases (%s)", (backend) => {
  it("采纳已上传消息时保留原 ID、时间和写入水位", async () => {
    const { store, sessionId } = await seedSession(backend);
    try {
      const uploaded = makeMessage({
        id: "uploaded-input",
        sessionId,
        role: "user",
        content: "climb",
        createdAt: WRITE_TIME,
      });
      await store.addMessage(uploaded);
      const { writeSeq: preTurnWatermark, activeNode: parent } =
        await store.withTransaction((tx) =>
          flushActiveNodeTailDelta(tx, sessionId, { initializeRoot: true }),
        );
      const attached = { ...uploaded, metadata: { turnId: "turn-1" } };
      const child = await store.withTransaction(async (tx) => {
        await tx.commitPlayerInputMessage(attached);
        expect(await tx.getSessionWriteSeq(sessionId)).toBe(preTurnWatermark);
        return appendCommittedPlayerTurnNode(tx, {
          sessionId,
          turnId: "turn-1",
          preTurnWatermark,
          adoptedMessageIds: [uploaded.id],
        });
      });
      expect((await materialize(store, sessionId, parent!.id)).messages).toEqual([uploaded]);
      expect((await materialize(store, sessionId, child.id)).messages).toEqual([attached]);
    } finally {
      await store.close();
    }
  });

  async function writePendingAnswer(store: DataStore, sessionId: string) {
    const answer = {
      id: "answer-plan",
      sessionId,
      turnId: "ask-turn",
      formId: "plan",
      values: { plan: "climb" },
      createdAt: WRITE_TIME,
    };
    await store.withTransaction(async (tx) => {
      await tx.savePlayerInput(answer);
      await tx.updateSession(sessionId, {
        metadata: { [PENDING_INTERACTION_ANSWERS_KEY]: [answer.id] },
      });
    });
    return answer;
  }

  it.each([2, 10])("认领早于重试水位的答案并归入第 %i 回合", async (turn) => {
    const { store, sessionId } = await seedSession(backend);
    try {
      let parent = await commitPlayerTurn(store, sessionId, 1);
      for (let index = 2; index < turn; index += 1) {
        parent = await commitPlayerTurn(store, sessionId, index);
      }
      const answer = await writePendingAnswer(store, sessionId);
      const { writeSeq: preTurnWatermark } = await store.withTransaction((tx) =>
        flushActiveNodeTailDelta(tx, sessionId, { appendTurnId: "background" }),
      );
      expect((await materialize(store, sessionId, parent.id)).playerInputs).toEqual([]);
      expect(await store.listPlayerInputs(sessionId)).toEqual([answer]);
      expect((await store.getSession(sessionId))?.metadata?.[PENDING_INTERACTION_ANSWERS_KEY]).toEqual([answer.id]);

      const child = await store.withTransaction(async (tx) => {
        await tx.updateSession(sessionId, {
          completedPlayerTurns: turn,
          metadata: { [PENDING_INTERACTION_ANSWERS_KEY]: undefined },
        });
        return appendCommittedPlayerTurnNode(tx, {
          sessionId,
          turnId: `turn-${turn}`,
          preTurnWatermark,
          adoptedAnswerIds: [answer.id],
        });
      });
      expect(child.checkpointKind).toBe(turn === 10 ? "base" : "delta");
      expect(child.playerInputsAdded).toEqual([answer]);
      if (turn === 10) expect(child.statePayload).toMatchObject({ playerInputs: [answer] });
      await checkoutSessionBranchNode(store, sessionId, parent.id);
      expect(await store.listPlayerInputs(sessionId)).toEqual([]);
      await checkoutSessionBranchNode(store, sessionId, child.id);
      expect(await store.listPlayerInputs(sessionId)).toEqual([answer]);
    } finally {
      await store.close();
    }
  });

  it("根节点跳过待提交答案，结算后将同一行写入当前节点的 tail", async () => {
    const { store, sessionId } = await seedSession(backend);
    try {
      const answer = await writePendingAnswer(store, sessionId);
      const { activeNode: root } = await store.withTransaction((tx) =>
        flushActiveNodeTailDelta(tx, sessionId, { initializeRoot: true }),
      );
      expect(root!.statePayload).toMatchObject({ playerInputs: [] });
      expect((await materialize(store, sessionId, root!.id)).playerInputs).toEqual([]);
      await store.withTransaction(async (tx) => {
        await tx.updateSession(sessionId, {
          metadata: { [PENDING_INTERACTION_ANSWERS_KEY]: undefined },
        });
        const result = await flushActiveNodeTailDelta(tx, sessionId, {
          adoptedAnswerIds: [answer.id],
        });
        expect(result.flushed).toBe(true);
      });
      expect((await materialize(store, sessionId, root!.id)).playerInputs).toEqual([answer]);
    } finally {
      await store.close();
    }
  });

  it("整量检查点跳过待提交答案，切换时恢复目标路线的元数据", async () => {
    const { store, sessionId } = await seedSession(backend);
    try {
      await store.updateSession(sessionId, { metadata: { loreOverride: "parent" } });
      let parent = await commitPlayerTurn(store, sessionId, 1);
      for (let index = 2; index <= 9; index += 1) {
        parent = await commitPlayerTurn(store, sessionId, index);
      }
      const answer = await writePendingAnswer(store, sessionId);
      const child = await commitPlayerTurn(store, sessionId, 10);
      expect(child.checkpointKind).toBe("base");
      expect(child.statePayload).toMatchObject({ playerInputs: [] });
      expect(await store.listPlayerInputs(sessionId)).toEqual([answer]);
      await store.updateSession(sessionId, { metadata: { loreOverride: "child" } });
      await checkoutSessionBranchNode(store, sessionId, parent.id);
      expect(await store.listPlayerInputs(sessionId)).toEqual([]);
      const restored = await store.getSession(sessionId);
      expect(restored?.metadata?.loreOverride).toBe("parent");
      expect(restored?.metadata?.[PENDING_INTERACTION_ANSWERS_KEY]).toBeUndefined();
    } finally {
      await store.close();
    }
  });

  it("pages beyond 500 writes in captureIncrementalDelta", async () => {
    const { store, sessionId } = await seedSession(backend);
    try {
      const watermark = (
        await store.withTransaction((tx) =>
          flushActiveNodeTailDelta(tx, sessionId, { initializeRoot: true }),
        )
      ).writeSeq;
      // 520 distinct keys force readThrough to page past its 500-row window.
      const total = 520;
      for (let index = 0; index < total; index += 1) {
        await store.setPluginData({
          id: `pd-${index}`,
          sessionId,
          pluginId: "mod",
          namespace: "bulk",
          key: `key-${index}`,
          value: index,
          createdAt: WRITE_TIME,
          updatedAt: WRITE_TIME,
        });
        await store.addMessage(makeMessage({ id: `msg-${index}`, sessionId }));
      }
      const { delta, writeSeq } = await captureIncrementalDelta(
        store,
        sessionId,
        watermark,
      );
      expect(delta.pluginData?.upserts.map(({ key }) => key)).toEqual(
        Array.from({ length: total }, (_, index) => `key-${index}`),
      );
      expect(new Set(delta.messagesAdded?.map(({ id }) => id))).toEqual(
        new Set(Array.from({ length: total }, (_, index) => `msg-${index}`)),
      );
      expect(writeSeq).toBeGreaterThan(watermark);
    } finally {
      await store.close();
    }
  });

  it("captures compaction summary retagging without a new write sequence", async () => {
    const { store, sessionId } = await seedSession(backend);
    try {
      await store.appendTurnMessage({
        id: "tm-compacted",
        sessionId,
        turnId: "turn-1",
        sourceType: "player",
        role: "user",
        content: "old input",
        order: 0,
        createdAt: WRITE_TIME,
      });
      await store.saveSessionSummary(
        makeSessionSummary({ id: "summary-1", sessionId }),
      );
      await store.tagTurnMessagesCompacted(
        sessionId,
        ["tm-compacted"],
        "summary-1",
      );
      await store.withTransaction((tx) =>
        flushActiveNodeTailDelta(tx, sessionId, { initializeRoot: true }),
      );
      // The compactor merged its summaries: retag without touching writeSeq.
      await store.saveSessionSummary(
        makeSessionSummary({ id: "summary-2", sessionId }),
      );
      await store.retagCompactedTurnMessages(sessionId, "summary-2", [
        "summary-1",
      ]);

      const nodes = await store.listTurnNodes(sessionId);
      const root = nodes.find((node) => node.parentNodeId == null)!;
      const watermarkBefore = root.capturedThroughWriteSeq;
      const { delta, writeSeq } = await captureIncrementalDelta(
        store,
        sessionId,
        watermarkBefore,
      );
      // No new versioned writes, but the compacted tag projection still moves.
      expect(writeSeq).toBe(watermarkBefore);
      expect(delta.compactedMessageSummaryIds).toEqual({
        "tm-compacted": "summary-2",
      });

      await store.withTransaction((tx) =>
        flushActiveNodeTailDelta(tx, sessionId),
      );
      const materialized = await materialize(store, sessionId, root.id);
      expect(materialized.turnMessages[0]?.compactedAtTurnId).toBe("summary-2");
    } finally {
      await store.close();
    }
  });

  it("collects media references from captured payloads", async () => {
    const { store, sessionId } = await seedSession(backend);
    try {
      const mediaId = "a".repeat(64);
      await store.addMessage({
        id: "msg-media",
        sessionId,
        role: "assistant",
        content: "an image",
        metadata: {
          turnId: "turn-1",
          image: { id: mediaId, mime: "image/png", size: 128 },
        },
        createdAt: WRITE_TIME,
      });
      await store.withTransaction((tx) =>
        flushActiveNodeTailDelta(tx, sessionId, { initializeRoot: true }),
      );
      const root = (await store.listTurnNodes(sessionId)).find(
        (node) => node.parentNodeId == null,
      )!;
      expect(root.mediaRefIds).toContain(mediaId);

      const newMediaId = "b".repeat(64);
      await store.addMessage(
        makeMessage({
          id: "new-media",
          sessionId,
          metadata: {
            images: Array(2).fill({
              id: newMediaId,
              mime: "image/png",
              size: 128,
            }),
          },
        }),
      );
      const { mediaRefIds } = await captureIncrementalDelta(
        store,
        sessionId,
        root.capturedThroughWriteSeq,
      );
      expect(mediaRefIds).toEqual([newMediaId]);
      const child = await commitPlayerTurn(store, sessionId, 1);
      expect(new Set(child.mediaRefIds)).toEqual(
        new Set([mediaId, newMediaId]),
      );
    } finally {
      await store.close();
    }
  });

  it("falls back to previous sibling leaf, then next sibling leaf, then the parent when deleting the active subtree", async () => {
    const { store, sessionId } = await seedSession(backend);
    try {
      // Three sibling branches off the root, each extended with a leaf turn.
      const first = await commitPlayerTurn(store, sessionId, 1);
      const root = (await store.listTurnNodes(sessionId)).find(
        (node) => node.parentNodeId == null,
      )!;
      const firstLeafNode = await commitPlayerTurn(store, sessionId, 11);
      expect(firstLeafNode.parentNodeId).toBe(first.id);

      await checkoutSessionBranchNode(store, sessionId, root.id);
      const second = await commitPlayerTurn(store, sessionId, 2);
      await checkoutSessionBranchNode(store, sessionId, root.id);
      const third = await commitPlayerTurn(store, sessionId, 3);
      const thirdLeafNode = await commitPlayerTurn(store, sessionId, 13);
      expect(thirdLeafNode.parentNodeId).toBe(third.id);

      // Activate the middle sibling and delete it: the previous sibling's
      // active leaf takes over.
      await checkoutSessionBranchNode(store, sessionId, second.id);
      expect((await store.getSession(sessionId))!.activeNodeId).toBe(second.id);
      const removedMiddle = await deleteSessionBranchSubtree(
        store,
        sessionId,
        second.id,
      );
      expect(removedMiddle.switched).toBe(true);
      expect(removedMiddle.activeNodeId).toBe(firstLeafNode.id);
      expect((await store.getSession(sessionId))!.activeNodeId).toBe(
        firstLeafNode.id,
      );

      // Delete the previous sibling: the next sibling's active leaf is next.
      const removedFirst = await deleteSessionBranchSubtree(
        store,
        sessionId,
        first.id,
      );
      expect(removedFirst.switched).toBe(true);
      expect(removedFirst.activeNodeId).toBe(thirdLeafNode.id);

      // Delete the last sibling: with no surviving siblings, the parent node
      // itself becomes active.
      const removedThird = await deleteSessionBranchSubtree(
        store,
        sessionId,
        third.id,
      );
      expect(removedThird.switched).toBe(true);
      expect(removedThird.activeNodeId).toBe(root.id);
      expect(
        (await store.listTurnNodes(sessionId)).map((node) => node.id),
      ).toEqual([root.id]);
    } finally {
      await store.close();
    }
  });
});
