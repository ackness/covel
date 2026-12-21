/**
 * PostgreSQL {@link SqlRunner} adapter (postgres.js + Drizzle).
 *
 * The ONLY place in the PG backend that bridges the dialect-agnostic shared
 * query layer to the concrete `postgres.js` driver: it awaits each query and
 * casts the loose `Table` handle up to `PgTable` for the driver. These casts are
 * the dialect-bridging gateway (analogous to `pgJsonReader`/`pgJsonWriter`) and
 * are sound — the shared modules only ever pass real PG schema tables. The
 * structural `Row` types come from `common/mappers/*` and match each table's
 * `$inferSelect` shape, so the row assertions never lose real information.
 */

import { sql, type SQL, type Table } from "drizzle-orm";
import type { IndexColumn, PgTable, SelectedFields } from "drizzle-orm/pg-core";

import type {
  ConflictClause,
  ConflictTarget,
  SelectOpts,
  SqlRunner,
  UpsertRow,
} from "../common/sql-runner.js";
import type { PgDb } from "./pg-db.js";

/** PG-cast a loose conflict clause to the driver's `onConflictDoUpdate` config. */
function pgConflictConfig(conflict: ConflictClause): {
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

export function createPgSqlRunner(getDb: () => PgDb): SqlRunner {
  return {
    async select<Row>(table: Table, opts?: SelectOpts): Promise<Row[]> {
      const db = getDb();
      let query = (
        opts?.columns
          ? db.select(opts.columns as unknown as SelectedFields)
          : db.select()
      )
        .from(table as PgTable)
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
      const rows = await query;
      return rows as unknown as Row[];
    },

    async selectFirst<Row>(
      table: Table,
      opts?: SelectOpts,
    ): Promise<Row | undefined> {
      const rows = await this.select<Row>(table, { ...opts, limit: 1 });
      return rows[0];
    },

    async insert(
      table: Table,
      values: Record<string, unknown>,
      conflict?: ConflictClause,
    ): Promise<void> {
      const stmt = getDb()
        .insert(table as PgTable)
        .values(values);
      if (conflict) {
        const upsert = stmt.onConflictDoUpdate(pgConflictConfig(conflict));
        if (conflict.errorOnSkipped) {
          const rows = await upsert.returning({ applied: sql<number>`1` });
          if (rows.length === 0) throw conflict.errorOnSkipped;
        } else {
          await upsert;
        }
      } else {
        await stmt;
      }
    },

    async insertIgnoreReturningCount(
      table: Table,
      values: Record<string, unknown>,
      target?: ConflictTarget,
    ): Promise<number> {
      const stmt = getDb()
        .insert(table as PgTable)
        .values(values);
      const rows = await (
        target
          ? stmt.onConflictDoNothing({
              target: target as IndexColumn | IndexColumn[],
            })
          : stmt.onConflictDoNothing()
      ).returning();
      return rows.length;
    },

    async insertManyAtomic(
      table: Table,
      rows: readonly UpsertRow[],
    ): Promise<void> {
      if (rows.length === 0) return;
      await getDb().transaction(async (tx) => {
        for (const row of rows) {
          const stmt = tx.insert(table as PgTable).values(row.values);
          if (row.conflict === "ignore") {
            await stmt.onConflictDoNothing();
          } else if (row.conflict) {
            const upsert = stmt.onConflictDoUpdate(
              pgConflictConfig(row.conflict),
            );
            if (row.conflict.errorOnSkipped) {
              const affected = await upsert.returning({
                applied: sql<number>`1`,
              });
              if (affected.length === 0) throw row.conflict.errorOnSkipped;
            } else {
              await upsert;
            }
          } else {
            await stmt;
          }
        }
      });
    },

    async update(
      table: Table,
      set: Record<string, unknown>,
      where?: SQL,
    ): Promise<void> {
      const stmt = getDb()
        .update(table as PgTable)
        .set(set);
      await (where ? stmt.where(where) : stmt);
    },

    async updateReturningCount(
      table: Table,
      set: Record<string, unknown>,
      where?: SQL,
    ): Promise<number> {
      const stmt = getDb()
        .update(table as PgTable)
        .set(set);
      const rows = await (where ? stmt.where(where) : stmt).returning();
      return rows.length;
    },

    async delete(table: Table, where?: SQL): Promise<void> {
      const stmt = getDb().delete(table as PgTable);
      await (where ? stmt.where(where) : stmt);
    },

    async deleteReturningCount(table: Table, where: SQL): Promise<number> {
      const rows = await getDb()
        .delete(table as PgTable)
        .where(where)
        .returning({ deleted: sql<number>`1` });
      return rows.length;
    },

    // The bigserial default allocates atomically across connections. MAX+1 in
    // an INSERT subquery gives simultaneous writers the same snapshot value.
    nextWriteOrderSeq: () => undefined,
    byteOrder: (column) => sql`${column} collate "C"`,
    mergeJsonObject: (column, set, remove) => {
      const kept = sql.join(
        [
          sql`coalesce(${column}, '{}'::jsonb)`,
          ...remove.map((key) => sql`${key}::text`),
        ],
        sql` - `,
      );
      return sql`nullif((${kept}) || ${JSON.stringify(set)}::jsonb, '{}'::jsonb)`;
    },
  };
}
