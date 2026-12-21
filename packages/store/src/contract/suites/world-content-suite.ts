import { describe, expect, it } from "vitest";
import {
  exportSessionCheckpoint,
  replaceSessionFromCheckpoint,
} from "../../browser-sync/session-checkpoint.js";
import type { DataStore } from "../../types.js";
import {
  makeWorld,
  makeWorldRevision,
  makeWorldBinding,
  makeSeedCompletion,
  makeSession,
  ts,
} from "../test-fixtures.js";

export function registerWorldContentSuite(getStore: () => DataStore) {
  describe("world content revisions", () => {
    it("preserves the first payload on replay and rejects identity conflicts", async () => {
      const store = getStore();
      const original = makeWorldRevision();
      await store.saveWorldRevision(original);
      await store.saveWorldRevision({
        ...original,
        publicContent: { ...original.publicContent, lore: "rewrite" },
      });
      expect(await store.getWorldRevision(original.id)).toEqual(original);
      expect(
        await store.getWorldRevisionByDigest(
          original.worldId,
          original.contentDigest,
        ),
      ).toEqual(original);
      for (const change of [
        { worldId: "different" },
        { contentDigest: "different" },
      ])
        await expect(
          store.saveWorldRevision({ ...original, ...change }),
        ).rejects.toThrow(/immutable/);
      await expect(
        store.saveWorldRevision({ ...original, id: "duplicate" }),
      ).rejects.toThrow();
      const other = { ...original, worldId: "different", id: "other" };
      await store.saveWorldRevision(other);
      expect(
        await store.getWorldRevisionByDigest(
          "different",
          original.contentDigest,
        ),
      ).toEqual(other);
      expect(await store.listWorldRevisions(original.worldId)).toEqual([
        original,
      ]);
    });

    it("collects unbound revisions by world, keeping explicit exceptions and live bindings after deleting the world", async () => {
      const store = getStore();
      const r = makeWorldRevision();
      const next = makeWorldRevision({
        id: "rev-2",
        contentDigest: "digest-2",
        createdAt: ts(1),
      });
      const other = makeWorldRevision({ id: "other", worldId: "other" });
      for (const revision of [next, r, other])
        await store.saveWorldRevision(revision);
      const world = makeWorld({ id: r.worldId, currentRevisionId: r.id });
      await store.createWorld(world);
      expect((await store.getWorld(world.id))?.currentRevisionId).toBe(r.id);
      await store.upsertWorld({ ...world, currentRevisionId: next.id });
      expect((await store.listWorlds())[0]?.currentRevisionId).toBe(next.id);
      expect(await store.listWorldRevisions(world.id)).toEqual([r, next]);
      const binding = makeWorldBinding({
        dimensionProviderPluginId: "provider",
        loreOverride: "Test",
      });
      for (const sessionId of [binding.sessionId, "second"]) {
        await store.createSession(makeSession({ id: sessionId }));
        await store.setSessionWorldBinding({ ...binding, sessionId });
      }
      expect(await store.getSessionWorldBinding(binding.sessionId)).toEqual(
        binding,
      );
      await store.setSessionWorldBinding({
        ...binding,
        loreOverride: undefined,
      });
      expect(
        (await store.getSessionWorldBinding(binding.sessionId))?.loreOverride,
      ).toBeUndefined();
      expect(await store.countWorldRevisionBindings(r.id)).toBe(2);
      expect(
        await store.deleteUnreferencedWorldRevisions(world.id, [next.id]),
      ).toBe(0);
      await store.deleteWorld(world.id);
      expect(await store.getWorld(world.id)).toBeNull();
      expect(await store.getWorldRevision(next.id)).toBeNull();
      expect(await store.getWorldRevision(r.id)).toEqual(r);
      await store.deleteSessionWorldBinding("second");
      expect(await store.countWorldRevisionBindings(r.id)).toBe(1);
      await store.deleteSession(binding.sessionId);
      expect(await store.getSessionWorldBinding(binding.sessionId)).toBeNull();
      expect(await store.countWorldRevisionBindings(r.id)).toBe(0);
      expect(await store.deleteUnreferencedWorldRevisions(world.id)).toBe(1);
      expect(await store.listWorldRevisions(world.id)).toEqual([]);
      expect(await store.getWorldRevision(other.id)).toEqual(other);
    });

    it("keeps the first seed per session, receiver, contract and namespace across revisions", async () => {
      const store = getStore();
      const first = makeSeedCompletion();
      const second = { ...first, sessionId: "second" };
      const distinct = [
        { ...first, pluginId: "other" },
        { ...first, contract: "items@2" },
        { ...first, namespace: "extras" },
      ];
      await store.createSession(makeSession({ id: first.sessionId }));
      await store.markSessionSeedCompleted(first);
      await store.markSessionSeedsCompletedBatch([
        second,
        ...distinct,
        second,
        { ...first, seededAt: ts(2), worldRevisionId: "rev-2" },
      ]);
      const rows = await store.listSessionSeedCompletions(first.sessionId);
      expect(rows).toHaveLength(4);
      expect(rows).toEqual(expect.arrayContaining([first, ...distinct]));
      await store.deleteSession(first.sessionId);
      expect(await store.listSessionSeedCompletions(first.sessionId)).toEqual(
        [],
      );
      expect(await store.listSessionSeedCompletions(second.sessionId)).toEqual([
        second,
      ]);
    });

    it("rolls back revision publication, binding, seeds and garbage collection", async () => {
      const store = getStore();
      const old = makeWorldRevision({ id: "old", contentDigest: "old" });
      await store.saveWorldRevision(old);
      await expect(
        store.withTransaction(async (tx) => {
          const revision = makeWorldRevision();
          await tx.saveWorldRevision(revision);
          await tx.setSessionWorldBinding(makeWorldBinding());
          await tx.markSessionSeedCompleted(makeSeedCompletion());
          await tx.deleteWorld(old.worldId);
          expect(await tx.countWorldRevisionBindings(revision.id)).toBe(1);
          expect(await tx.getWorldRevision("old")).toBeNull();
          throw new Error("cancel");
        }),
      ).rejects.toThrow("cancel");
      expect(await store.listWorldRevisions(old.worldId)).toEqual([old]);
      expect(await store.getSessionWorldBinding("sess-1")).toBeNull();
      expect(await store.listSessionSeedCompletions("sess-1")).toEqual([]);
    });

    it("restores only the bound revision from a private v4 checkpoint and fails atomically on conflicts", async () => {
      const store = getStore();
      const revision = makeWorldRevision();
      const binding = makeWorldBinding();
      const seed = makeSeedCompletion();
      const sessionId = binding.sessionId;
      await store.createSession(makeSession({ id: sessionId }));
      await store.saveWorldRevision(revision);
      await store.setSessionWorldBinding(binding);
      await store.markSessionSeedCompleted(seed);
      await store.upsertWorld(
        makeWorld({ id: revision.worldId, currentRevisionId: "newer" }),
      );
      const checkpoint = await exportSessionCheckpoint(store, sessionId, {
        revision: 1,
        actionId: "save",
      });
      expect(checkpoint).toMatchObject({
        schemaVersion: 4,
        worldRevision: revision,
        worldBinding: binding,
        seedCompletions: [seed],
      });
      await store.deleteSession(sessionId);
      await store.deleteWorld(revision.worldId);
      expect(await store.getWorldRevision(revision.id)).toBeNull();
      // Cold restore rejects tampered lore reusing the authentic id/digest without poisoning the slot.
      await expect(
        replaceSessionFromCheckpoint(store, {
          ...checkpoint,
          worldRevision: {
            ...revision,
            publicContent: { ...revision.publicContent, lore: "Tampered" },
          },
        }),
      ).rejects.toThrow();
      expect(await store.getWorldRevision(revision.id)).toBeNull();
      await replaceSessionFromCheckpoint(store, checkpoint);
      expect(await store.getWorld(revision.worldId)).toBeNull();
      expect(await store.getWorldRevision(revision.id)).toEqual(revision);
      expect(await store.getSessionWorldBinding(sessionId)).toEqual(binding);
      expect(await store.listSessionSeedCompletions(sessionId)).toEqual([seed]);
      // Repeat restore is idempotent.
      await replaceSessionFromCheckpoint(store, checkpoint);
      expect(await store.getWorldRevision(revision.id)).toEqual(revision);
      for (const invalid of [
        { worldRevision: null },
        { worldRevision: null, worldBinding: null },
        { worldRevision: { ...revision, availableLocales: ["en-US"] } },
        {
          worldRevision: {
            ...revision,
            publicContent: { ...revision.publicContent, lore: "Tampered" },
          },
        },
        { worldBinding: { ...binding, sessionId: "other" } },
        { worldBinding: { ...binding, worldRevisionId: "other" } },
        { worldRevision: { ...revision, contentDigest: "conflict" } },
      ]) {
        await expect(
          replaceSessionFromCheckpoint(
            store,
            { ...checkpoint, ...invalid },
            { writeWorld: true },
          ),
        ).rejects.toThrow();
      }
      expect(await store.getWorld(revision.worldId)).toBeNull();
      expect(await store.getSessionWorldBinding(sessionId)).toEqual(binding);
      expect(await store.listSessionSeedCompletions(sessionId)).toEqual([seed]);
      await replaceSessionFromCheckpoint(store, checkpoint, {
        writeWorld: true,
      });
      expect(await store.getWorld(revision.worldId)).toEqual(checkpoint.world);
    });
  });
}
