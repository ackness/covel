/**
 * Branch operations and SSE-driven checkout synchronization.
 *
 * A checkout repaints the whole session: messages, interaction answers,
 * execution rows, game state, plugins and their data, suspensions and UI
 * slots all describe one tree position, so switching routes replaces them
 * together instead of merging the two timelines.
 */
import i18n from "i18next";
import { useCallback } from "react";
import type { SessionSnapshot } from "@covel/shared";
import type {
  BranchUnsettledWorkDetails,
  SessionBranchSummary,
} from "@covel/shared/branch";
import * as api from "@/services/api";
import { ApiError } from "@/services/api/request.js";
import { emitToast } from "@/lib/toast-channel.js";
import { sessionCharacters } from "@/lib/session-characters.js";
import { requestConfirm } from "@/lib/confirm-channel.js";
import { ignoreError } from "@/lib/ignore-error.js";
import { recoverUiSlots } from "@/stores/ui-slot-store.js";
import { branchDeletionImpact, divergedTurnIds } from "@/lib/branch-tree.js";
import { echoContent, echoedActions } from "./composer-actions.js";
import type { SessionActions } from "./context.js";
import { errorCodeReason } from "./error-code-reasons.js";
import { finalizeActionExecution, runActionStream } from "./runtime-rpc.js";
import type {
  MutableRef,
  SessionActionOwner,
  SessionRuntimeRefs,
} from "./runtime-refs.js";
import type { SseEventHandler } from "./sse-handler.js";
import { refreshSessionSideSlices } from "./session-plugin-data-refresh.js";
import {
  invalidateSessionResource,
  refreshSessionResource,
} from "./session-resource-reads.js";
import { getStorageMode } from "@/services/data-service.js";
import type { SessionState, SessionDispatch } from "./types.js";

/** In-session branching needs the authoritative server store; browser-local saves fork instead. */
export function branchingSupported(): boolean {
  try {
    return getStorageMode() === "remote";
  } catch {
    return false;
  }
}

/** Use the history the player saw, not a separately refreshed session record. */
export function projectedActionEpoch(state: SessionState): number | undefined {
  return branchingSupported()
    ? (state.projectedBranchEpoch ?? undefined)
    : undefined;
}

/**
 * The hydrated view branch endpoints return is the same document as
 * `GET /api/sessions/:id/view`, typed `unknown` on the wire contract.
 */
function isSessionSnapshotView(view: unknown): view is SessionSnapshot {
  if (!view || typeof view !== "object" || Array.isArray(view)) return false;
  const candidate = view as Record<string, unknown>;
  return (
    Array.isArray(candidate.messages) &&
    !!candidate.session &&
    typeof candidate.session === "object" &&
    typeof (candidate.session as Record<string, unknown>).id === "string"
  );
}

export interface BranchStoreDeps {
  dispatch: SessionDispatch;
  sessionIdRef: MutableRef<string | null>;
  stateRef: MutableRef<SessionState>;
}

/**
 * Replace the projected session with a checked-out tree position, then
 * re-read every side slice the position keys: game state, plugins and their
 * data, action kinds, suspensions and UI slots. Each async step verifies the
 * player is still in this session before publishing.
 */
export async function applyHydratedBranchSwitch(
  deps: BranchStoreDeps,
  sessionId: string,
  summary: SessionBranchSummary,
  view: SessionSnapshot,
  options?: { preserveRequestId?: string; isCurrent?: () => boolean },
): Promise<void> {
  const { dispatch, sessionIdRef } = deps;
  const isCurrent = () =>
    sessionIdRef.current === sessionId && (options?.isCurrent?.() ?? true);
  if (
    !isCurrent() ||
    view.session.id !== sessionId ||
    summary.branchEpoch < (deps.stateRef.current.projectedBranchEpoch ?? 0)
  )
    return;
  invalidateSessionResource(dispatch, ["branches", sessionId]);
  invalidateSessionResource(dispatch, ["ui-specs", sessionId]);
  api.invalidateUiSpecsCache();
  dispatch({
    type: "REPLACE_SESSION_FOR_BRANCH",
    sessionId,
    snapshot: view,
    summary,
    preserveRequestId: options?.preserveRequestId,
  });
  invalidateSessionResource(dispatch, ["game-state", sessionId]);
  await Promise.all([
    refreshSessionResource(dispatch, ["branch-session", sessionId], {
      isCurrent,
      read: () => api.getSession(sessionId, { silentErrors: true }),
      apply: (session) => {
        if (session.branchEpoch !== summary.branchEpoch) return;
        dispatch({
          type: "SET_BRANCH_SESSION_RECORD",
          session,
          branchEpoch: summary.branchEpoch,
        });
      },
    }).catch(ignoreError("refresh session record after branch checkout")),
    refreshSessionSideSlices(sessionId, dispatch, isCurrent).catch(
      ignoreError("refresh side state after branch checkout"),
    ),
    recoverUiSlots(sessionId).catch(
      ignoreError("refresh UI slots after branch checkout"),
    ),
  ]);
}

/**
 * Ask the player to discard the background work a checkout would interrupt.
 * Resolves true only on an explicit confirmation; the refusal path never
 * discards anything.
 */
async function confirmDiscardUnsettledBranchWork(
  details: BranchUnsettledWorkDetails | null,
): Promise<boolean> {
  const jobs = details?.activeJobs.length ?? 0;
  const approvals = details?.pendingApprovals ?? 0;
  const parts: string[] = [];
  if (jobs > 0)
    parts.push(i18n.t("session.branches.unsettledJobs", { count: jobs }));
  if (approvals > 0)
    parts.push(
      i18n.t("session.branches.unsettledApprovals", { count: approvals }),
    );
  return requestConfirm({
    title: i18n.t("session.branches.unsettledTitle"),
    message:
      parts.length > 0
        ? i18n.t("session.branches.unsettledMessage", {
            work: parts.join(i18n.t("session.branches.unsettledJoin")),
          })
        : i18n.t("session.branches.unsettledMessageGeneric"),
    confirmLabel: i18n.t("session.branches.unsettledConfirm"),
    cancelLabel: i18n.t("session.branches.unsettledCancel"),
    destructive: true,
  });
}

/** Announce a completed route switch to the polite live region. */
function announceBranchSwitch(dispatch: SessionDispatch): void {
  dispatch({
    type: "SET_BRANCH_ANNOUNCEMENT",
    announcement: i18n.t("session.branches.switchedAnnouncement"),
  });
}

/** Refresh topology for this visit. A newer topology read supersedes this one. */
export function loadInitialBranches(
  dispatch: SessionDispatch,
  sessionId: string,
  isCurrent: () => boolean,
): Promise<void> {
  if (!branchingSupported()) return Promise.resolve();
  return refreshSessionResource(dispatch, ["branches", sessionId], {
    isCurrent,
    read: () => api.getSessionBranches(sessionId, { silentErrors: true }),
    apply: (summary) =>
      dispatch({ type: "SET_BRANCH_TREE", sessionId, summary }),
  }).catch(ignoreError("refresh branch tree"));
}

export function refreshBranchesQuietly(
  deps: BranchStoreDeps,
  sessionId: string,
): Promise<void> {
  return loadInitialBranches(
    deps.dispatch,
    sessionId,
    () => deps.sessionIdRef.current === sessionId,
  );
}

/** A checkout on either channel removes the diverged history immediately. */
export async function handleBranchSwitchedEvent(
  deps: BranchStoreDeps,
  sessionId: string,
  payload: Record<string, unknown>,
  preserveRequestId?: string,
  isVisitCurrent: () => boolean = () => deps.sessionIdRef.current === sessionId,
): Promise<void> {
  const { activeNodeId, branchEpoch } = payload;
  if (
    !branchingSupported() ||
    !isVisitCurrent() ||
    typeof activeNodeId !== "string" ||
    typeof branchEpoch !== "number"
  )
    return;
  const state = deps.stateRef.current;
  const rollback = payload.reason === "rewrite-rollback";
  // A slow first hydration can already have read the restored epoch while
  // preserving the optimistic echo. Reapply the rollback even at that epoch.
  const projected = state.projectedBranchEpoch ?? -1;
  if (branchEpoch < projected || (!rollback && branchEpoch === projected))
    return;
  if (rollback) preserveRequestId = undefined;
  invalidateSessionResource(deps.dispatch, ["game-state", sessionId]);
  deps.dispatch({
    type: "TRIM_BRANCH_DIVERGED",
    sessionId,
    dropTurnIds: divergedTurnIds(state.branchTree, activeNodeId),
    preserveRequestId,
  });
  const isCurrent = () =>
    isVisitCurrent() && deps.sessionIdRef.current === sessionId;
  try {
    let hydrated: Promise<void> | undefined;
    await refreshSessionResource(deps.dispatch, ["branch-view", sessionId], {
      isCurrent,
      read: async () => {
        const summary = await api.getSessionBranches(sessionId, {
          silentErrors: true,
        });
        const view = await api.getSessionView(sessionId);
        return { summary, view };
      },
      apply: ({ summary, view }) => {
        if (
          summary.branchEpoch < branchEpoch ||
          (!rollback &&
            !preserveRequestId &&
            summary.branchEpoch <=
              (deps.stateRef.current.projectedBranchEpoch ?? -1))
        )
          return;
        hydrated = applyHydratedBranchSwitch(deps, sessionId, summary, view, {
          preserveRequestId,
          isCurrent,
        });
        announceBranchSwitch(deps.dispatch);
      },
    });
    await hydrated;
  } catch (error) {
    ignoreError("resync session view after branch switch")(error);
  }
}

/** Coordinate writes for the branch controls; ordinary input shares the lease. */
export function useBranchActions({
  dispatch,
  refs,
  branchOperation,
  hasPendingInput,
  claimAction,
  handleSseEvent,
  resyncSession,
}: {
  dispatch: SessionDispatch;
  refs: Pick<
    SessionRuntimeRefs,
    "sessionIdRef" | "sessionGenerationRef" | "stateRef"
  >;
  branchOperation: MutableRef<number | null>;
  hasPendingInput: (generation: number) => boolean;
  claimAction: (sessionId: string) => SessionActionOwner;
  handleSseEvent: SseEventHandler;
  resyncSession: (sessionId: string, isCurrent: () => boolean) => void;
}): Pick<
  SessionActions,
  | "refreshBranches"
  | "switchBranch"
  | "renameBranchNode"
  | "deleteBranchNode"
  | "branchFromNodeWithActions"
> {
  const { sessionIdRef, sessionGenerationRef, stateRef } = refs;
  const refreshBranches = useCallback(async () => {
    const sid = sessionIdRef.current;
    const generation = sessionGenerationRef.current;
    if (sid)
      await loadInitialBranches(
        dispatch,
        sid,
        () =>
          sessionIdRef.current === sid &&
          sessionGenerationRef.current === generation,
      );
  }, [dispatch, sessionIdRef, sessionGenerationRef]);

  const withBranchOperation = useCallback(
    async (
      run: (
        session: api.SessionRecord,
        isCurrent: () => boolean,
      ) => Promise<boolean>,
    ): Promise<boolean> => {
      const { session, executing, branchSwitching } = stateRef.current;
      const generation = sessionGenerationRef.current;
      if (
        !session ||
        sessionIdRef.current !== session.id ||
        !branchingSupported() ||
        executing ||
        branchSwitching ||
        branchOperation.current === generation ||
        hasPendingInput(generation)
      )
        return false;
      const isCurrent = () =>
        sessionIdRef.current === session.id &&
        sessionGenerationRef.current === generation;
      branchOperation.current = generation;
      dispatch({ type: "SET_BRANCH_SWITCHING", value: true });
      dispatch({ type: "SET_BRANCH_ANNOUNCEMENT", announcement: null });
      try {
        return await run(session, isCurrent);
      } catch (error) {
        if (isCurrent() && error instanceof ApiError) {
          const reason = errorCodeReason(
            error.code === "not_found" ? "branch_node_not_found" : error.code,
          );
          if (reason) emitToast("error", i18n.t(reason));
          else if (error.status === 409)
            emitToast("error", error.response?.error ?? error.message);
          if (
            error.code === "branch_has_descendants" ||
            error.code === "not_found"
          )
            await refreshBranches();
        }
        return false;
      } finally {
        if (branchOperation.current === generation)
          branchOperation.current = null;
        if (isCurrent())
          dispatch({ type: "SET_BRANCH_SWITCHING", value: false });
      }
    },
    [
      branchOperation,
      dispatch,
      hasPendingInput,
      refreshBranches,
      sessionIdRef,
      sessionGenerationRef,
      stateRef,
    ],
  );

  const finishCheckout = useCallback(
    async (
      id: string,
      summary: SessionBranchSummary,
      view: unknown,
      isCurrent: () => boolean,
    ) => {
      invalidateSessionResource(dispatch, ["branch-view", id]);
      await applyHydratedBranchSwitch(
        { dispatch, sessionIdRef, stateRef },
        id,
        summary,
        isSessionSnapshotView(view) ? view : await api.getSessionView(id),
        { isCurrent },
      );
      if (!isCurrent()) return false;
      announceBranchSwitch(dispatch);
      return true;
    },
    [dispatch, sessionIdRef, stateRef],
  );

  const switchBranch = useCallback<SessionActions["switchBranch"]>(
    (nodeId) =>
      withBranchOperation(async ({ id }, isCurrent) => {
        if (stateRef.current.branchTree?.activeNodeId === nodeId) return false;
        const response = await retryBranchMutation(
          (discardUnsettled) =>
            api.switchSessionBranch(id, nodeId, { discardUnsettled }),
          isCurrent,
        );
        if (!response || !isCurrent()) return false;
        const { view, activeNodeId, branchEpoch, nodes } = response;
        return finishCheckout(
          id,
          { activeNodeId, branchEpoch, nodes },
          view,
          isCurrent,
        );
      }),
    [finishCheckout, stateRef, withBranchOperation],
  );

  const renameBranchNode = useCallback<SessionActions["renameBranchNode"]>(
    (nodeId, label) =>
      withBranchOperation(async ({ id }, isCurrent) => {
        const node = await api.renameSessionBranchNode(id, nodeId, label);
        if (!isCurrent()) return false;
        const tree = stateRef.current.branchTree;
        if (tree) {
          invalidateSessionResource(dispatch, ["branches", id]);
          dispatch({
            type: "SET_BRANCH_TREE",
            sessionId: id,
            summary: {
              ...tree,
              nodes: tree.nodes.map((item) =>
                item.id === nodeId ? { ...item, label: node.label } : item,
              ),
            },
          });
        }
        return true;
      }),
    [dispatch, stateRef, withBranchOperation],
  );

  const deleteBranchNode = useCallback<SessionActions["deleteBranchNode"]>(
    (nodeId) =>
      withBranchOperation(async ({ id }, isCurrent) => {
        const tree = stateRef.current.branchTree;
        if (!tree) return false;
        const impact = branchDeletionImpact(tree, nodeId);
        if (!impact) return false;
        const { target, turns, routes, active } = impact;
        const confirmed = await requestConfirm({
          title: i18n.t("session.branches.deleteTitle"),
          message: [
            i18n.t("session.branches.deleteMessage", {
              turns: i18n.t("session.branches.deleteTurns", { count: turns }),
              routes: i18n.t("session.branches.deleteRoutes", {
                count: routes,
              }),
            }),
            ...(active ? [i18n.t("session.branches.deleteActiveMessage")] : []),
          ].join("\n"),
          subject:
            target.label ||
            i18n.t("session.branches.turn", { turn: target.logicalTurn }),
          confirmLabel: i18n.t("session.branches.delete"),
          cancelLabel: i18n.t("common.cancel"),
          destructive: true,
        });
        if (!confirmed || !isCurrent()) return false;
        const response = await retryBranchMutation(
          (discardUnsettled) =>
            api.deleteSessionBranchNode(id, nodeId, {
              expectedDeletedNodeIds: impact.nodeIds,
              ...(turns > 1 ? { cascade: true } : {}),
              discardUnsettled,
            }),
          isCurrent,
        );
        if (!response || !isCurrent()) return false;
        const { activeNodeId, branchEpoch, nodes, view, switched } = response;
        const summary = nodes
          ? { activeNodeId, branchEpoch, nodes }
          : await api.getSessionBranches(id);
        if (!isCurrent()) return false;
        if (switched) return finishCheckout(id, summary, view, isCurrent);
        invalidateSessionResource(dispatch, ["branches", id]);
        dispatch({ type: "SET_BRANCH_TREE", sessionId: id, summary });
        return isCurrent();
      }),
    [dispatch, finishCheckout, stateRef, withBranchOperation],
  );

  const branchFromNodeWithActions = useCallback<
    SessionActions["branchFromNodeWithActions"]
  >(
    (parentNodeId, beforeNodeId, actions) =>
      withBranchOperation(async (session, isCurrent) => {
        const expectedBranchEpoch = projectedActionEpoch(stateRef.current);
        let discardUnsettled = false;
        while (isCurrent()) {
          const owner = claimAction(session.id);
          const inputMessageId = crypto.randomUUID();
          let unsettled: BranchUnsettledWorkDetails | null = null;
          let started = false;
          let committed = false;
          let rolledBack = false;
          let hydration: Promise<void> | undefined;
          dispatch({ type: "SET_EXECUTION_RECOVERY", recovery: null });
          dispatch({ type: "SET_EXECUTION_ERROR", error: null });
          dispatch({ type: "SET_EXECUTING", value: true });
          try {
            await runActionStream(
              {
                type: "submit_actions",
                sessionId: session.id,
                requestId: owner.requestId,
                expectedBranchEpoch,
                payload: {
                  actions,
                  inputMessageId,
                  branchFromNodeId: parentNodeId,
                  beforeNodeId,
                  ...(discardUnsettled ? { discardUnsettled } : {}),
                },
              },
              (event) => {
                if (event.type === "execution.started" && !started) {
                  started = true;
                  const content = echoContent(actions);
                  if (content)
                    dispatch({
                      type: "ADD_MESSAGE",
                      message: {
                        id: inputMessageId,
                        role: "user",
                        content,
                        requestId: owner.requestId,
                        turnId: event.turnId,
                        timestamp: event.timestamp,
                        actions: echoedActions(actions, {
                          seats: session.seats,
                          characters: sessionCharacters(
                            stateRef.current.gameState,
                          ),
                          catalogue: stateRef.current.sessionActionKinds?.kinds,
                        }),
                      },
                    });
                }
                if (
                  event.type === "execution.completed" ||
                  event.type === "execution.round.completed"
                )
                  committed ||= event.payload.committed === true;
                if (
                  event.type === "branch.switched" &&
                  event.payload.reason === "rewrite-rollback"
                )
                  rolledBack = true;
                const handled = handleSseEvent(event, owner.isCurrent);
                if (event.type === "branch.switched" && handled)
                  hydration = handled;
              },
              dispatch,
              {
                sessionIdRef,
                isCurrentAction: owner.isCurrent,
                canDispatch: isCurrent,
                ownsInputDraft: true,
                suppressError: (payload) => {
                  unsettled = api.parseBranchUnsettledError(payload);
                  return !discardUnsettled && unsettled !== null;
                },
              },
            );
          } catch (error) {
            unsettled = api.parseBranchUnsettledError(error);
          } finally {
            finalizeActionExecution(
              dispatch,
              session.id,
              sessionIdRef,
              owner.isCurrent,
            );
          }
          await hydration;
          if (!isCurrent()) return false;
          if (started) {
            await refreshBranches();
            if (!isCurrent() || !owner.isCurrent()) return false;
            resyncSession(session.id, owner.isCurrent);
            // The restored parent no longer renders the original inline editor.
            if (rolledBack && !committed)
              dispatch({
                type: "RESTORE_ACTION_DRAFT",
                requestId: owner.requestId,
                actions,
              });
            return committed;
          }
          if (
            discardUnsettled ||
            !unsettled ||
            !(await confirmDiscardUnsettledBranchWork(unsettled))
          )
            return false;
          discardUnsettled = true;
        }
        return false;
      }),
    [
      claimAction,
      dispatch,
      handleSseEvent,
      refreshBranches,
      resyncSession,
      sessionIdRef,
      stateRef,
      withBranchOperation,
    ],
  );

  return {
    refreshBranches,
    switchBranch,
    renameBranchNode,
    deleteBranchNode,
    branchFromNodeWithActions,
  };
}

async function retryBranchMutation<T>(
  run: (discardUnsettled: boolean) => Promise<T>,
  isCurrent: () => boolean,
): Promise<T | undefined> {
  try {
    return await run(false);
  } catch (error) {
    const details = api.parseBranchUnsettledError(error);
    if (!details) throw error;
    if (
      isCurrent() &&
      (await confirmDiscardUnsettledBranchWork(details)) &&
      isCurrent()
    )
      return run(true);
    return undefined;
  }
}
