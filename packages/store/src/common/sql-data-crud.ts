import type { LorebookOwner } from "@covel/shared";
import { lorebookOwnerKey, parseLorebookOwnerKey } from "./lorebook-owner.js";
/**
 * Backend-agnostic plugin-data / working-memory / world-data-ledger / lorebook
 * queries, shared by the PostgreSQL and SQLite backends.
 *
 * Previously `postgres/pg-data-crud.ts` and `sqlite/sqlite-data-crud.ts` were
 * line-for-line mirrors differing only in the sync/async terminal and the JSON
 * serialization. Both differences are injected here — the {@link SqlRunner}
 * abstracts the terminal, the {@link JsonReader} the read gateway, and the
 * value builders ({@link InsertValueBuilders}) the write gateway — so this is
 * the single source of truth for the data-CRUD surface.
 */

import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  lte,
  notInArray,
  sql,
} from "drizzle-orm";
import type { Column, Table } from "drizzle-orm";

import type { InsertValueBuilders } from "./insert-values.js";
import type { JsonReader } from "./mappers.js";
import {
  toLorebookEntryRecord,
  toPluginDataRecord,
  toWorldDataImportLedgerRecord,
} from "./mappers.js";
import type { PluginDataRow } from "./mappers/plugin-mappers.js";
import type {
  LorebookEntryRow,
  WorldDataLedgerRow,
} from "./mappers/memory-mappers.js";
import type { SqlRunner } from "./sql-runner.js";
import { SessionRecordScopeConflictError } from "../errors.js";
import type {
  DataStore,
  LorebookEntryRecord,
  PaginationOpts,
  PluginDataRecord,
  RecordChange,
  WorldDataImportLedgerRecord,
} from "../types.js";

type PluginDataTable = Table & {
  value: Column;
  sessionId: Column;
  pluginId: Column;
  namespace: Column;
  key: Column;
  updatedAt: Column;
  // The first ordering key of the list methods below.
  createdAt: Column;
};
type WorldDataLedgerTable = Table & {
  sessionId: Column;
  importedAt: Column;
  id: Column;
};
type LorebookEntriesTable = Table & {
  owner: Column;
  sessionId: Column;
  insertionOrder: Column;
  id: Column;
};

type RecordChangesTable = Table & {
  sessionId: Column;
  kind: Column;
  pluginId: Column;
  namespace: Column;
  key: Column;
  seq: Column;
};

type SessionWriteCountersTable = Table & {
  sessionId: Column;
  value: Column;
};

interface RecordChangeRow {
  kind: string;
  pluginId: string;
  namespace: string;
  key: string;
  seq: number | string;
}

/** A `record_changes` row as the store reports it; see `common/write-order-ddl.ts`. */
function toRecordChange(row: RecordChangeRow): RecordChange {
  const seq = Number(row.seq);
  switch (row.kind) {
    case "lorebook":
      return {
        kind: "lorebook",
        owner: parseLorebookOwnerKey(row.namespace),
        id: row.key,
        seq,
      };
    case "character":
      return { kind: "character", id: row.key, seq };
    case "plugin_data":
      return {
        kind: "plugin_data",
        pluginId: row.pluginId,
        namespace: row.namespace,
        key: row.key,
        seq,
      };
    default:
      throw new Error(`Unknown record change kind: ${row.kind}`);
  }
}

/**
 * Strict top-level JSON string property filter shared by PostgreSQL (`jsonb`)
 * and SQLite (`text`). Non-string values never coerce, and special-character
 * keys (including `$`, `.`, quotes, brackets, and `""`) are matched literally.
 */
function buildPluginDataValueFilter(
  valueColumn: Column,
  filter: { readonly field: string; readonly values: readonly string[] },
) {
  if (valueColumn.getSQLType() === "jsonb") {
    return and(
      sql`jsonb_typeof(${valueColumn} -> CAST(${filter.field} AS text)) = 'string'`,
      inArray(sql`${valueColumn} ->> CAST(${filter.field} AS text)`, [
        ...filter.values,
      ]),
    );
  }
  const path = `$.${JSON.stringify(filter.field)}`;
  return and(
    sql`json_type(${valueColumn}, ${path}) = 'text'`,
    inArray(sql`json_extract(${valueColumn}, ${path})`, [...filter.values]),
  );
}

export interface SqlDataCrudTables {
  readonly pluginData: PluginDataTable;
  readonly worldDataImportLedger: WorldDataLedgerTable;
  readonly lorebookEntries: LorebookEntriesTable;
  readonly recordChanges: RecordChangesTable;
  readonly sessionWriteCounters: SessionWriteCountersTable;
}

export interface SqlDataCrudDeps {
  readonly runner: SqlRunner;
  readonly tables: SqlDataCrudTables;
  readonly json: JsonReader;
  readonly values: Pick<
    InsertValueBuilders,
    | "pluginDataInsert"
    | "pluginDataUpdate"
    | "worldDataLedgerInsert"
    | "worldDataLedgerUpdate"
    | "lorebookEntryInsert"
    | "lorebookEntryUpdate"
  >;
}

export type SqlDataCrud = Pick<
  DataStore,
  | "setPluginData"
  | "setPluginDataBatch"
  | "compareAndSetPluginData"
  | "getPluginData"
  | "listPluginData"
  | "listPluginDataSessionScope"
  | "listPluginDataByNamespace"
  | "queryPluginData"
  | "getPluginDataPromptWindow"
  | "deletePluginData"
  | "saveWorldDataImportLedgerBatch"
  | "listWorldDataImportLedger"
  | "deleteWorldDataImportLedger"
  | "upsertLorebookEntries"
  | "listSessionLorebookEntries"
  | "getLorebookEntry"
  | "deleteLorebookEntry"
  | "getSessionWriteSeq"
  | "listRecordChanges"
>;

export function createSqlDataCrud(deps: SqlDataCrudDeps): SqlDataCrud {
  const { runner, tables, json, values } = deps;
  const {
    pluginData,
    worldDataImportLedger,
    lorebookEntries,
    recordChanges,
    sessionWriteCounters,
  } = tables;
  const { byteOrder } = runner;
  // One order for every plugin-data list. The key breaks a tie between rows
  // written in the same millisecond: it is unique within a session, and it is
  // the same in every run of a session and in a fork, where the row ID is not.
  const pluginDataOrder = [
    asc(pluginData.createdAt),
    asc(byteOrder(pluginData.pluginId)),
    asc(byteOrder(pluginData.namespace)),
    asc(byteOrder(pluginData.key)),
  ];

  return {
    async getSessionWriteSeq(sessionId) {
      const row = await runner.selectFirst<{ value: number | string }>(
        sessionWriteCounters,
        {
          columns: { value: sessionWriteCounters.value },
          where: eq(sessionWriteCounters.sessionId, sessionId),
        },
      );
      return Number(row?.value ?? 0);
    },

    async listRecordChanges(sessionId, query) {
      if (query.limit <= 0) return [];
      // The rows are written by triggers (`common/write-order-ddl.ts`).
      const rows = await runner.select<RecordChangeRow>(recordChanges, {
        columns: {
          kind: recordChanges.kind,
          pluginId: recordChanges.pluginId,
          namespace: recordChanges.namespace,
          key: recordChanges.key,
          seq: recordChanges.seq,
        },
        where: and(
          eq(recordChanges.sessionId, sessionId),
          query.after === null ? undefined : gt(recordChanges.seq, query.after),
          query.through === undefined
            ? undefined
            : lte(recordChanges.seq, query.through),
          query.pluginData === undefined
            ? undefined
            : and(
                eq(recordChanges.kind, "plugin_data"),
                eq(recordChanges.pluginId, query.pluginData.pluginId),
                eq(recordChanges.namespace, query.pluginData.namespace),
              ),
        ),
        orderBy: [asc(recordChanges.seq)],
        limit: query.limit,
      });
      return rows.map(toRecordChange);
    },

    async getPluginDataPromptWindow(
      sessionId,
      pluginId,
      namespace,
      maxEntries,
    ) {
      const limit = Math.max(0, Math.floor(maxEntries));
      const where = and(
        eq(pluginData.sessionId, sessionId),
        eq(pluginData.pluginId, pluginId),
        eq(pluginData.namespace, namespace),
      );
      const counts = await runner.select<{ count: number | string }>(
        pluginData,
        {
          columns: { count: sql`count(*)` },
          where,
        },
      );
      const total = Number(counts[0]?.count ?? 0);
      if (limit === 0) return { entries: [], total };
      const anchorLimit = total <= limit ? limit : Math.floor(limit / 2);
      const anchors =
        anchorLimit > 0
          ? await runner.select<PluginDataRow>(pluginData, {
              where,
              orderBy: pluginDataOrder,
              limit: anchorLimit,
            })
          : [];
      const recent =
        total <= limit
          ? []
          : await runner.select<PluginDataRow>(pluginData, {
              where: and(
                where,
                anchors.length
                  ? notInArray(
                      pluginData.key,
                      anchors.map((row) => row.key),
                    )
                  : undefined,
              ),
              orderBy: [
                desc(pluginData.updatedAt),
                asc(byteOrder(pluginData.key)),
              ],
              limit: limit - anchorLimit,
            });
      return {
        entries: [...anchors, ...recent].map((row) =>
          toPluginDataRecord(row, json),
        ),
        total,
      };
    },

    async queryPluginData(options) {
      const rows = await runner.select<PluginDataRow>(pluginData, {
        where: and(
          eq(pluginData.namespace, options.namespace),
          options.sessionId === undefined
            ? undefined
            : eq(pluginData.sessionId, options.sessionId),
          options.pluginId === undefined
            ? undefined
            : eq(pluginData.pluginId, options.pluginId),
          options.valueFilter === undefined
            ? undefined
            : buildPluginDataValueFilter(pluginData.value, options.valueFilter),
        ),
        orderBy: [asc(byteOrder(pluginData.sessionId)), ...pluginDataOrder],
      });
      return rows.map((row) => toPluginDataRecord(row, json));
    },

    async setPluginData(record: PluginDataRecord): Promise<void> {
      await runner.insert(pluginData, values.pluginDataInsert(record), {
        target: [
          pluginData.sessionId,
          pluginData.pluginId,
          pluginData.namespace,
          pluginData.key,
        ],
        set: values.pluginDataUpdate(record),
      });
    },

    async setPluginDataBatch(
      records: readonly PluginDataRecord[],
    ): Promise<void> {
      const target = [
        pluginData.sessionId,
        pluginData.pluginId,
        pluginData.namespace,
        pluginData.key,
      ];
      await runner.insertManyAtomic(
        pluginData,
        records.map((record) => ({
          values: values.pluginDataInsert(record),
          conflict: { target, set: values.pluginDataUpdate(record) },
        })),
      );
    },

    async compareAndSetPluginData(
      record: PluginDataRecord,
      expectedUpdatedAt: string | null,
    ): Promise<boolean> {
      if (expectedUpdatedAt === null) {
        const inserted = await runner.insertIgnoreReturningCount(
          pluginData,
          values.pluginDataInsert(record),
          [
            pluginData.sessionId,
            pluginData.pluginId,
            pluginData.namespace,
            pluginData.key,
          ],
        );
        return inserted === 1;
      }

      const updated = await runner.updateReturningCount(
        pluginData,
        values.pluginDataUpdate(record),
        and(
          eq(pluginData.sessionId, record.sessionId),
          eq(pluginData.pluginId, record.pluginId),
          eq(pluginData.namespace, record.namespace),
          eq(pluginData.key, record.key),
          eq(pluginData.updatedAt, expectedUpdatedAt),
        ),
      );
      return updated === 1;
    },

    async getPluginData(
      sessionId: string,
      pluginId: string,
      namespace: string,
      key: string,
    ): Promise<PluginDataRecord | null> {
      const row = await runner.selectFirst<PluginDataRow>(pluginData, {
        where: and(
          eq(pluginData.sessionId, sessionId),
          eq(pluginData.pluginId, pluginId),
          eq(pluginData.namespace, namespace),
          eq(pluginData.key, key),
        ),
      });
      return row ? toPluginDataRecord(row, json) : null;
    },

    async listPluginData(
      sessionId: string,
      pluginId: string,
      namespace?: string,
      pagination?: PaginationOpts,
    ): Promise<PluginDataRecord[]> {
      const conditions = [
        eq(pluginData.sessionId, sessionId),
        eq(pluginData.pluginId, pluginId),
      ];
      if (namespace != null) {
        conditions.push(eq(pluginData.namespace, namespace));
      }
      const rows = await runner.select<PluginDataRow>(pluginData, {
        where: and(...conditions),
        // Offset pagination needs a total order the engine cannot perturb.
        orderBy: pluginDataOrder,
        limit: pagination?.limit,
        offset: pagination?.offset,
      });
      return rows.map((row) => toPluginDataRecord(row, json));
    },

    async listPluginDataSessionScope(
      sessionId: string,
      pagination?: PaginationOpts,
    ): Promise<readonly PluginDataRecord[]> {
      // Full session scope — used by the snapshot payload builder to avoid
      // missing plugins that never produced a runtime result (audit
      // 2026-04-20 finding 7.2). Scoped to one session via the
      // `plugin_data_session_id_idx` index.
      const rows = await runner.select<PluginDataRow>(pluginData, {
        where: eq(pluginData.sessionId, sessionId),
        // Media GC pages through this to collect still-referenced asset ids;
        // without a stable total order PG may hand the same row twice or skip
        // it entirely, and a skipped row means live bytes get swept.
        orderBy: pluginDataOrder,
        limit: pagination?.limit,
        offset: pagination?.offset,
      });
      return rows.map((row) => toPluginDataRecord(row, json));
    },

    async listPluginDataByNamespace(
      sessionId: string,
      namespace: string,
    ): Promise<readonly PluginDataRecord[]> {
      const rows = await runner.select<PluginDataRow>(pluginData, {
        where: and(
          eq(pluginData.sessionId, sessionId),
          eq(pluginData.namespace, namespace),
        ),
        orderBy: pluginDataOrder,
      });
      return rows.map((row) => toPluginDataRecord(row, json));
    },

    async deletePluginData(
      sessionId: string,
      pluginId: string,
      namespace: string,
      key: string,
    ): Promise<void> {
      await runner.delete(
        pluginData,
        and(
          eq(pluginData.sessionId, sessionId),
          eq(pluginData.pluginId, pluginId),
          eq(pluginData.namespace, namespace),
          eq(pluginData.key, key),
        ),
      );
    },

    async saveWorldDataImportLedgerBatch(
      records: readonly WorldDataImportLedgerRecord[],
    ): Promise<void> {
      await runner.insertManyAtomic(
        worldDataImportLedger,
        records.map((record) => ({
          values: values.worldDataLedgerInsert(record),
          conflict: {
            target: worldDataImportLedger.id,
            set: values.worldDataLedgerUpdate(record),
            setWhere: eq(worldDataImportLedger.sessionId, record.sessionId),
            errorOnSkipped: new SessionRecordScopeConflictError(
              "world-data import ledger",
              record.id,
            ),
          },
        })),
      );
    },

    async listWorldDataImportLedger(
      sessionId: string,
    ): Promise<readonly WorldDataImportLedgerRecord[]> {
      const rows = await runner.select<WorldDataLedgerRow>(
        worldDataImportLedger,
        {
          where: eq(worldDataImportLedger.sessionId, sessionId),
          orderBy: [
            asc(worldDataImportLedger.importedAt),
            asc(byteOrder(worldDataImportLedger.id)),
          ],
        },
      );
      return rows.map((row) => toWorldDataImportLedgerRecord(row, json));
    },

    async deleteWorldDataImportLedger(
      sessionId: string,
      id: string,
    ): Promise<void> {
      await runner.delete(
        worldDataImportLedger,
        and(
          eq(worldDataImportLedger.sessionId, sessionId),
          eq(worldDataImportLedger.id, id),
        ),
      );
    },

    async upsertLorebookEntries(
      records: readonly LorebookEntryRecord[],
    ): Promise<void> {
      // The whole batch or nothing: every row's values are built (and its
      // identifiers checked) before the first write, and the writes share one
      // transaction (a savepoint inside an open one).
      const target = [
        lorebookEntries.sessionId,
        lorebookEntries.owner,
        lorebookEntries.id,
      ];
      await runner.insertManyAtomic(
        lorebookEntries,
        records.map((record) => ({
          values: values.lorebookEntryInsert(record),
          conflict: { target, set: values.lorebookEntryUpdate(record) },
        })),
      );
    },

    async listSessionLorebookEntries(
      sessionId: string,
    ): Promise<readonly LorebookEntryRecord[]> {
      const rows = await runner.select<LorebookEntryRow>(lorebookEntries, {
        where: eq(lorebookEntries.sessionId, sessionId),
        // An author writes an entry's ID, and this is the order entries of
        // one `insertionOrder` reach a prompt in: compared byte by byte, it is
        // the same order on every backend.
        orderBy: [
          asc(lorebookEntries.insertionOrder),
          asc(byteOrder(lorebookEntries.id)),
          asc(byteOrder(lorebookEntries.owner)),
        ],
      });
      return rows.map((row) => toLorebookEntryRecord(row, json));
    },

    async getLorebookEntry(
      sessionId: string,
      owner: LorebookOwner,
      id: string,
    ) {
      const rows = await runner.select<LorebookEntryRow>(lorebookEntries, {
        where: and(
          eq(lorebookEntries.sessionId, sessionId),
          eq(lorebookEntries.owner, lorebookOwnerKey(owner)),
          eq(lorebookEntries.id, id),
        ),
        limit: 1,
      });
      return rows[0] ? toLorebookEntryRecord(rows[0], json) : null;
    },

    async deleteLorebookEntry(
      sessionId: string,
      owner: LorebookOwner,
      id: string,
    ): Promise<void> {
      await runner.delete(
        lorebookEntries,
        and(
          eq(lorebookEntries.sessionId, sessionId),
          eq(lorebookEntries.id, id),
          eq(lorebookEntries.owner, lorebookOwnerKey(owner)),
        ),
      );
    },
  };
}
