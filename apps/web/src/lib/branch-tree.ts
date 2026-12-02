/**
 * Pure projections over the implicit turn-node branch tree.
 *
 * Everything here is a read-only derivation over `SessionBranchSummary` /
 * `TurnNodeSummary` so the store, the message list and the drawer share one
 * authoritative way to answer "which route is this turn on" and "where does
 * switching from here land".
 */
import {
  branchSubtree,
  type SessionBranchSummary,
  type TurnNodeSummary,
} from "@covel/shared/branch";

/** The tree position of one player-turn node among the alternatives of its turn. */
export interface TurnNodeBranchInfo {
  readonly node: TurnNodeSummary;
  /** Position before this turn — where branching or rewinding starts from. */
  readonly parentNodeId: string;
  /** Every alternative of this turn, in display order. */
  readonly siblings: readonly TurnNodeSummary[];
  /** 0-based index of `node` inside `siblings`. */
  readonly siblingIndex: number;
  readonly siblingCount: number;
  /**
   * Where `<` lands: the leaf of the previous sibling's active continuation,
   * or the previous sibling itself when it has no committed continuation.
   */
  readonly prevTargetNodeId: string | null;
  /** Where `>` lands, mirroring `prevTargetNodeId` for the next sibling. */
  readonly nextTargetNodeId: string | null;
}

export interface SessionRouteIndicator {
  /** Leaf player turns: how many distinct routes this save holds (at least 1). */
  readonly totalRoutes: number;
  readonly hasMultipleRoutes: boolean;
  /**
   * The active position has a committed continuation — the player stepped
   * back to an earlier turn while later turns exist on another route.
   */
  readonly isAtHistoricalNode: boolean;
  /** The player's own label on the active route, if any. */
  readonly activeLabel: string | undefined;
  readonly activeLogicalTurn?: number;
  /** 1-based index of the active route among all routes in DFS tree order. */
  readonly currentRouteIndex: number;
  /** True when the pill adds anything beyond a plain linear timeline. */
  readonly showHeaderPill: boolean;
}

function childrenSort(a: TurnNodeSummary, b: TurnNodeSummary): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function indexById(
  nodes: readonly TurnNodeSummary[],
): Map<string, TurnNodeSummary> {
  return new Map(nodes.map((node) => [node.id, node] as const));
}

export function branchChildren(
  nodes: readonly TurnNodeSummary[],
): Map<string, TurnNodeSummary[]> {
  const children = new Map<string, TurnNodeSummary[]>();
  for (const node of nodes) {
    if (node.parentNodeId == null) continue;
    const bucket = children.get(node.parentNodeId);
    if (bucket) bucket.push(node);
    else children.set(node.parentNodeId, [node]);
  }
  for (const bucket of children.values()) bucket.sort(childrenSort);
  return children;
}

/**
 * The path from the root down to `nodeId` (both inclusive), or an empty list
 * when the id is unknown. Cycle-safe: a corrupt parent loop stops instead of
 * spinning forever.
 */
export function activeBranchPathSummaries(
  nodes: readonly TurnNodeSummary[],
  activeNodeId: string | null,
): TurnNodeSummary[] {
  if (!activeNodeId) return [];
  const byId = indexById(nodes);
  const path: TurnNodeSummary[] = [];
  const seen = new Set<string>();
  let current = byId.get(activeNodeId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.push(current);
    current =
      current.parentNodeId == null ? undefined : byId.get(current.parentNodeId);
  }
  path.reverse();
  return path;
}

/** Follow the selected children until the active continuation stops. */
export function activeLeafSummary(
  nodes: readonly TurnNodeSummary[],
  startNodeId: string,
): TurnNodeSummary | undefined {
  return activeLeaf(indexById(nodes), startNodeId);
}

function activeLeaf(
  byId: ReadonlyMap<string, TurnNodeSummary>,
  id: string,
): TurnNodeSummary | undefined {
  const seen = new Set<string>();
  let current = byId.get(id);
  while (current?.activeChildId && !seen.has(current.id)) {
    seen.add(current.id);
    const child = byId.get(current.activeChildId);
    if (!child || child.parentNodeId !== current.id || seen.has(child.id))
      break;
    current = child;
  }
  return current;
}

function sortNodes(nodes: readonly TurnNodeSummary[]): TurnNodeSummary[] {
  return [...nodes].sort(childrenSort);
}

/**
 * Map `turnId` → the branch position of the player turn that committed it.
 * Root and non-turn nodes never enter: their `turnId` is not a player turn a
 * chat message can carry.
 */
export function buildTurnBranchLookup(
  summary: SessionBranchSummary | null | undefined,
): ReadonlyMap<string, TurnNodeBranchInfo> {
  const lookup = new Map<string, TurnNodeBranchInfo>();
  if (!summary) return lookup;
  const nodes = summary.nodes;
  const children = branchChildren(nodes);
  const byId = indexById(nodes);
  const targets = new Map<string, string>();
  const targetOf = (sibling: TurnNodeSummary | undefined): string | null => {
    if (!sibling) return null;
    const target =
      targets.get(sibling.id) ?? activeLeaf(byId, sibling.id)?.id ?? sibling.id;
    targets.set(sibling.id, target);
    return target;
  };
  for (const [parentNodeId, siblings] of children) {
    siblings.forEach((node, siblingIndex) => {
      lookup.set(node.turnId, {
        node,
        parentNodeId,
        siblings,
        siblingIndex,
        siblingCount: siblings.length,
        prevTargetNodeId: targetOf(siblings[siblingIndex - 1]),
        nextTargetNodeId: targetOf(siblings[siblingIndex + 1]),
      });
    });
  }
  return lookup;
}

/** Count the turns and leaf routes that deleting a non-root node would remove. */
export function branchDeletionImpact(
  summary: SessionBranchSummary,
  nodeId: string,
): {
  target: TurnNodeSummary;
  nodeIds: readonly string[];
  turns: number;
  routes: number;
  active: boolean;
} | null {
  const target = summary.nodes.find((node) => node.id === nodeId);
  if (!target || target.parentNodeId === null) return null;

  const { ids, leaves } = branchSubtree(summary.nodes, target.id);
  return {
    target,
    nodeIds: [...ids],
    turns: ids.size,
    routes: leaves,
    active: summary.activeNodeId !== null && ids.has(summary.activeNodeId),
  };
}

/** Ids of the nodes strictly OFF the path to `activeNodeId` — used to trim diverged messages. */
export function divergedTurnIds(
  summary: SessionBranchSummary | null | undefined,
  activeNodeId: string | null,
): ReadonlySet<string> {
  if (!summary) return new Set();
  const onPath = new Set(
    activeBranchPathSummaries(summary.nodes, activeNodeId).map(
      (node) => node.id,
    ),
  );
  const dropped = new Set<string>();
  for (const node of summary.nodes) {
    if (node.parentNodeId !== null && !onPath.has(node.id) && node.turnId)
      dropped.add(node.turnId);
  }
  return dropped;
}

/** All leaf nodes (no children) in DFS pre-order from the root. */
function leafNodesInOrder(
  nodes: readonly TurnNodeSummary[],
): TurnNodeSummary[] {
  const children = branchChildren(nodes);
  const roots = sortNodes(nodes.filter((node) => node.parentNodeId == null));
  const leaves: TurnNodeSummary[] = [];
  const pending = roots.reverse();
  while (pending.length) {
    const node = pending.pop()!;
    const kids = children.get(node.id);
    if (kids?.length) {
      for (let index = kids.length - 1; index >= 0; index--)
        pending.push(kids[index]!);
    } else if (node.parentNodeId !== null) {
      leaves.push(node);
    }
  }
  return leaves;
}

/**
 * Header / HUD summary of the route situation: how many routes this save
 * holds, which one is active, and whether the header pill has anything to say.
 * A single unbranched timeline with no custom label stays quiet.
 */
export function deriveSessionRouteIndicator(
  summary: SessionBranchSummary | null | undefined,
): SessionRouteIndicator {
  const empty: SessionRouteIndicator = {
    totalRoutes: 1,
    hasMultipleRoutes: false,
    isAtHistoricalNode: false,
    activeLabel: undefined,
    currentRouteIndex: 1,
    showHeaderPill: false,
  };
  if (!summary || summary.nodes.length === 0) return empty;
  const nodes = summary.nodes;
  const byId = indexById(nodes);
  const children = branchChildren(nodes);
  const activeNode = summary.activeNodeId
    ? byId.get(summary.activeNodeId)
    : undefined;

  const leaves = leafNodesInOrder(nodes);
  const totalRoutes = Math.max(1, leaves.length);
  const hasMultipleRoutes = totalRoutes > 1;

  const isAtHistoricalNode = Boolean(
    activeNode && (children.get(activeNode.id)?.length ?? 0) > 0,
  );

  // The custom label of the active node or its nearest labeled ancestor.
  let activeLabel: string | undefined;
  if (activeNode) {
    let current: TurnNodeSummary | undefined = activeNode;
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (current.label) {
        activeLabel = current.label;
        break;
      }
      current =
        current.parentNodeId == null
          ? undefined
          : byId.get(current.parentNodeId);
    }
  }

  let currentRouteIndex = 1;
  if (activeNode) {
    // The leaf the active route points at; index it among all leaves.
    const leaf = activeLeafSummary(nodes, activeNode.id);
    const index = leaf ? leaves.findIndex((entry) => entry.id === leaf.id) : -1;
    if (index >= 0) currentRouteIndex = index + 1;
    else if (activeNode.parentNodeId != null) {
      const fallback = leaves.findIndex((entry) => entry.id === activeNode.id);
      if (fallback >= 0) currentRouteIndex = fallback + 1;
    }
  }

  return {
    totalRoutes,
    hasMultipleRoutes,
    isAtHistoricalNode,
    activeLabel,
    activeLogicalTurn: activeNode?.logicalTurn,
    currentRouteIndex,
    showHeaderPill:
      hasMultipleRoutes || isAtHistoricalNode || Boolean(activeLabel),
  };
}
