/**
 * Narrow store interface consumed by `@covel/context`.
 *
 * `@covel/context` must not depend on `@covel/store`. Instead it declares
 * the minimal subset of read/write operations it actually needs and lets
 * structural typing match the concrete `DataStore` from `@covel/store`
 * at the composition root (server, plugin tests).
 *
 * Mirrors the `KernelStore` pattern in `@covel/runtime` —
 * see `packages/runtime/src/commit/session-commit-pipeline.ts`.
 *
 * Only methods invoked by `session-context.ts`, `session-context-views.ts`,
 * `prompt-internals.ts`, and `compactor.ts` belong here. Adding a new store
 * call from inside `@covel/context` requires extending this interface and
 * re-running structural type checks against `DataStore`.
 *
 * Record types are declared locally as plain wire shapes (no `Date`, no DB
 * driver types — ISO timestamps as `string`). They are intentional supersets
 * matching the `@covel/store` records via structural typing.
 */

import type {
  CharacterSummaryRecord,
  LorebookEntryRecord,
  PluginDataRecord,
  PlayerInputRecord,
  SessionRecord,
  SessionSummaryRecord,
  TraceEventRecord,
  TurnMessageRecord,
  WorldRecord,
} from "./store-records.js";

import type { BoundWorldReader } from "./bound-world.js";
export interface SessionContextReadStore extends BoundWorldReader {
  // ── Reads (session-context.ts / session-context-views.ts) ───────
  getSession(sessionId: string): Promise<SessionRecord | null>;
  getWorld(worldId: string): Promise<WorldRecord | null>;
  listCharacters(sessionId: string): Promise<readonly CharacterSummaryRecord[]>;
  getLatestPlayerInput(sessionId: string): Promise<PlayerInputRecord | null>;
  getPluginDataPromptWindow(
    sessionId: string,
    pluginId: string,
    namespace: string,
    maxEntries: number,
  ): Promise<{ entries: readonly PluginDataRecord[]; total: number }>;
  listPluginData(
    sessionId: string,
    pluginId: string,
    namespace: string,
  ): Promise<readonly PluginDataRecord[]>;
  listSessionLorebookEntries?(
    sessionId: string,
  ): Promise<readonly LorebookEntryRecord[]>;

  // ── Reads (compactor.ts) ────────────────────────────────────────
  /**
   * Optional — the compactor uses it to estimate the effective prompt size
   * (summaries substitute their compacted raw messages). Older mock stores
   * may not implement it; the estimate then skips summary tokens.
   */
  listSessionSummaries?(
    sessionId: string,
  ): Promise<readonly SessionSummaryRecord[]>;
}

export interface SessionContextStore extends SessionContextReadStore {
  /** Bounded canonical prefix for transactional compaction admission. */
  listUncompactedTurnMessages(
    sessionId: string,
    limit?: number,
  ): Promise<readonly TurnMessageRecord[]>;

  // ── Writes (compactor.ts) ───────────────────────────────────────
  saveSessionSummary(record: SessionSummaryRecord): Promise<void>;
  tagTurnMessagesCompacted(
    sessionId: string,
    messageIds: readonly string[],
    summaryId: string,
  ): Promise<void>;
  retagCompactedTurnMessages(
    sessionId: string,
    summaryId: string,
    sourceSummaryIds: readonly string[],
  ): Promise<void>;
  deleteSessionSummaries(
    sessionId: string,
    summaryIds: readonly string[],
  ): Promise<void>;
  addTraceEvent(record: TraceEventRecord): Promise<void>;

  /**
   * Mandatory scoped transaction. It keeps the summary record and its message
   * tags in one commit; an orphan summary would render alongside untagged raw
   * history. The transaction view omits this method to reject nesting.
   */
  withTransaction<T>(
    fn: (tx: SessionContextTransaction) => Promise<T>,
  ): Promise<T>;
}

export type SessionContextTransaction = Omit<
  SessionContextStore,
  "withTransaction"
>;

// Re-export the local record shapes so existing imports inside
// `@covel/context` keep working without a bare `@covel/store` reference.
export type {
  CharacterSummaryRecord,
  LorebookEntryRecord,
  PluginDataRecord,
  PlayerInputRecord,
  SessionRecord,
  SessionSummaryRecord,
  TraceEventRecord,
  TurnMessageRecord,
  WorldRecord,
} from "./store-records.js";
