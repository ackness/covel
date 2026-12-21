/**
 * Backend-agnostic world record queries, shared by the PostgreSQL and SQLite
 * backends.
 *
 * The query logic (which table, where clauses, conflict targets) is identical
 * across both SQL backends — only the sync/async terminal and the JSON
 * serialization differ. Those differences are injected: the {@link SqlRunner}
 * abstracts the terminal, the {@link JsonReader} the read gateway, and the
 * value builders the write gateway. Each backend supplies thin adapters and
 * delegates here, so this is the single source of truth for world CRUD.
 */

import { and, asc, eq, sql, notInArray, type SQL } from "drizzle-orm";
import type { Column, Table } from "drizzle-orm";

import type { JsonReader } from "./mappers.js";
import { assertWorldRevisionIdentity } from "../records/world-records.js";
import {
  toWorldRecord,
  type WorldRow,
  type WorldRevisionRow,
  type WorldBindingRow,
  toWorldRevisionRecord,
  toSessionWorldBinding,
} from "./mappers/world-mappers.js";
import type { InsertValueBuilders } from "./insert-values.js";
import type { SqlRunner } from "./sql-runner.js";
import type {
  WorldStore,
  WorldRecord,
  WorldContentStore,
  SessionSeedCompletionRecord,
} from "../types.js";

/** Structural handle to the `worlds` table (only the columns this module uses). */
export type WorldsTable = Table & { id: Column };

export interface SqlWorldRecordsDeps {
  readonly runner: SqlRunner;
  readonly worlds: WorldsTable;
  readonly worldRevisions: Table & {
    id: Column;
    worldId: Column;
    contentDigest: Column;
    createdAt: Column;
  };
  readonly sessionWorldBindings: Table & {
    sessionId: Column;
    worldRevisionId: Column;
  };
  readonly sessionSeedCompletions: Table & {
    sessionId: Column;
    pluginId: Column;
    contract: Column;
    namespace: Column;
  };
  readonly json: JsonReader;
  readonly values: Pick<
    InsertValueBuilders,
    | "worldInsert"
    | "worldUpdate"
    | "worldRevisionInsert"
    | "worldBindingInsert"
    | "seedCompletionInsert"
  >;
}

export type SqlWorldRecords = WorldContentStore & WorldStore;

export function createSqlWorldRecords(
  deps: SqlWorldRecordsDeps,
): SqlWorldRecords {
  const {
    runner,
    worlds,
    json,
    values,
    worldRevisions: revisions,
    sessionWorldBindings: bindings,
    sessionSeedCompletions: seeds,
  } = deps;
  const { byteOrder } = runner;
  async function revisionWhere(where: SQL) {
    const row = await runner.selectFirst<WorldRevisionRow>(revisions, {
      where,
    });
    return row ? toWorldRevisionRecord(row, json) : null;
  }
  function deleteUnreferencedWorldRevisions(
    worldId: string,
    keep: readonly string[] = [],
  ) {
    // Test references in the DELETE itself so there is no read/delete gap.
    return runner.deleteReturningCount(
      revisions,
      and(
        eq(revisions.worldId, worldId),
        keep.length ? notInArray(revisions.id, [...keep]) : undefined,
        sql`${revisions.id} not in (select ${bindings.worldRevisionId} from ${bindings})`,
      )!,
    );
  }
  function markSessionSeedsCompletedBatch(
    records: readonly SessionSeedCompletionRecord[],
  ) {
    return runner.insertManyAtomic(
      seeds,
      records.map((record) => ({
        values: values.seedCompletionInsert(record),
        conflict: "ignore",
      })),
    );
  }
  return {
    async listWorlds(): Promise<WorldRecord[]> {
      const rows = await runner.select<WorldRow>(worlds);
      return rows.map((row) => toWorldRecord(row, json));
    },

    async getWorld(id: string): Promise<WorldRecord | null> {
      const row = await runner.selectFirst<WorldRow>(worlds, {
        where: eq(worlds.id, id),
      });
      return row ? toWorldRecord(row, json) : null;
    },

    async createWorld(record: WorldRecord): Promise<boolean> {
      const inserted = await runner.insertIgnoreReturningCount(
        worlds,
        values.worldInsert(record),
        worlds.id,
      );
      return inserted === 1;
    },

    async upsertWorld(record: WorldRecord): Promise<void> {
      await runner.insert(worlds, values.worldInsert(record), {
        target: worlds.id,
        set: values.worldUpdate(record),
      });
    },

    async deleteWorld(id: string): Promise<void> {
      await runner.delete(worlds, eq(worlds.id, id));
      await deleteUnreferencedWorldRevisions(id);
    },
    async saveWorldRevision(record) {
      const inserted = await runner.insertIgnoreReturningCount(
        revisions,
        values.worldRevisionInsert(record),
        revisions.id,
      );
      if (inserted) return;
      const existing = await runner.selectFirst<{
        worldId: string;
        contentDigest: string;
      }>(revisions, {
        columns: {
          worldId: revisions.worldId,
          contentDigest: revisions.contentDigest,
        },
        where: eq(revisions.id, record.id),
      });
      assertWorldRevisionIdentity(record, existing);
    },
    getWorldRevision(id) {
      return revisionWhere(eq(revisions.id, id));
    },
    getWorldRevisionByDigest(worldId, digest) {
      return revisionWhere(
        and(
          eq(revisions.worldId, worldId),
          eq(revisions.contentDigest, digest),
        )!,
      );
    },
    async listWorldRevisions(worldId) {
      const rows = await runner.select<WorldRevisionRow>(revisions, {
        where: eq(revisions.worldId, worldId),
        orderBy: [asc(revisions.createdAt), asc(byteOrder(revisions.id))],
      });
      return rows.map((row) => toWorldRevisionRecord(row, json));
    },
    async countWorldRevisionBindings(id) {
      const row = await runner.selectFirst<{ count: number | string }>(
        bindings,
        {
          columns: { count: sql`count(*)` },
          where: eq(bindings.worldRevisionId, id),
        },
      );
      return Number(row?.count ?? 0);
    },
    deleteUnreferencedWorldRevisions,
    async setSessionWorldBinding(record) {
      const row = values.worldBindingInsert(record);
      const { sessionId: _id, ...set } = row;
      await runner.insert(bindings, row, { target: bindings.sessionId, set });
    },
    async getSessionWorldBinding(id) {
      const row = await runner.selectFirst<WorldBindingRow>(bindings, {
        where: eq(bindings.sessionId, id),
      });
      return row ? toSessionWorldBinding(row, json) : null;
    },
    deleteSessionWorldBinding(id) {
      return runner.delete(bindings, eq(bindings.sessionId, id));
    },
    markSessionSeedCompleted(record) {
      return markSessionSeedsCompletedBatch([record]);
    },
    markSessionSeedsCompletedBatch,
    listSessionSeedCompletions(id) {
      return runner.select<SessionSeedCompletionRecord>(seeds, {
        where: eq(seeds.sessionId, id),
        orderBy: [seeds.pluginId, seeds.contract, seeds.namespace].map(
          (column) => asc(byteOrder(column)),
        ),
      });
    },
  };
}
