/**
 * Snapshot and suspension record types.
 *
 * Re-exported through the store's public types entry point.
 */

import type { CharacterRecord, MessageRecord } from "./state-records.js";
import type {
  LorebookEntryRecord,
  SessionSummaryRecord,
  TurnMessageRecord,
} from "./memory-records.js";
import type { PluginDataRecord } from "./plugin-records.js";
import type { SessionRecord } from "./session-records.js";
import type {
  SessionSeedCompletionRecord,
  SessionWorldBindingRecord,
} from "@covel/shared/world-content";
import type {
  TurnAction,
  CharacterSchemaRecord,
  ExecutionContext,
  InputSlot,
  RuntimeExportRecord,
  RuntimeActivation,
} from "@covel/shared";

/**
 * Materialized state snapshot.
 *
 * Each record captures the full session state at the end of a given turn as a
 * serialized payload. Snapshots power save / load / fork — every new session
 * created via `POST /fork` is rebuilt from a snapshot payload.
 *
 * `kind`:
 *  - `auto`   — created at turn commit.
 *  - `manual` — created explicitly via `POST /api/sessions/:id/snapshots`.
 *  - `fork`   — created when a fork rebuilds a new session; `parentId`
 *               points at the origin snapshot.
 *
 * `payload.schemaVersion` identifies the current payload contract. Earlier
 * formats are unsupported; affected development snapshots must be recreated.
 */
export type SnapshotKind = "auto" | "manual" | "fork";

export interface SnapshotPayload {
  readonly schemaVersion: 3;
  readonly session: SnapshotSessionState;
  readonly turnId: string;
  readonly characterSchema: CharacterSchemaRecord | null;
  readonly characters: readonly CharacterRecord[];
  /** Latest visible revision of every export series at capture time. */
  readonly runtimeExports: readonly RuntimeExportRecord[];
  readonly pluginData: readonly PluginDataRecord[];
  /**
   * Compaction summaries referenced by messages at or before
   * {@link messagesCursor}.
   */
  readonly sessionSummaries: readonly SessionSummaryRecord[];
  /**
   * Snapshot-time mapping from parent `turn_message.id` to the summary id that
   * represented it. Message compaction tags are mutable because rolling
   * summaries retag the historical prefix; retaining this exact mapping keeps
   * a later fork pinned to the snapshot instant.
   */
  readonly compactedMessageSummaryIds: Readonly<Record<string, string>>;
  /**
   * Session-scoped lorebook entries. Captured from the
   * `lorebook_entries` table at snapshot time so forks can rehydrate the
   * session-layer lorebook without re-running world-init plugins.
   */
  readonly lorebookEntries: readonly LorebookEntryRecord[];
  /**
   * Unresolved suspensions at snapshot time (audit 2026-04-20 finding 7.3).
   *
   * Only suspensions whose `resolvedAt` is unset are captured — resolved or
   * claimed-but-still-executing records are excluded because the target
   * runtime is either done or in-flight and the child session has no way to
   * take over mid-flight. Each suspension travels with its full
   * `pendingContinuation` so the forked session can POST
   * /suspensions/:suspensionId/resume using the copied id.
   *
   * The fork route regenerates each suspension's id and rebinds
   * `sessionId = childSessionId` before persisting, so the original parent
   * record is preserved.
   */
  readonly suspensions: readonly SuspensionRecord[];
  /**
   * Last `turn_messages.id` persisted for this session at snapshot time.
   * Used by fork to bound how many messages are copied.
   * Empty string when there are no messages yet.
   */
  readonly messagesCursor: string;
  /**
   * Chat history boundary, independent of the model conversation cursor.
   * Capture every id in the newest millisecond so later same-time messages
   * cannot enter an older fork. Null means empty.
   */
  readonly displayMessagesBoundary: {
    readonly createdAt: string;
    readonly ids: readonly string[];
  } | null;
  /**
   * Archived display messages materialized when the snapshot's source branch
   * node is deleted so the snapshot remains forkable without that branch node.
   */
  readonly messages?: readonly MessageRecord[];
  /**
   * Archived model conversation rows materialized alongside {@link messages}
   * when the snapshot's source branch node is deleted.
   */
  readonly turnMessages?: readonly TurnMessageRecord[];
  /**
   * World binding captured at snapshot time so forks from older snapshots
   * restore the exact revision and receiver bindings of that instant.
   */
  readonly worldBinding?: SessionWorldBindingRecord | null;
  /**
   * One-time seed completion markers captured at snapshot time so forks from
   * older snapshots never inherit future seed completions from the parent.
   */
  readonly seedCompletions?: readonly SessionSeedCompletionRecord[];
}

/**
 * Session-level state that must be restored from the same point in time as
 * the materialized rows above. Authority and maintenance fields (for example
 * owner tokens and embedding locks) remain session-local.
 */
export type SnapshotSessionState = Readonly<
  Pick<
    SessionRecord,
    | "status"
    | "phase"
    | "completedPlayerTurns"
    | "setupRuntimes"
    | "seats"
    | "locale"
    | "activePlugins"
    | "runtimeModelOverrides"
  > & {
    /** Captured metadata override. Empty means clear; absent keeps world fallback. */
    loreOverride?: string;
    readonly orchestration?: import("@covel/shared").OrchestrationSettings;
    readonly autoAdvanceLimit?: number;
    /**
     * Bound dimension provider plugin id. Forks must restore it so the
     * child's settlement barrier resolves the same owner; without it the
     * child deadlocks on a missing provider while rows exist.
     */
    readonly dimensionProviderPluginId?: string;
  }
>;

export interface SnapshotRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly kind: SnapshotKind;
  readonly parentId?: string;
  /** Turn-tree node active when the snapshot was captured. */
  readonly branchNodeId?: string;
  readonly payload: SnapshotPayload;
  readonly createdAt: string;
}

/**
 * Snapshot metadata WITHOUT the payload — the projection returned by
 * {@link SnapshotStore.listSnapshotsPage}. A snapshot payload serializes the
 * whole session state, so the list surface (save/load UI) must never load them
 * all just to render a row per save. `size` is the payload's serialized length
 * (characters), computed at the DB layer so the payload column is never
 * transferred or deserialized during a list.
 */
export interface SnapshotMetadata {
  readonly completedPlayerTurns: number;
  readonly id: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly kind: SnapshotKind;
  readonly parentId?: string;
  readonly branchNodeId?: string;
  readonly createdAt: string;
  readonly size: number;
}

// ── Suspensions ──────────────────────────────────────────

/**
 * Persisted state for a suspended runtime (suspend/resume primitive).
 *
 * When an agent runtime calls the `suspend` builtin tool, the turn-executor
 * captures the current LLM message array and tool-call history, writes a
 * SuspensionRecord, and returns `status: 'suspended'`.
 *
 * On `POST /api/sessions/:id/suspensions/:suspensionId/resume { data }`, the resume
 * handler loads this record, reconstructs the message array, appends a
 * synthetic message carrying `data`, and re-enters the LLM tool loop.
 *
 * NOTE: Provider API keys are NEVER stored here — they must be supplied
 * again via the `X-Provider-Keys` header on the resume request.
 */
/**
 * What a suspension keeps once its resume has committed. The transcript, the
 * buffered tool calls, proposals, inputs and events were consumed by that
 * resume; a resolved record stays only so that a repeated resume request and
 * the session's list of suspensions still find it. Dropping them means the
 * session, its browser checkpoint and its exports stop carrying one whole
 * prompt for every question the player has ever answered.
 */
export function settledSuspensionContinuation(
  continuation: SuspensionRecord["pendingContinuation"],
): SuspensionRecord["pendingContinuation"] {
  const { executionContext, takenUnder, locale, logicalTurn, turnNumber } =
    continuation;
  return {
    lifecycle: continuation.lifecycle,
    messages: [],
    toolCallsSoFar: [],
    pendingProposals: [],
    readScopes: [],
    executionContext,
    takenUnder,
    ...(locale !== undefined ? { locale } : {}),
    ...(logicalTurn !== undefined ? { logicalTurn } : {}),
    ...(turnNumber !== undefined ? { turnNumber } : {}),
  };
}

/**
 * A record that a suspension's buffered proposals write: a plugin data key,
 * a state field, a character, the character schema or a lorebook entry.
 */
export type SuspensionWriteTarget =
  | {
      readonly kind: "plugin-data";
      readonly pluginId: string;
      readonly namespace: string;
      readonly key: string;
    }
  | { readonly kind: "character"; readonly id: string }
  | { readonly kind: "character-schema" }
  | {
      readonly kind: "lorebook";
      readonly pluginId: string;
      readonly id: string;
    };

/** One record a suspension will write, as it was when the suspension was taken. */
export interface SuspensionWriteBaseline {
  readonly target: SuspensionWriteTarget;
  /**
   * Digest of the record's content then (`readSuspensionWriteDigest`), or
   * null when the record did not exist.
   */
  readonly digest: string | null;
}

/**
 * Admitted agent contract and logical loop budget, never an accepted candidate.
 */
export interface SuspendedLoopState {
  /** Ordinary steps already started, including the step that suspended. */
  readonly steps: number;
  /** Admitted ceiling, including any PreStep reductions. Resume cannot raise it. */
  readonly maxSteps: number;
  readonly rejectionAttempts: number;
  readonly correctionLimits: Readonly<
    Record<"toolUse" | "review" | "loopPerturbation" | "outputRepair", number>
  >;
  /** Exact admitted contract; checked against the loaded artifact on resume. */
  readonly outputContract: import("@covel/shared/plugin-runtime").EffectiveAgentOutput;
  /** Corrections already spent, by kind; kinds at 0 are left out. */
  readonly corrections?: Readonly<
    Partial<
      Record<"toolUse" | "review" | "loopPerturbation" | "outputRepair", number>
    >
  >;
  /** Deferred tools that `search-tools` activated before the suspension. */
  readonly activatedTools?: readonly string[];
}

/** The session and plugin state a suspension was taken under. */
export interface SuspensionBasis {
  /**
   * Player turns in the session's history (its player messages) once the
   * suspended execution committed. A later player turn raises it.
   */
  readonly playerTurns: number;
  /** Version of the plugin that owns the suspended runtime (`0.0.0` when it declares none). */
  readonly pluginVersion: string;
  /**
   * Every record the buffered proposals write, read in the transaction that
   * saved the suspension. A resume that finds one of them changed commits
   * nothing.
   */
  readonly writes: readonly SuspensionWriteBaseline[];
}

export interface SuspensionRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly runtimeId: string;
  readonly pluginId: string;
  readonly reason: string;
  /** Plain JSON schema object { type, properties, required }. Not a live Zod schema. */
  readonly resumeSchema: unknown;
  /**
   * The state the resume continues from. A resolved record holds only what
   * {@link settledSuspensionContinuation} keeps.
   */
  readonly pendingContinuation: {
    /** Original suspended run and the task owner retained across resume attempts. */
    readonly lifecycle: {
      readonly runId: string;
      readonly progressRunId: string;
    };
    readonly delegation?: import("@covel/shared").DelegationSnapshot;
    /** Full LLMMessage[] up to the suspend point. */
    readonly messages: readonly unknown[];
    /** ToolCallRecord[] accumulated before the suspend point. */
    readonly toolCallsSoFar: readonly unknown[];
    /** Executor-owned business results/evidence, before PostToolUse projections. */
    readonly businessCalls?: readonly {
      readonly name: string;
      readonly success: boolean;
      readonly result: import("@covel/shared").JsonValue;
    }[];
    /**
     * Proposals buffered mid-turn at the suspend point.
     *
     * Agent tools can queue proposal-backed writes before the runtime
     * decides to suspend. Resume re-hydrates this array so the buffered
     * proposals survive the suspend boundary and commit together with the
     * final runtime output.
     */
    readonly pendingProposals: readonly unknown[];
    /** Private original read bases for pending writes. */
    readonly readScopes: readonly import("@covel/shared").ProposalReadScope[];
    /** Frozen declared inputs for tools resumed in the same logical turn. */
    readonly inputSlots?: Readonly<Record<string, InputSlot>>;
    /** Frozen cross-execution exports supplied to a suspended function. */
    readonly exportSlots?: Readonly<Record<string, InputSlot>>;
    /** Original activation supplied to a suspended function. */
    readonly activation?: RuntimeActivation;
    /**
     * Framework-owned execution identity from the suspended scheduling run.
     * Resume inherits its logical turn and count policy while allocating a new
     * execution id, so suspension itself never completes a player turn.
     */
    readonly executionContext: ExecutionContext;
    /**
     * The `ctx.progress` scope the suspended runtime reported under, when it
     * is not its own execution. Resume, re-suspension and abandon settle the
     * runtime's tasks there. Absent means `executionContext.executionId`.
     */
    readonly progressScopeId?: string;
    /**
     * What the suspension was taken under. A resume that finds the session or
     * the plugin changed since then is voided instead of running on stale
     * state (`suspensionOutdatedReason` in `@covel/runtime`).
     */
    readonly takenUnder: SuspensionBasis;
    /**
     * Content locale and numeric clock of the suspended execution. Resume
     * hands them back unchanged: a continuation belongs to its source turn,
     * whatever the session has counted since.
     */
    readonly locale?: string;
    readonly logicalTurn?: number;
    readonly actions?: readonly TurnAction[];
    readonly turnNumber?: number;
    /**
     * User messages of the suspended turn in `messages`. The context budget
     * of the resume keeps all of them, as it did before the suspension.
     */
    readonly currentTurnUserMessages?: number;
    /** Events buffered before suspension; resume must not silently drop them. */
    readonly emittedEvents?: readonly unknown[];
    /** tool_call_id of the suspend tool call (agent runtime only). Used to append synthetic tool result. */
    readonly suspendToolCallId?: string;
    /**
     * Detached stage jobs the suspended turn held back. The resume that
     * completes the turn queues them in its commit transaction.
     */
    readonly withheldRuntimeJobs?: readonly unknown[];
    /** Agent loop state beyond the transcript (agent runtimes only). */
    readonly loop?: SuspendedLoopState;
    /**
     * The prompt segments of the agent's prompt, handed to `PreLLMCall` hooks
     * again on resume (agent runtimes only).
     */
    readonly promptSegments?: readonly {
      readonly pluginId: string;
      readonly id: string;
    }[];
  };
  readonly createdAt: string;
  /** Set to ISO timestamp when resume completes successfully. */
  readonly resolvedAt?: string;
}
