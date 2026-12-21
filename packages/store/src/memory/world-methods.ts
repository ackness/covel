import { assertWorldRevisionIdentity } from "../records/world-records.js";
import { compareByteOrder } from "../common/pagination.js";
import {
  normalizeWorldRecord,
  type SessionSeedCompletionRecord,
} from "../types.js";
import type { MemoryState, MemoryStoreMethods } from "./memory-types.js";

export function createWorldMethods(state: MemoryState): MemoryStoreMethods {
  const {
    worldRevisions: revisions,
    sessionWorldBindings: bindings,
    sessionSeedCompletions: seeds,
  } = state;
  function deleteUnreferencedWorldRevisions(
    worldId: string,
    keep: readonly string[] = [],
  ) {
    const retained = new Set(keep);
    for (const binding of bindings.values())
      retained.add(binding.worldRevisionId);
    const before = revisions.size;
    for (const [id, revision] of revisions)
      if (revision.worldId === worldId && !retained.has(id))
        revisions.delete(id);
    return before - revisions.size;
  }
  function markSessionSeedCompleted(record: SessionSeedCompletionRecord) {
    const key = JSON.stringify([
      record.sessionId,
      record.pluginId,
      record.contract,
      record.namespace,
    ]);
    if (!seeds.has(key)) seeds.set(key, record);
  }
  function byDigest(worldId: string, digest: string) {
    return (
      [...revisions.values()].find(
        (r) => r.worldId === worldId && r.contentDigest === digest,
      ) ?? null
    );
  }
  return {
    async listWorlds() {
      return [...state.worlds.values()].map(normalizeWorldRecord);
    },

    async getWorld(id) {
      const world = state.worlds.get(id);
      return world ? normalizeWorldRecord(world) : null;
    },

    async createWorld(record) {
      if (state.worlds.has(record.id)) return false;
      state.worlds.set(record.id, normalizeWorldRecord(record));
      return true;
    },

    async upsertWorld(record) {
      // Like the SQL update: a world keeps its creation time.
      const existing = state.worlds.get(record.id);
      state.worlds.set(
        record.id,
        normalizeWorldRecord(
          existing ? { ...record, createdAt: existing.createdAt } : record,
        ),
      );
    },

    async deleteWorld(id) {
      state.worlds.delete(id);
      deleteUnreferencedWorldRevisions(id);
    },
    async saveWorldRevision(record) {
      const existing = revisions.get(record.id);
      if (existing) return assertWorldRevisionIdentity(record, existing);
      if (byDigest(record.worldId, record.contentDigest))
        throw new Error("Duplicate world revision digest");
      revisions.set(record.id, record);
    },
    async getWorldRevision(id) {
      return revisions.get(id) ?? null;
    },
    async getWorldRevisionByDigest(worldId, digest) {
      return byDigest(worldId, digest);
    },
    async listWorldRevisions(worldId) {
      return [...revisions.values()]
        .filter((r) => r.worldId === worldId)
        .sort(
          (a, b) =>
            compareByteOrder(a.createdAt, b.createdAt) ||
            compareByteOrder(a.id, b.id),
        );
    },
    async countWorldRevisionBindings(id) {
      return [...bindings.values()].filter((b) => b.worldRevisionId === id)
        .length;
    },
    async deleteUnreferencedWorldRevisions(worldId, keep) {
      return deleteUnreferencedWorldRevisions(worldId, keep);
    },
    async setSessionWorldBinding(record) {
      bindings.set(record.sessionId, record);
    },
    async getSessionWorldBinding(id) {
      return bindings.get(id) ?? null;
    },
    async deleteSessionWorldBinding(id) {
      bindings.delete(id);
    },
    async markSessionSeedCompleted(record) {
      markSessionSeedCompleted(record);
    },
    async markSessionSeedsCompletedBatch(records) {
      for (const record of records) markSessionSeedCompleted(record);
    },
    async listSessionSeedCompletions(id) {
      return [...seeds.values()]
        .filter((r) => r.sessionId === id)
        .sort(
          (a, b) =>
            compareByteOrder(a.pluginId, b.pluginId) ||
            compareByteOrder(a.contract, b.contract) ||
            compareByteOrder(a.namespace, b.namespace),
        );
    },
  };
}
