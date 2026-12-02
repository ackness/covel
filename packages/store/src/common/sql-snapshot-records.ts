/**
 * Backend-agnostic snapshot + suspension record queries, shared by the
 * PostgreSQL and SQLite backends.
 *
 * Previously the SQLite backend persisted these two domains through raw
 * `sqlite.prepare(...)` statements (the last hand-written SQL in the store)
 * while PG already used Drizzle. Both expressed the SAME columns, the SAME
 * `ON CONFLICT(id) DO UPDATE SET` column set, and the SAME JSON gateway
 * (SQLite `toJson` ↔ PG passthrough). This module collapses them onto the
 * single {@link SqlRunner} surface: the upsert column sets come from the shared
 * value builders ({@link InsertValueBuilders}), reads go through the canonical
 * {@link toSnapshotRecord}/{@link toSuspensionRecord} mappers + a {@link JsonReader},
 * and `claimSuspension`'s atomic compare-and-swap is expressed via the
 * {@link SqlRunner.updateReturningCount} primitive (PG `RETURNING`, SQLite
 * `changes`).
 */

import {
  and,
  asc,
  eq,
  getTableName,
  gte,
  inArray,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
import type { Column, Table } from "drizzle-orm";

import { cursorPageOrder, cursorPageWhere } from "./cursor.js";
import { sortByCursorAsc } from "./pagination.js";
import type { InsertValueBuilders } from "./insert-values.js";
import type { JsonReader } from "./mappers.js";
import { toSnapshotRecord, toSuspensionRecord } from "./mappers.js";
import type { SnapshotRow, SuspensionRow } from "./mappers/snapshot-mappers.js";
import { requireSnapshotPayload } from "./mappers/snapshot-mappers.js";
import type { SqlRunner } from "./sql-runner.js";
import { SessionRecordScopeConflictError } from "../errors.js";
import { settledSuspensionContinuation } from "../records/snapshot-records.js";
import type {
  CursorPageOpts,
  DataStore,
  SnapshotMetadata,
  SnapshotKind,
  SnapshotRecord,
  SuspensionRecord,
} from "../types.js";

type StateSnapshotsTable = Table & {
  id: Column;
  sessionId: Column;
  turnId: Column;
  kind: Column;
  parentId: Column;
  branchNodeId: Column;
  payload: Column;
  createdAt: Column;
};

/** Projected row for the payload-free metadata page. */
interface SnapshotMetaRow {
  completedPlayerTurns: number;
  id: string;
  sessionId: string;
  turnId: string;
  kind: string;
  parentId: string | null;
  branchNodeId: string | null;
  createdAt: string;
  size: number;
}
type SuspensionsTable = Table & {
  id: Column;
  sessionId: Column;
  createdAt: Column;
  resolvedAt: Column;
};

export interface SqlSnapshotTables {
  readonly stateSnapshots: StateSnapshotsTable;
  readonly suspensions: SuspensionsTable;
}

export interface SqlSnapshotRecordsDeps {
  readonly runner: SqlRunner;
  readonly tables: SqlSnapshotTables;
  readonly json: JsonReader;
  readonly values: Pick<
    InsertValueBuilders,
    | "snapshotInsert"
    | "snapshotUpdate"
    | "suspensionInsert"
    | "suspensionUpdate"
  >;
}

export type SqlSnapshotRecords = Pick<
  DataStore,
  | "saveSnapshot"
  | "getSnapshot"
  | "listSnapshots"
  | "listSnapshotForks"
  | "listSnapshotsPage"
  | "pruneAutoSnapshots"
  | "saveSuspension"
  | "updateSuspensionContinuation"
  | "getSuspension"
  | "markSuspensionResolved"
  | "claimSuspension"
  | "releaseSuspensionClaim"
  | "listSuspensions"
  | "deleteSuspension"
  | "listExpiredSuspensions"
  | "releaseStaleSuspensionClaims"
>;

export function createSqlSnapshotRecords(
  deps: SqlSnapshotRecordsDeps,
): SqlSnapshotRecords {
  const { runner, tables, json, values } = deps;
  const { stateSnapshots, suspensions } = tables;
  const { byteOrder } = runner;
  const completedPlayerTurns = sql<number>`cast(${stateSnapshots.payload} -> 'session' ->> 'completedPlayerTurns' as integer)`;

  return {
    // ── Snapshots ────────────────────────────────────────────────
    async saveSnapshot(record: SnapshotRecord): Promise<void> {
      requireSnapshotPayload(record.payload);
      await runner.insert(stateSnapshots, values.snapshotInsert(record), {
        target: stateSnapshots.id,
        set: values.snapshotUpdate(record),
        // The unique-id conflict and session check are one statement, so a
        // concurrent first insert cannot bind this id to another session.
        setWhere: eq(stateSnapshots.sessionId, record.sessionId),
        errorOnSkipped: new SessionRecordScopeConflictError(
          "snapshot",
          record.id,
        ),
      });
    },

    async getSnapshot(id: string): Promise<SnapshotRecord | null> {
      const row = await runner.selectFirst<SnapshotRow>(stateSnapshots, {
        where: eq(stateSnapshots.id, id),
      });
      return row ? toSnapshotRecord(row, json) : null;
    },

    async listSnapshots(
      sessionId: string,
      opts?: { readonly branchNodeIds?: readonly string[] },
    ): Promise<readonly SnapshotRecord[]> {
      const orderBy = [
        asc(stateSnapshots.createdAt),
        asc(byteOrder(stateSnapshots.id)),
      ];
      if (opts?.branchNodeIds !== undefined) {
        const uniqueIds = [...new Set(opts.branchNodeIds)];
        if (uniqueIds.length === 0) return [];
        const rows: SnapshotRow[] = [];
        for (let start = 0; start < uniqueIds.length; start += 500) {
          rows.push(
            ...(await runner.select<SnapshotRow>(stateSnapshots, {
              where: and(
                eq(stateSnapshots.sessionId, sessionId),
                inArray(
                  stateSnapshots.branchNodeId,
                  uniqueIds.slice(start, start + 500),
                ),
              ),
              orderBy,
            })),
          );
        }
        const ordered = uniqueIds.length > 500 ? sortByCursorAsc(rows) : rows;
        return ordered.map((row) => toSnapshotRecord(row, json));
      }
      const rows = await runner.select<SnapshotRow>(stateSnapshots, {
        where: eq(stateSnapshots.sessionId, sessionId),
        orderBy,
      });
      return rows.map((row) => toSnapshotRecord(row, json));
    },

    async listSnapshotForks(sessionIds) {
      if (!sessionIds.length) return [];
      return runner.select<{
        sessionId: string;
        parentSessionId: string | null;
        completedPlayerTurns: number;
      }>(stateSnapshots, {
        columns: {
          sessionId: stateSnapshots.sessionId,
          parentSessionId: sql`(select parent.${sql.identifier(stateSnapshots.sessionId.name)} from ${stateSnapshots} as parent where parent.${sql.identifier(stateSnapshots.id.name)} = ${sql.identifier(getTableName(stateSnapshots))}.${sql.identifier(stateSnapshots.parentId.name)})`,
          completedPlayerTurns,
        },
        where: and(
          eq(stateSnapshots.kind, "fork"),
          inArray(stateSnapshots.sessionId, sessionIds),
        ),
      });
    },

    async listSnapshotsPage(
      sessionId: string,
      opts: CursorPageOpts,
    ): Promise<readonly SnapshotMetadata[]> {
      if (opts.limit <= 0) return [];
      // Partial select: the payload column is neither transferred nor
      // deserialized. `size` is computed in-SQL via `length(cast(payload as
      // text))` — valid on both SQLite (payload is TEXT, cast is a no-op) and
      // PostgreSQL (jsonb → its canonical text form). Keyset `(createdAt, id)`
      // window, newest-first, reversed to oldest-first (see cursorPageOrder).
      const rows = await runner.select<SnapshotMetaRow>(stateSnapshots, {
        columns: {
          id: stateSnapshots.id,
          sessionId: stateSnapshots.sessionId,
          turnId: stateSnapshots.turnId,
          completedPlayerTurns,
          kind: stateSnapshots.kind,
          parentId: stateSnapshots.parentId,
          branchNodeId: stateSnapshots.branchNodeId,
          createdAt: stateSnapshots.createdAt,
          size: sql<number>`length(cast(${stateSnapshots.payload} as text))`,
        },
        where: cursorPageWhere(
          stateSnapshots,
          sessionId,
          opts.before,
          byteOrder,
        ),
        orderBy: cursorPageOrder(stateSnapshots, byteOrder),
        limit: opts.limit,
      });
      return rows.reverse().map((row) => ({
        id: row.id,
        sessionId: row.sessionId,
        turnId: row.turnId,
        completedPlayerTurns: row.completedPlayerTurns,
        kind: row.kind as SnapshotKind,
        ...(row.parentId != null ? { parentId: row.parentId } : {}),
        ...(row.branchNodeId != null ? { branchNodeId: row.branchNodeId } : {}),
        createdAt: row.createdAt,
        size: Number(row.size),
      }));
    },

    async pruneAutoSnapshots(sessionId: string, keep: number): Promise<number> {
      // One DELETE: the session's auto snapshots older than the newest `keep`
      // (the session/time index), except those a fork in any session names as
      // its parent (the partial `parent_id` index). Inside the subqueries an
      // unaliased `state_snapshots` column names the subquery's own row; once
      // aliased (`child`), the name refers to the row being deleted.
      const newestKept = sql`select ${stateSnapshots.id} from ${stateSnapshots} where ${and(
        eq(stateSnapshots.sessionId, sessionId),
        eq(stateSnapshots.kind, "auto"),
      )} order by ${sql.join(cursorPageOrder(stateSnapshots, byteOrder), sql`, `)} limit ${Math.max(0, keep)}`;
      const parentColumn = sql.identifier(stateSnapshots.parentId.name);
      return runner.deleteReturningCount(
        stateSnapshots,
        and(
          eq(stateSnapshots.sessionId, sessionId),
          eq(stateSnapshots.kind, "auto"),
          sql`${stateSnapshots.id} not in (${newestKept})`,
          sql`not exists (select 1 from ${stateSnapshots} as child where child.${parentColumn} = ${stateSnapshots.id})`,
        )!,
      );
    },

    // ── Suspensions ──────────────────────────────────────────────
    async saveSuspension(record: SuspensionRecord): Promise<void> {
      await runner.insert(suspensions, values.suspensionInsert(record), {
        target: suspensions.id,
        set: values.suspensionUpdate(record),
        setWhere: eq(suspensions.sessionId, record.sessionId),
        errorOnSkipped: new SessionRecordScopeConflictError(
          "suspension",
          record.id,
        ),
      });
    },

    async updateSuspensionContinuation(
      id: string,
      continuation: SuspensionRecord["pendingContinuation"],
      expectedResolution?: string,
    ): Promise<boolean> {
      const row = await runner.selectFirst<SuspensionRow>(suspensions, {
        where: eq(suspensions.id, id),
      });
      if (!row) return false;
      const record = toSuspensionRecord(row, json);
      const { pendingContinuation } = values.suspensionUpdate({
        ...record,
        pendingContinuation: continuation,
      });
      const affected = await runner.updateReturningCount(
        suspensions,
        { pendingContinuation },
        and(
          eq(suspensions.id, id),
          expectedResolution === undefined
            ? isNull(suspensions.resolvedAt)
            : eq(suspensions.resolvedAt, expectedResolution),
        ),
      );
      return affected === 1;
    },

    async getSuspension(id: string): Promise<SuspensionRecord | null> {
      const row = await runner.selectFirst<SuspensionRow>(suspensions, {
        where: eq(suspensions.id, id),
      });
      return row ? toSuspensionRecord(row, json) : null;
    },

    async markSuspensionResolved(id: string): Promise<void> {
      const row = await runner.selectFirst<SuspensionRow>(suspensions, {
        where: eq(suspensions.id, id),
      });
      if (!row) return;
      const record = toSuspensionRecord(row, json);
      const { pendingContinuation } = values.suspensionUpdate({
        ...record,
        pendingContinuation: settledSuspensionContinuation(
          record.pendingContinuation,
        ),
      });
      await runner.update(
        suspensions,
        { pendingContinuation, resolvedAt: new Date().toISOString() },
        eq(suspensions.id, id),
      );
    },

    async claimSuspension(id: string): Promise<string | null> {
      // Atomic compare-and-swap: a single serialized UPDATE per dialect means
      // two concurrent claims cannot both observe an affected count of 1.
      const claim = `claimed:${new Date().toISOString()}`;
      const affected = await runner.updateReturningCount(
        suspensions,
        { resolvedAt: claim },
        and(eq(suspensions.id, id), isNull(suspensions.resolvedAt)),
      );
      return affected === 1 ? claim : null;
    },

    async releaseSuspensionClaim(id: string, claim: string): Promise<boolean> {
      const affected = await runner.updateReturningCount(
        suspensions,
        { resolvedAt: null },
        and(eq(suspensions.id, id), eq(suspensions.resolvedAt, claim)),
      );
      return affected === 1;
    },

    async listSuspensions(
      sessionId: string,
    ): Promise<readonly SuspensionRecord[]> {
      const rows = await runner.select<SuspensionRow>(suspensions, {
        where: eq(suspensions.sessionId, sessionId),
        orderBy: [asc(suspensions.createdAt), asc(byteOrder(suspensions.id))],
      });
      return rows.map((row) => toSuspensionRecord(row, json));
    },

    async deleteSuspension(id: string): Promise<void> {
      await runner.delete(suspensions, eq(suspensions.id, id));
    },

    async listExpiredSuspensions(
      olderThanIso: string,
    ): Promise<readonly SuspensionRecord[]> {
      // Unresolved-only: `resolvedAt IS NULL` is the predicate
      // `claimSuspension` relies on, so claimed (`claimed:<iso>`) and resolved
      // records are excluded.
      const rows = await runner.select<SuspensionRow>(suspensions, {
        where: and(
          isNull(suspensions.resolvedAt),
          lt(suspensions.createdAt, olderThanIso),
        ),
        orderBy: [asc(suspensions.createdAt), asc(byteOrder(suspensions.id))],
      });
      return rows.map((row) => toSuspensionRecord(row, json));
    },

    async releaseStaleSuspensionClaims(olderThanIso: string): Promise<number> {
      // A resolved record holds a bare ISO time, which sorts below "claimed:".
      return runner.updateReturningCount(
        suspensions,
        { resolvedAt: null },
        and(
          gte(suspensions.resolvedAt, "claimed:"),
          lt(suspensions.resolvedAt, `claimed:${olderThanIso}`),
        ),
      );
    },
  };
}
