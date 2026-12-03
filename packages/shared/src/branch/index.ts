/** Shared contracts and Zod schemas for the implicit turn-node branch tree. */
import { z } from "zod";
import type { TurnAction } from "@covel/plugin-handlers-utils";
import { ACTION_ID_PATTERN } from "../schemas/api-contract.js";
import type { SessionSnapshot } from "../types/protocol.js";

export type TurnNodeCheckpointKind = "base" | "delta";

export type TurnNodeInputSummary =
  | {
      readonly kind: "editable-text";
      readonly content: string;
      readonly actions: readonly TurnAction[];
      readonly hasUserBubble: boolean;
    }
  | {
      readonly kind: "structured-actions";
      readonly content: string;
      readonly actions: readonly TurnAction[];
      readonly replayable: boolean;
      readonly hasUserBubble: boolean;
    };

/** Lightweight topology projection safe to return from branch endpoints. */
export interface TurnNodeSummary {
  readonly id: string;
  readonly parentNodeId: string | null;
  readonly activeChildId: string | null;
  readonly turnId: string;
  readonly logicalTurn: number;
  readonly seq: number;
  readonly label?: string;
  readonly inputSummary?: TurnNodeInputSummary | null;
  readonly checkpointKind: TurnNodeCheckpointKind;
  readonly createdAt: string;
  readonly childCount?: number;
}

export interface SessionBranchSummary {
  readonly activeNodeId: string | null;
  readonly branchEpoch: number;
  readonly nodes: readonly TurnNodeSummary[];
}

/** Inclusive deletion scope and number of leaf routes; count each node once. */
export function branchSubtree(
  nodes: readonly {
    readonly id: string;
    readonly parentNodeId?: string | null;
  }[],
  rootId: string,
) {
  const children = new Map<string, string[]>();
  for (const { id, parentNodeId } of nodes) {
    if (parentNodeId == null) continue;
    const siblings = children.get(parentNodeId);
    if (siblings) siblings.push(id);
    else children.set(parentNodeId, [id]);
  }
  const ids = new Set<string>();
  const pending = [rootId];
  let leaves = 0;
  while (pending.length) {
    const id = pending.pop()!;
    if (ids.has(id)) continue;
    ids.add(id);
    const descendants = children.get(id);
    if (descendants) for (const child of descendants) pending.push(child);
    else leaves++;
  }
  return { ids, leaves };
}

export interface BranchUnsettledJobSummary {
  readonly jobId: string;
  readonly runtimeId: string;
  readonly pluginId: string;
  readonly status: "queued" | "running";
}

export const BRANCH_UNSETTLED_WORK_CODE = "branch_unsettled_work";

export interface BranchUnsettledWorkDetails {
  readonly activeJobs: readonly BranchUnsettledJobSummary[];
  readonly pendingApprovals: number;
}

/** Topology and hydrated projection observed under the same session lock. */
export interface SessionBranchView extends SessionBranchSummary {
  readonly view: SessionSnapshot;
}

export interface BranchSwitchResponse extends SessionBranchSummary {
  readonly view?: unknown;
}

export interface BranchDeleteResponse {
  readonly ok: true;
  readonly deletedNodeIds: readonly string[];
  readonly activeNodeId: string | null;
  readonly branchEpoch: number;
  readonly switched: boolean;
  readonly nodes?: readonly TurnNodeSummary[];
  readonly view?: unknown;
}

const branchNodeIdSchema = z.string().min(1).max(128).regex(ACTION_ID_PATTERN);

export const branchSwitchRequestSchema = z
  .object({
    nodeId: branchNodeIdSchema,
    discardUnsettled: z.boolean().optional(),
  })
  .strict();

export const branchLabelRequestSchema = z
  .object({
    label: z.string().max(256).nullable(),
  })
  .strict();

export const branchDeleteRequestSchema = z
  .object({
    cascade: z.boolean().optional(),
    discardUnsettled: z.boolean().optional(),
    expectedDeletedNodeIds: z.array(branchNodeIdSchema).min(1).optional(),
  })
  .strict();
