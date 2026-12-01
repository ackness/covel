import type { Context } from "hono";
import type { RpcApprovalGate } from "@covel/approval";
import type { BranchUnsettledWorkDetails } from "@covel/shared/branch";
import type { DataStore, SessionRecord, StoreTransaction } from "@covel/store";
import { SessionNotFoundError } from "@covel/store/session";
import { supportsVector } from "@covel/store/vector";
import { logRequestError } from "../../api-error.js";
import { withMemoryIngestLock } from "../../lib/memory-ingest-lock.js";
import { scheduleMemoryIngest } from "./commit-execution.js";
import { syncSessionRuntimes } from "./execution-context.js";
import { listRuntimeJobs, transitionRuntimeJob } from "./plugin-rpc/jobs.js";
import {
  appendRuntimeJobStatus,
  runtimeJobIncarnation,
} from "./plugin-rpc/runtime-job-worker.js";
import { sessionEventBus } from "./session/session-events.js";

const UNSETTLED_STATUSES = [
  "queued",
  "claimed",
  "running",
  "committing",
] as const;
export { BRANCH_UNSETTLED_WORK_CODE } from "@covel/shared/branch";
export const BRANCH_UNSETTLED_WORK_MESSAGE =
  "Resolve pending approvals and background jobs before switching branches";

export async function readSessionAfterCheckout(
  store: Pick<DataStore, "getSession">,
  sessionId: string,
): Promise<SessionRecord> {
  const session = await store.getSession(sessionId);
  if (!session) throw new SessionNotFoundError(sessionId);
  return session;
}

export async function inspectBranchUnsettledWork(
  store: Pick<DataStore, "queryPluginData">,
  sessionId: string,
  gate?: RpcApprovalGate,
  settlingPlugins?: readonly string[],
): Promise<BranchUnsettledWorkDetails> {
  const jobs = await listRuntimeJobs(store, {
    sessionId,
    statuses: UNSETTLED_STATUSES,
  });
  return {
    activeJobs: jobs
      .filter(
        (job) =>
          !(
            job.settle === "before-next-execution" &&
            settlingPlugins?.includes(job.pluginId)
          ),
      )
      .map(({ jobId, pluginId, runtimeId, status }) => ({
        jobId,
        pluginId,
        runtimeId,
        status: status === "queued" ? "queued" : "running",
      })),
    pendingApprovals: gate?.listAllPendingForSession(sessionId).length ?? 0,
  };
}

export function hasUnsettledBranchWork(
  details: BranchUnsettledWorkDetails,
): boolean {
  return details.activeJobs.length > 0 || details.pendingApprovals > 0;
}

/** 使用空批次 CAS 锁定会话行，与不持有会话执行锁的作业状态写入串行化。 */
export async function lockBranchJobWrites(
  tx: StoreTransaction,
  sessionId: string,
): Promise<void> {
  await tx.compareAndSetPluginDataBatch(sessionId, "", []);
}

/** Cancel durable work atomically with the checkout or active-subtree deletion. */
export async function cancelBranchJobs(
  tx: StoreTransaction,
  sessionId: string,
) {
  await lockBranchJobWrites(tx, sessionId);
  const jobs = await listRuntimeJobs(tx, {
    sessionId,
    statuses: UNSETTLED_STATUSES,
  });
  const cancelled = [];
  for (const job of jobs) {
    const result = await transitionRuntimeJob(tx, {
      ...job,
      from: UNSETTLED_STATUSES,
      to: "cancelled",
      reason: "cancelled-by-branch-switch",
    });
    if (result) cancelled.push(result);
  }
  return cancelled;
}

export async function finishBranchDiscard(
  c: Context,
  sessionId: string,
  cancelled: Awaited<ReturnType<typeof cancelBranchJobs>>,
): Promise<void> {
  c.get("rpcApprovalGate")?.discardPendingForSession?.(sessionId);
  const bus = c.get("eventBus");
  for (const job of cancelled) {
    const expectedSessionIncarnation = runtimeJobIncarnation(job.payload);
    if (expectedSessionIncarnation) {
      c.get("runtimeJobCredentials")?.discard({
        jobId: job.jobId,
        sessionId,
        expectedSessionIncarnation,
      });
    }
    if (bus) {
      await appendRuntimeJobStatus(c.get("store"), bus, job).catch((error) =>
        logRequestError(
          c,
          "[branches] cancelled job status could not be published",
          error,
        ),
      );
    }
  }
}

export function emitBranchUpdated(
  c: Context,
  session: SessionRecord,
  reason: "rename" | "delete",
): void {
  const bus = c.get("eventBus");
  if (!bus) return;
  sessionEventBus(bus, session).emit({
    id: crypto.randomUUID(),
    type: "event",
    topic: "session",
    sessionId: session.id,
    timestamp: new Date().toISOString(),
    payload: {
      _subTopic: "session",
      _subType: "branch.updated",
      sessionId: session.id,
      activeNodeId: session.activeNodeId ?? null,
      branchEpoch: session.branchEpoch ?? 0,
      reason,
    },
  });
}

/** Synchronize process-local services before publishing a completed checkout. */
export async function syncBranchCheckout(
  c: Context,
  session: SessionRecord,
  previousActiveNodeId: string | null,
  reason?: "rewrite-rollback",
): Promise<void> {
  const { id: sessionId, activeNodeId, branchEpoch } = session;
  const registry = c.get("pluginRegistry");
  if (registry) syncSessionRuntimes(registry, sessionId, session.activePlugins);
  c.get("uiSlots")?.invalidateSession(sessionId);
  const store = c.get("store");
  const memory = c.get("memorySystem");
  if (memory && supportsVector(store)) {
    try {
      await withMemoryIngestLock(c, sessionId, async () => {
        const target = await store.resolveSessionVectorTarget(sessionId);
        const reset = await store.resetSessionVectorIndex({
          sessionId,
          expectedSessionCreatedAt: session.createdAt,
          expectedModelRegistryId: session.embeddingModelId ?? null,
          target,
        });
        if (!reset)
          throw new Error("Memory index lock changed during checkout");
      });
      scheduleMemoryIngest(memory, sessionId);
    } catch (error) {
      logRequestError(c, "[branches] memory index could not be reset", error);
    }
  }
  const bus = c.get("eventBus");
  if (!bus) return;
  sessionEventBus(bus, session).emit({
    id: crypto.randomUUID(),
    type: "event",
    topic: "session",
    sessionId,
    timestamp: new Date().toISOString(),
    payload: {
      _subTopic: "session",
      _subType: "branch.switched",
      sessionId,
      activeNodeId: activeNodeId ?? null,
      previousActiveNodeId,
      ...(reason ? { reason } : {}),
      branchEpoch: branchEpoch ?? 0,
    },
  });
}
