import { sessionEventBus } from "../session/session-events.js";
import type { Context } from "hono";
import {
  createWorldModelView,
  pendingDimensionSettlements,
} from "@covel/runtime";
import { pluginRuntimeManifests } from "@covel/plugin-loader";
import {
  sessionWorldContextV1,
  type RuntimeResult,
  type TurnInput,
} from "@covel/shared";
import type { SessionRecord } from "@covel/store";
import {
  loadExecutionUserSettings,
  syncSessionRuntimes,
} from "../execution-context.js";
import { refuseFollowUps } from "../commit-envelope.js";
import { resolveMediaImageFlow } from "../media-image-flow.js";
import { withSettledSessionLock } from "../plugin-rpc/settled-request.js";
import { createPluginRpcRuntimeTurnRunner } from "../plugin-rpc/runtime-turn.js";
import { sessionApprovalScope } from "../session/session-guard.js";
import { runnablePluginIds } from "../session/plugins.js";
import { loadSessionPluginSettings } from "../session/hook-scope.js";
import { buildTurnExecutorDeps } from "../turn-execution-deps.js";
import { ActionRejectedError } from "./action-rejection.js";
import { runtimeRunsWithoutPrompt } from "./approval-preflight.js";

/**
 * Settle what an earlier turn left unsettled, before the next turn starts.
 *
 * A narrative whose dimension settlement failed (the tracker timed out, its
 * update was refused) keeps a pending receipt, and the executor refuses to
 * narrate again until it is resolved. Most such failures are transient, so
 * the host first runs the same recovery the pending-settlement notice offers:
 * the provider's tracker for the source turn, seeded with that turn's
 * recorded results. The turn then starts as usual and is refused only when
 * the receipt is still pending.
 *
 * 补偿失败时让回执保持待结算；属于旧路线的请求直接拒绝。
 */
export async function retryPendingDimensionSettlements(
  c: Context,
  args: {
    readonly session: SessionRecord;
    /** The player's settings from the request, before world defaults. */
    readonly playerSettings: TurnInput["userSettings"];
    /** The player stopping the action stops this retry too. */
    readonly signal?: AbortSignal;
    /** 调用者持有会话锁；拒绝不再属于准入路线的请求。 */
    readonly readCurrentSession: () => Promise<SessionRecord>;
  },
): Promise<void> {
  const { signal, readCurrentSession } = args;
  const sessionId = args.session.id;
  if (args.session.status !== "active" || args.session.phase !== "playing")
    return;
  const store = c.get("store");
  const pluginRegistry = c.get("pluginRegistry");
  try {
    const withCurrentLock: NonNullable<
      Parameters<typeof createPluginRpcRuntimeTurnRunner>[0]["withSettledLock"]
    > = (fn, waitBudget) =>
      withSettledSessionLock(
        c,
        sessionId,
        async () => {
          await readCurrentSession();
          return fn();
        },
        waitBudget,
        signal,
      );
    const { session, activeRuntimes, pending } = await withSettledSessionLock(
      c,
      sessionId,
      async () => {
        const session = await readCurrentSession();
        const activeRuntimes = syncSessionRuntimes(
          pluginRegistry,
          sessionId,
          session.activePlugins,
        );
        return {
          session,
          activeRuntimes,
          pending: await pendingDimensionSettlements({
            store,
            sessionId,
            runtimes: activeRuntimes,
          }),
        };
      },
      undefined,
      signal,
    );
    if (!pending || pending.receipts.length === 0) return;
    const { providerPluginId } = pending;
    const extensionHost = c.get("pluginExtensions");
    if (!extensionHost) return;
    const runnable = runnablePluginIds(session.activePlugins, pluginRegistry);
    const context = await extensionHost
      .createExecution({
        sessionId,
        locale: session.locale,
        settings: await loadSessionPluginSettings({
          store,
          pluginRegistry,
          session,
          userSettings: args.playerSettings,
        }),
        signal: c.req.raw.signal,
        runtimeIdentities: [...pluginRegistry.getAll()].flatMap(
          ([pluginId, entry]) =>
            runnable.includes(pluginId)
              ? pluginRuntimeManifests(entry).map((parsed) => parsed.manifest)
              : [],
        ),
        world: await createWorldModelView(store, sessionId),
        readPluginData: (pluginId, namespace) =>
          store.listPluginData(sessionId, pluginId, namespace),
      })
      .run(sessionWorldContextV1, {});
    const trackerRuntimeId = context?.dimensionRecovery?.trackerRuntimeId;
    if (
      !trackerRuntimeId ||
      context.dimensionProviderPluginId !== providerPluginId
    )
      return;
    // The retry needs the grants a manual run of the tracker needs. When the
    // player still has to give one, the notice asks; this run must not go
    // around it.
    if (
      !(await runtimeRunsWithoutPrompt(
        c,
        session,
        providerPluginId,
        trackerRuntimeId,
      ))
    )
      return;

    const eventBus = c.get("eventBus");
    const sessionLock = c.get("sessionLock");
    const hookPipeline = c.get("hookPipeline");
    const runner = createPluginRpcRuntimeTurnRunner({
      memorySystem: c.get("memorySystem"),
      resolveImageFlowRuntimeIds: async (settings) =>
        (
          await resolveMediaImageFlow({
            store,
            host: c.get("pluginExtensions"),
            pluginRegistry,
            sessionId,
            settings,
          })
        )?.assetRuntimeIds,
      withSettledLock: withCurrentLock,
      withSnapshot: (fn, beforeCapture) => {
        const snapshot = c.get("withPluginSnapshot");
        if (snapshot) return snapshot(sessionId, fn, beforeCapture);
        // 同步补偿的 runner 此时已由 withCurrentLock 持有会话锁。
        return Promise.resolve(beforeCapture?.()).then(fn);
      },
      pluginRegistry,
      store,
      eventBus: sessionEventBus(eventBus, session),
      sessionLock,
      sessionId,
      session,
      activeRuntimes,
      approvalScopes: new Map(
        activeRuntimes.map((runtime) => [
          runtime.pluginId,
          sessionApprovalScope(session, runtime.pluginId),
        ]),
      ),
      deps: buildTurnExecutorDeps(c),
      ...(hookPipeline ? { hookPipeline } : {}),
    });

    const userSettings = await loadExecutionUserSettings(
      store,
      session,
      args.playerSettings,
    );
    for (const receipt of pending.receipts) {
      if (signal?.aborted) return;
      const [source] = await store.queryTurnResults(sessionId, {
        turnId: receipt.sourceTurnId,
        limit: 1,
      });
      // A source that never committed has no results to settle against.
      if (source?.commitStatus !== "committed") continue;
      const summary = await runner.runManualTurn({
        turnId: crypto.randomUUID(),
        runtimeId: trackerRuntimeId,
        retrySeedResults: (Array.isArray(source.runtimeResults)
          ? source.runtimeResults
          : []) as RuntimeResult[],
        sourceTurnId: receipt.sourceTurnId,
        ...(signal ? { executionSignal: signal } : {}),
        ...(userSettings ? { userSettings } : {}),
        // A retry from its source turn is a scoped recovery: it detaches no
        // runtime and fans out no event, so it derives no follow-up work.
        followUps: refuseFollowUps,
      });
      const failed = summary.runtimeResults.find(
        (result) => result.status === "failed",
      );
      console.warn(
        `[dimension-settlement] retried turn ${receipt.source.turnNumber} of session ${sessionId} before the next turn: ` +
          (failed
            ? `failed (${failed.error ?? "runtime failed"})`
            : summary.commit.committed
              ? "done"
              : "not committed"),
      );
    }
  } catch (error) {
    if (error instanceof ActionRejectedError) throw error;
    // Stopped by the player: the receipt stays as it was, nothing to report.
    if (signal?.aborted) return;
    console.warn(
      `[dimension-settlement] automatic retry in session ${sessionId} failed: ` +
        (error instanceof Error
          ? (error.stack ?? error.message)
          : String(error)),
    );
  }
}
