import { isDeepStrictEqual } from "node:util";
import { PENDING_BRANCH_REWRITE_KEY } from "@covel/store/session";
import type {
  DataStore,
  SessionRecord,
  StoreTransaction,
  TurnNodeInputSummary,
  TurnNodeRecord,
} from "@covel/store";
import {
  captureBranchBasePayload,
  captureIncrementalDelta,
} from "./capture.js";
import { mergeTurnStateDeltas } from "./delta.js";
import { parsePendingBranchRewrite } from "./lineage.js";
import {
  activeLeafFromNode,
  BranchNodeNotFoundError,
  materializeBranchState,
  requireDeltaPayload,
} from "./materialize.js";
import type { BranchBasePayload, TurnStateDelta } from "./types.js";

export const BRANCH_KEYFRAME_INTERVAL = 10;

type AppendColumns = Pick<
  TurnNodeRecord,
  | "messagesAdded"
  | "turnMessagesAdded"
  | "playerInputsAdded"
  | "interactionRecordsAdded"
>;

async function getSession(
  tx: StoreTransaction,
  sessionId: string,
): Promise<SessionRecord> {
  const session = await tx.getSession(sessionId);
  if (!session)
    throw new Error(`Session not found while capturing branch: ${sessionId}`);
  return session;
}

export function hasPendingBranchRewrite(session: SessionRecord): boolean {
  return session.metadata?.[PENDING_BRANCH_REWRITE_KEY] !== undefined;
}

/** Run `fn` inside a transaction when given a root store, or directly on an active tx. */
export function withinTransaction<T>(
  store: DataStore | StoreTransaction,
  fn: (tx: StoreTransaction) => Promise<T>,
): Promise<T> {
  return "withTransaction" in store ? store.withTransaction(fn) : fn(store);
}

/** Replace the live session projection with `expected.activeNodeId` and advance its epoch. */
export async function restoreBranchNodeProjection(
  tx: StoreTransaction,
  sessionId: string,
  nodes: readonly TurnNodeRecord[],
  expected: { readonly activeNodeId: string; readonly branchEpoch: number },
): Promise<void> {
  const state = materializeBranchState(nodes, expected.activeNodeId);
  await tx.replaceSessionBranchState(sessionId, {
    ...state,
    activeNodeId: expected.activeNodeId,
    branchEpoch: expected.branchEpoch + 1,
  });
}

/** 在会话锁和事务中恢复中断的历史改写；旧标记不能覆盖新选区。 */
export async function recoverPendingBranchRewrite(
  store: DataStore | StoreTransaction,
  sessionId: string,
): Promise<boolean> {
  return withinTransaction(store, async (tx) => {
    const session = await tx.getSession(sessionId);
    if (!session || !hasPendingBranchRewrite(session)) return false;
    const marker = parsePendingBranchRewrite(
      session.metadata?.[PENDING_BRANCH_REWRITE_KEY],
    );
    if (
      !marker ||
      session.activeNodeId !== marker.activeNodeId ||
      session.branchEpoch !== marker.branchEpoch
    ) {
      await tx.updateSession(sessionId, {
        metadata: { [PENDING_BRANCH_REWRITE_KEY]: undefined },
      });
      return false;
    }
    const nodes = await tx.listTurnNodes(sessionId);
    if (!nodes.some((node) => node.id === marker.activeNodeId)) {
      await tx.updateSession(sessionId, {
        metadata: { [PENDING_BRANCH_REWRITE_KEY]: undefined },
      });
      return false;
    }
    await restoreBranchNodeProjection(tx, sessionId, nodes, marker);
    return true;
  });
}

/** Resolve or initialize the selected node under the session mutation lock. */
export async function ensureSessionRootNode(
  tx: StoreTransaction,
  sessionId: string,
  options?: { readonly now?: string },
): Promise<TurnNodeRecord> {
  const session = await getSession(tx, sessionId);
  if (session.activeNodeId) {
    const active = await tx.getTurnNode(session.activeNodeId);
    if (!active || active.sessionId !== sessionId)
      throw new BranchNodeNotFoundError(session.activeNodeId);
    return active;
  }
  const nodes = await tx.listTurnNodes(sessionId);
  if (nodes.length) {
    const root = nodes.find((node) => node.parentNodeId == null);
    if (!root) throw new Error(`Branch tree has no root: ${sessionId}`);
    const active = activeLeafFromNode(nodes, root.id);
    await tx.updateSession(sessionId, { activeNodeId: active.id });
    return active;
  }
  const base = await captureBranchBasePayload(tx, sessionId, session);
  const id = crypto.randomUUID();
  const root: TurnNodeRecord = {
    id,
    sessionId,
    parentNodeId: null,
    activeChildId: null,
    turnId: "root",
    turnIds: [],
    parentTurnCount: null,
    logicalTurn: session.completedPlayerTurns,
    seq: 0,
    checkpointKind: "base",
    baseNodeId: id,
    depthFromBase: 0,
    statePayload: base.payload,
    messagesAdded: base.messages,
    turnMessagesAdded: base.turnMessages,
    playerInputsAdded: base.playerInputs,
    interactionRecordsAdded: base.interactionRecords,
    mediaRefIds: base.mediaRefIds,
    capturedThroughWriteSeq: base.writeSeq,
    createdAt: options?.now ?? new Date().toISOString(),
  };
  await tx.saveTurnNode(root);
  await tx.updateSession(sessionId, {
    activeNodeId: id,
    branchWriteWatermark: base.writeSeq,
  });
  return root;
}

/** Sweep writes made since the last capture into the selected node. */
export async function flushActiveNodeTailDelta(
  tx: StoreTransaction,
  sessionId: string,
  options?: {
    readonly appendTurnId?: string;
    readonly initializeRoot?: boolean;
    readonly adoptedAnswerIds?: readonly string[];
  },
): Promise<{
  flushed: boolean;
  activeNode: TurnNodeRecord | null;
  writeSeq: number;
}> {
  let session = await getSession(tx, sessionId);
  if (hasPendingBranchRewrite(session)) {
    await recoverPendingBranchRewrite(tx, sessionId);
    session = await getSession(tx, sessionId);
  }
  if (
    !session.activeNodeId &&
    !options?.initializeRoot &&
    !(await tx.listTurnNodes(sessionId)).length
  ) {
    return {
      flushed: false,
      activeNode: null,
      writeSeq: await tx.getSessionWriteSeq(sessionId),
    };
  }
  const node = await ensureSessionRootNode(tx, sessionId);
  const watermark = session.activeNodeId
    ? (session.branchWriteWatermark ?? node.capturedThroughWriteSeq)
    : node.capturedThroughWriteSeq;
  const { delta, writeSeq, mediaRefIds } = await captureIncrementalDelta(
    tx,
    sessionId,
    watermark,
    options,
  );
  const previous =
    node.tailDelta == null
      ? undefined
      : requireDeltaPayload(node.tailDelta, node.id);
  const captured = node.statePayload as BranchBasePayload | TurnStateDelta;
  const appendTurnId = options?.appendTurnId;
  // 子边以长度保存冻结前缀；这里只能在末尾追加，不得重排。
  const turnIds = appendTurnId
    ? [...new Set([...node.turnIds, appendTurnId])]
    : node.turnIds;
  const changed =
    turnIds.length !== node.turnIds.length ||
    writeSeq !== watermark ||
    !!delta.playerInputsAdded?.length ||
    !isDeepStrictEqual(
      JSON.parse(JSON.stringify(delta.session)),
      JSON.parse(JSON.stringify(previous?.session ?? captured.session ?? null)),
    ) ||
    !isDeepStrictEqual(
      delta.characterSchema,
      previous?.characterSchema === undefined
        ? captured.characterSchema
        : previous.characterSchema,
    ) ||
    !isDeepStrictEqual(
      delta.runtimeExports,
      previous?.runtimeExports ?? captured.runtimeExports,
    ) ||
    !isDeepStrictEqual(
      delta.suspensions,
      previous?.suspensions ?? captured.suspensions,
    ) ||
    !isDeepStrictEqual(
      delta.sessionSummaries,
      previous?.sessionSummaries ?? captured.sessionSummaries,
    ) ||
    !isDeepStrictEqual(
      delta.compactedMessageSummaryIds,
      previous?.compactedMessageSummaryIds ??
        captured.compactedMessageSummaryIds,
    );
  if (!changed) return { flushed: false, activeNode: node, writeSeq };
  const activeNode = {
    ...node,
    turnIds,
    tailDelta: mergeTurnStateDeltas(previous, delta),
    mediaRefIds: [...new Set([...node.mediaRefIds, ...mediaRefIds])],
    capturedThroughWriteSeq: writeSeq,
  };
  await tx.saveTurnNode(activeNode);
  await tx.updateSession(sessionId, { branchWriteWatermark: writeSeq });
  return { flushed: true, activeNode, writeSeq };
}

export interface AppendPlayerTurnParams {
  readonly sessionId: string;
  readonly turnId: string;
  readonly inputSummary?: TurnNodeInputSummary | null;
  readonly preTurnWatermark: number;
  /** 仅历史改写传入。null 表示原回合开始时父节点没有 tail。 */
  readonly parentTailDelta?: TurnStateDelta | null;
  readonly adoptedMessageIds?: readonly string[];
  /** Stable ids of the interaction answer rows this turn consumes. */
  readonly adoptedAnswerIds?: readonly string[];
  readonly now?: string;
}

export async function appendCommittedPlayerTurnNode(
  tx: StoreTransaction,
  params: AppendPlayerTurnParams,
): Promise<TurnNodeRecord> {
  const { sessionId, turnId } = params;
  const session = await getSession(tx, sessionId);
  const parent = session.activeNodeId
    ? await tx.getTurnNode(session.activeNodeId)
    : null;
  if (!parent || parent.sessionId !== sessionId)
    throw new BranchNodeNotFoundError(session.activeNodeId ?? "root");
  const rewrite = parsePendingBranchRewrite(
    session.metadata?.[PENDING_BRANCH_REWRITE_KEY],
  );
  if (
    (params.parentTailDelta !== undefined || hasPendingBranchRewrite(session)) &&
    (!rewrite ||
      rewrite.activeNodeId !== parent.id ||
      rewrite.branchEpoch !== session.branchEpoch ||
      rewrite.parentTurnCount > parent.turnIds.length ||
      params.parentTailDelta === undefined)
  ) {
    throw new Error("Branch rewrite no longer owns the selected node");
  }
  const nodes = await tx.listTurnNodes(sessionId);
  const seq = nodes.reduce(
    (next, node) =>
      node.parentNodeId === parent.id ? Math.max(next, node.seq + 1) : next,
    0,
  );
  const id = crypto.randomUUID();
  const depth = parent.depthFromBase + 1;
  const checkpointKind = depth >= BRANCH_KEYFRAME_INTERVAL ? "base" : "delta";
  const { delta, writeSeq, mediaRefIds } = await captureIncrementalDelta(
    tx,
    sessionId,
    params.preTurnWatermark,
    params,
  );
  const {
    messagesAdded = [],
    turnMessagesAdded = [],
    playerInputsAdded = [],
    interactionRecordsAdded = [],
    ...changes
  } = delta;
  const rows: AppendColumns = {
    messagesAdded,
    turnMessagesAdded,
    playerInputsAdded,
    interactionRecordsAdded,
  };
  const base =
    checkpointKind === "base"
      ? await captureBranchBasePayload(tx, sessionId, session)
      : undefined;
  const node: TurnNodeRecord = {
    ...rows,
    id,
    sessionId,
    parentNodeId: parent.id,
    activeChildId: null,
    turnId,
    turnIds: [turnId],
    parentTurnCount: rewrite?.parentTurnCount ?? parent.turnIds.length,
    logicalTurn: session.completedPlayerTurns,
    seq,
    inputSummary: params.inputSummary,
    checkpointKind,
    baseNodeId: base ? id : parent.baseNodeId,
    depthFromBase: base ? 0 : depth,
    statePayload: {
      ...(base?.payload ?? changes),
      parentTailDelta:
        params.parentTailDelta === undefined
          ? (parent.tailDelta ?? null)
          : params.parentTailDelta,
    },
    mediaRefIds: base?.mediaRefIds ?? [
      ...new Set([...parent.mediaRefIds, ...mediaRefIds]),
    ],
    capturedThroughWriteSeq: writeSeq,
    createdAt: params.now ?? new Date().toISOString(),
  };
  await tx.saveTurnNode(node);
  await tx.saveTurnNode({ ...parent, activeChildId: id });
  await tx.updateSession(sessionId, {
    activeNodeId: id,
    branchWriteWatermark: writeSeq,
    metadata: { [PENDING_BRANCH_REWRITE_KEY]: undefined },
  });
  return node;
}
