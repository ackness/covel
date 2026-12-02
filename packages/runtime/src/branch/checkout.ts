import { branchSubtree } from "@covel/shared/branch";
import { compareText } from "@covel/shared";
import { PENDING_BRANCH_REWRITE_KEY } from "@covel/store/session";
import type {
  DataStore,
  MessageRecord,
  StoreTransaction,
  TurnMessageRecord,
  TurnNodeRecord,
} from "@covel/store";
import {
  flushActiveNodeTailDelta,
  recoverPendingBranchRewrite,
} from "./lifecycle.js";
import {
  activeLeafFromNode,
  BranchNodeNotFoundError,
  branchPathToNode,
  materializeBranchPoint,
  materializeBranchState,
} from "./materialize.js";

export class CannotDeleteBranchRootError extends Error {
  constructor() {
    super("The root branch cannot be deleted");
    this.name = "CannotDeleteBranchRootError";
  }
}

function withinTransaction<T>(
  store: DataStore | StoreTransaction,
  fn: (tx: StoreTransaction) => Promise<T>,
): Promise<T> {
  return "withTransaction" in store ? store.withTransaction(fn) : fn(store);
}

async function selectChildPath(
  tx: StoreTransaction,
  nodes: readonly TurnNodeRecord[],
  targetNodeId: string,
): Promise<void> {
  const path = branchPathToNode(nodes, targetNodeId);
  for (const [index, node] of path.entries()) {
    const child = path[index + 1];
    if (child && node.activeChildId !== child.id)
      await tx.saveTurnNode({ ...node, activeChildId: child.id });
  }
}

/** Switch the live projection while the caller owns the session mutation lock. */
export function checkoutSessionBranchNode(
  store: DataStore | StoreTransaction,
  sessionId: string,
  targetNodeId: string,
  options?: { readonly beforeNodeId?: string },
) {
  return withinTransaction(store, async (tx) => {
    const target = await tx.getTurnNode(targetNodeId);
    if (target?.sessionId !== sessionId)
      throw new BranchNodeNotFoundError(targetNodeId);
    const { activeNode, writeSeq } = await flushActiveNodeTailDelta(
      tx,
      sessionId,
    );
    const session = await tx.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const previousActiveNodeId = activeNode?.id ?? null;
    const nodes = await tx.listTurnNodes(sessionId);
    const { state: materialized, parentTailDelta } = materializeBranchPoint(
      nodes,
      targetNodeId,
      options,
    );
    const switched =
      previousActiveNodeId !== targetNodeId || parentTailDelta !== undefined;
    const branchEpoch = (session.branchEpoch ?? 0) + Number(switched);
    await selectChildPath(tx, nodes, targetNodeId);
    const restored = switched
      ? await tx.replaceSessionBranchState(sessionId, {
          ...materialized,
          activeNodeId: targetNodeId,
          branchEpoch,
        })
      : { writeSeq };
    if (parentTailDelta !== undefined) {
      await tx.updateSession(sessionId, {
        metadata: {
          [PENDING_BRANCH_REWRITE_KEY]: {
            activeNodeId: targetNodeId,
            branchEpoch,
          },
        },
      });
    }
    return {
      previousActiveNodeId,
      activeNodeId: targetNodeId,
      branchEpoch,
      writeSeq: restored.writeSeq,
      materialized,
      parentTailDelta,
    };
  });
}

/** 改写未提交时，在会话锁内丢弃临时投影；新提交或切换取得所有权后不再恢复。 */
export function restoreSessionBranchAfterRewrite(
  store: DataStore | StoreTransaction,
  sessionId: string,
  expected: { readonly activeNodeId: string; readonly branchEpoch: number },
): Promise<boolean> {
  return withinTransaction(store, async (tx) => {
    const session = await tx.getSession(sessionId);
    if (
      session?.activeNodeId !== expected.activeNodeId ||
      session.branchEpoch !== expected.branchEpoch
    )
      return false;
    const state = materializeBranchState(
      await tx.listTurnNodes(sessionId),
      expected.activeNodeId,
    );
    await tx.replaceSessionBranchState(sessionId, {
      ...state,
      activeNodeId: expected.activeNodeId,
      branchEpoch: expected.branchEpoch + 1,
    });
    return true;
  });
}

/** 归档被删除节点上各快照捕获时的消息，保证删除子树后快照仍然可以分叉。 */
async function archiveDeletedBranchSnapshots(
  tx: StoreTransaction,
  sessionId: string,
  activeNodeId: string | null,
  nodes: readonly TurnNodeRecord[],
  deletedIds: ReadonlySet<string>,
): Promise<void> {
  const snapshots = await tx.listSnapshots(sessionId);
  const sources = new Map<string, {
    messages: readonly MessageRecord[];
    turnMessages: readonly TurnMessageRecord[];
  }>();
  for (const snapshot of snapshots) {
    const sourceId = snapshot.branchNodeId;
    if (!sourceId || !deletedIds.has(sourceId)) continue;
    let source = sources.get(sourceId);
    if (!source) {
      source = sourceId === activeNodeId
        ? {
            messages: await tx.listMessages(sessionId),
            turnMessages: await tx.listTurnMessages(sessionId),
          }
        : materializeBranchState(nodes, sourceId);
      sources.set(sourceId, source);
    }
    const boundary = snapshot.payload.displayMessagesBoundary;
    const ids = new Set(boundary?.ids);
    const messages = boundary === null
      ? []
      : source.messages.filter((row) => row.createdAt < boundary.createdAt || ids.has(row.id));
    const cursor = snapshot.payload.messagesCursor;
    const end = cursor === "" ? -1 : source.turnMessages.findIndex((row) => row.id === cursor);
    await tx.saveSnapshot({
      ...snapshot,
      branchNodeId: undefined,
      payload: {
        ...snapshot.payload,
        messages,
        turnMessages: source.turnMessages.slice(0, end + 1),
      },
    });
  }
}

/** Delete a subtree and restore a surviving projection if it contained the selected node. */
export function deleteSessionBranchSubtree(
  store: DataStore | StoreTransaction,
  sessionId: string,
  nodeId: string,
) {
  return withinTransaction(store, async (tx) => {
    await recoverPendingBranchRewrite(tx, sessionId);
    const session = await tx.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const nodes = await tx.listTurnNodes(sessionId);
    const root = nodes.find((node) => node.id === nodeId);
    if (!root) throw new BranchNodeNotFoundError(nodeId);
    if (!root.parentNodeId) throw new CannotDeleteBranchRootError();
    const parent = nodes.find((node) => node.id === root.parentNodeId);
    if (!parent) throw new BranchNodeNotFoundError(root.parentNodeId);
    const { ids } = branchSubtree(nodes, nodeId);
    const deletedNodeIds = [...ids];
    await archiveDeletedBranchSnapshots(
      tx,
      sessionId,
      session.activeNodeId ?? null,
      nodes,
      ids,
    );
    const surviving = nodes.filter((node) => !ids.has(node.id));
    const siblings = surviving
      .filter((node) => node.parentNodeId === parent.id)
      .sort(
        (a, b) =>
          a.seq - b.seq ||
          compareText(a.createdAt, b.createdAt) ||
          compareText(a.id, b.id),
      );
    let activeNodeId = session.activeNodeId ?? null;
    let branchEpoch = session.branchEpoch ?? 0;
    const switched = activeNodeId !== null && ids.has(activeNodeId);
    const sibling = switched
      ? (siblings.filter((node) => node.seq < root.seq).at(-1) ?? siblings[0])
      : siblings[0];
    if (switched || parent.activeChildId === nodeId) {
      const updatedParent = { ...parent, activeChildId: sibling?.id ?? null };
      await tx.saveTurnNode(updatedParent);
      surviving[surviving.indexOf(parent)] = updatedParent;
    }
    if (switched) {
      activeNodeId = sibling
        ? activeLeafFromNode(surviving, sibling.id).id
        : parent.id;
      branchEpoch += 1;
      const state = materializeBranchState(surviving, activeNodeId);
      await selectChildPath(tx, surviving, activeNodeId);
      await tx.replaceSessionBranchState(sessionId, {
        ...state,
        activeNodeId,
        branchEpoch,
      });
    }
    for (const id of [...deletedNodeIds].reverse()) await tx.deleteTurnNode(id);
    return { deletedNodeIds, activeNodeId, branchEpoch, switched };
  });
}
