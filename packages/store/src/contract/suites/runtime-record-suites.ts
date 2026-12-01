import { beforeEach, describe, expect, it } from "vitest";
import type { DataStore } from "../../types.js";
import {
  id,
  makeInteractionRecord,
  makeMessage,
  makePlayerInput,
  makeRuntimeOutput,
  makeSession,
  makeSessionSummary,
  makeTraceEvent,
  makeTurnMessage,
  makeWorld,
  makeWorldDataImportLedger,
  ts,
} from "../test-fixtures.js";

export function registerRuntimeRecordStoreSuites(
  getStore: () => DataStore,
): void {
  let store: DataStore;

  beforeEach(() => {
    store = getStore();
  });

  describe("Message INSERT identity", () => {
    beforeEach(async () => {
      await store.createSession(makeSession({ id: "sess-1" }));
      await store.createSession(makeSession({ id: "sess-2" }));
    });

    it.each(["sess-1", "sess-2"])(
      "rejects a duplicate message ID in %s without replacing the original",
      async (sessionId) => {
        const original = makeMessage({
          id: "occupied",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        await store.addMessage(original);
        await expect(
          store.addMessage({ ...original, sessionId, content: "replacement" }),
        ).rejects.toThrow();
        expect(await store.listMessages("sess-1")).toEqual([original]);
        expect(await store.listMessages("sess-2")).toEqual([]);
      },
    );

    it("rolls back preceding writes on a duplicate INSERT and accepts a fresh transaction", async () => {
      const original = makeMessage({
        id: "occupied",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const preceding = makeMessage({
        id: "preceding",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      await store.addMessage(original);
      await expect(
        store.withTransaction(async (tx) => {
          await tx.addMessage(preceding);
          await tx.updateSession("sess-1", { status: "paused" });
          await tx.addMessage({ ...original, sessionId: "sess-2" });
        }),
      ).rejects.toThrow();
      expect(await store.listMessages("sess-1")).toEqual([original]);
      expect(await store.listMessages("sess-2")).toEqual([]);
      expect((await store.getSession("sess-1"))?.status).toBe("active");
      await store.withTransaction((tx) => tx.addMessage(preceding));
      expect(await store.listMessages("sess-1")).toEqual([original, preceding]);
    });

    it("restores message identity after savepoint rollback and session deletion", async () => {
      const original = makeMessage({
        id: "occupied",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const preceding = makeMessage({
        id: "preceding",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      await store.addMessage(original);
      await store.withTransaction(async (tx) => {
        await expect(
          tx.savepoint!(async (nested) => {
            await nested.addMessage(preceding);
            await nested.addMessage(original);
          }),
        ).rejects.toThrow();
        await tx.addMessage(preceding);
      });
      expect(await store.listMessages("sess-1")).toEqual([original, preceding]);
      await store.deleteSession("sess-1");
      await store.addMessage({ ...original, sessionId: "sess-2" });
      expect(await store.listMessages("sess-2")).toEqual([
        { ...original, sessionId: "sess-2" },
      ]);
    });

    it("keeps surviving message lookups correct after rolled-back and committed deletion", async () => {
      const createdAt = "2026-01-01T00:00:00.000Z";
      const first = makeMessage({
        id: "left-first",
        sessionId: "sess-1",
        role: "user",
        createdAt,
      });
      const second = makeMessage({
        id: "right-first",
        sessionId: "sess-2",
        role: "user",
        createdAt,
      });
      const third = makeMessage({
        id: "left-last",
        sessionId: "sess-1",
        role: "user",
        createdAt,
      });
      const fourth = makeMessage({
        id: "right-last",
        sessionId: "sess-2",
        role: "user",
        createdAt,
      });
      for (const message of [first, second, third, fourth])
        await store.addMessage(message);
      await expect(
        store.withTransaction(async (tx) => {
          await tx.deleteSession("sess-1");
          await tx.addMessage({ ...first, sessionId: "sess-2" });
          throw new Error("rollback deletion");
        }),
      ).rejects.toThrow("rollback deletion");
      await expect(store.addMessage(first)).rejects.toThrow();
      expect(await store.listMessages("sess-1")).toEqual([first, third]);
      await store.withTransaction(async (tx) => {
        await expect(
          tx.savepoint!(async (nested) => {
            await nested.deleteSession("sess-1");
            await nested.addMessage({ ...third, sessionId: "sess-2" });
            throw new Error("rollback savepoint deletion");
          }),
        ).rejects.toThrow("rollback savepoint deletion");
        await expect(
          tx.savepoint!((nested) => nested.addMessage(third)),
        ).rejects.toThrow();
      });
      await store.deleteSession("sess-1");
      const adopted = { ...fourth, metadata: { turnId: "after-delete" } };
      await store.commitPlayerInputMessage(adopted);
      await store.addMessage({ ...first, sessionId: "sess-2" });
      expect(await store.listMessages("sess-2")).toEqual([
        second,
        adopted,
        { ...first, sessionId: "sess-2" },
      ]);
    });

    it("admits only one concurrent INSERT and preserves same-time cursor order", async () => {
      const first = makeMessage({
        id: "z-first",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const second = makeMessage({
        id: "a-second",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const results = await Promise.allSettled([
        store.addMessage(first),
        store.addMessage({ ...first, sessionId: "sess-2" }),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      // The concurrent winner may belong to either session.
      const winner =
        (await store.listMessages("sess-1"))[0] ??
        (await store.listMessages("sess-2"))[0]!;
      await store.addMessage({ ...second, sessionId: winner.sessionId });
      const latest = await store.listMessagesPage(winner.sessionId, {
        limit: 1,
      });
      expect(latest.map((row) => row.id)).toEqual([second.id]);
      expect(
        await store.listMessagesPage(winner.sessionId, {
          limit: 1,
          before: latest[0],
        }),
      ).toEqual([winner]);
    });
  });

  describe("Player input message commits", () => {
    beforeEach(async () => {
      await store.createSession(makeSession({ id: "sess-1" }));
      await store.createSession(makeSession({ id: "sess-2" }));
    });

    it("adopts durable input by id, preserving timestamp and metadata", async () => {
      const input = makeMessage({ role: "user", metadata: { local: true } });
      await store.addMessage(input);
      await store.commitPlayerInputMessage({
        ...input,
        createdAt: "2099-01-01T00:00:00.000Z",
        metadata: { turnId: "committed" },
      });
      expect(await store.listMessages("sess-1")).toEqual([
        { ...input, metadata: { local: true, turnId: "committed" } },
      ]);
      expect(input.metadata).toEqual({ local: true });
    });

    it("keeps a submission's resolved actions in metadata", async () => {
      // A player's message carries the actions it submitted beside its turn.
      const actions = [
        {
          seatId: "main",
          kind: "say",
          actorId: "char-hero",
          text: "Open the gate.",
          source: "player",
        },
        {
          seatId: "main",
          kind: "act",
          text: "I plan to climb.",
          fields: { plan: "climb", steps: 3, ready: true, gear: ["rope"] },
          interaction: { turnId: "ask", interactionId: "plan", type: "form" },
          source: "player",
        },
      ];
      const adopted = makeMessage({ role: "user" });
      await store.addMessage(adopted);
      await store.commitPlayerInputMessage({
        ...adopted,
        metadata: { turnId: "committed", actions },
      });
      const inserted = makeMessage({
        role: "user",
        metadata: { turnId: "server-only", actions },
      });
      await store.commitPlayerInputMessage(inserted);
      expect(await store.listMessages("sess-1")).toEqual([
        { ...adopted, metadata: { turnId: "committed", actions } },
        inserted,
      ]);
    });

    it("keeps a story message's segments and presence in metadata", async () => {
      const metadata = {
        turnId: "turn-story",
        runtimeId: "narrator",
        kind: "story",
        segments: [
          { kind: "narration", text: "The rain stops." },
          {
            kind: "dialogue",
            speaker: "Aya",
            speakerId: "char-aya",
            text: '"Come on."\nShe turns away.',
          },
          {
            kind: "action",
            speaker: "Stranger",
            text: "The stranger steps back.",
          },
        ],
        presentCharacterIds: ["char-aya", "char-chen"],
        cues: {
          scene: "Old harbour",
          present: ["Chen Yuan", "Stranger"],
          mood: "tense",
        },
        yield: "user",
      };
      const message = makeMessage({
        content:
          'The rain stops.\n\n"Come on."\nShe turns away.\n\nThe stranger steps back.',
        metadata,
      });
      await store.addMessage(message);
      expect(await store.listMessages("sess-1")).toEqual([message]);
    });

    it("treats an identical same-turn commit as a no-op", async () => {
      const input = makeMessage({
        role: "user",
        metadata: { turnId: "same", local: true },
      });
      await store.addMessage(input);
      await store.commitPlayerInputMessage({
        ...input,
        metadata: { turnId: "same", local: false },
        createdAt: "2099-01-01T00:00:00.000Z",
      });
      expect(await store.listMessages("sess-1")).toEqual([input]);
    });

    it("inserts server-only input and preserves identical text with distinct ids", async () => {
      const input = makeMessage({
        role: "user",
        metadata: { turnId: "first" },
      });
      await store.commitPlayerInputMessage(input);
      await store.commitPlayerInputMessage({
        ...input,
        id: id(),
        metadata: { turnId: "second" },
      });
      expect(await store.listMessages("sess-1")).toHaveLength(2);
    });

    it.each(["session", "role", "content", "committed"])(
      "rejects occupied %s input ids without changing the row",
      async (mismatch) => {
        const input = makeMessage({
          role: mismatch === "role" ? "assistant" : "user",
          ...(mismatch === "committed" ? { metadata: { turnId: "old" } } : {}),
        });
        await store.addMessage(input);
        await expect(
          store.commitPlayerInputMessage({
            ...input,
            ...(mismatch === "session" ? { sessionId: "sess-2" } : {}),
            role: "user",
            ...(mismatch === "content" ? { content: "different" } : {}),
            metadata: { turnId: "new" },
          }),
        ).rejects.toThrow();
        expect(await store.listMessages("sess-1")).toEqual([input]);
        expect(await store.listMessages("sess-2")).toEqual([]);
      },
    );

    it("rolls back adoption and server-only insertion with the turn transaction", async () => {
      const input = makeMessage({ role: "user" });
      await store.addMessage(input);
      await expect(
        store.withTransaction(async (tx) => {
          await tx.commitPlayerInputMessage({
            ...input,
            metadata: { turnId: "rolled-back" },
          });
          await tx.commitPlayerInputMessage({
            ...input,
            id: id(),
            metadata: { turnId: "rolled-back" },
          });
          throw new Error("rollback input");
        }),
      ).rejects.toThrow("rollback input");
      expect(await store.listMessages("sess-1")).toEqual([input]);
    });

    it("allows only one concurrent adopter of an uncommitted id", async () => {
      const input = makeMessage({ role: "user" });
      await store.addMessage(input);
      const results = await Promise.allSettled(
        ["first", "second"].map((turnId) =>
          store.commitPlayerInputMessage({ ...input, metadata: { turnId } }),
        ),
      );
      expect(
        results.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        results.filter((result) => result.status === "rejected"),
      ).toHaveLength(1);
      const rows = await store.listMessages("sess-1");
      expect(rows).toHaveLength(1);
      expect(["first", "second"]).toContain(
        (rows[0]!.metadata as Record<string, unknown>).turnId,
      );
    });

    it("accepts concurrent identical same-turn commits", async () => {
      const input = makeMessage({ role: "user" });
      await store.addMessage(input);
      const committed = { ...input, metadata: { turnId: "same" } };
      await Promise.all([
        store.commitPlayerInputMessage(committed),
        store.commitPlayerInputMessage(committed),
      ]);
      expect(await store.listMessages("sess-1")).toEqual([committed]);
    });
  });

  describe("Worlds", () => {
    it("persists top-level dimensions and keeps projections aligned after replacement and removal", async () => {
      const original = {
        geography: {
          name: "Geography",
          schema: { type: "string" as const },
          initialValue: "Original",
        },
      };
      const replacement = {
        geography: {
          name: "Geography",
          schema: { type: "string" as const },
          initialValue: "Replacement",
        },
      };
      const world = makeWorld({ dimensions: original });
      await store.upsertWorld(world);
      let stored = (await store.getWorld(world.id))!;
      expect(stored.dimensions).toEqual(original);
      expect(stored.metadata?.dimensions).toEqual(original);
      await store.upsertWorld({
        ...stored,
        metadata: { ...stored.metadata, dimensions: replacement },
      });
      stored = (await store.getWorld(world.id))!;
      expect(stored.dimensions).toEqual(replacement);
      expect(stored.metadata?.dimensions).toEqual(replacement);
      await store.upsertWorld({
        ...stored,
        metadata: { dimensions: undefined },
      });
      stored = (await store.getWorld(world.id))!;
      expect(stored.dimensions).toBeUndefined();
      expect(stored.metadata?.dimensions).toBeUndefined();
    });
    it("atomically creates a world only once", async () => {
      const original = makeWorld({ name: "Original" });
      const replacement = makeWorld({
        id: original.id,
        name: "Replacement",
      });

      await expect(store.createWorld(original)).resolves.toBe(true);
      await expect(store.createWorld(replacement)).resolves.toBe(false);
      await expect(store.getWorld(original.id)).resolves.toEqual(original);
    });

    it("allows exactly one concurrent create for the same world id", async () => {
      const first = makeWorld({ name: "First" });
      const second = makeWorld({ id: first.id, name: "Second" });

      const results = await Promise.all([
        store.createWorld(first),
        store.createWorld(second),
      ]);

      expect(results.filter(Boolean)).toHaveLength(1);
      const stored = await store.getWorld(first.id);
      expect(stored).toEqual(results[0] ? first : second);
    });

    it("should upsert and retrieve a world", async () => {
      const world = makeWorld();
      await store.upsertWorld(world);
      const result = await store.getWorld(world.id);
      expect(result).toEqual(world);
    });

    it("maps metadata.dimensions onto the world dimensions field", async () => {
      const dimensions = {
        geography: {
          regions: ["North"],
        },
      };
      const world = makeWorld({
        metadata: {
          dimensions,
          source: "contract",
        },
      });
      await store.upsertWorld(world);
      const result = await store.getWorld(world.id);
      expect(result?.metadata).toEqual(world.metadata);
      expect(result?.dimensions).toEqual(dimensions);
    });

    it("should list all worlds", async () => {
      const w1 = makeWorld();
      const w2 = makeWorld();
      await store.upsertWorld(w1);
      await store.upsertWorld(w2);
      const list = await store.listWorlds();
      expect(list).toHaveLength(2);
    });

    it("should return null for unknown world", async () => {
      const result = await store.getWorld("nonexistent");
      expect(result).toBeNull();
    });

    it("should delete a world", async () => {
      const world = makeWorld();
      await store.upsertWorld(world);
      await store.deleteWorld(world.id);
      const result = await store.getWorld(world.id);
      expect(result).toBeNull();
    });
  });

  describe("TraceEvents", () => {
    it("should add and list trace events", async () => {
      const te = makeTraceEvent({ sessionId: "sess-1" });
      await store.addTraceEvent(te);
      const list = await store.listTraceEvents("sess-1");
      expect(list).toHaveLength(1);
      expect(list[0]).toEqual(te);
    });

    it("filters traces by execution and type before limiting", async () => {
      const first = makeTraceEvent({
        id: "z-start",
        sessionId: "sess-trace-query",
        turnId: "turn-a",
        type: "turn.started",
        createdAt: ts(0),
      });
      const second = makeTraceEvent({
        id: "a-start",
        sessionId: first.sessionId,
        turnId: "turn-b",
        type: "turn.started",
        createdAt: ts(0),
      });
      await store.addTraceEvent(first);
      await store.addTraceEvent(second);
      await store.addTraceEvent(
        makeTraceEvent({
          sessionId: first.sessionId,
          turnId: "turn-b",
          type: "llm.request",
          createdAt: ts(100),
        }),
      );
      expect(
        await store.queryTraceEvents(first.sessionId, {
          types: ["turn.started"],
          newestFirst: true,
          limit: 1,
        }),
      ).toEqual([second]);
      expect(
        await store.queryTraceEvents(first.sessionId, { turnId: "turn-a" }),
      ).toEqual([first]);
      expect(
        await store.queryTraceEvents(first.sessionId, {
          excludeTypes: ["llm.request"],
          newestFirst: true,
        }),
      ).toEqual([second, first]);
    });

    it("parity: listTraceEvents returns events sorted by createdAt", async () => {
      // Backend-divergence regression guard. SQL backends order by
      // `asc(createdAt)`; memory relied on push order and IDB on the
      // primary-key (random uuid) index order, so both returned effectively
      // random order under out-of-order inserts — breaking turn grouping on
      // the browser-local backend. Insert deliberately out of chronological
      // order to prove the read path sorts.
      const e1 = makeTraceEvent({ sessionId: "sess-te", createdAt: ts(0) });
      const e2 = makeTraceEvent({ sessionId: "sess-te", createdAt: ts(100) });
      const e3 = makeTraceEvent({ sessionId: "sess-te", createdAt: ts(200) });
      await store.addTraceEvent(e2);
      await store.addTraceEvent(e3);
      await store.addTraceEvent(e1);
      const list = await store.listTraceEvents("sess-te");
      expect(list.map((e) => e.id)).toEqual([e1.id, e2.id, e3.id]);
    });

    it("parity: listTraceEvents pages a stable chronological window", async () => {
      const e1 = makeTraceEvent({ sessionId: "sess-te-pg", createdAt: ts(10) });
      const e2 = makeTraceEvent({ sessionId: "sess-te-pg", createdAt: ts(20) });
      const e3 = makeTraceEvent({ sessionId: "sess-te-pg", createdAt: ts(30) });
      await store.addTraceEvent(e3);
      await store.addTraceEvent(e1);
      await store.addTraceEvent(e2);

      const first2 = await store.listTraceEvents("sess-te-pg", { limit: 2 });
      expect(first2.map((e) => e.id)).toEqual([e1.id, e2.id]);

      const page2 = await store.listTraceEvents("sess-te-pg", {
        limit: 2,
        offset: 2,
      });
      expect(page2.map((e) => e.id)).toEqual([e3.id]);
    });

    it("listTraceEventsPage returns the newest window then pages older by cursor", async () => {
      const e1 = makeTraceEvent({ sessionId: "sess-tep", createdAt: ts(10) });
      const e2 = makeTraceEvent({ sessionId: "sess-tep", createdAt: ts(20) });
      const e3 = makeTraceEvent({ sessionId: "sess-tep", createdAt: ts(30) });
      await store.addTraceEvent(e2);
      await store.addTraceEvent(e3);
      await store.addTraceEvent(e1);

      const newest = await store.listTraceEventsPage("sess-tep", { limit: 2 });
      expect(newest.map((e) => e.id)).toEqual([e2.id, e3.id]);

      const older = await store.listTraceEventsPage("sess-tep", {
        limit: 5,
        before: { createdAt: newest[0]!.createdAt, id: newest[0]!.id },
      });
      expect(older.map((e) => e.id)).toEqual([e1.id]);
    });

    it("listTraceEventsPage preserves write order for createdAt ties", async () => {
      const same = ts(7);
      const a = makeTraceEvent({
        sessionId: "sess-tep-tie",
        id: "te-a",
        createdAt: same,
      });
      const b = makeTraceEvent({
        sessionId: "sess-tep-tie",
        id: "te-b",
        createdAt: same,
      });
      await store.addTraceEvent(b);
      await store.addTraceEvent(a);
      const page1 = await store.listTraceEventsPage("sess-tep-tie", {
        limit: 1,
      });
      expect(page1.map((e) => e.id)).toEqual(["te-a"]);
      const page2 = await store.listTraceEventsPage("sess-tep-tie", {
        limit: 1,
        before: { createdAt: page1[0]!.createdAt, id: page1[0]!.id },
      });
      expect(page2.map((e) => e.id)).toEqual(["te-b"]);
    });
  });

  describe("RuntimeOutputs", () => {
    it("should save and get a runtime output by id", async () => {
      const ro = makeRuntimeOutput({ sessionId: "sess-1" });
      await store.saveRuntimeOutput(ro);
      const fetched = await store.getRuntimeOutput("sess-1", ro.id);
      expect(fetched).toBeTruthy();
      expect(fetched?.id).toBe(ro.id);
      expect(fetched?.runtimeId).toBe("narrator");
    });

    it("should return null for unknown runtime output", async () => {
      const missing = await store.getRuntimeOutput("sess-1", "nonexistent");
      expect(missing).toBeNull();
    });

    it("should filter by sessionId", async () => {
      await store.saveRuntimeOutput(makeRuntimeOutput({ sessionId: "sess-1" }));
      await store.saveRuntimeOutput(makeRuntimeOutput({ sessionId: "sess-2" }));
      const list = await store.listRuntimeOutputs("sess-1");
      expect(list).toHaveLength(1);
      expect(list[0]!.sessionId).toBe("sess-1");
    });

    it("should filter by runtimeId", async () => {
      await store.saveRuntimeOutput(
        makeRuntimeOutput({ sessionId: "sess-1", runtimeId: "narrator" }),
      );
      await store.saveRuntimeOutput(
        makeRuntimeOutput({ sessionId: "sess-1", runtimeId: "guide" }),
      );
      const list = await store.listRuntimeOutputs("sess-1", {
        runtimeId: "guide",
      });
      expect(list).toHaveLength(1);
      expect(list[0]!.runtimeId).toBe("guide");
    });

    it("should filter by pluginId", async () => {
      await store.saveRuntimeOutput(
        makeRuntimeOutput({ sessionId: "sess-1", pluginId: "narrator" }),
      );
      await store.saveRuntimeOutput(
        makeRuntimeOutput({ sessionId: "sess-1", pluginId: "guide" }),
      );
      const list = await store.listRuntimeOutputs("sess-1", {
        pluginId: "guide",
      });
      expect(list).toHaveLength(1);
      expect(list[0]!.pluginId).toBe("guide");
    });

    it("should return results in newest-first order", async () => {
      const t1 = ts(100);
      const t2 = ts(300);
      const t3 = ts(200);
      await store.saveRuntimeOutput(
        makeRuntimeOutput({ sessionId: "sess-ord", timestamp: t1 }),
      );
      await store.saveRuntimeOutput(
        makeRuntimeOutput({ sessionId: "sess-ord", timestamp: t2 }),
      );
      await store.saveRuntimeOutput(
        makeRuntimeOutput({ sessionId: "sess-ord", timestamp: t3 }),
      );
      const list = await store.listRuntimeOutputs("sess-ord");
      expect(list).toHaveLength(3);
      expect(list[0]!.timestamp).toBe(t2);
      expect(list[1]!.timestamp).toBe(t3);
      expect(list[2]!.timestamp).toBe(t1);
    });

    it("should respect limit", async () => {
      for (let i = 0; i < 5; i++) {
        await store.saveRuntimeOutput(
          makeRuntimeOutput({ sessionId: "sess-lim", timestamp: ts(i * 10) }),
        );
      }
      const list = await store.listRuntimeOutputs("sess-lim", { limit: 2 });
      expect(list).toHaveLength(2);
    });

    it("should filter by sinceTimestamp", async () => {
      const tEarly = ts(100);
      const tLate = ts(500);
      const tMid = ts(200);
      await store.saveRuntimeOutput(
        makeRuntimeOutput({ sessionId: "sess-since", timestamp: tEarly }),
      );
      await store.saveRuntimeOutput(
        makeRuntimeOutput({ sessionId: "sess-since", timestamp: tLate }),
      );
      const list = await store.listRuntimeOutputs("sess-since", {
        sinceTimestamp: tMid,
      });
      expect(list).toHaveLength(1);
      expect(list[0]!.timestamp).toBe(tLate);
    });
  });

  describe("InteractionRecords", () => {
    it("should save and list interaction records", async () => {
      const ir = makeInteractionRecord({ sessionId: "sess-ir" });
      await store.saveInteractionRecord(ir);
      const list = await store.listInteractionRecords("sess-ir");
      expect(list).toHaveLength(1);
      expect(list[0]!.id).toBe(ir.id);
      expect(list[0]!.type).toBe("message");
    });

    it("should filter by sessionId", async () => {
      await store.saveInteractionRecord(
        makeInteractionRecord({ sessionId: "sess-1" }),
      );
      await store.saveInteractionRecord(
        makeInteractionRecord({ sessionId: "sess-2" }),
      );
      const list = await store.listInteractionRecords("sess-1");
      expect(list).toHaveLength(1);
    });

    it("should filter by type", async () => {
      await store.saveInteractionRecord(
        makeInteractionRecord({ sessionId: "sess-t", type: "message" }),
      );
      await store.saveInteractionRecord(
        makeInteractionRecord({ sessionId: "sess-t", type: "form-submit" }),
      );
      const list = await store.listInteractionRecords("sess-t", {
        type: "form-submit",
      });
      expect(list).toHaveLength(1);
      expect(list[0]!.type).toBe("form-submit");
    });

    it("should filter by source", async () => {
      await store.saveInteractionRecord(
        makeInteractionRecord({ sessionId: "sess-s", source: "player" }),
      );
      await store.saveInteractionRecord(
        makeInteractionRecord({ sessionId: "sess-s", source: "plugin-ui" }),
      );
      const list = await store.listInteractionRecords("sess-s", {
        source: "plugin-ui",
      });
      expect(list).toHaveLength(1);
      expect(list[0]!.source).toBe("plugin-ui");
    });

    it("should return records in newest-first order", async () => {
      const tEarly = ts(100);
      const tLate = ts(300);
      await store.saveInteractionRecord(
        makeInteractionRecord({
          sessionId: "sess-ord-ir",
          timestamp: tEarly,
        }),
      );
      await store.saveInteractionRecord(
        makeInteractionRecord({ sessionId: "sess-ord-ir", timestamp: tLate }),
      );
      const list = await store.listInteractionRecords("sess-ord-ir");
      expect(list[0]!.timestamp).toBe(tLate);
    });

    it("should respect limit", async () => {
      for (let i = 0; i < 4; i++) {
        await store.saveInteractionRecord(
          makeInteractionRecord({
            sessionId: "sess-lim-ir",
            timestamp: ts(i * 10),
          }),
        );
      }
      const list = await store.listInteractionRecords("sess-lim-ir", {
        limit: 2,
      });
      expect(list).toHaveLength(2);
    });
  });

  describe("TurnMessages", () => {
    it("lists two messages of one millisecond in pipeline order, then by ID", async () => {
      const at = "2026-01-01T00:00:00.000Z";
      const message = (id: string, order: number, createdAt = at) =>
        makeTurnMessage({ id, sessionId: "sess-tie", order, createdAt });
      // Appended against the order they must list in.
      await store.appendTurnMessage(message("m-post", 700));
      await store.appendTurnMessage(message("m-story-b", 500));
      await store.appendTurnMessage(message("m-story-a", 500));
      await store.appendTurnMessage(message("m-player", 0));
      await store.appendTurnMessage(
        message("m-earlier", 900, "2025-12-31T00:00:00.000Z"),
      );

      const expected = [
        "m-earlier",
        "m-player",
        "m-story-a",
        "m-story-b",
        "m-post",
      ];
      expect(
        (await store.listTurnMessages("sess-tie")).map((row) => row.id),
      ).toEqual(expected);
      expect(
        (await store.listUncompactedTurnMessages("sess-tie")).map(
          (row) => row.id,
        ),
      ).toEqual(expected);
    });

    it("should appendTurnMessage and listTurnMessages", async () => {
      const m1 = makeTurnMessage({ sessionId: "sess-1", createdAt: ts(0) });
      const m2 = makeTurnMessage({ sessionId: "sess-1", createdAt: ts(100) });
      await store.appendTurnMessage(m1);
      await store.appendTurnMessage(m2);
      const list = await store.listTurnMessages("sess-1");
      expect(list).toHaveLength(2);
      expect(list[0]!.id).toBe(m1.id);
      expect(list[1]!.id).toBe(m2.id);
    });

    it("parity: appendTurnMessage rejects a duplicate id and keeps the original", async () => {
      const original = makeTurnMessage({
        sessionId: "sess-dup",
        content: "original",
      });
      await store.appendTurnMessage(original);
      await expect(
        store.appendTurnMessage({ ...original, content: "replacement" }),
      ).rejects.toThrow();
      const list = await store.listTurnMessages("sess-dup");
      expect(list).toHaveLength(1);
      expect(list[0]!.content).toBe("original");
    });

    it("should filter by sessionId", async () => {
      const m1 = makeTurnMessage({ sessionId: "sess-1" });
      const m2 = makeTurnMessage({ sessionId: "sess-2" });
      await store.appendTurnMessage(m1);
      await store.appendTurnMessage(m2);
      const list = await store.listTurnMessages("sess-1");
      expect(list).toHaveLength(1);
      expect(list[0]!.id).toBe(m1.id);
    });

    it("listTurnMessages with turnId returns that turn's messages only, in order", async () => {
      const rows = [
        makeTurnMessage({
          sessionId: "sess-turn",
          turnId: "t1",
          createdAt: ts(0),
        }),
        makeTurnMessage({
          sessionId: "sess-turn",
          turnId: "t2",
          createdAt: ts(100),
        }),
        makeTurnMessage({
          sessionId: "sess-turn",
          turnId: "t1",
          createdAt: ts(200),
        }),
        makeTurnMessage({
          sessionId: "sess-other",
          turnId: "t1",
          createdAt: ts(50),
        }),
      ];
      for (const row of rows) await store.appendTurnMessage(row);
      expect(
        (await store.listTurnMessages("sess-turn", { turnId: "t1" })).map(
          (row) => row.id,
        ),
      ).toEqual([rows[0]!.id, rows[2]!.id]);
      expect(
        (
          await store.listTurnMessages("sess-turn", { turnId: "t1", limit: 1 })
        ).map((row) => row.id),
      ).toEqual([rows[0]!.id]);
      expect(
        await store.listTurnMessages("sess-turn", { turnId: "missing" }),
      ).toEqual([]);
      expect(await store.listTurnMessages("sess-turn")).toHaveLength(3);
    });

    it("should return messages sorted by createdAt", async () => {
      const m1 = makeTurnMessage({
        sessionId: "sess-1",
        order: 100,
        createdAt: ts(200),
      });
      const m2 = makeTurnMessage({
        sessionId: "sess-1",
        order: 900,
        createdAt: ts(0),
      });
      const m3 = makeTurnMessage({
        sessionId: "sess-1",
        order: 500,
        createdAt: ts(100),
      });
      await store.appendTurnMessage(m1);
      await store.appendTurnMessage(m2);
      await store.appendTurnMessage(m3);
      const list = await store.listTurnMessages("sess-1");
      expect(list).toHaveLength(3);
      expect(list[0]!.id).toBe(m2.id);
      expect(list[1]!.id).toBe(m3.id);
      expect(list[2]!.id).toBe(m1.id);
    });

    it("parity: appendTurnMessage persists a non-null compactedAtTurnId", async () => {
      // Backend-divergence regression guard: every backend must round-trip a
      // turn message that already carries `compactedAtTurnId`. The legacy
      // SQLite `appendTurnMessage` silently dropped the column (NULL default),
      // while PG/memory/idb preserved it — a real data-loss bug.
      const m = makeTurnMessage({
        sessionId: "sess-compacted",
        id: id(),
        compactedAtTurnId: "summary-preexisting",
      });
      await store.appendTurnMessage(m);
      const list = await store.listTurnMessages("sess-compacted");
      expect(list).toHaveLength(1);
      expect(list[0]!.compactedAtTurnId).toBe("summary-preexisting");
    });

    it("listUncompactedTurnMessages returns only the raw suffix, oldest-first", async () => {
      const compacted1 = makeTurnMessage({
        sessionId: "sess-unc",
        createdAt: ts(10),
        compactedAtTurnId: "summary-1",
      });
      const compacted2 = makeTurnMessage({
        sessionId: "sess-unc",
        createdAt: ts(20),
        compactedAtTurnId: "summary-1",
      });
      const raw1 = makeTurnMessage({
        sessionId: "sess-unc",
        createdAt: ts(40),
      });
      const raw2 = makeTurnMessage({
        sessionId: "sess-unc",
        createdAt: ts(30),
      });
      const otherSession = makeTurnMessage({
        sessionId: "sess-other",
        createdAt: ts(50),
      });
      await store.appendTurnMessage(compacted1);
      await store.appendTurnMessage(compacted2);
      await store.appendTurnMessage(raw1);
      await store.appendTurnMessage(raw2);
      await store.appendTurnMessage(otherSession);

      const list = await store.listUncompactedTurnMessages("sess-unc");
      expect(list.map((m) => m.id)).toEqual([raw2.id, raw1.id]);
    });

    it("listUncompactedTurnMessages reflects tagTurnMessagesCompacted", async () => {
      const m1 = makeTurnMessage({
        sessionId: "sess-unc-tag",
        createdAt: ts(10),
      });
      const m2 = makeTurnMessage({
        sessionId: "sess-unc-tag",
        createdAt: ts(20),
      });
      await store.appendTurnMessage(m1);
      await store.appendTurnMessage(m2);
      await store.tagTurnMessagesCompacted(
        "sess-unc-tag",
        [m1.id],
        "summary-x",
      );

      const list = await store.listUncompactedTurnMessages("sess-unc-tag");
      expect(list.map((m) => m.id)).toEqual([m2.id]);
    });

    it("listCompactedTurnMessageTags pairs each compacted message with its summary, oldest-first", async () => {
      const later = makeTurnMessage({
        sessionId: "sess-tags",
        createdAt: ts(20),
        compactedAtTurnId: "summary-2",
      });
      const earlier = makeTurnMessage({
        sessionId: "sess-tags",
        createdAt: ts(10),
        compactedAtTurnId: "summary-1",
      });
      const raw = makeTurnMessage({
        sessionId: "sess-tags",
        createdAt: ts(30),
      });
      const tagged = makeTurnMessage({
        sessionId: "sess-tags",
        createdAt: ts(25),
      });
      const otherSession = makeTurnMessage({
        sessionId: "sess-tags-other",
        createdAt: ts(5),
        compactedAtTurnId: "summary-9",
      });
      for (const message of [later, earlier, raw, tagged, otherSession])
        await store.appendTurnMessage(message);
      await store.tagTurnMessagesCompacted(
        "sess-tags",
        [tagged.id],
        "summary-3",
      );

      expect(await store.listCompactedTurnMessageTags("sess-tags")).toEqual([
        { id: earlier.id, summaryId: "summary-1" },
        { id: later.id, summaryId: "summary-2" },
        { id: tagged.id, summaryId: "summary-3" },
      ]);
      expect(
        await store.listCompactedTurnMessageTags("sess-tags-none"),
      ).toEqual([]);
    });

    it("getTurnMessageStats counts player messages over the full log", async () => {
      await store.appendTurnMessage(
        makeTurnMessage({
          sessionId: "sess-stats",
          sourceType: "player",
          role: "user",
          createdAt: ts(10),
        }),
      );
      await store.appendTurnMessage(
        makeTurnMessage({
          sessionId: "sess-stats",
          sourceType: "player",
          role: "user",
          createdAt: ts(20),
          // Compacted rows still count toward the aggregates.
          compactedAtTurnId: "summary-1",
        }),
      );
      await store.appendTurnMessage(
        makeTurnMessage({
          sessionId: "sess-stats",
          sourceRuntimeId: "demo/narrator",
          createdAt: ts(30),
        }),
      );
      await store.appendTurnMessage(
        makeTurnMessage({
          sessionId: "sess-stats",
          sourceRuntimeId: "demo/narrator",
          createdAt: ts(40),
        }),
      );
      await store.appendTurnMessage(
        makeTurnMessage({
          sessionId: "sess-stats",
          sourceRuntimeId: "demo/codex",
          createdAt: ts(50),
        }),
      );
      // Runtime rows without a sourceRuntimeId and other sessions are ignored.
      await store.appendTurnMessage(
        makeTurnMessage({ sessionId: "sess-stats", createdAt: ts(60) }),
      );
      await store.appendTurnMessage(
        makeTurnMessage({
          sessionId: "sess-other",
          sourceType: "player",
          role: "user",
          createdAt: ts(70),
        }),
      );

      const stats = await store.getTurnMessageStats("sess-stats");
      expect(stats).toEqual({ playerMessageCount: 2 });
    });

    it("listTurnMessagesAfter walks the log in save order, not createdAt order", async () => {
      // A background execution takes its timestamps while it runs and can be
      // saved after a later turn: m-old is saved last with the oldest time.
      const later = makeTurnMessage({
        id: "after-later",
        sessionId: "sess-after",
        createdAt: ts(30),
      });
      const middle = makeTurnMessage({
        id: "after-middle",
        sessionId: "sess-after",
        createdAt: ts(20),
      });
      const old = makeTurnMessage({
        id: "after-old",
        sessionId: "sess-after",
        createdAt: ts(10),
      });
      await store.appendTurnMessage(later);
      await store.appendTurnMessage(middle);
      await store.appendTurnMessage(
        makeTurnMessage({ sessionId: "sess-other" }),
      );

      // Null cursor ⇒ from the start, capped at limit.
      const first = await store.listTurnMessagesAfter("sess-after", null, 1);
      expect(first).toEqual([{ ...later, writeSeq: 1 }]);
      const read = await store.listTurnMessagesAfter("sess-after", null, 10);
      expect(read.map((m) => [m.id, m.writeSeq])).toEqual([
        ["after-later", 1],
        ["after-middle", 2],
      ]);

      // Saved after a reader reached the tail: still past its cursor.
      await store.appendTurnMessage(old);
      expect(
        (await store.listTurnMessagesAfter("sess-after", 2, 10)).map((m) => [
          m.id,
          m.writeSeq,
        ]),
      ).toEqual([["after-old", 3]]);
      // The timeline itself stays in createdAt order, without the save order.
      const timeline = await store.listTurnMessages("sess-after");
      expect(timeline.map((m) => m.id)).toEqual([
        "after-old",
        "after-middle",
        "after-later",
      ]);
      expect(timeline[0]).toEqual(old);

      // Cursor at the tail ⇒ empty; limit <= 0 ⇒ empty.
      expect(await store.listTurnMessagesAfter("sess-after", 3, 10)).toEqual(
        [],
      );
      expect(await store.listTurnMessagesAfter("sess-after", null, 0)).toEqual(
        [],
      );
    });

    it("getTurnMessageStats returns zeroed stats for an empty session", async () => {
      const stats = await store.getTurnMessageStats("sess-none");
      expect(stats).toEqual({ playerMessageCount: 0 });
    });

    it("should support pagination with limit and offset", async () => {
      const m1 = makeTurnMessage({ sessionId: "sess-pg", createdAt: ts(10) });
      const m2 = makeTurnMessage({ sessionId: "sess-pg", createdAt: ts(20) });
      const m3 = makeTurnMessage({ sessionId: "sess-pg", createdAt: ts(30) });
      const m4 = makeTurnMessage({ sessionId: "sess-pg", createdAt: ts(40) });
      await store.appendTurnMessage(m1);
      await store.appendTurnMessage(m2);
      await store.appendTurnMessage(m3);
      await store.appendTurnMessage(m4);

      // limit only
      const first2 = await store.listTurnMessages("sess-pg", { limit: 2 });
      expect(first2).toHaveLength(2);
      expect(first2[0]!.id).toBe(m1.id);
      expect(first2[1]!.id).toBe(m2.id);

      // limit + offset
      const page2 = await store.listTurnMessages("sess-pg", {
        limit: 2,
        offset: 2,
      });
      expect(page2).toHaveLength(2);
      expect(page2[0]!.id).toBe(m3.id);
      expect(page2[1]!.id).toBe(m4.id);

      // offset beyond end
      const empty = await store.listTurnMessages("sess-pg", {
        limit: 10,
        offset: 100,
      });
      expect(empty).toHaveLength(0);
    });

    it("listRecentTurnMessages returns the newest N, oldest-first", async () => {
      const m1 = makeTurnMessage({ sessionId: "sess-tail", createdAt: ts(10) });
      const m2 = makeTurnMessage({ sessionId: "sess-tail", createdAt: ts(20) });
      const m3 = makeTurnMessage({ sessionId: "sess-tail", createdAt: ts(30) });
      const m4 = makeTurnMessage({ sessionId: "sess-tail", createdAt: ts(40) });
      // Insert out of chronological order to prove the query orders by createdAt,
      // not by insertion order.
      await store.appendTurnMessage(m3);
      await store.appendTurnMessage(m1);
      await store.appendTurnMessage(m4);
      await store.appendTurnMessage(m2);

      // Newest 2 → the tail of the ascending list, still oldest-first.
      const recent2 = await store.listRecentTurnMessages("sess-tail", 2);
      expect(recent2.map((m) => m.id)).toEqual([m3.id, m4.id]);

      // Limit larger than the row count returns everything (ascending).
      const all = await store.listRecentTurnMessages("sess-tail", 10);
      expect(all.map((m) => m.id)).toEqual([m1.id, m2.id, m3.id, m4.id]);
    });

    it("listRecentTurnMessages returns [] for a non-positive limit", async () => {
      await store.appendTurnMessage(
        makeTurnMessage({ sessionId: "sess-tail-zero", createdAt: ts(0) }),
      );
      expect(await store.listRecentTurnMessages("sess-tail-zero", 0)).toEqual(
        [],
      );
      expect(await store.listRecentTurnMessages("sess-tail-zero", -5)).toEqual(
        [],
      );
    });

    it("listRecentTurnMessages filters by sessionId", async () => {
      await store.appendTurnMessage(
        makeTurnMessage({ sessionId: "sess-tail-a", createdAt: ts(0) }),
      );
      await store.appendTurnMessage(
        makeTurnMessage({ sessionId: "sess-tail-b", createdAt: ts(0) }),
      );
      const a = await store.listRecentTurnMessages("sess-tail-a", 10);
      expect(a).toHaveLength(1);
      expect(a[0]!.sessionId).toBe("sess-tail-a");
    });
  });

  describe("PlayerInputs", () => {
    it("reads only the latest submission with deterministic timestamp ties and session isolation", async () => {
      const oldest = makePlayerInput({
        id: "oldest",
        sessionId: "latest-input",
        createdAt: ts(0),
      });
      const tiedA = makePlayerInput({
        id: "tie-a",
        sessionId: "latest-input",
        createdAt: ts(1),
      });
      const tiedZ = makePlayerInput({
        id: "tie-z",
        sessionId: "latest-input",
        createdAt: ts(1),
      });
      const foreign = makePlayerInput({
        id: "foreign",
        sessionId: "foreign-input",
        createdAt: ts(2),
      });
      for (const row of [tiedZ, foreign, oldest, tiedA])
        await store.savePlayerInput(row);
      expect(await store.getLatestPlayerInput("latest-input")).toEqual(tiedZ);
      expect(await store.getLatestPlayerInput("missing-input")).toBeNull();
    });

    it("discards only the named answers in one session and rolls the discard back on failure", async () => {
      const first = makePlayerInput({ sessionId: "answers" });
      const kept = makePlayerInput({ sessionId: "answers" });
      const foreign = makePlayerInput({ sessionId: "another-session" });
      for (const row of [first, kept, foreign])
        await store.savePlayerInput(row);
      const ids = [first.id, foreign.id];
      await expect(
        store.withTransaction(async (tx) => {
          await tx.deletePlayerInputs(first.sessionId, ids);
          expect(await tx.listPlayerInputs(first.sessionId)).toEqual([kept]);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await store.listPlayerInputs(first.sessionId)).toContainEqual(
        first,
      );
      await store.deletePlayerInputs(first.sessionId, ids);
      expect(await store.listPlayerInputs(first.sessionId)).toEqual([kept]);
      expect(await store.listPlayerInputs(foreign.sessionId)).toEqual([
        foreign,
      ]);
    });

    it("should listPlayerInputs for a session", async () => {
      const i1 = makePlayerInput({ sessionId: "sess-1", formId: "form-a" });
      const i2 = makePlayerInput({ sessionId: "sess-1", formId: "form-b" });
      const i3 = makePlayerInput({ sessionId: "sess-2", formId: "form-c" });
      await store.savePlayerInput(i1);
      await store.savePlayerInput(i2);
      await store.savePlayerInput(i3);
      const list = await store.listPlayerInputs("sess-1");
      expect(list).toHaveLength(2);
      expect(list.map((r) => r.id)).toContain(i1.id);
      expect(list.map((r) => r.id)).toContain(i2.id);
    });
  });

  describe("WorldDataImportLedger", () => {
    it("saves a batch and lists rows sorted by importedAt then id", async () => {
      const first = makeWorldDataImportLedger({
        id: "ledger-a",
        sessionId: "ledger-batch",
        importedAt: ts(0),
        derivedFrom: ["source-root"],
      });
      const second = makeWorldDataImportLedger({
        id: "ledger-b",
        sessionId: "ledger-batch",
        target: "plugin-data",
        pluginId: undefined,
        namespace: undefined,
        key: undefined,
        schemaRef: undefined,
        derivedFrom: undefined,
        importedAt: ts(0),
        managed: false,
      });

      await store.saveWorldDataImportLedgerBatch([second, first]);

      const list = await store.listWorldDataImportLedger("ledger-batch");
      expect(list.map((r) => r.id)).toEqual(["ledger-a", "ledger-b"]);
      expect(list[0]!.derivedFrom).toEqual(["source-root"]);
      expect(list[1]!.pluginId).toBeUndefined();
      expect(list[1]!.managed).toBe(false);
    });

    it("isolates rows by sessionId", async () => {
      await store.saveWorldDataImportLedgerBatch([
        makeWorldDataImportLedger({
          id: "ledger-session-a",
          sessionId: "ledger-A",
        }),
        makeWorldDataImportLedger({
          id: "ledger-session-b",
          sessionId: "ledger-B",
        }),
      ]);

      const a = await store.listWorldDataImportLedger("ledger-A");
      const b = await store.listWorldDataImportLedger("ledger-B");
      expect(a.map((r) => r.id)).toEqual(["ledger-session-a"]);
      expect(b.map((r) => r.id)).toEqual(["ledger-session-b"]);
    });

    it("deletes one ledger row by sessionId and id", async () => {
      await store.saveWorldDataImportLedgerBatch([
        makeWorldDataImportLedger({
          id: "ledger-delete",
          sessionId: "ledger-delete-session",
        }),
        makeWorldDataImportLedger({
          id: "ledger-keep",
          sessionId: "ledger-delete-other",
        }),
      ]);

      await store.deleteWorldDataImportLedger(
        "ledger-delete-session",
        "ledger-delete",
      );
      await store.deleteWorldDataImportLedger(
        "ledger-delete-session",
        "ledger-keep",
      );

      expect(
        await store.listWorldDataImportLedger("ledger-delete-session"),
      ).toEqual([]);
      expect(
        (await store.listWorldDataImportLedger("ledger-delete-other")).map(
          (r) => r.id,
        ),
      ).toEqual(["ledger-keep"]);
    });
  });

  describe("SessionSummaries", () => {
    it("should saveSessionSummary and listSessionSummaries", async () => {
      const s = makeSessionSummary({ sessionId: "sess-sum-1" });
      await store.saveSessionSummary(s);
      const list = await store.listSessionSummaries("sess-sum-1");
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        id: s.id,
        sessionId: s.sessionId,
        content: s.content,
        focusSections: s.focusSections,
      });
    });

    it("should return empty list for unknown session", async () => {
      const list = await store.listSessionSummaries("nonexistent-session");
      expect(list).toHaveLength(0);
    });

    it("should filter summaries by sessionId", async () => {
      const s1 = makeSessionSummary({ sessionId: "sess-sum-filter-1" });
      const s2 = makeSessionSummary({ sessionId: "sess-sum-filter-2" });
      await store.saveSessionSummary(s1);
      await store.saveSessionSummary(s2);
      const list1 = await store.listSessionSummaries("sess-sum-filter-1");
      expect(list1).toHaveLength(1);
      expect(list1[0]!.id).toBe(s1.id);
    });

    it("lists summaries chronologically with id as the tie-break", async () => {
      const sessionId = "sess-sum-order";
      await store.saveSessionSummary(
        makeSessionSummary({
          id: "z-earlier",
          sessionId,
          content: "earlier",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await store.saveSessionSummary(
        makeSessionSummary({
          id: "a-later",
          sessionId,
          content: "later",
          createdAt: "2026-01-02T00:00:00.000Z",
        }),
      );
      await store.saveSessionSummary(
        makeSessionSummary({
          id: "b-same-time",
          sessionId,
          content: "same-time-b",
          createdAt: "2026-01-02T00:00:00.000Z",
        }),
      );

      const list = await store.listSessionSummaries(sessionId);
      expect(list.map((summary) => summary.id)).toEqual([
        "z-earlier",
        "a-later",
        "b-same-time",
      ]);
    });

    it("should deleteSessionSummaries by sessionId", async () => {
      const s1 = makeSessionSummary({ sessionId: "sess-sum-del" });
      const s2 = makeSessionSummary({ sessionId: "sess-sum-del" });
      await store.saveSessionSummary(s1);
      await store.saveSessionSummary(s2);
      await store.deleteSessionSummaries("sess-sum-del");
      const list = await store.listSessionSummaries("sess-sum-del");
      expect(list).toHaveLength(0);
    });

    it("should not delete summaries for other sessions", async () => {
      const keep = makeSessionSummary({ sessionId: "sess-sum-keep" });
      const del = makeSessionSummary({ sessionId: "sess-sum-nodel" });
      await store.saveSessionSummary(keep);
      await store.saveSessionSummary(del);
      await store.deleteSessionSummaries("sess-sum-nodel");
      const list = await store.listSessionSummaries("sess-sum-keep");
      expect(list).toHaveLength(1);
    });

    it("should tagTurnMessagesCompacted — set compactedAtTurnId", async () => {
      const m1 = makeTurnMessage({ sessionId: "sess-tag-1", id: id() });
      const m2 = makeTurnMessage({ sessionId: "sess-tag-1", id: id() });
      await store.appendTurnMessage(m1);
      await store.appendTurnMessage(m2);

      const summaryId = "summary-abc";
      await store.tagTurnMessagesCompacted(
        "sess-tag-1",
        [m1.id, m2.id],
        summaryId,
      );

      const messages = await store.listTurnMessages("sess-tag-1");
      for (const msg of messages) {
        expect(msg.compactedAtTurnId).toBe(summaryId);
      }
    });

    it("parity: tagTurnMessagesCompacted with no messageIds is a no-op", async () => {
      // Every backend must treat an empty id list as a no-op (no error, no
      // mutation). Guards the shared early-return that previously existed only
      // in the PG backend.
      const m = makeTurnMessage({ sessionId: "sess-tag-empty", id: id() });
      await store.appendTurnMessage(m);
      await store.tagTurnMessagesCompacted(
        "sess-tag-empty",
        [],
        "summary-noop",
      );
      const messages = await store.listTurnMessages("sess-tag-empty");
      expect(messages).toHaveLength(1);
      expect(messages[0]!.compactedAtTurnId).toBeUndefined();
    });

    it("retagCompactedTurnMessages only repoints already-compacted rows in the session", async () => {
      const old = makeTurnMessage({
        sessionId: "sess-retag",
        id: id(),
        compactedAtTurnId: "summary-old",
      });
      const fresh = makeTurnMessage({ sessionId: "sess-retag", id: id() });
      const other = makeTurnMessage({
        sessionId: "sess-retag-other",
        id: id(),
        compactedAtTurnId: "summary-other",
      });
      await store.appendTurnMessage(old);
      await store.appendTurnMessage(fresh);
      await store.appendTurnMessage(other);

      await store.retagCompactedTurnMessages("sess-retag", "summary-merged");

      const messages = await store.listTurnMessages("sess-retag");
      expect(
        messages.find((message) => message.id === old.id)?.compactedAtTurnId,
      ).toBe("summary-merged");
      expect(
        messages.find((message) => message.id === fresh.id)?.compactedAtTurnId,
      ).toBeUndefined();
      expect(
        (await store.listTurnMessages("sess-retag-other"))[0]
          ?.compactedAtTurnId,
      ).toBe("summary-other");
    });

    it("selectively replaces summaries and tags without touching retained spans", async () => {
      const sessionId = "sess-selective-summary";
      const summaries = ["first", "second", "retained"].map((suffix) =>
        makeSessionSummary({ sessionId, id: `${sessionId}-${suffix}` }),
      );
      for (const summary of summaries) {
        await store.saveSessionSummary(summary);
        await store.appendTurnMessage(
          makeTurnMessage({
            sessionId,
            id: `message-${summary.id}`,
            compactedAtTurnId: summary.id,
          }),
        );
      }
      await store.withTransaction(async (tx) => {
        await tx.retagCompactedTurnMessages(
          sessionId,
          "merged",
          summaries.slice(0, 2).map((s) => s.id),
        );
        await tx.deleteSessionSummaries(
          sessionId,
          summaries.slice(0, 2).map((s) => s.id),
        );
        await tx.saveSessionSummary(
          makeSessionSummary({ sessionId, id: "merged" }),
        );
      });
      expect(
        (await store.listSessionSummaries(sessionId)).map((s) => s.id).sort(),
      ).toEqual(["merged", summaries[2]!.id].sort());
      const rows = await store.listTurnMessages(sessionId);
      expect(
        rows.find((m) => m.id === `message-${summaries[0]!.id}`)
          ?.compactedAtTurnId,
      ).toBe("merged");
      expect(
        rows.find((m) => m.id === `message-${summaries[1]!.id}`)
          ?.compactedAtTurnId,
      ).toBe("merged");
      expect(
        rows.find((m) => m.id === `message-${summaries[2]!.id}`)
          ?.compactedAtTurnId,
      ).toBe(summaries[2]!.id);
      await store.deleteSessionSummaries(sessionId, []);
      await store.retagCompactedTurnMessages(sessionId, "none", []);
      expect(await store.listTurnMessages(sessionId)).toEqual(rows);
      expect(await store.listSessionSummaries(sessionId)).toHaveLength(2);
    });

    it("should not tag messages from other sessions", async () => {
      const m1 = makeTurnMessage({ sessionId: "sess-tag-a", id: id() });
      const m2 = makeTurnMessage({ sessionId: "sess-tag-b", id: id() });
      await store.appendTurnMessage(m1);
      await store.appendTurnMessage(m2);

      await store.tagTurnMessagesCompacted(
        "sess-tag-a",
        [m1.id, m2.id],
        "summary-xyz",
      );

      const bMessages = await store.listTurnMessages("sess-tag-b");
      expect(bMessages[0]!.compactedAtTurnId).toBeUndefined();
    });

    it("chunks large inArray batches (>500 IDs) in tagTurnMessagesCompacted, retagCompactedTurnMessages, and deleteSessionSummaries", async () => {
      const sessionId = "sess-chunk-in";
      const ids: string[] = [];
      const summaryIds: string[] = [];
      const count = 520;
      await store.withTransaction(async (tx) => {
        for (let i = 0; i < count; i++) {
          const msgId = `tm-${String(i).padStart(4, "0")}`;
          const sumId = `sum-${String(i).padStart(4, "0")}`;
          ids.push(msgId);
          summaryIds.push(sumId);
          await tx.appendTurnMessage(
            makeTurnMessage({
              id: msgId,
              sessionId,
              order: i,
              content: `msg ${i}`,
            }),
          );
          await tx.saveSessionSummary(
            makeSessionSummary({
              id: sumId,
              sessionId,
              content: `summary ${i}`,
            }),
          );
        }
      });

      await store.tagTurnMessagesCompacted(sessionId, ids, "sum-batch-1");
      const tagged = await store.listTurnMessages(sessionId);
      expect(tagged).toHaveLength(count);
      expect(
        tagged.every((row) => row.compactedAtTurnId === "sum-batch-1"),
      ).toBe(true);

      await store.retagCompactedTurnMessages(sessionId, "sum-batch-2", [
        "sum-batch-1",
        ...summaryIds,
      ]);
      const retagged = await store.listTurnMessages(sessionId);
      expect(
        retagged.every((row) => row.compactedAtTurnId === "sum-batch-2"),
      ).toBe(true);

      await store.deleteSessionSummaries(sessionId, summaryIds);
      expect(await store.listSessionSummaries(sessionId)).toEqual([]);
    });
  });
}
