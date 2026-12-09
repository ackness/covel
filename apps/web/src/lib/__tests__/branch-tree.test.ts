// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { TurnNodeSummary } from "@covel/shared/branch";
import {
  activeBranchPathSummaries,
  activeLeafSummary,
  branchDeletionImpact,
  buildTurnBranchLookup,
  deriveSessionRouteIndicator,
  divergedTurnIds,
} from "../branch-tree.js";

function node(
  id: string,
  parentNodeId: string | null,
  seq: number,
  activeChildId: string | null = null,
  label?: string,
): TurnNodeSummary {
  return {
    id,
    parentNodeId,
    seq,
    activeChildId,
    label,
    turnId: `turn-${id}`,
    logicalTurn: parentNodeId ? seq : 0,
    checkpointKind: seq < 3 ? "base" : "delta",
    createdAt: "2026-01-01T00:00:00Z",
  };
}

const root = node("root", null, 0, "first");
const first = node("first", "root", 1, "deep", "North");
const deep = node("deep", "first", 4);
const second = node("second", "root", 2);
const third = node("third", "root", 3, "third-child");
const thirdChild = node("third-child", "third", 5);
const nodes = [deep, second, thirdChild, root, third, first];

describe("session branch tree", () => {
  it("walks the active path and trims only known divergent player turns", () => {
    expect(activeBranchPathSummaries(nodes, deep.id)).toEqual([
      root,
      first,
      deep,
    ]);
    expect(
      divergedTurnIds(
        { activeNodeId: deep.id, branchEpoch: 0, nodes },
        root.id,
      ),
    ).toEqual(
      new Set([
        first.turnId,
        deep.turnId,
        second.turnId,
        third.turnId,
        thirdChild.turnId,
      ]),
    );
    expect(activeBranchPathSummaries(nodes, "missing")).toEqual([]);
    expect(
      activeBranchPathSummaries([node("loop", "loop", 0)], "loop"),
    ).toHaveLength(1);
  });
  it("follows the selected continuation and stops on a historical node with no active child", () => {
    expect(activeLeafSummary(nodes, first.id)).toEqual(deep);
    expect(
      activeLeafSummary([{ ...first, activeChildId: null }, deep], first.id)
        ?.id,
    ).toBe(first.id);
    expect(activeLeafSummary(nodes, "missing")).toBeUndefined();
  });
  it("orders siblings and uses their selected leaves as navigation targets", () => {
    const fourth = {
      ...node("earlier", "root", 2),
      createdAt: "2025-01-01T00:00:00Z",
    };
    const lookup = buildTurnBranchLookup({
      activeNodeId: second.id,
      branchEpoch: 0,
      nodes: [...nodes, fourth],
    });
    expect(lookup.get(second.turnId)).toMatchObject({
      siblings: [first, fourth, second, third],
      siblingIndex: 2,
      siblingCount: 4,
      prevTargetNodeId: fourth.id,
      nextTargetNodeId: thirdChild.id,
    });
    expect(lookup.get(fourth.turnId)?.prevTargetNodeId).toBe(deep.id);
    expect(lookup.has(root.turnId)).toBe(false);
  });
  it("counts every turn and leaf in the deleted subtree, not just its selected continuation", () => {
    const fork = node("fork", first.id, 6);
    const tree = {
      activeNodeId: fork.id,
      branchEpoch: 0,
      nodes: [...nodes, fork],
    };
    expect(branchDeletionImpact(tree, first.id)).toEqual({
      target: first,
      nodeIds: expect.arrayContaining([first.id, deep.id, fork.id]),
      turns: 3,
      routes: 2,
      active: true,
    });
    expect(branchDeletionImpact(tree, second.id)).toEqual({
      target: second,
      nodeIds: [second.id],
      turns: 1,
      routes: 1,
      active: false,
    });
    expect(branchDeletionImpact(tree, root.id)).toBeNull();
    expect(branchDeletionImpact(tree, "missing")).toBeNull();
  });
  it("counts leaves in DFS order and recognizes a historical checkout", () => {
    expect(
      deriveSessionRouteIndicator({
        activeNodeId: thirdChild.id,
        branchEpoch: 0,
        nodes,
      }),
    ).toMatchObject({
      totalRoutes: 3,
      currentRouteIndex: 3,
      hasMultipleRoutes: true,
      isAtHistoricalNode: false,
      showHeaderPill: true,
    });
    expect(
      deriveSessionRouteIndicator({
        activeNodeId: first.id,
        branchEpoch: 0,
        nodes,
      }),
    ).toMatchObject({
      isAtHistoricalNode: true,
      activeLabel: "North",
      currentRouteIndex: 1,
    });
    expect(
      deriveSessionRouteIndicator({
        activeNodeId: deep.id,
        branchEpoch: 0,
        nodes,
      }),
    ).toMatchObject({ activeLabel: "North" });
    expect(
      deriveSessionRouteIndicator({
        activeNodeId: deep.id,
        branchEpoch: 0,
        nodes: [root, { ...first, label: undefined }, deep],
      }),
    ).toMatchObject({ totalRoutes: 1, showHeaderPill: false });
    expect(deriveSessionRouteIndicator(null)).toMatchObject({
      totalRoutes: 1,
      showHeaderPill: false,
    });
  });
});
