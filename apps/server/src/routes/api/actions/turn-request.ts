/**
 * What every phase of a player turn reads: the request it belongs to and the
 * host services it uses.
 *
 * The route builds both once per request. The host is the only part of turn
 * orchestration that reads the Hono context, so a phase can be tested with a
 * fake host and a memory store instead of an HTTP request.
 */

import type { Context, ContextVariableMap } from "hono";
import type { EventBus } from "@covel/events";
import type { MemorySystem } from "@covel/memory";
import type { PluginRegistry } from "@covel/plugin-loader";
import type {
  HookPipeline,
  PluginExtensionHost,
  createInteractionSubmitter,
} from "@covel/runtime";
import type { TurnInput, ValidatedActionRequest } from "@covel/shared";
import type { DataStore, MediaStore, SessionRecord } from "@covel/store";
import { logRequestError } from "../../../api-error.js";
import { preflightFormApprovals } from "../plugin-rpc/form-approvals.js";
import type { QueuedRuntimeJob } from "../plugin-rpc/runtime-job-enqueue.js";
import type { JobCredentialHandoff } from "../plugin-rpc/runtime-job-credentials.js";
import {
  announceDeferredRuntimeJobs,
  announceQueuedRuntimeJobs,
  requestCredentialHandoff,
} from "../plugin-rpc/settled-request.js";
import { withSettledExecutionLock } from "../execution-context.js";
import { readLockedSession } from "../session/locked-mutation.js";
import {
  beginActiveBranchRewrite,
  endActiveBranchRewrite,
} from "../session/session-guard.js";
import { buildTurnExecutorDeps } from "../turn-execution-deps.js";
import { entryRejection } from "./action-rejection.js";
import type { ActionStream } from "./action-stream.js";
import { preflightActionApprovals } from "./approval-preflight.js";
import { retryPendingDimensionSettlements } from "./dimension-settlement-retry.js";
import { withAbortableLock } from "../plugin-rpc/settled-session-lock.js";
import {
  assertActionBranchActive,
  assertLockedActionBranch,
  branchChanged,
  checkoutActionBranch,
  isBranchAction,
  restoreActionBranch,
  syncActionBranch,
  type FrozenActionBranch,
} from "./branch-admission.js";
import type { RequestLedger } from "./request-ledger.js";

/** The request's host services. Each reads the Hono context when called. */
export interface TurnHost {
  /** Aborted when the server shuts down; closing the stream does not. */
  readonly workSignal: AbortSignal | undefined;
  /**
   * The session read under the lock. Refused (`ActionRejectedError`) unless
   * it is still the request's session incarnation, owned and active.
   */
  readLiveSession(
    expectedBranchEpoch: number,
    allowInactive?: boolean,
  ): Promise<SessionRecord>;
  /** The approvals the action needs, as a refusal response or none. */
  preflightActionApprovals(
    session: SessionRecord,
  ): Promise<Response | undefined>;
  /** The approvals a form answer's validator needs. */
  preflightFormApprovals(
    session: SessionRecord,
    answers: unknown,
  ): Promise<Response | undefined>;
  /** Refresh the session's character-tool overrides; absent in some tests. */
  readonly prepareToolsForSession: ContextVariableMap["prepareToolsForSession"];
  executorDeps(): ReturnType<typeof buildTurnExecutorDeps>;
  readonly hookPipeline: HookPipeline | undefined;
  readonly memorySystem: MemorySystem | undefined;
  readonly pluginExtensions: PluginExtensionHost | undefined;
  /**
   * The request's provider services, handed to the stage jobs its turns'
   * commits queue; the request withdraws them from jobs not left queued.
   */
  readonly credentials: JobCredentialHandoff;
  /** After the commit that queued them: publish and wake the worker. */
  announceDeferredJobs(
    queued: readonly QueuedRuntimeJob[],
    write: (payload: Record<string, unknown>) => Promise<void>,
  ): Promise<void>;
  announceQueuedJobs(queued: readonly QueuedRuntimeJob[]): void;
  /** Run under the session lock once earlier work settled; `stop` ends the wait. */
  withSettledLock<T>(run: () => Promise<T>, stop: AbortSignal): Promise<T>;
  /** 选择历史父节点，结算后在同一持锁范围内安装并清理临时投影。 */
  withBranchTurn<T>(
    run: (frozen?: FrozenActionBranch) => Promise<T>,
    stream: ActionStream,
    ledger: RequestLedger,
  ): Promise<T>;
  /** Run under the session lock without waiting for earlier work to settle. */
  withSessionLock<T>(run: () => Promise<T>): Promise<T>;
  retryPendingDimensionSettlements(signal: AbortSignal): Promise<void>;
  logRequestError(message: string, error: unknown): void;
}

/** One action request, fixed before its first turn and read by every phase. */
export interface ActionTurnRequest {
  readonly store: DataStore;
  readonly pluginRegistry: PluginRegistry;
  /** The session-scoped bus. */
  readonly eventBus: EventBus;
  readonly mediaStore: MediaStore | undefined;
  readonly body: ValidatedActionRequest;
  /** The session as read before the stream opened; the lock re-reads it. */
  readonly session: SessionRecord;
  /** The request's first turn. */
  readonly turnId: string;
  /** The player's settings from the request, before world defaults. */
  readonly playerSettings: TurnInput["userSettings"];
  readonly submitInteraction: ReturnType<typeof createInteractionSubmitter>;
  /**
   * The content locale is fixed when the session is created. A request
   * cannot change it: switching the UI language mid-session changes labels,
   * not the language the story is written in.
   */
  readonly locale: string;
  /** A `retry_runtime` or `retry_failed_runtimes` request. */
  readonly isRuntimeRetry: boolean;
  readonly host: TurnHost;
}

/** One turn the request runs: its own, the opening, or an advanced round. */
export interface TurnArgs {
  readonly turnId: string;
  readonly suppressPlayerMessage: boolean;
  readonly origin: "player" | "continuation";
  /** An auto-advanced round, started by the request instead of the player. */
  readonly generated?: boolean;
}

/**
 * What each phase of one turn takes. Phases share nothing else: what one
 * phase hands the next is its typed result, and what the request keeps
 * across turns lives in the stream and the ledger.
 */
export interface TurnPhase {
  readonly request: ActionTurnRequest;
  readonly stream: ActionStream;
  readonly ledger: RequestLedger;
  readonly turn: TurnArgs;
  readonly frozenBranch?: FrozenActionBranch;
}

/** The turn did not start; the request reports why through the ledger. */
export interface TurnStopped {
  readonly stopped: true;
}

/** The request's host services for its turns, read from `c`. */
export function createTurnHost(
  c: Context,
  request: {
    readonly store: DataStore;
    readonly body: ValidatedActionRequest;
    readonly session: SessionRecord;
    readonly playerSettings: TurnInput["userSettings"];
    readonly prepareToolsForSession: ContextVariableMap["prepareToolsForSession"];
  },
): TurnHost {
  const { store, body, session } = request;
  const sessionId = body.sessionId;
  const readLiveSession = async (
    expectedBranchEpoch: number,
    allowInactive = false,
  ) => {
    c.get("requestWork")?.signal.throwIfAborted();
    const live = await readLockedSession({
      c,
      store,
      sessionId,
      expectedSession: session,
      allowedStatuses: "any",
    });
    if (live instanceof Response) throw await entryRejection(live);
    if ((live.branchEpoch ?? 0) !== expectedBranchEpoch) throw branchChanged();
    if (!allowInactive) assertActionBranchActive(live);
    return live;
  };
  const retryDimensions = (
    selected: SessionRecord,
    signal: AbortSignal,
    requireSelectedNode = false,
  ) =>
    retryPendingDimensionSettlements(c, {
      session: selected,
      playerSettings: request.playerSettings,
      signal,
      async readCurrentSession() {
        const live = await readLiveSession(selected.branchEpoch ?? 0);
        if (requireSelectedNode && live.activeNodeId !== selected.activeNodeId)
          throw branchChanged();
        return live;
      },
    });
  return {
    get workSignal() {
      return c.get("requestWork")?.signal;
    },
    readLiveSession,
    preflightActionApprovals: (live) => preflightActionApprovals(c, live, body),
    preflightFormApprovals: (live, answers) =>
      preflightFormApprovals(c, live, answers),
    prepareToolsForSession: request.prepareToolsForSession,
    executorDeps: () => buildTurnExecutorDeps(c),
    get hookPipeline() {
      return c.get("hookPipeline");
    },
    get memorySystem() {
      return c.get("memorySystem");
    },
    get pluginExtensions() {
      return c.get("pluginExtensions");
    },
    credentials: requestCredentialHandoff(c),
    announceDeferredJobs: (queued, write) =>
      announceDeferredRuntimeJobs(c, queued, write),
    announceQueuedJobs: (queued) => announceQueuedRuntimeJobs(c, queued),
    withSettledLock: (run, stop) =>
      withSettledExecutionLock(c, sessionId, run, undefined, stop),
    async withBranchTurn(run, stream, ledger) {
      if (!isBranchAction(body))
        throw new Error("Missing historical branch target");
      const stop = ledger.control.signal;
      const { payload } = body;
      const selected = await withAbortableLock(
        c.get("sessionLock"),
        sessionId,
        stop,
        async () => {
          const live = await readLiveSession(ledger.branchEpoch, true);
          await assertLockedActionBranch(c, live, body);
          // 冻结起点不能在锁之间暴露；只提前选择可独立结算的真实父节点。
          if (
            payload.beforeNodeId !== undefined ||
            payload.branchFromNodeId === live.activeNodeId
          )
            return live;
          stop.throwIfAborted();
          const result = await checkoutActionBranch(c, sessionId, payload);
          ledger.branchEpoch = result.checkout.branchEpoch;
          stream.forwardBusEvents();
          try {
            return await syncActionBranch(
              c,
              sessionId,
              result,
              payload.discardUnsettled,
            );
          } finally {
            stream.stopForwarding();
          }
        },
      );
      if (payload.beforeNodeId === undefined)
        await retryDimensions(selected, stop, true);
      // 结算可能需要原始会话锁，不能在上方持锁时等待。
      let frozen: FrozenActionBranch | undefined;
      return withSettledExecutionLock(
        c,
        sessionId,
        () => run(frozen),
        undefined,
        stop,
        async (enterSnapshot) => {
          const live = await readLiveSession(ledger.branchEpoch, true);
          if (live.activeNodeId !== selected.activeNodeId)
            throw branchChanged();
          await assertLockedActionBranch(c, live, body);
          stop.throwIfAborted();
          if (payload.beforeNodeId === undefined) return enterSnapshot();
          beginActiveBranchRewrite(sessionId);
          try {
            const result = await checkoutActionBranch(c, sessionId, payload);
            const { checkout } = result;
            frozen = {
              activeNodeId: checkout.activeNodeId,
              branchEpoch: checkout.branchEpoch,
              writeSeq: checkout.writeSeq,
              parentTailDelta: checkout.parentTailDelta ?? null,
            };
            ledger.branchEpoch = checkout.branchEpoch;
            try {
              stream.forwardBusEvents();
              await syncActionBranch(
                c,
                sessionId,
                result,
                payload.discardUnsettled,
              );
              return await enterSnapshot();
            } finally {
              try {
                await restoreActionBranch(c, sessionId, frozen);
              } finally {
                stream.stopForwarding();
              }
            }
          } finally {
            endActiveBranchRewrite(sessionId);
          }
        },
      );
    },
    withSessionLock: (run) => c.get("sessionLock").withLock(sessionId, run),
    retryPendingDimensionSettlements: (signal) =>
      retryDimensions(session, signal),
    logRequestError: (message, error) => logRequestError(c, message, error),
  };
}
