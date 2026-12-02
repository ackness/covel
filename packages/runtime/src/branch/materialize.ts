import { compareText } from "@covel/shared";
import type { LorebookEntryRecord, SessionRecord } from "@covel/store";
import type {
  BranchBasePayload,
  BranchCollectionDelta,
  BranchTurnNode,
  MaterializedBranchState,
  TurnStateDelta,
} from "./types.js";

export class BranchNodeNotFoundError extends Error {
  constructor(readonly nodeId: string) {
    super(`Branch node not found: ${nodeId}`);
    this.name = "BranchNodeNotFoundError";
  }
}

export class BranchNodeCycleError extends Error {
  constructor(readonly nodeId: string) {
    super(`Cycle detected in branch tree at node: ${nodeId}`);
    this.name = "BranchNodeCycleError";
  }
}

/** Canonical delta key for a session plugin-data row. */
export function branchPluginDataKey(
  pluginId: string,
  namespace: string,
  key: string,
): string {
  return JSON.stringify([pluginId, namespace, key]);
}

/** Canonical delta key for a session lorebook entry, scoped by owner and id. */
export function branchLorebookEntryKey(
  owner: LorebookEntryRecord["owner"],
  id: string,
): string {
  return JSON.stringify(
    owner.kind === "plugin" ? ["plugin", owner.pluginId, id] : [owner.kind, id],
  );
}

/** Return the path from the root node through `targetNodeId`, inclusive. */
export function branchPathToNode<T extends BranchTurnNode>(
  nodes: readonly T[],
  targetNodeId: string,
): readonly T[] {
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const path: T[] = [];
  const seen = new Set<string>();
  let current = byId.get(targetNodeId);
  if (!current) throw new BranchNodeNotFoundError(targetNodeId);
  while (current) {
    if (seen.has(current.id)) throw new BranchNodeCycleError(current.id);
    seen.add(current.id);
    path.push(current);
    const parentId = current.parentNodeId;
    if (!parentId) break;
    current = byId.get(parentId);
    if (!current) throw new BranchNodeNotFoundError(parentId);
  }
  return path.reverse();
}

/** Return the active path from root to the selected node. */
export function activeBranchPath(
  nodes: readonly BranchTurnNode[],
  activeNodeId: string | null,
): readonly BranchTurnNode[] {
  return activeNodeId ? branchPathToNode(nodes, activeNodeId) : [];
}

export interface ActiveBranchTurnLineage {
  readonly activeNodeId: string;
  /** Turn ids belonging to the active root-to-node lineage. */
  readonly turnIds: ReadonlySet<string>;
  /** Turn ids on the active lineage, ordered newest-first. */
  readonly orderedTurnIds: readonly string[];
}

/**
 * Resolve turn ids belonging to the session's active branch lineage.
 * Returns `null` when the session has no active branch tree.
 */
export async function resolveActiveBranchTurnIds(
  store: {
    getSession(id: string): Promise<SessionRecord | null>;
    listTurnNodes?(sessionId: string): Promise<readonly BranchTurnNode[]>;
  },
  sessionId: string,
  existingSession?: SessionRecord | null,
): Promise<ActiveBranchTurnLineage | null> {
  if (typeof store.listTurnNodes !== "function") return null;
  const session =
    existingSession !== undefined
      ? existingSession
      : await store.getSession(sessionId);
  if (!session?.activeNodeId) return null;
  const nodes = await store.listTurnNodes(sessionId);
  if (!nodes.length) return null;
  const path = branchPathToNode(nodes, session.activeNodeId);
  const turnIds = new Set<string>();
  const orderedTurnIds: string[] = [];
  const record = (turnId: string | undefined) => {
    if (!turnId || turnIds.has(turnId)) return;
    turnIds.add(turnId);
    orderedTurnIds.push(turnId);
  };
  for (let nodeIndex = path.length - 1; nodeIndex >= 0; nodeIndex -= 1) {
    const node = path[nodeIndex]!;
    for (let i = node.turnIds.length - 1; i >= 0; i -= 1) {
      record(node.turnIds[i]);
    }
    if (node.parentNodeId !== null) {
      record(node.turnId);
    } else {
      for (let i = node.turnMessagesAdded.length - 1; i >= 0; i -= 1) {
        record(node.turnMessagesAdded[i]?.turnId);
      }
    }
  }
  return {
    activeNodeId: session.activeNodeId,
    turnIds,
    orderedTurnIds,
  };
}

/** Find the nearest common ancestor of two nodes. */
export function lowestCommonAncestor(
  nodes: readonly BranchTurnNode[],
  leftNodeId: string,
  rightNodeId: string,
): BranchTurnNode {
  const left = branchPathToNode(nodes, leftNodeId);
  const right = branchPathToNode(nodes, rightNodeId);
  const limit = Math.min(left.length, right.length);
  let common: BranchTurnNode | undefined;
  for (let index = 0; index < limit; index += 1) {
    if (left[index]!.id !== right[index]!.id) break;
    common = left[index];
  }
  if (!common)
    throw new Error(
      `Branch nodes do not share a root: ${leftNodeId}, ${rightNodeId}`,
    );
  return common;
}

/** Follow active-child links from a node to its selected leaf. */
export function activeLeafFromNode<T extends BranchTurnNode>(
  nodes: readonly T[],
  nodeId: string,
): T {
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const seen = new Set<string>();
  let current = byId.get(nodeId);
  if (!current) throw new BranchNodeNotFoundError(nodeId);
  while (current.activeChildId) {
    if (seen.has(current.id)) throw new BranchNodeCycleError(current.id);
    seen.add(current.id);
    const child = byId.get(current.activeChildId);
    if (!child) throw new BranchNodeNotFoundError(current.activeChildId);
    if (child.parentNodeId !== current.id) {
      throw new Error(
        `Branch node "${current.id}" points to non-child activeChildId: ${child.id}`,
      );
    }
    current = child;
  }
  return current;
}

/** Materialize the state represented by a node's root-to-node checkpoint chain. */
export function materializeBranchState(
  nodes: readonly BranchTurnNode[],
  targetNodeId: string,
  options?: { readonly beforeNodeId?: string },
): MaterializedBranchState {
  return materializeBranchPoint(nodes, targetNodeId, options).state;
}

/** 改写子节点时，用该子节点记录的起点替代目标节点的当前 tail。 */
export function materializeBranchPoint(
  nodes: readonly BranchTurnNode[],
  targetNodeId: string,
  options?: { readonly beforeNodeId?: string },
) {
  const beforeNodeId = options?.beforeNodeId;
  const before = beforeNodeId === undefined ? undefined : nodes.find((node) => node.id === beforeNodeId);
  if (beforeNodeId !== undefined && before?.parentNodeId !== targetNodeId) {
    throw new BranchNodeNotFoundError(beforeNodeId);
  }
  const parentTailDelta = before ? requireDeltaPayload(before.statePayload, before.id).parentTailDelta ?? null : undefined;
  const path = branchPathToNode(nodes, targetNodeId);
  let baseIndex = -1;
  for (let index = path.length - 1; index >= 0; index -= 1) {
    if (path[index]!.checkpointKind === "base") {
      baseIndex = index;
      break;
    }
  }
  if (baseIndex < 0)
    throw new Error(`Branch node has no base checkpoint: ${targetNodeId}`);
  const baseNode = path[baseIndex]!;
  if (!isBasePayload(baseNode.statePayload))
    throw new Error(`Base checkpoint payload is incomplete: ${baseNode.id}`);
  let state = applyNodeAppends(cloneBase(baseNode.statePayload), baseNode);
  for (let index = baseIndex; index < path.length; index += 1) {
    const node = path[index]!;
    if (index !== baseIndex) {
      state = applyNodeAppends(
        applyTurnStateDelta(state, requireDeltaPayload(node.statePayload, node.id)),
        node,
      );
    }
    const child = path[index + 1];
    // Existing children keep the parent's tail as it was when they branched.
    const tail = child
      ? requireDeltaPayload(child.statePayload, child.id).parentTailDelta
      : before ? parentTailDelta : node.tailDelta;
    if (tail != null) state = applyTurnStateDelta(state, requireDeltaPayload(tail, node.id));
  }
  state = {
    ...state,
    messages: [...state.messages].sort((a, b) => compareText(a.createdAt, b.createdAt)),
    turnMessages: [...state.turnMessages].sort((a, b) => compareText(a.createdAt, b.createdAt) || a.order - b.order || compareText(a.id, b.id)).map((row) => ({
      ...row,
      compactedAtTurnId: Object.hasOwn(state.compactedMessageSummaryIds, row.id)
        ? state.compactedMessageSummaryIds[row.id]
        : undefined,
    })),
  };
  return { state, parentTailDelta };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireDeltaPayload(payload: unknown, nodeId: string): TurnStateDelta {
  if (!isPlainObject(payload)) {
    throw new Error(`Delta checkpoint payload is invalid: ${nodeId}`);
  }
  return payload as TurnStateDelta;
}

function isBasePayload(payload: unknown): payload is BranchBasePayload {
  if (!isPlainObject(payload)) return false;
  return (
    isPlainObject(payload.session) &&
    payload.characterSchema !== undefined &&
    Array.isArray(payload.characters) &&
    Array.isArray(payload.pluginData) &&
    Array.isArray(payload.lorebookEntries) &&
    Array.isArray(payload.runtimeExports) &&
    Array.isArray(payload.suspensions) &&
    Array.isArray(payload.sessionSummaries) &&
    isPlainObject(payload.compactedMessageSummaryIds) &&
    Array.isArray(payload.messages) &&
    Array.isArray(payload.turnMessages) &&
    Array.isArray(payload.playerInputs) &&
    Array.isArray(payload.interactionRecords)
  );
}

function cloneBase(payload: BranchBasePayload): MaterializedBranchState {
  return structuredClone({
    session: payload.session,
    characterSchema: payload.characterSchema,
    characters: [...payload.characters],
    pluginData: [...payload.pluginData],
    lorebookEntries: [...payload.lorebookEntries],
    runtimeExports: [...payload.runtimeExports],
    suspensions: [...payload.suspensions],
    sessionSummaries: [...payload.sessionSummaries],
    compactedMessageSummaryIds: { ...payload.compactedMessageSummaryIds },
    messages: [...payload.messages],
    turnMessages: [...payload.turnMessages],
    playerInputs: [...payload.playerInputs],
    interactionRecords: [...payload.interactionRecords],
  });
}

function applyNodeAppends(
  current: MaterializedBranchState,
  rows: TurnStateDelta,
): MaterializedBranchState {
  return {
    ...current,
    messages: appendUnique(current.messages, rows.messagesAdded),
    turnMessages: appendUnique(current.turnMessages, rows.turnMessagesAdded),
    playerInputs: appendUnique(current.playerInputs, rows.playerInputsAdded),
    interactionRecords: appendUnique(
      current.interactionRecords,
      rows.interactionRecordsAdded,
    ),
  };
}

function applyTurnStateDelta(
  current: MaterializedBranchState,
  delta: TurnStateDelta,
): MaterializedBranchState {
  return applyNodeAppends(
    {
      ...current,
      ...(delta.session !== undefined
        ? { session: structuredClone(delta.session) }
        : {}),
      ...(delta.characterSchema !== undefined
        ? { characterSchema: structuredClone(delta.characterSchema) }
        : {}),
      characters: applyCollectionDelta(
        current.characters,
        delta.characters,
        (row) => row.id,
      ),
      pluginData: applyCollectionDelta(
        current.pluginData,
        delta.pluginData,
        (row) => branchPluginDataKey(row.pluginId, row.namespace, row.key),
      ),
      lorebookEntries: applyCollectionDelta(
        current.lorebookEntries,
        delta.lorebookEntries,
        (row) => branchLorebookEntryKey(row.owner, row.id),
      ),
      runtimeExports: delta.runtimeExports
        ? structuredClone([...delta.runtimeExports])
        : current.runtimeExports,
      suspensions: delta.suspensions
        ? structuredClone([...delta.suspensions])
        : current.suspensions,
      sessionSummaries: delta.sessionSummaries
        ? structuredClone([...delta.sessionSummaries])
        : current.sessionSummaries,
      compactedMessageSummaryIds: delta.compactedMessageSummaryIds
        ? { ...delta.compactedMessageSummaryIds }
        : current.compactedMessageSummaryIds,
    },
    delta,
  );
}

function applyCollectionDelta<T>(
  current: readonly T[],
  delta: BranchCollectionDelta<T> | undefined,
  keyOf: (row: T) => string,
): readonly T[] {
  if (!delta) return current;
  const deleted = new Set(delta.deletes);
  const rows = new Map(
    current
      .filter((row) => !deleted.has(keyOf(row)))
      .map((row) => [keyOf(row), row]),
  );
  for (const row of delta.upserts) rows.set(keyOf(row), structuredClone(row));
  return [...rows.values()];
}

function appendUnique<T extends { readonly id: string }>(
  current: readonly T[],
  additions: readonly T[] | undefined,
): readonly T[] {
  if (!additions?.length) return current;
  const rows = new Map(current.map((row) => [row.id, row]));
  for (const row of additions) rows.set(row.id, structuredClone(row));
  return [...rows.values()];
}
