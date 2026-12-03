import {
  exportSessionCheckpoint,
  replaceSessionFromCheckpoint,
} from "../../browser-sync/session-checkpoint.js";
import { validateBrowserCheckpoint } from "../../browser-sync/browser-sync.js";
import { beforeEach, describe, expect, it } from "vitest";
import type { DataStore, SnapshotPayload } from "../../types.js";
import {
  makeSession,
  makeLorebookEntry,
  makeSessionSummary,
  makeSnapshot,
  makeSnapshotPayload,
  makeSuspension,
  makeTurnMessage,
  makeTurnNode,
  ts,
} from "../test-fixtures.js";

/** Continuation fields a resume restores beyond the transcript. */
const resumeParityFields = {
  businessCalls: [{ name: "save", success: true, result: { saved: true } }],
  loop: {
    steps: 3,
    maxSteps: 8,
    rejectionAttempts: 1,
    correctionLimits: {
      toolUse: 1,
      review: 2,
      loopPerturbation: 1,
      outputRepair: 1,
    },
    outputContract: {
      toolName: "submit-output",
      schema: { type: "object" },
      schemaSource: "loaded",
      provenance: "model-authored",
      requiredWork: { required: true, toolNames: ["save"] },
    },
    corrections: { toolUse: 1, loopPerturbation: 1 },
    activatedTools: ["lookup"],
  },
  promptSegments: [{ pluginId: "rules", id: "house-rules" }],
} as const;

export function registerPersistenceStoreSuites(
  getStore: () => DataStore,
): void {
  let store: DataStore;

  beforeEach(() => {
    store = getStore();
  });

  describe("Suspensions", () => {
    it("should save and retrieve a suspension (roundtrip)", async () => {
      const suspension = makeSuspension({ sessionId: "sess-susp-1" });
      await store.saveSuspension(suspension);
      const result = await store.getSuspension(suspension.id);
      expect(result).not.toBeNull();
      expect(result!.id).toBe(suspension.id);
      expect(result!.sessionId).toBe("sess-susp-1");
      expect(result!.reason).toBe(suspension.reason);
      expect(result!.resolvedAt).toBeUndefined();
    });

    it("round-trips the loop state, prompt segments and nested results of a continuation", async () => {
      const base = makeSuspension({ sessionId: "sess-susp-loop" });
      const suspension = {
        ...base,
        pendingContinuation: {
          ...base.pendingContinuation,
          ...resumeParityFields,
        },
      };
      await store.saveSuspension(suspension);
      const result = await store.getSuspension(suspension.id);
      expect(result?.pendingContinuation).toEqual(
        suspension.pendingContinuation,
      );
    });

    it("preserves admitted submission quotas and executor evidence through checkpoint replacement", async () => {
      const session = makeSession({ id: "submission-checkpoint" });
      await store.createSession(session);
      const saved = makeSuspension({ sessionId: session.id });
      const continuation = {
        ...saved.pendingContinuation,
        ...resumeParityFields,
      };
      await store.saveSuspension({
        ...saved,
        pendingContinuation: continuation,
      });
      const checkpoint = validateBrowserCheckpoint(
        JSON.parse(
          JSON.stringify(
            await exportSessionCheckpoint(store, session.id, {
              revision: 1,
              actionId: "submission",
            }),
          ),
        ),
      );
      await replaceSessionFromCheckpoint(store, checkpoint);
      expect(
        (await store.getSuspension(saved.id))?.pendingContinuation,
      ).toEqual(JSON.parse(JSON.stringify(continuation)));
      expect(await store.claimSuspension(saved.id)).not.toBeNull();
      expect(
        (await store.getSuspension(saved.id))?.pendingContinuation.loop,
      ).toEqual(continuation.loop);
    });

    it("should filter listSuspensions by sessionId", async () => {
      const s1 = makeSuspension({ sessionId: "sess-susp-A" });
      const s2 = makeSuspension({ sessionId: "sess-susp-A" });
      const s3 = makeSuspension({ sessionId: "sess-susp-B" });
      await store.saveSuspension(s1);
      await store.saveSuspension(s2);
      await store.saveSuspension(s3);

      const listA = await store.listSuspensions("sess-susp-A");
      expect(listA).toHaveLength(2);
      expect(listA.map((s) => s.id)).toContain(s1.id);
      expect(listA.map((s) => s.id)).toContain(s2.id);

      const listB = await store.listSuspensions("sess-susp-B");
      expect(listB).toHaveLength(1);
      expect(listB[0]!.id).toBe(s3.id);
    });

    it("parity: listSuspensions returns entries sorted by createdAt", async () => {
      // Insert out of createdAt order; every backend must return ascending
      // createdAt (SQL/IDB sort; MemoryStore previously returned insertion order).
      const later = makeSuspension({
        sessionId: "sess-susp-ord",
        createdAt: "2026-01-02T00:00:00.000Z",
      });
      const earlier = makeSuspension({
        sessionId: "sess-susp-ord",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      await store.saveSuspension(later);
      await store.saveSuspension(earlier);

      const list = await store.listSuspensions("sess-susp-ord");
      expect(list.map((s) => s.id)).toEqual([earlier.id, later.id]);
    });

    it("should markSuspensionResolved — sets resolvedAt and drops the consumed continuation", async () => {
      const base = makeSuspension({ sessionId: "sess-susp-res" });
      const suspension = {
        ...base,
        pendingContinuation: {
          ...base.pendingContinuation,
          lifecycle: {
            runId: "resumed-run",
            progressRunId: "original-progress-run",
          },
          messages: [{ role: "system", content: "x".repeat(20_000) }],
          toolCallsSoFar: [{ name: "ask" }],
          pendingProposals: [{ type: "plugin.data" }],
          suspendToolCallId: "call-1",
          emittedEvents: [{ topic: "t" }],
          locale: "en-US",
          logicalTurn: 3,
          ...resumeParityFields,
        },
      };
      await store.saveSuspension(suspension);
      await store.markSuspensionResolved(suspension.id);

      const result = await store.getSuspension(suspension.id);
      expect(result).not.toBeNull();
      expect(result!.resolvedAt).not.toBeUndefined();
      // Other fields unchanged
      expect(result!.reason).toBe(suspension.reason);
      expect(result!.runtimeId).toBe(suspension.runtimeId);
      expect(result!.resumeSchema).toEqual(suspension.resumeSchema);
      // Execution and lifecycle identity stay; what the resume consumed goes.
      expect(result!.pendingContinuation).toEqual({
        lifecycle: suspension.pendingContinuation.lifecycle,
        readScopes: [],
        messages: [],
        toolCallsSoFar: [],
        pendingProposals: [],
        executionContext: suspension.pendingContinuation.executionContext,
        takenUnder: suspension.pendingContinuation.takenUnder,
        locale: "en-US",
        logicalTurn: 3,
      });
      // A claim keeps everything: its resume has not committed yet.
      const claimed = makeSuspension({ sessionId: "sess-susp-res" });
      await store.saveSuspension(claimed);
      await store.claimSuspension(claimed.id);
      expect(
        (await store.getSuspension(claimed.id))!.pendingContinuation,
      ).toEqual(claimed.pendingContinuation);
    });

    it("should deleteSuspension — removes only the targeted record", async () => {
      const s1 = makeSuspension({ sessionId: "sess-susp-del" });
      const s2 = makeSuspension({ sessionId: "sess-susp-del" });
      await store.saveSuspension(s1);
      await store.saveSuspension(s2);

      await store.deleteSuspension(s1.id);

      const r1 = await store.getSuspension(s1.id);
      const r2 = await store.getSuspension(s2.id);
      expect(r1).toBeNull();
      expect(r2).not.toBeNull();
    });

    it("should return null for non-existent suspension ID", async () => {
      const result = await store.getSuspension("nonexistent-id");
      expect(result).toBeNull();
    });

    it("should persist complex resumeSchema JSON", async () => {
      const complexSchema = {
        type: "object",
        properties: {
          name: { type: "string" },
          age: { type: "number" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["name"],
      };
      const suspension = makeSuspension({
        sessionId: "sess-susp-schema",
        resumeSchema: complexSchema,
      });
      await store.saveSuspension(suspension);

      const result = await store.getSuspension(suspension.id);
      expect(result!.resumeSchema).toEqual(complexSchema);
    });

    // ── listExpiredSuspensions (TTL sweep) ──────────────
    // A global maintenance read: lists ONLY records that are still
    // unresolved (resolvedAt unset) AND older than the supplied cutoff.
    // Claimed (in-flight, `claimed:<iso>`) and successfully-resolved
    // records are never listed. Listing deletes nothing: the sweep abandons
    // each record itself. Must behave identically on every backend.
    describe("listExpiredSuspensions (TTL sweep)", () => {
      const CUTOFF = "2025-06-01T00:00:00.000Z";
      const OLD = "2020-01-01T00:00:00.000Z";
      const OLDER = "2019-01-01T00:00:00.000Z";
      const FRESH = "2099-01-01T00:00:00.000Z";

      it("lists unresolved suspensions older than the cutoff, oldest first, and keeps them", async () => {
        const old = makeSuspension({ sessionId: "sess-ttl", createdAt: OLD });
        const older = makeSuspension({
          sessionId: "sess-ttl",
          createdAt: OLDER,
        });
        await store.saveSuspension(old);
        await store.saveSuspension(older);

        const expired = await store.listExpiredSuspensions(CUTOFF);

        expect(expired.map((record) => record.id)).toEqual([older.id, old.id]);
        expect(expired[1]).toEqual(old);
        expect(await store.getSuspension(old.id)).not.toBeNull();
      });

      it("leaves out unresolved suspensions newer than the cutoff", async () => {
        await store.saveSuspension(
          makeSuspension({ sessionId: "sess-ttl", createdAt: FRESH }),
        );

        expect(await store.listExpiredSuspensions(CUTOFF)).toEqual([]);
      });

      it("never lists claimed (in-flight) suspensions even when old", async () => {
        const old = makeSuspension({ sessionId: "sess-ttl", createdAt: OLD });
        await store.saveSuspension(old);
        expect(await store.claimSuspension(old.id)).not.toBeNull();

        expect(await store.listExpiredSuspensions(CUTOFF)).toEqual([]);
      });

      it("releases a claim older than the cutoff and leaves the rest", async () => {
        const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
        const stale = makeSuspension({ sessionId: "sess-ttl" });
        const live = makeSuspension({ sessionId: "sess-ttl" });
        const resolved = makeSuspension({ sessionId: "sess-ttl" });
        for (const record of [stale, live, resolved])
          await store.saveSuspension(record);
        await store.claimSuspension(stale.id);
        await pause();
        const between = new Date().toISOString();
        await pause();
        await store.claimSuspension(live.id);
        await store.markSuspensionResolved(resolved.id);

        expect(await store.releaseStaleSuspensionClaims(between)).toBe(1);

        expect(await store.claimSuspension(stale.id)).not.toBeNull();
        expect(await store.claimSuspension(live.id)).toBeNull();
        expect(await store.claimSuspension(resolved.id)).toBeNull();
      });

      it("never lists successfully-resolved suspensions even when old", async () => {
        const old = makeSuspension({ sessionId: "sess-ttl", createdAt: OLD });
        await store.saveSuspension(old);
        await store.markSuspensionResolved(old.id);

        expect(await store.listExpiredSuspensions(CUTOFF)).toEqual([]);
      });

      it("covers every session in one call", async () => {
        await store.saveSuspension(
          makeSuspension({ sessionId: "sess-ttl-A", createdAt: OLD }),
        );
        await store.saveSuspension(
          makeSuspension({ sessionId: "sess-ttl-B", createdAt: OLD }),
        );

        const expired = await store.listExpiredSuspensions(CUTOFF);

        expect(new Set(expired.map((record) => record.sessionId))).toEqual(
          new Set(["sess-ttl-A", "sess-ttl-B"]),
        );
      });
    });
  });

  describe("LorebookEntries", () => {
    it("returns an empty list when the session has no entries", async () => {
      const result = await store.listSessionLorebookEntries("sess-lore-empty");
      expect(result).toEqual([]);
    });

    it("upserts a batch and lists them sorted by insertionOrder then id", async () => {
      const a = makeLorebookEntry({
        id: "lore-a",
        sessionId: "sess-lore-1",
        insertionOrder: 200,
        content: "second",
      });
      const b = makeLorebookEntry({
        id: "lore-b",
        sessionId: "sess-lore-1",
        insertionOrder: 100,
        content: "first",
        keys: ["ancient", "temple"],
        strategy: "selective",
        enabled: true,
      });
      const c = makeLorebookEntry({
        id: "lore-c",
        sessionId: "sess-lore-1",
        insertionOrder: 200,
        content: "third",
        enabled: false,
        extra: { atDepth: 4, note: "kept disabled for now" },
      });

      await store.upsertLorebookEntries([a, b, c]);

      const list = await store.listSessionLorebookEntries("sess-lore-1");
      expect(list.map((r) => r.id)).toEqual(["lore-b", "lore-a", "lore-c"]);
      expect(list[0]!.keys).toEqual(["ancient", "temple"]);
      expect(list[0]!.strategy).toBe("selective");
      expect(list[2]!.enabled).toBe(false);
      expect(list[2]!.extra).toEqual({
        atDepth: 4,
        note: "kept disabled for now",
      });
    });

    it("replaces existing entries on re-upsert with the same id", async () => {
      const original = makeLorebookEntry({
        id: "lore-update",
        sessionId: "sess-lore-2",
        content: "original",
        insertionOrder: 300,
      });
      await store.upsertLorebookEntries([original]);

      const updated = {
        ...original,
        content: "updated",
        insertionOrder: 50,
        updatedAt: ts(1),
      };
      await store.upsertLorebookEntries([updated]);

      const list = await store.listSessionLorebookEntries("sess-lore-2");
      expect(list).toHaveLength(1);
      expect(list[0]!.content).toBe("updated");
      expect(list[0]!.insertionOrder).toBe(50);
    });

    it("isolates identical ids across owners for reads, updates, and deletes", async () => {
      const owners = [
        { kind: "world" as const },
        { kind: "player" as const },
        { kind: "plugin" as const, pluginId: "plugin:a" },
        { kind: "plugin" as const, pluginId: "plugin:b" },
      ];
      await store.upsertLorebookEntries(
        owners.map((owner, index) =>
          makeLorebookEntry({
            sessionId: "owner-test",
            id: "shared-id",
            owner,
            content: `owner-${index}`,
          }),
        ),
      );
      for (const [index, owner] of owners.entries()) {
        expect(
          await store.getLorebookEntry("owner-test", owner, "shared-id"),
        ).toMatchObject({ owner, content: `owner-${index}` });
      }
      const own = await store.getLorebookEntry(
        "owner-test",
        owners[2]!,
        "shared-id",
      );
      await store.upsertLorebookEntries([{ ...own!, content: "updated" }]);
      expect(
        (await store.getLorebookEntry("owner-test", owners[3]!, "shared-id"))
          ?.content,
      ).toBe("owner-3");
      await store.deleteLorebookEntry("owner-test", owners[2]!, "shared-id");
      expect(
        await store.getLorebookEntry("owner-test", owners[2]!, "shared-id"),
      ).toBeNull();
      expect(await store.listSessionLorebookEntries("owner-test")).toHaveLength(
        3,
      );
    });

    it("isolates entries by sessionId", async () => {
      await store.upsertLorebookEntries([
        makeLorebookEntry({
          id: "lore-shared",
          sessionId: "sess-lore-A",
          content: "session A",
        }),
        makeLorebookEntry({
          id: "lore-shared",
          sessionId: "sess-lore-B",
          content: "session B",
        }),
      ]);

      const a = await store.listSessionLorebookEntries("sess-lore-A");
      const b = await store.listSessionLorebookEntries("sess-lore-B");
      expect(a).toMatchObject([{ id: "lore-shared", content: "session A" }]);
      expect(b).toMatchObject([{ id: "lore-shared", content: "session B" }]);
    });

    it("deleteLorebookEntry removes a single entry by sessionId+id", async () => {
      await store.upsertLorebookEntries([
        makeLorebookEntry({ id: "lore-keep", sessionId: "sess-lore-del" }),
        makeLorebookEntry({ id: "lore-drop", sessionId: "sess-lore-del" }),
      ]);

      await store.deleteLorebookEntry(
        "sess-lore-del",
        { kind: "plugin", pluginId: "plugin-1" },
        "lore-drop",
      );
      const list = await store.listSessionLorebookEntries("sess-lore-del");
      expect(list.map((r) => r.id)).toEqual(["lore-keep"]);
    });
  });

  describe("Snapshots", () => {
    it("refreshes an existing snapshot's capture time, payload and newest-page position", async () => {
      const original = makeSnapshot({
        id: "snapshot-a",
        createdAt: "2026-01-01T00:00:00.000Z",
        kind: "auto",
      });
      const middle = makeSnapshot({
        id: "snapshot-b",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      const refreshed = {
        ...original,
        createdAt: "2026-01-01T00:00:02.000Z",
        turnId: "new-turn",
        payload: makeSnapshotPayload({ messagesCursor: "new-message" }),
      };
      await store.saveSnapshot(original);
      await store.saveSnapshot(middle);
      await expect(store.saveSnapshot(refreshed)).resolves.toBeUndefined();
      expect(await store.getSnapshot(original.id)).toEqual(refreshed);
      expect(await store.listSnapshots(original.sessionId)).toEqual([
        middle,
        refreshed,
      ]);
      const newest = await store.listSnapshotsPage(original.sessionId, {
        limit: 1,
      });
      expect(newest).toEqual([
        expect.objectContaining({
          id: original.id,
          createdAt: refreshed.createdAt,
        }),
      ]);
      expect(
        (
          await store.listSnapshotsPage(original.sessionId, {
            limit: 1,
            before: newest[0],
          })
        ).map((row) => row.id),
      ).toEqual([middle.id]);
    });

    it("rolls back snapshot refresh time and payload with its transaction", async () => {
      const original = makeSnapshot({
        createdAt: "2026-01-01T00:00:00.000Z",
        kind: "auto",
      });
      await store.saveSnapshot(original);
      await expect(
        store.withTransaction(async (tx) => {
          await tx.saveSnapshot({
            ...original,
            createdAt: "2026-01-01T00:00:02.000Z",
            payload: makeSnapshotPayload({ messagesCursor: "rolled-back" }),
          });
          expect((await tx.getSnapshot(original.id))?.createdAt).toBe(
            "2026-01-01T00:00:02.000Z",
          );
          throw new Error("rollback refresh");
        }),
      ).rejects.toThrow("rollback refresh");
      expect(await store.getSnapshot(original.id)).toEqual(original);
    });

    it("should save and retrieve a snapshot (roundtrip)", async () => {
      const snap = makeSnapshot({ sessionId: "sess-snap-1", kind: "manual" });
      await store.saveSnapshot(snap);
      const result = await store.getSnapshot(snap.id);
      expect(result).not.toBeNull();
      expect(result!.id).toBe(snap.id);
      expect(result!.sessionId).toBe("sess-snap-1");
      expect(result!.kind).toBe("manual");
      expect(result!.turnId).toBe(snap.turnId);
    });

    it("should return null for non-existent snapshot ID", async () => {
      const result = await store.getSnapshot("nonexistent-snapshot");
      expect(result).toBeNull();
    });

    it("should filter listSnapshots by sessionId and sort by createdAt", async () => {
      const s1 = makeSnapshot({ sessionId: "sess-snap-A", createdAt: ts(0) });
      const s2 = makeSnapshot({
        sessionId: "sess-snap-A",
        createdAt: ts(1000),
      });
      const s3 = makeSnapshot({ sessionId: "sess-snap-B" });
      await store.saveSnapshot(s1);
      await store.saveSnapshot(s2);
      await store.saveSnapshot(s3);

      const listA = await store.listSnapshots("sess-snap-A");
      expect(listA).toHaveLength(2);
      expect(listA[0]!.id).toBe(s1.id);
      expect(listA[1]!.id).toBe(s2.id);

      const listB = await store.listSnapshots("sess-snap-B");
      expect(listB).toHaveLength(1);
      expect(listB[0]!.id).toBe(s3.id);
    });

    it("should persist all payload slices verbatim", async () => {
      const suspension = makeSuspension({ sessionId: "sess-snap-pay" });
      const payload = makeSnapshotPayload({
        characterSchema: null,
        characters: [
          {
            id: "char-1",
            sessionId: "sess-snap-pay",
            name: "Hero",
            type: "player",
            version: 1,
            createdAt: ts(),
            updatedAt: ts(),
          },
        ],
        pluginData: [
          {
            id: "pd-1",
            sessionId: "sess-snap-pay",
            pluginId: "test-plugin",
            namespace: "ns",
            key: "k",
            value: { a: 1 },
            createdAt: ts(),
            updatedAt: ts(),
          },
        ],
        sessionSummaries: [
          makeSessionSummary({
            id: "summary-1",
            sessionId: "sess-snap-pay",
          }),
        ],
        suspensions: [
          {
            ...suspension,
            pendingContinuation: {
              ...suspension.pendingContinuation,
              ...resumeParityFields,
            },
          },
        ],
        messagesCursor: "tm-last-abc",
      });
      const snap = makeSnapshot({ sessionId: "sess-snap-pay", payload });
      await store.saveSnapshot(snap);

      const result = await store.getSnapshot(snap.id);
      expect(result?.payload).toEqual(payload);
    });

    it("round-trips the current snapshot session lifecycle state", async () => {
      const payload = makeSnapshotPayload();
      const snap = makeSnapshot({ sessionId: "sess-snap-current", payload });
      await store.saveSnapshot(snap);

      const result = (await store.getSnapshot(snap.id))!
        .payload as SnapshotPayload;
      expect(result.schemaVersion).toBe(3);
      expect(result.session).toEqual(payload.session);
    });

    it("captures the session's seats in a snapshot", async () => {
      const seats = [
        {
          id: "main",
          controller: "human" as const,
          role: "player" as const,
          characters: ["char-lin", "char-ada"],
          currentCharacterId: "char-ada",
        },
      ];
      const base = makeSnapshotPayload();
      const payload = makeSnapshotPayload({
        session: { ...base.session, seats },
      });
      const snap = makeSnapshot({ sessionId: "sess-snap-seats", payload });
      await store.saveSnapshot(snap);
      const result = (await store.getSnapshot(snap.id))!
        .payload as SnapshotPayload;
      expect(result.session.seats).toEqual(seats);
    });

    it("keeps optional session fields absent after round-trip", async () => {
      // Optional runtimeModelOverrides must not reappear as null after JSON
      // serialization (store-backend parity contract).
      const payload = makeSnapshotPayload({
        session: {
          status: "paused",
          locale: "en-US",
          activePlugins: [],
          phase: "setup",
          completedPlayerTurns: 0,
          setupRuntimes: {},
          seats: [
            {
              id: "main",
              controller: "human",
              role: "player",
              characters: "auto",
            },
          ],
        },
      });
      const snap = makeSnapshot({ sessionId: "sess-snap-current", payload });
      await store.saveSnapshot(snap);

      const result = (await store.getSnapshot(snap.id))!
        .payload as SnapshotPayload;
      expect(result.session.runtimeModelOverrides).toBeUndefined();
      expect(result.session.status).toBe("paused");
    });

    it('should record parentId for kind="fork" snapshots', async () => {
      const origin = makeSnapshot({
        sessionId: "sess-snap-origin",
        kind: "auto",
      });
      await store.saveSnapshot(origin);

      const forkChild = makeSnapshot({
        sessionId: "sess-snap-fork-child",
        kind: "fork",
        parentId: origin.id,
      });
      await store.saveSnapshot(forkChild);

      const result = await store.getSnapshot(forkChild.id);
      expect(result!.kind).toBe("fork");
      expect(result!.parentId).toBe(origin.id);
      expect(await store.listSnapshotForks([forkChild.sessionId])).toEqual([
        {
          sessionId: forkChild.sessionId,
          parentSessionId: origin.sessionId,
          completedPlayerTurns: 2,
        },
      ]);
      expect(await store.listSnapshotForks([origin.sessionId])).toEqual([]);
    });
  });

  describe("listSnapshotsPage (metadata projection + keyset pagination)", () => {
    it("returns metadata WITHOUT the payload, sized > 0", async () => {
      const sessionId = "sess-snap-meta";
      const big = makeSnapshotPayload({
        characterSchema: null,
        characters: Array.from({ length: 20 }, (_, i) => ({
          id: `char-${i}`,
          sessionId,
          name: `Hero ${i}`,
          type: "npc" as const,
          version: 1,
          createdAt: ts(),
          updatedAt: ts(),
        })),
      });
      const small = makeSnapshot({
        id: "snap-small",
        sessionId,
        turnId: "turn-a",
        kind: "manual",
        createdAt: ts(0),
      });
      const large = makeSnapshot({
        id: "snap-large",
        sessionId,
        turnId: "turn-b",
        kind: "auto",
        payload: big,
        createdAt: ts(1000),
      });
      await store.saveSnapshot(small);
      await store.saveSnapshot(large);

      const page = await store.listSnapshotsPage(sessionId, { limit: 10 });
      expect(page).toHaveLength(2);
      // Oldest-first within the page (mirrors listMessagesPage).
      expect(page.map((m) => m.id)).toEqual(["snap-small", "snap-large"]);

      const largeMeta = page[1]!;
      expect(largeMeta.turnId).toBe("turn-b");
      expect(largeMeta).toHaveProperty("completedPlayerTurns", 2);
      expect(largeMeta.kind).toBe("auto");
      // Payload is projected away; only its serialized length survives.
      expect(largeMeta).not.toHaveProperty("payload");
      expect(largeMeta.size).toBeGreaterThan(0);
      // A heavier payload yields a larger recorded size.
      expect(largeMeta.size).toBeGreaterThan(page[0]!.size);
    });

    it("keyset-paginates newest-first via the `before` cursor", async () => {
      const sessionId = "sess-snap-page";
      for (let i = 0; i < 5; i++) {
        await store.saveSnapshot(
          makeSnapshot({
            id: `snap-${i}`,
            sessionId,
            turnId: `turn-${i}`,
            createdAt: ts(i * 1000),
          }),
        );
      }

      // First page = newest window, oldest-first inside the page.
      const first = await store.listSnapshotsPage(sessionId, { limit: 2 });
      expect(first.map((m) => m.id)).toEqual(["snap-3", "snap-4"]);

      // Cursor = oldest row of the page just returned; next page is older.
      const oldest = first[0]!;
      const second = await store.listSnapshotsPage(sessionId, {
        limit: 2,
        before: { createdAt: oldest.createdAt, id: oldest.id },
      });
      expect(second.map((m) => m.id)).toEqual(["snap-1", "snap-2"]);

      const third = await store.listSnapshotsPage(sessionId, {
        limit: 2,
        before: { createdAt: second[0]!.createdAt, id: second[0]!.id },
      });
      expect(third.map((m) => m.id)).toEqual(["snap-0"]);
    });

    it("returns [] for limit <= 0", async () => {
      const page = await store.listSnapshotsPage("sess-any", { limit: 0 });
      expect(page).toEqual([]);
    });
  });

  describe("continuation claim guard", () => {
    it("updates delegation JSON only for the current claim without releasing it", async () => {
      const row = makeSuspension({ sessionId: "continuation-session" });
      await store.saveSuspension(row);
      const claim = (await store.claimSuspension(row.id))!;
      const continuation = {
        ...row.pendingContinuation,
        delegation: {
          scopeId: "root",
          limits: { maxActors: 4, maxSubagentCalls: 16 },
          calls: 3,
          actorIds: ["actor"],
        },
      };
      expect(
        await store.updateSuspensionContinuation(row.id, continuation),
      ).toBe(false);
      expect(
        await store.updateSuspensionContinuation(
          row.id,
          continuation,
          "claimed:stale",
        ),
      ).toBe(false);
      await expect(
        store.withTransaction(async (tx) => {
          expect(
            await tx.updateSuspensionContinuation(row.id, continuation, claim),
          ).toBe(true);
          throw new Error("Rollback continuation update");
        }),
      ).rejects.toThrow("Rollback continuation update");
      expect(
        (await store.getSuspension(row.id))?.pendingContinuation.delegation,
      ).toBeUndefined();
      expect(
        await store.updateSuspensionContinuation(row.id, continuation, claim),
      ).toBe(true);
      expect(await store.getSuspension(row.id)).toMatchObject({
        resolvedAt: claim,
        pendingContinuation: JSON.parse(JSON.stringify(continuation)),
      });
      await store.releaseSuspensionClaim(row.id, claim);
      expect(
        (await store.getSuspension(row.id))?.pendingContinuation.delegation
          ?.calls,
      ).toBe(3);
    });
  });

  describe("claimSuspension", () => {
    it("returns the claim marker on first claim and atomically sets resolvedAt", async () => {
      const suspension = makeSuspension({ sessionId: "sess-claim-ok" });
      await store.saveSuspension(suspension);

      const claim = await store.claimSuspension(suspension.id);
      expect(claim).toMatch(/^claimed:/);

      const afterClaim = await store.getSuspension(suspension.id);
      expect(afterClaim!.resolvedAt).toBe(claim);
    });

    it("returns null on a subsequent claim (already claimed)", async () => {
      const suspension = makeSuspension({ sessionId: "sess-claim-conflict" });
      await store.saveSuspension(suspension);

      expect(await store.claimSuspension(suspension.id)).not.toBeNull();
      expect(await store.claimSuspension(suspension.id)).toBeNull();
    });

    it("returns null for a non-existent suspension id", async () => {
      expect(await store.claimSuspension("claim-nonexistent-id")).toBeNull();
    });

    it("returns null when the suspension was already resolved via markSuspensionResolved", async () => {
      const suspension = makeSuspension({ sessionId: "sess-claim-resolved" });
      await store.saveSuspension(suspension);
      await store.markSuspensionResolved(suspension.id);

      expect(await store.claimSuspension(suspension.id)).toBeNull();
    });
  });

  describe("releaseSuspensionClaim", () => {
    it("makes the suspension claimable again for the claim's owner", async () => {
      const suspension = makeSuspension({ sessionId: "sess-release-own" });
      await store.saveSuspension(suspension);
      const claim = (await store.claimSuspension(suspension.id))!;

      expect(await store.releaseSuspensionClaim(suspension.id, claim)).toBe(
        true,
      );
      expect(
        (await store.getSuspension(suspension.id))!.resolvedAt,
      ).toBeUndefined();
      expect(await store.claimSuspension(suspension.id)).not.toBeNull();
    });

    it("leaves a resolved suspension resolved", async () => {
      const suspension = makeSuspension({ sessionId: "sess-release-done" });
      await store.saveSuspension(suspension);
      const claim = (await store.claimSuspension(suspension.id))!;
      await store.markSuspensionResolved(suspension.id);
      const resolvedAt = (await store.getSuspension(suspension.id))!.resolvedAt;

      expect(await store.releaseSuspensionClaim(suspension.id, claim)).toBe(
        false,
      );
      expect((await store.getSuspension(suspension.id))!.resolvedAt).toBe(
        resolvedAt,
      );
      expect(await store.claimSuspension(suspension.id)).toBeNull();
    });

    it("leaves a claim that another resume took after a stale release", async () => {
      const suspension = makeSuspension({ sessionId: "sess-release-other" });
      await store.saveSuspension(suspension);
      const stale = "claimed:2000-01-01T00:00:00.000Z";
      await store.saveSuspension({ ...suspension, resolvedAt: stale });
      expect(
        await store.releaseStaleSuspensionClaims("2001-01-01T00:00:00.000Z"),
      ).toBe(1);
      const live = (await store.claimSuspension(suspension.id))!;

      expect(await store.releaseSuspensionClaim(suspension.id, stale)).toBe(
        false,
      );
      expect((await store.getSuspension(suspension.id))!.resolvedAt).toBe(live);
    });

    it("returns false for a suspension that no longer exists", async () => {
      expect(
        await store.releaseSuspensionClaim(
          "release-nonexistent-id",
          "claimed:x",
        ),
      ).toBe(false);
    });
  });

  describe("TurnNodes", () => {
    it("round-trips turn nodes, normalizes cleared labels, sorts by (createdAt, id), and rolls back", async () => {
      const sessionId = "sess-turn-nodes";
      await store.createSession(makeSession({ id: sessionId }));

      const sameTime = "2026-01-01T00:00:01.000Z";
      const nodeB = makeTurnNode({
        id: "node-b",
        sessionId,
        parentNodeId: "node-a",
        turnId: "turn-2",
        turnIds: ["turn-2"],
        parentTurnCount: 1,
        logicalTurn: 1,
        seq: 0,
        label: "Branch B",
        inputSummary: {
          kind: "editable-text",
          content: "Take the left door",
          actions: [],
          hasUserBubble: true,
        },
        checkpointKind: "delta",
        baseNodeId: "node-a",
        depthFromBase: 1,
        statePayload: { session: { completedPlayerTurns: 1 } },
        tailDelta: { messagesAdded: [] },
        capturedThroughWriteSeq: 42,
        createdAt: sameTime,
      });
      const nodeA = makeTurnNode({
        id: "node-a",
        sessionId,
        parentNodeId: null,
        activeChildId: "node-b",
        turnId: "turn-1",
        turnIds: ["turn-1"],
        turnMessagesAdded: [makeTurnMessage({ sessionId, turnId: "opening" })],
        logicalTurn: 0,
        seq: 0,
        checkpointKind: "base",
        baseNodeId: "node-a",
        depthFromBase: 0,
        capturedThroughWriteSeq: 10,
        createdAt: sameTime,
      });
      const otherSessionNode = makeTurnNode({
        id: "node-other",
        sessionId: "sess-turn-nodes-other",
        createdAt: "2026-01-01T00:00:00.000Z",
      });

      await store.saveTurnNode(nodeB);
      await store.saveTurnNode(nodeA);
      await store.saveTurnNode(otherSessionNode);

      const loadedB = await store.getTurnNode(nodeB.id);
      expect(loadedB).toEqual(nodeB);
      expect(await store.getTurnNode("missing-turn-node")).toBeNull();

      // Deterministic (createdAt, id) order across Memory, SQLite, and PG.
      const listed = await store.listTurnNodes(sessionId);
      expect(listed.map((n) => n.id)).toEqual(["node-a", "node-b"]);
      expect(await store.listTurnNodeLineage(sessionId)).toEqual([
        {
          id: "node-a",
          parentNodeId: null,
          turnId: "turn-1",
          turnIds: ["turn-1"],
          parentTurnCount: null,
          rootTurnMessageTurnIds: ["opening"],
        },
        {
          id: "node-b",
          parentNodeId: "node-a",
          turnId: "turn-2",
          turnIds: ["turn-2"],
          parentTurnCount: 1,
        },
      ]);

      // Clearing label to null must round-trip without a null key on every backend.
      await store.saveTurnNode({ ...nodeB, label: null });
      const cleared = await store.getTurnNode(nodeB.id);
      expect(cleared?.label).toBeUndefined();
      expect("label" in (cleared ?? {})).toBe(false);

      // Transaction rollback restores both saveTurnNode and deleteTurnNode.
      await expect(
        store.withTransaction(async (tx) => {
          await tx.saveTurnNode({ ...nodeB, label: "rolled-back" });
          await tx.deleteTurnNode(nodeA.id);
          throw new Error("rollback-turn-nodes");
        }),
      ).rejects.toThrow("rollback-turn-nodes");
      expect((await store.listTurnNodes(sessionId)).map((n) => n.id)).toEqual([
        "node-a",
        "node-b",
      ]);
      expect((await store.getTurnNode(nodeB.id))?.label).toBeUndefined();

      await store.deleteTurnNode(nodeB.id);
      expect(await store.getTurnNode(nodeB.id)).toBeNull();
      expect((await store.listTurnNodes(sessionId)).map((n) => n.id)).toEqual([
        "node-a",
      ]);
    });

    it("preserves snapshot branchNodeId across getSnapshot, listSnapshots, and listSnapshotsPage", async () => {
      const sessionId = "sess-snap-branch-node";
      const otherSessionId = "sess-snap-branch-node-other";
      await store.createSession(makeSession({ id: sessionId }));
      await store.createSession(makeSession({ id: otherSessionId }));
      const earlierInSecondChunk = makeSnapshot({
        id: "snap-branch-0",
        sessionId,
        branchNodeId: "node-501",
        createdAt: ts(500),
      });
      const linked = makeSnapshot({
        id: "snap-branch-1",
        sessionId,
        branchNodeId: "node-1",
        createdAt: ts(1000),
      });
      const unlinked = makeSnapshot({
        id: "snap-branch-2",
        sessionId,
        createdAt: ts(2000),
      });
      const otherSessionSnap = makeSnapshot({
        id: "snap-branch-other",
        sessionId: otherSessionId,
        branchNodeId: "node-1",
        createdAt: ts(500),
      });
      await store.saveSnapshot(earlierInSecondChunk);
      await store.saveSnapshot(linked);
      await store.saveSnapshot(unlinked);
      await store.saveSnapshot(otherSessionSnap);

      expect((await store.getSnapshot(linked.id))?.branchNodeId).toBe("node-1");
      expect(
        (await store.getSnapshot(unlinked.id))?.branchNodeId,
      ).toBeUndefined();

      expect(
        (
          await store.listSnapshots(sessionId, {
            branchNodeIds: ["node-1", "node-1", "missing"],
          })
        ).map((row) => row.id),
      ).toEqual(["snap-branch-1"]);
      expect(
        await store.listSnapshots(sessionId, { branchNodeIds: [] }),
      ).toEqual([]);
      const crossChunkIds = [
        "node-1",
        ...Array.from({ length: 499 }, (_, index) => `missing-${index}`),
        "node-501",
      ];
      expect(
        (
          await store.listSnapshots(sessionId, {
            branchNodeIds: crossChunkIds,
          })
        ).map((row) => row.id),
      ).toEqual(["snap-branch-0", "snap-branch-1"]);

      const page = await store.listSnapshotsPage(sessionId, { limit: 10 });
      expect(page.map((row) => [row.id, row.branchNodeId])).toEqual([
        ["snap-branch-0", "node-501"],
        ["snap-branch-1", "node-1"],
        ["snap-branch-2", undefined],
      ]);
    });

    it("persists and updates session branch metadata identically across backends", async () => {
      const sessionId = "sess-branch-meta";
      await store.createSession(makeSession({ id: sessionId }));
      const initial = await store.getSession(sessionId);
      expect(initial).toMatchObject({
        activeNodeId: null,
        branchEpoch: 0,
        branchWriteWatermark: 0,
      });

      await store.updateSession(sessionId, {
        activeNodeId: "node-leaf",
        branchEpoch: 3,
        branchWriteWatermark: 99,
      });
      expect(await store.getSession(sessionId)).toMatchObject({
        activeNodeId: "node-leaf",
        branchEpoch: 3,
        branchWriteWatermark: 99,
      });

      await store.updateSession(sessionId, {
        activeNodeId: null,
        branchEpoch: undefined,
      });
      expect(await store.getSession(sessionId)).toMatchObject({
        activeNodeId: null,
        branchEpoch: 3,
        branchWriteWatermark: 99,
      });
    });
  });
}
