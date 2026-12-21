import type {
  AssetGenerateView,
  PageCursor,
  SnapshotCharacter,
  SessionExecutionStatus,
  ExecutionAdvancePayload,
  TurnActionRequest,
  Stage,
  StoryMessageSegment,
  TurnAction,
} from "@covel/shared";
import type { SessionBranchSummary } from "@covel/shared/branch";
import type * as api from "@/services/api";
import type { OutputDraft, OutputDraftAction } from "./output-drafts.js";

export interface StreamMessage {
  id: string;
  role: "system" | "user" | "assistant";
  content: string;
  timestamp: string;
  turnId?: string;
  /** Local echo ownership; removed when a durable server message replaces it. */
  requestId?: string;
  /** Source runtime ID for retry tracking. */
  runtimeId?: string;
  /** Runtime kind (e.g. "story", "plugin") — controls main chat visibility. */
  kind?: string;
  /** For UI blocks (choice_set, etc.) */
  block?: Record<string, unknown>;
  operationFailures?: import("@covel/shared").StoryOperationFailures;
  /** A committed story's segments, with resolved speakers. */
  segments?: readonly StoryMessageSegment[];
  /** On a player's message: the resolved actions it carried. */
  actions?: readonly TurnAction[];
}

export interface ReasoningEntry {
  id: string;
  content: string;
  timestamp: string;
  sequence?: number;
  model?: string;
}

/**
 * Aggregated runtime status — ONE row per (turnId, runtimeId).
 *
 * Previously this was an append-only event log where every runtime.started /
 * runtime.completed / runtime.failed / llm.calling was pushed as a new step,
 * and `deriveStatuses` in execution-timeline had to scan the log to derive
 * the current status. That design cannot distinguish "event hasn't arrived
 * yet" from "event was lost / reordered" — any dropped runtime.completed
 * left the chip spinning forever.
 *
 * The current store uses a status-aggregation model: each runtime run has a row, and
 * every SSE event upserts the status in-place. A missed event still leaves
 * the row in the best known state, and the next arriving event overwrites
 * cleanly. That is what we adopt here to keep chips from getting stuck.
 */
export interface ExecutionStep {
  /** Provider-exposed reasoning, one entry per completed model call. */
  reasoning?: readonly ReasoningEntry[];
  runtimeId: string;
  /** Lifecycle identity for nested and top-level runs of the same runtime. */
  runId?: string;
  /** This run continues an earlier suspended run of the same runtime. */
  resumed?: true;
  /** Original invocation of this suspension chain, assigned by the kernel. */
  resumeSourceRunId?: string;
  pluginId: string;
  /** Stage recorded by runtime.started, retained for historical setup rows. */
  stage?: Stage;
  status:
    | "running"
    | "llm"
    | "tool"
    | "deferred"
    | "completed"
    | "failed"
    | "skipped"
    | "suspended"
    | "unknown";
  label?: string;
  detail?: string;
  errorKind?: string;
  failureTarget?: import("@covel/shared").RuntimeResult["failureTarget"];
  /** Last observed ordinary/finalizer step, used to reject stale progress. */
  modelStep?: number;
  /** Safe submission-rejection state; carries no candidate or review text. */
  revising?: boolean;
  /** Qualified tool name when status is "tool". */
  toolName?: string;
  durationMs?: number;
  /** Actual execution attempt, retained for recovery and trace correlation. */
  turnId?: string;
  /** Original turn whose task this retry attempts to repair. */
  sourceTurnId?: string;
  /** Server-validated source commit proof, retained when its trace window expires. */
  sourceCommitted?: true;
  /** Complete failure ledger before the attempt, or after its committed settlement. */
  sourceFailedRuntimeIds?: readonly string[];
  /** Turn commit evidence, independent of each runtime's result. */
  attemptStatus?: "pending" | "committed" | "failed" | "interrupted";
  abortReason?: string;
  /** Attempt start time, independent of when an individual runtime starts. */
  turnStartedAt?: string;
  /** Wall-clock start time (for on-device duration fallback). */
  startedAt?: string;
  /** Background job identity when this runtime no longer blocks its source turn. */
  jobId?: string;
  /** Worker execution whose diagnostics belong to this source-turn job. */
  backgroundTurnId?: string;
  /** True for a detached runtime, including after it reaches a terminal state. */
  detached?: boolean;
  /** Latest kernel job state used for accessible progress text. */
  jobState?: string;
  /** Durable parent control state; plugin sub-job sequences are independent. */
  durableJobStatus?: { state: string; sequence?: number };
  /** Latest background progress percentage. */
  progress?: number;
}

/**
 * Suspended runtime awaiting external input (suspend/resume web integration).
 *
 * The backend persists a fuller record in the store (pendingContinuation etc.);
 * only the UI-visible fields travel through api.ts via `listSuspensions` and
 * the SSE payloads. The store uses the API shape directly.
 */
export type SuspensionSummary = api.SuspensionSummary;

export interface PendingInteractionDraft {
  id: string;
  turnId: string;
  interactionId: string;
  type: "form" | "choice" | "confirmation" | "suggestion";
  label: string;
  values: Record<string, unknown>;
  /**
   * StreamMessage id of the block that produced this draft. When the player
   * confirms drafts, the framework stamps the block as submitted and records
   * the player's chosen labels — so re-rendering the disabled block can show
   * the historical selection. Optional for drafts
   * that originate outside a block (e.g. composer-only).
   */
  sourceBlockId?: string;
  selectionGroup?: string;
}

/** One reason the server refused a form; `field` is the field's `name`. */
export interface FormIssue {
  readonly field?: string;
  readonly message: string;
}

/** What a form submission settles with: `rejected` when the server refused the values. */
export type InteractionSubmitResult = {
  readonly rejected: readonly FormIssue[];
  readonly status?: "accepted" | "already-answered";
} | void;

export interface AssetProgressEvent {
  assetId?: string;
  phase: string;
  percent?: number;
  message?: string;
  modality?: string;
  pluginId?: string;
  runtimeId?: string;
  meta?: Record<string, unknown>;
  timestamp: string;
}

export interface SessionState {
  advance: ExecutionAdvancePayload | null;
  // Boot data
  presets: api.PresetSummary[];
  plugins: api.PluginSummary[];
  /** Plugins that failed to load (manifest or dependency errors). */
  pluginLoadErrors: api.PluginLoadError[];
  /** Summaries; a screen that needs the lore or dimensions reads `useWorldRecord`. */
  worlds: api.WorldSummary[];
  /** Server-side llm.toml config (null = not loaded). */
  llmConfig: api.LlmConfigResponse | null;
  booted: boolean;
  bootError: string | null;

  /** Session-scoped plugin list (active + available). Loaded after session is set. */
  sessionPlugins: api.SessionPlugin[];
  /** Framework + active-plugin slash command directory from the same snapshot. */
  sessionCommands: import("@covel/shared").SessionSlashCommand[];
  /** False until this session's command directory has been read once. */
  sessionCommandsLoaded: boolean;
  /**
   * The session's action-kind catalogue, the source of the composer's modes.
   * `null` until it has been read, and after a read that failed: the
   * composer then offers `say` only.
   */
  sessionActionKinds: import("@covel/shared").SessionActionKindsResponse | null;
  /** Confirmed plugins of this session that cannot run now. */
  unavailableSessionPlugins: readonly import("@covel/shared").PluginResolutionRejection[];
  /**
   * World data this session is without, from its creation or from the last
   * import for a plugin that joined it.
   */
  worldDataNotices: readonly import("@covel/shared").WorldDataImportNotice[];

  // Active session
  world: api.WorldSummary | null;
  /** Strictly public projection of the session's bound world revision `R`. */
  boundWorld: api.BoundWorldProjection | null;
  session: api.SessionRecord | null;
  messages: StreamMessage[];

  /**
   * Keyset cursor for loading messages OLDER than the current `messages` window.
   * `messages` holds only the most-recent window (session restore no longer
   * loads the full history); this points at the position immediately before the
   * oldest loaded message. `null` ⇒ the window already reaches the start of the
   * chat (nothing older to load) — the scroll-up loader stops.
   */
  olderMessagesCursor: PageCursor | null;

  /**
   * Subscription cursor of the session view this visit restored from
   * (`SessionSnapshot.eventCursor`). The subscription replays from it, or
   * reads the session again when its first stream opened later than the view
   * was read. `null` until the view has been applied.
   */
  initialEventCursor: string | null;

  /** All sessions for the current world (for switching). */
  worldSessions: api.SessionRecord[];

  // Execution
  executing: boolean;
  executionError: string | null;
  /** Real-time execution progress steps from kernel. */
  executionSteps: ExecutionStep[];
  executionRecovery?: ExecutionRecovery | null;
  /** Input stopped before execution, waiting for the composer to take it. */
  restoredInput?: {
    requestId: string;
    content: string;
    /** The composer mode and field values of the stopped submission. */
    kind?: string;
    fields?: import("./composer-actions.js").ActionFields;
    /** Queued selections that were sent ahead of a non-`say` action. */
    drafts?: string;
  } | null;
  /** Browser action generation; rejects recovery reads from an older POST. */
  actionGeneration?: number;

  /**
   * Active suspensions awaiting external resume.
   *
   * Populated from `GET /api/sessions/:id/suspensions` on session restore and
   * maintained live via `turn.suspended` / `turn.resumed` SSE events. Cleared
   * when the matching resume/cancel call succeeds.
   */
  suspensions: SuspensionSummary[];

  /** Current game state, updated by full snapshots and committed increments. */
  gameState: Record<string, unknown>;

  /** Plugin data keyed by pluginId -> namespace -> key -> value. Updated via plugin-data.changed events. */
  /** Snapshot inputs needed to synthesize historical message cards. Live namespaces live in plugin-data-store. */
  pluginMessageData: Record<string, Record<string, unknown>>;

  /**
   * Message-slot UI specs loaded from /api/ui-specs. Each entry contributes
   * one or more json-render spec trees for the plugin-message surface. Plugins
   * push data to their `namespace: "message"` plugin-data and the frontend
   * materialises a synthetic `plugin_message` block using these specs.
   */
  messageUiSpecs: api.UISlotEntry[];

  /**
   * Story paragraph templates (`contributes.ui.segment`) from /api/ui-specs,
   * in the order it returns them. Display-only: the chat view draws a
   * committed story's segments through them.
   */
  segmentUiSpecs: api.UISlotEntry[];

  /**
   * Pending interaction drafts (choice selections, suggestion picks, etc.)
   * staged by the player before confirmation. Cleared on turn submission,
   * session reset, or explicit dismissal.
   */
  pendingInteractionDrafts: PendingInteractionDraft[];
  /** Story drafts of the running turn, one per story runtime; never stored. */
  outputDrafts: readonly OutputDraft[];

  /**
   * Assets emitted via `asset.generated` SSE keyed by turnId. Populated by the
   * kernel's commit handler (see `session-kernel.ts` — emits one envelope per
   * `asset.generate` proposal); rendered out-of-band by `<AssetTurnSidebar>`
   * so the existing message timeline stays untouched. Order within a turn
   * matches arrival order. Cleared on session swap / reset.
   */
  readonly assetsByTurn: ReadonlyMap<string, readonly AssetGenerateView[]>;

  /** Progress events emitted before the final asset.generate commit. */
  readonly assetProgressByTurn: ReadonlyMap<
    string,
    readonly AssetProgressEvent[]
  >;

  /** Block IDs that have been submitted by the player (permanently locked). */
  submittedBlockIds: ReadonlySet<string>;

  /**
   * Form values keyed by submitted block id. Used to repopulate disabled
   * forms so the player can still see what they originally entered.
   */
  submittedBlockValues: Readonly<Record<string, Record<string, unknown>>>;

  /**
   * In-session turn-tree topology from `GET /api/sessions/:id/branches`.
   * `null` until the first read (or forever in browser-local mode, where
   * branching is not offered). Cleared on session swap and reset.
   */
  branchTree: SessionBranchSummary | null;

  /** Checkout revision currently represented by the message and state projection. */
  projectedBranchEpoch: number | null;

  /** Highest checkout noticed but not yet represented by the projection. */
  pendingBranchEpoch: number | null;

  /** A branch checkout is in flight; route controls stay disabled meanwhile. */
  branchSwitching: boolean;

  /**
   * Human-readable completion of the last branch operation, rendered inside
   * a polite live region so screen readers hear route switches that repaint
   * the whole timeline.
   */
  branchAnnouncement: string | null;
}

export interface ExecutionRecovery {
  sessionId: string;
  status: SessionExecutionStatus | null;
  hydrating: boolean;
  checking: boolean;
  error?: string;
  /**
   * The server kept answering `unknown` and automatic checks have stopped;
   * the player checks again from the notice.
   */
  stalled?: boolean;
}

export type SessionAction =
  | OutputDraftAction
  | {
      type: "SET_OPERATION_FAILURES";
      sessionId: string;
      turnId: string;
      messages: readonly { messageId: string; count: number }[];
    }
  | { type: "SET_ADVANCE"; advance: ExecutionAdvancePayload | null }
  | {
      type: "RESTORE_ACTION_DRAFT";
      requestId: string;
      actions: readonly TurnActionRequest[];
    }
  | { type: "RESTORE_STOPPED_INPUT"; requestId: string }
  | { type: "CLEAR_RESTORED_INPUT"; requestId: string }
  | {
      type: "BOOT_SUCCESS";
      presets: api.PresetSummary[];
      plugins: api.PluginSummary[];
      pluginLoadErrors: api.PluginLoadError[];
      worlds: api.WorldSummary[];
      llmConfig: api.LlmConfigResponse | null;
    }
  | { type: "BOOT_ERROR"; error: string }
  | { type: "SET_WORLD"; world: api.WorldSummary }
  | { type: "ADD_WORLD"; world: api.WorldSummary }
  | { type: "UPDATE_WORLD"; world: api.WorldSummary }
  | { type: "SET_WORLDS"; worlds: api.WorldSummary[] }
  | { type: "REMOVE_WORLD"; worldId: string }
  | { type: "SET_SESSION"; session: api.SessionRecord }
  | {
      type: "APPLY_SESSION_VIEW_METADATA";
      sessionId: string;
      worldRevisionId?: string;
      boundWorld?: api.BoundWorldProjection | null;
    }
  | { type: "SET_WORLD_SESSIONS"; sessions: api.SessionRecord[] }
  | { type: "ADD_MESSAGE"; message: StreamMessage }
  /** A player interjection, shown where the turn's commit saves it. */
  | { type: "ADD_STEER_MESSAGE"; message: StreamMessage & { turnId: string } }
  | {
      type: "COMPLETE_MESSAGE";
      turnId: string;
      runtimeId: string;
      message: StreamMessage;
    }
  | { type: "SET_EXECUTING"; value: boolean }
  | { type: "SET_EXECUTION_ERROR"; error: string | null; turnId?: string }
  | { type: "SET_EXECUTION_RECOVERY"; recovery: ExecutionRecovery | null }
  // What a status read saw. It never decides `hydrating`: the restore that
  // set it may have finished while the read was on its way.
  | {
      type: "OBSERVE_EXECUTION_STATUS";
      sessionId: string;
      status?: SessionExecutionStatus;
      error?: string;
      stalled?: boolean;
    }
  | {
      type: "MERGE_RECOVERED_MESSAGES";
      messages: StreamMessage[];
    }
  | {
      // Prepend older messages (deduplicated by id, sorted by createdAt) and
      // update olderMessagesCursor to cursor while keeping existing messages.
      type: "PREPEND_MESSAGES";
      messages: StreamMessage[];
      cursor: PageCursor | null;
    }
  | { type: "SET_OLDER_MESSAGES_CURSOR"; cursor: PageCursor | null }
  | { type: "SET_INITIAL_EVENT_CURSOR"; cursor: string | null }
  | {
      type: "APPEND_REASONING";
      turnId: string;
      runtimeId: string;
      pluginId: string;
      entry: ReasoningEntry;
    }
  | { type: "UPSERT_EXECUTION_STEP"; step: ExecutionStep }
  | {
      type: "EXECUTION_PROGRESS";
      progress: import("./execution-progress.js").ExecutionProgress;
    }
  | {
      type: "SET_TURN_ATTEMPT_STATUS";
      turnId: string;
      status: NonNullable<ExecutionStep["attemptStatus"]>;
      sourceFailedRuntimeIds?: readonly string[];
      abortReason?: string;
    }
  | { type: "LOAD_EXECUTION_STEPS"; steps: ExecutionStep[] }
  | { type: "FINALIZE_HANGING_RUNTIMES"; reason: string; turnId?: string }
  | { type: "RESET_SESSION" }
  | { type: "SUBMIT_BLOCK"; blockId: string; values?: Record<string, unknown> }
  | { type: "RESET_TO_WORLD_SELECT" }
  | {
      type: "MERGE_COMMITTED_DIMENSIONS";
      payload: Readonly<Record<string, unknown>>;
    }
  | { type: "SET_CHARACTER_SCHEMA"; schema: unknown }
  | { type: "SET_GAME_STATE"; state: Record<string, unknown> }
  | { type: "UPSERT_GAME_STATE_CHARACTER"; character: SnapshotCharacter }
  | { type: "REMOVE_SESSION"; sessionId: string }
  | {
      type: "LOAD_SESSION_PLUGINS";
      plugins: api.SessionPlugin[];
      commands?: import("@covel/shared").SessionSlashCommand[];
      unavailable?: readonly import("@covel/shared").PluginResolutionRejection[];
    }
  | {
      type: "SET_SESSION_ACTION_KINDS";
      /** `null` drops the catalogue, so the composer offers `say` only. */
      catalogue: import("@covel/shared").SessionActionKindsResponse | null;
    }
  | {
      type: "SET_SESSION_SEATS";
      seats: readonly import("@covel/shared").Seat[];
    }
  | { type: "TOGGLE_SESSION_PLUGIN"; pluginId: string; active: boolean }
  | {
      type: "SET_WORLD_DATA_NOTICES";
      notices: readonly import("@covel/shared").WorldDataImportNotice[];
    }
  | { type: "BACKFILL_TURN_ID"; turnId: string; requestId: string }
  | {
      type: "PLUGIN_DATA_CHANGED";
      pluginId: string;
      changes: readonly {
        namespace: string;
        key: string;
        value: unknown;
        operation: string;
      }[];
    }
  | {
      type: "REPLACE_PLUGIN_DATA";
      pluginData: Record<string, Record<string, Record<string, unknown>>>;
    }
  | {
      type: "REPLACE_PLUGIN_DATA_FOR_PLUGIN";
      pluginId: string;
      namespaces: Record<string, Record<string, unknown>>;
    }
  | {
      type: "REPLACE_PLUGIN_DATA_NAMESPACE";
      pluginId: string;
      namespace: string;
      data: Record<string, unknown>;
    }
  | { type: "LOAD_MESSAGE_UI_SPECS"; specs: api.UISlotEntry[] }
  | { type: "LOAD_SEGMENT_UI_SPECS"; specs: api.UISlotEntry[] }
  | { type: "UPSERT_PLUGIN_MESSAGE_SURFACE"; pluginId: string }
  | { type: "UPSERT_DRAFT"; draft: PendingInteractionDraft }
  | { type: "REMOVE_DRAFT"; draftId: string }
  | { type: "CLEAR_DRAFTS" }
  | { type: "SET_SUSPENSIONS"; suspensions: SuspensionSummary[] }
  | { type: "ADD_SUSPENSION"; suspension: SuspensionSummary }
  | { type: "REMOVE_SUSPENSION"; suspensionId: string }
  | {
      type: "SET_BRANCH_TREE";
      sessionId: string;
      summary: SessionBranchSummary;
    }
  | {
      type: "SET_BRANCH_SESSION_RECORD";
      session: api.SessionRecord;
      branchEpoch: number;
    }
  | { type: "SET_BRANCH_SWITCHING"; value: boolean }
  | {
      /**
       * Atomic projection swap for a branch checkout: the messages, cursors,
       * interaction answers, drafts and execution rows of the previous route
       * are replaced wholesale with the hydrated view of the target position,
       * never merged — merging would resurrect messages that only exist on
       * the abandoned route.
       *
       * `preserveRequestId` keeps the in-flight messages and execution rows of
       * one turn: a `branch.switched` frame ahead of its own execution must
       * not wipe the stream it precedes. Plain checkouts pass nothing.
       */
      type: "REPLACE_SESSION_FOR_BRANCH";
      sessionId: string;
      snapshot: api.SessionViewSnapshot;
      summary: SessionBranchSummary;
      preserveRequestId?: string;
      announcement?: string;
    }
  | {
      type: "MARK_BRANCH_PROJECTION_PENDING" | "CONFIRM_BRANCH_PROJECTION";
      sessionId: string;
      branchEpoch: number;
    }
  | { type: "SET_BRANCH_ANNOUNCEMENT"; announcement: string | null }
  | { type: "ASSET_GENERATED"; turnId: string; asset: AssetGenerateView }
  | { type: "ASSET_PROGRESS"; turnId: string; progress: AssetProgressEvent };

export type SessionDispatch = (action: SessionAction) => void;

export type { SnapshotCharacter };
