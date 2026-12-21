/**
 * SQLite {@link SqlRunner} adapter (`node:sqlite` + Drizzle).
 *
 * The ONLY place in the SQLite backend that bridges the dialect-agnostic shared
 * query layer to the concrete `node:sqlite` driver. `node:sqlite` is fully
 * synchronous, so each terminal (`.all()/.get()/.run()`) is wrapped in
 * `Promise.resolve(...)` to satisfy the async {@link SqlRunner} contract — a
 * wrap that keeps driver calls synchronous. The loose
 * `Table` handle is cast up to `SQLiteTable` for the driver; these casts are the
 * dialect-bridging gateway (analogous to `sqliteJsonReader`/`sqliteJsonWriter`)
 * and are sound — the shared modules only ever pass real SQLite schema tables.
 *
 * Batch upserts use a synchronous `db.transaction(...)` body (a synchronous
 * connection cannot await inside a transaction), preserving the atomic batch loops.
 */

import { sql, type SQL, type Table } from "drizzle-orm";
import type {
  IndexColumn,
  SelectedFields,
  SQLiteTable,
} from "drizzle-orm/sqlite-core";

import type {
  ConflictClause,
  ConflictTarget,
  SelectOpts,
  SqlRunner,
  UpsertRow,
} from "../common/sql-runner.js";
import type { SqliteDb } from "./sqlite-types.js";
import { nextWriteOrderSeq } from "../common/cursor.js";

/** SQLite-cast a loose conflict clause to the driver's onConflict config. */
function sqliteConflictConfig(conflict: ConflictClause): {
  target: IndexColumn | IndexColumn[];
  set: Record<string, unknown>;
  setWhere?: SQL;
} {
  return {
    target: conflict.target as IndexColumn | IndexColumn[],
    set: conflict.set,
    setWhere: conflict.setWhere,
  };
}

export function createSqliteSqlRunner(db: SqliteDb): SqlRunner {
  return {
    select<Row>(table: Table, opts?: SelectOpts): Promise<Row[]> {
      let query = (
        opts?.columns
          ? db.select(opts.columns as unknown as SelectedFields)
          : db.select()
      )
        .from(table as SQLiteTable)
        .$dynamic();
      if (opts?.where) query = query.where(opts.where);
      if (opts?.groupBy && opts.groupBy.length > 0) {
        query = query.groupBy(...(opts.groupBy as SQL[]));
      }
      if (opts?.orderBy && opts.orderBy.length > 0) {
        query = query.orderBy(...opts.orderBy);
      }
      if (opts?.limit !== undefined) query = query.limit(opts.limit);
      if (opts?.offset) query = query.offset(opts.offset);
      return Promise.resolve(query.all() as unknown as Row[]);
    },

    async selectFirst<Row>(
      table: Table,
      opts?: SelectOpts,
    ): Promise<Row | undefined> {
      const rows = await this.select<Row>(table, { ...opts, limit: 1 });
      return rows[0];
    },

    insert(
      table: Table,
      values: Record<string, unknown>,
      conflict?: ConflictClause,
    ): Promise<void> {
      const stmt = db.insert(table as SQLiteTable).values(values);
      if (conflict) {
        const result = stmt
          .onConflictDoUpdate(sqliteConflictConfig(conflict))
          .run();
        if (result.changes === 0 && conflict.errorOnSkipped)
          throw conflict.errorOnSkipped;
      } else {
        stmt.run();
      }
      return Promise.resolve();
    },

    insertIgnoreReturningCount(
      table: Table,
      values: Record<string, unknown>,
      target?: ConflictTarget,
    ): Promise<number> {
      const stmt = db.insert(table as SQLiteTable).values(values);
      const result = (
        target
          ? stmt.onConflictDoNothing({
              target: target as IndexColumn | IndexColumn[],
            })
          : stmt.onConflictDoNothing()
      ).run();
      return Promise.resolve(result.changes);
    },

    insertManyAtomic(table: Table, rows: readonly UpsertRow[]): Promise<void> {
      if (rows.length === 0) return Promise.resolve();
      // Transactions are synchronous and run on the single connection; the
      // callback executes immediately, as a savepoint inside an open one.
      db.transaction((tx) => {
        for (const row of rows) {
          const stmt = tx.insert(table as SQLiteTable).values(row.values);
          if (row.conflict === "ignore") {
            stmt.onConflictDoNothing().run();
          } else if (row.conflict) {
            const result = stmt
              .onConflictDoUpdate(sqliteConflictConfig(row.conflict))
              .run();
            if (result.changes === 0 && row.conflict.errorOnSkipped)
              throw row.conflict.errorOnSkipped;
          } else {
            stmt.run();
          }
        }
      });
      return Promise.resolve();
    },

    update(
      table: Table,
      set: Record<string, unknown>,
      where?: SQL,
    ): Promise<void> {
      const stmt = db.update(table as SQLiteTable).set(set);
      if (where) {
        stmt.where(where).run();
      } else {
        stmt.run();
      }
      return Promise.resolve();
    },

    updateReturningCount(
      table: Table,
      set: Record<string, unknown>,
      where?: SQL,
    ): Promise<number> {
      const stmt = db.update(table as SQLiteTable).set(set);
      const result = where ? stmt.where(where).run() : stmt.run();
      return Promise.resolve(result.changes);
    },

    delete(table: Table, where?: SQL): Promise<void> {
      const stmt = db.delete(table as SQLiteTable);
      if (where) {
        stmt.where(where).run();
      } else {
        stmt.run();
      }
      return Promise.resolve();
    },

    deleteReturningCount(table: Table, where: SQL): Promise<number> {
      const result = db
        .delete(table as SQLiteTable)
        .where(where)
        .run();
      return Promise.resolve(result.changes);
    },

    // SQLite text columns use the BINARY collation.
    nextWriteOrderSeq,
    byteOrder: (column) => sql`${column}`,
    mergeJsonObject: () => undefined,
  };
}
