import type {
  DataStore,
  SessionRecord,
  TurnNodeLineage,
  TurnResultRecord,
} from "@covel/store";
import {
  PENDING_BRANCH_REWRITE_KEY,
  type PendingBranchRewrite,
} from "@covel/store/session";
import {
  BranchNodeCycleError,
  BranchNodeNotFoundError,
  branchPathToNode,
} from "./materialize.js";

export function parsePendingBranchRewrite(
  value: unknown,
): PendingBranchRewrite | undefined {
  if (
    value === null ||
    typeof value !== "object" ||
    !("activeNodeId" in value) ||
    typeof value.activeNodeId !== "string" ||
    value.activeNodeId.length === 0 ||
    !("branchEpoch" in value) ||
    typeof value.branchEpoch !== "number" ||
    !Number.isSafeInteger(value.branchEpoch) ||
    value.branchEpoch < 0 ||
    !("parentTurnCount" in value) ||
    typeof value.parentTurnCount !== "number" ||
    !Number.isSafeInteger(value.parentTurnCount) ||
    value.parentTurnCount < 0
  )
    return undefined;
  return {
    activeNodeId: value.activeNodeId,
    branchEpoch: value.branchEpoch,
    parentTurnCount: value.parentTurnCount,
  };
}

type BranchSelection = Pick<
  SessionRecord,
  "activeNodeId" | "branchEpoch" | "metadata"
>;

/** 当前路线的回合 ID，从新到旧；仅无分支会话返回 null。 */
export async function resolveActiveBranchTurnIds(
  store: Pick<DataStore, "listTurnNodeLineage"> & {
    getSession(id: string): Promise<BranchSelection | null>;
  },
  sessionId: string,
  existingSession?: BranchSelection | null,
): Promise<ReadonlySet<string> | null> {
  const session =
    existingSession === undefined
      ? await store.getSession(sessionId)
      : existingSession;
  if (!session?.activeNodeId) return null;
  const { activeNodeId } = session;
  const nodes = await store.listTurnNodeLineage(sessionId);
  let path: readonly TurnNodeLineage[];
  try {
    path = branchPathToNode(nodes, activeNodeId);
  } catch (error) {
    if (
      error instanceof BranchNodeNotFoundError ||
      error instanceof BranchNodeCycleError
    )
      return new Set();
    throw error;
  }
  const marker = session.metadata?.[PENDING_BRANCH_REWRITE_KEY];
  const rewrite = parsePendingBranchRewrite(marker);
  if (
    marker !== undefined &&
    (rewrite?.activeNodeId !== activeNodeId ||
      rewrite.branchEpoch !== session.branchEpoch)
  )
    return new Set();
  const turnIds = new Set<string>();
  for (let i = path.length - 1; i >= 0; i--) {
    const node = path[i]!;
    const child = path[i + 1];
    const count = child
      ? child.parentTurnCount
      : (rewrite?.parentTurnCount ?? node.turnIds.length);
    if (
      count === null ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > node.turnIds.length
    )
      return new Set();
    for (let j = count - 1; j >= 0; j--) {
      turnIds.add(node.turnIds[j]!);
    }
    if (node.parentNodeId === null) {
      for (const id of [...(node.rootTurnMessageTurnIds ?? [])].reverse())
        turnIds.add(id);
    } else {
      turnIds.add(node.turnId);
    }
  }
  return turnIds;
}

/** 谱系顺序不等于提交时间；沿当前路线从尾到根查找最近的提交。 */
export async function findLatestCommittedBranchTurn(
  store: Pick<DataStore, "queryTurnResults">,
  sessionId: string,
  lineage: ReadonlySet<string> | null,
  origins: readonly TurnResultRecord["origin"][],
): Promise<TurnResultRecord | null> {
  const options = {
    origins,
    commitStatus: "committed",
    newestFirst: true,
    limit: 1,
  } as const;
  if (!lineage)
    return (await store.queryTurnResults(sessionId, options))[0] ?? null;
  for (const turnId of lineage) {
    const [row] = await store.queryTurnResults(sessionId, {
      ...options,
      turnId,
    });
    if (row) return row;
  }
  return null;
}
