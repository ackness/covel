import { createContext, useContext } from "react";
import type * as api from "@/services/api";
import type { ComposerSubmission } from "./composer-actions.js";
import type {
  InteractionSubmitResult,
  PendingInteractionDraft,
  SessionState,
} from "./types.js";

export interface SessionActions {
  boot: () => Promise<void>;
  renameCurrentSave: (name: string) => Promise<void>;
  setAutoAdvanceLimit: (limit: number) => Promise<void>;
  selectWorld: (worldId: string) => void;
  startGame: (
    plugins?: string[],
    loreOverride?: string,
    excludedPlugins?: string[],
    seatRole?: import("@covel/shared").SeatRole,
    saveName?: string,
    packId?: string,
  ) => Promise<void>;
  beginAdventure: () => void;
  resumeSession: (session: api.SessionRecord) => Promise<void>;
  resumeSessionById: (
    sessionId: string,
    isTargetCurrent?: () => boolean,
  ) => Promise<void>;
  loadWorldSessions: () => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  sendMessage: (content: string) => boolean;
  /**
   * Submit one composer action (a mode's kind, its text and fields). Queued
   * selections in `drafts` are sent first as a `say`. False means admission
   * is busy or unavailable; the caller must keep its draft.
   */
  submitComposerAction: (
    submission: ComposerSubmission,
    opts?: { drafts?: string; isCurrent?: () => boolean },
  ) => boolean;
  /**
   * Switch the character a seat acts as. Rejects with the server's refusal;
   * the seat keeps its current character then.
   */
  switchSeatCharacter: (seatId: string, characterId: string) => Promise<void>;
  /**
   * Interject into the in-flight turn. Resolves false when no turn is
   * active — the composer restores the steered text for the player to re-send.
   */
  steerMessage: (content: string) => Promise<boolean>;
  /** Abort the in-flight turn. No-op when nothing is running. */
  abortActiveTurn: (options?: { isCurrent?: () => boolean }) => Promise<void>;
  /**
   * Fetch the page of messages immediately older than the current window (from
   * `olderMessagesCursor`) and prepend them. No-op when the cursor is `null`
   * (start of history reached). Resolves once the store has been updated.
   */
  loadOlderMessages: () => Promise<void>;
  submitBlock: (blockId: string, values?: Record<string, unknown>) => void;
  submitInteraction: (
    blockId: string,
    turnId: string,
    interactionId: string,
    type: "form" | "choice" | "confirmation",
    values: Record<string, unknown>,
    options?: { isCurrent?: () => boolean },
  ) => Promise<InteractionSubmitResult>;
  executeCommand: (command: string) => void;
  retryRuntime: (
    runtimeId?: string | readonly string[],
    sourceTurnId?: string,
  ) => void;
  retryInterruptedTurn: () => void;
  refreshExecutionRecovery: () => void;
  resetSession: () => void;
  backToWorldSelect: () => void;
  updateWorldLocal: (world: api.WorldSummary) => void;
  /** Fetch the world list again. */
  refreshWorlds: () => Promise<void>;
  addWorldLocal: (world: api.WorldSummary) => void;
  removeWorldLocal: (worldId: string) => void;
  loadSessionPlugins: () => Promise<void>;
  toggleSessionPlugin: (pluginId: string, enable: boolean) => Promise<void>;
  resolveSetupRuntime: (
    sessionId: string,
    runtimeId: string,
    resolution: "retry" | "waive",
  ) => Promise<void>;
  upsertInteractionDraft: (draft: PendingInteractionDraft) => void;
  removeInteractionDraft: (id: string) => void;
  clearInteractionDrafts: () => void;
  clearRestoredInput: (requestId: string) => void;
  resumeSuspension: (suspensionId: string, data: unknown) => Promise<void>;
  cancelSuspension: (suspensionId: string) => Promise<void>;
  refreshSuspensions: () => Promise<void>;
  /** Re-read the session's turn-tree topology. No-op in browser-local mode. */
  refreshBranches: () => Promise<void>;
  /**
   * Move the active timeline to another tree position. Resolves true when the
   * checkout was applied; false when it was refused, cancelled or superseded.
   */
  switchBranch: (nodeId: string) => Promise<boolean>;
  /** Set or clear the player-facing label of one route. */
  renameBranchNode: (nodeId: string, label: string | null) => Promise<boolean>;
  /** Delete a route and its whole subtree after a destructive confirmation. */
  deleteBranchNode: (nodeId: string) => Promise<boolean>;
  /**
   * Start a new route: replay the position before one turn, then submit the
   * given actions as that turn's alternative. Resolves true once the turn
   * actually started; false when the submission was refused or the player
   * declined discarding unsettled work.
   */
  branchFromNodeWithActions: (
    parentNodeId: string,
    beforeNodeId: string,
    actions: readonly import("@covel/shared").TurnActionRequest[],
  ) => Promise<boolean>;
}

export interface SessionContextValue extends SessionActions {
  state: SessionState;
}

/**
 * Low-frequency structural slice of session state (session identity, world,
 * active plugins, committed gameState). Changes only on session/plugin/commit
 * transitions — never on per-token streaming `outputDrafts`, `executionSteps`,
 * or `assetProgressByTurn` updates. Side panels and plugin surfaces subscribe
 * here instead of `SessionStateContext` so streaming does not re-render them.
 */
export type SessionStructureState = Pick<
  SessionState,
  "session" | "world" | "boundWorld" | "sessionPlugins" | "gameState"
>;

/**
 * State and actions are split across contexts so that action-only consumers
 * (`useSessionActions`) and low-frequency structural consumers
 * (`useSessionStructure`) do not re-render on every progress or token tick.
 * `useSession()` reads both full state and actions; prefer narrower hooks
 * whenever high-frequency streaming fields are not needed.
 */
export const SessionStateContext = createContext<SessionState | null>(null);
export const SessionStructureContext =
  createContext<SessionStructureState | null>(null);
export const SessionActionsContext = createContext<SessionActions | null>(null);

export function useOptionalSessionState(): SessionState | null {
  return useContext(SessionStateContext);
}

function useSessionState(): SessionState {
  const ctx = useContext(SessionStateContext);
  if (!ctx)
    throw new Error("useSessionState must be used within SessionProvider");
  return ctx;
}

export function useSessionStructure(): SessionStructureState {
  const ctx = useContext(SessionStructureContext);
  if (!ctx)
    throw new Error("useSessionStructure must be used within SessionProvider");
  return ctx;
}

export function useSessionActions(): SessionActions {
  const ctx = useContext(SessionActionsContext);
  if (!ctx)
    throw new Error("useSessionActions must be used within SessionProvider");
  return ctx;
}

export function useSession(): SessionContextValue {
  const state = useSessionState();
  const actions = useSessionActions();
  return { state, ...actions };
}
