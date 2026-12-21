/**
 * Unified DataStore interface and record types.
 *
 * Sessions bind global world revisions. Server deployments switch backends through
 * STORE_BACKEND (memory | sqlite | pg). Browser-private persistence uses the
 * dedicated Dexie BrowserVault contract rather than implementing DataStore.
 *
 * Record type definitions are organised by domain under `./records/*`; this
 * module re-exports them all so existing `../types.js` imports keep working,
 * and additionally declares the `DataStore` interface and store config types.
 */

// ── Record type re-exports (by domain) ───────────────────────────

export type { CharacterSchemaRecord, LorebookOwner } from "@covel/shared";
import type {
  CharacterSchemaRecord,
  LorebookOwner,
  OperationSettlement,
} from "@covel/shared";

import type {
  WorldRevisionRecord,
  SessionWorldBindingRecord,
  SessionSeedCompletionRecord,
} from "@covel/shared/world-content";
export type {
  WorldRevisionRecord,
  SessionWorldBindingRecord,
  SessionReceiverBinding,
  SessionSeedCompletionRecord,
} from "@covel/shared/world-content";
export type { WorldRecord } from "./records/world-records.js";
export { normalizeWorldRecord } from "./records/world-records.js";

export type { ServerSettingRecord } from "./records/server-setting-records.js";
export type { PluginGrantRecord } from "./records/plugin-grant-records.js";
export type { InstanceDataRecord } from "./records/instance-data-records.js";

export type {
  SessionRecord,
  SessionUpdatePatch,
} from "./records/session-records.js";
export { mergeSessionPatch } from "./records/session-records.js";

export type {
  FailedRuntimeResult,
  TurnResultRecord,
  ToolCallRecordRow,
  RuntimeOutputRecord,
  InteractionRecordRow,
  RuntimeOutputFilters,
  InteractionRecordFilters,
} from "./records/runtime-records.js";

export type {
  EventRecord,
  MessageRecord,
  CharacterRecord,
} from "./records/state-records.js";

export type {
  PluginDataRecord,
  TraceEventRecord,
} from "./records/plugin-records.js";

export type {
  LorebookEntryRecord,
  TurnMessageRecord,
  SessionSummaryRecord,
  PlayerInputRecord,
} from "./records/memory-records.js";

export type {
  SnapshotKind,
  SnapshotPayload,
  SnapshotSessionState,
  SnapshotRecord,
  SnapshotMetadata,
  SuspensionRecord,
  SuspensionBasis,
  SuspensionWriteBaseline,
  SuspensionWriteTarget,
  SuspendedLoopState,
} from "./records/snapshot-records.js";
export type {
  ReplaceSessionBranchStateInput,
  TurnNodeCheckpointKind,
  TurnNodeInputSummary,
  TurnNodeLineage,
  TurnNodeMetadata,
  TurnNodeRecord,
} from "./records/branch-records.js";

// Session-lifecycle records live in @covel/shared (the cross-layer contract);
// re-exported here so store consumers import them alongside the store records.
export type {
  SetupRuntimeState,
  SetupAttemptState,
  SetupAttemptRecord,
  LogicalTurnLedgerRecord,
  JobStatusState,
  JobStatusRecord,
  RuntimeExportRecord,
} from "@covel/shared";

export type {
  PaginationOpts,
  TimeCursor,
  CursorPageOpts,
} from "./records/pagination-records.js";

// ── Local imports for the DataStore interface signatures ─────────

import type { WorldRecord } from "./records/world-records.js";
import type { ServerSettingRecord } from "./records/server-setting-records.js";
import type { PluginGrantRecord } from "./records/plugin-grant-records.js";
import type { InstanceDataRecord } from "./records/instance-data-records.js";
import type {
  SessionRecord,
  SessionUpdatePatch,
} from "./records/session-records.js";
import type {
  FailedRuntimeResult,
  TurnResultRecord,
  ToolCallRecordRow,
  RuntimeOutputRecord,
  InteractionRecordRow,
  RuntimeOutputFilters,
  InteractionRecordFilters,
} from "./records/runtime-records.js";
import type {
  EventRecord,
  MessageRecord,
  CharacterRecord,
} from "./records/state-records.js";
import type {
  PluginDataRecord,
  TraceEventRecord,
} from "./records/plugin-records.js";
import type {
  LorebookEntryRecord,
  TurnMessageRecord,
  SessionSummaryRecord,
  PlayerInputRecord,
} from "./records/memory-records.js";
import type {
  SnapshotRecord,
  SnapshotMetadata,
  SuspensionRecord,
} from "./records/snapshot-records.js";
import type {
  ReplaceSessionBranchStateInput,
  TurnNodeLineage,
  TurnNodeRecord,
} from "./records/branch-records.js";
import type {
  PaginationOpts,
  CursorPageOpts,
} from "./records/pagination-records.js";
import type {
  SetupAttemptRecord,
  SetupAttemptState,
  LogicalTurnLedgerRecord,
  JobStatusRecord,
  RuntimeExportRecord,
} from "@covel/shared";

// ── Domain sub-interfaces ────────────────────────────────────────
//
// `DataStore` is composed from the focused domain interfaces below rather than
// declared as one flat god-interface (audit H3 / A1). Each sub-interface owns a
// single persistence domain and is named to align with the backend record
// modules (`postgres/pg-*-records.ts`, `common/sql-*-records.ts`) and the
// `contract/suites/*` groups. The backends already compose method groups this
// way — e.g. `buildPgData()` in `postgres/pg-store.ts` spreads
// `createPgSessionRecords` / `createPgStateRecords` / `createPgSnapshotRecords`
// / … — so these interfaces simply give that decomposition a name at the type
// layer. `DataStore` re-composes them all (see below) into a shape that is
// byte-for-byte identical to the previous flat interface, so every downstream
// `import { DataStore }` is unaffected.

/** Session lifecycle CRUD (`pg/sqlite session-records`). */
export interface SessionStore {
  createSession(session: SessionRecord): Promise<void>;
  getSession(id: string): Promise<SessionRecord | null>;
  /**
   * Updates the given fields of an existing session; a missing session is
   * left alone. `metadata` is merged shallowly into the stored object: each
   * key replaces its value, a key whose value is `undefined` is removed, and
   * an empty result is stored as no metadata. The merge is atomic on every
   * backend, so two concurrent updates of different keys both survive. Two
   * updates of the same key still race (one wins), and a caller that reads
   * metadata to decide what to write needs the session lock.
   */
  updateSession(id: string, patch: SessionUpdatePatch): Promise<void>;
  listSessions(): Promise<SessionRecord[]>;
  deleteSession(id: string): Promise<void>;
}

/**
 * Turn / runtime execution records — turn results, runtime results, tool
 * calls, runtime outputs, and interaction records. Aligns with the single
 * `runtime-records` module (`common/sql-runtime-records.ts`) and the
 * `runtime-record-suites` contract group.
 */
export interface RuntimeRecordStore {
  // ── Turn Results ──
  saveTurnResult(record: TurnResultRecord): Promise<void>;
  /** Filter before decoding result payloads; recursive artifacts are excluded. */
  queryTurnResults(
    sessionId: string,
    options: {
      turnId?: string;
      since?: string;
      origins?: readonly TurnResultRecord["origin"][];
      commitStatus?: TurnResultRecord["commitStatus"];
      newestFirst?: boolean;
      limit?: number;
    },
  ): Promise<TurnResultRecord[]>;
  listTurnResults(
    sessionId: string,
    limit?: number,
  ): Promise<TurnResultRecord[]>;
  /**
   * Settle a persisted execution artifact's commit outcome.
   *
   * `saveTurnResult` writes the row BEFORE proposals commit, so it starts
   * `pending`. The commit-owning caller marks it `committed` or `failed`;
   * a row still `pending` afterwards is a crash signature, which is otherwise
   * indistinguishable from a successful turn. No-op when the turn has no row.
   *
   * A `committed` row is final: settling the turn `failed` leaves it, its
   * runtime results and operations unchanged. A late failure report, such as
   * an attempt abandoned after another one with the same turn id committed,
   * must not misreport durable work.
   *
   * `failedRuntimes` settles those entries of `runtimeResults` as `failed`
   * with their `error`: a committed execution may still drop an optional
   * runtime's writes, and its recorded result must not read as success.
   *
   * `settledOperations` gives write-service operation records their final
   * status, by record id, on every row of the turn.
   */
  setTurnResultCommitStatus(
    sessionId: string,
    turnId: string,
    status: TurnResultRecord["commitStatus"],
    failedRuntimes?: readonly FailedRuntimeResult[],
    settledOperations?: readonly OperationSettlement[],
  ): Promise<void>;

  // ── Tool Calls ──
  saveToolCall(record: ToolCallRecordRow): Promise<void>;
  listToolCalls(
    sessionId: string,
    turnId?: string,
  ): Promise<ToolCallRecordRow[]>;

  // ── Runtime Outputs (translation layer) ──
  saveRuntimeOutput(record: RuntimeOutputRecord): Promise<void>;
  getRuntimeOutput(
    sessionId: string,
    id: string,
  ): Promise<RuntimeOutputRecord | null>;
  listRuntimeOutputs(
    sessionId: string,
    filters?: RuntimeOutputFilters,
  ): Promise<RuntimeOutputRecord[]>;

  // ── Interaction Records (translation layer) ──
  saveInteractionRecord(record: InteractionRecordRow): Promise<void>;
  listInteractionRecords(
    sessionId: string,
    filters?: InteractionRecordFilters,
  ): Promise<InteractionRecordRow[]>;
  /** Page forward by write sequence as in {@link TurnMessageStore.listTurnMessagesAfter}. */
  listInteractionRecordsAfter(
    sessionId: string,
    after: number | null,
    limit: number,
  ): Promise<WriteOrderedInteractionRecord[]>;
}

/** Session-scoped event log. Part of `sql-session-content-records`. */
export interface EventStore {
  saveEvent(record: EventRecord): Promise<void>;
  listEvents(
    sessionId: string,
    options?: { topic?: string; limit?: number },
  ): Promise<EventRecord[]>;
  /**
   * Targeted by-id read (event ids are globally unique). `sessionId` is a
   * scope guard: an id belonging to another session returns null. Used by the
   * EventBus transport to re-fetch oversize cross-pod events without a full
   * `listEvents` scan.
   */
  getEventById(sessionId: string, id: string): Promise<EventRecord | null>;
  deleteEventsBefore(sessionId: string, before: string): Promise<void>;
}

/** Chat/narrative message log. Part of `sql-session-content-records`. */
export interface MessageStore {
  addMessage(record: MessageRecord): Promise<void>;
  /**
   * Insert a finalized user input, or adopt its same-session, same-content
   * uncommitted browser row by id. Preserve its timestamp and reject occupied
   * or ids committed to a different turn; identical same-turn commits are
   * no-ops. Call within the turn finalization transaction.
   */
  commitPlayerInputMessage(record: MessageRecord): Promise<void>;
  /** One message of this session by ID, or null. */
  getMessage(sessionId: string, id: string): Promise<MessageRecord | null>;
  listMessages(
    sessionId: string,
    pagination?: PaginationOpts,
  ): Promise<MessageRecord[]>;
  /**
   * Keyset page of messages, oldest-first. `before` omitted ⇒ the newest
   * `limit` messages (session-restore's initial window); `before` set ⇒ the
   * `limit` messages immediately older than that `(createdAt, id)` position
   * (scroll-up "load older"). A single descending, limited query — a long
   * session never loads its whole history. Keeps `listMessages`'s ascending
   * offset semantics untouched (the media GC scan depends on them).
   */
  listMessagesPage(
    sessionId: string,
    opts: CursorPageOpts,
  ): Promise<MessageRecord[]>;
  /**
   * Which of `ids` name a message of this session, in no particular order.
   * A point lookup by ID: a caller that only needs to know whether some
   * messages are stored (bulk sync skipping the ones it already wrote) does
   * not read the session's history for it. An empty `ids` returns `[]`.
   */
  listExistingMessageIds(
    sessionId: string,
    ids: readonly string[],
  ): Promise<string[]>;
  /** Page forward by write sequence as in {@link TurnMessageStore.listTurnMessagesAfter}. */
  listMessagesAfter(
    sessionId: string,
    after: number | null,
    limit: number,
  ): Promise<WriteOrderedMessage[]>;
}

/** Character records. Part of `sql-session-content-records`. */
export interface CharacterStore {
  getCharacterSchema(sessionId: string): Promise<CharacterSchemaRecord | null>;
  upsertCharacterSchema(record: CharacterSchemaRecord): Promise<void>;
  /** Replace the complete snapshot, including timestamps. Null fields clear attributes. */
  upsertCharacter(record: CharacterRecord): Promise<void>;
  listCharacters(sessionId: string): Promise<CharacterRecord[]>;
  getCharacter(sessionId: string, id: string): Promise<CharacterRecord | null>;
  deleteCharacter(sessionId: string, id: string): Promise<void>;
}

/**
 * The latest change of one lorebook entry, character or plugin data row,
 * deletions included. Read the record itself to learn what the change was: a
 * record that is gone was deleted.
 */
export type RecordChange =
  | {
      readonly kind: "lorebook";
      readonly owner: LorebookOwner;
      readonly id: string;
      readonly seq: number;
    }
  | { readonly kind: "character"; readonly id: string; readonly seq: number }
  | {
      readonly kind: "plugin_data";
      readonly pluginId: string;
      readonly namespace: string;
      readonly key: string;
      readonly seq: number;
    };

export interface RecordChangeQuery {
  /** Only changes with a higher `seq`; null reads from the start. */
  readonly after: number | null;
  /** Only changes up to this `seq`, inclusive. */
  readonly through?: number;
  /** Only the plugin data of this namespace. */
  readonly pluginData?: {
    readonly pluginId: string;
    readonly namespace: string;
  };
  readonly limit: number;
}

/**
 * Change feed of the records a search index is built from (`common/write-order-ddl.ts`).
 * Every insert, update and delete of a lorebook entry, character or plugin data
 * row gives that record the next write number of its session. One row per
 * record is kept, so the feed grows with the records a session ever had, not
 * with its writes. Numbers follow the order writes were saved in: a change is
 * never visible before one with a lower `seq` of the same session.
 */
export interface RecordChangeStore {
  /** Current `session_write_counters.value` for `sessionId` (0 when absent). */
  getSessionWriteSeq(sessionId: string): Promise<number>;
  /** Changes of a session in ascending `seq` order. `limit <= 0` ⇒ `[]`. */
  listRecordChanges(
    sessionId: string,
    query: RecordChangeQuery,
  ): Promise<RecordChange[]>;
}

export interface PluginDataBatchCasEntry {
  readonly namespace: string;
  readonly key: string;
  /** Null creates only if absent; otherwise match the JSON envelope's version. */
  readonly expectedVersion: number | null;
  readonly value: unknown;
  readonly timestamp: string;
}

/** Session-scoped plugin KV data (`common/sql-data-crud.ts`). */
export interface PluginDataStore {
  /** Bounded prompt projection: oldest half, then most recently updated rows. */
  getPluginDataPromptWindow(
    sessionId: string,
    pluginId: string,
    namespace: string,
    maxEntries: number,
  ): Promise<{ entries: PluginDataRecord[]; total: number }>;
  /** Indexed namespace query, optionally filtered by a top-level JSON string field. */
  queryPluginData(options: {
    namespace: string;
    sessionId?: string;
    pluginId?: string;
    valueFilter?: { field: string; values: readonly string[] };
  }): Promise<PluginDataRecord[]>;
  /** All comparisons succeed and all rows commit, or no rows change. */
  compareAndSetPluginDataBatch(
    sessionId: string,
    pluginId: string,
    records: readonly PluginDataBatchCasEntry[],
  ): Promise<boolean>;
  setPluginData(record: PluginDataRecord): Promise<void>;
  setPluginDataBatch(records: readonly PluginDataRecord[]): Promise<void>;
  /**
   * Atomically create or replace one plugin-data row when its current revision
   * matches `expectedUpdatedAt`.
   *
   * Passing `null` is insert-if-absent. Passing a timestamp updates only when
   * the existing row has that exact `updatedAt`; a missing or changed row
   * returns `false`. This is the portable CAS primitive used by durable
   * framework control planes (runtime jobs, leases) without weakening the
   * plugin-data JSON contract.
   */
  compareAndSetPluginData(
    record: PluginDataRecord,
    expectedUpdatedAt: string | null,
  ): Promise<boolean>;
  getPluginData(
    sessionId: string,
    pluginId: string,
    namespace: string,
    key: string,
  ): Promise<PluginDataRecord | null>;
  /**
   * One plugin's rows in `(createdAt, pluginId, namespace, key)` order, the
   * order of every plugin-data list. A rewrite keeps a row's `id` and
   * `createdAt`, so the order of a session's rows is the same from turn to
   * turn, in a fork, and in another run of the same scripted session.
   */
  listPluginData(
    sessionId: string,
    pluginId: string,
    namespace?: string,
    pagination?: PaginationOpts,
  ): Promise<PluginDataRecord[]>;
  /**
   * List every plugin_data row for a session across ALL pluginIds and
   * namespaces. Used by the snapshot payload builder (audit 2026-04-20
   * finding 7.2) so that plugins which wrote plugin_data without ever
   * producing a runtime result (install hooks, data-only providers,
   * plugins that suspended before completing) are not silently dropped
   * from the snapshot.
   *
   * Implementations should key off the `(sessionId)` index; the shape is
   * the same as `listPluginData`, just without the pluginId filter. The
   * plugin-scoped `listPluginData` remains the narrower, high-traffic API.
   */
  listPluginDataSessionScope(
    sessionId: string,
    pagination?: PaginationOpts,
  ): Promise<readonly PluginDataRecord[]>;
  /**
   * List one namespace's rows for a session across every pluginId, in the
   * order of every plugin-data list: `(createdAt, pluginId, namespace, key)`. Framework control planes (runtime jobs) keep one
   * namespace per plugin and need the session-wide view without loading every
   * other plugin's data.
   */
  listPluginDataByNamespace(
    sessionId: string,
    namespace: string,
  ): Promise<readonly PluginDataRecord[]>;
  deletePluginData(
    sessionId: string,
    pluginId: string,
    namespace: string,
    key: string,
  ): Promise<void>;
}

/** World package registry (`common/sql-world-records.ts`). */
export interface WorldStore {
  listWorlds(): Promise<WorldRecord[]>;
  getWorld(id: string): Promise<WorldRecord | null>;
  /** Atomically insert a world, returning false when its id already exists. */
  createWorld(record: WorldRecord): Promise<boolean>;
  upsertWorld(record: WorldRecord): Promise<void>;
  deleteWorld(id: string): Promise<void>;
}

/** Trace event journal. Part of `sql-session-journal-records`. */
/**
 * Server-scoped settings (`common/sql-server-setting-records.ts`): values the
 * server acts on, shared by every process that uses the database. A key that
 * is not set has no row.
 */
export interface ServerSettingStore {
  /** Every stored setting, in key order. */
  listServerSettings(): Promise<ServerSettingRecord[]>;
  /** Insert the setting or replace its value. */
  setServerSetting(record: ServerSettingRecord): Promise<void>;
  deleteServerSetting(key: string): Promise<void>;
}

/**
 * Persistent L3 per-plugin capability grants (`common/sql-plugin-grant-records.ts`),
 * shared by every process that uses the database. Not session-scoped.
 */
export interface PluginGrantStore {
  /** Every stored plugin grant, in pluginId order. */
  listPluginGrants(): Promise<PluginGrantRecord[]>;
  getPluginGrant(pluginId: string): Promise<PluginGrantRecord | null>;
  upsertPluginGrant(record: PluginGrantRecord): Promise<void>;
  deletePluginGrant(pluginId: string): Promise<void>;
}

/**
 * Non-secret instance-scoped plugin KV (`common/sql-instance-data-records.ts`),
 * shared by every process that uses the database. Not session-scoped.
 */
export interface InstanceDataStore {
  getInstanceData(
    pluginId: string,
    namespace: string,
    key: string,
  ): Promise<InstanceDataRecord | null>;
  listInstanceData(
    pluginId: string,
    namespace?: string,
  ): Promise<InstanceDataRecord[]>;
  upsertInstanceData(record: InstanceDataRecord): Promise<void>;
  deleteInstanceData(
    pluginId: string,
    namespace: string,
    key: string,
  ): Promise<boolean>;
  deletePluginInstanceData(pluginId: string): Promise<number>;
}

export interface TraceStore {
  addTraceEvent(record: TraceEventRecord): Promise<void>;
  getTraceEventById(
    sessionId: string,
    id: string,
  ): Promise<TraceEventRecord | null>;
  queryTraceEvents(
    sessionId: string,
    options: {
      turnId?: string;
      types?: readonly string[];
      excludeTypes?: readonly string[];
      newestFirst?: boolean;
      limit?: number;
    },
  ): Promise<TraceEventRecord[]>;
  listTraceEvents(
    sessionId: string,
    pagination?: PaginationOpts,
  ): Promise<TraceEventRecord[]>;
  /**
   * Keyset page of trace events, oldest-first. `before` omitted ⇒ the newest
   * `limit` events; `before` set ⇒ the `limit` events immediately older than
   * that `(createdAt, id)` position. The debug turn view groups the returned
   * events by `turnId` and reconciles the boundary turn across pages, so this
   * stays an event-level cursor. `trace_events` is the fastest-growing table —
   * this bounds the read; `listTraceEvents`'s full scan is left for the media
   * GC scan that needs every row.
   */
  listTraceEventsPage(
    sessionId: string,
    opts: CursorPageOpts,
  ): Promise<TraceEventRecord[]>;
  /** Delete a session's trace events created strictly before `before` (ISO). */
  deleteTraceEventsBefore(sessionId: string, before: string): Promise<void>;
}

/**
 * Whole-session turn-message aggregates, computed store-side so the per-turn
 * pipeline never has to load the full message history just to count it.
 */
export interface TurnMessageStats {
  /** Total messages with `sourceType === "player"` (the turn number). */
  readonly playerMessageCount: number;
}

/** One compacted turn message and the session summary that replaced it. */
export interface CompactedTurnMessageTag {
  readonly id: string;
  readonly summaryId: string;
}

/** A message and its save order in the session (see `listMessagesAfter`). */
export type WriteOrderedMessage = MessageRecord & {
  readonly writeSeq: number;
};

/** An interaction record and its save order in the session (see `listInteractionRecordsAfter`). */
export type WriteOrderedInteractionRecord = InteractionRecordRow & {
  readonly writeSeq: number;
};

/** A player input and its save order in the session (see `listPlayerInputsAfter`). */
export type WriteOrderedPlayerInput = PlayerInputRecord & {
  readonly writeSeq: number;
};

/** A turn message and its save order in the session (see `listTurnMessagesAfter`). */
export type WriteOrderedTurnMessage = TurnMessageRecord & {
  readonly writeSeq: number;
};

/** Append-only turn-message log. Part of `sql-session-journal-records`. */
export interface TurnMessageStore {
  appendTurnMessage(record: TurnMessageRecord): Promise<void>;
  /**
   * The session's messages, oldest-first. `turnId` keeps only the messages of
   * that turn: a caller that needs one turn does not load the whole log.
   */
  listTurnMessages(
    sessionId: string,
    options?: PaginationOpts & { readonly turnId?: string },
  ): Promise<TurnMessageRecord[]>;
  /**
   * List only messages NOT yet folded into a compaction summary
   * (`compactedAtTurnId` unset), oldest-first. Because the compactor always
   * tags a contiguous prefix of the timeline, this is exactly the raw suffix
   * the prompt builder and the compactor itself operate on — the compacted
   * prefix is represented by `listSessionSummaries` instead. With compaction
   * enabled this read stays bounded for the life of a session, unlike
   * {@link listTurnMessages}.
   */
  listUncompactedTurnMessages(
    sessionId: string,
    limit?: number,
  ): Promise<TurnMessageRecord[]>;
  /**
   * Forward read in save order: the first `limit` messages whose `writeSeq` is
   * greater than `after` (all messages from the start when `after` is null),
   * lowest `writeSeq` first. Lets incremental consumers (vector-ingest's recall
   * cursor, a plugin's `readTurnMessages`) walk the log without loading it
   * whole. `limit <= 0` ⇒ `[]`.
   *
   * `writeSeq` follows the order messages were saved in, not `createdAt`: a
   * background execution takes its timestamps while it runs and can be saved
   * after a later turn, and a cursor on `createdAt` would step over it. A
   * message is never visible before one with a lower `writeSeq` of the same
   * session, so a cursor at the last `writeSeq` read misses nothing.
   */
  listTurnMessagesAfter(
    sessionId: string,
    after: number | null,
    limit: number,
  ): Promise<WriteOrderedTurnMessage[]>;
  /**
   * Aggregate counts over the FULL message log (compacted rows included),
   * resolved as a grouped count query on SQL backends. Replaces the per-turn
   * "load every row and count in JS" scan.
   */
  getTurnMessageStats(sessionId: string): Promise<TurnMessageStats>;
  /**
   * Return the **most recent** `limit` turn messages, ordered oldest-first
   * (the tail of {@link listTurnMessages}).
   *
   * This differs from `listTurnMessages(sessionId, { limit })`, which returns
   * the OLDEST `limit` rows (ascending order + front-truncated). Backends
   * resolve this with a single descending-ordered, limited query, so a long
   * session never loads its whole history into memory just to keep the tail
   * (recall search, plugin "recent context" reads). A `limit <= 0` returns an
   * empty array.
   */
  listRecentTurnMessages(
    sessionId: string,
    limit: number,
  ): Promise<TurnMessageRecord[]>;
  /**
   * The compacted messages of a session and the summary each was folded into,
   * oldest-first, without their content. A snapshot records this mapping; it
   * does not need the text of the whole log to build it.
   */
  listCompactedTurnMessageTags(
    sessionId: string,
  ): Promise<CompactedTurnMessageTag[]>;
  /**
   * Tag a set of turn messages as compacted into the given summary.
   * Sets `compactedAtTurnId = summaryId` on each message identified by
   * `messageIds`. Original content is preserved; only the prompt-build path
   * uses the summary in place of the compacted span.
   */
  tagTurnMessagesCompacted(
    sessionId: string,
    messageIds: readonly string[],
    summaryId: string,
  ): Promise<void>;
  /**
   * Repoint selected already-compacted messages to a replacement summary.
   * Omitting sourceSummaryIds selects all compacted messages in the session. Used when the compactor merges prior summaries so no
   * message retains an orphaned summary id.
   */
  retagCompactedTurnMessages(
    sessionId: string,
    summaryId: string,
    sourceSummaryIds?: readonly string[],
  ): Promise<void>;
}

/** Player form-input records. Part of `sql-session-journal-records`. */
export interface PlayerInputStore {
  /** Newest form submission ordered by createdAt, then byte-ordered ID. */
  getLatestPlayerInput(sessionId: string): Promise<PlayerInputRecord | null>;
  savePlayerInput(record: PlayerInputRecord): Promise<void>;
  /**
   * Delete the rows of `ids` that belong to the session. Only for abandoning
   * interaction answers whose consuming turn never committed; committed
   * history is never deleted through this method. A deletion is not a write:
   * it does not advance the session write counter.
   */
  deletePlayerInputs(sessionId: string, ids: readonly string[]): Promise<void>;
  listPlayerInputs(sessionId: string): Promise<PlayerInputRecord[]>;
  /** Page forward by write sequence as in {@link TurnMessageStore.listTurnMessagesAfter}. */
  listPlayerInputsAfter(
    sessionId: string,
    after: number | null,
    limit: number,
  ): Promise<WriteOrderedPlayerInput[]>;
}

/** Published revisions are immutable. Bindings and seed completions belong to one session. */
export interface WorldContentStore {
  saveWorldRevision(record: WorldRevisionRecord): Promise<void>;
  getWorldRevision(revisionId: string): Promise<WorldRevisionRecord | null>;
  getWorldRevisionByDigest(
    worldId: string,
    contentDigest: string,
  ): Promise<WorldRevisionRecord | null>;
  listWorldRevisions(worldId: string): Promise<WorldRevisionRecord[]>;
  countWorldRevisionBindings(revisionId: string): Promise<number>;
  deleteUnreferencedWorldRevisions(
    worldId: string,
    keepRevisionIds?: readonly string[],
  ): Promise<number>;
  setSessionWorldBinding(record: SessionWorldBindingRecord): Promise<void>;
  getSessionWorldBinding(
    sessionId: string,
  ): Promise<SessionWorldBindingRecord | null>;
  deleteSessionWorldBinding(sessionId: string): Promise<void>;
  markSessionSeedCompleted(record: SessionSeedCompletionRecord): Promise<void>;
  markSessionSeedsCompletedBatch(
    records: readonly SessionSeedCompletionRecord[],
  ): Promise<void>;
  listSessionSeedCompletions(
    sessionId: string,
  ): Promise<SessionSeedCompletionRecord[]>;
}

/** Session-scoped lorebook entries (`common/sql-data-crud.ts`). */
export interface LorebookStore {
  /**
   * Upsert a batch of session-scoped lorebook entries. Same `(sessionId, owner, id)`
   * replaces the existing row. The batch is atomic: when one entry fails, none
   * of the batch is written. Used by the `lorebook.upsert` proposal commit
   * handler and by plugins that emit world data through the lorebook
   * pipeline.
   */
  upsertLorebookEntries(records: readonly LorebookEntryRecord[]): Promise<void>;
  /**
   * List all session-scoped lorebook entries for the given session, sorted
   * by `insertionOrder` ascending then `id` ascending for deterministic
   * output. Used by the snapshot payload builder (FU-4) and by the
   * session-context loader's world-entries injection.
   */
  listSessionLorebookEntries(
    sessionId: string,
  ): Promise<readonly LorebookEntryRecord[]>;
  getLorebookEntry(
    sessionId: string,
    owner: LorebookOwner,
    id: string,
  ): Promise<LorebookEntryRecord | null>;
  /** Delete the exact owner-scoped entry. */
  deleteLorebookEntry(
    sessionId: string,
    owner: LorebookOwner,
    id: string,
  ): Promise<void>;
}

/** Compactor summaries. Part of `sql-session-journal-records`. */
export interface SessionSummaryStore {
  saveSessionSummary(record: SessionSummaryRecord): Promise<void>;
  listSessionSummaries(
    sessionId: string,
  ): Promise<readonly SessionSummaryRecord[]>;
  deleteSessionSummaries(
    sessionId: string,
    summaryIds?: readonly string[],
  ): Promise<void>;
}

/** Runtime suspension records. Part of `sql-snapshot-records`. */
export interface SuspensionStore {
  /** Update only continuation JSON while the exact unresolved/claim marker still matches. */
  updateSuspensionContinuation(
    id: string,
    continuation: SuspensionRecord["pendingContinuation"],
    expectedResolution?: string,
  ): Promise<boolean>;
  saveSuspension(record: SuspensionRecord): Promise<void>;
  getSuspension(id: string): Promise<SuspensionRecord | null>;
  /**
   * Record that the resume committed: sets `resolvedAt` and drops the
   * consumed continuation (`settledSuspensionContinuation`).
   */
  markSuspensionResolved(id: string): Promise<void>;
  listSuspensions(sessionId: string): Promise<readonly SuspensionRecord[]>;
  deleteSuspension(id: string): Promise<void>;
  /**
   * Atomically claim an unresolved suspension.
   *
   * Returns the claim marker (`"claimed:<iso>"`, now the record's
   * `resolvedAt`) when the suspension existed and was unresolved. Returns
   * `null` if the suspension does not exist or was already claimed/resolved.
   *
   * Used by the resume route to guarantee exactly-once execution of a
   * suspended runtime even under concurrent resume requests
   * (audit 2026-04-20 finding 2). Callers should treat a `null` return as
   * "409 Conflict" and abandon the request.
   *
   * On successful completion of the resume pipeline, the caller overwrites
   * the claim sentinel via `markSuspensionResolved(id)`. On failure, the
   * caller releases its claim with `releaseSuspensionClaim(id, claim)`.
   */
  claimSuspension(id: string): Promise<string | null>;
  /**
   * Make a suspension claimable again, only while `claim` (the marker
   * `claimSuspension` returned) is still what the record holds. Returns
   * `false` and changes nothing when the record is gone, was resolved, or was
   * released by the stale-claim sweep and claimed again by another resume.
   */
  releaseSuspensionClaim(id: string, claim: string): Promise<boolean>;
  /**
   * Stale suspensions for the global expiry sweep: records still unresolved
   * (`resolvedAt` unset) whose `createdAt` is strictly older than
   * `olderThanIso`, oldest first. Claimed (in-flight, `"claimed:<iso>"`) and
   * resolved records are never listed.
   *
   * Not session-scoped: one call covers every session. `olderThanIso` is an
   * ISO-8601 UTC timestamp compared lexicographically. The sweep abandons each
   * record under its session lock, the way `DELETE /suspensions/:id` does, so
   * the turn it held back is settled (`apps/server/src/routes/api/suspension-sweep.ts`).
   */
  listExpiredSuspensions(
    olderThanIso: string,
  ): Promise<readonly SuspensionRecord[]>;
  /**
   * Make suspensions claimable again when their claim (`"claimed:<iso>"`) is
   * strictly older than `olderThanIso`: the process that claimed them ended
   * before it released or resolved the claim. Resolved records and newer
   * claims are not touched. Not session-scoped. Returns the number released.
   */
  releaseStaleSuspensionClaims(olderThanIso: string): Promise<number>;
}

/**
 * Session-lifecycle records for the scheduling redesign (`sql-lifecycle-records`):
 * the logical-turn completion ledger, the setup-runtime attempt log, and the
 * append-only job-status stream. Every method is usable inside a
 * {@link TransactionalStore.withTransaction} handler.
 */
export interface LifecycleStore {
  /**
   * Record that a logical turn completed. Idempotent on
   * `(sessionId, logicalTurnId)`: returns `true` when this call inserted the
   * ledger row, `false` when the turn was already recorded (no overwrite, no
   * throw). This boolean is the "count this turn at most once" guarantee.
   */
  insertLogicalTurnCompletion(
    record: LogicalTurnLedgerRecord,
  ): Promise<boolean>;
  getLogicalTurnCompletion(
    sessionId: string,
    logicalTurnId: string,
  ): Promise<LogicalTurnLedgerRecord | null>;
  /** List every completed logical turn for checkpoint/export workflows. */
  listLogicalTurnCompletions(
    sessionId: string,
  ): Promise<readonly LogicalTurnLedgerRecord[]>;

  /**
   * Insert a setup-runtime attempt. Idempotent on
   * `(sessionId, runtimeId, generation, executionId)`: returns `true` when this
   * call inserted the row, `false` when the attempt already existed (no
   * overwrite, no throw).
   */
  insertSetupAttempt(record: SetupAttemptRecord): Promise<boolean>;
  /**
   * Terminalise an existing setup attempt (identified by its full unique key)
   * with a new `state` and optional `finishedAt` / `error`. No-op when the
   * attempt does not exist.
   */
  updateSetupAttempt(
    sessionId: string,
    runtimeId: string,
    generation: number,
    executionId: string,
    patch: {
      readonly state: SetupAttemptState;
      readonly finishedAt?: string;
      readonly error?: string;
    },
  ): Promise<void>;
  listSetupAttempts(
    sessionId: string,
    filter?: { readonly runtimeId?: string; readonly generation?: number },
  ): Promise<readonly SetupAttemptRecord[]>;

  /**
   * Append a job-status event. Append-only and idempotent on
   * `(sessionId, progressScopeId, pluginId, runtimeId, jobId, sequence)`:
   * returns `true` when this call inserted the event, `false` when a duplicate
   * `sequence` for the same job was already stored (the earlier event wins; no
   * overwrite, no throw).
   */
  appendJobStatus(record: JobStatusRecord): Promise<boolean>;
  /** List job-status events for a session, ordered by `(jobId, sequence)` asc. */
  listJobStatus(
    sessionId: string,
    filter?: { readonly progressScopeId?: string; readonly jobId?: string },
  ): Promise<readonly JobStatusRecord[]>;
  /** Delete every job-status event of the given jobs in a session. */
  deleteJobStatus(sessionId: string, jobIds: readonly string[]): Promise<void>;
}

/**
 * Runtime exports for the scheduling redesign (`sql-export-records`): the
 * session-scoped, read-only, cross-plugin, versioned publications produced by
 * `output.recordAs`. Every method is usable inside a
 * {@link TransactionalStore.withTransaction} handler (the intended publish site
 * is the finalizeExecution transaction).
 */
export interface ExportStore {
  /**
   * Publish a runtime export at its `revision`. Idempotent on
   * `(sessionId, producerRuntimeId, recordAs, revision)`: returns `true` when
   * this call inserted the row, `false` when that revision was already stored
   * (no overwrite, no throw). The boolean lets the caller detect a lost race for
   * a revision number.
   */
  appendRuntimeExport(record: RuntimeExportRecord): Promise<boolean>;
  /**
   * The latest committed export for `(sessionId, producerRuntimeId, recordAs)`,
   * i.e. the row with the highest `revision`, or `null` when none exists.
   *
   * `opts.atOrBefore` is the frozen-read cutoff: only revisions with
   * `committedAt <= atOrBefore` are considered, so a consumer sees exactly the
   * revision that was live when its execution began — a revision published after
   * that instant is invisible to it. Omitted ⇒ the absolute latest.
   */
  getLatestRuntimeExport(
    sessionId: string,
    producerRuntimeId: string,
    recordAs: string,
    opts?: { readonly atOrBefore?: string },
  ): Promise<RuntimeExportRecord | null>;
  /**
   * List a session's exports, ordered by `(producerRuntimeId, recordAs,
   * revision)` ascending — so within each export series revisions run oldest to
   * newest. Optionally narrowed to one `producerRuntimeId` and/or `recordAs`.
   * `latestOnly` returns only the highest revision of each matching series.
   */
  listRuntimeExports(
    sessionId: string,
    filter?: {
      readonly producerRuntimeId?: string;
      readonly recordAs?: string;
      readonly latestOnly?: boolean;
    },
  ): Promise<readonly RuntimeExportRecord[]>;
}

/** Materialized state snapshots. Part of `sql-snapshot-records`. */
export interface SnapshotStore {
  /**
   * Persist a materialized state snapshot. Used by auto / manual / fork flows.
   * Upsert semantics: re-saving the same id replaces the payload.
   */
  saveSnapshot(record: SnapshotRecord): Promise<void>;
  getSnapshot(id: string): Promise<SnapshotRecord | null>;
  /** List snapshots for a session, ordered by `createdAt` asc. */
  listSnapshots(
    sessionId: string,
    opts?: { readonly branchNodeIds?: readonly string[] },
  ): Promise<readonly SnapshotRecord[]>;
  listSnapshotForks(sessionIds: readonly string[]): Promise<
    readonly {
      sessionId: string;
      parentSessionId: string | null;
      completedPlayerTurns: number;
    }[]
  >;
  /**
   * Keyset page of snapshot **metadata** (no payload), newest-first window.
   * `before` omitted ⇒ the newest `limit` snapshots; `before` set ⇒ the `limit`
   * snapshots immediately older than that `(createdAt, id)` position. Rows are
   * returned oldest-first within the page (mirrors {@link MessageStore.listMessagesPage}).
   *
   * The payload column is never selected/deserialized — a snapshot payload
   * serializes the full session state, so listing must stay O(limit) rows and
   * O(1) payloads. `size` is the payload's serialized character length,
   * computed at the DB layer.
   */
  listSnapshotsPage(
    sessionId: string,
    opts: CursorPageOpts,
  ): Promise<readonly SnapshotMetadata[]>;
  /**
   * Delete a session's `auto` snapshots older than its newest `keep`, never
   * one that a fork still names as `parentId`. Manual and fork snapshots are
   * kept. Returns how many snapshots were deleted. The SQL backends do it in
   * one DELETE statement.
   */
  pruneAutoSnapshots(sessionId: string, keep: number): Promise<number>;
}

export interface TurnNodeStore {
  saveTurnNode(record: TurnNodeRecord): Promise<void>;
  getTurnNode(id: string): Promise<TurnNodeRecord | null>;
  listTurnNodes(sessionId: string): Promise<readonly TurnNodeRecord[]>;
  /** Lightweight lineage projection without statePayload/tailDelta deserialization. */
  listTurnNodeLineage(sessionId: string): Promise<readonly TurnNodeLineage[]>;
  deleteTurnNode(id: string): Promise<void>;
  /**
   * Atomically replace a session branch projection and return its write watermark.
   * The caller selects the node and settles pending work under the session lock.
   */
  replaceSessionBranchState(
    sessionId: string,
    input: ReplaceSessionBranchStateInput,
  ): Promise<{ readonly writeSeq: number }>;
}

/**
 * Transaction control. Held separate from the data domains because
 * {@link StoreTransaction} omits `withTransaction` — a transaction body must
 * not open a nested transaction from inside the scope.
 */
export interface TransactionalStore {
  /**
   * Run `fn` inside a scoped transaction and return its result.
   *
   * `fn` receives a transaction-bound store view ({@link StoreTransaction}).
   * All writes made through that view commit atomically when `fn` resolves and
   * roll back if it throws (the error is re-thrown to the caller). No
   * shared/global handle is mutated, so concurrent `withTransaction` calls are
   * isolated and never swallow each other's writes:
   *
   * - PostgreSQL runs each call on an independent pooled connection (Drizzle's
   *   native `db.transaction`), giving true concurrency. A non-tx write made
   *   during a transaction stays isolated on its own connection.
   * - Single-connection/snapshot backends (SQLite / Memory)
   *   serialize transactions and bundled root mutators through one write gate,
   *   so an unrelated root write waits instead of being folded into a rollback.
   *   SQLite gates every store sharing its connection.
   *
   * **Write only through `tx` inside `fn`.** A `DataStore` write made through
   * the root store from inside `fn` rejects with
   * `RootStoreWriteInTransactionError` on every backend and writes nothing;
   * root reads are allowed.
   *
   * **Nesting is not supported on any backend.** Calling `withTransaction` from
   * inside another `withTransaction` callback rejects with a clear error rather
   * than (serialized backends) deadlocking on the serialization chain or (PG)
   * silently running a non-atomic inner transaction on a separate connection.
   * The bundled backends use a precise async-context guard to distinguish
   * nested calls from genuinely concurrent transactions.
   *
   * Every store implements this boundary. Test doubles should use a bundled
   * in-memory store or provide the same transactional contract explicitly.
   */
  withTransaction<T>(fn: (tx: StoreTransaction) => Promise<T>): Promise<T>;
}

/** Store lifecycle. Omitted from {@link StoreTransaction}. */
export interface StoreLifecycle {
  close(): Promise<void>;
}

// ── DataStore interface ──────────────────────────────────────────
//
// Cross-composition of the domain sub-interfaces above. The member set is the
// union of those domain interfaces, plus TransactionalStore and
// StoreLifecycle; `extends` simply names the seams. Downstream consumers keep importing
// `DataStore` with no shape change, and `StoreTransaction` (below) keeps
// working because every omitted key still resolves through these bases.

export interface DataStore
  extends
    SessionStore,
    RuntimeRecordStore,
    EventStore,
    MessageStore,
    CharacterStore,
    PluginDataStore,
    WorldStore,
    ServerSettingStore,
    PluginGrantStore,
    InstanceDataStore,
    TraceStore,
    TurnMessageStore,
    RecordChangeStore,
    PlayerInputStore,
    WorldContentStore,
    LorebookStore,
    SessionSummaryStore,
    SuspensionStore,
    SnapshotStore,
    TurnNodeStore,
    LifecycleStore,
    ExportStore,
    TransactionalStore,
    StoreLifecycle {}

/**
 * The transaction-scoped store view passed to {@link DataStore.withTransaction}.
 *
 * Exposes every data read/write method but omits the transaction-control and
 * lifecycle methods — a transaction body must not begin/commit/close from
 * inside the scope.
 */
export type StoreTransaction = Omit<DataStore, "withTransaction" | "close"> & {
  /**
   * Run `fn` in a savepoint nested in the open transaction. A throw rolls back
   * only the writes made inside `fn` and rethrows; the enclosing transaction
   * stays open and keeps everything written before the savepoint. Every
   * bundled backend provides it on its transaction scope; it is optional so a
   * root store still satisfies this type where a scope is accepted.
   */
  savepoint?<T>(fn: (tx: StoreTransaction) => Promise<T>): Promise<T>;
};

// ── Store config ─────────────────────────────────────────────────

export type StoreBackend = "memory" | "sqlite" | "pg";
export type RuntimeStoreBackend = StoreBackend;

export interface StoreConfig {
  readonly backend: StoreBackend;
  /** SQLite file path (default: ./data/covel.db) */
  readonly sqlitePath?: string;
  /** PostgreSQL connection URL */
  readonly databaseUrl?: string;
}
