import type { LorebookOwner } from "@covel/shared";
import { lorebookOwnerKey } from "../common/lorebook-owner.js";
import { lorebookEntryKey } from "../common/keys.js";
import { compareByteOrder } from "../common/pagination.js";
import type { LorebookEntryRecord } from "../types.js";
import type { MemoryState, MemoryStoreMethods } from "./memory-types.js";
import { recordChange } from "./write-order.js";

export function createLorebookMethods(state: MemoryState) {
  return {
    async upsertLorebookEntries(
      records: readonly LorebookEntryRecord[],
    ): Promise<void> {
      for (const record of records) {
        const key = lorebookEntryKey(record.sessionId, record.owner, record.id);
        // Like the SQL update: an entry keeps its creation time.
        const existing = state.lorebookEntries.get(key);
        state.lorebookEntries.set(
          key,
          existing ? { ...record, createdAt: existing.createdAt } : record,
        );
        recordChange(state, record.sessionId, {
          kind: "lorebook",
          owner: record.owner,
          id: record.id,
        });
      }
    },

    async listSessionLorebookEntries(
      sessionId: string,
    ): Promise<readonly LorebookEntryRecord[]> {
      const out = Array.from(state.lorebookEntries.values()).filter(
        (r) => r.sessionId === sessionId,
      );
      out.sort((a, b) => {
        if (a.insertionOrder !== b.insertionOrder) {
          return a.insertionOrder - b.insertionOrder;
        }
        // Byte by byte, as the SQL backends order the two columns.
        return (
          compareByteOrder(a.id, b.id) ||
          compareByteOrder(lorebookOwnerKey(a.owner), lorebookOwnerKey(b.owner))
        );
      });
      return out;
    },

    async getLorebookEntry(
      sessionId: string,
      owner: LorebookOwner,
      id: string,
    ) {
      return (
        state.lorebookEntries.get(lorebookEntryKey(sessionId, owner, id)) ??
        null
      );
    },

    async deleteLorebookEntry(
      sessionId: string,
      owner: LorebookOwner,
      id: string,
    ): Promise<void> {
      if (state.lorebookEntries.delete(lorebookEntryKey(sessionId, owner, id)))
        recordChange(state, sessionId, { kind: "lorebook", owner, id });
    },
  } satisfies MemoryStoreMethods;
}
