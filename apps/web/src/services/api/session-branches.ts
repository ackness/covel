/**
 * Web client for the in-session turn-tree branch endpoints.
 *
 * Switching and deleting can refuse with `409 branch_unsettled_work` while
 * background jobs or approvals are still open; those statuses pass silently
 * so the store can ask the player before discarding the work, instead of a
 * global error toast pre-empting the confirmation dialog.
 */
import {
  BRANCH_UNSETTLED_WORK_CODE,
  type BranchDeleteResponse,
  type BranchSwitchResponse,
  type BranchUnsettledWorkDetails,
  type SessionBranchSummary,
  type SessionBranchView,
  type TurnNodeSummary,
} from "@covel/shared/branch";
import { ApiError, request } from "./request.js";

export type {
  BranchDeleteResponse,
  BranchSwitchResponse,
  BranchUnsettledJobSummary,
  BranchUnsettledWorkDetails,
  SessionBranchSummary,
  TurnNodeInputSummary,
  TurnNodeSummary,
} from "@covel/shared/branch";

export { BRANCH_UNSETTLED_WORK_CODE };
const branchMutationErrors = {
  silentStatuses: [409],
  silentCodes: [
    "not_found",
    "cannot_rename_root_node",
    "cannot_delete_root_node",
  ],
};

/** The turn-tree topology of one session. */
export async function getSessionBranches(
  sessionId: string,
  options?: { silentErrors?: boolean },
): Promise<SessionBranchSummary> {
  return request<SessionBranchSummary>(
    `/api/sessions/${encodeURIComponent(sessionId)}/branches`,
    { silentErrors: options?.silentErrors ?? true },
  );
}

/** Read the topology and projection together, never as independent GETs. */
export function getSessionBranchView(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionBranchView> {
  return request<SessionBranchView>(
    `/api/sessions/${encodeURIComponent(sessionId)}/branches/view`,
    { silentErrors: true, retry: false, signal },
  );
}

/** Move the active timeline to another tree position. */
export async function switchSessionBranch(
  sessionId: string,
  nodeId: string,
  options?: { discardUnsettled?: boolean },
): Promise<BranchSwitchResponse> {
  return request<BranchSwitchResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/branches/switch`,
    {
      method: "POST",
      body: JSON.stringify({
        nodeId,
        ...(options?.discardUnsettled ? { discardUnsettled: true } : {}),
      }),
      ...branchMutationErrors,
    },
  );
}

/** Set or clear a player-facing label on a route. */
export async function renameSessionBranchNode(
  sessionId: string,
  nodeId: string,
  label: string | null,
): Promise<TurnNodeSummary> {
  return request<TurnNodeSummary>(
    `/api/sessions/${encodeURIComponent(sessionId)}/branches/nodes/${encodeURIComponent(nodeId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ label }),
      ...branchMutationErrors,
    },
  );
}

/** Delete a turn, including its subtree only with explicit cascade consent. */
export async function deleteSessionBranchNode(
  sessionId: string,
  nodeId: string,
  options?: { cascade?: boolean; discardUnsettled?: boolean; expectedDeletedNodeIds?: readonly string[] },
): Promise<BranchDeleteResponse> {
  return request<BranchDeleteResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/branches/nodes/${encodeURIComponent(nodeId)}`,
    {
      method: "DELETE",
      body: JSON.stringify({
        expectedDeletedNodeIds: options?.expectedDeletedNodeIds,
        ...(options?.cascade ? { cascade: true } : {}),
        ...(options?.discardUnsettled ? { discardUnsettled: true } : {}),
      }),
      ...branchMutationErrors,
    },
  );
}

function isUnsettledDetails(
  value: unknown,
): value is BranchUnsettledWorkDetails {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const details = value as Record<string, unknown>;
  return (
    Array.isArray(details.activeJobs) &&
    typeof details.pendingApprovals === "number"
  );
}

/**
 * The unsettled-work details of a refused branch operation, or `null` when
 * the error is anything else. Accepts both the HTTP `ApiError` of the switch /
 * delete endpoints and the payload of an SSE `error.occurred` frame.
 */
export function parseBranchUnsettledError(
  error: unknown,
): BranchUnsettledWorkDetails | null {
  if (error instanceof ApiError) {
    if (
      error.status === 409 &&
      error.code === BRANCH_UNSETTLED_WORK_CODE &&
      isUnsettledDetails(error.details)
    )
      return error.details;
    return null;
  }
  if (error && typeof error === "object" && !Array.isArray(error)) {
    const payload = error as Record<string, unknown>;
    if (
      payload.code === BRANCH_UNSETTLED_WORK_CODE &&
      isUnsettledDetails(payload.details)
    )
      return payload.details;
  }
  return null;
}
