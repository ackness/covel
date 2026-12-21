/**
 * Drizzle ORM schema for SQLite backend.
 *
 * Keep this table-for-table aligned with `../postgres/schema.ts`; the contract
 * suite (`store-contract.ts`) runs against both. Backend-specific differences
 * to watch when editing either file:
 *
 * - JSON columns: SQLite stores all JSON as `text` and (de)serializes at the
 *   mapper layer; PG uses native `jsonb` (no app-layer (de)serialization).
 * - JSON defaults: SQLite uses JSON strings (`.default("[]")` / `.default("{}")`);
 *   PG uses native literals (`.default([])` / `.default({})`).
 * - Binary (media_assets): SQLite stores only a filesystem `path` and keeps
 *   bytes on disk; PG stores bytes inline in a `bytea` column (`body`).
 * - Booleans: both backends model 0/1 as `integer` for parity.
 */

import {
  sqliteTable,
  text,
  integer,
  real,
  index,
  primaryKey,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { isNotNull, isNull } from "drizzle-orm";
import { DEFAULT_LOCALE } from "@covel/shared";

// ── Worlds (not session-scoped) ─────────────────────────────────

export const worlds = sqliteTable("worlds", {
  id: text("id").primaryKey(),
  currentRevisionId: text("current_revision_id"),
  name: text("name").notNull(),
  description: text("description").notNull(),
  lore: text("lore"),
  tags: text("tags"), // JSON string[]
  locale: text("locale"),
  metadata: text("metadata"), // JSON
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at"),
});

export const worldRevisions = sqliteTable(
  "world_revisions",
  {
    id: text("id").primaryKey(),
    worldId: text("world_id").notNull(),
    schemaVersion: integer("schema_version").notNull().default(2),
    contentDigest: text("content_digest").notNull(),
    defaultLocale: text("default_locale").notNull(),
    availableLocales: text("available_locales").notNull(),
    manifest: text("manifest").notNull(),
    publicContent: text("public_content").notNull(),
    narratorContent: text("narrator_content").notNull(),
    hiddenContent: text("hidden_content").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("world_revisions_world_id_idx").on(table.worldId),
    uniqueIndex("world_revisions_digest_idx").on(
      table.worldId,
      table.contentDigest,
    ),
  ],
);

export const sessionWorldBindings = sqliteTable(
  "session_world_bindings",
  {
    sessionId: text("session_id").primaryKey(),
    worldId: text("world_id").notNull(),
    worldRevisionId: text("world_revision_id").notNull(),
    locale: text("locale").notNull(),
    receiverBindings: text("receiver_bindings").notNull(),
    dimensionProviderPluginId: text("dimension_provider_plugin_id"),
    loreOverride: text("lore_override"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("session_world_bindings_revision_idx").on(table.worldRevisionId),
  ],
);

export const sessionSeedCompletions = sqliteTable(
  "session_seed_completions",
  {
    sessionId: text("session_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    contract: text("contract").notNull(),
    namespace: text("namespace").notNull(),
    worldRevisionId: text("world_revision_id").notNull(),
    seededAt: text("seeded_at").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.sessionId,
        table.pluginId,
        table.contract,
        table.namespace,
      ],
    }),
    index("session_seed_completions_session_id_idx").on(table.sessionId),
  ],
);

// ── Server settings (not session-scoped) ────────────────────────

export const serverSettings = sqliteTable("server_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(), // JSON text, encoded by the query layer
  updatedAt: text("updated_at").notNull(),
});

// ── Plugin persistent grants (not session-scoped) ───────────────

export const pluginGrants = sqliteTable("plugin_grants", {
  pluginId: text("plugin_id").primaryKey(),
  version: text("version").notNull(),
  contentDigest: text("content_digest").notNull(),
  grantedCapabilities: text("granted_capabilities").notNull(), // JSON text
  decisions: text("decisions").notNull(), // JSON text
  grantedAt: text("granted_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// ── Instance-scoped plugin KV (not session-scoped) ─────────────

export const instanceData = sqliteTable(
  "instance_data",
  {
    pluginId: text("plugin_id").notNull(),
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(), // JSON text, encoded by the query layer
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.pluginId, table.namespace, table.key] }),
    index("instance_data_plugin_ns_idx").on(table.pluginId, table.namespace),
  ],
);

// ── Sessions ────────────────────────────────────────────────────

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  worldId: text("world_id"),
  status: text("status").notNull().default("active"),
  locale: text("locale").notNull().default(DEFAULT_LOCALE),
  activePlugins: text("active_plugins").notNull().default("[]"),
  metadata: text("metadata"), // JSON
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  embeddingModelId: integer("embedding_model_id"),
  embeddingLockedAt: text("embedding_locked_at"),
  runtimeModelOverrides: text("runtime_model_overrides").default("{}"),
  phase: text("phase").notNull().default("setup"),
  completedPlayerTurns: integer("completed_player_turns").notNull().default(0),
  setupRuntimes: text("setup_runtimes").notNull().default("{}"), // JSON Record<runtimeId, SetupRuntimeState>
  seats: text("seats")
    .notNull()
    .default(
      '[{"id":"main","controller":"human","role":"player","characters":"auto"}]',
    ), // JSON Seat[]
  activeNodeId: text("active_node_id"),
  branchEpoch: integer("branch_epoch").notNull().default(0),
  branchWriteWatermark: integer("branch_write_watermark").notNull().default(0),
});

// ── Turn Results ────────────────────────────────────────────────

export const turnResults = sqliteTable(
  "turn_results",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    runtimeResults: text("runtime_results").notNull(), // JSON
    conflicts: text("conflicts"), // JSON
    auditResult: text("audit_result"), // JSON
    // Execution origin + parent turn for recursive executions.
    origin: text("origin").notNull(),
    parentTurnId: text("parent_turn_id"),
    retryScope: text("retry_scope"),
    commitStatus: text("commit_status").notNull(),
    durationMs: integer("duration_ms").notNull(),
    createdAt: text("created_at").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    index("turn_results_session_id_idx").on(table.sessionId),
    index("turn_results_turn_id_idx").on(table.turnId),
    index("turn_results_session_created_seq_idx").on(
      table.sessionId,
      table.createdAt,
      table.seq,
    ),
  ],
);

// ── Tool Calls ──────────────────────────────────────────────────

export const toolCalls = sqliteTable(
  "tool_calls",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    toolName: text("tool_name").notNull(),
    pluginId: text("plugin_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    input: text("input"), // JSON
    output: text("output"), // JSON
    durationMs: integer("duration_ms").notNull(),
    approvalStatus: text("approval_status").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("tool_calls_session_id_idx").on(table.sessionId),
    index("tool_calls_turn_id_idx").on(table.turnId),
  ],
);

// ── Events ──────────────────────────────────────────────────────

export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    type: text("type").notNull(),
    topic: text("topic").notNull(),
    payload: text("payload"), // JSON
    turnId: text("turn_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("events_session_id_idx").on(table.sessionId),
    index("events_topic_idx").on(table.sessionId, table.topic),
  ],
);

// ── Messages ────────────────────────────────────────────────────

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
    metadata: text("metadata"), // JSON
    createdAt: text("created_at").notNull(),
    writeSeq: integer("write_seq").notNull().default(0),
    // The row's place among the session's rows of one `created_at`, numbered
    // by the store on insert: the messages of one commit list as written.
    seq: integer("seq").notNull(),
  },
  (table) => [
    index("messages_session_id_idx").on(table.sessionId),
    // Supports the keyset page query (WHERE session_id = ? ORDER BY created_at
    // DESC, seq DESC … LIMIT) so a long chat log never scans every row to
    // fetch a window, and the lookup of the next `seq` on insert.
    index("messages_created_idx").on(
      table.sessionId,
      table.createdAt,
      table.seq,
    ),
    index("messages_write_seq_idx").on(table.sessionId, table.writeSeq),
  ],
);

// ── Characters ──────────────────────────────────────────────────

export const characterSchemas = sqliteTable("character_schemas", {
  sessionId: text("session_id").primaryKey(),
  version: integer("version").notNull(),
  types: text("types").notNull(),
  attributes: text("attributes").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const characters = sqliteTable(
  "characters",
  {
    id: text("id").notNull(),
    sessionId: text("session_id").notNull(),
    name: text("name").notNull(),
    aliases: text("aliases"), // JSON array of strings
    type: text("type").notNull(),
    description: text("description"),
    fields: text("fields"), // JSON
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.id] }),
    index("characters_session_id_idx").on(table.sessionId),
  ],
);

// ── Plugin Data ─────────────────────────────────────────────────

export const pluginData = sqliteTable(
  "plugin_data",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    value: text("value"), // JSON
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("plugin_data_session_id_idx").on(table.sessionId),
    index("plugin_data_namespace_idx").on(table.namespace, table.sessionId),
    uniqueIndex("plugin_data_unique_idx").on(
      table.sessionId,
      table.pluginId,
      table.namespace,
      table.key,
    ),
  ],
);

// ── Trace Events ────────────────────────────────────────────────

export const traceEvents = sqliteTable(
  "trace_events",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    type: text("type").notNull(),
    traceId: text("trace_id").notNull(),
    turnId: text("turn_id").notNull(),
    payload: text("payload"), // JSON
    createdAt: text("created_at").notNull(),
    // Write order within one `created_at`; see `messages.seq`.
    seq: integer("seq").notNull(),
  },
  (table) => [
    index("trace_events_session_id_idx").on(table.sessionId),
    index("trace_events_type_idx").on(
      table.sessionId,
      table.type,
      table.createdAt,
    ),
    index("trace_events_trace_id_idx").on(table.sessionId, table.traceId),
    index("trace_events_turn_id_idx").on(table.sessionId, table.turnId),
    // Supports the keyset page query on the fastest-growing table, and the
    // lookup of the next `seq` on insert.
    index("trace_events_created_idx").on(
      table.sessionId,
      table.createdAt,
      table.seq,
    ),
  ],
);

// ── Runtime Outputs (translation layer) ────────────────────

export const runtimeOutputs = sqliteTable(
  "runtime_outputs",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    runtimeResultId: text("runtime_result_id"),
    pluginId: text("plugin_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    timestamp: text("timestamp").notNull(),
    results: text("results").notNull(), // JSON string
    metaData: text("meta_data").notNull(), // JSON string
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("runtime_outputs_session_time_idx").on(
      table.sessionId,
      table.timestamp,
    ),
    index("runtime_outputs_runtime_idx").on(table.sessionId, table.runtimeId),
    index("runtime_outputs_plugin_idx").on(table.sessionId, table.pluginId),
  ],
);

// ── Interaction Records (translation layer) ────────────────

export const interactionRecords = sqliteTable(
  "interaction_records",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id"),
    timestamp: text("timestamp").notNull(),
    source: text("source").notNull(),
    channel: text("channel").notNull(),
    type: text("type").notNull(),
    targetPluginId: text("target_plugin_id"),
    targetRuntimeId: text("target_runtime_id"),
    payload: text("payload").notNull(), // JSON string
    metaData: text("meta_data"), // JSON string | null
    createdAt: text("created_at").notNull(),
    writeSeq: integer("write_seq").notNull().default(0),
  },
  (table) => [
    index("interaction_records_session_time_idx").on(
      table.sessionId,
      table.timestamp,
    ),
    index("interaction_records_type_idx").on(table.sessionId, table.type),
    index("interaction_records_write_seq_idx").on(
      table.sessionId,
      table.writeSeq,
    ),
  ],
);

// ── Turn Messages (append-only) ────────────────────────────────

// ponytail: six secondary indexes have unmeasured write cost; PG's ID collation can still require sorting.
// See the sqlite/schema.ts row in docs/internals/technical-debt.md.
export const turnMessages = sqliteTable(
  "turn_messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    sourceType: text("source_type").notNull(),
    sourcePluginId: text("source_plugin_id"),
    sourceRuntimeId: text("source_runtime_id"),
    role: text("role").notNull(),
    name: text("name"),
    content: text("content").notNull(),
    ui: text("ui"), // JSON
    pendingInput: text("pending_input"), // JSON
    order: integer("order").notNull(),
    createdAt: text("created_at").notNull(),
    compactedAtTurnId: text("compacted_at_turn_id"), // summaryId — null = not compacted
    // Save order within the session, set by the `turn_messages_write_seq`
    // trigger from `session_write_counters`; see `sqlite-schema-ddl.ts`.
    writeSeq: integer("write_seq").notNull().default(0),
  },
  (table) => [
    index("turn_messages_session_id_idx").on(table.sessionId),
    index("turn_messages_turn_id_idx").on(table.sessionId, table.turnId),
    index("turn_messages_write_seq_idx").on(table.sessionId, table.writeSeq),
    // The history order (`turnMessageOrder`): the full list, its tail
    // (`listRecentTurnMessages`) and the compacted tags walk the session's
    // rows in index order instead of sorting all of them.
    index("turn_messages_session_order_idx").on(
      table.sessionId,
      table.createdAt,
      table.order,
      table.id,
    ),
    // The same order over the rows not compacted yet: the prompt history every
    // turn reads (`listUncompactedTurnMessages`). It stays the size of the
    // uncompacted tail however long the session grows.
    index("turn_messages_uncompacted_idx")
      .on(table.sessionId, table.createdAt, table.order, table.id)
      .where(isNull(table.compactedAtTurnId)),
    // The player-message count of `getTurnMessageStats`, answered from the index.
    index("turn_messages_source_type_idx").on(
      table.sessionId,
      table.sourceType,
    ),
  ],
);

// ── Session Summaries (Compactor) ────────────────────────

export const sessionSummaries = sqliteTable(
  "session_summaries",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnRangeStart: text("turn_range_start").notNull(),
    turnRangeEnd: text("turn_range_end").notNull(),
    content: text("content").notNull(),
    focusSections: text("focus_sections").notNull().default("[]"), // JSON string[]
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("session_summaries_session_id_idx").on(table.sessionId)],
);

// ── Player Inputs ──────────────────────────────────────────────

export const playerInputs = sqliteTable(
  "player_inputs",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    formId: text("form_id").notNull(),
    values: text("values").notNull(), // JSON
    createdAt: text("created_at").notNull(),
    writeSeq: integer("write_seq").notNull().default(0),
  },
  (table) => [
    index("player_inputs_session_id_idx").on(table.sessionId),
    index("player_inputs_write_seq_idx").on(table.sessionId, table.writeSeq),
  ],
);

// ── Working Memory ────────────────────────────────────

export const mediaAssets = sqliteTable(
  "media_assets",
  {
    id: text("id").primaryKey(),
    sha256: text("sha256").notNull(),
    mime: text("mime").notNull(),
    size: integer("size").notNull(),
    path: text("path").notNull(),
    meta: text("meta"), // JSON
    ownerSessionId: text("owner_session_id"),
    ownerPluginId: text("owner_plugin_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("media_assets_sha256_idx").on(table.sha256),
    index("media_assets_owner_idx").on(
      table.ownerSessionId,
      table.ownerPluginId,
    ),
  ],
);

export const mediaRefs = sqliteTable(
  "media_refs",
  {
    sessionId: text("session_id").notNull(),
    mediaId: text("media_id").notNull(),
    pluginId: text("plugin_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("media_refs_session_id_idx").on(table.sessionId),
    index("media_refs_media_id_idx").on(table.mediaId),
    // UNIQUE on (sessionId, mediaId) only — see DDL comment in
    // sqlite-schema-ddl.ts. plugin_id is "first-source metadata", not part
    // of the key, so addRef is idempotent regardless of pluginId.
    uniqueIndex("media_refs_unique_idx").on(table.sessionId, table.mediaId),
  ],
);

// ── Lorebook Entries ──────────────────────────────────

export const lorebookEntries = sqliteTable(
  "lorebook_entries",
  {
    id: text("id").notNull(),
    sessionId: text("session_id").notNull(),
    owner: text("owner").notNull(),
    keys: text("keys").notNull(), // JSON string[]
    content: text("content").notNull(),
    strategy: text("strategy").notNull(), // 'constant' | 'selective'
    position: text("position").notNull(),
    insertionOrder: integer("insertion_order").notNull().default(100),
    enabled: integer("enabled").notNull().default(1), // 0/1
    extra: text("extra"), // JSON | null
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.owner, table.id] }),
    index("lorebook_entries_session_id_idx").on(table.sessionId),
    index("lorebook_entries_owner_idx").on(table.sessionId, table.owner),
  ],
);

// ── State Snapshots ────────────────────────────────────

export const stateSnapshots = sqliteTable(
  "state_snapshots",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    kind: text("kind").notNull(), // 'auto' | 'manual' | 'fork'
    parentId: text("parent_id"), // null except for kind='fork'
    branchNodeId: text("branch_node_id"),
    payload: text("payload").notNull(), // JSON — SnapshotPayload
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("state_snapshots_session_id_idx").on(table.sessionId),
    // The keyset page and the auto-snapshot prune: `(created_at, id)`.
    index("state_snapshots_session_created_idx").on(
      table.sessionId,
      table.createdAt,
      table.id,
    ),
    // The prune keeps any snapshot a fork names as its parent, in any session.
    index("state_snapshots_parent_id_idx")
      .on(table.parentId)
      .where(isNotNull(table.parentId)),
  ],
);

export const turnNodes = sqliteTable(
  "turn_nodes",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    parentNodeId: text("parent_node_id"),
    activeChildId: text("active_child_id"),
    turnId: text("turn_id").notNull(),
    turnIds: text("turn_ids").notNull(),
    parentTurnCount: integer("parent_turn_count"),
    logicalTurn: integer("logical_turn").notNull(),
    seq: integer("seq").notNull(),
    label: text("label"),
    inputSummary: text("input_summary"),
    checkpointKind: text("checkpoint_kind").notNull(),
    baseNodeId: text("base_node_id").notNull(),
    depthFromBase: integer("depth_from_base").notNull(),
    statePayload: text("state_payload").notNull(),
    tailDelta: text("tail_delta"),
    messagesAdded: text("messages_added").notNull(),
    turnMessagesAdded: text("turn_messages_added").notNull(),
    playerInputsAdded: text("player_inputs_added").notNull(),
    interactionRecordsAdded: text("interaction_records_added").notNull(),
    mediaRefIds: text("media_ref_ids").notNull(),
    capturedThroughWriteSeq: integer("captured_through_write_seq").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("turn_nodes_session_id_idx").on(table.sessionId),
    index("turn_nodes_parent_seq_idx").on(
      table.sessionId,
      table.parentNodeId,
      table.seq,
    ),
    index("turn_nodes_turn_id_idx").on(table.sessionId, table.turnId),
  ],
);

// ── Suspensions ────────────────────────────────────────

export const suspensions = sqliteTable(
  "suspensions",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    reason: text("reason").notNull(),
    resumeSchema: text("resume_schema").notNull(), // JSON schema object
    pendingContinuation: text("pending_continuation").notNull(), // serialized continuation state
    createdAt: text("created_at").notNull(),
    resolvedAt: text("resolved_at"), // nullable — set on resume
  },
  (table) => [index("suspensions_session_id_idx").on(table.sessionId)],
);

// ── Logical Turn Ledger (scheduling redesign) ──────────────────
//
// Idempotency ledger: the (session_id, logical_turn_id) unique index is the
// "count this logical turn at most once" guarantee (insert-ignore on conflict).
// No surrogate PK — the composite unique key is the identity.

export const logicalTurnLedger = sqliteTable(
  "logical_turn_ledger",
  {
    sessionId: text("session_id").notNull(),
    logicalTurnId: text("logical_turn_id").notNull(),
    completedByExecutionId: text("completed_by_execution_id").notNull(),
    completedAt: text("completed_at").notNull(),
  },
  (table) => [
    uniqueIndex("logical_turn_ledger_unique_idx").on(
      table.sessionId,
      table.logicalTurnId,
    ),
  ],
);

// ── Setup Attempts (scheduling redesign) ───────────────────────
//
// Setup-runtime attempt log. Unique on
// (session_id, runtime_id, generation, execution_id) — insert is idempotent,
// then the attempt is terminalised in place (state / finished_at / error).

export const setupAttempts = sqliteTable(
  "setup_attempts",
  {
    sessionId: text("session_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    pluginVersion: text("plugin_version").notNull(),
    generation: integer("generation").notNull(),
    executionId: text("execution_id").notNull(),
    state: text("state").notNull(),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
    error: text("error"),
  },
  (table) => [
    uniqueIndex("setup_attempts_unique_idx").on(
      table.sessionId,
      table.runtimeId,
      table.generation,
      table.executionId,
    ),
  ],
);

// ── Job Status (scheduling redesign) ───────────────────────────
//
// Append-only background-job progress stream. Unique on the full
// (session_id, progress_scope_id, plugin_id, runtime_id, job_id, sequence) key —
// a duplicate (job_id, sequence) is rejected (append-only, earlier event wins).

export const jobStatus = sqliteTable(
  "job_status",
  {
    sessionId: text("session_id").notNull(),
    progressScopeId: text("progress_scope_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    jobId: text("job_id").notNull(),
    state: text("state").notNull(),
    progress: real("progress"), // float 0..1 / 0..100 — undecided, stored lossless
    message: text("message"),
    data: text("data"), // JSON — JsonValue payload
    sequence: integer("sequence").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("job_status_unique_idx").on(
      table.sessionId,
      table.progressScopeId,
      table.pluginId,
      table.runtimeId,
      table.jobId,
      table.sequence,
    ),
  ],
);

// ── Runtime Exports (scheduling redesign) ──────────────────────
//
// `output.recordAs` publications: session-scoped, read-only, cross-plugin,
// versioned. Unique on (session_id, producer_runtime_id, record_as, revision) —
// insert-ignore on conflict, so a re-published revision is a no-op. `value` is a
// required JsonValue but stored as a NULLABLE column (a top-level JSON `null`
// serialises to SQL NULL and reads back as `null` via `readRequired`, exactly
// like `plugin_data.value`). The unique index's left prefix
// (session_id, producer_runtime_id, record_as) also serves getLatest / list.

export const runtimeExports = sqliteTable(
  "runtime_exports",
  {
    sessionId: text("session_id").notNull(),
    producerPluginId: text("producer_plugin_id").notNull(),
    producerRuntimeId: text("producer_runtime_id").notNull(),
    recordAs: text("record_as").notNull(),
    revision: integer("revision").notNull(),
    pluginVersion: text("plugin_version").notNull(),
    schemaDigest: text("schema_digest").notNull(),
    resultId: text("result_id").notNull(),
    value: text("value"), // JSON — JsonValue (required field; nullable column)
    committedAt: text("committed_at").notNull(),
    // 0/1; nullable — rows restored from pre-marker snapshots stay unmarked,
    // which player-facing reads treat as concealed.
    concealed: integer("concealed"),
  },
  (table) => [
    uniqueIndex("runtime_exports_unique_idx").on(
      table.sessionId,
      table.producerRuntimeId,
      table.recordAs,
      table.revision,
    ),
  ],
);

// ── Vector Models (per-model embedding isolation) ──────────────

export const vectorModels = sqliteTable(
  "vector_models",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    modelId: text("model_id").notNull(), // "openai/text-embedding-3-small"
    provider: text("provider").notNull(), // "openai"
    modelName: text("model_name").notNull(), // "text-embedding-3-small"
    dim: integer("dim").notNull(), // 1536
    // Auto-filled by the schema-side trigger as 'vec_mem_m{id}'.
    // Application code MUST NOT set this on INSERT.
    tableName: text("table_name").notNull().default(""),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
  },
  (table) => [
    uniqueIndex("vector_models_model_id_dim_idx").on(table.modelId, table.dim),
  ],
);

/** Derived vector-index cursors; cascaded with the physical session index. */
export const vectorIndexProgress = sqliteTable(
  "vector_index_progress",
  {
    sessionId: text("session_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    namespace: text("namespace").notNull(),
    value: text("value").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.pluginId, table.namespace] }),
  ],
);

// ── Write order (triggers in `sqlite-schema-ddl.ts`) ───────────

/**
 * The last write number handed out in each session. Triggers take the next one
 * for every turn message and every change to a lorebook entry, character or
 * plugin data row, so the numbers of one session follow the order the writes
 * were saved in.
 */
export const sessionWriteCounters = sqliteTable("session_write_counters", {
  sessionId: text("session_id").primaryKey(),
  value: integer("value").notNull(),
});

/**
 * The latest change of each lorebook entry, character and plugin data row of a
 * session, deletions included: one row per record, renumbered on every write.
 * `kind` is `lorebook` (`namespace` holds the owner key), `character` or
 * `plugin_data`; unused identity columns are empty strings.
 */
export const recordChanges = sqliteTable(
  "record_changes",
  {
    sessionId: text("session_id").notNull(),
    kind: text("kind").notNull(),
    pluginId: text("plugin_id").notNull(),
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    seq: integer("seq").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.sessionId,
        table.kind,
        table.pluginId,
        table.namespace,
        table.key,
      ],
    }),
    index("record_changes_seq_idx").on(table.sessionId, table.seq),
  ],
);
