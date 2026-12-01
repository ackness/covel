import { requestJobServices } from "./plugin-rpc/settled-request.js";
import { Hono } from "hono";

import { errorBody, listBody } from "../../api-error.js";
import { admitCommunityRoutePlugin } from "../../trust/plugin-admission.js";
import { hasServerCodeGrant } from "./approval-verdict.js";
import {
  createRuntimeJob,
  RuntimeJobSupersededError,
  listRuntimeJobs,
  transitionRuntimeJob,
  type RuntimeJobRecord,
} from "./plugin-rpc/jobs.js";
import {
  appendRuntimeJobStatus,
  makeRuntimeJobStatusRecord,
  parseActivatedRuntimeJobPayload,
  parseStagedRuntimeJobPayload,
  publishRuntimeJobStatusEvent,
  runtimeJobIncarnation,
  type ActivatedRuntimeJobPayload,
  type StagedRuntimeJobPayload,
} from "./plugin-rpc/runtime-job-worker.js";
import {
  resolveSessionParam,
  sessionApprovalScope,
  sessionIncarnationIdentity,
} from "./session/session-guard.js";
import type { RuntimeJobCredentialKey } from "./plugin-rpc/runtime-job-credentials.js";
import { publicRuntimeJob } from "./plugin-rpc/runtime-job-public.js";
import { readLockedSession } from "./session/locked-mutation.js";

export const runtimeJobRoutes = new Hono();

async function findJob(
  store: Parameters<typeof listRuntimeJobs>[0],
  sessionId: string,
  jobId: string,
): Promise<RuntimeJobRecord | undefined> {
  return (await listRuntimeJobs(store, { sessionId })).find(
    (job) => job.jobId === jobId,
  );
}

/**
 * Rebind a terminal job's frozen input to the live session for a new attempt.
 * A retry is a new execution: staged jobs get a new descriptor id, activated
 * jobs a new turn id.
 */
function retryPayload(
  prior: unknown,
  jobId: string,
  live: Pick<
    StagedRuntimeJobPayload,
    | "expectedSessionIncarnation"
    | "expectedBranchEpoch"
    | "expectedApprovalScope"
    | "locale"
    | "runtimeModelOverrides"
  >,
): StagedRuntimeJobPayload | ActivatedRuntimeJobPayload | undefined {
  const staged = parseStagedRuntimeJobPayload(prior);
  if (staged) {
    const { runtimeModelOverrides: _prior, ...stable } = staged;
    return { ...stable, ...live, descriptor: { ...staged.descriptor, jobId } };
  }
  const activated = parseActivatedRuntimeJobPayload(prior);
  if (!activated) return undefined;
  const { runtimeModelOverrides: _prior, ...stable } = activated;
  return { ...stable, ...live, turnId: crypto.randomUUID() };
}

runtimeJobRoutes.get("/:id/runtime-jobs", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const jobs = await listRuntimeJobs(c.get("store"), {
    sessionId: guard.session.id,
  });
  return c.json(listBody(jobs.map(publicRuntimeJob)));
});

runtimeJobRoutes.post("/:id/runtime-jobs/:jobId/cancel", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const sessionId = guard.session.id;
  const jobId = c.req.param("jobId");
  const eventBus = c.get("eventBus");
  const changed = await c.get("sessionLock").withLock(sessionId, async () => {
    const live = await readLockedSession({
      c,
      store: c.get("store"),
      sessionId,
      expectedSession: guard.session,
      allowedStatuses: "any",
    });
    if (live instanceof Response) return live;
    const job = await findJob(c.get("store"), sessionId, jobId);
    if (!job) return undefined;
    const cancelled = await transitionRuntimeJob(c.get("store"), {
      sessionId,
      pluginId: job.pluginId,
      jobId,
      from: ["queued", "claimed", "running"],
      to: "cancelled",
      reason: "cancelled-by-user",
    });
    if (cancelled)
      await appendRuntimeJobStatus(c.get("store"), eventBus, cancelled);
    return cancelled;
  });
  if (changed instanceof Response) return changed;
  if (!changed) {
    return c.json(
      errorBody("Runtime job was not found or can no longer be cancelled", {
        code: "runtime_job_not_cancellable",
      }),
      409,
    );
  }
  const cancelledIncarnation = runtimeJobIncarnation(changed.payload);
  if (cancelledIncarnation)
    c.get("runtimeJobCredentials")?.discard({
      jobId,
      sessionId,
      expectedSessionIncarnation: cancelledIncarnation,
    });
  return c.json(publicRuntimeJob(changed));
});

runtimeJobRoutes.post("/:id/runtime-jobs/:jobId/retry", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  if (guard.session.status !== "active") {
    return c.json(
      errorBody(`Session is ${guard.session.status}; retry refused`, {
        code: "session_not_active",
      }),
      409,
    );
  }
  const sessionId = guard.session.id;
  const sourceJobId = c.req.param("jobId");
  const eventBus = c.get("eventBus");
  let retryCredentialKey: RuntimeJobCredentialKey | undefined;
  const created = await c
    .get("sessionLock")
    .withLock(sessionId, async () => {
      const live = await readLockedSession({
        c,
        store: c.get("store"),
        sessionId,
        expectedSession: guard.session,
        allowedStatuses: ["active"],
      });
      if (live instanceof Response) return live;
      const source = await findJob(c.get("store"), sessionId, sourceJobId);
      if (
        !source ||
        !["failed", "timed_out", "cancelled", "stale", "orphaned"].includes(
          source.status,
        )
      ) {
        return undefined;
      }
      if (!live.activePlugins.includes(source.pluginId)) {
        return c.json(
          errorBody(
            `Plugin "${source.pluginId}" is no longer active in this session`,
            { code: "plugin_not_active" },
          ),
          409,
        );
      }
      const liveApprovalScope = sessionApprovalScope(live, source.pluginId);
      const parsedPrior =
        parseStagedRuntimeJobPayload(source.payload) ??
        parseActivatedRuntimeJobPayload(source.payload);
      if (!parsedPrior) return undefined;

      // A job frozen on another branch epoch cannot replay onto the active
      // branch: its inputs were captured against state the checkout replaced.
      if (parsedPrior.expectedBranchEpoch !== (live.branchEpoch ?? 0)) {
        return c.json(
          errorBody(
            "Runtime job belongs to a different branch epoch and cannot be retried on the current branch",
            { code: "runtime_job_branch_mismatch" },
          ),
          409,
        );
      }

      const pluginRegistry = c.get("pluginRegistry");
      if (pluginRegistry) {
        const entry = pluginRegistry.get(source.pluginId);
        if (!entry) return undefined;
        const admission = await admitCommunityRoutePlugin(
          c,
          source.pluginId,
          entry.source,
        );
        if (!admission.ok) return admission.response;
        if (admission.trust.requiresApproval && !admission.declarative) {
          const gate = c.get("rpcApprovalGate");
          if (
            !gate ||
            !hasServerCodeGrant(gate, live, source.pluginId) ||
            !gate.hasGrant(
              sessionId,
              source.pluginId,
              `runtime:${source.runtimeId}`,
              liveApprovalScope,
            )
          ) {
            return c.json(
              errorBody(
                `Runtime "${source.runtimeId}" requires current approval before retry`,
                { code: "approval_required" },
              ),
              409,
            );
          }
        }
      } else if (
        source.status === "stale" &&
        parsedPrior.expectedApprovalScope !== liveApprovalScope
      ) {
        return c.json(
          errorBody(
            "Runtime job approval scope changed; re-authorize before retry",
            { code: "approval_scope_changed" },
          ),
          409,
        );
      }

      const jobId = crypto.randomUUID();
      const payload = retryPayload(source.payload, jobId, {
        expectedSessionIncarnation: sessionIncarnationIdentity(live),
        expectedBranchEpoch: live.branchEpoch ?? 0,
        expectedApprovalScope: liveApprovalScope,
        locale: live.locale,
        ...(live.runtimeModelOverrides
          ? { runtimeModelOverrides: live.runtimeModelOverrides }
          : {}),
      });
      if (!payload) return undefined;
      let queuedStatus:
        ReturnType<typeof makeRuntimeJobStatusRecord> | undefined;
      const job = await c.get("store").withTransaction(async (tx) => {
        const queued = await createRuntimeJob(tx, {
          jobId,
          sessionId,
          pluginId: source.pluginId,
          runtimeId: source.runtimeId,
          origin: source.origin,
          payload,
          ...(source.settle
            ? {
                settle: source.settle,
                maxSettleWaitMs: source.maxSettleWaitMs,
                retryOfJobId: source.jobId,
              }
            : {}),
          ...(source.maxQueueMs !== undefined
            ? { maxQueueMs: source.maxQueueMs }
            : {}),
          ...(source.maxExecutionMs !== undefined
            ? { maxExecutionMs: source.maxExecutionMs }
            : {}),
        });
        queuedStatus = makeRuntimeJobStatusRecord(queued, 0);
        if (!(await tx.appendJobStatus(queuedStatus))) {
          throw new Error(
            `could not append retry status for runtime job ${jobId}`,
          );
        }
        retryCredentialKey = {
          jobId,
          sessionId,
          expectedSessionIncarnation: payload.expectedSessionIncarnation,
        };
        const services = requestJobServices(c);
        if (services)
          c.get("runtimeJobCredentials")?.register(
            retryCredentialKey,
            services,
            source.maxQueueMs,
          );
        return queued;
      });
      return { job, status: queuedStatus! };
    })
    .catch((error: unknown) => {
      if (retryCredentialKey)
        c.get("runtimeJobCredentials")?.discard(retryCredentialKey);
      if (error instanceof RuntimeJobSupersededError) return undefined;
      throw error;
    });
  if (created instanceof Response) return created;
  if (!created) {
    return c.json(
      errorBody("Runtime job was not found or is not retryable", {
        code: "runtime_job_not_retryable",
      }),
      409,
    );
  }
  publishRuntimeJobStatusEvent(
    eventBus,
    created.status,
    runtimeJobIncarnation(created.job.payload) ?? "",
  );
  c.get("runtimeJobWorker")?.wake(created.job.sessionId);
  return c.json(publicRuntimeJob(created.job), 202);
});
