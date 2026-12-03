import type {
  StoryMessageSegment,
  TurnAction,
} from "@covel/plugin-handlers-utils";
import type { ProviderFailureKind } from "../llm-failure-kind.js";
import type { DisplayUnit } from "../plugin-runtime/output-display.js";
import type { Stage } from "./runtime-scheduling.js";

/**
 * Covel Session Protocol — server→client event vocabulary + session snapshot.
 *
 * `CovelEvent` is the authoritative discriminated union for every server→client
 * event on the SSE streams; `SessionSnapshot` is the restore/reconnection shape.
 *
 * Transport is concrete, not abstract. Events ride two SSE streams (the per-turn
 * `POST /api/actions` action stream parsed via fetch + ReadableStream, and the
 * out-of-band `GET /api/events/stream` subscription channel via EventSource);
 * client→server requests go through the REST API (see docs/reference/api.md).
 * There is no transport-agnostic command layer — an earlier `SessionTransport`
 * command/capability abstraction was never implemented and has been removed.
 */

import type {
  JobStatusRecord,
  SetupRuntimeState,
} from "./runtime-lifecycle.js";

// ── Covel Event Union (server → client) — single source of truth ─
//
// `CovelEvent` is the ONE authoritative discriminated union for every
// server→client event that can appear on the per-turn action SSE stream
// (`POST /api/actions`). It is the single source for:
//   • the event-name vocabulary (`CovelEvent["type"]` → `CovelEventType`),
//   • the out-of-band forwarding whitelist (`FORWARDED_EVENT_TYPES`, derived
//     from `COVEL_EVENT_META` — never hand-maintained), and
//   • frontend exhaustiveness in the web SSE handler.
//
// Adding a new event = add one union member + one `COVEL_EVENT_META` entry.
// Forgetting either fails compilation (the `satisfies` clause below) and the
// frontend `assertNever` guard. Event names are MANDATORY (closed union);
// payloads are strongly typed where the shape is known and `CovelEventPayload`
// (open record) for runtime-internal / not-yet-pinned events. Tighten an open
// payload later by replacing `CovelEventPayload` with a precise interface — no
// untyped `payload[key]` reads are coupled to these shapes today.

/** Open payload for runtime-internal / trace events whose shape is not yet
 *  pinned. Structurally a read-only record so it matches the
 *  loose `SseEnvelope.payload` carried over the wire. */
export type CovelEventPayload = Readonly<Record<string, unknown>>;

export interface NarrativeCompletedPayload {
  readonly runtimeId: string;
  readonly content: string;
  readonly messageId?: string;
  readonly kind: string;
  /**
   * Speaker and `cues.present` names of a story that matched no character,
   * or more than one. They stay as written and are never an error.
   */
  readonly unresolvedSpeakers?: readonly string[];
  /**
   * A story's committed segments with resolved speakers, so the client can
   * show nameplates for the turn it just watched without reading messages.
   */
  readonly segments?: readonly StoryMessageSegment[];
}

/**
 * Identifies one attempt of a story runtime's output while the model writes
 * it. A new attempt of the same runtime in the same turn has a new
 * `draftId` and replaces the old one.
 */
export interface OutputDraftIdentity {
  readonly turnId: string;
  readonly runtimeId: string;
  readonly pluginId: string;
  readonly draftId: string;
}

/**
 * The story so far: every complete unit (paragraph or line), plus, in `text`
 * mode, the unit being written. Each event carries the whole draft, so a
 * client may drop or repeat any of them.
 */
export interface OutputDraftPayload extends OutputDraftIdentity {
  readonly mode: "units" | "text";
  readonly units: readonly DisplayUnit[];
  readonly partial?: DisplayUnit;
}

/**
 * The draft is void. `revising`: the model writes it again (a rejected
 * submission, a retry or a fallback); `stopped`: this runtime will not
 * commit a story this execution.
 */
export interface OutputRetractedPayload extends OutputDraftIdentity {
  readonly reason: "revising" | "stopped";
}

/**
 * The submission passed every check and waits for the commit. These units
 * are final unless the commit fails; `narrative.completed` replaces them.
 */
export interface OutputAcceptedPayload extends OutputDraftIdentity {
  readonly units: readonly DisplayUnit[];
}

export interface InteractionRequestedPayload {
  readonly block?: Readonly<Record<string, unknown>>;
  readonly proposalId?: string;
  readonly runtimeId?: string;
  readonly pluginId?: string;
  readonly turnId?: string;
}

export interface UiRenderedPayload {
  readonly block: Readonly<Record<string, unknown>>;
  readonly render: Readonly<Record<string, unknown>>;
  readonly proposalId?: string;
  readonly runtimeId?: string;
  readonly pluginId?: string;
  readonly turnId?: string;
}

export interface ExecutionStartedPayload {
  readonly status: string;
  readonly runtimeCount: number;
}

/**
 * `ExecutionCompletedPayload.abortReason` value for a player-initiated abort
 * (Stop button / POST /abort). Wire-protocol constant: the runtime stamps it
 * on `TurnResult.abortReason` and the web client keys its non-error abort
 * terminal state on it.
 */
export const PLAYER_ABORT_REASON = "aborted-by-player";

export interface ExecutionCompletedPayload {
  readonly runtimeCount: number;
  readonly resultCount: number;
  readonly durationMs: number;
  /** Whether every proposal and execution-journal row reached durable storage. */
  readonly committed: boolean;
  /** Commit failure detail. Present when `committed` is false. */
  readonly error?: string;
  /**
   * Set when the turn was aborted before producing results (e.g. a
   * TurnStart hook that aborts the turn, or the player stopping the action,
   * {@link PLAYER_ABORT_REASON}, possibly before it began). The client
   * surfaces this so an empty turn carries a visible reason instead of being
   * silently dropped. Absent on normal completions.
   */
  readonly abortReason?: string;
}

export type ExecutionAdvanceStopReason =
  | "yielded-to-player"
  | "no-eligible-story"
  | "ambiguous-story"
  | "limit"
  | "disabled"
  | "player-stop"
  | "new-input"
  | "pending-input"
  | "session-unavailable"
  | "execution-failed"
  | "prerequisite-unavailable";

/** Safe process-local progress; it is never a queue to restart. */
export type ExecutionAdvancePayload = {
  readonly requestId: string;
  readonly rootId: string;
  readonly round: number;
  readonly limit: number;
  readonly turnId?: string;
} & (
  | { readonly phase: "waiting" | "running" }
  | { readonly phase: "stopped"; readonly reason: ExecutionAdvanceStopReason }
);

export interface ExecutionRoundCompletedPayload extends ExecutionCompletedPayload {
  readonly requestId: string;
  readonly rootId: string;
  readonly turnId: string;
  /** Zero for the root and opening; positive for additional executions. */
  readonly round: number;
  readonly limit: number;
  readonly resyncRequired?: boolean;
}

export interface RuntimeStartedPayload {
  readonly runtimeId: string;
  readonly pluginId: string;
  /** This run's identity; the terminal `runtime.*` events carry the same id. */
  readonly runId?: string;
  readonly kind: string;
  readonly label?: string;
  /** Stage at execution time; absent for event/manual runtimes. */
  readonly stage?: Stage;
  /** This run continues a suspended runtime; absent for a fresh dispatch. */
  readonly resumed?: true;
  /** Original invocation of this suspension chain, assigned by the kernel. */
  readonly resumeSourceRunId?: string;
}

/** A staged runtime was queued beyond its source turn's foreground barrier. */
export interface RuntimeDeferredPayload {
  readonly runtimeId: string;
  readonly pluginId: string;
  readonly jobId: string;
  readonly sourceTurnId: string;
}

export interface RuntimeLifecyclePayload {
  readonly runtimeId: string;
  readonly pluginId: string;
  /** The turn the run belongs to; nested runs share their parent's. */
  readonly turnId?: string;
  /** The run itself: a runtime can run nested and at top level in one turn. */
  readonly runId?: string;
  readonly status: string;
  readonly durationMs?: number;
  /** How the agent loop ended; agent runtimes only. */
  readonly stopReason?: import("./execution.js").StopReason;
}

export interface RuntimeFailedPayload extends RuntimeLifecyclePayload {
  readonly error?: string;
  readonly errorKind?: ProviderFailureKind;
  readonly failureTarget?: import("./execution.js").RuntimeResult["failureTarget"];
}

/** What a step note records; never a tool name or any model content. */
export type StepNoteKind =
  | "output-rejected"
  | "submission-only"
  | "loop-perturbation"
  | "late-steering"
  | "tool-activated"
  | "tool-narrowed";

/** Something the loop did inside one step that is not a stop. */
export interface StepNote {
  readonly kind: StepNoteKind;
  /** Safe output rejection category; never candidate or reviewer text. */
  readonly reason?:
    | "invalid-json"
    | "invalid-output"
    | "missing-submission"
    | "required-work"
    | "review-rejected"
    | "submission-batch"
    | "superseded";
  /** Number of rejected responses so far in this loop. */
  readonly attempt?: number;
  /** How many tools or messages the note is about, when that applies. */
  readonly count?: number;
  /** `tool-narrowed`: names the hook gave that were not offered this step. */
  readonly ignored?: number;
}

interface StepIdentity {
  readonly runtimeId: string;
  readonly pluginId: string;
  readonly turnId: string;
  readonly runId: string;
  /** 1-based step number, including the submission-only finalizer. */
  readonly step: number;
  /** Set on the finalizer step: only submit-output is offered. */
  readonly finalizer?: true;
}

/** An agent-loop step is about to call the model. */
export interface StepStartedPayload extends StepIdentity {
  /** The step limit in force for this step. */
  readonly maxSteps: number;
  /** Tools advertised to the model this step. */
  readonly toolCount: number;
  readonly toolChoice: "auto" | "required" | { readonly name: string };
}

/** An agent-loop step ended; emitted exactly once per started step. */
export interface StepCompletedPayload extends StepIdentity {
  readonly durationMs: number;
  readonly finishReason?: string;
  readonly usage?: import("./llm-adapter.js").LLMUsageSummary;
  readonly toolCalls: readonly {
    readonly name: string;
    readonly success: boolean;
  }[];
  readonly retries: readonly {
    readonly attempt: number;
    readonly reason: string;
  }[];
  readonly notes: readonly StepNote[];
  /** Set only on the step that ended the loop. */
  readonly stopReason?: import("./execution.js").StopReason;
}

export interface AssetProgressPayload {
  readonly phase: string;
  readonly assetId?: string;
  readonly percent?: number;
  readonly message?: string;
  readonly modality?: string;
  readonly pluginId?: string;
  readonly runtimeId?: string;
  readonly turnId?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface AssetGeneratedPayload {
  readonly asset: Readonly<Record<string, unknown>>;
  readonly turnId?: string;
  readonly runtimeId?: string;
  readonly pluginId?: string;
}

export interface EventEmittedPayload {
  readonly topic?: string;
  readonly type?: string;
  readonly eventType?: string;
  readonly data?: unknown;
  readonly pluginId?: string;
}

export interface WorldDimensionsChangedPayload {
  readonly worldId?: string;
}

/** One written or deleted row, as the client applies it to its own copy. */
export interface PluginDataChangedEntry {
  readonly namespace: string;
  readonly key: string;
  /** The row's public value; `null` for a delete. */
  readonly value: unknown;
  readonly operation: "set" | "delete";
}

export interface PluginDataChangedPayload {
  readonly pluginId: string;
  readonly changes: readonly PluginDataChangedEntry[];
}

export interface CharacterUpsertedPayload {
  readonly character: Readonly<Record<string, unknown>>;
  readonly runtimeId?: string;
  readonly pluginId?: string;
}

export interface CharacterSchemaChangedPayload {
  readonly schema: import("./world-model.js").CharacterSchemaRecord;
  readonly runtimeId?: string;
  readonly pluginId?: string;
}

export interface ErrorOccurredPayload {
  readonly message: string;
  /**
   * Optional stable error code (e.g. `"session_busy"`) that clients may use
   * for i18n/retry semantics. When absent, clients display `message` as-is.
   */
  readonly code?: string;
}

export interface TurnSuspendedPayload {
  readonly suspensionId: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly runtimeId?: string;
  readonly pluginId?: string;
  readonly suspendedAt?: string;
  readonly reason?: string;
  readonly resumeSchema?: unknown;
}

export interface TurnResumedPayload {
  readonly suspensionId: string;
  readonly turnId?: string;
  readonly runtimeId?: string;
  readonly pluginId?: string;
  readonly runId?: string;
  readonly resumeSourceRunId?: string;
}

export interface ProposalFailedPayload {
  /** Proposal envelope id that failed to commit. */
  readonly proposalId: string;
  /** Proposal type (e.g. `narrative.append`, `plugin.data`). */
  readonly proposalType: string;
  readonly runtimeId: string;
  readonly pluginId: string;
  readonly error: string;
}

/** A validated domain event exposed to the active action stream immediately
 * after `emit-event` succeeds. This is presentation-only speculative state:
 * durable consumers still run through the normal event chain and commit. */
export interface DomainEventPreviewedPayload {
  readonly runtimeId: string;
  readonly pluginId: string;
  readonly toolCallId: string;
  readonly topic: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export type CovelEvent =
  // Narrative
  | {
      readonly type: "narrative.completed";
      readonly payload: NarrativeCompletedPayload;
    }
  // Output drafts: written directly to the action stream, never traced
  | { readonly type: "output.draft"; readonly payload: OutputDraftPayload }
  | {
      readonly type: "output.retracted";
      readonly payload: OutputRetractedPayload;
    }
  | {
      readonly type: "output.accepted";
      readonly payload: OutputAcceptedPayload;
    }
  // Interaction
  | {
      readonly type: "interaction.requested";
      readonly payload: InteractionRequestedPayload;
    }
  // UI render parts
  | { readonly type: "ui.rendered"; readonly payload: UiRenderedPayload }
  | { readonly type: "ui.part.update"; readonly payload: CovelEventPayload }
  // Execution lifecycle
  | {
      readonly type: "execution.started";
      readonly payload: ExecutionStartedPayload;
    }
  | {
      readonly type: "runtime.started";
      readonly payload: RuntimeStartedPayload;
    }
  | {
      readonly type: "runtime.deferred";
      readonly payload: RuntimeDeferredPayload;
    }
  | {
      readonly type: "runtime.completed";
      readonly payload: RuntimeLifecyclePayload;
    }
  | { readonly type: "runtime.failed"; readonly payload: RuntimeFailedPayload }
  | {
      readonly type: "runtime.skipped";
      readonly payload: RuntimeLifecyclePayload;
    }
  | {
      readonly type: "execution.completed";
      readonly payload: ExecutionCompletedPayload;
    }
  | {
      readonly type: "execution.round.completed";
      readonly payload: ExecutionRoundCompletedPayload;
    }
  | {
      readonly type: "execution.advance";
      readonly payload: ExecutionAdvancePayload;
    }
  // Asset lifecycle
  | { readonly type: "asset.progress"; readonly payload: AssetProgressPayload }
  | {
      readonly type: "asset.generated";
      readonly payload: AssetGeneratedPayload;
    }
  // Records / events
  | { readonly type: "event.emitted"; readonly payload: EventEmittedPayload }
  | {
      readonly type: "domain-event.previewed";
      readonly payload: DomainEventPreviewedPayload;
    }
  // World
  | {
      readonly type: "world.dimensions.changed";
      readonly payload: WorldDimensionsChangedPayload;
    }
  // Plugin data
  | {
      readonly type: "plugin-data.changed";
      readonly payload: PluginDataChangedPayload;
    }
  // Character
  | {
      readonly type: "ui.slot.changed";
      readonly payload: {
        readonly slot: string;
        readonly key?: string;
        readonly value: unknown;
        readonly revision: string;
      };
    }
  | {
      readonly type: "ui.slot.preview";
      readonly payload: {
        readonly slot: string;
        readonly key?: string;
        readonly value: unknown;
        readonly revision: string;
        readonly turnId: string;
      };
    }
  | {
      readonly type: "ui.slot.cleared";
      readonly payload: { readonly turnId: string };
    }
  | {
      readonly type: "character-schema.changed";
      readonly payload: CharacterSchemaChangedPayload;
    }
  | { readonly type: "dimensions.changed"; readonly payload: CovelEventPayload }
  | {
      readonly type: "dimensions.settlement.changed";
      readonly payload: CovelEventPayload;
    }
  | {
      readonly type: "character.upserted";
      readonly payload: CharacterUpsertedPayload;
    }
  | {
      readonly type: "proposal.failed";
      readonly payload: ProposalFailedPayload;
    }
  | {
      readonly type: "operation.failed";
      readonly payload: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly count: number;
        readonly messages: readonly {
          readonly messageId: string;
          readonly count: number;
        }[];
      };
    }
  // System
  | { readonly type: "error.occurred"; readonly payload: ErrorOccurredPayload }
  // Suspend / Resume
  | { readonly type: "turn.suspended"; readonly payload: TurnSuspendedPayload }
  | { readonly type: "turn.resumed"; readonly payload: TurnResumedPayload }
  // Snapshot / Fork
  | {
      readonly type: "state.snapshot.created";
      readonly payload: CovelEventPayload;
    }
  | { readonly type: "session.forked"; readonly payload: CovelEventPayload }
  // Runtime-internal trace events. These are forwarded onto the action stream
  // (see COVEL_EVENT_META) but the web action handler intentionally ignores
  // them — they drive the /debug timeline via the subscription channel.
  | { readonly type: "tool.calling"; readonly payload: CovelEventPayload }
  | { readonly type: "tool.completed"; readonly payload: CovelEventPayload }
  | { readonly type: "tool.failed"; readonly payload: CovelEventPayload }
  | { readonly type: "llm.calling"; readonly payload: CovelEventPayload }
  | { readonly type: "llm.responded"; readonly payload: CovelEventPayload }
  | { readonly type: "step.started"; readonly payload: StepStartedPayload }
  | { readonly type: "step.completed"; readonly payload: StepCompletedPayload }
  | { readonly type: "message.completed"; readonly payload: CovelEventPayload }
  | { readonly type: "block.emitted"; readonly payload: CovelEventPayload }
  | { readonly type: "hook.fired"; readonly payload: CovelEventPayload }
  | { readonly type: "hook.rewrote"; readonly payload: CovelEventPayload }
  | { readonly type: "hook.aborted"; readonly payload: CovelEventPayload }
  | {
      readonly type: "plugin.service.completed";
      readonly payload: CovelEventPayload;
    }
  // Slash-command lifecycle. Composer and plugin JSON-render UI actions share
  // this exact trace shape; `payload.source` is the only entry-point marker.
  | { readonly type: "command.invoked"; readonly payload: CovelEventPayload }
  | { readonly type: "command.completed"; readonly payload: CovelEventPayload }
  | { readonly type: "command.failed"; readonly payload: CovelEventPayload }
  // Recursive-runtime trace events (TurnEmitter). Subscription-channel only —
  // NOT forwarded to the action stream (forwardToActionStream: false), so they
  // never reach the frontend action handler. Listed here so every framework
  // TurnEmitter emit type is a closed-union member and `emit()` can be typed
  // `CovelEventType`.
  | { readonly type: "recursive.calling"; readonly payload: CovelEventPayload }
  | {
      readonly type: "recursive.completed";
      readonly payload: CovelEventPayload;
    }
  | { readonly type: "recursive.failed"; readonly payload: CovelEventPayload }
  // Sub-agent trace events (TurnEmitter): one sub-agent run of `ctx.agents.run`
  // or `delegate`. Trace-only (forward:false). The sub-agent's own step, LLM
  // and tool events carry `subagentCallId` / `parentCallId` / `parentRuntimeId`
  // so /debug can rebuild the call tree.
  | { readonly type: "subagent.started"; readonly payload: CovelEventPayload }
  | { readonly type: "subagent.completed"; readonly payload: CovelEventPayload }
  | { readonly type: "subagent.failed"; readonly payload: CovelEventPayload }
  | {
      readonly type: "subagent.writes-dropped";
      readonly payload: CovelEventPayload;
    }
  // Function-runtime trace events (TurnEmitter). `function.*` mark the handler
  // boundary (forward:false, like runtime.started/completed); `gateway.*` wrap
  // the function-runtime `ctx.gateway` provider calls (forward:true, mirroring
  // llm.calling/responded) so a function runtime's LLM usage is as visible in
  // the timeline as an agent runtime's. Emitted from
  // packages/runtime/src/function-runtime/gateway-trace.ts + turn-function-runtime.ts.
  | { readonly type: "function.executing"; readonly payload: CovelEventPayload }
  | { readonly type: "function.completed"; readonly payload: CovelEventPayload }
  | {
      readonly type: "presentation.completed";
      readonly payload: PresentationCompletedPayload;
    }
  | { readonly type: "gateway.calling"; readonly payload: CovelEventPayload }
  | { readonly type: "gateway.responded"; readonly payload: CovelEventPayload }
  | { readonly type: "gateway.failed"; readonly payload: CovelEventPayload }
  // Plugin-utils provider-call trace. Wraps
  // ctx.utils.fetchWithRetry — the wire image plugins own. Trace-only
  // (forward:false): polling can be high-frequency, so keep it off the action
  // stream; /debug reads it from trace_events + the subscription channel.
  | {
      readonly type: "utils.fetch.calling";
      readonly payload: CovelEventPayload;
    }
  | {
      readonly type: "utils.fetch.responded";
      readonly payload: CovelEventPayload;
    }
  | {
      readonly type: "utils.fetch.failed";
      readonly payload: CovelEventPayload;
    }
  // Prompt-assembly hard prune (TurnEmitter). Emitted once per runtime when the
  // assembled context did not fit the slot budget and history had to be dropped,
  // so /debug can explain a turn that lost context instead of silently losing it.
  // Trace-only (forward:false) — the player-facing stream is unaffected.
  | { readonly type: "context.pruned"; readonly payload: CovelEventPayload }
  // The notes a `story-context@1` reader received and the ones left out, with
  // their estimated tokens (TurnEmitter). Emitted once per reader run that
  // had any contribution. Trace-only (forward:false).
  | {
      readonly type: "story-context.selected";
      readonly payload: CovelEventPayload;
    }
  // History compaction attempt that failed (TurnEmitter): carries the reason
  // and the count of consecutive failures. Trace-only (forward:false).
  | {
      readonly type: "context.compaction.failed";
      readonly payload: CovelEventPayload;
    }
  // A commit whose data is stored but whose post-commit events could not all be
  // published (TurnEmitter). The server resets subscribers so they re-read;
  // trace-only (forward:false), so /debug shows why a client resynchronised.
  | {
      readonly type: "commit.fanout.failed";
      readonly payload: CovelEventPayload;
    }
  // Kernel job-status channel (append-only). Emitted whenever a long-running
  // function runtime reports progress via `ctx.progress` — the sole real-time
  // exception to effects isolation. Forwarded to the action stream so media
  // generation progress reaches the client live. Payload is the full record.
  // The runtime job worker reports queued/background job lifecycle here too.
  | { readonly type: "job-status.updated"; readonly payload: JobStatusRecord }
  | {
      readonly type: "plugin.fault.counted";
      readonly payload: {
        readonly sessionId: string;
        readonly pluginId: string;
        readonly reason: import("./execution.js").PluginFaultReason;
        readonly consecutiveFaults: number;
      };
    }
  | {
      readonly type: "plugin.fault.latched";
      readonly payload: {
        readonly sessionId: string;
        readonly pluginId: string;
        readonly reason: import("./execution.js").PluginFaultReason;
      };
    }
  | {
      readonly type: "plugin.fault.cleared";
      readonly payload: {
        readonly sessionId: string;
        readonly pluginId: string;
        readonly by: "clean-run" | "player";
      };
    }
  | {
      readonly type: "branch.switched";
      readonly payload: {
        readonly sessionId: string;
        readonly activeNodeId: string | null;
        readonly previousActiveNodeId: string | null;
        readonly reason?: "rewrite-rollback";
        readonly branchEpoch: number;
      };
    }
  | {
      readonly type: "branch.updated";
      readonly payload: {
        readonly sessionId: string;
        readonly activeNodeId: string | null;
        readonly branchEpoch: number;
        readonly reason: "commit" | "rename" | "delete" | "tail";
      };
    };

/** The closed vocabulary of every server→client event name. */
export type CovelEventType = CovelEvent["type"];

export interface CovelEventMeta {
  /**
   * When true, an out-of-band EventBus event of this type is forwarded onto
   * the per-turn action SSE stream (`POST /api/actions`). Drives the server's
   * forwarding whitelist — see `FORWARDED_EVENT_TYPES`.
   */
  readonly forwardToActionStream: boolean;
}

/** Settled presentation diagnostics, validated by the shared public schema. */
export type PresentationCompletedPayload =
  import("../schemas/presentation.js").PresentationCompletion &
    CovelEventPayload;

/**
 * Per-event metadata, keyed by event name. The `satisfies Record<...>` clause
 * makes this map exhaustive over `CovelEventType`: adding a union member
 * without a meta entry (or a meta entry without a union member) fails to
 * compile. This is the knob that turns "add an SSE event" into a one-place,
 * compiler-enforced change.
 */
export const COVEL_EVENT_META = {
  "plugin.fault.counted": { forwardToActionStream: false },
  "plugin.fault.latched": { forwardToActionStream: true },
  "plugin.fault.cleared": { forwardToActionStream: true },
  "narrative.completed": { forwardToActionStream: false },
  "output.draft": { forwardToActionStream: false },
  "output.retracted": { forwardToActionStream: false },
  "output.accepted": { forwardToActionStream: false },
  "interaction.requested": { forwardToActionStream: false },
  "ui.rendered": { forwardToActionStream: true },
  "ui.part.update": { forwardToActionStream: false },
  "execution.started": { forwardToActionStream: false },
  "runtime.started": { forwardToActionStream: false },
  // Written directly by the action route. Persistent EventBus subscribers may
  // still observe it; the forwarding flag only prevents a duplicate SSE event.
  "runtime.deferred": { forwardToActionStream: false },
  "runtime.completed": { forwardToActionStream: false },
  "runtime.failed": { forwardToActionStream: false },
  "runtime.skipped": { forwardToActionStream: false },
  "execution.completed": { forwardToActionStream: false },
  "execution.round.completed": { forwardToActionStream: false },
  "execution.advance": { forwardToActionStream: false },
  "asset.progress": { forwardToActionStream: true },
  "asset.generated": { forwardToActionStream: false },
  "event.emitted": { forwardToActionStream: false },
  "domain-event.previewed": { forwardToActionStream: true },
  "world.dimensions.changed": { forwardToActionStream: true },
  "plugin-data.changed": { forwardToActionStream: true },
  "character.upserted": { forwardToActionStream: true },
  "character-schema.changed": { forwardToActionStream: true },
  "dimensions.changed": { forwardToActionStream: true },
  "dimensions.settlement.changed": { forwardToActionStream: true },
  "ui.slot.changed": { forwardToActionStream: true },
  "ui.slot.preview": { forwardToActionStream: true },
  "ui.slot.cleared": { forwardToActionStream: true },
  // Commit event written directly onto the action stream (not via the eventBus
  // forward path), so forwardToActionStream stays false — the flag only governs
  // eventBus→action-stream forwarding, which this event does not use.
  // Direct write onto the action stream by the commit-owning route (like
  // the flag only governs eventBus forwarding.
  "proposal.failed": { forwardToActionStream: false },
  "operation.failed": { forwardToActionStream: false },
  "error.occurred": { forwardToActionStream: false },
  "turn.suspended": { forwardToActionStream: true },
  "turn.resumed": { forwardToActionStream: true },
  "state.snapshot.created": { forwardToActionStream: false },
  "session.forked": { forwardToActionStream: false },
  "tool.calling": { forwardToActionStream: true },
  "tool.completed": { forwardToActionStream: true },
  "tool.failed": { forwardToActionStream: true },
  "llm.calling": { forwardToActionStream: true },
  "llm.responded": { forwardToActionStream: true },
  "step.started": { forwardToActionStream: true },
  "step.completed": { forwardToActionStream: true },
  // Accepted computation is trace-only; narrative.completed follows commit.
  "message.completed": { forwardToActionStream: false },
  "block.emitted": { forwardToActionStream: true },
  "hook.fired": { forwardToActionStream: true },
  "hook.rewrote": { forwardToActionStream: false },
  "hook.aborted": { forwardToActionStream: true },
  "plugin.service.completed": { forwardToActionStream: false },
  // Command lifecycle is consumed by traces/debug, not the gameplay stream.
  "command.invoked": { forwardToActionStream: false },
  "command.completed": { forwardToActionStream: false },
  "command.failed": { forwardToActionStream: false },
  // Subscription-channel-only trace events — intentionally NOT forwarded to the
  // action stream (behaviour preserved from before they joined the union).
  "recursive.calling": { forwardToActionStream: false },
  "recursive.completed": { forwardToActionStream: false },
  "recursive.failed": { forwardToActionStream: false },
  // Sub-agent runs — trace-only, like recursive.*.
  "subagent.started": { forwardToActionStream: false },
  "subagent.completed": { forwardToActionStream: false },
  "subagent.failed": { forwardToActionStream: false },
  "subagent.writes-dropped": { forwardToActionStream: false },
  // Function-runtime trace events (see CovelEvent union). function.* mark the
  // handler boundary (trace-only); gateway.* wrap provider calls and forward to
  // the action stream for agent/function parity with llm.calling/responded.
  "function.executing": { forwardToActionStream: false },
  "function.completed": { forwardToActionStream: false },
  "presentation.completed": { forwardToActionStream: false },
  "gateway.calling": { forwardToActionStream: true },
  "gateway.responded": { forwardToActionStream: true },
  "gateway.failed": { forwardToActionStream: true },
  // Plugin-utils fetch trace — trace-only (not forwarded; can be high-frequency).
  "utils.fetch.calling": { forwardToActionStream: false },
  "utils.fetch.responded": { forwardToActionStream: false },
  "utils.fetch.failed": { forwardToActionStream: false },
  // Prompt-budget prune trace — /debug only.
  "context.pruned": { forwardToActionStream: false },
  // Story-context selection of one reader run — /debug only.
  "story-context.selected": { forwardToActionStream: false },
  // History compaction failure and post-commit publish failure — /debug only.
  "context.compaction.failed": { forwardToActionStream: false },
  "commit.fanout.failed": { forwardToActionStream: false },
  // Kernel job-status progress — forwarded live so media-generation progress
  // reaches the client without waiting for the domain commit.
  "job-status.updated": { forwardToActionStream: true },
  // In-session turn-tree branch updates.
  "branch.switched": { forwardToActionStream: true },
  "branch.updated": { forwardToActionStream: true },
} satisfies Record<CovelEventType, CovelEventMeta>;

/**
 * Event types forwarded from the out-of-band EventBus onto the per-turn action
 * SSE stream. DERIVED from `COVEL_EVENT_META` — the server must consume this
 * rather than hand-maintain a parallel Set (the previous `FORWARDED_SUBTYPES`).
 */
export const FORWARDED_EVENT_TYPES: ReadonlySet<CovelEventType> = new Set(
  (
    Object.entries(COVEL_EVENT_META) as ReadonlyArray<
      readonly [CovelEventType, CovelEventMeta]
    >
  )
    .filter(([, meta]) => meta.forwardToActionStream)
    .map(([type]) => type),
);

export interface ProtocolEvent {
  readonly id: string;
  readonly type: CovelEventType;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly source?: { readonly pluginId: string; readonly runtimeId: string };
  readonly payload: Readonly<Record<string, unknown>>;
  readonly timestamp: string;
}

// ── Session Snapshot (for restore/reconnection) ─────────────────

/**
 * Keyset cursor for pagination toward older entries over an append-only, time-ordered log.
 * The `(createdAt, id)` tuple is a total order even when rows share a
 * millisecond, so paging by it never skips or repeats a row. Pass it as the
 * `before` position to fetch the page immediately older than the current one.
 */
export interface TimeCursor {
  readonly createdAt: string;
  readonly id: string;
}

/** Opaque cursor exposed by paginated HTTP APIs. */
export type PageCursor = string;

/**
 * A keyset page of an append-only log. `items` are oldest-first; `nextCursor`
 * is the position to request the next (older) page, or `null` when the returned
 * window already reaches the start of history.
 */
export interface CursorPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: PageCursor | null;
}

/** Read-only recovery state for the latest foreground action. */
export interface SessionExecutionStatus {
  readonly advance?: ExecutionAdvancePayload;
  /**
   * `unknown`: the server could not check (its lock pool had no connection
   * free). A turn may be running; the client checks again later and neither
   * retries nor finishes anything until it knows.
   */
  readonly state:
    "idle" | "running" | "completed" | "failed" | "interrupted" | "unknown";
  /** A stopped, uncommitted turn remains retryable through the failed state. */
  readonly abortReason?: string;
  readonly turnId?: string;
  readonly requestId?: string;
  readonly startedAt?: string;
  /**
   * The flow the foreground action belongs to: a player turn or the opening
   * continuation. A retry reads it to decide how to run again. It is not the
   * `ExecutionOrigin` of the turn result: a runtime retry is stored as
   * `manual` there and keeps the flow of its source turn here.
   */
  readonly origin?: "player" | "continuation";
  /**
   * An explicit retry uses a new requestId and includes recoverFromTurnId.
   * Player actions retain inputMessageId to commit the original durable input.
   */
  readonly retry?: {
    readonly type:
      | "start_session"
      | "submit_actions"
      | "retry_turn"
      | "retry_failed_runtimes"
      | "retry_runtime";
    readonly payload: Readonly<Record<string, unknown>>;
  };
}

/**
 * True while a turn may still be running: the server saw one (`running`) or
 * could not check (`unknown`). Neither allows a retry, finishing the turn's
 * steps or dropping its unsaved text.
 */
export function executionMayBeRunning(
  status: SessionExecutionStatus | null | undefined,
): boolean {
  return status?.state === "running" || status?.state === "unknown";
}

export interface SessionSnapshot {
  readonly dimensions: import("@covel/plugin-handlers-utils/dimensions").DimensionSnapshot;
  readonly dimensionProviderPluginId?: string;
  readonly dimensionSettlements?: readonly import("@covel/plugin-handlers-utils/dimensions").DimensionSettlementSummary[];
  readonly dimensionRecovery?: import("@covel/plugin-handlers-utils/dimensions").DimensionRecovery;
  readonly session: {
    readonly id: string;
    readonly worldId?: string;
    readonly phase: "setup" | "playing";
    readonly completedPlayerTurns: number;
    readonly setupRuntimes: Readonly<Record<string, SetupRuntimeState>>;
    readonly locale?: string;
    readonly branchEpoch?: number;
  };
  readonly messages: readonly SnapshotMessage[];
  /**
   * Cursor for loading messages older than `messages` (which is the most-recent
   * window, not the full history). `null` when the window already reaches the
   * start of the chat — i.e. there is nothing older to load.
   */
  readonly messagesCursor?: PageCursor | null;
  /**
   * The forms, choices and confirmations of the turns in `messages` that the
   * player already answered through a `submit_actions` answer, with the
   * values the server stored. Answers to older turns are left out. An
   * entry is written in the transaction that starts the follow-up turn, so
   * each one has a turn. The client marks the matching message blocks as
   * answered from this, so a reload or a second tab shows the same state as
   * the browser that submitted.
   */
  readonly submittedInteractions: readonly SnapshotSubmittedInteraction[];
  readonly characters: readonly SnapshotCharacter[];
  readonly executionSteps: readonly SnapshotTraceEvent[];
  readonly execution?: SessionExecutionStatus;
  /**
   * Subscription cursor (`${epoch}:${seq}`) of the newest event published
   * before this view was read; set by `GET /api/sessions/:id/view`. A
   * subscription that connects with it as `lastEventId` receives every event
   * the view may not include. A stream opened without a cursor whose
   * `system.connected` head is past it, or in another epoch, has missed
   * events and must read the session again.
   */
  readonly eventCursor?: string | null;
  readonly plugins: readonly SnapshotPluginStatus[];
  /** Character attribute schema from world-data-provider plugin (if available). */
  readonly characterSchema?: Readonly<Record<string, unknown>> | null;
}

export interface SnapshotSubmittedInteraction {
  readonly turnId: string;
  readonly interactionId: string;
  readonly values: Readonly<Record<string, unknown>>;
}

export interface SnapshotMessage {
  readonly id: string;
  readonly role: string;
  readonly content: string;
  readonly turnId?: string;
  readonly runtimeId?: string;
  readonly kind?: string;
  readonly block?: Readonly<Record<string, unknown>>;
  /** Immutable notice about attached operations at this story's commit. */
  readonly operationFailures?: import("../schemas/story-operation-failures.js").StoryOperationFailures;
  /** A story message's segments; see `Message.segments`. */
  readonly segments?: readonly StoryMessageSegment[];
  /** A player's message: the resolved actions it carried; see `Message.actions`. */
  readonly actions?: readonly TurnAction[];
  readonly createdAt: string;
}

export interface SnapshotCharacter {
  readonly id: string;
  readonly name: string;
  /** Other names of the same person; absent when there are none. */
  readonly aliases?: readonly string[];
  readonly type: string;
  readonly description?: string;
  readonly fields?: Readonly<Record<string, unknown>>;
}

export interface SnapshotTraceEvent {
  readonly type: string;
  readonly turnId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly timestamp: string;
}

export interface SnapshotPluginStatus {
  /** Live session projection only; never part of a saved snapshot. */
  readonly paused?: {
    readonly reason: import("./execution.js").PluginFaultReason;
  };
  readonly id: string;
  readonly displayName: import("./world.js").I18nText;
  readonly active: boolean;
  /** Named stage; absent for event/manual/UI-only plugins. */
  readonly stage?: import("./runtime-scheduling.js").Stage;
}
