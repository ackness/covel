/**
 * Bootstrap stage 11: start background work once assembly has succeeded —
 * the startup suspension and trace sweeps, then the runtime-job worker.
 */

import type { EventBus } from "@covel/events";
import type { PluginRegistry } from "@covel/plugin-loader";
import {
  hasPendingBranchRewrite,
  maybeSweepOldTraces,
  recoverPendingBranchRewrite,
} from "@covel/runtime";
import type { DataStore, StoreBackend } from "@covel/store";
import type { SessionLock } from "../../../lib/session-lock.js";
import type { RuntimeJobWorker } from "../plugin-rpc/runtime-job-worker.js";
import { isActiveBranchRewrite } from "../session/session-guard.js";
import { sessionEventBus } from "../session/session-events.js";
import {
  maybeSweepExpiredSuspensions,
  suspensionExpirer,
} from "../suspension-sweep.js";

async function recoverInterruptedBranchRewrites(args: {
  readonly store: DataStore;
  readonly sessionLock: SessionLock;
  readonly eventBus: EventBus;
}): Promise<void> {
  const { store, sessionLock, eventBus } = args;
  const sessions = await store.listSessions();
  for (const session of sessions) {
    if (!hasPendingBranchRewrite(session) || isActiveBranchRewrite(session.id))
      continue;
    const previousActiveNodeId = session.activeNodeId ?? null;
    const recover = async () => {
      if (isActiveBranchRewrite(session.id)) return;
      const recovered = await recoverPendingBranchRewrite(store, session.id);
      if (!recovered) return;
      const latest = await store.getSession(session.id);
      if (!latest) return;
      sessionEventBus(eventBus, latest).emit({
        id: crypto.randomUUID(),
        type: "event",
        topic: "session",
        sessionId: latest.id,
        timestamp: new Date().toISOString(),
        payload: {
          _subTopic: "session",
          _subType: "branch.switched",
          sessionId: latest.id,
          activeNodeId: latest.activeNodeId ?? null,
          previousActiveNodeId,
          reason: "rewrite-rollback",
          branchEpoch: latest.branchEpoch ?? 0,
        },
      });
    };
    try {
      if (sessionLock.tryWithLock) {
        await sessionLock.tryWithLock(session.id, recover);
      } else {
        await sessionLock.withLock(session.id, recover);
      }
    } catch {
      console.warn(
        `[branch-rewrite-recovery] startup recovery failed for ${session.id}`,
      );
    }
  }
}

/**
 * Returns the startup scans. They remain non-blocking for readiness, but
 * belong to the host's drain boundary: it awaits them before closing storage.
 */
export function startBootstrapMaintenance(args: {
  readonly storeBackend: StoreBackend;
  readonly store: DataStore;
  readonly registry: PluginRegistry;
  readonly sessionLock: SessionLock;
  readonly eventBus: EventBus;
  readonly runtimeJobWorker: RuntimeJobWorker;
}): Promise<void> {
  const { store, runtimeJobWorker } = args;
  const suspensionSweep = {
    store,
    expire: suspensionExpirer({
      store,
      pluginRegistry: args.registry,
      sessionLock: args.sessionLock,
      eventBus: args.eventBus,
      worker: runtimeJobWorker,
    }),
  };
  const startupMaintenance = recoverInterruptedBranchRewrites({
    store,
    sessionLock: args.sessionLock,
    eventBus: args.eventBus,
  })
    .catch(() => {
      console.warn("[branch-rewrite-recovery] startup sweep failed");
    })
    .then(() =>
      maybeSweepExpiredSuspensions(suspensionSweep, {
        force: true,
        // Only PostgreSQL can have another server process with a live claim.
        ...(args.storeBackend === "pg" ? {} : { claimMaxAgeMs: 0 }),
      }),
    )
    .catch(() => {
      console.warn("[suspension-sweep] startup sweep failed");
    })
    .then(() => maybeSweepOldTraces(store, { force: true }))
    .then(() => undefined);
  runtimeJobWorker.wake();
  return startupMaintenance;
}
