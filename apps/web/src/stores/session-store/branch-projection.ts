import i18n from "i18next";
import type { SessionSnapshot } from "@covel/shared";
import type {
  SessionBranchSummary,
  SessionBranchView,
} from "@covel/shared/branch";
import * as api from "@/services/api";
import { ApiError } from "@/services/api/request.js";
import { getStorageMode } from "@/services/data-service.js";
import { ignoreError } from "@/lib/ignore-error.js";
import { recoverUiSlots } from "@/stores/ui-slot-store.js";
import type { MutableRef } from "./runtime-refs.js";
import { refreshSessionSideSlices } from "./session-plugin-data-refresh.js";
import {
  invalidateSessionResource,
  refreshSessionResource,
} from "./session-resource-reads.js";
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

export function canSubmitProjectedAction(
  dispatch: SessionDispatch,
  state: SessionState,
  generation?: number,
): boolean {
  return (
    !branchingSupported() ||
    (state.projectedBranchEpoch != null &&
      state.pendingBranchEpoch == null &&
      !pendingBranchProjection(
        dispatch,
        state.session?.id,
        state.projectedBranchEpoch,
        generation,
      ))
  );
}

export interface BranchStoreDeps {
  dispatch: SessionDispatch;
  sessionIdRef: MutableRef<string | null>;
  stateRef: MutableRef<SessionState>;
  sessionGenerationRef?: MutableRef<number>;
}

function applyBranchView(
  { dispatch }: BranchStoreDeps,
  sessionId: string,
  { view, ...summary }: SessionBranchView,
  announcement: string | undefined,
  isCurrent: () => boolean,
  preserveRequestId?: string,
): Promise<unknown> {
  invalidateSessionResource(dispatch, ["branches", sessionId]);
  invalidateSessionResource(dispatch, ["ui-specs", sessionId]);
  invalidateSessionResource(dispatch, ["game-state", sessionId]);
  api.invalidateUiSpecsCache();
  dispatch({
    type: "REPLACE_SESSION_FOR_BRANCH",
    sessionId,
    snapshot: view,
    summary,
    announcement,
    preserveRequestId,
  });
  return Promise.all([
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

const BRANCH_RETRY_BASE_MS = 1000;
const BRANCH_RETRY_MAX_MS = 30_000;
const BRANCH_READ_TIMEOUT_MS = 15_000;

interface ProjectionRead {
  sessionId: string;
  generation: number | undefined;
  epoch: number;
  pending: boolean;
  rollback: boolean;
  requestId?: string;
  controller: AbortController;
  first: Promise<boolean>;
}

// 这里同步登记已观察到的 epoch：SSE 和 HTTP 回调可能先于 React 提交。
// 使用原始 dispatch 作为所有权，各 provider 与同一会话的不同访问互不干扰。
const branchReads = new WeakMap<SessionDispatch, ProjectionRead>();

export function pendingBranchProjection(
  dispatch: SessionDispatch,
  sessionId: string | undefined,
  projectedEpoch?: number,
  generation?: number,
): boolean {
  const read = branchReads.get(dispatch);
  return (
    read !== undefined &&
    read.sessionId === sessionId &&
    (generation === undefined || read.generation === generation) &&
    (read.pending ||
      (projectedEpoch !== undefined && read.epoch > projectedEpoch))
  );
}

export function cancelBranchProjection(
  dispatch: SessionDispatch,
  sessionId: string,
  generation: number,
): void {
  const read = branchReads.get(dispatch);
  if (read?.sessionId !== sessionId || read.generation !== generation) return;
  branchReads.delete(dispatch);
  read.controller.abort();
}

function retryable(error: unknown): boolean {
  return (
    !(error instanceof ApiError) || ![401, 403, 404].includes(error.status)
  );
}

function pairedBranchView(
  summary: SessionBranchSummary,
  view: unknown,
): view is SessionSnapshot {
  if (!view || typeof view !== "object") return false;
  const candidate = view as Partial<SessionSnapshot>;
  return (
    Array.isArray(candidate.messages) &&
    candidate.session?.branchEpoch === summary.branchEpoch
  );
}

/**
 * 首次读取结束即可释放 POST 调用方；补读失败的任务仍由当前访问拥有，
 * 无需等下一条 SSE。显式 checkout 的配对响应也提交到同一个所有权边界。
 */
export function observeBranchProjection(
  deps: BranchStoreDeps,
  sessionId: string,
  epoch: number,
  {
    rollback = false,
    announce = true,
    requestId,
    response,
    isVisitCurrent = () => true,
  }: {
    rollback?: boolean;
    announce?: boolean;
    requestId?: string;
    response?: SessionBranchView;
    isVisitCurrent?: () => boolean;
  } = {},
): Promise<boolean> {
  const { dispatch, sessionIdRef, sessionGenerationRef, stateRef } = deps;
  const generation = sessionGenerationRef?.current;
  const isVisit = () =>
    sessionIdRef.current === sessionId &&
    sessionGenerationRef?.current === generation &&
    isVisitCurrent();
  if (!isVisit()) return Promise.resolve(false);
  const previous = branchReads.get(dispatch);
  const current =
    previous?.sessionId === sessionId && previous.generation === generation
      ? previous
      : undefined;
  const state =
    stateRef.current.session?.id === sessionId ? stateRef.current : undefined;
  const projected = state?.projectedBranchEpoch ?? -1;
  if (
    !response &&
    epoch === current?.epoch &&
    !current.pending &&
    (!rollback || current.rollback)
  )
    return current.first;
  const required = Math.max(
    projected,
    state?.pendingBranchEpoch ?? -1,
    current?.epoch ?? -1,
  );
  if (epoch < required) return Promise.resolve(response !== undefined);
  if (
    epoch === current?.epoch &&
    current.pending &&
    !response &&
    !(rollback && !current.rollback) &&
    !(requestId && requestId !== current.requestId)
  )
    return current.first;
  if (
    epoch === projected &&
    state?.pendingBranchEpoch == null &&
    !current?.pending &&
    !response &&
    (!rollback || (current?.epoch === epoch && current.rollback))
  )
    return Promise.resolve(false);

  previous?.controller.abort();
  const ownedRequestId =
    requestId ?? (epoch === current?.epoch ? current.requestId : undefined);
  const controller = new AbortController();
  const read: ProjectionRead = {
    sessionId,
    generation,
    epoch,
    pending: true,
    rollback,
    requestId: ownedRequestId,
    controller,
    first: Promise.resolve(false),
  };
  branchReads.set(dispatch, read);
  const isCurrent = () =>
    isVisit() &&
    !controller.signal.aborted &&
    branchReads.get(dispatch) === read;
  dispatch({
    type: "MARK_BRANCH_PROJECTION_PENDING",
    sessionId,
    branchEpoch: epoch,
  });
  invalidateSessionResource(dispatch, ["game-state", sessionId]);

  let delay = BRANCH_RETRY_BASE_MS;
  const retry = () => {
    const timer = setTimeout(() => {
      controller.signal.removeEventListener("abort", cancel);
      if (isCurrent()) void attempt();
    }, delay);
    const cancel = () => clearTimeout(timer);
    controller.signal.addEventListener("abort", cancel, { once: true });
    delay = Math.min(delay * 2, BRANCH_RETRY_MAX_MS);
  };
  const publish = (pair: SessionBranchView): Promise<unknown> => {
    if (
      !pairedBranchView(pair, pair.view) ||
      pair.view.session.id !== sessionId ||
      pair.branchEpoch < epoch
    )
      throw new Error("Branch view did not confirm the requested projection");
    read.epoch = pair.branchEpoch;
    read.pending = false;
    if (pair.branchEpoch !== epoch) read.requestId = undefined;
    return applyBranchView(
      deps,
      sessionId,
      pair,
      announce ? i18n.t("session.branches.switchedAnnouncement") : undefined,
      isCurrent,
      !rollback && pair.branchEpoch === epoch ? ownedRequestId : undefined,
    );
  };
  const attempt = async (value?: SessionBranchView): Promise<boolean> => {
    try {
      let hydrated: Promise<unknown> | undefined;
      if (value) hydrated = publish(value);
      else
        await refreshSessionResource(dispatch, ["branch-view", sessionId], {
          isCurrent,
          read: () =>
            api.getSessionBranchView(
              sessionId,
              AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(BRANCH_READ_TIMEOUT_MS),
              ]),
            ),
          apply: (result) => {
            hydrated = publish(result);
          },
        });
      if (!hydrated) return false;
      await hydrated;
      return isVisit();
    } catch (error) {
      if (isCurrent()) {
        if (!(error instanceof ApiError && error.code === "session_busy"))
          ignoreError("resync session view after branch switch")(error);
        if (retryable(error)) retry();
        else branchReads.delete(dispatch);
      }
      return false;
    }
  };
  read.first = attempt(response);
  return read.first;
}

export function handleBranchSwitchedEvent(
  deps: BranchStoreDeps,
  sessionId: string,
  payload: Record<string, unknown>,
  requestId?: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const { activeNodeId, branchEpoch, reason } = payload;
  if (
    !branchingSupported() ||
    !isCurrent() ||
    (activeNodeId !== null && typeof activeNodeId !== "string") ||
    typeof branchEpoch !== "number" ||
    !Number.isSafeInteger(branchEpoch) ||
    branchEpoch < 0
  )
    return Promise.resolve();
  return observeBranchProjection(deps, sessionId, branchEpoch, {
    rollback: reason === "rewrite-rollback",
    requestId,
    // 动作流被替代后，已经观察到的 checkout 仍属于这次会话访问。
    isVisitCurrent: deps.sessionGenerationRef ? undefined : isCurrent,
  }).then(() => undefined);
}

export function acceptBranchCheckout(
  deps: BranchStoreDeps,
  sessionId: string,
  summary: SessionBranchSummary | undefined,
  epoch: number,
  view: unknown,
  isVisitCurrent: () => boolean,
): Promise<boolean> {
  return observeBranchProjection(deps, sessionId, epoch, {
    isVisitCurrent,
    response:
      summary &&
      pairedBranchView(summary, view) &&
      view.session.id === sessionId
        ? { ...summary, view }
        : undefined,
  });
}
