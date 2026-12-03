# SSE protocol

This page explains how a client and the Covel server talk to each other: what requests the client sends, what events the server pushes, what data each event carries, and how a client recovers after a dropped connection.

It is for three kinds of readers: people who write their own client, people who embed the Covel runtime in their own host, and people who change the bundled web app or the server. If you only write plugins, you rarely need this page. The events a plugin can emit are in the [tools reference](./tools.md). The full HTTP API is in [api.md](./api.md).

The type definitions are in `packages/shared/src/types/protocol.ts`.

## Declarative approval semantics

Plugin summaries require host-derived `executionMode`. Fresh `declarative` status skips code/runtime prompts during creation, enable and runtime calls without recording grants. `serverCodeApproved` still reports real grants; `approvalRequired` no longer marks these packages as pending. `code` and `unknown` use normal admission. Obsolete approvals return `409 approval_obsolete`; the browser treats it as consumed without a grant, and callers allowing the operation retry enable/run under current policy with their session navigation checks intact. See [API state](./api.md#declarative-plugin-api-state) for field definitions.

There is no new SSE event or wildcard RPC grant. Per-action, tool, provider and content-bound sandbox session-read authorization remain independent. Model-use messaging is information before enable, not runtime permission or cost consent.

## Architecture overview

All communication falls into three groups:

| Group   | Direction       | Form                                                                                                 |
| ------- | --------------- | ---------------------------------------------------------------------------------------------------- |
| Command | client → server | A request such as `POST`. It changes state. The answer is JSON (returned at once) or SSE (streamed). |
| Event   | server → client | Two separate SSE streams, see the table below.                                                       |
| Query   | client → server | A `GET` request. It only reads. It returns a normal REST JSON answer.                                |

SSE is the way the server keeps pushing text over one HTTP connection. Covel has two SSE streams, and their formats differ:

|                       | Main channel `POST /api/actions`                             | Side channel `GET /api/events/stream`                                                                                                                                |
| --------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Purpose               | Events during one player action (one turn)                   | Ongoing subscription outside a turn: background jobs, changes made elsewhere                                                                                         |
| Frame shape           | Only `data:` lines, **no `event:` header**                   | Named events: `event: <type>\ndata: ...`                                                                                                                             |
| Outer structure       | `SseEnvelope` (`requestId` / `traceId` / `flowId` / `seq` …) | `ProtocolEvent` (`id` / `source` …)                                                                                                                                  |
| How a client reads it | `fetch` + `ReadableStream`, reading `data:` lines one by one | `fetch` reads the stream and dispatches by the `event:` header                                                                                                       |
| Other                 | The stream ends when the action ends                         | Subscribed by topic. The server sends `system.connected` on connect and `system.heartbeat` every 30 seconds. A reconnect with `lastEventId` can replay missed events |

> [!WARNING]
> Frames on `/api/actions` have no `event:` header. So `EventSource.addEventListener('narrative.completed', …)` **never** fires on this stream. To read events inside a turn, use `sendAction` in `apps/web/src/services/api/actions.ts` (it parses a ReadableStream), or call `fetch()` yourself and read the `data:` lines. Subscribing by event name only works for `/api/events/stream`.

## Host execution and commit boundary

This section is for people who embed `@covel/runtime` in their own service. The core rule is one sentence: **a successful execution does not mean a successful commit**. An execution first works out its result. Then the host writes that result to storage. The result only counts once the write succeeds.

### Execution and commit are two steps

`@covel/runtime.executeTurn` and `resumeSuspendedRuntime` return `{ result, commit }`:

- `result` is the execution result you can use to answer the client.
- `commit` is the full commit plan, which stays in the host's hands. It holds the top-level and nested results, the pending commands, the conversation journal, the suspension records, a snapshot of the Hook settings, the responsibility for counting turns, and the output schemas loaded during execution.

The host completes the commit by calling `commitExecution({ execution, store, completion, ...services })`. The host does not collect these fields itself, and the commit does not load plugins again. The public execution entry points require `deps.store`.

In `extraInTx`, the host queues `CommitIsolation.deferredFollowers` and `deferredRuntimeJobs`. The kernel has already filtered the work by its actual producer and updated the deferred jobs' inputs. A resumed execution follows the same rule; the host does not match jobs to producer IDs. `deferredRuntimeJobs` is absent when none were planned and empty when all planned jobs were filtered out.

```ts
const execution = await executeTurn(input, runtimes, deps);
const outcome = await commitExecution({
  store: deps.store,
  execution,
  completion: {
    kind: "turn",
    turnId: execution.result.turnId,
    durationMs: execution.result.durationMs,
  },
  // This host has no job queue; see the host responsibilities below.
  enqueueReleasedJobsInTx: refuseReleasedJobs,
});
// Respond only after interpreting the durable commit outcome.
return { result: execution.result, committed: outcome.status === "committed" };
```

> [!IMPORTANT]
> Send only `result` to the client. Never send `commit`, and never accept a `commit` from the client. Neither one carries a finishing function.

### What the host is responsible for

- Authentication, the session lock, request cancellation, and the claim for execution and resume are still the host's job. The calls above must follow the host's own locking policy.
- The player's identity for this turn is passed explicitly in `input.logicalTurnId`.
- While a suspension record exists, turn counting is deferred. The last successful resume of the same logical turn is counted once, through the ledger. A failed resume cannot confirm a continuation.
- A background execution re-checks the enabled plugin set under the commit lock. It narrows the Hook scope through `commitExecution.activePluginIds`. This parameter can only filter plugins already recorded during execution. It cannot add a plugin that was enabled later. Settings still use the snapshot taken during execution.
- A suspended turn holds its background jobs back. A commit can end another suspended turn: a new suspension replaces an older one of the same runtime, or the run a continuation came from is dropped at commit. The jobs that turn held back are then queued in the same transaction. The host must pass `commitExecution.enqueueReleasedJobsInTx` to queue them. A host with no job queue passes `refuseReleasedJobs`, exported by `@covel/runtime`: such a commit rolls back, and no job is lost.

### When a commit does not happen

- The commit plan keeps the reason a TurnStart Hook vetoed the turn, and any cancellation seen during execution.
- For such an execution, `commitExecution` returns a failure. It stops before the domain transaction, does not allow the host's `extraInTx` writes, and produces no successful completion event or snapshot. Client input that was already saved stays.
- When an execution ends without a commit, the client removes the assistant content that this execution produced, and keeps the player's input.
- Local input echoes claim a `turnId` by the action’s `requestId`. Rejected input cannot be claimed by a later action; echoes cannot supply a history pagination cursor until replaced by authoritative messages.
- A successful result that declares `output.recordAs` must have the output schema recorded during execution. A missing dependency rolls back the whole commit. It does not quietly skip the export. The loaded schema still controls how each exported value is checked, how media is organized, and how revision conflicts are handled, as described in the [transactions contract](./transactions.md).

### Suspend and resume

- When a function runtime suspends, the continuation saves the commands not yet committed, the input, the exported bindings, and the activation.
- A resume uses these frozen snapshots. Commands not yet committed can still be read by the resumed run, and they are committed together, atomically, if the resume succeeds.
- A failed resume discards these domain writes.
- A continuation saves no `ctx.recursiveCall` child results: a handler that called it cannot suspend, and a nested run cannot suspend either; see [Nested calls](./plugins.md#nested-calls-ctxrecursivecall).
- An agent continuation saves ordinary steps used, the current step ceiling, correction counts and ceilings, rejection count, activated deferred tools, the admitted output schema and required-work rules, and prompt segments. Executor-owned business results are saved separately to restore required-work evidence and effects. Resume cannot raise the saved step or correction ceilings and does not assemble context again. Reply text, rejected candidates and public tool records do not prove acceptance.
- The continuation also records the number of player turns in the history and the plugin version at the moment of the suspension. If either has changed at resume time, the suspended item is voided and does not run; see [Out-of-date suspended items](./api.md#out-of-date-suspended-items).
- A resumed run can suspend again. The new suspended item continues the same execution, and the original execution's identity, logical turn and held-back background jobs move to it; see [Suspending again](./api.md#suspending-again).
- A resumed run sends `runtime.started` as usual, with `resumed: true`. `PreRuntime` and `PostContextAssembly` do not fire again; `PostRuntime` does not fire on a suspension and fires once at the real end; see [Hooks](./hooks.md#postruntime).

> [!WARNING]
> This format change requires recreating active development agent continuations and snapshots/checkpoints containing them. Committed story history remains valid. Saved completing-tool output and steered prose are removed without a migration.

### Commands produced by tools

For the `PluginToolResult` that a tool author returns, see the [tool result protocol](./tools.md). After the kernel unpacks it, it puts the commands into `RuntimeResult.pendingProposals` and keeps the business content in `output`. Commands do not appear in the public execution result, and they do not appear in the saved turn history.

The return value of `executeTurn` is the `{ result, commit }` shown above, not `TurnResult`. `collectExecutionJournal` and `collectExecutionSuspensions` are not public APIs.

### A few rules for concurrency

- Session creation freezes the preparation plan for its own world. Changes to other worlds or unrelated plugins do not invalidate it. See the [API](./api.md) for stale-plan diagnostics and [world data receiver rules](./world-data.md#data-receivers) for the comparison scope.
- When a form is submitted during an execution, the mutual-exclusion check runs first, and only then does it try to take ownership of the stream. So it cannot take over the action stream that is in progress.
- An interjection that arrives after narration has ended is not accepted, because the model no longer has a chance to read it. The record saved for an interjection and the live message use the same identity.
- The SSE operations for generate, revise, and translate use a "only one running at a time" flag. The flag stays set until the stream callback finishes, including the cleanup phase.
- A background job that waits for the session lock keeps waiting after a timeout, and it responds to cancellation. An ordinary interactive request still returns "busy" when the lock times out.

## 1. Event types (CovelEvent)

Every event the server sends to the client is a member of **one union type**, `CovelEvent`, in `packages/shared/src/types/protocol.ts`. Each member has the shape `{ type; payload }`. The event names, the forwarding allowlist, and the frontend's exhaustiveness check all follow this type. The type of an event name is `CovelEventType`.

To add a new SSE event, change two places:

1. Add a member to `CovelEvent`.
2. Add a metadata entry in `COVEL_EVENT_META`.

The two are tied together by `satisfies Record<CovelEventType, CovelEventMeta>`. If you miss either one, the build fails.

The web app's route table `SSE_EVENT_ROUTES` (`apps/web/src/stores/session-store/sse-event-routes.ts`) is exhaustive over `CovelEventType` too: a new event must get a handler there, or be marked `"ignored"` explicitly, or the web app fails to compile.

The tables below list the stable event types. The two streams use the same set of `type` strings:

- `/api/events/stream` always sends them as named event frames (`event: <type>\ndata: ...`).
- `/api/actions` puts the type in `SseEnvelope.type`, and wraps it in a frame that has only `data:` lines.

`/api/actions` also forwards some runtime internal events and trace events (see "Forwarded runtime internal events" at the end of this chapter). They are also in `CovelEvent`. Whether they are forwarded is set by `COVEL_EVENT_META[type].forwardToActionStream`.

In the tables, "S→C" means sent from the server to the client.

### Narrative events

| Event type            | Direction | Description                  | Payload                                                                             |
| --------------------- | --------- | ---------------------------- | ----------------------------------------------------------------------------------- |
| `narrative.completed` | S→C       | Complete committed narrative | `{ content, kind, messageId, runtimeId, pluginId, segments?, unresolvedSpeakers? }` |

- `narrative.completed` and `runtime.started` carry `kind`; clients read it directly.
- A story becomes a message only after its durable commit. Submission acceptance and `runtime.completed` describe computation, and do not write a story. Rollback, refusal and cancellation produce no message; before the commit the player sees only drafts (see the next section).
- Actions, setup/opening, resume and state subscriptions use the same commit boundary. A resumed HTTP response returns committed events; recovery reads saved messages. Child output remains private to its parent until composition and commit.
- While waiting, runtime/step/tool/job events report progress. `step.completed.notes` can carry `output-rejected` with a safe reason and integer attempt count; it never carries reviewer text or arguments and implies no percentage.
- There is no `narrative.delta` and no host `onDelta` callback. Before the commit a story appears only as draft events.
- When a speaker or present name in the story could not be resolved to a character (no match, or more than one), `narrative.completed` carries `unresolvedSpeakers`: those names in order of first appearance; it is omitted when there are none.

### Draft events

While a story runtime writes `submit-output`, the server sends what it has written so far to the player as a draft. Drafts travel only on the `/api/actions` stream: they never enter traces, storage or the state subscription, and after a reconnect only the committed story is visible.

| Event type         | Direction | Description                                    | Payload                                                           |
| ------------------ | --------- | ---------------------------------------------- | ----------------------------------------------------------------- |
| `output.draft`     | S→C       | The draft written so far                       | `{ turnId, runtimeId, pluginId, draftId, mode, units, partial? }` |
| `output.retracted` | S→C       | This draft is void                             | `{ turnId, runtimeId, pluginId, draftId, reason }`                |
| `output.accepted`  | S→C       | The submission tool accepted it; awaits commit | `{ turnId, runtimeId, pluginId, draftId, units }`                 |

- Every event carries the whole draft, not a delta: the client replaces the old one with the new one, so missing a few in between changes nothing. When the server cannot write fast enough it keeps only the latest draft of the same `draftId`.
- `units` are the finished parts: `{ text, meta? }`. When the story output has `segments`, each segment is one unit and `meta` carries `kind` and `speaker`; otherwise the whole `narrativeOutput` is one unit. With `mode: "text"`, `partial` is the part being written.
- `draftId` identifies one attempt of one model request. On a retry, a provider switch or a rejected submission, `output.retracted` (`reason: "revising"`) comes first, then the new draft; when the runtime fails or suspends the `reason` is `"stopped"`.
- `output.accepted` is not a commit. It becomes a message when `narrative.completed` arrives; when the execution ends without a commit, the client drops every draft.
- Only story runtimes (`io.visibility: story`) whose output the model writes have drafts; `io.concealed`, `io.output.from` and function runtimes have none. Authors choose the granularity with `io.output.live`, and the player's "Show the story as it is written" can only be more cautious; see [plugins.md](./plugins.md).

### Interaction events

| Event type              | Dir. | Description                                               | Payload                                                    |
| ----------------------- | ---- | --------------------------------------------------------- | ---------------------------------------------------------- |
| `interaction.requested` | S→C  | Asks the player for input (form, choice, or confirmation) | `{ block: { id, type, data, meta }, runtimeId, pluginId }` |

### State events

| Event type               | Dir. | Description                                      | Payload                                            |
| ------------------------ | ---- | ------------------------------------------------ | -------------------------------------------------- |
| `event.emitted`          | S→C  | A committed game business event                  | `{ topic?, type?, eventType?, data?, pluginId? }`  |
| `domain-event.previewed` | S→C  | An instant preview of a validated business event | `{ runtimeId, pluginId, toolCallId, topic, data }` |

`domain-event.previewed` is a "preview", not "saved":

- It is sent right after the `emit-event` tool passes schema validation and produces `emittedEvents`. This is before the turn's event chain and the final transaction commit.
- It can only drive display effects that can be undone. It does not mean business state was saved, and it does not satisfy the runtime's bindings and gates.
- The web client does not store or read this event directly. The server projects it into `ui.slot.preview`; the client displays and clears previews through UI slot events.

This lets stage animations react while the narrative is still being generated, and the turn's transaction stays atomic.

### Execution lifecycle events

| Event type              | Dir. | Description                                                                                                                    | Payload                                                                                                                 |
| ----------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `execution.started`     | S→C  | A turn execution starts                                                                                                        | `{ runtimeCount }`                                                                                                      |
| `interaction.submitted` | S→C  | The interaction answer in `submit_actions` is saved and the next turn has started. Sent before that turn's `execution.started` | `{ interactionTurnId, results: [{ submissionId, interactionId, values, filledNarrative }], message?: { id, content } }` |
| `runtime.started`       | S→C  | One runtime starts                                                                                                             | `{ runtimeId, pluginId, kind, turnId, runId, label, stage?, resumed?, resumeSourceRunId? }`                             |
| `runtime.deferred`      | S→C  | A staged runtime was committed with the original turn and moved to the background                                              | `{ runtimeId, pluginId, jobId, sourceTurnId }`                                                                          |
| `runtime.completed`     | S→C  | One runtime completes                                                                                                          | `{ runtimeId, pluginId, turnId, runId, status, durationMs, stopReason? }`                                               |
| `runtime.failed`        | S→C  | One runtime fails                                                                                                              | `{ runtimeId, pluginId, turnId, runId, status, durationMs, error, errorKind?, failureTarget?, stopReason? }`            |
| `execution.completed`   | S→C  | The terminal state of the action request                                                                                       | `{ runtimeCount, resultCount, durationMs, committed, error?, abortReason?, resync? }`, each field explained below       |

`runtime.started.resumed` appears only on a run resumed from a suspended state, with value `true` and `resumeSourceRunId`: the original invocation ID read by the kernel from the continuation's `lifecycle.progressRunId`. Further suspensions and failed retries keep this source; each resume still has a new `runId`. Clients supersede earlier runs only within the same `(turnId, pluginId, runtimeId, resumeSourceRunId)` chain. Other invocations of that runtime still contribute to the summary status. Each run of one logical runtime has its own `runtime.started` and terminal event; the run that suspends ends with `status: "suspended"`. Traces, snapshots, browser checkpoints and local execution history retain the source identity.

Recreate development sessions, snapshots, browser checkpoints and local execution history that contain resume history without `resumeSourceRunId`. Clients do not infer ownership of old rows from runtime IDs and timestamps. The continuation's field shape is unchanged.

The suspended run ends with `runtime.completed` and `status: "suspended"`. The server then appends corrections for it: the final committed resume appends `success`; an admitted resume failure or rollback appends `runtime.failed`; abandonment, expiry or invalidation appends `runtime.skipped` with `reason: "suspension-abandoned"`. These corrections retain the original `(turnId, runtimeId, runId)`, updating the raw row without creating another run; earlier trace rows remain history. A retry can correct a framework failure to success or another suspension. Corrections are persisted and delivered to action and subscription streams; clients merge repeated deliveries by run. The resumed parent invocation still receives a new run ID. Browser checkpoints retain the latest start and effective terminal per run for recent executions and unresolved suspensions, so compacting diagnostic history cannot restore a provisional success.

`runtime.started.stage` records the runtime's stage for that execution: `setup`, `pre-turn`, `narrative`, `post-turn` or `audit`. Event/manual runtimes without a stage omit it. Persisted traces retain it, and clients restore it from live events and historical traces onto the same execution step; later terminal events do not clear the stage. A group with a `stage: "setup"` step keeps a neutral "Opening setup" summary without per-task retries, even after the session enters `playing` or the page reloads. Do not infer a historical execution's stage from the current session phase or a plugin name.

Fields of `execution.completed`:

| Field         | Meaning                                                                                                                                                                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `committed`   | Describes the final actual execution: `true` means its proposals, journal and clock are saved; `false` marks that execution as failed. Earlier committed messages remain saved                                                                                    |
| `error`       | Present when `committed: false`. It holds the proposal error or a general transaction error                                                                                                                                                                       |
| `abortReason` | Appears only when the turn was stopped. When the player stops it, the value is `"aborted-by-player"`                                                                                                                                                              |
| `resync`      | `true` when events from any committed round in this request could not be published. The data is saved, so the client should read the saved state and not wait for those events. The subscription stream also gets `system.reset`, with `reason: "publish-failed"` |

> [!NOTE]
> **Opening handoff.** When a player action completes the last setup runtime, the same SSE stream of `POST /api/actions` automatically goes on to run one main-loop turn (see [api.md § POST /api/actions](./api.md)). In this case the stream shows at least **two** rounds of `execution.started` and runtime lifecycle events, and their outer `turnId` values differ (the setup turn and the handoff turn). But only **one** `execution.completed` closes the stream. The frontend uses it to end the "running" state, and it handles the early content according to `committed`. If the setup commit fails, no handoff starts, and the stream ends directly with `committed: false`. If the player stops before the handoff starts, it does not start, and `execution.completed` carries the handoff turn's `turnId` and `abortReason: "aborted-by-player"`.

`runtime.failed.errorKind` is an optional model failure category; see [failure categories](./slots.md#connection-tests-and-failure-reasons). `missing_key` means a built-in remote provider was missing its key before a request was sent. The turn's failure notice uses the same remedies as the connection test and keeps the provider's message in expandable details. An unclassified exception uses `unknown`; failures without a model exception may omit the field. `io.concealed` still replaces error details with fixed text, but keeps the category because it contains no hidden content.

When submission corrections run out, `Output rejected (...)` is an invalid-output failure: the UI suggests retrying the task or opening details. The fixed category in parentheses may be `invalid-json`, `invalid-output`, `missing-submission`, `required-work`, `review-rejected` or `submission-batch`; these failures should not fall back to a generic request error.

`runtime.failed.failureTarget` is an optional `{ provider, model? }` taken from the actual failed model exception, never inferred from error text. Runtime results and traces retain it; SSE and session snapshots restore it into execution records. A failed fallback records that fallback target, and later settings changes do not rewrite the historical target. It contains only provider and model identities, never keys or connection configuration. The client uses current active runtimes and current routing to list model uses that may share the affected provider.

`runtime.completed.stopReason` and `runtime.failed.stopReason` say how an agent runtime's tool loop ended. The values are those of the stop reason table below, the same as `RuntimeResult.stop.reason`. Function runtimes and guards do not carry the field. Neither does an internal error thrown inside the loop that no call site can classify (a defect in a tool executor or in a hook itself, for example).

<a id="stop-reasons"></a>

#### Stop reasons

Every way an agent runtime's tool loop can end maps to one stop reason (`StopReason`). It is written to `RuntimeResult.stop`, to the `stopReason` of the runtime lifecycle events, and to the `step.completed` of the step that ended the loop.

<!-- prettier-ignore -->
| Identifier | Stop reason | Meaning | Runtime result |
| --- | --- | --- | --- |
| `completed` | Completed | `submit-output` passed every acceptance gate | Success; acceptance does not imply committed writes |
| `tool-finished` | Tool stop request | A hook may request this stop | Without accepted output, the actual stop is `invalid-output`; a business tool cannot complete an agent |
| `max-steps` | Step limit | Ordinary steps ran out | Failure; success with `stop.finalizer: true` if the single reserve submission passes |
| `deadline` | Timeout | Deadline reached or deadline reserve entered | Failure; success with `stop.finalizer: true` if the reserve submission passes |
| `context-overflow` | Context overflow | The request still cannot fit after condensation and pruning | Keeps overflow details; success with `stop.finalizer: true` if the eligible single reserve submission passes |
| `cancelled` | Cancelled | `stop.cancelledBy` says who: `player` (the player stopped), `parent` (the enclosing execution was cancelled or timed out), `hook` (`PreStep`'s `stop`) | Failure |
| `model-error` | Model error | The model call still failed after its retries ran out | Failure |
| `invalid-output` | Invalid output | Submission corrections exhausted, or a hook stopped without accepted output | Failure; remaining counters in other categories cannot rescue it |
| `loop-detected` | Loop detected | The same business call repeats after perturbation | Failure; `fallback: submit-output` first switches to an ordinary step offering only the submission tool |
| `suspended` | Suspended | The `suspend` tool was called; the loop waits for the player's input | Suspended |

**The finalizer step.** At the step limit, configured deadline reserve or context overflow, at most one reserve request offers only `submit-output`. It uses the frozen tool definition and the same acceptance gate, advances the step number and skips `PreStep`; `PreLLMCall` cannot restore business tools. Required work must have succeeded, required business failures must be resolved, and at least 3 seconds must remain. Context overflow also requires one complete tool step; [prompt budgeting](./prompt-structure.md#budget) can elide results or create digests, including the newest group. Acceptance preserves the original boundary reason with `finalizer: true`. Rejection has no second repair loop: exhausted validation/review counters report `invalid-output`; otherwise the bound that prevented another attempt remains the reason. Actual cancellation, provider refusal and request errors retain their own attribution; another overflow keeps the original overflow error.

Resumed step numbers continue the original loop. A response mixing submission with `suspend` is rejected as a batch; acceptance ends the loop immediately, so it cannot subsequently suspend. `PostRuntime`, proposal validation or transaction rollback can still reject completed computation. Only the commit receipt permits story completion to be published.

**In-loop corrections.** JSON/schema/story shape, missing submission and mixed batches use `outputRepair` (default 3 for `story` and `actor`, 1 for `system`); `PostLLMResponse` and `ReviewAgentOutput` share `review` (default 2); unmet required work uses `toolUse` (default 1). Each rejection has one classification and spends one counter only when another request can be scheduled, within ordinary steps and the deadline. The `output-rejected` note in `step.completed.notes` carries only a safe `reason` category and a one-based `attempt`, never review text or arguments. There is no post-loop `repair` step or `repaired` success.

**`runtime.deferred` is a "handoff notice"**

- It is sent only after the original turn and the queued record in `_runtime_jobs` have been committed atomically, and the session lock is released. So a rollback never shows a background job that does not exist.
- The server writes it into the current `/api/actions` stream, and sends it through the EventBus `runtime` topic to the subscribers of `/api/events/stream`. Its `forwardToActionStream` is `false`, so the EventBus does not forward it a second time, which would put two copies in the action stream.
- It is not the latest status of the job. It can arrive later than the worker's status events. The web app keeps any progress or final state it already saw for the same `jobId`, and a late notice does not turn it back into queued.

### Control during a turn (W4: steer / abort)

Control during a turn uses HTTP endpoints, not SSE events (see [api.md § Control during a turn](./api.md#mid-turn-control-w4)).

**steer: the player interjects during a turn** (`POST /api/sessions/:id/steer`)

- The message goes into the queue for this session on the server. Before the next model call, the story runtime merges the queued content into the live conversation record.
- If the interjection arrives before final output is accepted, the story runtime makes one more model call to handle it before it finishes (limited by maxSteps).
- The interjection is saved with its turn. When the turn commits, it is written in the same transaction to the conversation history (after the player's message of the turn) and to the chat log, so later turns read it. An interjection does not count as a new player turn. When the turn is stopped, fails or is rolled back, neither keeps it.
- The client shows the interjection locally itself. There is no new SSE event.

**abort: the player stops this turn** (`POST /api/sessions/:id/abort`)

- The stop applies to the player's action request, not only to the current turn. A stop while the request still waits for the session lock or the memory update means the turn does not start, and the stream holds only one `execution.completed` with `abortReason`.
- It fires the turn-level cancel signal. The retry layer immediately cuts off the model call and stream in progress. A player stop is not retried automatically, and a half-finished narrative is not committed as a result.
- The executor stops scheduling the remaining runtime groups, and skips the event chain.
- An aborted runtime is reported as a failure (`runtime.failed`), and its proposals are not produced. At the final commit the player's cancel signal is checked. If the cancel arrived before the commit, the whole turn is not committed.
- This `execution.completed` carries `abortReason: "aborted-by-player"` (the constant `PLAYER_ABORT_REASON`, defined in `@covel/shared`).

When the client receives this value, it treats the end as caused by the player, not as an error:

- Keep previous committed messages and end progress without retaining an unsaved draft story.
- It shows "Stopped; turn not committed" and a clear retry action. It does not show the general error message. For a stopped opening continuation, "Continue" in the recovery notice uses the confirmed `retry_turn` action without a page refresh.
- If the request ends with a player stop before any `execution.started`, the echoed player message returns to the input box. The client preserves newer draft text and does not query the previous turn for a recovery action.
- Other `abortReason` values (for example, a TurnStart hook aborted the turn) are still shown as errors.

### Session lifecycle events

There is no `phase.changed` event.

The real session progress values are `SessionRecord.phase` (`'setup' | 'playing'`), `completedPlayerTurns`, and `setupRuntimes`. When `phase` changes, no SSE is pushed on its own. The client reads these three fields from the session's answer or snapshot.

In-session turn branch changes emit these two events (both are forwarded onto `/api/actions`):

<!-- prettier-ignore -->
| Event type | Dir. | Description | Payload |
| --- | --- | --- | --- |
| `branch.switched` | S→C | The selected projection changed (`branchEpoch` incremented; the node IDs can match when rewriting from the same parent) | `{ sessionId, activeNodeId, previousActiveNodeId, branchEpoch, reason? }` |
| `branch.updated` | S→C | The branch tree changed; `commit` advances `activeNodeId` to the new child without incrementing `branchEpoch` | `{ sessionId, activeNodeId, branchEpoch, reason }` (`reason`: `"commit" \| "rename" \| "delete" \| "tail"`) |

### System events

| Event type       | Dir. | Description        | Payload                        |
| ---------------- | ---- | ------------------ | ------------------------------ |
| `error.occurred` | S→C  | An execution error | `{ message, code?, details? }` |

- `code` is an optional, stable error code (such as `"session_busy"`). The client can use it to translate the message and to retry. Without `code`, the client shows `message`. For the codes of an action refused before it starts, see [api.md § Rejections in the stream](./api.md#rejections-in-the-stream).
- `details` appears with `code: "form_rejected"` (see [Interaction responses](#interaction-responses)) or `code: "branch_unsettled_work"` (`{ activeJobs, pendingApprovals }`, see `payload.branchFromNodeId`).

The world translation endpoint uses a different SSE event, `{ type: "error", message }`, with no `code` field:

- Once the stream is open, the HTTP status no longer changes.
- For an unknown production error, the message is always `Internal server error`, the same as JSON endpoints do.
- A lock timeout uses one fixed, safe "busy" message.
- The raw diagnostic information goes only to the server log.

This does not change the structure of `error.occurred` in the action stream.

### World events

| Event type                 | Dir. | Description                                             | Payload                      |
| -------------------------- | ---- | ------------------------------------------------------- | ---------------------------- |
| `world.dimensions.changed` | S→C  | The author's dimension declaration changed (hot update) | `{ worldId, changedKeys[] }` |

This is a notice that the world package's declaration changed. It is not an update to the session's current values. The client must not use it to replace the current progress with a new `initialValue`. Existing sessions need an explicit sync, and conflicts must be checked.

### Session dimension events

| Event type                      | Dir. | Trigger                                                                                    | Payload                                                                                   |
| ------------------------------- | ---- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `dimensions.changed`            | S→C  | Initialization, or a current or effective definition value is committed                    | `{providerPluginId, dimensions: DimensionSnapshot, settlement?}`                          |
| `dimensions.settlement.changed` | S→C  | A pending entry is registered, a settlement fails, or a final receipt with no value change | `{providerPluginId, source:{resultId,turnNumber}, sourceTurnId, version, status, error?}` |

**Payload details**

- `dimensions.changed.dimensions` contains only the public entries that changed. The client merges them by ID. It does not replace the whole set.
- Each entry is `{name,description?,schema,value,version}`.
- The optional `settlement` and the second event use a summary with the same shape (the owner is in the outer layer). Its `version` is the version of the receipt. The summary does not include the frozen definitions or readVersions, and it does not repeat the narrative text.
- `status` has five values: `pending-settlement` / `settled` / `no-change` / `manual` / `skipped`.

**When they are sent**

- Both events are sent after the transaction commits. On a rollback, a version conflict, or a metadata-only change, no false value-change event is sent.
- A change with no value change, a value-less edit with `manual` / `skipped`, and failures and pending states are visible separately through the receipt event. A value-change event can carry the receipt summary too.

> [!IMPORTANT]
> `execution.completed.committed: true` can mean "the narrative and the obligations waiting to be settled were committed". It does not mean the dimensions have been settled. The client must check the receipt. Do not infer `no-change` just because the runtime succeeded, the tool succeeded, or no change event arrived.

**Recovery and reconnect**

- Read `dimensions`, `dimensionSettlements`, the host-bound `dimensionProviderPluginId`, and the verified `dimensionRecovery:{editorRuntimeId,trackerRuntimeId}` from the session view.
- The public read is frozen during one execution. Committed snapshots are loaded only after the turn ends, or after a new manual edit execution completes. It never falls back to the world's initial values.
- While pending, the last usable values are kept, and the next narrative is blocked. Recovery goes through the [manual/runtime RPC](./api.md#dimension-editing-and-recovery-of-pending-settlements), without adding a new action type.

### Plugin data events

| Event type            | Dir. | Description                           | Payload                                                         |
| --------------------- | ---- | ------------------------------------- | --------------------------------------------------------------- |
| `plugin-data.changed` | S→C  | A change to a plugin's persisted data | `{ pluginId, changes: [{ namespace, key, value, operation }] }` |

**What triggers it**

- Every write path triggers it: dataset tool writes, `ctx.pluginData`, DELETE `/plugin-data/...`, and so on. A successful compare-and-set write also counts (runtime job state changes, dimension records).
- It is intercepted in one place, `wrapStoreWithPluginDataEvents`, at the store layer. So the frontend can see plugin state changes live.
- A committed `plugin.data.update` fires it too: `value` is the result after the operations and `operation` is `set`; when the result is absent and the existing row was deleted, `operation` is `delete`. Without a row and with an absent result nothing is written and nothing fires.
- The final state of a background job is given by `job-status.updated`. Changes to `_runtime_jobs` rows are used only to sync data.

**Payload**

- `operation` is `'set'` or `'delete'`. On delete, `value` is `null`.
- The payload has only two fields, `pluginId` and `changes`. The event does not carry the source of the write, the runtime, or the turn identifier.
- The client writes each change directly into its own copy of the plugin data (`applyChanges`), and does not read the API again. So `value` carries the full public value of that row.

**Public scope**

Events and REST reads use the same public shape:

- Changes to hidden world data (`_hidden.*`) are not sent.
- `_runtime_jobs` and dimension records carry only their public parts. They do not include a job's `payload`, raw errors, or dimension rules.
- A task queued with `expectsBackgroundFollower` also carries `phase: "prompt"`.

### Plugin fault latch

Executions with `origin: "manual"` leave the fault ledger unchanged: failures do not add to it, and successes do not clear it. This covers synchronous and background manual runs, nested calls, services, Hooks and proposal commits within that execution, and resumes of manual suspensions. Independently queued event followers and staged background executions still count as automatic work. Manual runs still honor existing pauses, proposal validation and transaction boundaries; errors are returned and execution diagnostics are retained.

After an auxiliary plugin fails because of itself on three consecutive logical inputs in one session, the kernel pauses it and shows a fixed notice. The plugin list shows “Paused”; “Resume” clears the count. Each plugin counts at most once per logical input, including its auto-advance rounds. Faults take precedence over clean results within one input. A successful runtime result in a committed execution clears the count; a plugin with no runtimes clears it through a clean Hook invocation. Neutral results such as skips and suspensions leave it unchanged.

`RuntimeResult.fault?: "runtime" | "timeout"` is the kernel's attribution marker. A context overflow rescued by the finalizer is a clean success; an unfinished one still counts as a `runtime` fault. It counts the plugin's own exceptions, its own timeouts, and the agent stops `max-steps`, `invalid-output`, `loop-detected`, `context-overflow`, and its own `deadline`. `errorKind` does not establish fault ownership. Whether an error came from the provider is decided from the original exception (including a retry wrapper's `cause`), so a PostRuntime Hook rewriting the error text does not change attribution. Model and provider errors, every cancellation (a cancellation tag belongs only to the cancelled run: when a parent's own timeout cancels its child agent, the parent still counts its own timeout), dependency and read cascades, dimension version conflicts, stale suspension baselines, and innocent plugins in a whole-execution rollback do not count. Setup runtimes have their own retry budget and do not participate. Sub-agents count their own faults against the provider plugin. A `deadline` counts as its timeout only when the provider’s own limit is tightest (the provider wins ties); a tighter request budget or remaining caller time does not count. Sub-agents called by setup runtimes neither count nor clear faults. Outcomes travel with the commit plan to the host boundary: provider faults count even if the parent execution fails or rolls back, but clearing requires a committed execution; a stale suspension baseline keeps the entire attempt neutral. Service-provider faults also count (`service`), under the rules below. Service exceptions retain structured provenance for the failing call. Provider exceptions, unavailable services (including paused providers), admission failures, and the service call's own timeout or cancellation do not count against the caller. The caller's own runtime timeout, invalid call options, and directly triggering the cycle or depth limit still count; a nested provider's call errors are not charged to the outer caller.

A throwing or timed-out Hook counts against its registering plugin; a deliberate `abort` is not a Hook fault. A proposal rejected by its commit handler or deliberately vetoed by `PreStateCommit` counts against its source plugin. Another plugin's throwing or timed-out Hook counts only against the Hook owner. A failed guard Hook stops only what it judged: the runtime it judged is skipped and the proposal it judged is rejected. A failed `TurnStart` handler of a plugin without a story runtime that has runtimes scheduled next to a story makes that plugin sit the execution out instead of stopping it; the rules are in [Hooks](./hooks.md#auxiliary-hook-failures). The failure still counts. Plugins providing an active `outputKind: "story"` runtime or the dimension contract produce fault traces but are never paused. When the dimension provider's runtime fails, the story still runs and commits, unless it requires `world.dimensions@1` as an input, and the execution has no dimension snapshot; see [World Model](./world-model.md#turn-timing-and-settlement-receipts).

Service calls made during an execution are attributed to the provider: output validation failures, its own unhandled exceptions, and the kernel deadline for an imported tool count as `service`. Deliberate `ToolError` answers with codes `invalid-input`, `not-found`, `ambiguous`, `refused`, `conflict`, `unavailable` or `cancelled` do not count; `internal` still does. Unavailability, admission failures, cycles, input validation, invalid options, cancellation and caller-chosen timeouts are neutral. A nested failure counts once against the failing provider, without counting intermediate providers. A successful call clears a streak only after the execution commits. Calls from setup runtimes, including those a sub-agent makes for a setup runtime, neither count nor clear. RPC and kernel extension calls outside executions do not participate. Story and dimension providers remain exempt from pausing.

<!-- prettier-ignore -->
| Event | Payload | Delivery |
| --- | --- | --- |
| `plugin.fault.counted` | `{ sessionId, pluginId, reason, consecutiveFaults }` | Trace only; never forwarded to players |
| `plugin.fault.latched` | `{ sessionId, pluginId, reason }` | Action stream during player execution; session event stream otherwise |
| `plugin.fault.cleared` | `{ sessionId, pluginId, by: "clean-run" \| "player" }` | Same as above |

`reason` is the fixed vocabulary `"runtime" | "hook" | "proposal-rejected" | "timeout" | "service"`, with no raw error text. `SessionPlugin.paused` and the live session view's `SnapshotPluginStatus.paused` appear only while paused, as `{ reason }`. Counts and pauses live only in process memory. Restarting, ending or deleting a session clears them; saved snapshots, forks, exports and BrowserVault checkpoints never carry them. No development data needs to be recreated.

Pausing takes effect at the next execution: its runtimes and Hooks do not run, its runtimes expose no tools, and its services and sub-agent calls return `unavailable`. Paused sub-agent providers still count toward ambiguity, so pausing cannot silently select another provider. The current execution keeps its frozen registry and admission set. See [session plugin management](./api.md#session-plugin-management) for re-enabling and [transactions](./transactions.md#turn-level-single-transaction) for cascade causes.

### Job progress events (job-status, experimental)

| Event type           | Dir. | Description                                  | Payload (full `JobStatusRecord`)                                                                                                                                                                                   |
| -------------------- | ---- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `job-status.updated` | S→C  | Progress of a long-running job (append-only) | `{ sessionId, progressScopeId, pluginId, runtimeId, jobId, state, progress?, message?, data?, sequence, createdAt }`; the `data` of a staged detached job holds `{ originTurnId, durableStatus, reason?, error? }` |

**How a plugin reports progress**

A long-running function runtime (for example, one that generates media) can call this before its final commit:

```ts
ctx.progress.report({ jobId, state, progress?, message?, data?, sequence })
```

- The report is written to the kernel's job-status store. It is append-only, and it is de-duplicated by `(sessionId, progressScopeId, pluginId, runtimeId, jobId, sequence)`.
- The event is sent right after the write succeeds, and it is forwarded through the `/actions` SSE.
- The values of `state`: `queued | running | progress | waiting-input | succeeded | failed | cancelled`.
- The kernel fills in all identity fields. The plugin supplies only the job's business fields.

> [!NOTE]
> This is the **only live exception** to the rule that effects take effect only after commit. A progress report does not write game state, does not satisfy bindings and gates, and is not rolled back with the domain transaction.

**Cleanup at the end of an execution**

When an execution ends, the framework handles the jobs that this execution reported, based on the final saved result:

- A job that has not finished gets a final state that matches the runtime's result.
- If the plugin already reported `succeeded`, but this execution's domain writes were not committed (the whole execution rolled back, this runtime failed, or its writes were discarded on their own at commit time), the framework appends a `failed` entry and does not keep the success state.
- If a nested child call (`ctx.recursiveCall`) already reported `succeeded` but its parent runtime did not succeed, so the child's writes were discarded with it, the framework appends `cancelled`, not `failed`: a nested child is not an execution that failed on its own, so its success is only withdrawn.
- A `failed` or `cancelled` that the plugin reported itself is not rewritten.
- A suspended runtime's tasks wait in `waiting-input`, including tasks already reported as `succeeded`. They become `succeeded` after the final committed resume, keep waiting after another suspension, and become `cancelled` on abandonment, expiry or invalidation.
- An admitted resume that fails, throws, times out, is rejected by `PostRuntime` or rolls back makes the suspended runtime's tasks `failed`. The suspension and buffered domain writes remain available for retry after releasing the claim. Later success, another suspension or abandonment corrects framework-owned failures; a plugin's own `failed` or `cancelled` reports remain terminal. Validation, authorization and claim conflicts before admission do not change tasks.
- A suspension chain retains the root execution's progress scope. Settlement selects tasks by plugin, runtime and kernel-recorded invocation owner, never every invocation sharing a runtime. Public deduplication remains `(sessionId, progressScopeId, pluginId, runtimeId, jobId, sequence)`: the same business job ID within that identity still represents one task.
- `data._covel` is kernel-reserved metadata containing the task owner's `runId`, reporting execution's `attemptId` and whether the framework settled the row (`settled`). Plugin-supplied fields of that name are overwritten or removed; non-object business `data` is wrapped in `data.payload` when these fields are needed. Checkpoints validate and preserve this metadata to distinguish correctable framework failures from plugin-authored terminals.

**How background job states map**

The staged detached worker also reports its persistent state with this event:

| Persistent state (`data.durableStatus`)       | Public `state` |
| --------------------------------------------- | -------------- |
| `queued`                                      | `queued`       |
| `claimed` / `running`                         | `running`      |
| `committing`                                  | `progress`     |
| `succeeded`                                   | `succeeded`    |
| `cancelled`                                   | `cancelled`    |
| `failed` / `timed_out` / `stale` / `orphaned` | `failed`       |

`data.originTurnId` lets the web app attach a background job to the turn that created it, instead of to the background execution's own `backgroundTurnId`.

**Rules for client merging**

- For control events about the same persistent job, the web app compares `sequence`. A duplicate or older state does not overwrite a newer one. A final state read during recovery is also not undone by an old queued notice.
- In the control channel, `progressScopeId` and `jobId` are both the ID of this persistent job.
- A plugin's sub-progress is linked to its parent job through `data.runtimeJobId`, but it has its own separate sequence numbers. It cannot be compared with the parent's sequence, and it cannot undo the parent's final state.
- A retry with a different `jobId` can start over.
- If a plugin reports succeeded and then, because the commit failed, reports failed, the last event wins.
- A persistent record read during recovery has no control sequence number. When merging, the sequence numbers already seen are kept.
- The `queued → claimed → running → committing` order of one job cannot go backward. A recovery read can move the phase forward, or fill in a final state. If a control event arrives during recovery, the final merge follows these same rules.
- The web app uses the persistent job's `backgroundTurnId` to attach the reasoning of a recovered worker to the task of the turn it came from. The worker has its own trace ID. That ID must not create another turn the player can see, and it must not create a "job interrupted" notice. Trace and job recovery can arrive in either order. The state and failure details come from the persistent job. When recovery runs more than once, the reasoning is not duplicated.

> [!NOTE]
> This channel coexists with the framework's reserved namespace `_runtime_jobs`. Both manual / event `schedule.background: true` and staged `schedule.detached` are recorded there. `job-status.updated` is the live display and recovery mechanism for them. It cannot replace the transaction for domain results.

### Background tasks (reserved namespace `_runtime_jobs`)

Every background runtime uses `_runtime_jobs/<jobId>` as its reliable source of state. There are three origins:

| `origin.activation` | Origin                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `"stage"`           | A scheduled job with `turnCompletion.mode: detached`                                                                         |
| `"manual"`          | A plugin-rpc `schedule.background`, or a manual activation with `expectsBackgroundFollower`                                  |
| `"event"`           | A follower with `schedule.background` in an event chain, queued in the commit transaction of the execution that triggered it |

- Plugins cannot write to this namespace.
- The queued record is saved in the same transaction as the original turn's proposals, journal, and session clock.
- A worker claims a job and renews its lease through `compareAndSetPluginData`. This stops several pods from running the same job, and stops a late result from bringing a job back to life.

| Durable status        | Meaning                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`              | Committed with the original turn, waiting for a worker. After `maxQueueMs` it becomes `timed_out`. A job that had not reached `committing` at a normal shutdown comes back here                                                                                                                                                                                                         |
| `claimed` / `running` | A worker has the CAS lease, or is running it. The same session/plugin/runtime stays serial                                                                                                                                                                                                                                                                                              |
| `committing`          | It passed the owner CAS, and it is running the stale and effect guards and the domain commit inside the session lock                                                                                                                                                                                                                                                                    |
| `succeeded`           | The background proposals are committed, and `result` holds the summary of the background turn, execution, and runtime                                                                                                                                                                                                                                                                   |
| `failed`              | The execution, the effect guard, or the domain commit failed. `reason/error` is the authoritative cause. For a manual or event activation, when the runtime reports its own failure (`runtime-reported-failure`) or the expected follower is not emitted (`follower-not-emitted`), the domain writes of that execution and the failed final state are committed in the same transaction |
| `timed_out`           | Queued longer than `maxQueueMs`, or the runtime ran longer than `maxExecutionMs`. The time spent waiting for the session lock after the execution returns does not count. A late execution can no longer enter committing                                                                                                                                                               |
| `cancelled`           | A final state set by a control-plane cancel. It cannot go back to active or accept a late result                                                                                                                                                                                                                                                                                        |
| `stale`               | The session is inactive, or the session/plugin incarnation or version has changed. The commit barrier rejects the result with `reason: commit-barrier-rejected`                                                                                                                                                                                                                         |
| `orphaned`            | The owner in flight stopped renewing and the lease expired. If the owner itself keeps failing to renew until the lease expires, it immediately aborts the running execution and lands in this state                                                                                                                                                                                     |

**Recovery at shutdown and startup**

- At a normal shutdown, a job that has not reached `committing` goes back to `queued` once that execution returns, with the same jobId; its `attempt` goes up by 1 at the next claim. What it did outside before it stopped is done again when it reruns. A job already in `committing` finishes its commit.
- A `queued` job that has not passed its queue deadline continues to run. The deadline counts from when the job was first queued.
- A job whose queue time has run out ends as `timed_out`.
- A `claimed` / `running` / `committing` job whose lease has expired ends as `orphaned`.
- These final states are **never replayed automatically**. The reason: the provider may already have charged for the call, and only the answer was not saved. A replay would charge twice.

**Checks before the commit**

- Confirm again that the session is still active, and that the session generation, the plugin's authorization scope, and its version have not changed.
- Check the actual proposals against the isolated effects allowlist in the manifest.
- The domain result and `succeeded/result` are saved in the same transaction. If the transaction rolls back, no "successful" task is left behind.
- If a notification fails after the transaction, it does not change the task's success state, and it does not open a retry.

**Retention and maintenance**

- Each runtime in each session keeps only its latest 20 final jobs. The worker deletes older records during reconciliation.
- In a job description, only the upstream outputs this runtime declares as dependencies are kept in full. Other upstream entries keep only their identity and status, and do not copy tool call records.
- `_runtime_jobs` is not included in snapshots or forks, and the framework controls writes to it. The existing rules for how plugin stores read reserved namespaces still apply.
- Recovery scans handle only expired leases whose revision did not change during the scan.
- The worker recovers expired jobs when it first wakes up, and then in maintenance every 30 seconds. After a failure it retries after 1 second.
- A `committing` job must first take the non-blocking session commit lock. If the lock is busy, the job is deferred.
- Maintenance does not take up execution capacity. On shutdown it waits for the actual scan and lock callbacks to exit.

> [!NOTE]
> If you later extend the states, or give background jobs a policy such as running in parallel or expiring, you must upgrade the schema version, the legal state transition graph, the SSE state mapping, and the client recovery logic together. There is currently no way to express a new policy with an old value.

**What is removed when reading**

Every HTTP read path for background tasks uses one public shape. These paths are: the dedicated runtime-jobs endpoint, the general plugin-data reads (all, by namespace, by key), and state.

- Removed: the frozen input `payload` and the raw errors.
- Kept: the job, its origin, the IDs linking it to the background execution, the current state, and the business result.
- `job-status.updated` also sends only known reasons, and fixed, safe error text grouped by state. The raw text of a provider or handler exception is never sent out.
- A queue timeout that has only a reason still shows an understandable failure message after the page reloads.

These rules cover only the HTTP and SSE exits. Internal task errors, ordinary game results, direct reads by plugins, and other trace and log channels each have their own conventions. This does not mean that all logs and game content are redacted.

**What the client can do**

| Operation | Endpoint                             | Rules                                                                                                                                                                                                                                                                      |
| --------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recover   | `GET /api/sessions/:id/runtime-jobs` | Returns the state and any successful result. The internal `payload`, which holds frozen input, settings, and approval identity, is removed from the answer                                                                                                                 |
| Cancel    | `POST .../:jobId/cancel`             | Accepts only `queued` / `claimed` / `running`, and writes `cancelled` with CAS. A job that is already in `committing` or a final state returns a conflict                                                                                                                  |
| Retry     | `POST .../:jobId/retry`              | Accepts only failure-type final states. It explicitly creates a new `jobId` and a queued record, using the current session generation, authorization scope, locale, and runtime model overrides. The old final state does not change, and it is not replayed automatically |

Subtask messages from a plugin that a detached runtime emits through `ctx.progress` are linked by the kernel, which appends an unforgeable `runtimeJobId` and `originTurnId` to `data`. The client uses these to fold the message under its parent task, so no separate orphan status line appears.

### Media asset events

When an image generation plugin finishes, it outputs the result as `assetGenerations[]`. The runtime turns each item into an `asset.generate` proposal, and after the commit it is written to the trace and sent over SSE.

```ts
type AssetGeneration = {
  ref: MediaRef;
  modality: string; // e.g. "image", "audio", "video", "file"
  meta?: Record<string, unknown>;
};
```

Progress during generation uses another event, `asset.progress`. A function runtime calls:

```ts
ctx.assetProgress({ phase, percent, assetId, modality, message, meta });
```

The server writes it to the trace, and forwards it over the `/actions` SSE. The range of `percent` is `0..100`. The asset that is finally saved still goes through the `asset.generate` commit path, via `assetGenerations[]`.

| Event type        | Dir. | Description                                                 | Payload                                                                                  |
| ----------------- | ---- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `asset.progress`  | S→C  | Progress of multimodal generation                           | `{ runtimeId, pluginId, turnId, assetId?, phase, percent?, modality?, message?, meta? }` |
| `asset.generated` | S→C  | An asset is complete and committed through `asset.generate` | `{ proposalId, runtimeId, pluginId, asset: AssetGenerateView }`                          |

**Rules**

- `ref` must come from `ctx.media.put()` or `ctx.media.ingestUrl()`.
- A provider's wire layer may briefly receive `b64_json`, a temporary remote URL, or raw bytes from an SDK. Before returning, the handler must store them in the MediaStore. After that, it exposes a `MediaRef` only through `assetGenerations[]` and its business index records.
- An image gallery plugin can still keep a query index in `plugin_data.images`. Index values look like `{ status, ref, prompt, ... }`. The `Image` and `Media` components take a `MediaRef`, and the framework resolves it to a URL for display.

**Two errors**

| Error code                                | When it appears                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `image.generate.asset_missing`            | An asset runtime declared by the enabled `media.image-flow@1` extension finishes without `assetGenerations[]` |
| `image.generate.plugin_data_inline_media` | A `url` / `base64` / `dataUrl` field appears in `plugin_data.images`                                          |

The framework does not build an `asset.generated` event from these inline fields.

### LLM content parts

`TextMessage.content` in `@covel/ai-provider` has three forms:

| Form            | Use                                                                                          | Lifetime       |
| --------------- | -------------------------------------------------------------------------------------------- | -------------- |
| `string`        | Fast path for plain text messages                                                            | Kept long-term |
| `null`          | Messages where the provider allows empty content, such as an assistant tool call             | Kept long-term |
| `ContentPart[]` | Multimodal message path: `{ type: "text", text }` and `{ type: "image", image, mediaType? }` | Kept long-term |

**Image part**

Its shape matches the part of the same name in the Vercel AI SDK:

- `image` is a string. It can be plain base64, a `data:` URL, or an `http(s)` URL.
- `mediaType` is the MIME type. When plain base64 does not set it, the type is detected from the file header (PNG, JPEG, GIF, WebP). If it cannot be detected, it defaults to `image/png`.
- The provider layer only encodes what it receives into each vendor's format. It does not download anything, and it does not read the MediaStore.
- When the framework sends an image itself (see [Prompt structure reference: shown images](./prompt-structure.md#images-that-have-been-shown)), the runtime reads the bytes from the MediaStore and passes them as plain base64 plus `mediaType`. Before that point, the kernel internally uses `{ type: "media", ref: MediaRef }`. This kind of part never reaches the provider layer.

**How each protocol sends images**

| Provider path                     | Inline data (base64 / data URL)                                     | `http(s)` URL                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| OpenAI Chat                       | `{ type: "image_url", image_url: { url: "data:<mime>;base64,…" } }` | Same shape, with `url` set to the original URL                                                                             |
| OpenAI Responses                  | `{ type: "input_image", image_url: "data:<mime>;base64,…" }`        | Same shape, with `image_url` set to the original URL                                                                       |
| Anthropic Messages                | `{ type: "image", source: { type: "base64", media_type, data } }`   | `{ type: "image", source: { type: "url", url } }`                                                                          |
| Gemini native                     | `{ inlineData: { mimeType, data } }`                                | Only an uploaded Google file URI, converted to `fileData` (needs `mediaType`). Other URLs are rejected with `CONFIG_ERROR` |
| Gemini OpenAI-compatible endpoint | Follows the OpenAI Chat shape                                       | Follows the OpenAI Chat shape                                                                                              |

[Google's native image input notes](https://ai.google.dev/gemini-api/docs/image-understanding) distinguish inline data from file references.

**When a model does not accept images**

- When the target model is known to accept only text (no `image` in the model table or in `input` of `llm.toml`), image parts in the request are removed before encoding. A message that held only an image becomes the text `[image]`.
- A model with unknown capabilities is left alone, and the provider decides whether it accepts images.
- There is one exception for fallback: the preferred model for the role is known to accept images (which is why the caller attached them), but this call fell back to another model. In that case the fallback model receives images only if it is known to accept them. A fallback model with unknown capabilities receives only text.
- When deciding whether a fallback model can fit the request, one image is counted as 1,600 tokens, not by its base64 length.
- In the request body recorded to the trace, inline image data longer than 4,096 characters is replaced with a sentence stating its length, and that request's `complete` is `false`.

### Gemini native text protocol

`google-generative-ai-v1` calls Google's `generateContent` / `streamGenerateContent`.

**Supported**

- Text, structured objects, and streamed text generation.
- Sending image input and function declarations.
- The built-in address of the `google` provider is `https://generativelanguage.googleapis.com/v1beta`, and the key is taken from `GOOGLE_API_KEY`. In the settings screen you can choose the "Google Gemini" protocol.
- `generateObject` uses `generationConfig.responseMimeType: "application/json"` and `generationConfig.responseJsonSchema`. After the response comes back, Covel's Zod schema still validates it.

**How usage is counted**

- Thinking tokens in the model's `usage` count toward output tokens.
- The reported cached tokens are part of the input tokens. They must not be added to the total input again.

**Not implemented**

Google's embedding, native image or audio generation, File API upload, and grounding tools. The model catalog says these capabilities are supported, but the text adapter does not get the matching wire automatically.

For Gemini native thinking effort, `providerOptions.google.thinkingConfig`, `cachedContent`, `seed`, and how it differs from the OpenAI-compatible endpoint, see [model role configuration](./slots.md#thinking-strength) and the [Google thinking docs](https://ai.google.dev/gemini-api/docs/generate-content/thinking).

### Suspend / Resume events

| Event type       | Dir. | Description                                                                                                                                                                                                                                                                                                                                                                                                                       | Payload                                                                                       |
| ---------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `turn.suspended` | S→C  | The runtime creates a suspension artifact. It is sent only after `finalizeExecution` commits the record together with the writes of the same execution. On a rollback, no record is kept and no event is sent. An older item of the same runtime is voided in this commit without an event of its own; the client drops it on receipt. It is also sent when a resumed runtime suspends again, and then `turn.resumed` is not sent | `{ sessionId, turnId, suspensionId, pluginId, runtimeId, suspendedAt, reason, resumeSchema }` |
| `turn.resumed`   | S→C  | Sent by the route after the `resume` action on the suspension resource succeeds                                                                                                                                                                                                                                                                                                                                                   | `{ sessionId, turnId, suspensionId, pluginId, runtimeId, runId, resumeSourceRunId }`          |

`turn.resumed` also carries the completed resume's `runId` and the chain's `resumeSourceRunId`, allowing the client to update the exact execution row. A notification without `runId` only removes the suspension card and triggers a read; it does not guess which invocation to update.

A subscription receiving `turn.suspended` or `turn.resumed` also reads the authoritative session snapshot. This loads stories and operation failure notices saved in that execution even without character or dimension writes. A suspension remains open and does not mean the turn completed; the read after resume also updates the committed turn count. Reads reuse refresh coalescing, recovery generation and execution ownership checks, preserving a healthy local action stream without replaying operations. Delayed reads cannot overwrite a later session visit or newer committed state.

### Snapshot / Fork events

The server broadcasts all snapshot events through the eventBus (the topic is `session`). The SSE named event type comes from `_subType` in the payload.

| Event type               | Dir. | Description                                                                                                                                                                 | Payload                                                                         |
| ------------------------ | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `state.snapshot.created` | S→C  | A new snapshot has been written. Sent by the turn executor (auto) and by the snapshots routes (manual / fork)                                                               | `{ turnId, snapshotId, kind: 'auto' \| 'manual' \| 'fork', parentSnapshotId? }` |
| `session.forked`         | S→C  | Sent by the snapshots route after `POST /api/sessions/:id/fork` successfully materializes the child session. The fork also sends one `state.snapshot.created` (kind='fork') | `{ parentSessionId, childSessionId, fromSnapshotId, forkSnapshotId }`           |

Where each event is emitted:

| Trigger path                             | Event sequence                                          | Source                                            |
| ---------------------------------------- | ------------------------------------------------------- | ------------------------------------------------- |
| Captured after `commitExecution` commits | `state.snapshot.created` (kind=auto)                    | `packages/runtime/src/commit/commit-execution.ts` |
| `POST /api/sessions/:id/snapshots`       | `state.snapshot.created` (kind=manual)                  | `apps/server/src/routes/api/snapshots.ts`         |
| `POST /api/sessions/:id/fork`            | `state.snapshot.created` (kind=fork) → `session.forked` | `apps/server/src/routes/api/snapshots.ts`         |

> [!NOTE]
> The bundled web app currently has no UI for snapshot or fork operations. External clients can receive the events above from the `session` topic.

**Committed interactions also go through the subscription channel**

A committed `interaction.requested` and `ui.rendered` are also pushed through the `state` topic, with `block` and `turnId`. So an interaction produced by a manual or background runtime shows up without a refresh.

- It is published only after the whole execution transaction succeeds. A rollback publishes nothing.
- The client merges by `block.id`, so the action SSE and the subscription (or event replay) do not produce duplicate messages.
- After a disconnect, recovery still relies on the session view.

### World model, plugin memory, and context compaction events

- `character-schema.changed` is sent after `character.schema.set` commits. Its payload is `{schema: CharacterSchemaRecord}`.
- `character.upserted` carries `{character}`.
- The client updates characters and field definitions from domain records. It does not read a plugin's data mirror.

**Plugin memory**

- Plugin memory, like other plugin data, sends `plugin-data.changed` after it commits. Which content is updated is decided by the owning plugin's namespace. There is no separate "working memory changed" event.
- The success and failure states of a detached extraction are recovered through the general job and execution records.
- Later executions wait for the jobs with `settle: true` to finish, then read the committed snapshot.

**Events that go only to the trace**

- `context.compacted` is written only to `trace_events`. It is written by the history compaction orchestration, and it is not in `CovelEvent`. The summary strategy is provided through the `history.compact@2` extension.
- `recursive.calling/completed/failed` and [`subagent.*`](#sub-agent-events) are in `CovelEvent`, but they are delivered only through the `trace` subscription topic. They are not forwarded to `/api/actions`.

| Event                           | Trigger point                                      | Payload                                                                                                                                 |
| ------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `character-schema.changed`      | Domain schema commit                               | `{schema}`                                                                                                                              |
| `character.upserted`            | Domain character commit                            | `{character}`                                                                                                                           |
| `dimensions.changed`            | Dimension batch commit                             | `{providerPluginId, dimensions, settlement?}`                                                                                           |
| `dimensions.settlement.changed` | Receipt commit                                     | `{providerPluginId, source, sourceTurnId, version, status, error?}`                                                                     |
| `plugin-data.changed`           | Commit of the owning plugin's data                 | pluginId, namespace, and the affected keys                                                                                              |
| `proposal.failed`               | Proposal commit failure                            | `{proposalId,proposalType,runtimeId,pluginId,error}`                                                                                    |
| `operation.failed`              | Operations did not take effect in a committed turn | `{sessionId,turnId,count,messages: readonly {messageId,count}[]}`                                                                       |
| `context.compacted`             | Compaction summary saved                           | `{summaryId,summaryIds,messagesCompacted,tokenSavings,focusSections,summariesMerged,summaryTokens,totalSummaryTokens,summaryTruncated}` |

`operation.failed.messages` is a required safe receipt list containing only the IDs of saved, annotated story messages and positive safe integer counts. The event follows the successful transaction and the corresponding `narrative.completed` publications. Each committed execution still emits one event, and the client shows only the persistent footer under the story, with no accompanying toast; direct action routing and `forwardToActionStream: false` are unchanged. `count` retains its execution-wide failure total. Auxiliary unit failures or the absence of a public story can leave `messages` empty, and targeted counts may sum to less than the total. Each auto-advance round uses its own turn and message receipts.

Clients set or replace counts by session, turn and durable message ID. Duplicate receipts never add counts; clients do not guess the latest story. Unknown or unloaded IDs wait for ordinary history recovery. A lost event recovers through the [persisted message field](./api.md#get-apisessionsidmessages), without rerunning operations. Non-action commits retain their existing session-view and subscription recovery and never reopen a stream. Server and Web must update together; the old event shape is not accepted.

A failed commit holds back the "execution completed" step, and the client shows the error as an execution failure. A story-attached write-service operation dropped only because its own writes were rejected is not an execution failure: the action stream sends no `proposal.failed` for it, only one `operation.failed`, and the turn commits. A background result cannot reopen an action stream that has already ended. On reconnect, the client restores from the saved session state. Read-baseline `conflict` uses these same proposal and operation boundaries, with no new event or client fingerprint argument; see [Transactions](./transactions.md#read-baselines).

### SSE frame format by channel

| Channel                       | Frame shape                                                                                                 | How the client subscribes                                                                                                                                                                                                       | File                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `POST /api/actions`           | data-only (`data: <SseEnvelope JSON>`, **no `event:` header**)                                              | `fetch()` + `ReadableStream`. Scan the `data:` lines, parse the JSON, then check `envelope.type`                                                                                                                                | `apps/web/src/services/api/actions.ts: sendAction` |
| `GET /api/events/stream`      | Named events (`event: <type>\ndata: <ProtocolEvent JSON>`)                                                  | `fetch` reads the stream (`readSseStream`) and dispatches by the `event:` header. An event with no handler is silently dropped. `EventSource` with a query-string token is used only by clients that cannot set request headers | `apps/web/src/services/subscription.ts`            |
| `GET /api/model-relay/stream` | Named events `ready` / `request` / `cancel`, plus a comment line every 15 seconds; not part of `CovelEvent` | `fetch` reads the stream (`readSseStream`); the `X-Model-Relay` request header carries the page's relay channel ID. Opened only on a shared form                                                                                | `apps/web/src/services/model-relay.ts`             |

**How a subscription stream connects**

1. When the connection opens, the server first sends `system.connected`.
2. After that, it sends `system.heartbeat` every 30 seconds.
3. Send the reconnect cursor in the `lastEventId` query parameter or the standard `Last-Event-ID` request header. The query parameter takes precedence when both are present. If the cursor epoch is still valid, the server replays cached EventBus events with a sequence greater than the cursor seq before switching to live events. If replay cannot bridge the cursor, it sends `system.reset`.

The data of `system.connected` has a `cursor`. It is the latest event ID this session has emitted at this moment (`${epoch}:${seq}`. If no event has been sent yet, seq is 0).

- A client that has no cursor yet records it as its `lastEventId`. So even if the client received no event on this connection, the next connection (for example, resuming the subscription after an action ends) can catch up on the events it missed.
- A client that already has a cursor ignores it.

**The first connection joins the restored view.** When a session opens, the subscription and `GET /api/sessions/:id/view` go out almost together, and the server may handle either first. The view's `eventCursor` is the session's newest event id before the view was read, and the client uses it to join the two:

- If the first connection has not been sent yet, the client sends `eventCursor` as its `lastEventId`, and the server replays the events after the view was read.
- If the first connection already went out without a cursor, the client compares the `cursor` of its `system.connected` with `eventCursor`. A newer one, or another epoch, means the subscription registered after the view was read and the events in between reached neither, so the client reads the whole session again (as on `system.reset`). Otherwise it does nothing.

**Which topics you can subscribe to**

- The topics accepted by `/api/events/stream` are defined by `SUBSCRIPTION_TOPICS` in `@covel/shared`: `runtime / state / game / plugin / session / store / system / trace / hooks / job`. `VALID_TOPICS` in `subscribe.ts` is generated from it.
- `trace` (from TurnEmitter) and `hooks` (from the hook pipeline) are internal observation topics of the runtime. `job` carries `job-status.updated`.
- TurnEmitter also publishes safe copies of `step.started`, `step.completed`, `llm.calling` and `tool.calling/completed/failed` on the public `runtime` topic. Copies carry only identity, status, counts, timing and usage; step notes retain only fixed rejection categories and attempt counts, without candidates, arguments or raw review text. These copies enter ordinary reconnect replay; full traces stay out of the replay buffer. The web client can show tool activity and “Revising response” without subscribing to `trace`. Action streams forward progress once.
- `apps/web/src/services/subscription.ts` subscribes by default to `runtime / state / game / plugin / session / system`. It does not include `store`. To recover background tasks, the session store subscribes to `job` explicitly as well.
- The client dispatches by `event.topic`. When you add a new topic or event, **you must update this file at the same time**.
- In-turn events on `/api/actions` (`narrative.completed` / `interaction.requested` / `plugin-data.changed`, and so on) are handled by the callback of `sendAction`. They do not go through `subscription.ts`.
- The `game` event `turn.completed` reports a committed turn. An observing web client rereads the session snapshot to update messages and the turn count, including turns without character or dimension writes. Existing recovery generation and execution ownership checks preserve a healthy local action stream.

**Authentication**

- When `DEPLOYMENT_TIER=demo|commercial`, the subscription endpoint always requires the session owner's token.
- `self` (the default) usually does not enforce it. But when `NODE_ENV=production` and the storage backend actually in use is MemoryStore, it is enforced too. The check uses the backend that is really injected, not only the value of the `STORE_BACKEND` environment variable.
- The bundled web app uses fetch-based SSE and sends `X-Session-Token`. A native `EventSource` client can use `?session_token=<ownerToken>`.
- If the token is missing or wrong, the server returns `401 { code: "session_owner_required" }`.

For details, see the authentication section of [api.md](./api.md).

**Connection and write limits**

Each connection on `/api/actions` and `/api/events/stream` has a bounded queue that writes in order:

| Limit                                                                               | Value                                    |
| ----------------------------------------------------------------------------------- | ---------------------------------------- |
| Frames in the queue, being written plus waiting to be written                       | At most 256, with only one actual writer |
| Maximum wait for a single write, for draining the queue at the end, and for closing | 2 seconds each                           |
| Subscription connections per session                                                | 8                                        |
| Subscription connections for the whole process                                      | 512. Going over returns 429              |

- After a queue overflow, a write error, or a timeout: no new frames are accepted, writes that have not started are dropped, and the connection is aborted. The server does not start a replacement after a write gets stuck.
- The connected, replay, reset, and heartbeat frames of a subscription stream are subject to the same limits.
- Listeners, pins, heartbeats, and the connection quota are released during cleanup.

**Subscription close diagnostics**

The server generates a random `connectionId` for each admitted subscription, returned in `X-Covel-Subscription-Id` and `system.connected`. Approved cross-origin requests can read the header. It only correlates both logs; it affects neither authorization, cursors nor reconnect decisions. The client also records a page-local `attemptId` for requests whose response headers have not arrived.

- Server console records `[subscribe] stream opened` / `stream closed` for the actual stream lifecycle, including phase and duration on close. Fixed reasons distinguish `session-invalidated`, `session-missing`, `session-replaced`, `identity-read-error`, `event-bus-reset`, `handshake-overflow`, `live-buffer-overflow`, `recheck-buffer-overflow`, `queue-overflow`, `write-error`, `write-deadline`, `drain-deadline`, `host-shutdown`, `peer-abort`, `stream-error` and `server-complete`. Resets also record the bus reason, `transport-gap` / `publish-failed`. Cleanup errors and deadlines use `cleanup failed` with the same connection ID, preserving the initiating close reason.
- EventBus records a fixed reset reason and scope; subscription callbacks correlate it to each connection. A stale-cursor handshake reset keeps its stream open and is distinct from live bus invalidation.
- Browser console `[subscription] stream diagnostic` distinguishes `reader-done`, `read-error`, `parse-error`, `message-error`, `body-missing`, `abort`, `cancel` and `cancel-error`. Malformed JSON (`parse-rejected`) and isolated subscriber failures (`handler-error`) retain their existing skip/isolation behavior without extra reconnects. `stream closed` records the exit reason. Deliberate aborts also identify close, manual reconnect, hidden tab, action pause or the client-error limit.
- Logs contain only connection identities, fixed categories, phases, status codes, counts and durations. Error names are normalized to fixed categories too. Raw exceptions, event content, keys, owner tokens and URLs are excluded. `peer-abort` only means the server observed a peer disconnect; it cannot identify whether a browser, proxy or network initiated it. Compare the client log for that connection.

Healthy idle streams produce no close records. The reader isolates diagnostic observer failures: cancellation and reader lock release do not depend on observer success, and original read/parse/message errors still propagate. These diagnostics do not change backoff, heartbeats, deadlines or reconnect policy. Repeated reconnects remain unresolved without evidence from both ends of the original failure; passing healthy-stream tests does not prove a root-cause fix.

**The action stream and business execution do not slow each other down**

- For each frame in the action stream, the seq, the turn and trace identity, and the payload are fixed at the moment it is queued. Accepted frames are written out in queue order.
- The execution and commit callbacks inside the business lock only queue frames. They do not wait for the client to finish reading. The final drain happens outside business ownership.
- A closed or lost SSE is not treated as a business execution failure. It does not undo committed content, does not call the model again, and does not open a replay for recovery. The client should recover through read-only execution and session state.

**Recovery after the stream drops (web app)**

- After the web app gets a reset or reconnects, it refetches, checking revisions: the session snapshot, the plugin list, the data for every enabled plugin, unresolved suspensions, and the world. Live events that arrive during this are buffered first, and replayed afterwards.
- Recovery merges committed messages by durable message ID after checking session and execution ownership; repeated delivery does not duplicate a story.
- Stream loss, failure and cancellation create no draft message. Keep the previous committed story and recover progress through the read-only execution endpoint; retry is available only after authoritative failure or interruption.
- If the most recent window of the recovered snapshot does not join up with the history already loaded, the client first fills in older messages through the existing message pagination endpoint, read-only, up to the old anchor, and then merges and publishes. It does not delete the old window, and it does not resend the action.

**For hosts that embed `@covel/events`**

`createEventBus(store?, options?)` needs only an optional `EventStore`. It has two async methods: `saveEvent(record)`, and `getEventById(sessionId, id)`, which is isolated per session.

- The record type `EventStoreRecord` is exported with the package. An existing DataStore can be passed in directly. A standalone host does not have to implement other database methods.
- Only ordinary events too large for an inline transport frame enter the bounded persistence queue, so other processes can fetch them by reference. Local events and inline frames do not write to `events`. SSE replay still reads the memory buffer. `flush()` waits for the queue to drain, but it does not guarantee that the transport has delivered.
- For a very large transport frame, after a successful save, only a reference is sent. The receiver reads the content from the same store.

Transport frames between processes require a nonempty `stream` identifying the sender generation. Frames without it are rejected; upgrade and restart all publishers together. Trace event payloads are read as flat objects: a nested `data` field is ordinary data and is never merged into the envelope. Old nested traces must be regenerated for the current debug view.

**Session incarnation and subscription isolation**

The subscription JSON envelope adds `sessionIncarnation`, the public equality tag also used by `Session.incarnation`. The host already stores a random nonce in session metadata at creation; recreating the same ID mints a new nonce. The tag is the SHA-256 of that identity. It exposes neither the nonce nor owner credentials, and is not an authorization token.

- Producers capture the incarnation at execution admission, before a transaction write, or when starting a projection. Async work and oversized event references retain that tag. Sending must never relabel an old payload with the current session.
- The server creates EventBus with `requireSessionIncarnation: true`. Local events with missing tags, changed audiences, or relabelled incarnations are logged and dropped so committed writes do not become failed requests. Tests can opt into throwing with `strictEmissions: true`; untagged remote frames are dropped and trigger reset. An independent host's general-purpose bus may carry non-session events, but those cannot enter session SSE.
- A subscription registers a bounded event buffer before reading the session once and checking its owner. Replay state is pinned only after authorization; unauthorized requests cannot allocate or evict replay state. Connected, replay, live, and heartbeat frames do not read the database per frame. Replay admits only events of that incarnation.
- Deletion publishes an internal, tagged `session.invalidated` control event through the same transport. Matching subscriptions close immediately, regardless of topic filters. The control event is not sent to clients or saved as an audit row under the deleted session. The debug injection endpoint rejects this reserved type.
- Cross-process ordering holds only per origin. Every live frame with a different incarnation is dropped, and the subscription rechecks the session once. It keeps the connection if the authorized incarnation still exists, and closes if the session changed or the read failed. Arrivals during the recheck are buffered within a bound; matching deletion controls still close immediately.
- A reported transport interruption or known sequence gap invalidates subscriptions. PostgreSQL reports this after re-LISTEN; normal recycling of the NOTIFY connection pool does not invalidate subscriptions. In live mode they recheck the session once, send reset only if it still matches, then close. A reset during handshake or replay closes directly so reconnection validates again. Even if deletion notification is lost, another incarnation's content cannot pass the equality check.

Upgrade and restart all server processes together so they send tagged events. Existing session nonces remain valid; databases need no recreation.

#### Event ID format: `${epoch}:${seq}` (H-05/H-06)

The `id` of each subscription event is `${epoch}:${seq}`. It is both the `id:` line of SSE and the `lastEventId` cursor used on reconnect.

- `seq`: a sequence number that increases monotonically within each session.
- `epoch`: a string generated **each time** the server's replay state for this session is (re)created. After a process restart, or after the state is cleared by LRU/TTL and rebuilt, the epoch is new. The client only checks whether it is **equal**, and does not parse its content. If the epoch has changed, the cursor is no longer valid and must be reset.

Parse it with `parseSubscriptionEventId(id) → { epoch, seq } | undefined` from `@covel/shared`. An ID that is only digits parses to `undefined`, and the server always answers it with `system.reset`.

**Pins and capacity**

- While a subscription is still connected, the replay state for this session is "pinned". It is not cleared, and its epoch does not change.
- The EventBus `MAX_TRACKED_SESSIONS` (currently 256) is the target capacity for replay state that can be cleared. It is not a hard limit on active subscriptions.
- A pin is registered before capacity cleanup. When every state has an active pin, the count may temporarily go over this target, including for a 257th different session.
- After the last pin is released, the state can be cleared by LRU/TTL again. Later access or capacity pressure triggers the cleanup. Releasing the pin does not clear it right away.
- The number of connections is still limited by the SSE quota above.

#### The `system.reset` control frame (H-05)

When a client reconnects with `lastEventId`, and the server cannot continue from that cursor, it **does not send a partial replay**. It sends a `system.reset` named event **without an `id:` header**. After receiving it, the client does two things before it continues to receive live events:

1. Replace its local cursor (`lastEventId`) with the `cursor` in the frame.
2. Fetch the authoritative state again.

```
event: system.reset
data: {
  "sessionId": "<sessionId>",
  "reason": "gap" | "epoch-change" | "transport-gap" | "publish-failed",
  "epoch": "<current server epoch>",
  "oldestSeq": <number>,   // oldest seq still in the buffer (0 when none)
  "latestSeq": <number>,   // newest seq emitted in this epoch (0 when none)
  "cursor": "<epoch>:<latestSeq>",  // the cursor the client adopts
  "timestamp": "<ISO8601>"
}
```

When it is sent:

| `reason`           | When it happens                                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `"epoch-change"`   | The cursor's epoch differs from the current one. This includes a new epoch after the state was cleared or the process restarted, and an old-format cursor that cannot be parsed                                                |
| `"gap"`            | The epoch is the same, but the ring buffer has moved past the cursor (`afterSeq` is earlier than `oldestSeq`), or the cursor's seq is larger than `latestSeq`                                                                  |
| `"transport-gap"`  | Across pods, the transport finds that a range of sequence numbers is really missing, or a large event reference already received cannot be restored (the record does not exist, the read failed, or the receiver has no store) |
| `"publish-failed"` | The committer has already saved the data, but publishing the event after the commit failed                                                                                                                                     |

Details of `transport-gap`:

- Each `(origin, session, stream)` is checked starting from `seq=1`. If the first frame of a new stream is greater than `1`, or the first frame after the receiving state was evicted is greater than `1`, it is handled as a gap.
- After the events before the faulty frame are delivered, and before the events after it are delivered, the local replay buffer is cleared and gets a new epoch. Every connected client receives the reset and reconnects.
- The receiver keeps state only for the current stream of each `(origin, session)`. When the sender starts a new stream, the old stream's state is reclaimed; if events of the old stream are still waiting for an earlier frame, they are delivered first, with a reset.
- There are at most 1024 receiving states. When full, the state that has gone longest without a frame and has no waiting events is evicted first. If every state has waiting events, the one that has gone longest without a frame is evicted after its waiting events are delivered, with a reset.
- The sender holds at most 256 frames per session waiting to be sent. When the transport stops returning and that number is reached, new frames are dropped with a warning. When the receiver gets a later frame, it sees the missing range and resets as for a gap.

Details of `publish-failed`:

- After the transaction commits, `finalizeExecution` and the session commit pipeline run each buffered publish one by one. A failed publish does not roll back the data.
- The server writes the trace event `commit.fanout.failed` (`{ failedCount, totalCount, errors }`, `forwardToActionStream: false`, visible on `/debug`).
- Then it clears this session's replay state and gets a new epoch. Connected subscription streams receive the reset, reconnect, and read everything again.
- The `POST /api/actions` stream that triggered this turn still closes normally with `execution.completed`, and it carries `resync: true`.

Like `system.connected` and `system.heartbeat`, this frame **has no `id:` header**. So it does not change the `lastEventId` of `EventSource`.

**The local model relay stream.** This stream belongs to no session and is not part of the event bus: it hands the browser the model requests that the server needs to send to the player's computer or local network, and the browser answers with `POST /api/model-relay/requests/:id/*`. For the format of the events and the answers, see the [API reference](./api.md#local-model-relay-1); for the security boundary, see [Security boundaries](../internals/security.md#local-model-relay).

The browser batches response bytes into ordered posts of at most 256 KiB. When no post is in flight, buffered bytes are sent within a 50 ms batching window even if the model pauses. A slow acknowledgement starts the next batching window only after it returns, so buffered reads can coalesce. Each response has at most one chunk POST in flight. A `204` acknowledges bytes; it is not player-visible progress or runtime completion.

Cancellation is checked at read and send boundaries: even if a prefetched read has already resolved, its buffered chunk and `end` are not posted after cancellation. An existing POST may finish, but its acknowledgement cannot resume a cancelled transfer.

### Forwarded runtime internal events (`/api/actions` forwards them, included in `CovelEvent`)

The events below are forwarded by the server through the actions SSE stream. They are used for debugging and tracing.

- They are members of `CovelEvent`, and `COVEL_EVENT_META` marks them `forwardToActionStream: true`.
- The server's forwarding allowlist, `FORWARDED_EVENT_TYPES`, is **generated** entirely from this metadata. It is not a hand-written set.
- The web app's actions handler explicitly does nothing with these types. They drive the `/debug` timeline through the subscription channel. Because they are in the union type, when you add a similar event, the frontend's exhaustiveness check forces you to decide whether to handle it or ignore it.

| Event                                                      | Source                                                                                       | Use                                                                                                                                                        |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime.skipped`                                          | `apps/server/src/routes/api/actions/turn-execution.ts`                                       | The framework skipped a runtime before it ran; `reason` is a code such as `setup-incomplete`, `upstream-failed`, `input-missing` or `hook-failed`          |
| `character.upserted`                                       | `packages/runtime/src/commit/session-commit-emitter.ts` (`character.upsert` proposal commit) | Character snapshot event                                                                                                                                   |
| `tool.calling` / `tool.completed` / `tool.failed`          | TurnEmitter                                                                                  | LLM tool call trace                                                                                                                                        |
| `domain-event.previewed`                                   | ToolExecutor (after `emittedEvents` succeeds)                                                | Projected server-side into UI slot previews; not consumed directly by the frontend and not a domain commit                                                 |
| `llm.calling` / `llm.responded`                            | TurnEmitter                                                                                  | LLM call trace                                                                                                                                             |
| `step.started` / `step.completed`                          | TurnEmitter                                                                                  | Start and end of each step of an agent tool loop; see the trace payload table below                                                                        |
| `block.emitted`                                            | TurnEmitter                                                                                  | Trace of a block emitted                                                                                                                                   |
| `hook.fired` / `hook.aborted`                              | TurnEmitter                                                                                  | Hook behavior trace                                                                                                                                        |
| `gateway.calling` / `gateway.responded` / `gateway.failed` | TurnEmitter (`withGatewayTrace`)                                                             | Trace of a function-runtime or extension-provider `ctx.gateway` provider call (equivalent to `llm.*`); a failure carries the `usage` the provider reported |

`runtime.skipped` is written into the stream by the actions route itself. Its `forwardToActionStream` in the metadata is `false`.

The other events described in this page are also marked as forwarded: `ui.rendered`, `asset.progress`, `world.dimensions.changed`, `plugin-data.changed`, `character-schema.changed`, `dimensions.changed`, `dimensions.settlement.changed`, `ui.slot.changed` / `ui.slot.preview` / `ui.slot.cleared`, `turn.suspended` / `turn.resumed`, `job-status.updated`, and `plugin.fault.latched` / `plugin.fault.cleared`.

**Internal events not forwarded to `/api/actions`**

These are written only to `trace_events`, and are delivered through the subscription channel to drive `/debug`:

| Event                                                                  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `message.completed`                                                    | Trace of accepted computation before commit (TurnEmitter); not forwarded to the action stream and does not mean committed or displayed to players; see payload below                                                                                                                                                                                                                                                                                                                             |
| `ui.part.update`                                                       | Emitted once per part after a `ui.render` proposal commits (`session-commit-emitter.ts`); not forwarded to the action stream and explicitly ignored by the web client; see payload below                                                                                                                                                                                                                                                                                                         |
| `hook.rewrote`                                                         | A hook rewrote the content                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `function.executing` / `function.completed`                            | The start and end of a function-runtime handler (TurnEmitter). Same kind as `recursive.*`                                                                                                                                                                                                                                                                                                                                                                                                        |
| `presentation.completed`                                               | Presentation terminal status, fixed reason, source and budget; no story content. See below.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `utils.fetch.calling` / `utils.fetch.responded` / `utils.fetch.failed` | HTTP calls to a provider made through a plugin's own wire (`ctx.utils.fetchWithRetry`, the path an image generation plugin takes. Wrapped by `withUtilsTrace` where function-runtime / agent-guard injects it). Polling can be very frequent, so these do not go into the action stream. The payload has only host / method / status / durationMs, and **never contains a full URL, query, or API key**                                                                                          |
| `context.pruned`                                                       | Emitted during prompt assembly, after `PostContextAssembly`, or when a loop request replays or adds trimming decisions. Payload: `{ runtimeId, pluginId, prunedMessageCount }`; loop requests also include `truncatedToolResultCount`, `truncatedSummaryCount`, `elidedToolResultCount`, `collapsedStepCount`. The last two count cumulative ledger decisions applied to this request, including replay. Any non-zero count emits the event. Trace only; the same runtime may emit it repeatedly |
| `context.compaction.failed`                                            | Emitted when a history compaction attempt fails. The payload is `{ pluginId, extensionId, reason, consecutiveFailures }`                                                                                                                                                                                                                                                                                                                                                                         |
| `story-context.selected`                                               | Emitted when a runtime that reads the kernel input [`story-context@1`](./plugins.md#story-context) binds its inputs, only when there are notes (included or left out). Payload: `{ runtimeId, pluginId, runId, budgetTokens, usedTokens, included, omitted }`, each row `{ title, pluginId?, runtimeId?, tokens?, reason? }`. Rows of an `io.concealed` provider have only `title` (the package's display name) and `reason`, never the note text or the title it wrote. Trace only              |
| `commit.fanout.failed`                                                 | See the section on the `system.reset` control frame above                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `plugin.fault.counted`                                                 | Trace of a plugin’s self-caused fault count; never forwarded to players. `plugin.fault.latched` / `plugin.fault.cleared` carry the player notices                                                                                                                                                                                                                                                                                                                                                |

Additional notes:

- Each time history compaction fails three times in a row, the same turn also sends one more `job-status.updated` (`state: "failed"`, with a `message` written for the player in the session's language). It reuses how the execution timeline shows failed tasks.
- If the request still cannot fit, the loop returns `context-overflow` before calling the provider and tries the finalizer when eligible; otherwise the runtime fails with the overflow text.

**Runtimes with hidden content**

For a runtime that declares `io.concealed: true`, its TurnEmitter events keep only fields without content before they are saved and forwarded, and they carry `concealed: true`:

- Kept: `runtimeId`, `pluginId`, `toolName`, `toolCallId`, `status`, `durationMs`, `usage`, `finishReason`, `seq`, the step events' `step`, `stopReason`, `finalizer`, `retries` and `notes`, and so on.
- Removed: content fields such as `messages`, `text`, `toolCalls`, `arguments`, `result`, `parsedResult`, and `output`.

## 2. Command types (CommandType)

The names in the "Command" column of the tables below (`session.create`, `turn.submit`, and so on) are only labels this document gives to requests, to make them easier to refer to. The code has no identifiers with these names, and no `CommandType` type. A request is identified by its "method + endpoint" and its `type` field.

### Session management

| Command           | Method | Endpoint                 | Response                |
| ----------------- | ------ | ------------------------ | ----------------------- |
| `session.create`  | POST   | `/api/sessions`          | JSON: `SessionRecord`   |
| `session.restore` | GET    | `/api/sessions/:id/view` | JSON: `SessionSnapshot` |
| `session.delete`  | DELETE | `/api/sessions/:id`      | JSON: `{ deleted }`     |

Each item of `SessionSnapshot.messages` is a `SnapshotMessage`. A player message carries `actions`: the resolved actions it submitted (`metadata.actions` in storage, in the same shape as `actions` on `GET /messages`), and a story message carries `segments`. Other messages have neither field.

A story message may also carry validated `operationFailures: { count }`, projected identically to message history; same-ID recovery fills a missing notice. Full field rules: [Message history](./api.md#get-apisessionsidmessages).

The top-level `dimensions` of `SessionSnapshot` is the [public snapshot of current values](./world-model.md#dynamic-dimension-snapshot). The optional `dimensionSettlements` is a summary of receipts. The provider and recovery metadata is bound and validated by the host.

Preparation freezes distinct capability `requiredContracts` and data `requiredDataContracts` in session metadata; world preparation reads `plugins` references through the public plan's `selection`. Creation submits explicit plugin IDs and exclusions, while the server freezes world `contract:` references independently; missing features report safe `dataNotices` / `worldDataNotices` (see [receiver rules](./world-data.md#data-receivers)) without blocking play.

> [!WARNING]
> The old raw dimension format is not compatible. Affected development-time worlds, sessions, and snapshots must be rebuilt.

### Turn execution (SSE streamed response)

The `type` values `/api/actions` accepts form a closed set, defined by `actionRequestSchema` in `packages/shared/src/schemas/api-contract.ts` (the server validates them with `validateActionRequest`):

| Command          | Method | Endpoint                                       | Response                  |
| ---------------- | ------ | ---------------------------------------------- | ------------------------- |
| `turn.submit`    | POST   | `/api/actions` `type: "submit_actions"`        | SSE: ProtocolEvent stream |
| `turn.start`     | POST   | `/api/actions` `type: "start_session"`         | SSE: ProtocolEvent stream |
| `turn.retry`     | POST   | `/api/actions` `type: "retry_turn"`            | SSE: ProtocolEvent stream |
| `runtime.retry`  | POST   | `/api/actions` `type: "retry_runtime"`         | SSE: ProtocolEvent stream |
| `runtimes.retry` | POST   | `/api/actions` `type: "retry_failed_runtimes"` | SSE: ProtocolEvent stream |

There are five in total. The player's speech, acts, slash commands and [interaction responses](#interaction-responses) are all actions of `submit_actions`; see [api.md § submit_actions](./api.md#submit_actions). Any other value returns 400 `Unsupported action type`, including the removed `send_message`, `execute_command`, and `submit_interaction`. To emit an event from a plugin, use the built-in `emit-event` tool.

Each frame in the stream is wrapped in a `SseEnvelope`. See "4. SSE envelope format" below.

**`start_session`**

It requires the session to already have a non-empty `activePlugins` (chosen when the session is created). An empty set returns 400 right away. It does not turn into "enable all registered plugins". See [api.md](./api.md#post-apiactions) for details.

**`retry_turn`**

- A normal request's payload is empty. It uses the current committed context to start a new main-loop turn, without player input. After the submission succeeds, the player's turn count goes up by one.
- When it recovers a player turn that answered an interaction, it runs again from the actions that turn recorded in `turn.started`; the answer is not submitted again.
- It does not resume or regenerate historical turns.

**Recovering an unfinished turn**

- Each of the five actions in the table above can add `payload.recoverFromTurnId`. It must match the original action description the server returns.
- The client reads read-only state from `GET /api/sessions/:id/execution`. Refreshing the page does not resubmit the action. The new requestId is sent only after the player explicitly clicks retry.
- Recovery polls every 3 seconds after success. Failures wait 3, 6, 12, and 24 seconds, then at most once every 30 seconds; success resets the delay. Status requests do not add HTTP retries. Polling pauses while hidden and checks immediately on becoming visible, without overlapping reads for the same observation.
- The server checks the source turn inside the session lock. An opening recovery keeps the source of the continuation, and does not increase the player's turn count.
- Before it sends the answer, the execution-state query rechecks the authenticated session generation. If the session was deleted during the query, or rebuilt with the same ID, it returns `409 session_incarnation_changed`, instead of treating the new session's retry input as its own. This read-only check does not wait for a long turn that is running, and it does not resubmit the action automatically.

**`retry_runtime`**

- `payload.runtimeId` must be provided.
- An explicit `retryFromTurnId` must point to an original turn that is committed and still belongs to the current story. The target must still be in the failed state.
- Without a source, it is handled as an ordinary manual call.

Scoped selector retries use host-validated committed public sources; manual calls without a valid source are skipped. Existing paid presentation jobs retain their source and remaining allowance; see [presentation runtimes](./plugins.md#presentation-runtimes).

**`retry_failed_runtimes`**

- The `retryFromTurnId` of the original turn must be provided, along with 1–20 distinct `runtimeIds`.
- After the lock merges the recovery attempts already committed for this source, only targets that are still failed and still active can be re-run.
- The same action runs by stage / DAG and is committed as one unit. It does not count a new turn.
- Both batch recovery and single-task recovery with a source run only the selected targets. Event subscribers, recursion, and background dispatch are not allowed to widen the scope. Ordinary manual / plugin-RPC behavior without a source does not change.
- The original story and the non-target results that were committed successfully are used only as context. They are not committed again.
- An event-triggered target gets back the event the original turn delivered to it; only a target whose source result is `failed` can call write services. Both rules apply to single-task and batch recovery alike; see [API](./api.md#limits-of-a-batch-recovery).
- If one target fails and another is skipped because it depends on the first, both remain waiting for recovery.
- If the whole turn was interrupted and there is no committed source, the original action should be recovered first. A "success" in the trace must not be treated as committed data.

**Traces and summaries during recovery**

- The lifecycle trace and SSE payload of each recovery carry `sourceTurnId` and this attempt's `runtimeIds`. `turnId` keeps the identity of this attempt.
- The client updates a task's recovery state only after a turn or execution final state with `committed: true`, or after it confirms a committed artifact. It keeps the original failure record. A transaction rollback or an interruption does not clear the original failure.
- If a batch operation is interrupted, the `retry` description keeps the same set of targets. The validation of `recoverFromTurnId` does not allow this set to change.
- The new scope also carries `sourceCommitted: true` and `sourceFailedRuntimeIds`, which the server has verified. Older traces may not have these two fields.
- The failure summary fully includes the IDs that are still failing in the source ledger, including inactive ones. It is not cut down to the limit of the selected targets.
- A summary sent during execution reflects the state before it started. Committed final states are settled according to the real result: successful ones are removed, and failed and skipped ones are kept. On a rollback or an interruption, nothing changes. An empty array is also sent.
- The client replaces the old set with the latest summary. Within the same attempt, a committed final state takes priority over an in-execution summary. This way, a trace snapshot with a limit does not miss tasks that have not recovered, and old failures do not come back.
- An ID missing from the summary does not mean there is a success step that can be shown. A success step still needs real execution and commit evidence.

**`payload.inputMessageId`**

`submit_actions` can provide it. The flow is: the browser saves the player's input first, then sends its ID along with the action.

| Case                                                                                             | Result                                                                                                               |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| An uncommitted user record with the same ID and the same content exists in the same session      | The server takes it over in the final commit transaction, keeps the original timestamp, and writes `metadata.turnId` |
| The same input is submitted again in the same turn                                               | The original record is kept                                                                                          |
| The ID is already linked to another turn, the content does not match, or another session owns it | The submission fails                                                                                                 |
| There is no local record                                                                         | Inserted with this ID                                                                                                |
| No ID is provided                                                                                | Generated by the server                                                                                              |

- Two inputs with different IDs but the same text are still two separate inputs.
- A failure recovery keeps the original `inputMessageId`, and does not make a copy of the input again.
- This field does not apply to steering requests.
- Duplicate records in existing development data are not merged automatically. The affected sessions must be created again.

**`payload.branchFromNodeId`**

`submit_actions` can set `branchFromNodeId` to the parent of the new turn. To rewrite an existing child turn, also send its ID in `payload.beforeNodeId`. The two nodes must be direct parent and child in the same session. The new route starts from the state before the original turn, without inheriting later changes to its parent.

Any action request can send the displayed route’s version in the top-level `expectedBranchEpoch` field. The server checks it at admission and again under the execution lock. If the route has changed, it rejects the stale action with `branch_changed` instead of running it on the new route. After `branch.switched`, the Web client reads the branch summary and view at one epoch, then replaces them together. A transient failure leaves the old content on screen and retries automatically; actions stay blocked until the new view is confirmed.

- A missing node or a node in another session produces `error.occurred` with `branch_node_not_found`.
- If checkout is needed and the session has pending approvals or background jobs, `error.occurred` carries `branch_unsettled_work` and includes `activeJobs` and `pendingApprovals` in `details`. A refusal creates no approvals or messages.
- A historical rewrite waits at the settlement barrier, then rechecks its target under the session lock. Only work still pending after the target passes this check is discarded. When a failed or cancelled rewrite restores the projection, `branch.switched` includes `reason: "rewrite-rollback"`; replace optimistic messages with the restored view.
- Set `discardUnsettled: true` to cancel background jobs and clear pending approvals on the old branch. A successful checkout emits `branch.switched` before the new turn’s `execution.started`.

**The difference between a chat turn and a plugin call**

- Natural language from the player goes through `submit_actions` (one `say` action) on `/api/actions`. It triggers the main flow that writes the story.
- The input box first matches slash commands against the session command catalog returned by `GET /api/sessions/:id/plugins`.
  - A known command goes through `/api/sessions/:id/plugin-rpc` as `{ kind: "command", commandId, input }`. It does not go through the main story-writing flow.
  - An unknown command follows the input box's existing rules (during normal idle submission, it is sent as a `command` action).
- A plugin UI button that declares a command uses JSON-RENDER's `invokeCommand`. It goes through `/api/sessions/:id/plugin-rpc` as `{ kind: "command", commandId, args }`. It does not go through the main story-writing flow. It shares argument validation, context, approval, handler, and trace with input-box commands.
- Other custom UI actions use `invokePluginAction`.

### Interaction responses

| Command        | Method | Endpoint       | Response                                                                                                                                     |
| -------------- | ------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `input.submit` | POST   | `/api/actions` | SSE stream for `type: "submit_actions"` (actions that carry `interaction`): `interaction.submitted`, followed by the events of the next turn |

Saving the answer and starting the next turn is one operation: the same session lock and the same transaction. See [api.md § Player interactions](./api.md#player-interaction).

- The `turnId` on the outer layer of `interaction.submitted` is the ID of the next turn.
- The client uses `results[].values` (the values the server saved) to mark the form as submitted.
- The client uses `message` to draw the player's bubble. `message.id` is the ID of the saved message, so refreshing after the turn ends does not add an extra line.

When the answer is not accepted, the stream contains only one `error.occurred`. Nothing is saved, and no turn starts:

| `code`                            | Meaning                                                                                                                                                         | What the client does                                                                                                                                                                                                                                                                                                                           |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"form_rejected"`                 | The values the player filled in did not pass validation. `message` is text for the player, in the session's language                                            | `details.issues` lists each reason by field (`{ field?, message }`. An entry with no `field` belongs to the whole form). Show each message under its field, and focus the first field with an error. Show the errors for the whole form above the fields. Keep what the player already filled in, and do not enter the "execution error" state |
| `"interaction_already_submitted"` | This interaction was already answered (in another tab, or a submission whose answer was lost)                                                                   | Do not resend. Mark the form from `submittedInteractions` in the session view, and use `GET /api/sessions/:id/execution` to watch the turn that the submission started                                                                                                                                                                         |
| `"form_validator_failed"`         | The source plugin's form validator threw an error. `message` is fixed text in the session's language. The raw text the plugin threw goes only to the server log | Show it as an ordinary error. The form can be submitted again                                                                                                                                                                                                                                                                                  |

If the connection drops after the stream has started, do not resend either. The turn keeps running on the server until it commits, and the client recovers by polling execution state and reading the session view.

The optional `notice` field of a form interaction is shown above the fields.

### Plugin management

| Command          | Method | Endpoint                              | Response                          |
| ---------------- | ------ | ------------------------------------- | --------------------------------- |
| `plugin.enable`  | PUT    | `/api/sessions/:id/plugins/:pluginId` | JSON: `{ ok, activePluginIds[] }` |
| `plugin.disable` | DELETE | `/api/sessions/:id/plugins/:pluginId` | JSON: `{ ok, activePluginIds[] }` |

### Plugin RPC

Action and plugin-command scoped stores are read-only: a handler can only query, compute and return a result, with no write method. To write plugin data, use a `runtime`-level call that triggers a function runtime with `trigger.type: manual`, whose writes commit through the proposal transaction. A handler failure retains the existing `handler-threw` and production-safe `500` response. There are no new event or status shapes, player turns or story-attached operation notices. Existing fixed notices for isolated operation failures and concealed-error rules remain unchanged.

This is the single channel for sending "structured instructions" to a plugin. It carries three kinds of calls: action-level, runtime-level, and command-level.

- Action-level and command-level calls return one JSON answer.
- Runtime-level calls split into sync and background answers, depending on `manifest.execution`.

| Command      | Method | Endpoint                       | Response                 |
| ------------ | ------ | ------------------------------ | ------------------------ |
| `plugin.rpc` | POST   | `/api/sessions/:id/plugin-rpc` | JSON variants, see below |

**Request body (choose one of action / runtime / command):**

```json
{
  "kind": "action",
  "pluginId": "my-plugin",
  "action": "my-action",
  "payload": {/* ... */}
}
```

```json
{
  "kind": "runtime",
  "pluginId": "my-plugin",
  "runtimeId": "my-plugin/my-runtime",
  "payload": {/* ... */}
}
```

```json
{
  "kind": "command",
  "commandId": "dice-check:roll",
  "input": "/roll 2d6"
}
```

```json
{
  "kind": "command",
  "commandId": "dice-check:roll",
  "args": { "notation": "2d6" }
}
```

- `kind` is required. The server looks only at it to decide which branch to take, and does not guess from other fields.
- A command request must provide exactly one of `input` or `args`. Not both.
- The server normalizes the two forms into the same `RpcCommandInvocation`. So logs and later handlers identify the same business operation by `commandId + args`. Only `source` keeps the difference in entry point: `composer` (the input box) or `plugin-ui` (the plugin interface).

**Response branches:**

| Status code | Success `status` / error `code`                                                                      | Trigger                                                                                                                                                                          |
| ----------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200         | `ok`                                                                                                 | Action or command level succeeded, or runtime level succeeded in sync mode                                                                                                       |
| 202         | `approval-required`                                                                                  | First call by a community-trust plugin (action, command, or runtime level)                                                                                                       |
| 202         | `accepted`                                                                                           | Runtime level with `schedule.background: true` or `expectsBackgroundFollower`. Includes `jobId` and `turnId`. The state follows through `job-status.updated` and `_runtime_jobs` |
| 400         | Generic error envelope                                                                               | Validation of the kind/field combination, the arguments, or the payload failed                                                                                                   |
| 404         | `unknown_action` / `runtime_not_active` / `command_not_active`                                       | The action is not registered / the runtime is not active / the command is not in the current session catalog                                                                     |
| 409         | `approval_scope_changed` / `session_not_active` / `session_deleting` / `session_incarnation_changed` | While waiting for the lock, the authorization or session generation changed, or the session is paused, ended, or being deleted. The client should refresh and start again        |
| 429         | `queue_full`                                                                                         | Pending approvals exceed the cap                                                                                                                                                 |
| 500         | `runtime_execution_failed` / `background_enqueue_failed` / `turn_commit_failed`                      | Sync execution threw / enqueuing failed. (In background mode, an internal runtime exception goes through SSE, not HTTP)                                                          |

Every non-2xx answer uses `{ error, code?, details? }`. It does not return a business `status`.

**Two authorizations**

Without an implicit trusted-source grant, a community plugin action with a deferred `entry` returns `approval-required` twice in a row:

1. First, authorize `covel:plugin-server-code` (running server code).
2. After the retry, authorize the actual action.

Internal approval keys cannot name ordinary actions; such requests are rejected. See the [action endpoint](./api.md#post-apisessionsidplugin-rpc).

The client shows the approval one stage at a time, and retries the original request. When the same request asks again for the same `(pluginId, action)` authorization, the client stops, and it rejects approval answers that cross sessions.

A batch of answers in one `submit_actions` can involve several source plugins, and there is no limit on the number of stages. Only when the server-code authorization for every source is complete are the answers validated and saved atomically.

**Framework default actions:** see the "Framework default actions" section in [api.md](./api.md#post-apisessionsidplugin-rpc).

Resuming a suspended runtime also requests each missing grant. The client releases its session queue while asking for approval. Switching sessions or denying approval stops retries and leaves the suspension pending. See the [resume endpoint](./api.md#post-apisessionsidsuspensionssuspensionidresume).

### RPC Approval

Per-action community RPCs still need explicit approval; [trusted sources](./plugin-installation.md#trusted-sources) skip only server-code and `runtime:*` prompts and preserve owner/operator checks. After the framework returns 202, the frontend reads the pending items through the endpoints below, and submits a decision.

| Command           | Method | Endpoint                              | Response                                 |
| ----------------- | ------ | ------------------------------------- | ---------------------------------------- |
| `approval.list`   | GET    | `/api/sessions/:id/approvals`         | JSON: `{ items: RpcApprovalPending[] }`  |
| `approval.decide` | POST   | `/api/approvals/:approvalId/decision` | JSON: `{ ok, decision, scope, pending }` |

**Decision request body:**

```json
{
  "decision": "allow",
  "scope": "once"
}
```

| Field      | Values                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| `decision` | `"allow"` or `"deny"`                                                                                     |
| `scope`    | `"once"` (the default, usable once within 60 seconds) or `"session"` (valid for the rest of this session) |

For the detailed flow chart, see [api.md](./api.md#rpc-approval-flow).

Each pending item and each approval is bound to the session generation saved on the server and to the plugin's revocation generation. After a revoke, disable, or delete, or after a rebuild with the same ID, an old decision returns `409 approval_scope_changed`. An authorization held in memory by an old pod cannot be used on the new generation either.

## 3. Query endpoints

Read-only data fetches, answered with normal REST GET responses:

<!-- prettier-ignore -->
| Query | Endpoint | Response |
| --- | --- | --- |
| Session list | `GET /api/sessions?worldId=` | `{ items: SessionRecord[] }` |
| Session detail | `GET /api/sessions/:id` | `SessionRecord` |
| Session view | `GET /api/sessions/:id/view` | `SessionSnapshot` (messages/steps are the most recent window plus an opaque `messagesCursor`. `submittedInteractions` lists the interactions already answered in the window's turns) |
| Message list | `GET /api/sessions/:id/messages` | `FlatMessage[]` (all of them) |
| Message page | `GET /api/sessions/:id/messages/page` | `CursorPage<FlatMessage>` (cursor-based) |
| Character list | `GET /api/sessions/:id/characters` | `{ items: CharacterRecord[] }` |
| Plugin list | `GET /api/sessions/:id/plugins` | `{ active[], available[] }` |
| State query | `GET /api/sessions/:id/state` | `{ tables }` |
| Plugin data | `GET /api/sessions/:id/plugin-data/:pluginId/:ns` | `{ items[] }` |
| World list | `GET /api/worlds` | `{ items: WorldRecord[] }` |
| Execution trace | `GET /api/traces/:sessionId` | `{ events[], nextCursor }` (the latest 5000 events. Use the cursor to read older ones) |
| Trace pages | `GET /api/traces/:sessionId/turns/page` | `{ turns[], nextCursor }` (cursor-based) |
| Service health | `GET /api/health` | `{ status, version, bootId, timestamp, storage, vector }` |

Model capability lookup can use `credentials=1` and the existing `X-Slot-Config` header to request server credential availability for a custom connection. It remains a read-only JSON query, makes no model call, and adds no SSE event; see the [model database API](./api.md#model-database-model-db) for parameters, validation, and the boolean response field.

## 4. SSE envelope format

Every frame in the `/api/actions` stream uses the same outer structure (`packages/shared/src/types/api-contract.ts`):

```typescript
interface SseEnvelope {
  type: string; // event type, one of CovelEventType
  requestId: string; // id of the request that opened the stream
  traceId: string; // trace id
  sessionId: string; // session id
  turnId: string; // turn id
  flowId: string; // mirrors traceId
  seq: number; // sequence number, increases monotonically
  timestamp: string; // ISO timestamp
  payload: Record<string, unknown>; // event data
}
```

Frames on `/api/events/stream` use a different structure, `ProtocolEvent`: `{ id, type, sessionId, turnId?, source?: { pluginId, runtimeId }, payload, timestamp }`.

## 5. Frontend event routing

`handleSseEvent` is the only handler for in-turn events. It looks up the event type in the route table `SSE_EVENT_ROUTES` and passes each event to the matching state slice. Events marked `"ignored"` in the table change no state; an unknown type only logs a console warning:

```
narrative.completed   → messages (completed); drops that runtime's draft
output.draft          → outputDrafts (replaces the runtime's draft)
output.retracted      → outputDrafts (revising: keeps the place; stopped: removed)
output.accepted       → outputDrafts (accepted, awaiting commit)
interaction.requested → messages (block)
event.emitted         → ignored (no client state)
interaction.submitted → handled by the caller that submitted the form: SUBMIT_BLOCK + player bubble (not through handleSseEvent)
execution.started     → executionSteps
runtime.started       → executionSteps
runtime.deferred      → executionSteps (pending, attached to the source turn by sourceTurnId)
runtime.completed     → executionSteps
runtime.failed        → executionSteps
job-status.updated    → executionSteps (background terminal state, by data.originTurnId)
execution.completed   → committed=true: finalize; committed=false: settle progress + executionError; both set executing=false and drop the turn's drafts
error.occurred        → executionError
```

## 6. Transport layer (actual implementation)

This section describes the real implementation. **There is no unified transport abstraction layer**, and there is no swappable Transport implementation.

Communication is carried by these **concrete** paths (matching the three groups in the "Architecture overview"):

| Direction          | Actual implementation                                                                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command (upstream) | REST `POST`, with hard-coded `fetch('/api/...')` (`apps/web/src/services/`)                                                                                                         |
| In-turn Event      | Data-only SSE on `POST /api/actions`, parsed with `fetch` + `ReadableStream` (`apps/web/src/services/sse.ts` / `api/actions.ts`, envelope = `SseEnvelope`)                          |
| Side-channel Event | Named SSE on `GET /api/events/stream`, read with `fetch`, reconnecting with the `lastEventId` query parameter (`apps/web/src/services/subscription.ts`, envelope = `ProtocolEvent`) |
| Query (read-only)  | REST `GET`, standard JSON                                                                                                                                                           |

The only real deployment abstraction is in the **data layer**, not the transport layer. `DataService` in `apps/web/src/services/data-service.ts` distinguishes `local` (the browser's IndexedDB) and `remote` (the server API). But it **only handles create, read, update, and delete of data**. Turn execution and the two SSE streams above still connect directly to the server, even in `local` mode.

### WebSocket upgrade path

Moving to WebSocket is **not** as simple as "swap in another Transport implementation". Upstream and downstream are both written directly where the `fetch` calls above are. To adopt WebSocket, you need to add WS handling and frame encoding and decoding on both the server and the frontend.

## 7. Debug trace events

The diagnostic events of the built-in `TurnEmitter` are saved and broadcast on a "best effort" basis:

- If the storage interface throws synchronously or rejects asynchronously, the event is still broadcast.
- If the broadcast throws, the saves that have already started are still awaited.
- The fallback warning when delivery fails contains only the event type, sessionId, turnId, and traceId. It does not copy the raw exception or the trace body.
- If a hook trace fails to deliver, it does not change a policy result that was already accepted, and it does not trigger a duplicate runtime cleanup.
- A missing diagnostic record does not mean a domain commit failed.

### Thinking output and continuation

**Where thinking content goes**

`LLMResponse.reasoningContent` is the thinking text or summary the provider returns, kept separate from the narrative content. When the provider gives it, the adapter takes it from these places:

| Protocol      | Source                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Chat          | `reasoning_content` or `reasoning` (DeepSeek and DashScope use the former. groq, OpenRouter, and newer vLLM use the latter) |
| Responses     | `output[].summary[].text`                                                                                                   |
| Anthropic     | `thinking` block                                                                                                            |
| Gemini native | thought part                                                                                                                |

- Encrypted or redacted state and signatures are never treated as displayable text.
- When the provider returns no readable content, the thinking panel is not shown.

**`<think>…</think>` written inside the body**

Some models write their thinking directly into the answer (Qwen3, DeepSeek-R1 and their distilled versions, behind a gateway that passes it through as body text).

- This part is moved out of the Chat and Responses text and placed into `reasoningContent` and `reasoning-delta`. Streamed answers work the same way. The method is the same as the `extractReasoningMiddleware` of the AI SDK.
- A tag cut by a stream chunk is held back until it is complete, and only then processed.
- When an answer is cut off inside a thinking block, everything from there to the end counts as thinking.
- This kind of thinking is not sent back to the model. Its continuation record has the source `think`, and later requests to the same target send only the answer text. This is what these models expect.

**Which field is used to send thinking back on the Chat protocol**

The field used to send thinking back is determined by the endpoint address, so Covel does not keep a list of providers:

- An answer that arrives with a `reasoning` field carries a `providerContinuation` that records this field.
- When a request carries such a continuation, and the protocol, model, and address are all the same, the thinking for each assistant message is sent back as `reasoning`.
- Otherwise the generic `reasoning_content` is used. It is also the default of the AI SDK's openai-compatible provider.
- groq rejects `reasoning_content` on assistant messages.

**How it is shown in the interface**

- The session record and the DEBUG page put this text in an expandable section that is collapsed by default.
- Entries in the session are grouped by the source turn and the runtime, with one entry for each completed model call. This includes the gateway calls of function plugins.
- Live action events and content restored from a saved trace use the same identity (`turnId`, runtime, event type, `flowId`, `seq`). So a replay does not create duplicate entries.
- Reloading restores the locally available execution history, and the trace window kept by the server.
- When a detached task completes, it triggers a snapshot recovery.
- Thinking content is shown only after each call ends. Token-by-token streaming display in the interface is not part of this convention.

**`reasoning-delta` and timeouts**

`LLMStreamEvent.reasoning-delta` and narrative fragments are two separate kinds of events. It counts as "the provider is active":

- It counts toward the first-token timeout. After the first output, it also counts toward the idle timeout.
- Each text, thinking, and tool-call event restarts the idle wait. So a stream that keeps writing has no total time limit.
- Provider-required backoff time is not counted. After a transport attempt that was rate-limited or failed (HTTP 429 / 5xx, honoring `retry-after`), the first-token timeout is paused. When a later attempt gets an answer, the timer restarts.
- The runtime deadline and the request budget still apply.

**`providerContinuation`: passing native content back on tool continuation**

`tool-argument-delta` reports activity and, when the provider supplies them, argument fragments (`index`, `id`, `name`, `argumentsDelta`, or `arguments` replacing all arguments). Before the gateway switches to the next provider it sends `stream-reset`, which voids the earlier fragments. Complete calls still reach the loop only after protocol terminal and refusal checks; a later refusal fails the request even after a full tool block arrives. Fragments only produce story drafts: they are not tool results and never become player story text directly. See [tool submission capabilities](./slots.md#tool-submission-capabilities) for strict selection and endpoint scope.

- It saves the provider's native answer entries in their original order, including signed and encrypted thinking. It is used for a tool continuation only when the protocol, model, and address are all the same.
- A native Gemini tool turn keeps its ordered parts, which carry `thoughtSignature`.
- When a native Gemini continuation arrives, and the protocol is unchanged but the model or address has changed, a continuation with a signature fails with `CONFIG_ERROR`.
- When switching to another protocol, the generic history is rebuilt, and Gemini's signatures are not replayed.
- The runtime carries this uninterpreted field through the stream completion, the assistant's tool-call message, and the suspended history. The trace payload used for display and answers uses only `reasoningContent`.
- The trace of a request may include replayed native entries, because it reflects the request that was actually sent.

**References**

This separation follows the [AI SDK reasoning stream protocol](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol) and [how each vendor's Responses continuation works](https://github.com/vercel/ai/blob/main/packages/openai/src/responses/convert-to-openai-responses-input.ts). Covel keeps its own gateway and does not add an SDK dependency. The shape of native Gemini requests follows [Google generateContent](https://ai.google.dev/api/generate-content), [thought signatures](https://ai.google.dev/gemini-api/docs/thought-signatures), and [the AI SDK's Google language model](https://github.com/vercel/ai/blob/main/packages/google/src/google-language-model.ts). These references guide only the part that is already implemented. They do not mean full parity with the AI SDK's features. The request-format behavior also refers to [Alibaba Cloud's Chat API](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions), [OpenAI reasoning](https://developers.openai.com/api/docs/guides/reasoning), and [Anthropic thinking](https://platform.claude.com/docs/en/build-with-claude/thinking).

### Trace event payloads

These events use the standard SSE envelope, and they are saved to `trace_events` at the same time. The runtime's `TurnEmitter` (`packages/runtime/src/trace/turn-emitter.ts`) emits them, and they go to two places:

- `trace_events`, used by the `/api/traces` read endpoints and the `/debug` inspector.
- The global `EventBus`. The `/api/actions` SSE route then forwards them according to `FORWARDED_EVENT_TYPES` (the set generated from `COVEL_EVENT_META[type].forwardToActionStream`).

The table lists full diagnostic payloads. Gameplay streams use the content-free projection described below.

<!-- prettier-ignore -->
| Type | Payload |
| --- | --- |
| `tool.calling` | `{ runtimeId, pluginId, toolName, toolCallId, label, arguments, source, approvalStatus, skipped?: true, skipReason? }` |
| `tool.completed` | `{ runtimeId, pluginId, toolName, toolCallId, label, result, parsedResult, durationMs, approvalStatus, success: true }` |
| `tool.failed` | `{ runtimeId, pluginId, toolName, toolCallId, label, code, error, hint?, details?, durationMs, approvalStatus, success: false, skipped?: true, skipReason? }`  `code` uses `ToolErrorCode`; `error` is the full message and `hint` is optional correction guidance. Codes: `invalid-input`, `not-found`, `ambiguous`, `refused`, `unavailable`, `timeout`, `conflict`, `cancelled`, `internal`. |
| `domain-event.previewed` | `{ runtimeId, pluginId, toolCallId, topic, data }`. A temporary display signal after `emit-event` passes validation. Persistent business state is still committed by the normal event chain |
| `llm.calling` | `{ runtimeId, pluginId, slot, model, provider?: string \| null, messages, tools, attempt, startedAt, queueWaitMs?, streaming? }`. `slot` is the role the runtime requests. In production, the gateway resolves it to `model` / `provider` before the call. A custom adapter that does not support role resolution can omit `provider` |
| `llm.responded` | `{ runtimeId, pluginId, text?, reasoningContent?, toolCalls?, usage, finishReason, durationMs, attempt, error? }`. `usage` is `{ inputTokens, outputTokens, cachedInputTokens?, cacheWriteInputTokens? }`. `inputTokens` is the total input including cache reads and writes. The last two are subsets reported by the provider. Incomplete provider responses fail; no truncated narrative is retained. |
| `step.started` | `{ runtimeId, pluginId, turnId, runId, step, maxSteps, toolCount, toolChoice, finalizer? }`. Sent after `PreStep` and before `llm.calling` for ordinary requests. The single reserve carries `finalizer: true`, offers only submission and uses `toolChoice: { name: "submit-output" }`. |
| `step.completed` | `{ runtimeId, pluginId, turnId, runId, step, durationMs, finishReason?, usage?, toolCalls, retries, notes, stopReason?, finalizer? }`. Closes each started step exactly once after its tool events. `toolCalls` is `[{ name, success }]`, including submission attempts; `retries` is `[{ attempt, reason }]`. `notes` is `[{ kind, count?, ignored?, reason?, attempt? }]` with kinds `output-rejected`, `submission-only`, `loop-perturbation`, `late-steering`, `tool-activated`, `tool-narrowed`; only categories and counts are included. `stopReason` appears only on the terminal step. |
| `gateway.responded` | The success result of a function-runtime gateway. Text and object calls carry `{ runtimeId, pluginId, method, finishReason, usage, reasoningContent?, model?, provider?, durationMs }`. `model/provider` is the target actually hit after fallback. Transcription calls also carry `usage/model/provider` when available. Old traces, or custom gateways that do not support this metadata, may lack them |
| `message.completed` | `{ runtimeId, pluginId, turnId, runId, content, len }`. Trace-only accepted computation, recorded before commit; never forwarded as player narrative. |
| `block.emitted` | `{ runtimeId, pluginId, proposalId, source, block }` |
| `ui.rendered` | `{ runtimeId, pluginId, proposalId, source, render, block }`. The action stream and `state` topic send the same committed payload; the block ID and metadata come from the commit result |
| `ui.part.update` | `{ runtimeId, pluginId, proposalId, part }`. Emitted once per entry in `parts` after a `ui.render` proposal commits; `forwardToActionStream: false`, trace and subscription channel only |
| `hook.fired` | `{ event, hookName, pluginId, runtimeId?, targetId?, targetType, proposalType? }` |
| `hook.rewrote` | `{ event, hookName, pluginId, runtimeId?, targetId?, diff?, proposalType? }` |
| `hook.aborted` | `{ event, hookName, pluginId, runtimeId?, targetId?, reason, proposalType? }` |
| `command.invoked` | `{ invocationId, commandId, command, pluginId, action, source, canonical, raw, argv, args }`. The input box and JSON-RENDER use the same structure |
| `command.completed` | The fields of `command.invoked` + `{ durationMs, resultOk? }` |
| `command.failed` | The fields of `command.invoked` + `{ durationMs, error }` |

`tool.completed` means the executor accepted the tool result; it does not mean its proposals were committed. Cancellation before acceptance emits only `tool.failed`; cancellation after acceptance does not emit a failure for the same call. Tool trace or domain-event preview delivery failures only warn and do not turn a successful tool result into a failure. A call that never executed emits a `tool.calling` / `tool.failed` pair without `tool.completed`. Both carry `skipped: true`, `skipReason` (`hook-aborted`, `suspended`, `terminated` or `aborted`), `durationMs: 0` and `approvalStatus: "auto-allowed"`. They appear only in the transcript and trace, not executed tool records, failure accounting or `step.completed.toolCalls`; concealed runtimes still strip `code`, `error`, `skipped` and `skipReason`.

Gameplay action streams and ordinary state subscriptions strip prompt/reply text, arguments, results and review details from step/LLM/tool/hook/child/function/gateway progress. Concealed steps drop `toolCalls` and retain only `submissionAccepted: true` for successful submissions, including finalizers. This marks output acceptance, not a successful commit. Full diagnostic payloads remain in traces and explicit `topics=trace` subscriptions, subject to concealed and delegation privacy. They must never be projected into player story messages. `message.completed` records acceptance timing; committed `narrative.completed` records presentation timing.

**`command.*`**

- The TurnEmitter of the action-level command dispatcher writes these to `trace_events`, and publishes them to the `trace` subscription topic. `forwardToActionStream: false`, so they do not appear in the game's `/api/actions` stream.
- The three events share `invocationId` as their `traceId/turnId`.
- The log does not save the handler's full return value. It records only the final state, the duration, and an optional `resultOk`.

> [!WARNING]
> `raw` / `args` go into the trace by design. Command arguments must not contain API keys, credentials, or other secrets.

**Additional notes on payloads**

Read endpoints `/api/traces/*`:

- They do not change the original `payload`. Instead they add three things to each event: the saved `id`, an `eventOrder` that increases monotonically within this answer, and a unified `diagnostic` summary. A client can find a failure directly with `diagnostic.error`, and find the size of a prompt and the path to its body with `diagnostic.prompt`. It does not need to guess payload fields by event type.
- `eventOrder` starts at 0. It only gives the order by time within the current API answer (the full result or one page). It is not a global database sequence number, and it cannot be compared across pages.
- `diagnostic.severity` is `info` / `warning` / `error`, with errors taking priority. A successful `llm.responded`, `gateway.responded`, `utils.fetch.responded`, `tool.completed`, `runtime.completed`, or `function.completed` that takes 1000ms or more is marked `warning`, and carries `diagnostic.warning = { code: "slow", thresholdMs: 1000 }`.
- `tool.*` events carry a `diagnostic.tool` summary: name, callId, whether arguments and results are available, the paths to content such as `payload.arguments` / `payload.result`, success, and durationMs. The raw arguments and results remain only in `payload`.

Time fields of `llm.calling`:

- `payload.startedAt` (also shown in `diagnostic.startedAt`) records when the request to the provider actually started. The event's own `timestamp` is still the time the trace row was saved. Some adapters write the calling event a bit later, so they can first confirm the final provider and model. To judge duration, use `startedAt` together with the `durationMs` of the responded event.
- `queueWaitMs` is the number of milliseconds this attempt actually waited for the framework's concurrency slot. The model call's `durationMs` starts counting once the slot is obtained, and includes the time spent reading the answer stream. Historical data, or calls that do not go through the retry layer, may have no queue metric. Do not read "missing" as 0.

Final states of runtimes:

- The final state of a newly executed runtime is published after `PostRuntime` and the output and cancel checks. A final failure uses `runtime.failed`, and a final success or pause uses `runtime.completed`. The action SSE turns a "skipped" into `runtime.skipped`.
- The final-state payload keeps `turnId` and `runId`. It does not mean the transaction commit succeeded.
- When the turn commit succeeds, but the writes of an optional runtime were discarded on their own, the main turn sends a `runtime.failed` for it before `execution.completed` (with the reason for the discard). The client uses it to override the earlier `runtime.completed`.
  - Each nested run (`ctx.recursiveCall`) discarded with it gets one too. The payload carries the `runId` and `turnId` of the discarded run.
  - The client shows one step per runtime in a turn. So when the top-level run of the same runtime committed, no correction is sent for its discarded nested run, which would show the committed run as failed.
- In historical data, `runtime.completed` with `status: "failed"`, and `turn.completed` with `committed: false`, still count as diagnostic failures.
- When an LLM attempt fails and then succeeds on retry, the failure record is still kept. The interface should show "recovered attempts" separately from the task's final state.

Request content in `llm.calling`:

- It can include `responseFormat`, `defaults`, and `maxOutputTokens`, which describe the structured output and generation limits the runtime requested. The request actually sent to the provider is in the optional `providerRequests` array. This array does not exist when only a custom LLM adapter is provided and it has no observation hook. In that case, the final request should not be guessed from the logical messages.
- The format of `providerRequests[]`: `{ schemaVersion: 1, provider, protocol, body, complete, omittedFieldCount, startedAt, durationMs, transportAttempt, statusCode?, failed? }`.
  - `body` is the JSON after the HTTP adapter serializes it. It includes the structured prompt that the adapter adds, the conversion of messages and tools, and the values after parameter overrides.
  - The order of the array keeps the sequence of target fallbacks and HTTP retries. `transportAttempt` starts at 0 for each protocol request.
  - Correlation relies on the outer trace / turn / runtime / attempt identifiers. It does not add domain writes, and it is not a basis for recovery.
- Within one `providerRequests` array, an identical request body is saved only once. Duplicate items use `schemaVersion: 2`, with `bodyRef` in place of `body`. Their other attempt metadata is kept on each item.
  - `bodyRef` is the index (starting at 0) of an earlier item in the same array that carries the full request body. Reference chains, forward references, and cross-trace references are not allowed.
  - The HTTP observation callback still returns the full v1 request. Deduplication happens only when the trace is serialized.
  - The debug page supports the complete items from history, and resolves references when viewing and copying. An invalid reference is shown as "unavailable", and the body is not guessed.
  - Logical messages and the actual protocol request are still kept separately.
- The observation hook reports when the HTTP call returns or fails. So `statusCode: 200` only means HTTP accepted the request. It can still fail after streaming output. Use `llm.responded` and the runtime's settlement as the source of truth.
- The request content for the HTTP call is saved before the first fragment of the text stream is emitted. If the process exits before HTTP returns, there may be no record. The trace is best effort, and a complete audit at a crash is not guaranteed.
- `llm.calling.tools` is `Array<{ name, description, jsonSchema }>`. It is converted from `LLMToolDefinition.parameters`, and it keeps the logical schema. The final form written out per protocol is in `providerRequests`.
- `llm.calling.provider` is `null` where a call goes straight to `generate` / `generateStream` and no resolved provider string is available. Calls routed by role fill in the provider name (`openai`, `anthropic`, `deepseek`, `qwen`).

Privacy boundary:

- Authentication headers, API keys, the provider base URL, and configuration objects are not collected.
- For any extra metadata, only the number of omitted fields is recorded.
- A resource URL with query parameters, credentials, or a fragment is redacted, and marked `complete: false`.
- When an unsupported version, `complete: false`, or an external resource that has already expired is encountered, an offline tool must report that it "cannot fully rebuild" the call.
- `complete: true` only means the JSON request content is complete. It does not guarantee that the resource stays valid forever, that HTTP headers can be rebuilt, or that the real model result is deterministic.
- The request body follows the existing trace rules for access to and retention of sensitive content. It contains the player's text, and it must not be treated as a redacted log that can be exported publicly.
- The `gateway.*` events of a function runtime still record only the shape, and do not widen the range of body content collected.

### Sub-agent events

`delegate-batch` uses the existing tool/subagent event families. Every attempted entry has a unique `subagentCallId`, points `parentCallId` at the enclosing batch tool, and carries content-free zero-based `batchIndex` on its child events, including refusals. Completion order can interleave; a completed child remains speculative until the enclosing tool succeeds, and outer cancellation does not emit a second child terminal event. Claims, not event totals, determine root delegation usage. Billable totals count reported leaf `llm.responded` / gateway usage once, including steps before a later failure; child summaries and tool results add no billable calls.

One run of a [sub-agent](./plugins.md#sub-agents) emits `subagent.*`. Like `recursive.*`, they go to the trace only (`forwardToActionStream: false`).

<!-- prettier-ignore -->
| Type | Payload |
| --- | --- |
| `subagent.started` | `{ subagentCallId, parentCallId, parentRuntimeId, parentPluginId, runtimeId, pluginId, turnId }`. Emitted when a provider is found and the run starts |
| `subagent.completed` | The fields of `subagent.started` + `{ stopReason, durationMs, usage? }`. `usage` is the sum over the run's steps, `{ inputTokens, outputTokens }` |
| `subagent.failed` | `{ subagentCallId, parentCallId, parentRuntimeId, parentPluginId, turnId, code, error, durationMs, runtimeId?, pluginId?, stopReason?, cancelledBy?, fault? }`. `code` is a `ctx.agents.run` error code and `error` fixed text. A call refused before a provider is found (an invalid request, a cap, no provider or several) has no `runtimeId` / `pluginId`. A refusal because the provider is paused in the session still carries its `runtimeId` / `pluginId`. `fault?` is the kernel attribution `"runtime"` or `"timeout"`. `cancelledBy` is `parent` or `player` |
| `subagent.writes-dropped` | The sub-agent's identity + `{ count }`. It should never appear: a sub-agent has read-only tools only. Any writes or events it produces anyway are dropped and counted |

- `subagentCallId` is the ID the kernel gives the run; it is also the `runId` of the sub-agent's `step.*` events. `parentCallId` is the `toolCallId` of the `delegate` call, or the `runId` of the function runtime that called `ctx.agents.run`.
- The sub-agent's own `step.*`, `llm.*`, `tool.*` and other events are stored as usual, with the sub-agent's `runtimeId`, plus `subagentCallId`, `parentCallId` and `parentRuntimeId`. These IDs are not content: when an `io.concealed` runtime's content is hidden, they are kept together with `cancelledBy`.
- The `delegate` call itself is an ordinary `tool.calling` / `tool.completed` / `tool.failed` in the caller's trace, with `approvalStatus: auto-allowed`.

## Event bus lifecycle and client handler failures

**`flush()` and `close()`**

- `EventBus.flush()` waits for the bounded oversized-event persistence queue to drain. It does not wait for cross-process delivery, and it does not block new events.
- `EventBus.close()` can be called more than once. It does these things in order: stops local emitting and remote receiving; unsubscribes where supported; clears the timers that wait for gaps; waits for unfinished persistence, ordered publishing, and reads of received references to finish; and finally closes the transport it owns.
- After close, calls to `emit()` are ignored.
- A transport can return an unsubscribe function from `subscribe()`, and implement `close()` when it holds resources. The PostgreSQL implementation uses this lifecycle to release its LISTEN/NOTIFY client.
- The server's shutdown order: close the workers first, then the bus, and finally the storage behind the bus.

**World file watcher**

- The world file watcher stops receiving before the worker shuts down, and it waits for reloads it has already accepted to finish.
- Reloads of the same physical world directory run in order. So an earlier, slower load cannot overwrite the result of a later reload.
- If a producer goes over the time budget for draining, the shutdown process keeps its dependencies open and leaves cleanup to process exit.

**Event handlers in the browser**

- An action stream pauses only its own session’s background subscription, with pause counts per session. Switching sessions does not abort the old action stream or its checkpoint commit; the new session can connect immediately. Subscriptions pause while the page is hidden and resume when it becomes visible.
- The browser subscription isolates each event handler.
- When a handler throws synchronously, the report includes the session ID, the event ID and type, and the error type. It does not record the event payload or the exception message, and other subscribers keep running.
- Connection recovery and `system.reset` still rebuild from authoritative state. A single handler warning does not change the replay cursor, and it does not trigger a retry.

**Batched notifications**

- Batched plugin data notifications are grouped by `(sessionId, pluginId)`, even when one store call writes to several sessions.
- Notifications inside a transaction are buffered and sent only at commit. On rollback they are discarded.

**Warnings from media resolution**

Warnings from media resolution in the browser state the session, the media ID, and the HTTP status or error type. They do not include signed URLs or exception messages, so media access tokens do not enter diagnostic logs.

### UI slot projection events

| Event                                                     | Purpose                                                                       |
| --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `ui.slot.changed { slot, key?, value, revision }`         | Updates committed UI state                                                    |
| `ui.slot.preview { slot, key?, value, revision, turnId }` | Temporarily covers the display for one turn, without changing committed state |
| `ui.slot.cleared { turnId }`                              | Removes the previews for this turn                                            |

- These events are forwarded to both the action stream and background subscriptions.
- When a turn completes, fails, or is cancelled, the client also clears its previews. Leaving a session or unmounting its host clears that session’s entire slot cache; revisiting reads authoritative state again. Refreshing the same session preserves its active previews.
- A preview that arrives late for a turn that has already ended is ignored. Explicitly starting a new execution allows the same turn ID to be retried.
- A GET that was sent before a newer SSE event must not overwrite those updates when its answer arrives.

Stage departure memory retains only already-displayed public images on the client. It adds no `ui.slot.*` event or bridge payload and does not change revision ordering. Slots still reflect the current cast immediately; see [UI slots](./ui-panels.md#stagecast1) for animation and reset rules.

## Source execution snapshot

A plugin that reads "what the player typed this time" has two values:

- `ctx.playerMessage`: the text command of the current execution.
- `ctx.session.lastPlayerInput`: the most recent structured submission, recorded after the source execution is accepted. Its shape is `{ id, sessionId, turnId, formId, values, createdAt }`. It is `null` when nothing has been submitted.

About `lastPlayerInput`:

- "Most recent" is judged by the saved UTC `createdAt`. When timestamps are equal, the order is decided by the lexicographic order of `id`. It does not depend on the database's enumeration order.
- `values` accepts only JSON data.
- A form may come from an earlier turn. A plugin that uses it must interpret it through the source identifier. It must not automatically treat an old form as a command for this time.

`turn-digest@1` contains `turnId/playerMessage/locale/narrativeText/toolCallSummaries/lastPlayerInput/runtimeResults`:

- `runtimeResults` lists only the `runtimeId` and status (`success/failed/skipped/suspended`) that the source turn had already seen at the moment of recording. It does not include consumers that have not run yet, and it does not include retry seeds from other turns.
- Only successful story text and accepted tool calls go into the text summary. Tool calls from a runtime declaring `io.concealed: true` are excluded from `toolCallSummaries`; `runtimeResults` still includes its ID and status.

How snapshots are saved:

- The kernel copies and freezes the commit and the digest, and saves the same source snapshot in the job's transaction.
- When a worker recovers, it validates the snapshot against the shared schema, and it does not look up the latest form again.
- Normal execution, manual, and resume each record it once, after the new execution is accepted.

> [!WARNING]
> This convention supports only the current format. Old jobs and old session snapshots that lack the new fields must be rebuilt.

## Plugin call trace

`plugin.service.completed` is a trace-only event, with `forwardToActionStream: false`.

- The payload includes `callId/parentCallId?/sessionId/turnId?/runtimeId?/toolCallId?/callerPluginId/providerPluginId/name/contract/durationMs/outcome/errorCode?`. A call made from a tool (including an agent's imported service tool) carries `toolCallId`, which matches the `tool.*` trace of the same tool call.
- `errorCode` is a fixed classification: `invalid-options`, `cycle-or-depth-limit`, `admission-error`, `unavailable`, `input-validation`, `invocation-error`, `output-validation`, `timeout`, `cancelled`. `input-validation` means the provider rejected the input.
- Extension calls also carry the metadata the host registers: `extension: { point, id, slot? }`.
- The input, the output, the raw exception, and the private `diagnosticScope` are not recorded.

**How calls are counted and timed**

- The raw validation of the output, the ownership handling `attributeOutput`, and the final validation all happen at the completion boundary of the same call. A failure is counted as one `output-validation`.
- A cache hit does not add a call.
- An execution with a real TurnEmitter reuses its `traceId/retryScope/seq`, and waits for the saved attempt to finish. `durationMs` does not include the time spent reading and writing the trace.
- When observation fails, only one fixed warning is sent. It does not change the plugin's result.
- A UI background display with no turn emitter goes only into a bounded in-process window, and does not fabricate a turn trace.

**Diagnostic events do not take up replay buffer space**

- Diagnostic `trace` events are sent live only on the event bus. They do not take up the subscription replay buffer, and their payloads are not saved again in `events`. After reconnecting, diagnostics are read through the trace API.
- Across processes, a large trace frame references the trace row that was saved originally. Ordinary state events keep ordered replay and gap detection.
- If a live-only trace reference is lost or cannot be read, only a log entry is written. The state replay is not invalidated.
- If reading a reference for a state event fails, it still triggers a replay reset. The reason: if the event is lost, the committed state the consumer sees would differ.

## Plugin view read-only port

Declarative [SessionMessages / SessionComposer](./ui-components.md#live-session-view-components) render directly through the host, without this port. Input reuses player-source `submit_actions` and existing interaction responses. Refusal or busy admission retains drafts; UI callbacks are not plugin RPC and do not imply persistence.

Plugin views reuse the sandbox MessagePort. Complete `{ type: "state", value }` messages carry version 4 in `value.session`: messages hold committed stories only, and stories not yet committed appear in `drafts` as the player's setting allows. There is no story append channel. This adds no HTTP or SSE endpoint. Reading requires player consent bound to plugin ID and the spec plus HTML content hash; revocation closes the page. Declared, validated public methods return safe outcomes. See [Plugin views](./ui-panels.md#plugin-views) for the authoritative projection and consent rules.

<a id="auto-advance-events"></a>

### Advancement events

When the web client submits new input, it stops the old request and waits for the browser checkpoint before sending the accepted input. A further submission during that wait shows a session-busy notice and preserves the new text, fields and queued selections. The composer must retain its draft when the submission call reports that it was not accepted.

| Event                       | Payload                                                                                                                                                                         | Client handling                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `execution.round.completed` | `requestId`, `rootId`, `turnId`, `round`, `limit`, plus completion fields `runtimeCount`, `resultCount`, `durationMs`, `committed`, `error?`, `abortReason?`, `resyncRequired?` | Settle only the named execution's messages, steps and deltas; keep the request running |
| `execution.advance`         | `requestId`, `rootId`, `phase: waiting \| running \| stopped`, `round`, `limit`, `turnId?`; also `reason` when stopped                                                          | Show or clear progress; generate no story text                                         |

The root, setup and opening each emit their own round completion. Automatic rounds start at `round: 1`. Ordering is: root started → round completed → advance waiting → next round started → advance running → runtime/story events → round completed; repeat as permitted, then advance stopped → one request-terminal `execution.completed`. The opening handoff retains its existing stopped-before-start marker. Infrastructure failures retain `error.occurred`; started requests still terminate. Rejections before execution create no round event.

Stop reasons form a finite enum: `yielded-to-player`, `no-eligible-story`, `ambiguous-story`, `limit`, `disabled`, `player-stop`, `new-input`, `pending-input`, `session-unavailable`, `execution-failed`, `prerequisite-unavailable`. `pending-input` means an unresolved suspension, or an unanswered form, choice or confirmation after the player's last message; an older interaction the player answered by typing instead no longer blocks, matching the UI. Reasons contain no model content. Reaching the cap or yielding to the player is a normal end. A later failure discards only that round's uncommitted content; terminal `resync: true` aggregates post-commit publication failures from any round.

After a setup execution, `no-eligible-story` does not prove setup is complete. The client still checks the session clock; an attempted but unfinished setup with no unanswered interaction shows the [setup notice](./api.md#setup-runtime-control-retry--skip), even when the message list is empty.

Recovery's optional `advance` uses the same payload; `unknown` does not establish completion. Clients handle events under request ownership and ignore old request cleanup and regressive progress. New events contain no prompts, tool arguments, operation summaries or concealed content. Foreground rounds share one fault identity: faults count immediately once, while clean verdicts reset only when the group closes; a newer background verdict survives old group cleanup. Setup is excluded and background jobs retain separate accounting.

## Private delegation projections

Actor `intent` stays in the orchestrator's live in-memory conversation. The kernel records provenance from the resolved provider and tool-call ID, projecting child model traces, parent delegate arguments/results, persisted tool records and transcript copies in later parent `llm.calling` events. `/turns`, action streams and trace APIs read projected values. Concealed providers' complete delegated content receives the same protection. The live model transcript retains paired tool calls and results. When a completing tool becomes output directly, an ordinary actor supplies only public segments; a concealed delegate supplies no content. Arbitrary business JSON keys named `intent` do not determine provenance.

Once an execution records private delegation, public request copies also omit each message's native continuation state (`providerContinuation`) and reasoning (`reasoningContent`), which can repeat arguments or private results. When the context budget condenses tool steps into a digest, the kernel retains each line's call provenance and replaces only private-call lines with a fixed marker in public copies. Native continuations, reasoning and condensed digests sent to the model remain unchanged.

Actor failures and cap refusals use `subagent.failed`, without a new actor event family or `runtime.failed`/execution errors for isolated failures. The story may commit. Rejected independent operations still produce only the existing fixed `operation.failed` notice. Deliberately rewriting private data into story prose is outside this structured projection guarantee.

## Creation role and existing actions

Optional seatRole selects only the new human seat; see [creation API](./api.md#creation-role) for validation/defaults. Hosts can direct/narrate/advance; spectators can only advance. The server still assigns action source and uses the existing round settlement, advancement and single request-terminal events. This choice adds no event or scheduler.

<a id="presentation-completed"></a>

## `presentation.completed`

Each settled presentation records one trace terminal, without forwarding to `/api/actions` or adding a player no-output notification. Host identity is `pluginId`, `runtimeId`, optional `runId` / `turnId` / `jobId`; source correlation is `sourceTurnId` and `sourceExecutionId`. `status` is `updated`, `no-op` or `failed`. No output always includes a fixed `reason`; codes are defined by the [presentation contract](./plugins.md#presentation-runtimes).

```json
{
  "pluginId": "gallery-display",
  "runtimeId": "gallery-display/render",
  "sourceTurnId": "source",
  "sourceExecutionId": "execution",
  "status": "no-op",
  "reason": "budget-exhausted",
  "budget": {
    "calls": { "limit": 2, "used": 2 },
    "generations": { "limit": 1, "used": 1 }
  }
}
```

The event contains no raw input, free-text reason, asset path, reply or credential. Dispatch and cache hits use existing `gateway.calling` / `gateway.responded`, recording method and cache status only; provider error text stays outside presentation diagnostics.

## Sandbox session page protocol

Ordinary session webviews use one MessagePort and public projection version 4. `pending[].interaction` and opaque per-frame handles replace raw blocks; `input` exposes human seats and currently permitted actions. Independently consented methods request player actions, interaction answers, own manual runtimes, abort and own-panel navigation. Replies contain only fixed safe outcomes, without execution internals. The authoritative field tables, limits, replay budget and retirement rules are in the [session bridge](./ui-panels.md#sessionprojection-version-4). Normal HTTP/SSE authorization and proposal commit retain their existing boundaries.

### Session theme snapshots

The read-only `theme` array from `GET /api/ui-specs` supplies validated static appearance. Player selection uses the device SettingsStore, adding no theme action, RPC, SSE or capability grant; existing page writes and content consent remain independent. Existing sandbox `theme` snapshots may carry the relevant session’s effective safe palette, scheme and package content identity plus host fonts/radii, without CSS, resource listings, setting entries, host markers or session IDs. Calls without a session retain base appearance. See the [theme contract](./theme-packages.md#selecting-in-a-session).

## Sandbox region lifecycle

Main and composer share the existing public session protocol. Ready, fixed page-error, ping/pong with increasing IDs and shutdown use the same MessagePort, without another HTTP/SSE channel. Each frame has an independent lease and handles; retirement prevents state, append and reply delivery. Mutations and approval grants also check the lease after credential lookup, immediately before HTTP dispatch. Application script resource failures send the fixed page-error signal even when HTML and the bridge script loaded successfully. See [page failure and recovery](./ui-panels.md#page-failure-and-recovery) for protocol fields, visibility grace and recovery.
