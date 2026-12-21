/**
 * Drizzle ORM schema for PostgreSQL backend.
 *
 * Keep this table-for-table aligned with `../sqlite/schema.ts`; the contract
 * suite (`store-contract.ts`) runs against both. Backend-specific differences
 * to watch when editing either file:
 *
 * - JSON columns: PG uses native `jsonb` (no app-layer (de)serialization);
 *   SQLite stores the same data as `text` and (de)serializes at the mapper
 *   layer. Columns use the `jsonb` type defined below, not drizzle's own.
 * - JSON defaults: PG uses native literals (`.default([])` / `.default({})`);
 *   SQLite uses JSON strings (`.default("[]")` / `.default("{}")`).
 * - Binary (media_assets): PG stores bytes inline in a `bytea` column (`body`);
 *   SQLite stores only a filesystem `path` and keeps bytes on disk.
 * - Booleans: both backends model 0/1 as `integer` for parity.
 */

import {
  pgTable,
  text,
  integer,
  bigint,
  doublePrecision,
  serial,
  bigserial,
  index,
  primaryKey,
  uniqueIndex,
  customType,
} from "drizzle-orm/pg-core";
import { isNotNull, isNull } from "drizzle-orm";

const bytea = customType<{ data: Buffer | null }>({
  dataType() {
    return "bytea";
  },
});

// postgres-js already parses a jsonb value on read, and drizzle's own `jsonb`
// parses it again when the result is a string — so a stored string that spells
// JSON (`"30"`) came back as the number 30. Write the JSON text (drizzle makes
// the jsonb serializer a pass-through) and keep the driver's parsed value.
const jsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType() {
    return "jsonb";
  },
  toDriver(value) {
    return JSON.stringify(value);
  },
  fromDriver(value) {
    return value;
  },
});

// ── Worlds (not session-scoped) ─────────────────────────────────

export const worlds = pgTable("worlds", {
  id: text("id").primaryKey(),
  currentRevisionId: text("current_revision_id"),
  name: text("name").notNull(),
  description: text("description").notNull(),
  lore: text("lore"),
  tags: jsonb("tags"), // JSON string[]
  locale: text("locale"),
  metadata: jsonb("metadata"), // JSON
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at"),
});

export const worldRevisions = pgTable(
  "world_revisions",
  {
    id: text("id").primaryKey(),
    worldId: text("world_id").notNull(),
    schemaVersion: integer("schema_version").notNull().default(2),
    contentDigest: text("content_digest").notNull(),
    defaultLocale: text("default_locale").notNull(),
    availableLocales: jsonb("available_locales").notNull(),
    manifest: jsonb("manifest").notNull(),
    publicContent: jsonb("public_content").notNull(),
    narratorContent: jsonb("narrator_content").notNull(),
    hiddenContent: jsonb("hidden_content").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("pg_world_revisions_world_id_idx").on(table.worldId),
    uniqueIndex("pg_world_revisions_digest_idx").on(
      table.worldId,
      table.contentDigest,
    ),
  ],
);

export const sessionWorldBindings = pgTable(
  "session_world_bindings",
  {
    sessionId: text("session_id").primaryKey(),
    worldId: text("world_id").notNull(),
    worldRevisionId: text("world_revision_id").notNull(),
    locale: text("locale").notNull(),
    receiverBindings: jsonb("receiver_bindings").notNull(),
    dimensionProviderPluginId: text("dimension_provider_plugin_id"),
    loreOverride: text("lore_override"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("pg_session_world_bindings_revision_idx").on(table.worldRevisionId),
  ],
);

export const sessionSeedCompletions = pgTable(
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
    index("pg_session_seed_completions_session_id_idx").on(table.sessionId),
  ],
);

// ── Server settings (not session-scoped) ────────────────────────

export const serverSettings = pgTable("server_settings", {
  key: text("key").primaryKey(),
  // JSON text, not jsonb: see `common/sql-server-setting-records.ts`.
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// ── Plugin persistent grants (not session-scoped) ───────────────

export const pluginGrants = pgTable("plugin_grants", {
  pluginId: text("plugin_id").primaryKey(),
  version: text("version").notNull(),
  contentDigest: text("content_digest").notNull(),
  // JSON text, not jsonb: see `common/sql-plugin-grant-records.ts`.
  grantedCapabilities: text("granted_capabilities").notNull(),
  decisions: text("decisions").notNull(),
  grantedAt: text("granted_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// ── Instance-scoped plugin KV (not session-scoped) ─────────────

export const instanceData = pgTable(
  "instance_data",
  {
    pluginId: text("plugin_id").notNull(),
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    // JSON text, not jsonb: see `common/sql-instance-data-records.ts`.
    value: text("value").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.pluginId, table.namespace, table.key] }),
    index("pg_instance_data_plugin_ns_idx").on(table.pluginId, table.namespace),
  ],
);

// ── Sessions ────────────────────────────────────────────────────

export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(),
  worldId: text("world_id"),
  status: text("status").notNull().default("active"),
  // Persisted SQL defaults are schema literals. Keep this module loadable
  // by Drizzle Kit without requiring the ESM-only application shared package.
  locale: text("locale").notNull().default("zh-CN"),
  activePlugins: jsonb("active_plugins").notNull().default([]), // JSON array
  metadata: jsonb("metadata"), // JSON
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  embeddingModelId: integer("embedding_model_id"), // FK → vector_models.id; NULL = RAG disabled
  embeddingLockedAt: text("embedding_locked_at"), // ISO 8601 timestamp
  runtimeModelOverrides: jsonb("runtime_model_overrides").default({}), // per-runtime slot overrides
  phase: text("phase").notNull().default("setup"),
  completedPlayerTurns: integer("completed_player_turns").notNull().default(0),
  setupRuntimes: jsonb("setup_runtimes").notNull().default({}),
  seats: jsonb("seats")
    .notNull()
    .default([
      { id: "main", controller: "human", role: "player", characters: "auto" },
    ]),
  activeNodeId: text("active_node_id"),
  branchEpoch: integer("branch_epoch").notNull().default(0),
  branchWriteWatermark: bigint("branch_write_watermark", { mode: "number" })
    .notNull()
    .default(0),
});

// ── Turn Results ────────────────────────────────────────────────

export const turnResults = pgTable(
  "turn_results",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    runtimeResults: jsonb("runtime_results").notNull(), // JSON
    conflicts: jsonb("conflicts"), // JSON
    auditResult: jsonb("audit_result"), // JSON
    // Execution origin + parent turn for recursive executions.
    origin: text("origin").notNull(),
    parentTurnId: text("parent_turn_id"),
    retryScope: jsonb("retry_scope"),
    commitStatus: text("commit_status").notNull(),
    durationMs: integer("duration_ms").notNull(),
    createdAt: text("created_at").notNull(),
    seq: bigserial("seq", { mode: "number" }).notNull(),
  },
  (table) => [
    index("pg_turn_results_session_id_idx").on(table.sessionId),
    index("pg_turn_results_turn_id_idx").on(table.turnId),
    // The write order `queryTurnResults` and `listTurnResults` read in, as on
    // SQLite (where the same index also locates the next `seq`).
    index("pg_turn_results_session_created_seq_idx").on(
      table.sessionId,
      table.createdAt,
      table.seq,
    ),
  ],
);

// ── Tool Calls ──────────────────────────────────────────────────

export const toolCalls = pgTable(
  "tool_calls",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    toolName: text("tool_name").notNull(),
    pluginId: text("plugin_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    input: jsonb("input"), // JSON
    output: jsonb("output"), // JSON
    durationMs: integer("duration_ms").notNull(),
    approvalStatus: text("approval_status").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("pg_tool_calls_session_id_idx").on(table.sessionId),
    index("pg_tool_calls_turn_id_idx").on(table.turnId),
  ],
);

// ── Events ──────────────────────────────────────────────────────

export const events = pgTable(
  "events",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    type: text("type").notNull(),
    topic: text("topic").notNull(),
    payload: jsonb("payload"), // JSON
    turnId: text("turn_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("pg_events_session_id_idx").on(table.sessionId),
    index("pg_events_topic_idx").on(table.sessionId, table.topic),
  ],
);

// ── Messages ────────────────────────────────────────────────────

export const messages = pgTable(
  "messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
    metadata: jsonb("metadata"), // JSON
    createdAt: text("created_at").notNull(),
    // Database-allocated write order; concurrent connections never share a
    // number. Gaps after transaction rollback do not change log ordering.
    seq: bigserial("seq", { mode: "number" }).notNull(),
    writeSeq: bigint("write_seq", { mode: "number" }).notNull().default(0),
  },
  (table) => [
    index("pg_messages_session_id_idx").on(table.sessionId),
    // Supports the keyset page query (WHERE session_id = ? ORDER BY created_at
    // DESC, seq DESC … LIMIT) so a long chat log never scans every row to
    // fetch a window, and the lookup of the next `seq` on insert.
    index("pg_messages_created_idx").on(
      table.sessionId,
      table.createdAt,
      table.seq,
    ),
    index("pg_messages_write_seq_idx").on(table.sessionId, table.writeSeq),
  ],
);

// ── Characters ──────────────────────────────────────────────────

export const characterSchemas = pgTable("character_schemas", {
  sessionId: text("session_id").primaryKey(),
  version: integer("version").notNull(),
  types: jsonb("types").notNull(),
  attributes: jsonb("attributes").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const characters = pgTable(
  "characters",
  {
    id: text("id").notNull(),
    sessionId: text("session_id").notNull(),
    name: text("name").notNull(),
    aliases: jsonb("aliases"), // JSON array of strings
    type: text("type").notNull(),
    description: text("description"),
    fields: jsonb("fields"), // JSON
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.id] }),
    index("pg_characters_session_id_idx").on(table.sessionId),
  ],
);

// ── Plugin Data ─────────────────────────────────────────────────

export const pluginData = pgTable(
  "plugin_data",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    value: jsonb("value"), // JSON
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("pg_plugin_data_session_id_idx").on(table.sessionId),
    index("pg_plugin_data_namespace_idx").on(table.namespace, table.sessionId),
    uniqueIndex("pg_plugin_data_unique_idx").on(
      table.sessionId,
      table.pluginId,
      table.namespace,
      table.key,
    ),
  ],
);

// ── Trace Events ────────────────────────────────────────────────

export const traceEvents = pgTable(
  "trace_events",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    type: text("type").notNull(),
    traceId: text("trace_id").notNull(),
    turnId: text("turn_id").notNull(),
    payload: jsonb("payload"), // JSON
    createdAt: text("created_at").notNull(),
    // Write order within one `created_at`; see `messages.seq`.
    seq: bigserial("seq", { mode: "number" }).notNull(),
  },
  (table) => [
    index("pg_trace_events_session_id_idx").on(table.sessionId),
    index("pg_trace_events_type_idx").on(
      table.sessionId,
      table.type,
      table.createdAt,
    ),
    index("pg_trace_events_trace_id_idx").on(table.sessionId, table.traceId),
    index("pg_trace_events_turn_id_idx").on(table.sessionId, table.turnId),
    // Supports the keyset page query on the fastest-growing table, and the
    // lookup of the next `seq` on insert.
    index("pg_trace_events_created_idx").on(
      table.sessionId,
      table.createdAt,
      table.seq,
    ),
  ],
);

// ── Runtime Outputs (translation layer) ────────────────────

export const runtimeOutputs = pgTable(
  "runtime_outputs",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    runtimeResultId: text("runtime_result_id"),
    pluginId: text("plugin_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    timestamp: text("timestamp").notNull(),
    results: jsonb("results").notNull(), // JSON — RuntimeOutputResult[]
    metaData: jsonb("meta_data").notNull(), // JSON — RuntimeOutputMetaData
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("pg_runtime_outputs_session_time_idx").on(
      table.sessionId,
      table.timestamp,
    ),
    index("pg_runtime_outputs_runtime_idx").on(
      table.sessionId,
      table.runtimeId,
    ),
    index("pg_runtime_outputs_plugin_idx").on(table.sessionId, table.pluginId),
  ],
);

// ── Interaction Records (translation layer) ────────────────

export const interactionRecords = pgTable(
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
    payload: jsonb("payload").notNull(),
    metaData: jsonb("meta_data"),
    createdAt: text("created_at").notNull(),
    writeSeq: bigint("write_seq", { mode: "number" }).notNull().default(0),
  },
  (table) => [
    index("pg_interaction_records_session_time_idx").on(
      table.sessionId,
      table.timestamp,
    ),
    index("pg_interaction_records_type_idx").on(table.sessionId, table.type),
    index("pg_interaction_records_write_seq_idx").on(
      table.sessionId,
      table.writeSeq,
    ),
  ],
);

// ── Turn Messages (append-only) ────────────────────────────────

export const turnMessages = pgTable(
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
    ui: jsonb("ui"), // JSON
    pendingInput: jsonb("pending_input"), // JSON
    order: integer("order").notNull(),
    createdAt: text("created_at").notNull(),
    compactedAtTurnId: text("compacted_at_turn_id"), // summaryId — null = not compacted
    // Save order within the session, set by the `turn_messages_write_seq`
    // trigger from `session_write_counters`; see `pg-schema-ddl.ts`.
    writeSeq: bigint("write_seq", { mode: "number" }).notNull().default(0),
  },
  (table) => [
    index("pg_turn_messages_session_id_idx").on(table.sessionId),
    index("pg_turn_messages_turn_id_idx").on(table.sessionId, table.turnId),
    index("pg_turn_messages_write_seq_idx").on(table.sessionId, table.writeSeq),
    // The history order (`turnMessageOrder`): the full list, its tail
    // (`listRecentTurnMessages`) and the compacted tags walk the session's
    // rows in index order instead of sorting all of them.
    index("pg_turn_messages_session_order_idx").on(
      table.sessionId,
      table.createdAt,
      table.order,
      table.id,
    ),
    // The same order over the rows not compacted yet: the prompt history every
    // turn reads (`listUncompactedTurnMessages`). It stays the size of the
    // uncompacted tail however long the session grows.
    index("pg_turn_messages_uncompacted_idx")
      .on(table.sessionId, table.createdAt, table.order, table.id)
      .where(isNull(table.compactedAtTurnId)),
    // The player-message count of `getTurnMessageStats`, answered from the index.
    index("pg_turn_messages_source_type_idx").on(
      table.sessionId,
      table.sourceType,
    ),
  ],
);

// ── Session Summaries (Compactor) ────────────────────────

export const sessionSummaries = pgTable(
  "session_summaries",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnRangeStart: text("turn_range_start").notNull(),
    turnRangeEnd: text("turn_range_end").notNull(),
    content: text("content").notNull(),
    focusSections: jsonb("focus_sections").notNull().default([]), // JSON string[]
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("pg_session_summaries_session_id_idx").on(table.sessionId)],
);

// ── Player Inputs ──────────────────────────────────────────────

export const playerInputs = pgTable(
  "player_inputs",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    formId: text("form_id").notNull(),
    values: jsonb("values").notNull(), // JSON
    createdAt: text("created_at").notNull(),
    writeSeq: bigint("write_seq", { mode: "number" }).notNull().default(0),
  },
  (table) => [
    index("pg_player_inputs_session_id_idx").on(table.sessionId),
    index("pg_player_inputs_write_seq_idx").on(table.sessionId, table.writeSeq),
  ],
);

// ── Working Memory ────────────────────────────────────

export const lorebookEntries = pgTable(
  "lorebook_entries",
  {
    id: text("id").notNull(),
    sessionId: text("session_id").notNull(),
    owner: text("owner").notNull(),
    keys: jsonb("keys").notNull(), // JSON string[]
    content: text("content").notNull(),
    strategy: text("strategy").notNull(), // 'constant' | 'selective'
    position: text("position").notNull(),
    insertionOrder: doublePrecision("insertion_order").notNull().default(100),
    enabled: integer("enabled").notNull().default(1), // 0/1
    extra: jsonb("extra"), // JSON | null
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.owner, table.id] }),
    index("pg_lorebook_entries_session_id_idx").on(table.sessionId),
    index("pg_lorebook_entries_owner_idx").on(table.sessionId, table.owner),
  ],
);

// ── State Snapshots ────────────────────────────────────

export const stateSnapshots = pgTable(
  "state_snapshots",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    kind: text("kind").notNull(), // 'auto' | 'manual' | 'fork'
    parentId: text("parent_id"), // null except for kind='fork'
    branchNodeId: text("branch_node_id"),
    payload: jsonb("payload").notNull(), // SnapshotPayload
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("pg_state_snapshots_session_id_idx").on(table.sessionId),
    // The keyset page and the auto-snapshot prune: `(created_at, id)`.
    index("pg_state_snapshots_session_created_idx").on(
      table.sessionId,
      table.createdAt,
      table.id,
    ),
    // The prune keeps any snapshot a fork names as its parent, in any session.
    index("pg_state_snapshots_parent_id_idx")
      .on(table.parentId)
      .where(isNotNull(table.parentId)),
  ],
);

export const turnNodes = pgTable(
  "turn_nodes",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    parentNodeId: text("parent_node_id"),
    activeChildId: text("active_child_id"),
    turnId: text("turn_id").notNull(),
    turnIds: jsonb("turn_ids").notNull(),
    parentTurnCount: integer("parent_turn_count"),
    logicalTurn: integer("logical_turn").notNull(),
    seq: integer("seq").notNull(),
    label: text("label"),
    inputSummary: jsonb("input_summary"),
    checkpointKind: text("checkpoint_kind").notNull(),
    baseNodeId: text("base_node_id").notNull(),
    depthFromBase: integer("depth_from_base").notNull(),
    statePayload: jsonb("state_payload").notNull(),
    tailDelta: jsonb("tail_delta"),
    messagesAdded: jsonb("messages_added").notNull(),
    turnMessagesAdded: jsonb("turn_messages_added").notNull(),
    playerInputsAdded: jsonb("player_inputs_added").notNull(),
    interactionRecordsAdded: jsonb("interaction_records_added").notNull(),
    mediaRefIds: jsonb("media_ref_ids").notNull(),
    capturedThroughWriteSeq: bigint("captured_through_write_seq", {
      mode: "number",
    }).notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("pg_turn_nodes_session_id_idx").on(table.sessionId),
    index("pg_turn_nodes_parent_seq_idx").on(
      table.sessionId,
      table.parentNodeId,
      table.seq,
    ),
    index("pg_turn_nodes_turn_id_idx").on(table.sessionId, table.turnId),
  ],
);

// ── Media Assets ───────────────────────────────────────────────

export const mediaAssets = pgTable(
  "media_assets",
  {
    id: text("id").primaryKey(),
    sha256: text("sha256").notNull(),
    mime: text("mime").notNull(),
    size: integer("size").notNull(),
    body: bytea("body"),
    path: text("path"),
    objectKey: text("object_key"),
    meta: jsonb("meta"),
    ownerSessionId: text("owner_session_id"),
    ownerPluginId: text("owner_plugin_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("pg_media_assets_sha256_idx").on(table.sha256),
    index("pg_media_assets_owner_idx").on(
      table.ownerSessionId,
      table.ownerPluginId,
    ),
  ],
);

export const mediaRefs = pgTable(
  "media_refs",
  {
    sessionId: text("session_id").notNull(),
    mediaId: text("media_id").notNull(),
    pluginId: text("plugin_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("pg_media_refs_session_id_idx").on(table.sessionId),
    index("pg_media_refs_media_id_idx").on(table.mediaId),
    // UNIQUE on (sessionId, mediaId) only — see DDL comment in
    // pg-schema-ddl.ts. plugin_id is "first-source metadata", not part of
    // the key, so addRef is idempotent regardless of pluginId.
    uniqueIndex("pg_media_refs_unique_idx").on(table.sessionId, table.mediaId),
  ],
);

// ── Suspensions ────────────────────────────────────────

export const suspensions = pgTable(
  "suspensions",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    reason: text("reason").notNull(),
    resumeSchema: jsonb("resume_schema").notNull(), // JSON schema object
    pendingContinuation: jsonb("pending_continuation").notNull(), // serialized continuation state
    createdAt: text("created_at").notNull(),
    resolvedAt: text("resolved_at"), // nullable — set on resume
  },
  (table) => [index("pg_suspensions_session_id_idx").on(table.sessionId)],
);

// ── Logical Turn Ledger (scheduling redesign) ──────────────────
//
// Idempotency ledger: the (session_id, logical_turn_id) unique index is the
// "count this logical turn at most once" guarantee (insert-ignore on conflict).
// No surrogate PK — the composite unique key is the identity.

export const logicalTurnLedger = pgTable(
  "logical_turn_ledger",
  {
    sessionId: text("session_id").notNull(),
    logicalTurnId: text("logical_turn_id").notNull(),
    completedByExecutionId: text("completed_by_execution_id").notNull(),
    completedAt: text("completed_at").notNull(),
  },
  (table) => [
    uniqueIndex("pg_logical_turn_ledger_unique_idx").on(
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

export const setupAttempts = pgTable(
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
    uniqueIndex("pg_setup_attempts_unique_idx").on(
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

export const jobStatus = pgTable(
  "job_status",
  {
    sessionId: text("session_id").notNull(),
    progressScopeId: text("progress_scope_id").notNull(),
    pluginId: text("plugin_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    jobId: text("job_id").notNull(),
    state: text("state").notNull(),
    progress: doublePrecision("progress"), // float — undecided scale, stored lossless
    message: text("message"),
    data: jsonb("data"), // JsonValue payload
    sequence: integer("sequence").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("pg_job_status_unique_idx").on(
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
// required JsonValue but stored as a NULLABLE jsonb column (a top-level JSON
// `null` serialises to SQL NULL and reads back as `null` via `readRequired`,
// exactly like `plugin_data.value`). The unique index's left prefix
// (session_id, producer_runtime_id, record_as) also serves getLatest / list.

export const runtimeExports = pgTable(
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
    value: jsonb("value"), // JsonValue (required field; nullable column)
    committedAt: text("committed_at").notNull(),
    // 0/1; nullable — rows restored from pre-marker snapshots stay unmarked,
    // which player-facing reads treat as concealed.
    concealed: integer("concealed"),
  },
  (table) => [
    uniqueIndex("pg_runtime_exports_unique_idx").on(
      table.sessionId,
      table.producerRuntimeId,
      table.recordAs,
      table.revision,
    ),
  ],
);

// ── Vector Models (per-model embedding isolation) ──────────────

export const vectorModels = pgTable(
  "vector_models",
  {
    id: serial("id").primaryKey(),
    modelId: text("model_id").notNull(),
    provider: text("provider").notNull(),
    modelName: text("model_name").notNull(),
    dim: integer("dim").notNull(),
    // Auto-filled by the schema-side trigger as 'vec_mem_m{id}'.
    // Application code MUST NOT set this on INSERT.
    tableName: text("table_name").notNull().default(""),
    // BIGINT to fit Date.now() (~1.7e12). PG `integer` is INT32, would overflow.
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    lastUsedAt: bigint("last_used_at", { mode: "number" }),
  },
  (table) => [
    uniqueIndex("pg_vector_models_model_id_dim_idx").on(
      table.modelId,
      table.dim,
    ),
  ],
);

/** Derived vector-index cursors; cascaded with the physical session index. */
export const vectorIndexProgress = pgTable(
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

// ── Write order (triggers in `pg-schema-ddl.ts`) ───────────────

/**
 * The last write number handed out in each session. Triggers take the next one
 * for every turn message and every change to a lorebook entry, character or
 * plugin data row. Taking a number locks the session's row until the
 * transaction ends, so the numbers of one session follow commit order: a reader
 * that sees number N has already been able to see every number below it.
 */
export const sessionWriteCounters = pgTable("session_write_counters", {
  sessionId: text("session_id").primaryKey(),
  value: bigint("value", { mode: "number" }).notNull(),
});

/**
 * The latest change of each lorebook entry, character and plugin data row of a
 * session, deletions included: one row per record, renumbered on every write.
 * `kind` is `lorebook` (`namespace` holds the owner key), `character` or
 * `plugin_data`; unused identity columns are empty strings.
 */
export const recordChanges = pgTable(
  "record_changes",
  {
    sessionId: text("session_id").notNull(),
    kind: text("kind").notNull(),
    pluginId: text("plugin_id").notNull(),
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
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
    index("pg_record_changes_seq_idx").on(table.sessionId, table.seq),
  ],
);
