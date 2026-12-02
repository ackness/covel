import { compareText } from "@covel/shared";
import {
  applyPagination,
  applyWriteOrderPage,
  compareByteOrder,
  sortByCursorAsc,
  sortByWriteOrder,
} from "../common/pagination.js";
import { characterKey } from "../common/keys.js";
import type {
  MessageRecord,
  TurnMessageRecord,
  WriteOrderedPlayerInput,
  WriteOrderedTurnMessage,
} from "../types.js";
import { computeTurnMessageStats } from "../common/turn-message-stats.js";
import {
  adoptPlayerInputMessage,
  assertCommittedPlayerInput,
} from "../common/player-input-message.js";
import type { SessionSummaryRecord } from "../types.js";
import {
  settleFailedRuntimeResults,
  settleOperationRecords,
} from "../records/runtime-records.js";
import {
  appendUniqueRow,
  assertNewRowId,
  removeRowAt,
  replaceArrayContents,
} from "./collection-helpers.js";
import type { MemoryState, MemoryStoreMethods } from "./memory-types.js";
import {
  listAfterWriteSeq,
  nextSessionWrite,
  recordChange,
} from "./write-order.js";

/** The JS mirror of `turnMessageOrder` in `common/sql-session-journal-records.ts`. */
function sortTurnMessages(
  rows: readonly WriteOrderedTurnMessage[],
): TurnMessageRecord[] {
  return [...rows]
    .sort((a, b) => {
      if (a.createdAt !== b.createdAt)
        return a.createdAt < b.createdAt ? -1 : 1;
      if (a.order !== b.order) return a.order - b.order;
      return compareByteOrder(a.id, b.id);
    })
    .map(withoutWriteSeq);
}

/** Strip internal save-order numbering from a stored row before returning it. */
function withoutWriteSeq<T extends { readonly writeSeq: number }>(
  row: T,
): Omit<T, "writeSeq"> {
  const { writeSeq, ...record } = row;
  void writeSeq;
  return record;
}

export function createRuntimeMethods(state: MemoryState) {
  function insertMessage(record: MessageRecord): void {
    state.messagePositions.set(record.id, state.messages.length);
    state.messages.push({
      ...record,
      writeSeq: nextSessionWrite(state, record.sessionId),
    });
  }

  function appendWithWriteSeq<
    T extends { readonly id: string; readonly sessionId: string },
  >(
    rows: (T & { readonly writeSeq: number })[],
    record: T,
    label: string,
  ): void {
    const ids = assertNewRowId(rows, record.id, label);
    rows.push({
      ...record,
      writeSeq: nextSessionWrite(state, record.sessionId),
    });
    ids.add(record.id);
  }

  return {
    async saveTurnResult(record) {
      appendUniqueRow(state.turnResults, record, "Turn result");
    },

    async setTurnResultCommitStatus(
      sessionId,
      turnId,
      status,
      failedRuntimes = [],
      settledOperations = [],
    ) {
      for (let i = 0; i < state.turnResults.length; i += 1) {
        const row = state.turnResults[i]!;
        if (
          row.sessionId === sessionId &&
          row.turnId === turnId &&
          // A committed row is final; a late failure leaves it as it is.
          !(status === "failed" && row.commitStatus === "committed")
        ) {
          state.turnResults[i] = {
            ...row,
            commitStatus: status,
            runtimeResults: settleOperationRecords(
              settleFailedRuntimeResults(row.runtimeResults, failedRuntimes),
              settledOperations,
            ),
          };
        }
      }
    },

    async listTurnResults(sessionId, limit?) {
      const filtered = state.turnResults
        .filter((r) => r.sessionId === sessionId)
        .sort((a, b) => compareText(a.createdAt, b.createdAt));
      return limit !== undefined ? filtered.slice(0, limit) : filtered;
    },

    async queryTurnResults(sessionId, options) {
      const rows = sortByWriteOrder(
        state.turnResults.filter(
          (row) =>
            row.sessionId === sessionId &&
            !row.parentTurnId &&
            row.origin !== "recursive" &&
            (options.turnId === undefined || row.turnId === options.turnId) &&
            (options.since === undefined || row.createdAt >= options.since) &&
            (options.origins === undefined ||
              options.origins.includes(row.origin)) &&
            (options.commitStatus === undefined ||
              row.commitStatus === options.commitStatus),
        ),
      );
      if (options.newestFirst) rows.reverse();
      return options.limit === undefined ? rows : rows.slice(0, options.limit);
    },

    async saveToolCall(record) {
      appendUniqueRow(state.toolCalls, record, "Tool call");
    },

    async listToolCalls(sessionId, turnId?) {
      return sortByCursorAsc(
        state.toolCalls.filter(
          (r) =>
            r.sessionId === sessionId &&
            (turnId === undefined || r.turnId === turnId),
        ),
      );
    },

    async saveRuntimeOutput(record) {
      appendUniqueRow(state.runtimeOutputs, record, "Runtime output");
    },

    async getRuntimeOutput(sessionId, id) {
      return (
        state.runtimeOutputs.find(
          (r) => r.sessionId === sessionId && r.id === id,
        ) ?? null
      );
    },

    async listRuntimeOutputs(sessionId, filters) {
      let rows = state.runtimeOutputs.filter((r) => r.sessionId === sessionId);
      if (filters?.runtimeId) {
        rows = rows.filter((r) => r.runtimeId === filters.runtimeId);
      }
      if (filters?.pluginId) {
        rows = rows.filter((r) => r.pluginId === filters.pluginId);
      }
      if (filters?.sinceTimestamp) {
        rows = rows.filter((r) => r.timestamp >= filters.sinceTimestamp!);
      }
      // `id` tie-break mirrors the SQL backends so offset paging is stable.
      rows = [...rows].sort(
        (a, b) =>
          compareText(b.timestamp, a.timestamp) || compareByteOrder(b.id, a.id),
      );
      const offset = filters?.offset ?? 0;
      if (offset > 0 || filters?.limit !== undefined) {
        rows = rows.slice(
          offset,
          filters?.limit === undefined ? undefined : offset + filters.limit,
        );
      }
      return rows;
    },

    async saveInteractionRecord(record) {
      appendWithWriteSeq(
        state.interactionRecords,
        record,
        "Interaction record",
      );
    },

    async listInteractionRecords(sessionId, filters) {
      let rows = state.interactionRecords.filter(
        (r) => r.sessionId === sessionId,
      );
      if (filters?.type) {
        rows = rows.filter((r) => r.type === filters.type);
      }
      if (filters?.source) {
        rows = rows.filter((r) => r.source === filters.source);
      }
      if (filters?.targetPluginId) {
        rows = rows.filter((r) => r.targetPluginId === filters.targetPluginId);
      }
      rows = [...rows].sort(
        (a, b) =>
          compareText(b.timestamp, a.timestamp) || compareByteOrder(b.id, a.id),
      );
      if (filters?.limit !== undefined) {
        rows = rows.slice(0, filters.limit);
      }
      return rows.map(withoutWriteSeq);
    },

    async listInteractionRecordsAfter(sessionId, after, limit) {
      return listAfterWriteSeq(
        state.interactionRecords,
        sessionId,
        after,
        limit,
      );
    },

    async saveEvent(record) {
      appendUniqueRow(state.events, record, "Event");
    },

    async listEvents(sessionId, options?) {
      let filtered = state.events.filter((r) => r.sessionId === sessionId);
      if (options?.topic !== undefined) {
        filtered = filtered.filter((r) => r.topic === options.topic);
      }
      filtered = sortByCursorAsc(filtered);
      if (options?.limit !== undefined) {
        filtered = filtered.slice(0, options.limit);
      }
      return filtered;
    },

    async deleteEventsBefore(sessionId, before) {
      replaceArrayContents(
        state.events,
        state.events.filter(
          (row) => row.sessionId !== sessionId || row.createdAt >= before,
        ),
      );
    },

    async getEventById(sessionId, id) {
      return (
        state.events.find((r) => r.sessionId === sessionId && r.id === id) ??
        null
      );
    },

    async addMessage(record) {
      // Match the SQL messages table's global primary key: INSERT, not adopt.
      if (state.messagePositions.has(record.id)) {
        throw new Error(`Message already exists: ${record.id}`);
      }
      insertMessage(record);
    },

    async commitPlayerInputMessage(record) {
      assertCommittedPlayerInput(record);
      const index = state.messagePositions.get(record.id);
      if (index === undefined) {
        insertMessage(record);
      } else {
        // Adoption keeps the stored writeSeq and replaces the row object.
        const existing = state.messages[index]!;
        const adopted = adoptPlayerInputMessage(existing, record);
        if (adopted !== existing) {
          state.messages[index] = { ...adopted, writeSeq: existing.writeSeq };
        }
      }
    },

    async listMessages(sessionId, pagination?) {
      const sorted = sortByWriteOrder(
        state.messages.filter((r) => r.sessionId === sessionId),
      );
      return applyPagination(sorted, pagination).map(withoutWriteSeq);
    },

    async listMessagesPage(sessionId, opts) {
      const sorted = sortByWriteOrder(
        state.messages.filter((r) => r.sessionId === sessionId),
      );
      return applyWriteOrderPage(sorted, opts).map(withoutWriteSeq);
    },

    async getMessage(sessionId, id) {
      const index = state.messagePositions.get(id);
      const record = index === undefined ? undefined : state.messages[index];
      return record?.sessionId === sessionId ? withoutWriteSeq(record) : null;
    },

    async listExistingMessageIds(sessionId, ids) {
      return [...new Set(ids)].filter((id) => {
        const index = state.messagePositions.get(id);
        return (
          index !== undefined && state.messages[index]?.sessionId === sessionId
        );
      });
    },

    async listMessagesAfter(sessionId, after, limit) {
      return listAfterWriteSeq(state.messages, sessionId, after, limit);
    },

    async getCharacterSchema(sessionId) {
      return state.characterSchemas.get(sessionId) ?? null;
    },

    async upsertCharacterSchema(record) {
      state.characterSchemas.set(record.sessionId, record);
    },

    async upsertCharacter(record) {
      state.characters.set(characterKey(record.sessionId, record.id), {
        ...record,
        fields: record.fields ?? undefined,
      });
      recordChange(state, record.sessionId, {
        kind: "character",
        id: record.id,
      });
    },

    async getCharacter(sessionId, id) {
      return state.characters.get(characterKey(sessionId, id)) ?? null;
    },

    async listCharacters(sessionId) {
      // An author writes a character ID, so it is compared as the SQL
      // backends compare it, byte by byte.
      return [...state.characters.values()]
        .filter((r) => r.sessionId === sessionId)
        .sort((a, b) => {
          if (a.createdAt !== b.createdAt)
            return a.createdAt < b.createdAt ? -1 : 1;
          return compareByteOrder(a.id, b.id);
        });
    },

    async deleteCharacter(sessionId, id) {
      if (state.characters.delete(characterKey(sessionId, id)))
        recordChange(state, sessionId, { kind: "character", id });
    },

    async addTraceEvent(record) {
      appendUniqueRow(state.traceEvents, record, "Trace event");
    },

    async listTraceEvents(sessionId, pagination?) {
      // Sort by createdAt to match the SQL backends; the append order is
      // usually chronological but resume/replay/backfill can insert out of
      // order, and paging must return a stable time window.
      const sorted = sortByWriteOrder(
        state.traceEvents.filter((r) => r.sessionId === sessionId),
      );
      return applyPagination(sorted, pagination);
    },

    async getTraceEventById(sessionId, id) {
      return (
        state.traceEvents.find(
          (row) => row.sessionId === sessionId && row.id === id,
        ) ?? null
      );
    },

    async queryTraceEvents(sessionId, options) {
      const rows = sortByWriteOrder(
        state.traceEvents.filter(
          (row) =>
            row.sessionId === sessionId &&
            (options.turnId === undefined || row.turnId === options.turnId) &&
            (options.types === undefined || options.types.includes(row.type)) &&
            !options.excludeTypes?.includes(row.type),
        ),
      );
      if (options.newestFirst) rows.reverse();
      return options.limit === undefined ? rows : rows.slice(0, options.limit);
    },

    async deleteTraceEventsBefore(sessionId, before) {
      replaceArrayContents(
        state.traceEvents,
        state.traceEvents.filter(
          (r) => r.sessionId !== sessionId || r.createdAt >= before,
        ),
      );
    },

    async listTraceEventsPage(sessionId, opts) {
      const sorted = sortByWriteOrder(
        state.traceEvents.filter((r) => r.sessionId === sessionId),
      );
      return applyWriteOrderPage(sorted, opts);
    },

    async appendTurnMessage(record) {
      appendWithWriteSeq(state.turnMessages, record, "Turn message");
    },

    async listTurnMessages(sessionId, options?) {
      const filtered = sortTurnMessages(
        state.turnMessages.filter(
          (r) =>
            r.sessionId === sessionId &&
            (options?.turnId === undefined || r.turnId === options.turnId),
        ),
      );
      return applyPagination(filtered, options);
    },

    async listUncompactedTurnMessages(sessionId, limit) {
      return sortTurnMessages(
        state.turnMessages.filter(
          (r) => r.sessionId === sessionId && r.compactedAtTurnId == null,
        ),
      ).slice(0, limit);
    },

    async getTurnMessageStats(sessionId) {
      return computeTurnMessageStats(
        state.turnMessages.filter((r) => r.sessionId === sessionId),
      );
    },

    async listTurnMessagesAfter(sessionId, after, limit) {
      return listAfterWriteSeq(state.turnMessages, sessionId, after, limit);
    },

    async listRecentTurnMessages(sessionId, limit) {
      if (limit <= 0) return [];
      const sorted = sortTurnMessages(
        state.turnMessages.filter((r) => r.sessionId === sessionId),
      );
      return sorted.slice(-limit);
    },

    async listCompactedTurnMessageTags(sessionId) {
      return sortTurnMessages(
        state.turnMessages.filter((r) => r.sessionId === sessionId),
      ).flatMap((r) =>
        r.compactedAtTurnId == null
          ? []
          : [{ id: r.id, summaryId: r.compactedAtTurnId }],
      );
    },

    async savePlayerInput(record) {
      appendWithWriteSeq(state.playerInputs, record, "Player input");
    },

    async deletePlayerInputs(sessionId, ids) {
      if (!ids.length) return;
      const removed = new Set(ids);
      for (let index = state.playerInputs.length - 1; index >= 0; index -= 1) {
        const row = state.playerInputs[index]!;
        if (row.sessionId === sessionId && removed.has(row.id)) {
          removeRowAt(state.playerInputs, index);
        }
      }
    },

    async getLatestPlayerInput(sessionId) {
      let newest: WriteOrderedPlayerInput | undefined;
      for (const row of state.playerInputs) {
        if (row.sessionId !== sessionId) continue;
        if (
          !newest ||
          row.createdAt > newest.createdAt ||
          (row.createdAt === newest.createdAt &&
            compareByteOrder(row.id, newest.id) > 0)
        )
          newest = row;
      }
      return newest ? withoutWriteSeq(newest) : null;
    },

    async listPlayerInputs(sessionId) {
      return sortByCursorAsc(
        state.playerInputs.filter((r) => r.sessionId === sessionId),
      ).map(withoutWriteSeq);
    },

    async listPlayerInputsAfter(sessionId, after, limit) {
      return listAfterWriteSeq(state.playerInputs, sessionId, after, limit);
    },

    async saveSessionSummary(record: SessionSummaryRecord): Promise<void> {
      appendUniqueRow(state.sessionSummaries, record, "Session summary");
    },

    async listSessionSummaries(
      sessionId: string,
    ): Promise<readonly SessionSummaryRecord[]> {
      return sortByCursorAsc(
        state.sessionSummaries.filter((r) => r.sessionId === sessionId),
      );
    },

    async deleteSessionSummaries(
      sessionId: string,
      summaryIds?: readonly string[],
    ): Promise<void> {
      const selected = summaryIds ? new Set(summaryIds) : undefined;
      for (let i = state.sessionSummaries.length - 1; i >= 0; i -= 1) {
        const summary = state.sessionSummaries[i]!;
        if (
          summary.sessionId === sessionId &&
          (!selected || selected.has(summary.id))
        ) {
          removeRowAt(state.sessionSummaries, i);
        }
      }
    },

    async tagTurnMessagesCompacted(
      sessionId: string,
      messageIds: readonly string[],
      summaryId: string,
    ): Promise<void> {
      const idSet = new Set(messageIds);
      for (let i = 0; i < state.turnMessages.length; i += 1) {
        const msg = state.turnMessages[i]!;
        if (msg.sessionId === sessionId && idSet.has(msg.id)) {
          state.turnMessages[i] = { ...msg, compactedAtTurnId: summaryId };
        }
      }
    },

    async retagCompactedTurnMessages(
      sessionId: string,
      summaryId: string,
      sourceSummaryIds?: readonly string[],
    ): Promise<void> {
      const selected = sourceSummaryIds ? new Set(sourceSummaryIds) : undefined;
      for (let i = 0; i < state.turnMessages.length; i += 1) {
        const msg = state.turnMessages[i]!;
        if (
          msg.sessionId === sessionId &&
          msg.compactedAtTurnId != null &&
          (!selected || selected.has(msg.compactedAtTurnId))
        ) {
          state.turnMessages[i] = { ...msg, compactedAtTurnId: summaryId };
        }
      }
    },
  } satisfies MemoryStoreMethods;
}
