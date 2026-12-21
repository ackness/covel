import { extractPluginMessageTurnId } from "@covel/shared/plugin-runtime";
import { executionProgressStep } from "./execution-progress.js";
import { reduceOutputDrafts } from "./output-drafts.js";
import { appendReasoningStep } from "./reasoning.js";
import type { AssetGenerateView } from "@covel/shared";
import {
  encodePageCursor,
  projectStoryOperationFailures,
  executionMayBeRunning,
  summarizeWorld,
} from "@covel/shared";
import {
  enrichGameStateFromSnapshot,
  mergeGameStateForReplacement,
  snapshotWorldRevisionId,
  upsertGameStateCharacter,
  mergeCommittedDimensions,
} from "./game-state.js";
import {
  buildDurableRuntimeJobExecutionStep,
  foldBackgroundExecutionSteps,
  findExecutionStepIndex,
  mergeExecutionStep,
} from "./execution-steps.js";
import {
  applyPluginMessageSurface,
  refreshPluginMessageSurfaces,
} from "./plugin-message-surface.js";
import {
  stoppedSubmissionOf,
  type StoppedSubmission,
} from "./composer-actions.js";
import { mergeRecoveredMessages } from "./recovered-messages.js";
import { settleExecutionAttempt } from "./execution-attempts.js";
import { orderStoryBeforePluginMessages } from "./message-order.js";
import { reconcileExecutionSteps } from "./snapshot-execution-steps.js";
import { submittedBlocksFromServer } from "./submitted-interactions.js";
import { toStreamMessages } from "./restore-session.js";
import type {
  AssetProgressEvent,
  SessionAction,
  SessionState,
  StreamMessage,
} from "./types.js";

const EXEC_STEPS_MAX = 500;

function upsertExecutionStep(
  steps: SessionState["executionSteps"],
  step: SessionState["executionSteps"][number],
): SessionState["executionSteps"] {
  const idx = findExecutionStepIndex(steps, step);
  const next = [...steps];
  // A later transport/trace failure cannot undo a transaction already committed.
  const committed =
    step.turnId &&
    steps.some(
      (row) => row.turnId === step.turnId && row.attemptStatus === "committed",
    );
  const existing = idx >= 0 ? next[idx] : undefined;
  const updated = {
    ...mergeExecutionStep(existing, step),
    ...(committed ? { attemptStatus: "committed" as const } : {}),
    ...(existing?.attemptStatus === "committed" &&
    step.attemptStatus === "pending"
      ? { sourceFailedRuntimeIds: existing.sourceFailedRuntimeIds }
      : {}),
  };
  if (idx >= 0) next[idx] = updated;
  else next.push(updated);
  const folded = foldBackgroundExecutionSteps(next);
  return folded.length > EXEC_STEPS_MAX
    ? folded.slice(folded.length - EXEC_STEPS_MAX)
    : folded;
}

/**
 * In-memory chat window: live appends past this cap drop the OLDEST loaded
 * messages (a marathon tab otherwise grows without bound). Dropped rows stay
 * re-fetchable — the cap also advances `olderMessagesCursor` to the new window
 * edge, so the existing scroll-up path reloads them on demand. Configurable
 * via the `ui.chatMessageWindow` setting (wired in main.tsx).
 */
const MESSAGES_WINDOW_DEFAULT = 2000;
const MESSAGES_WINDOW_MIN = 200;
let messagesWindowCap = MESSAGES_WINDOW_DEFAULT;

export function configureMessagesWindowCap(cap: number): void {
  messagesWindowCap =
    Number.isFinite(cap) && cap >= MESSAGES_WINDOW_MIN
      ? Math.floor(cap)
      : MESSAGES_WINDOW_DEFAULT;
}

/**
 * Cap a grown `messages` array. Only live-append paths call this —
 * PREPEND_MESSAGES (the user explicitly loading history) never caps.
 */
function capLiveMessages(
  state: SessionState,
  messages: StreamMessage[],
): Pick<SessionState, "messages"> & Partial<SessionState> {
  messages = orderStoryBeforePluginMessages(messages);
  if (messages.length <= messagesWindowCap) return { messages };
  const dropCount = messages.length - messagesWindowCap;
  const dropped = messages.slice(0, dropCount);
  const kept = messages.slice(dropCount);
  const edge = kept.find(
    (message) => !message.requestId && message.kind !== "plugin-message",
  );
  // Retain an authoritative anchor until a durable message can bound paging.
  if (!edge) return { messages };
  const keptTurns = new Set(kept.map((message) => message.turnId));
  const removedTurns = new Set(
    dropped
      .map((message) => message.turnId)
      .filter((turnId) => turnId && !keptTurns.has(turnId)),
  );
  const assetsByTurn = new Map(state.assetsByTurn);
  const assetProgressByTurn = new Map(state.assetProgressByTurn);
  for (const turnId of removedTurns) {
    if (!turnId) continue;
    assetsByTurn.delete(turnId);
    assetProgressByTurn.delete(turnId);
  }
  const keptIds = new Set(kept.map((message) => message.id));
  const removedIds = new Set(
    dropped.map((message) => message.id).filter((id) => !keptIds.has(id)),
  );
  let nextSubmittedBlockIds: Set<string> | undefined;
  let nextSubmittedBlockValues:
    Record<string, Record<string, unknown>> | undefined;
  for (const id of removedIds) {
    if (state.submittedBlockIds.has(id)) {
      nextSubmittedBlockIds ??= new Set(state.submittedBlockIds);
      nextSubmittedBlockIds.delete(id);
    }
    if (Object.hasOwn(state.submittedBlockValues, id)) {
      nextSubmittedBlockValues ??= { ...state.submittedBlockValues };
      delete nextSubmittedBlockValues[id];
    }
  }
  let pluginMessageData = state.pluginMessageData;
  if (removedTurns.size > 0) {
    let dataChanged = false;
    for (const [pluginId, bucket] of Object.entries(state.pluginMessageData)) {
      if (!bucket || typeof bucket !== "object") continue;
      if (
        typeof bucket.__turnId === "string" &&
        removedTurns.has(bucket.__turnId)
      ) {
        if (!dataChanged) {
          pluginMessageData = { ...pluginMessageData };
          dataChanged = true;
        }
        delete pluginMessageData[pluginId];
        continue;
      }
      let nextBucket: Record<string, unknown> | undefined;
      for (const [key, value] of Object.entries(bucket)) {
        if (removedTurns.has(extractPluginMessageTurnId(key, value))) {
          nextBucket ??= { ...bucket };
          delete nextBucket[key];
        }
      }
      if (nextBucket) {
        if (!dataChanged) {
          pluginMessageData = { ...pluginMessageData };
          dataChanged = true;
        }
        if (Object.keys(nextBucket).length === 0) {
          delete pluginMessageData[pluginId];
        } else {
          pluginMessageData[pluginId] = nextBucket;
        }
      }
    }
  }
  return {
    messages: kept,
    assetsByTurn,
    assetProgressByTurn,
    ...(nextSubmittedBlockIds
      ? { submittedBlockIds: nextSubmittedBlockIds }
      : {}),
    ...(nextSubmittedBlockValues
      ? { submittedBlockValues: nextSubmittedBlockValues }
      : {}),
    ...(pluginMessageData !== state.pluginMessageData
      ? { pluginMessageData }
      : {}),
    // Only server timestamps can bound server history.
    olderMessagesCursor: encodePageCursor({
      createdAt: edge.timestamp,
      id: edge.id,
    }),
  };
}

export const initialState: SessionState = {
  presets: [],
  plugins: [],
  pluginLoadErrors: [],
  worlds: [],
  llmConfig: null,
  booted: false,
  bootError: null,
  world: null,
  boundWorld: null,
  session: null,
  messages: [],
  restoredInput: null,
  olderMessagesCursor: null,
  initialEventCursor: null,
  worldSessions: [],
  executing: false,
  executionError: null,
  executionSteps: [],
  executionRecovery: null,
  advance: null,
  actionGeneration: 0,
  gameState: {},
  pluginMessageData: {},
  submittedBlockIds: new Set<string>(),
  submittedBlockValues: {},
  sessionPlugins: [],
  sessionCommands: [],
  sessionCommandsLoaded: false,
  sessionActionKinds: null,
  unavailableSessionPlugins: [],
  worldDataNotices: [],
  messageUiSpecs: [],
  segmentUiSpecs: [],
  pendingInteractionDrafts: [],
  outputDrafts: [],
  suspensions: [],
  assetsByTurn: new Map<string, readonly AssetGenerateView[]>(),
  assetProgressByTurn: new Map<string, readonly AssetProgressEvent[]>(),
  branchTree: null,
  projectedBranchEpoch: null,
  pendingBranchEpoch: null,
  branchSwitching: false,
  branchAnnouncement: null,
};

/**
 * Per-session slices cleared on both RESET_SESSION and RESET_TO_WORLD_SELECT.
 * Safe to share module-wide: the reducer only ever replaces these collections
 * with fresh copies, never mutates them in place.
 */
const SESSION_RESET: Partial<SessionState> = {
  boundWorld: null,
  session: null,
  messages: [],
  restoredInput: null,
  olderMessagesCursor: null,
  initialEventCursor: null,
  gameState: {},
  pluginMessageData: {},
  executing: false,
  executionError: null,
  executionSteps: [],
  executionRecovery: null,
  advance: null,
  actionGeneration: 0,
  submittedBlockIds: new Set<string>(),
  submittedBlockValues: {},
  sessionPlugins: [],
  sessionCommands: [],
  sessionCommandsLoaded: false,
  sessionActionKinds: null,
  unavailableSessionPlugins: [],
  worldDataNotices: [],
  messageUiSpecs: [],
  segmentUiSpecs: [],
  pendingInteractionDrafts: [],
  outputDrafts: [],
  suspensions: [],
  assetsByTurn: new Map<string, readonly AssetGenerateView[]>(),
  assetProgressByTurn: new Map<string, readonly AssetProgressEvent[]>(),
  branchTree: null,
  projectedBranchEpoch: null,
  pendingBranchEpoch: null,
  branchSwitching: false,
  branchAnnouncement: null,
};

// A session restored before the world catalog has loaded finds no world in
// it. Whichever of the two arrives second supplies the session's world.
function sessionWorld(
  world: SessionState["world"],
  session: SessionState["session"],
  worlds: SessionState["worlds"],
): SessionState["world"] {
  if (!session || world?.id === session.worldId) return world;
  return worlds.find((item) => item.id === session.worldId) ?? world;
}

export function reducer(
  state: SessionState,
  action: SessionAction,
): SessionState {
  switch (action.type) {
    case "SET_OPERATION_FAILURES": {
      if (state.session?.id !== action.sessionId) return state;
      const targets = new Map(
        action.messages.map((item) => [item.messageId, item.count]),
      );
      return {
        ...state,
        messages: state.messages.map((message) => {
          if (message.turnId !== action.turnId || !targets.has(message.id))
            return message;
          const notice = projectStoryOperationFailures({
            ...message,
            operationFailures: { count: targets.get(message.id) },
          });
          return notice.operationFailures ? { ...message, ...notice } : message;
        }),
      };
    }
    case "SET_ADVANCE": {
      const previous = state.advance,
        next = action.advance;
      if (next && next.phase !== "stopped" && !state.executing) return state;
      if (
        previous &&
        next &&
        previous.requestId === next.requestId &&
        (previous.phase === "stopped" ||
          previous.round > next.round ||
          (previous.round === next.round &&
            previous.phase === "running" &&
            next.phase === "waiting"))
      )
        return state;
      return { ...state, advance: next };
    }
    case "RESTORE_ACTION_DRAFT": {
      if (state.restoredInput?.requestId === action.requestId) return state;
      const { text, ...rest } = stoppedSubmissionOf(action.actions);
      return {
        ...state,
        restoredInput: { requestId: action.requestId, content: text, ...rest },
      };
    }
    case "SET_EXECUTION_RECOVERY":
      return {
        ...state,
        executionRecovery: action.recovery,
        ...(action.recovery?.status
          ? {
              advance:
                action.recovery.status.state === "unknown"
                  ? state.advance
                  : (action.recovery.status.advance ?? null),
            }
          : {}),
        ...(action.recovery
          ? {
              executing:
                action.recovery.hydrating ||
                action.recovery.checking ||
                executionMayBeRunning(action.recovery.status),
            }
          : {}),
      };
    case "OBSERVE_EXECUTION_STATUS": {
      const current = state.executionRecovery;
      if (current?.sessionId !== action.sessionId) return state;
      const { error: previousError, stalled: _stalled, ...rest } = current;
      const error =
        action.error ?? (current.hydrating ? previousError : undefined);
      const recovery = {
        ...rest,
        status: action.status ?? current.status,
        checking: !action.status && !action.stalled,
        ...(error ? { error } : {}),
        ...(action.stalled ? { stalled: true } : {}),
      };
      return {
        ...state,
        executionRecovery: recovery,
        ...(action.status
          ? {
              advance:
                action.status.state === "unknown"
                  ? state.advance
                  : (action.status.advance ?? null),
            }
          : {}),
        executing:
          recovery.hydrating ||
          recovery.checking ||
          executionMayBeRunning(recovery.status),
      };
    }
    case "BOOT_SUCCESS":
      return {
        ...state,
        booted: true,
        bootError: null,
        presets: action.presets,
        plugins: action.plugins,
        pluginLoadErrors: action.pluginLoadErrors,
        worlds: action.worlds,
        world: sessionWorld(state.world, state.session, action.worlds),
        llmConfig: action.llmConfig,
      };
    case "BOOT_ERROR":
      return { ...state, bootError: action.error };
    case "SET_WORLD":
      return { ...state, world: summarizeWorld(action.world) };
    case "ADD_WORLD": {
      // A caller may hold the full record; the store keeps the summary.
      const added = summarizeWorld(action.world);
      return {
        ...state,
        worlds: state.worlds.some((world) => world.id === added.id)
          ? state.worlds.map((world) => (world.id === added.id ? added : world))
          : [...state.worlds, added],
      };
    }
    case "SET_WORLDS":
      return {
        ...state,
        worlds: action.worlds,
        world: sessionWorld(state.world, state.session, action.worlds),
      };
    case "REMOVE_WORLD":
      return {
        ...state,
        worlds: state.worlds.filter((w) => w.id !== action.worldId),
      };
    case "UPDATE_WORLD": {
      const updated = summarizeWorld(action.world);
      return {
        ...state,
        worlds: state.worlds.map((w) => (w.id === updated.id ? updated : w)),
        world: state.world?.id === updated.id ? updated : state.world,
      };
    }
    case "SET_SESSION": {
      // Reset asset map whenever the session id changes so assets from a
      // previous session never bleed into the new one. Other per-session
      // slices (messages, executionSteps, …) ride on RESET_SESSION earlier
      // in the dispatch chain — assetsByTurn defends here too because the
      // view layer reads it eagerly on render.
      const sameSession = state.session?.id === action.session.id;
      const mergedSession =
        sameSession &&
        !action.session.worldRevisionId &&
        state.session?.worldRevisionId
          ? {
              ...action.session,
              worldRevisionId: state.session.worldRevisionId,
            }
          : action.session;
      return {
        ...state,
        session: mergedSession,
        ...(!sameSession
          ? {
              boundWorld: null,
              branchTree: null,
              // Pin the first published session. A later record refresh isn't
              // proof that the history displayed by this page has changed.
              projectedBranchEpoch: mergedSession.branchEpoch ?? null,
              pendingBranchEpoch: null,
              branchSwitching: false,
              branchAnnouncement: null,
            }
          : {}),
        world: sessionWorld(state.world, mergedSession, state.worlds),
        assetsByTurn: sameSession
          ? state.assetsByTurn
          : new Map<string, readonly AssetGenerateView[]>(),
        assetProgressByTurn: sameSession
          ? state.assetProgressByTurn
          : new Map<string, readonly AssetProgressEvent[]>(),
      };
    }
    case "APPLY_SESSION_VIEW_METADATA": {
      if (state.session?.id !== action.sessionId) return state;
      const nextWorldRevisionId =
        action.worldRevisionId ?? state.session.worldRevisionId;
      const sessionChanged =
        nextWorldRevisionId !== state.session.worldRevisionId;
      const nextBoundWorld =
        action.boundWorld !== undefined ? action.boundWorld : state.boundWorld;
      if (!sessionChanged && nextBoundWorld === state.boundWorld) return state;
      return {
        ...state,
        ...(sessionChanged
          ? {
              session: {
                ...state.session,
                worldRevisionId: nextWorldRevisionId,
              },
            }
          : {}),
        boundWorld: nextBoundWorld,
      };
    }
    case "SET_WORLD_SESSIONS":
      return { ...state, worldSessions: action.sessions };
    case "REMOVE_SESSION":
      return {
        ...state,
        worldSessions: state.worldSessions.filter(
          (s) => s.id !== action.sessionId,
        ),
      };
    case "ADD_MESSAGE": {
      const existingIdx = state.messages.findIndex(
        (m) => m.id === action.message.id,
      );
      if (existingIdx >= 0) {
        const next = [...state.messages];
        next[existingIdx] = { ...next[existingIdx], ...action.message };
        return { ...state, messages: orderStoryBeforePluginMessages(next) };
      }
      return {
        ...state,
        ...capLiveMessages(state, [...state.messages, action.message]),
      };
    }
    case "ADD_STEER_MESSAGE": {
      const beforeStory = state.messages.findIndex(
        (message) =>
          message.turnId === action.message.turnId &&
          message.role === "assistant",
      );
      const messages = [...state.messages];
      if (beforeStory < 0) messages.push(action.message);
      else messages.splice(beforeStory, 0, action.message);
      return { ...state, ...capLiveMessages(state, messages) };
    }
    case "COMPLETE_MESSAGE": {
      const index = state.messages.findIndex(
        (row) => row.id === action.message.id,
      );
      const saved = state.messages[index];
      const message: StreamMessage = {
        ...action.message,
        kind: "story",
        ...(!action.message.segments && saved?.segments
          ? { segments: saved.segments }
          : {}),
        ...(!action.message.operationFailures && saved
          ? projectStoryOperationFailures(saved)
          : {}),
      };
      if (index >= 0) {
        const messages = [...state.messages];
        messages[index] = message;
        return { ...state, messages: orderStoryBeforePluginMessages(messages) };
      }
      return {
        ...state,
        ...capLiveMessages(state, [...state.messages, message]),
      };
    }
    case "SET_EXECUTING":
      return {
        ...state,
        ...(action.value
          ? { actionGeneration: (state.actionGeneration ?? 0) + 1 }
          : {}),
        executing:
          action.value ||
          !!(
            state.executionRecovery &&
            (state.executionRecovery.hydrating ||
              state.executionRecovery.checking ||
              executionMayBeRunning(state.executionRecovery.status))
          ),
      };
    case "SET_EXECUTION_ERROR":
      if (
        action.turnId &&
        state.executionSteps.some(
          (step) =>
            step.turnId === action.turnId && step.attemptStatus === "committed",
        )
      )
        return state;
      return { ...state, executionError: action.error };
    case "MERGE_RECOVERED_MESSAGES": {
      const messages = mergeRecoveredMessages(state.messages, action.messages);
      return messages === state.messages ? state : { ...state, messages };
    }
    case "PREPEND_MESSAGES": {
      // Prepend older history without overwriting existing/local-echoed messages;
      // deduplicate by id.
      const existingIds = new Set(state.messages.map((m) => m.id));
      const older = action.messages.filter((m) => !existingIds.has(m.id));
      const messages = mergeRecoveredMessages(
        state.messages,
        action.messages.filter((m) => existingIds.has(m.id)),
      );
      if (older.length === 0) {
        // No new older messages: still reconcile matching IDs and advance the cursor.
        return { ...state, messages, olderMessagesCursor: action.cursor };
      }
      // `older` comes from `listMessagesPage(before = oldest cursor)`, already sorted
      // ascending by `(createdAt, id)` and strictly older than existing messages, so
      // prepend directly. Never re-sort by `timestamp`: local echoes use client wall
      // clock while server rows use authoritative `createdAt`, which would scramble
      // history order under clock skew (desktop has no NTP guarantee).
      return {
        ...state,
        messages: [...older, ...messages],
        olderMessagesCursor: action.cursor,
      };
    }
    case "SET_OLDER_MESSAGES_CURSOR":
      return { ...state, olderMessagesCursor: action.cursor };
    case "SET_INITIAL_EVENT_CURSOR":
      return { ...state, initialEventCursor: action.cursor };
    case "UPSERT_GAME_STATE_CHARACTER":
      return {
        ...state,
        gameState: upsertGameStateCharacter(state.gameState, action.character),
      };
    case "MERGE_COMMITTED_DIMENSIONS":
      return {
        ...state,
        gameState: mergeCommittedDimensions(state.gameState, action.payload),
      };
    case "SET_CHARACTER_SCHEMA":
      return {
        ...state,
        gameState: { ...state.gameState, characterSchema: action.schema },
      };
    case "SET_GAME_STATE":
      return {
        ...state,
        gameState: mergeGameStateForReplacement(state.gameState, action.state),
      };
    case "APPEND_REASONING": {
      const previous =
        state.executionSteps[
          findExecutionStepIndex(state.executionSteps, action)
        ];
      return {
        ...state,
        executionSteps: upsertExecutionStep(
          state.executionSteps,
          appendReasoningStep(previous, action),
        ),
      };
    }
    case "EXECUTION_PROGRESS": {
      const step = executionProgressStep(action.progress, state.executionSteps);
      return step
        ? {
            ...state,
            executionSteps: upsertExecutionStep(state.executionSteps, step),
          }
        : state;
    }
    case "UPSERT_EXECUTION_STEP": {
      // Upsert on (turnId, runtimeId, runId). Transitions running → completed/failed/
      // skipped / etc happen in place — missed runtime.completed no longer
      // leaves the chip spinning. New turn creates a new row; existing turn's
      // row is merged so we keep label/startedAt while overwriting status.
      return {
        ...state,
        executionSteps: upsertExecutionStep(state.executionSteps, action.step),
      };
    }
    case "LOAD_EXECUTION_STEPS": {
      // Recovery can start before live job events arrive or React updates refs.
      const observedJobs = new Map(
        state.executionSteps
          .filter((step) => step.durableJobStatus)
          .map((step) => [`${step.turnId}|${step.runtimeId}`, step]),
      );
      const recovered = action.steps.map((step) => {
        const key = `${step.turnId}|${step.runtimeId}`;
        const previous = observedJobs.get(key);
        observedJobs.delete(key);
        return previous ? mergeExecutionStep(previous, step) : step;
      });
      return refreshPluginMessageSurfaces({
        ...state,
        executionSteps: foldBackgroundExecutionSteps([
          ...recovered,
          ...observedJobs.values(),
        ]),
      });
    }
    case "SET_TURN_ATTEMPT_STATUS":
      return refreshPluginMessageSurfaces({
        ...state,
        executionSteps: settleExecutionAttempt(
          state.executionSteps,
          action.turnId,
          action.status,
          action.sourceFailedRuntimeIds,
          action.abortReason,
        ),
      });
    case "FINALIZE_HANGING_RUNTIMES": {
      // Backend runtimes whose LLM call hangs never emit runtime.completed —
      // the executor's timeoutMs is a loop guard, not an HTTP AbortSignal,
      // so /api/actions eventually returns (or is cancelled) while chips
      // remain "running" forever. When the action stream is known to have
      // ended, flip any still-running chip to "failed" so the UI stops
      // pretending work is in progress.
      const anyRunning = state.executionSteps.some(
        (s) =>
          (!action.turnId || s.turnId === action.turnId) &&
          !s.detached &&
          (s.status === "running" || s.status === "llm" || s.status === "tool"),
      );
      if (!anyRunning) return state;
      return {
        ...state,
        executionSteps: state.executionSteps.map((s) =>
          (!action.turnId || s.turnId === action.turnId) &&
          !s.detached &&
          (s.status === "running" || s.status === "llm" || s.status === "tool")
            ? { ...s, status: "failed", detail: s.detail ?? action.reason }
            : s,
        ),
      };
    }
    case "SET_SUSPENSIONS":
      return { ...state, suspensions: action.suspensions };
    case "ADD_SUSPENSION": {
      // Dedupe by id: the same event can arrive on both the /actions SSE
      // forward and the persistent /events/stream subscription (they share
      // the EventBus). Idempotent add keeps the panel state correct.
      if (state.suspensions.some((s) => s.id === action.suspension.id)) {
        return state;
      }
      // A runtime has one pending suspension: the server voided the older
      // one when it saved this one.
      return {
        ...state,
        suspensions: [
          ...state.suspensions.filter(
            (s) => s.runtimeId !== action.suspension.runtimeId,
          ),
          action.suspension,
        ],
      };
    }
    case "REMOVE_SUSPENSION":
      return {
        ...state,
        suspensions: state.suspensions.filter(
          (s) => s.id !== action.suspensionId,
        ),
      };
    case "SUBMIT_BLOCK":
      return {
        ...state,
        submittedBlockIds: new Set([
          ...state.submittedBlockIds,
          action.blockId,
        ]),
        submittedBlockValues: action.values
          ? { ...state.submittedBlockValues, [action.blockId]: action.values }
          : state.submittedBlockValues,
      };
    case "RESET_SESSION":
      return { ...state, ...SESSION_RESET };
    case "RESET_TO_WORLD_SELECT":
      return { ...state, ...SESSION_RESET, world: null, worldSessions: [] };
    case "LOAD_SESSION_PLUGINS":
      return {
        ...state,
        sessionPlugins: action.plugins,
        sessionCommands: action.commands ?? state.sessionCommands,
        sessionCommandsLoaded:
          state.sessionCommandsLoaded || action.commands !== undefined,
        unavailableSessionPlugins:
          action.unavailable ?? state.unavailableSessionPlugins,
      };
    case "SET_SESSION_ACTION_KINDS":
      if (action.catalogue === null && state.sessionActionKinds === null)
        return state;
      return { ...state, sessionActionKinds: action.catalogue };
    case "SET_SESSION_SEATS":
      return state.session
        ? {
            ...state,
            session: { ...state.session, seats: [...action.seats] },
          }
        : state;
    case "SET_WORLD_DATA_NOTICES":
      return { ...state, worldDataNotices: action.notices };
    case "TOGGLE_SESSION_PLUGIN": {
      const plugin = state.sessionPlugins.find(
        (item) => item.id === action.pluginId,
      );
      if (
        !plugin ||
        (plugin.active === action.active && !plugin.approvalRequired)
      )
        return state;
      return {
        ...state,
        sessionPlugins: state.sessionPlugins.map((p) =>
          p.id === action.pluginId
            ? { ...p, active: action.active, approvalRequired: false }
            : p,
        ),
      };
    }
    case "RESTORE_STOPPED_INPUT": {
      const input = state.messages.find(
        (message) =>
          message.role === "user" && message.requestId === action.requestId,
      );
      if (!input) return state;
      const stopped: StoppedSubmission = input.actions?.length
        ? stoppedSubmissionOf(input.actions)
        : { text: input.content };
      return {
        ...state,
        messages: state.messages.filter((message) => message !== input),
        restoredInput: {
          requestId: action.requestId,
          content: stopped.text,
          ...(stopped.kind ? { kind: stopped.kind } : {}),
          ...(stopped.fields ? { fields: stopped.fields } : {}),
          ...(stopped.drafts ? { drafts: stopped.drafts } : {}),
        },
      };
    }
    case "CLEAR_RESTORED_INPUT":
      return state.restoredInput?.requestId === action.requestId
        ? { ...state, restoredInput: null }
        : state;
    case "BACKFILL_TURN_ID": {
      const target = state.messages.find(
        (message) =>
          message.role === "user" &&
          !message.turnId &&
          message.requestId === action.requestId,
      );
      if (!target) return state;
      return {
        ...state,
        messages: state.messages.map((message) =>
          message === target ? { ...message, turnId: action.turnId } : message,
        ),
      };
    }
    case "REPLACE_PLUGIN_DATA":
    case "REPLACE_PLUGIN_DATA_FOR_PLUGIN":
    case "REPLACE_PLUGIN_DATA_NAMESPACE": {
      const replacements =
        action.type === "REPLACE_PLUGIN_DATA"
          ? action.pluginData
          : {
              [action.pluginId]:
                action.type === "REPLACE_PLUGIN_DATA_FOR_PLUGIN"
                  ? action.namespaces
                  : { [action.namespace]: action.data },
            };
      const messageReplacements = Object.fromEntries(
        Object.entries(replacements)
          .filter(([, namespaces]) => Object.hasOwn(namespaces, "message"))
          .map(([pluginId, namespaces]) => [pluginId, namespaces.message!]),
      );
      let pluginMessageData = state.pluginMessageData;
      if (action.type === "REPLACE_PLUGIN_DATA")
        pluginMessageData = messageReplacements;
      else if (action.type === "REPLACE_PLUGIN_DATA_FOR_PLUGIN") {
        pluginMessageData = { ...pluginMessageData };
        delete pluginMessageData[action.pluginId];
        pluginMessageData = { ...pluginMessageData, ...messageReplacements };
      } else if (action.namespace === "message")
        pluginMessageData = { ...pluginMessageData, ...messageReplacements };
      let nextState: SessionState =
        pluginMessageData === state.pluginMessageData
          ? state
          : { ...state, pluginMessageData };
      for (const [pluginId, namespaces] of Object.entries(replacements)) {
        for (const [jobId, value] of Object.entries(
          namespaces._runtime_jobs ?? {},
        )) {
          const step = buildDurableRuntimeJobExecutionStep(
            pluginId,
            jobId,
            value,
          );
          if (step) {
            nextState = {
              ...nextState,
              executionSteps: upsertExecutionStep(
                nextState.executionSteps,
                step,
              ),
            };
          }
        }
      }
      for (const entry of nextState.messageUiSpecs) {
        if (
          action.type === "REPLACE_PLUGIN_DATA" ||
          (entry.pluginId === action.pluginId &&
            (action.type !== "REPLACE_PLUGIN_DATA_NAMESPACE" ||
              action.namespace === "message"))
        ) {
          nextState = applyPluginMessageSurface(nextState, entry.pluginId);
        }
      }
      return nextState;
    }
    case "PLUGIN_DATA_CHANGED": {
      const { pluginId, changes } = action;
      const messageChanges = changes.filter(
        (change) => change.namespace === "message",
      );
      let nextState = state;
      if (messageChanges.length > 0) {
        const messageData = { ...state.pluginMessageData[pluginId] };
        for (const change of messageChanges) {
          if (change.operation === "delete") delete messageData[change.key];
          else
            Object.defineProperty(messageData, change.key, {
              value: change.value,
              writable: true,
              enumerable: true,
              configurable: true,
            });
        }
        nextState = {
          ...state,
          pluginMessageData: {
            ...state.pluginMessageData,
            [pluginId]: messageData,
          },
        };
      }
      for (const change of changes) {
        if (
          change.namespace !== "_runtime_jobs" ||
          change.operation === "delete"
        ) {
          continue;
        }
        const step = buildDurableRuntimeJobExecutionStep(
          pluginId,
          change.key,
          change.value,
        );
        if (step) {
          nextState = {
            ...nextState,
            executionSteps: upsertExecutionStep(nextState.executionSteps, step),
          };
        }
      }
      // If any change touched namespace="message", refresh the synthesized
      // plugin_message surface for this plugin so chat can render it via json-render.
      if (changes.some((c) => c.namespace === "message")) {
        return applyPluginMessageSurface(nextState, pluginId);
      }
      return nextState;
    }
    case "LOAD_MESSAGE_UI_SPECS":
      return { ...state, messageUiSpecs: action.specs };
    case "LOAD_SEGMENT_UI_SPECS":
      return { ...state, segmentUiSpecs: action.specs };
    case "UPSERT_PLUGIN_MESSAGE_SURFACE":
      return applyPluginMessageSurface(state, action.pluginId);
    case "UPSERT_DRAFT": {
      const { draft } = action;
      const filtered = state.pendingInteractionDrafts.filter(
        (d) =>
          d.id !== draft.id &&
          !(
            draft.selectionGroup &&
            d.turnId === draft.turnId &&
            d.selectionGroup === draft.selectionGroup
          ),
      );
      return { ...state, pendingInteractionDrafts: [...filtered, draft] };
    }
    case "REMOVE_DRAFT":
      return {
        ...state,
        pendingInteractionDrafts: state.pendingInteractionDrafts.filter(
          (d) => d.id !== action.draftId,
        ),
      };
    case "CLEAR_DRAFTS":
      return { ...state, pendingInteractionDrafts: [] };
    case "OUTPUT_DRAFT":
    case "OUTPUT_DRAFT_RETRACTED":
    case "CLEAR_OUTPUT_DRAFT":
    case "CLEAR_OUTPUT_DRAFTS": {
      const outputDrafts = reduceOutputDrafts(state.outputDrafts, action);
      return outputDrafts === state.outputDrafts
        ? state
        : { ...state, outputDrafts };
    }
    case "SET_BRANCH_TREE":
      if (state.session?.id !== action.sessionId) return state;
      if (
        state.branchTree &&
        action.summary.branchEpoch < state.branchTree.branchEpoch
      )
        return state;
      return { ...state, branchTree: action.summary };
    case "SET_BRANCH_SESSION_RECORD": {
      if (
        state.session?.id !== action.session.id ||
        state.projectedBranchEpoch !== action.branchEpoch ||
        action.session.completedPlayerTurns < state.session.completedPlayerTurns
      )
        return state;
      return { ...state, session: action.session };
    }
    case "SET_BRANCH_SWITCHING":
      return { ...state, branchSwitching: action.value };
    case "SET_BRANCH_ANNOUNCEMENT":
      return { ...state, branchAnnouncement: action.announcement };
    case "CONFIRM_BRANCH_PROJECTION":
      if (
        state.session?.id !== action.sessionId ||
        action.branchEpoch !== (state.projectedBranchEpoch ?? 0) ||
        action.branchEpoch !== state.pendingBranchEpoch
      )
        return state;
      return { ...state, pendingBranchEpoch: null, projectedBranchEpoch: action.branchEpoch };
    case "MARK_BRANCH_PROJECTION_PENDING":
      if (
        state.session?.id !== action.sessionId ||
        action.branchEpoch < (state.projectedBranchEpoch ?? -1) ||
        action.branchEpoch <= (state.pendingBranchEpoch ?? -1)
      )
        return state;
      return { ...state, pendingBranchEpoch: action.branchEpoch };
    case "REPLACE_SESSION_FOR_BRANCH": {
      if (state.session?.id !== action.sessionId) return state;
      const { snapshot, preserveRequestId } = action;
      if (snapshot.session.id !== action.sessionId) return state;
      if (
        action.summary.branchEpoch < (state.projectedBranchEpoch ?? -1) ||
        action.summary.branchEpoch < (state.pendingBranchEpoch ?? -1) ||
        snapshot.session.branchEpoch !== action.summary.branchEpoch
      )
        return state;
      const liveTurnId = preserveRequestId
        ? state.messages.find(
            (message) => message.requestId === preserveRequestId,
          )?.turnId
        : undefined;
      // Messages of the in-flight turn this checkout belongs to (or local
      // echoes awaiting one) ride over the view; everything else is replaced
      // wholesale so the abandoned route leaves no residue.
      const viewMessages = toStreamMessages(snapshot.messages);
      const viewIds = new Set(viewMessages.map((message) => message.id));
      const preserved = preserveRequestId
        ? state.messages.filter(
            (message) =>
              !viewIds.has(message.id) &&
              (message.requestId === preserveRequestId ||
                (liveTurnId && message.turnId === liveTurnId)),
          )
        : [];
      const messages = orderStoryBeforePluginMessages([
        ...viewMessages,
        ...preserved,
      ]);
      const submitted = submittedBlocksFromServer(
        snapshot.messages.map((message) => ({
          id: message.id,
          turnId: message.turnId,
          block: message.block as Record<string, unknown> | undefined,
        })),
        snapshot.submittedInteractions,
      );
      const visibleTurnIds = new Set(
        messages.map((message) => message.turnId).filter(Boolean),
      );
      const assetsByTurn = new Map(
        [...state.assetsByTurn].filter(
          ([turnId]) => turnId && visibleTurnIds.has(turnId),
        ),
      );
      const assetProgressByTurn = new Map(
        [...state.assetProgressByTurn].filter(
          ([turnId]) => turnId && visibleTurnIds.has(turnId),
        ),
      );
      const execution = snapshot.execution ?? null;
      const worldRevisionId =
        snapshotWorldRevisionId(snapshot) ?? state.session.worldRevisionId;
      return {
        ...state,
        messages,
        boundWorld: snapshot.boundWorld ?? state.boundWorld,
        session: {
          ...state.session,
          ...snapshot.session,
          worldId: snapshot.session.worldId ?? state.session.worldId,
          ...(worldRevisionId ? { worldRevisionId } : {}),
          locale: snapshot.session.locale ?? state.session.locale,
          activeNodeId: action.summary.activeNodeId,
          branchEpoch: action.summary.branchEpoch,
        },
        olderMessagesCursor: snapshot.messagesCursor ?? null,
        initialEventCursor: snapshot.eventCursor ?? null,
        submittedBlockIds: new Set(submitted.map((row) => row.blockId)),
        submittedBlockValues: Object.fromEntries(
          submitted.map((row) => [row.blockId, row.values]),
        ),
        pendingInteractionDrafts: [],
        messageUiSpecs: [],
        segmentUiSpecs: [],
        outputDrafts: preserveRequestId ? state.outputDrafts : [],
        executionError: preserveRequestId ? state.executionError : null,
        advance: preserveRequestId ? state.advance : null,
        executionSteps: reconcileExecutionSteps(
          liveTurnId
            ? state.executionSteps.filter((step) => step.turnId === liveTurnId)
            : [],
          snapshot.executionSteps,
          snapshot.execution,
        ),
        executionRecovery: preserveRequestId
          ? state.executionRecovery
          : {
              sessionId: action.sessionId,
              status: execution,
              hydrating: false,
              checking: false,
            },
        executing: preserveRequestId
          ? state.executing
          : executionMayBeRunning(execution),
        pluginMessageData: {},
        branchTree:
          state.branchTree &&
            state.branchTree.branchEpoch > action.summary.branchEpoch
            ? state.branchTree
            : action.summary,
        projectedBranchEpoch: action.summary.branchEpoch,
        pendingBranchEpoch: null,
        branchAnnouncement: action.announcement ?? state.branchAnnouncement,
        gameState: enrichGameStateFromSnapshot(snapshot),
        assetsByTurn,
        assetProgressByTurn,
      };
    }
    case "ASSET_GENERATED": {
      // Append the asset to its turn's bucket. We construct a new Map and a
      // new readonly array on every dispatch so memoised consumers (the
      // sidebar reads via state.assetsByTurn.get(turnId)) re-render on each
      // arrival. Same-id de-dup defends against the eventBus double-delivery
      // pattern documented in handleSseEvent (turn.suspended arrives twice
      // because /actions and /events/stream share the bus).
      const existing = state.assetsByTurn.get(action.turnId) ?? [];
      if (existing.some((a) => a.id === action.asset.id)) {
        return state;
      }
      const nextBucket: readonly AssetGenerateView[] = [
        ...existing,
        action.asset,
      ];
      const nextMap = new Map(state.assetsByTurn);
      nextMap.set(action.turnId, nextBucket);
      // A finished asset keeps only its last progress event; the intermediate
      // ones carry nothing once the asset itself has arrived.
      const progress = state.assetProgressByTurn.get(action.turnId);
      const finished = progress?.filter((p) => p.assetId === action.asset.id);
      if (!progress || !finished || finished.length < 2)
        return { ...state, assetsByTurn: nextMap };
      const nextProgress = new Map(state.assetProgressByTurn);
      nextProgress.set(action.turnId, [
        ...progress.filter((p) => p.assetId !== action.asset.id),
        finished[finished.length - 1]!,
      ]);
      return {
        ...state,
        assetsByTurn: nextMap,
        assetProgressByTurn: nextProgress,
      };
    }
    case "ASSET_PROGRESS": {
      const existing = state.assetProgressByTurn.get(action.turnId) ?? [];
      const nextMap = new Map(state.assetProgressByTurn);
      const key = (progress: AssetProgressEvent) =>
        JSON.stringify([
          progress.assetId,
          progress.assetId ? undefined : progress.runtimeId,
          progress.assetId ? undefined : progress.pluginId,
          progress.phase,
        ]);
      const next = existing.filter(
        (progress) => key(progress) !== key(action.progress),
      );
      nextMap.set(action.turnId, [...next, action.progress].slice(-256));
      while (nextMap.size > 256) {
        const oldest = nextMap.keys().next().value;
        if (oldest === undefined) break;
        nextMap.delete(oldest);
      }
      return { ...state, assetProgressByTurn: nextMap };
    }
    default:
      return state;
  }
}
