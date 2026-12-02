import { listRuntimeJobs } from "../plugin-rpc/jobs.js";
import { parseStagedRuntimeJobPayload } from "../plugin-rpc/runtime-job-worker.js";
import type {
  ActionRequest,
  RuntimeManifest,
  RuntimeResult,
  RuntimeRetryScope,
  TurnInput,
} from "@covel/shared";
import type { DataStore } from "@covel/store";
import { ActionRejectedError } from "./action-rejection.js";
import {
  capturePresentationRecovery,
  deliveredEventOf,
  resolveActiveBranchTurnIds,
} from "@covel/runtime";

type RuntimeRetryAction = Extract<
  ActionRequest,
  {
    type: "retry_runtime" | "retry_failed_runtimes";
  }
>;

type RetryTargets = NonNullable<
  NonNullable<TurnInput["manualTrigger"]>["retryTargets"]
>;

export interface RuntimeRetryPlan {
  readonly presentationJobs?: readonly import("@covel/shared").DeferredRuntimeJob[];
  readonly presentationSnapshots?: readonly import("@covel/shared").PresentationSnapshot[];
  readonly scope?: RuntimeRetryScope;
  readonly seedResults: readonly RuntimeResult[];
  readonly sourceRuntimeIds: readonly string[];
  readonly targets?: RetryTargets;
}

/** Called under the session lock, before any execution or preparation writes. */
export async function prepareRuntimeRetry(
  store: DataStore,
  sessionId: string,
  action: RuntimeRetryAction,
  activeRuntimes: readonly RuntimeManifest[],
): Promise<RuntimeRetryPlan> {
  const runtimeIds =
    action.type === "retry_runtime"
      ? [action.payload.runtimeId]
      : action.payload.runtimeIds;
  const requestedSource = action.payload.retryFromTurnId;
  const lineage = await resolveActiveBranchTurnIds(store, sessionId);
  let source: Awaited<ReturnType<DataStore["queryTurnResults"]>>[number] | undefined;
  if (requestedSource) {
    if (!lineage || lineage.turnIds.has(requestedSource)) {
      [source] = await store.queryTurnResults(sessionId, {
        turnId: requestedSource,
        limit: 1,
      });
    }
  } else {
    const options = {
      origins: ["player"],
      commitStatus: "committed",
      newestFirst: true,
      limit: 1,
    } as const;
    if (!lineage) {
      [source] = await store.queryTurnResults(sessionId, options);
    } else {
      for (const turnId of lineage.orderedTurnIds) {
        [source] = await store.queryTurnResults(sessionId, { ...options, turnId });
        if (source) break;
      }
    }
  }
  if (!source) {
    // Preserve unseeded manual calls only when no explicit source was supplied.
    if (action.type === "retry_runtime" && !requestedSource)
      return { seedResults: [], sourceRuntimeIds: [] };
    throw new ActionRejectedError(
      "The retry source turn was not found on the active branch.",
      "retry_source_not_found",
    );
  }
  if (source.commitStatus !== "committed") {
    throw new ActionRejectedError(
      "The retry source turn has not committed. Recover the original action first.",
      "retry_source_not_committed",
    );
  }
  if (
    runtimeIds.some(
      (id) => !activeRuntimes.some((runtime) => runtime.name === id),
    )
  ) {
    throw new ActionRejectedError(
      "A retry target is no longer active in this session.",
      "retry_target_not_active",
    );
  }
  const sinceSource = await store.queryTurnResults(sessionId, {
    since: source.createdAt,
    commitStatus: "committed",
  });
  const rows = lineage
    ? sinceSource.filter((row) => lineage.turnIds.has(row.turnId))
    : sinceSource;
  if (
    requestedSource &&
    rows
      .slice(rows.findIndex((row) => row.id === source.id) + 1)
      .some(
        (row) =>
          row.turnId !== source.turnId &&
          (row.origin === "player" || row.origin === "continuation"),
      )
  ) {
    throw new ActionRejectedError(
      "The story has advanced beyond this retry source. Refresh the task statuses before retrying.",
      "retry_source_stale",
    );
  }
  const sourceResults = Array.isArray(source.runtimeResults)
    ? (source.runtimeResults as RuntimeResult[])
    : [];
  const results = new Map(
    sourceResults.map((result) => [result.runtimeId, result]),
  );
  // The public source is always the original committed turn, never an attempt
  // whose partial products could omit successful siblings and the story.
  if (requestedSource && source.retryScope) {
    throw new ActionRejectedError(
      "Use the original source turn when retrying failed runtimes.",
      "retry_source_not_original",
    );
  }
  // Attempts are oldest-first. Only a committed recovery the host admitted
  // can supersede source state: a successful runtime whose transaction rolled
  // back is not healed, and a plugin RPC or job that names the source ran
  // without the source's event and write services, so it neither ends nor
  // renews the failure. A committed success is final: its writes and
  // operations landed, so no later failure can make the target retriable
  // again and pay twice.
  for (const row of rows) {
    const scope = row.retryScope;
    if (
      row.commitStatus !== "committed" ||
      scope?.sourceTurnId !== source.turnId ||
      scope.recovery !== true
    )
      continue;
    for (const result of (Array.isArray(row.runtimeResults)
      ? row.runtimeResults
      : []) as RuntimeResult[]) {
      const current = results.get(result.runtimeId);
      if (
        scope.runtimeIds.includes(result.runtimeId) &&
        current !== undefined &&
        (result.status === "success" ||
          (result.status === "failed" && current.status !== "success"))
      ) {
        results.set(result.runtimeId, result);
      }
    }
  }
  const latestPresentationJobs = new Map<
    string,
    Awaited<ReturnType<typeof listRuntimeJobs>>[number]
  >();
  for (const job of await listRuntimeJobs(store, { sessionId })) {
    if (
      runtimeIds.includes(job.runtimeId) &&
      job.origin.sourceTurnId === source.turnId
    )
      latestPresentationJobs.set(job.runtimeId, job);
  }
  const presentationJobs = [...latestPresentationJobs.values()]
    .filter(
      (job) =>
        ["failed", "timed_out", "cancelled", "orphaned"].includes(job.status) &&
        activeRuntimes.some(
          (runtime) => runtime.name === job.runtimeId && runtime.presentation,
        ),
    )
    .flatMap((job) => {
      const payload = parseStagedRuntimeJobPayload(job.payload);
      return payload?.descriptor.presentation?.committed
        ? [payload.descriptor]
        : [];
    });
  if (
    requestedSource &&
    runtimeIds.some(
      (id) =>
        results.get(id)?.status !== "failed" &&
        !presentationJobs.some((job) => job.runtimeId === id),
    )
  ) {
    throw new ActionRejectedError(
      "A retry target is no longer failed. Refresh the task statuses before retrying.",
      "retry_target_not_failed",
    );
  }
  const presentationSnapshots: import("@covel/shared").PresentationSnapshot[] =
    [];
  for (const runtime of activeRuntimes) {
    const failed = results.get(runtime.name);
    // Only the original failed selector can supply recovery provenance.
    const original = sourceResults.find(
      (result) => result.runtimeId === runtime.name,
    );
    if (
      !runtime.presentation ||
      !runtimeIds.includes(runtime.name) ||
      failed?.status !== "failed" ||
      !original
    )
      continue;
    const snapshot = await capturePresentationRecovery(
      store,
      sessionId,
      runtime,
      original,
      activeRuntimes,
    );
    if (snapshot) presentationSnapshots.push(snapshot);
  }
  return {
    presentationSnapshots,
    presentationJobs,
    targets: retryTargets(runtimeIds, results, sourceResults, activeRuntimes),
    sourceRuntimeIds: [
      ...new Set([
        ...results.keys(),
        ...presentationJobs.map((job) => job.runtimeId),
      ]),
    ],
    scope: {
      sourceTurnId: source.turnId,
      runtimeIds,
      sourceCommitted: true,
      sourceFailedRuntimeIds: [
        ...new Set(
          [...results.values()]
            .filter((result) => result.status === "failed")
            .map((result) => result.runtimeId)
            .concat(presentationJobs.map((job) => job.runtimeId)),
        ),
      ].sort(),
    },
    seedResults: [...results.values()].filter(
      (result) =>
        (result.status === "success" ||
          (result.status === "skipped" && result.output?.skip === true)) &&
        !runtimeIds.includes(result.runtimeId),
    ),
  };
}

/**
 * What each target may do in this retry: stage write-service operations only
 * while its recovered state is still failed, and receive the event the source
 * turn delivered to it. The event is read from the target's own result in the
 * original source row, never from a later attempt that ran without it, and
 * comes from the producer that result names, only when that producer
 * succeeded; otherwise the target gets none.
 */
function retryTargets(
  runtimeIds: readonly string[],
  results: ReadonlyMap<string, RuntimeResult>,
  sourceResults: readonly RuntimeResult[],
  activeRuntimes: readonly RuntimeManifest[],
): RetryTargets {
  return Object.fromEntries(
    runtimeIds.map((runtimeId) => {
      const trigger = sourceResults.find(
        (result) => result.runtimeId === runtimeId,
      )?.trigger;
      const subscribed = activeRuntimes.find(
        (runtime) => runtime.name === runtimeId,
      )?.trigger;
      const producer =
        trigger &&
        subscribed?.type === "event" &&
        subscribed.topic === trigger.topic
          ? sourceResults.find((r) => r.runId === trigger.producerRunId)
          : undefined;
      const data =
        trigger && producer
          ? deliveredEventOf(producer, trigger.topic)
          : undefined;
      return [
        runtimeId,
        {
          sourceFailed: results.get(runtimeId)?.status === "failed",
          ...(trigger && data ? { triggerEvent: { ...trigger, data } } : {}),
        },
      ];
    }),
  );
}

/** Runtime success only changes the durable failure ledger after commit. */
export function settleRuntimeRetry(
  plan: RuntimeRetryPlan | undefined,
  results: readonly RuntimeResult[],
  committed: boolean,
): RuntimeRetryScope | undefined {
  const scope = plan?.scope;
  if (!scope?.sourceFailedRuntimeIds || !committed) return scope;
  const failed = new Set(scope.sourceFailedRuntimeIds);
  for (const result of results) {
    if (
      !scope.runtimeIds.includes(result.runtimeId) ||
      !plan?.sourceRuntimeIds.includes(result.runtimeId)
    )
      continue;
    if (result.status === "success") failed.delete(result.runtimeId);
    else if (result.status === "failed") failed.add(result.runtimeId);
  }
  return { ...scope, sourceFailedRuntimeIds: [...failed].sort() };
}
