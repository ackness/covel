import {
  branchingSupported,
  loadInitialBranches,
  observeBranchProjection,
} from "./branch-projection.js";
import { projectStoryOperationFailures } from "@covel/shared";
import type { MutableRef } from "./runtime-refs.js";
import * as api from "@/services/api";
import type { DataService, SessionWorkspace } from "@/services/data-service.js";
import { ignoreError } from "@/lib/ignore-error.js";
import { setActiveSession as setActivePluginDataSession } from "@/stores/plugin-data-store.js";
import type { SessionSnapshot, SnapshotMessage } from "@covel/shared";
import { reconcileExecutionSteps } from "./snapshot-execution-steps.js";
import { refreshSessionActionKinds } from "./action-kinds-refresh.js";
import { refreshSessionResource } from "./session-resource-reads.js";
import {
  enrichGameStateFromSnapshot,
  publishSessionGameState,
  publishSessionViewMetadata,
} from "./game-state.js";
import type {
  ExecutionStep,
  SessionDispatch,
  SessionState,
  StreamMessage,
} from "./types.js";
import { submittedBlocksFromServer } from "./submitted-interactions.js";

interface RestoreSessionOptions {
  ds: DataService;
  workspace: SessionWorkspace;
  dispatch: SessionDispatch;
  sessionIdRef: MutableRef<string | null>;
  sessionGenerationRef: MutableRef<number>;
  stateRef?: MutableRef<SessionState>;
  worlds: readonly api.WorldSummary[];
  session: api.SessionRecord;
}

export function toStreamMessages(
  messages: readonly (api.MessageRecord | SnapshotMessage)[],
): StreamMessage[] {
  return messages.map((message) => ({
    id: message.id,
    role: message.role as "system" | "user" | "assistant",
    content: message.content,
    timestamp: message.createdAt,
    turnId: message.turnId,
    runtimeId: message.runtimeId,
    kind: message.kind,
    ...(message.block
      ? { block: message.block as Record<string, unknown> }
      : {}),
    ...(message.segments ? { segments: message.segments } : {}),
    ...(message.actions ? { actions: message.actions } : {}),
    ...projectStoryOperationFailures(message),
  }));
}

/** Marks the blocks the server holds an answer for as submitted. */
export function publishSubmittedInteractions(
  dispatch: SessionDispatch,
  snapshot: Pick<SessionSnapshot, "messages" | "submittedInteractions">,
): void {
  for (const { blockId, values } of submittedBlocksFromServer(
    snapshot.messages.map((message) => ({
      id: message.id,
      turnId: message.turnId,
      block: message.block as Record<string, unknown> | undefined,
    })),
    snapshot.submittedInteractions,
  )) {
    // The server stores an answer with the start of its follow-up turn, so
    // every stored answer is final: the turn's state comes from the execution
    // status, never from sending the form again.
    dispatch({ type: "SUBMIT_BLOCK", blockId, values });
  }
}

async function restoreServerSnapshot(
  ds: DataService,
  sessionId: string,
  dispatch: SessionDispatch,
  localSteps: readonly ExecutionStep[],
  isCurrent: () => boolean,
  projectedEpoch: number | undefined,
): Promise<boolean> {
  try {
    let applied = false;
    let hasBoundWorld = false;
    await refreshSessionResource(
      dispatch,
      ["game-state", sessionId, "restore"],
      {
        isCurrent,
        read: () => api.getSessionView(sessionId),
        apply: (snapshot) => {
          if (
            projectedEpoch !== undefined &&
            snapshot.session.branchEpoch !== projectedEpoch
          )
            return;
          dispatch({
            type: "MERGE_RECOVERED_MESSAGES",
            messages: toStreamMessages(snapshot.messages),
          });
          // The server's record of what was answered is the truth; it goes in
          // after the browser's own cache and replaces its values.
          publishSubmittedInteractions(dispatch, snapshot);
          // snapshot.messages holds only the latest window; keep messagesCursor for
          // loading older history (`null` / `undefined` disables upward loading).
          dispatch({
            type: "SET_OLDER_MESSAGES_CURSOR",
            cursor: snapshot.messagesCursor ?? null,
          });
          // The subscription replays from this point, or reads again when its
          // stream opened after the view was read.
          dispatch({
            type: "SET_INITIAL_EVENT_CURSOR",
            cursor: snapshot.eventCursor ?? null,
          });

          publishSessionGameState(
            dispatch,
            sessionId,
            enrichGameStateFromSnapshot(snapshot),
          );
          publishSessionViewMetadata(dispatch, sessionId, snapshot);
          hasBoundWorld = snapshot.boundWorld !== undefined;

          dispatch({
            type: "LOAD_EXECUTION_STEPS",
            steps: reconcileExecutionSteps(
              localSteps,
              snapshot.executionSteps,
              snapshot.execution,
            ),
          });
          dispatch({
            type: "SET_EXECUTION_RECOVERY",
            recovery: {
              sessionId,
              status: snapshot.execution ?? null,
              hydrating: false,
              checking: !snapshot.execution,
            },
          });

          if (projectedEpoch !== undefined)
            dispatch({
              type: "CONFIRM_BRANCH_PROJECTION",
              sessionId,
              branchEpoch: projectedEpoch,
            });
          applied = true;
        },
      },
    );
    if (applied && !hasBoundWorld && ds.getBoundWorld && isCurrent()) {
      const boundWorld = await ds.getBoundWorld(sessionId).catch(() => null);
      if (boundWorld && isCurrent()) {
        dispatch({
          type: "APPLY_SESSION_VIEW_METADATA",
          sessionId,
          worldRevisionId: boundWorld.worldRevisionId,
          boundWorld,
        });
      }
    }
    return applied;
  } catch {
    return false;
  }
}

async function restoreLocalFallback(
  ds: DataService,
  sessionId: string,
  dispatch: SessionDispatch,
): Promise<void> {
  const [messagesResult, boundWorldResult] = await Promise.allSettled([
    ds.listMessages(sessionId),
    ds.getBoundWorld ? ds.getBoundWorld(sessionId) : Promise.resolve(null),
  ]);

  if (messagesResult.status === "fulfilled") {
    dispatch({
      type: "MERGE_RECOVERED_MESSAGES",
      messages: toStreamMessages(messagesResult.value),
    });
    // Local fallback restores full history via ds.listMessages; no older page to load.
    dispatch({ type: "SET_OLDER_MESSAGES_CURSOR", cursor: null });
  }
  if (boundWorldResult.status === "fulfilled" && boundWorldResult.value) {
    dispatch({
      type: "APPLY_SESSION_VIEW_METADATA",
      sessionId,
      worldRevisionId: boundWorldResult.value.worldRevisionId,
      boundWorld: boundWorldResult.value,
    });
  }
}

async function restoreSubmittedBlocks(
  ds: DataService,
  session: api.SessionRecord,
  dispatch: SessionDispatch,
): Promise<void> {
  try {
    const { ids: blockIds, values: blockValues } = await ds.loadSubmittedBlocks(
      session.id,
      session,
    );
    for (const blockId of blockIds) {
      dispatch({
        type: "SUBMIT_BLOCK",
        blockId,
        values: blockValues[blockId],
      });
    }
  } catch {
    // Submitted block persistence is best-effort browser state.
  }
}

function toExecutionStep(raw: Record<string, unknown>): ExecutionStep {
  const control = raw.durableJobStatus;
  const durableJobStatus =
    control &&
    typeof control === "object" &&
    !Array.isArray(control) &&
    "state" in control &&
    typeof control.state === "string"
      ? {
          state: control.state,
          ...("sequence" in control && typeof control.sequence === "number"
            ? { sequence: control.sequence }
            : {}),
        }
      : undefined;
  return {
    runtimeId: (raw.runtimeId as string) ?? "unknown",
    ...(typeof raw.runId === "string" && raw.runId ? { runId: raw.runId } : {}),
    ...(raw.resumed === true ? { resumed: true } : {}),
    ...(typeof raw.resumeSourceRunId === "string" && raw.resumeSourceRunId
      ? { resumeSourceRunId: raw.resumeSourceRunId }
      : {}),
    pluginId: (raw.pluginId as string) ?? "",
    status: raw.status as ExecutionStep["status"],
    reasoning: Array.isArray(raw.reasoning)
      ? (raw.reasoning as ExecutionStep["reasoning"])
      : undefined,
    toolName: typeof raw.toolName === "string" ? raw.toolName : undefined,
    abortReason:
      typeof raw.abortReason === "string" ? raw.abortReason : undefined,
    label: raw.label as string | undefined,
    detail: raw.detail as string | undefined,
    durationMs: raw.durationMs as number | undefined,
    turnId: raw.turnId as string | undefined,
    sourceTurnId:
      typeof raw.sourceTurnId === "string" ? raw.sourceTurnId : undefined,
    ...(raw.sourceCommitted === true ? { sourceCommitted: true } : {}),
    ...(Array.isArray(raw.sourceFailedRuntimeIds) &&
    raw.sourceFailedRuntimeIds.every((id) => typeof id === "string")
      ? { sourceFailedRuntimeIds: raw.sourceFailedRuntimeIds as string[] }
      : {}),
    attemptStatus: ["pending", "committed", "failed", "interrupted"].includes(
      String(raw.attemptStatus),
    )
      ? (raw.attemptStatus as ExecutionStep["attemptStatus"])
      : undefined,
    turnStartedAt:
      typeof raw.turnStartedAt === "string" ? raw.turnStartedAt : undefined,
    startedAt: raw.startedAt as string | undefined,
    jobId: raw.jobId as string | undefined,
    backgroundTurnId:
      typeof raw.backgroundTurnId === "string"
        ? raw.backgroundTurnId
        : undefined,
    detached: raw.detached === true,
    jobState: raw.jobState as string | undefined,
    durableJobStatus,
    progress: raw.progress as number | undefined,
  };
}

async function restorePersistedExecutionSteps(
  ds: DataService,
  session: api.SessionRecord,
): Promise<ExecutionStep[]> {
  try {
    const raw = (await ds.loadExecutionSteps(session.id, session)) as Array<
      Record<string, unknown>
    >;
    return raw.map(toExecutionStep);
  } catch {
    return [];
  }
}

function refreshSessionSideData(
  sessionId: string,
  dispatch: SessionDispatch,
  isCurrent: () => boolean,
): void {
  void refreshSessionResource(dispatch, ["plugins", sessionId], {
    isCurrent,
    read: () => api.listSessionPlugins(sessionId),
    apply: (res) =>
      dispatch({
        type: "LOAD_SESSION_PLUGINS",
        plugins: [...res.items],
        commands: [...res.commands],
        unavailable: res.unavailable,
      }),
  }).catch(ignoreError("list session plugins on restore"));

  void refreshSessionActionKinds(dispatch, sessionId, isCurrent);

  void refreshSessionResource(dispatch, ["suspensions", sessionId], {
    isCurrent,
    read: () => api.listSuspensions(sessionId),
    apply: (suspensions) => dispatch({ type: "SET_SUSPENSIONS", suspensions }),
  }).catch(ignoreError("list suspensions on restore"));
}

export async function restoreSessionState({
  ds,
  workspace,
  dispatch,
  sessionIdRef,
  sessionGenerationRef,
  stateRef,
  worlds,
  session,
}: RestoreSessionOptions): Promise<void> {
  const generation = ++sessionGenerationRef.current;
  const targetSessionId = session.id;
  const isCurrent = (): boolean =>
    generation === sessionGenerationRef.current &&
    sessionIdRef.current === targetSessionId;
  const dispatchCurrent: SessionDispatch = (action) => {
    if (isCurrent()) dispatch(action);
  };
  // Retain the recovery target while hydration is pending, without publishing
  // an executable session. A new visit invalidates all pending restore work.
  sessionIdRef.current = targetSessionId;
  dispatch({ type: "RESET_SESSION" });
  dispatch({
    type: "SET_EXECUTION_RECOVERY",
    recovery: {
      sessionId: session.id,
      status: null,
      hydrating: true,
      checking: true,
    },
  });
  setActivePluginDataSession(null);

  const world = worlds.find((candidate) => candidate.id === session.worldId);
  if (world) {
    dispatch({ type: "SET_WORLD", world });
  }

  // Browser-private sessions only become executable after their durable
  // checkpoint has rebuilt the ephemeral server workspace. Publishing the
  // session first starts snapshot/plugin/SSE effects against an empty
  // MemoryStore after every server restart, producing a burst of expected
  // 404s and a transient broken UI. Remote mode implements this as a no-op.
  try {
    await workspace.hydrate(targetSessionId);
  } catch (error) {
    if (!isCurrent()) return;
    dispatch({
      type: "SET_EXECUTION_RECOVERY",
      recovery: {
        sessionId: targetSessionId,
        status: null,
        hydrating: false,
        checking: false,
        stalled: true,
        error: error instanceof Error ? error.message : String(error),
      },
    });
    setActivePluginDataSession(null);
    dispatch({
      type: "SET_EXECUTION_ERROR",
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  if (!isCurrent()) return;

  sessionIdRef.current = targetSessionId;
  setActivePluginDataSession(targetSessionId);
  const serverSession = await api.getSession(session.id).catch(() => session);
  const freshSession =
    !serverSession.worldRevisionId && session.worldRevisionId
      ? { ...serverSession, worldRevisionId: session.worldRevisionId }
      : serverSession;
  if (!isCurrent()) return;
  const projectedEpoch =
    stateRef && branchingSupported()
      ? (freshSession.branchEpoch ?? 0)
      : undefined;
  dispatch({ type: "SET_SESSION", session: freshSession });
  if (projectedEpoch !== undefined)
    dispatch({
      type: "MARK_BRANCH_PROJECTION_PENDING",
      sessionId: targetSessionId,
      branchEpoch: projectedEpoch,
    });

  const localSteps = await restorePersistedExecutionSteps(ds, freshSession);
  if (!isCurrent()) return;
  // The browser's own cache first: the server's record replaces it below.
  await restoreSubmittedBlocks(ds, freshSession, dispatchCurrent);
  if (!isCurrent()) return;
  const snapshotLoaded = await restoreServerSnapshot(
    ds,
    session.id,
    dispatch,
    localSteps,
    isCurrent,
    projectedEpoch,
  );
  if (!isCurrent()) return;

  if (!snapshotLoaded && projectedEpoch !== undefined && stateRef) {
    void observeBranchProjection(
      { dispatch, sessionIdRef, sessionGenerationRef, stateRef },
      session.id,
      projectedEpoch,
      { isVisitCurrent: isCurrent, announce: false },
    );
  } else if (!snapshotLoaded) {
    await restoreLocalFallback(ds, session.id, dispatchCurrent);
    if (!isCurrent()) return;
    dispatch({ type: "LOAD_EXECUTION_STEPS", steps: localSteps });
    dispatch({
      type: "SET_EXECUTION_RECOVERY",
      recovery: {
        sessionId: session.id,
        status: null,
        hydrating: false,
        checking: true,
      },
    });
  }

  refreshSessionSideData(session.id, dispatch, isCurrent);
  void loadInitialBranches(dispatch, session.id, isCurrent);
}
