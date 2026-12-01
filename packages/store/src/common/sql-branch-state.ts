import { isControlPlanePluginDataNamespace } from "@covel/shared";
import { and, eq, inArray, type Column, type Table } from "drizzle-orm";
import type {
  ReplaceSessionBranchStateInput,
  StoreTransaction,
} from "../types.js";
import {
  branchSessionPatch,
  restoreTurnMessage,
} from "../records/branch-session-state.js";
import type { InsertValueBuilders } from "./insert-values.js";
import type { SqlRunner } from "./sql-runner.js";

type SessionTable = Table & { readonly sessionId: Column };

interface BranchStateTables {
  readonly characterSchemas: SessionTable;
  readonly characters: SessionTable;
  readonly pluginData: SessionTable & { readonly namespace: Column };
  readonly lorebookEntries: SessionTable;
  readonly runtimeExports: SessionTable;
  readonly suspensions: SessionTable;
  readonly sessionSummaries: SessionTable;
  readonly messages: SessionTable;
  readonly turnMessages: SessionTable;
  readonly playerInputs: SessionTable;
  readonly interactionRecords: SessionTable;
}

/** Replace branch rows under the caller’s SQL transaction and session row lock. */
export async function replaceSqlBranchState(
  runner: SqlRunner,
  tables: BranchStateTables,
  values: InsertValueBuilders,
  store: Pick<
    StoreTransaction,
    "updateSession" | "addMessage" | "getSessionWriteSeq"
  >,
  sessionId: string,
  input: ReplaceSessionBranchStateInput,
): Promise<{ readonly writeSeq: number }> {
  await store.updateSession(sessionId, branchSessionPatch(input));

  function insertRows<T extends { readonly sessionId: string }>(
    table: SessionTable,
    rows: readonly T[],
    build: (row: T) => Record<string, unknown>,
  ): Promise<void> {
    // Bind parameters per row to support empty batches and long histories.
    return runner.insertManyAtomic(
      table,
      rows.map((row) => ({ values: build({ ...row, sessionId }) })),
    );
  }

  async function replaceRows<T extends { readonly sessionId: string }>(
    table: SessionTable,
    rows: readonly T[],
    build: (row: T) => Record<string, unknown>,
  ): Promise<void> {
    await runner.delete(table, eq(table.sessionId, sessionId));
    await insertRows(table, rows, build);
  }

  await replaceRows(
    tables.characterSchemas,
    input.characterSchema ? [input.characterSchema] : [],
    values.characterSchemaInsert,
  );
  await replaceRows(
    tables.characters,
    input.characters,
    values.characterInsert,
  );

  const { pluginData } = tables;
  const namespaces = await runner.select<{ namespace: string }>(pluginData, {
    columns: { namespace: pluginData.namespace },
    groupBy: [pluginData.namespace],
    where: eq(pluginData.sessionId, sessionId),
  });
  const projectedNamespaces = namespaces
    .map(({ namespace }) => namespace)
    .filter((namespace) => !isControlPlanePluginDataNamespace(namespace));
  for (let start = 0; start < projectedNamespaces.length; start += 500) {
    await runner.delete(
      pluginData,
      and(
        eq(pluginData.sessionId, sessionId),
        inArray(
          pluginData.namespace,
          projectedNamespaces.slice(start, start + 500),
        ),
      ),
    );
  }
  await insertRows(
    pluginData,
    input.pluginData.filter(
      (row) => !isControlPlanePluginDataNamespace(row.namespace),
    ),
    values.pluginDataInsert,
  );

  await replaceRows(
    tables.lorebookEntries,
    input.lorebookEntries,
    values.lorebookEntryInsert,
  );
  await replaceRows(
    tables.runtimeExports,
    input.runtimeExports,
    values.runtimeExportInsert,
  );
  await replaceRows(
    tables.suspensions,
    input.suspensions,
    values.suspensionInsert,
  );
  await replaceRows(
    tables.sessionSummaries,
    input.sessionSummaries,
    values.sessionSummaryInsert,
  );

  // Use the normal message write path to preserve order at equal timestamps.
  await runner.delete(
    tables.messages,
    eq(tables.messages.sessionId, sessionId),
  );
  for (const row of input.messages)
    await store.addMessage({ ...row, sessionId });

  await replaceRows(tables.turnMessages, input.turnMessages, (row) =>
    values.turnMessageInsert(
      restoreTurnMessage(row, input.compactedMessageSummaryIds),
    ),
  );
  await replaceRows(
    tables.playerInputs,
    input.playerInputs,
    values.playerInputInsert,
  );
  await replaceRows(
    tables.interactionRecords,
    input.interactionRecords,
    values.interactionRecordInsert,
  );

  const writeSeq = await store.getSessionWriteSeq(sessionId);
  await store.updateSession(sessionId, { branchWriteWatermark: writeSeq });
  return { writeSeq };
}
