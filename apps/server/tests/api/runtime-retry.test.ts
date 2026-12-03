import { describe, expect, it } from "vitest";
import type { RuntimeResult, RuntimeManifest } from "@covel/shared";
import { makeTurnNode, makeTurnResult } from "@covel/store/testing";
import {
  prepareRuntimeRetry,
  settleRuntimeRetry,
} from "../../src/routes/api/actions/runtime-retry.js";
import { batchRetryFixture, seedResult } from "./__helpers/batch-retry.js";

async function branchedRetryFixture() {
  const f = await batchRetryFixture();
  const { store, sessionId } = f;
  await store.saveTurnNode(
    makeTurnNode({
      id: "root",
      sessionId,
      turnId: "source",
      turnIds: ["source"],
      activeChildId: "active",
      baseNodeId: "root",
    }),
  );
  for (const [seq, id] of ["active", "sibling"].entries()) {
    const turnId = `${id}-player`;
    await store.saveTurnNode(
      makeTurnNode({
        id,
        sessionId,
        turnId,
        turnIds: [turnId],
        parentTurnCount: 1,
        parentNodeId: "root",
        checkpointKind: "delta",
        baseNodeId: "root",
        depthFromBase: 1,
        seq,
      }),
    );
    await store.saveTurnResult(
      makeTurnResult({
        sessionId,
        turnId,
        commitStatus: "committed",
        runtimeResults: [{ ...seedResult("a", "failed"), turnId }],
        createdAt: `2026-02-01T00:00:0${seq}.000Z`,
      }),
    );
  }
  await store.updateSession(sessionId, { activeNodeId: "active" });
  const retry = (retryFromTurnId?: string) =>
    prepareRuntimeRetry(
      store,
      sessionId,
      {
        type: "retry_runtime",
        requestId: "request",
        sessionId,
        payload: {
          runtimeId: "a",
          ...(retryFromTurnId ? { retryFromTurnId } : {}),
        },
      },
      [{ name: "a" }] as RuntimeManifest[],
    );
  const advance = async () => {
    const active = (await store.getTurnNode("active"))!;
    await store.saveTurnNode({
      ...active,
      turnIds: [...active.turnIds, "active-continuation"],
    });
    await store.saveTurnResult(
      makeTurnResult({
        sessionId,
        turnId: "active-continuation",
        origin: "continuation",
        commitStatus: "committed",
        createdAt: "2026-02-01T00:00:02.000Z",
      }),
    );
  };
  const appendToParent = async () => {
    const root = (await store.getTurnNode("root"))!;
    await store.saveTurnNode({ ...root, turnIds: [...root.turnIds, "later-parent"] });
    await store.saveTurnResult(makeTurnResult({
      sessionId,
      turnId: "later-parent",
      commitStatus: "committed",
      runtimeResults: [{ ...seedResult("a", "failed"), turnId: "later-parent" }],
      createdAt: "2026-02-01T00:00:02.000Z",
    }));
  };
  return { retry, advance, appendToParent };
}

describe("committed runtime recovery projection", () => {
  it("ignores a later parent turn for explicit and default retry selection", async () => {
    const { retry, appendToParent } = await branchedRetryFixture();
    await appendToParent();
    await expect(retry("later-parent")).rejects.toMatchObject({
      code: "retry_source_not_found",
    });
    for (const source of [undefined, "active-player"]) {
      expect((await retry(source)).scope?.sourceTurnId).toBe("active-player");
    }
  });

  it.each([
    {
      type: "retry_runtime",
      payload: { runtimeId: "a", retryFromTurnId: "missing" },
      error: "retry source turn was not found",
    },
    {
      type: "submit_actions",
      payload: {
        actions: [{ kind: "say", text: "Continue" }],
        recoverFromTurnId: "missing",
      },
      error: "no longer available for recovery",
    },
  ])(
    "leaves the session unchanged for rejected $type",
    async ({ type, payload, error }) => {
      const f = await batchRetryFixture();
      await f.store.updateSession(f.sessionId, {
        locale: "zh-CN",
        updatedAt: "2026-01-01T00:00:00Z",
      });
      const result = await f.post(payload, type);
      expect(result.text).toContain(error);
      expect(await f.store.getSession(f.sessionId)).toMatchObject({
        locale: "zh-CN",
        updatedAt: "2026-01-01T00:00:00Z",
      });
      expect(f.calls).toEqual([]);
    },
  );
  it("uses the parent artifact when recursive results precede the latest source turn", async () => {
    const f = await batchRetryFixture();
    const story = seedResult("story", "success");
    const source = {
      sessionId: f.sessionId,
      turnId: "nested-source",
      commitStatus: "committed" as const,
      durationMs: 1,
    };
    await f.store.saveTurnResult({
      ...source,
      id: "child",
      origin: "recursive",
      parentTurnId: source.turnId,
      runtimeResults: [seedResult("nested", "success")],
      createdAt: "2026-02-01T00:00:00.000Z",
    });
    await f.store.saveTurnResult({
      ...source,
      id: "parent",
      origin: "player",
      runtimeResults: [story, seedResult("a", "failed")],
      createdAt: "2026-02-01T00:00:00.001Z",
    });
    const action = {
      type: "retry_runtime" as const,
      requestId: "request",
      sessionId: f.sessionId,
      payload: { runtimeId: "a", retryFromTurnId: source.turnId },
    };
    const runtimes = [{ name: "a" }] as RuntimeManifest[];
    expect(
      (await prepareRuntimeRetry(f.store, f.sessionId, action, runtimes))
        .seedResults,
    ).toEqual([story]);
    await f.store.saveTurnResult({
      ...source,
      id: "later",
      turnId: "later",
      origin: "player",
      runtimeResults: [story],
      createdAt: "2026-02-01T00:00:01.000Z",
    });
    await expect(
      prepareRuntimeRetry(f.store, f.sessionId, action, runtimes),
    ).rejects.toThrow("story has advanced");
  });
  it("retains guard-provided inputs but excludes ordinary skipped dependencies", async () => {
    const f = await batchRetryFixture();
    const schema = {
      ...seedResult("schema", "skipped"),
      output: { skip: true, worldSchema: { version: 1 } },
    };
    await f.store.saveTurnResult({
      id: "setup-source",
      sessionId: f.sessionId,
      turnId: "setup-source",
      origin: "player",
      commitStatus: "committed",
      durationMs: 1,
      createdAt: "2026-01-02T00:00:00Z",
      runtimeResults: [
        schema,
        seedResult("unavailable", "skipped"),
        seedResult("a", "failed"),
      ],
    });
    const plan = await prepareRuntimeRetry(
      f.store,
      f.sessionId,
      {
        type: "retry_runtime",
        requestId: "request",
        sessionId: f.sessionId,
        payload: { runtimeId: "a", retryFromTurnId: "setup-source" },
      },
      [{ name: "a" }] as RuntimeManifest[],
    );
    expect(plan.seedResults).toEqual([schema]);
  });
  it("keeps the complete failure summary independent of the selected and active runtime limits", async () => {
    const f = await batchRetryFixture();
    const failedIds = [
      "a",
      "b",
      ...Array.from({ length: 25 }, (_, index) => `inactive-${index}`),
    ].sort();
    await f.store.saveTurnResult({
      id: "wide-source",
      sessionId: f.sessionId,
      turnId: "wide-source",
      origin: "player",
      commitStatus: "committed",
      runtimeResults: failedIds.map((id) => seedResult(id, "failed")),
      durationMs: 1,
      createdAt: "2026-01-02T00:00:00Z",
    });
    const plan = await prepareRuntimeRetry(
      f.store,
      f.sessionId,
      {
        type: "retry_failed_runtimes",
        requestId: "request",
        sessionId: f.sessionId,
        payload: { runtimeIds: ["a"], retryFromTurnId: "wide-source" },
      },
      [{ name: "a" }] as RuntimeManifest[],
    );
    expect(plan.scope?.sourceFailedRuntimeIds).toEqual(failedIds);
    expect(plan.scope?.runtimeIds).toEqual(["a"]);
    expect(
      settleRuntimeRetry(plan, [seedResult("a", "success")], false)
        ?.sourceFailedRuntimeIds,
    ).toEqual(failedIds);
    expect(
      settleRuntimeRetry(plan, [seedResult("a", "skipped")], true)
        ?.sourceFailedRuntimeIds,
    ).toEqual(failedIds);
    expect(
      settleRuntimeRetry(plan, [seedResult("a", "success")], true)
        ?.sourceFailedRuntimeIds,
    ).toEqual(failedIds.filter((id) => id !== "a"));
  });

  it("hands each event target the payload its source chain selected, only from a successful producer", async () => {
    const f = await batchRetryFixture();
    const producer = (
      runtimeId: string,
      status: RuntimeResult["status"],
    ): RuntimeResult => ({
      ...seedResult(runtimeId, status),
      effects: {
        events: [
          { topic: "found", data: { n: 1 } },
          { topic: "found", data: { n: 2 } },
        ],
      },
    });
    const follower = (runtimeId: string, producerRunId: string) => ({
      ...seedResult(runtimeId, "failed"),
      trigger: { topic: "found", producerRunId },
    });
    await f.store.saveTurnResult({
      id: "event-source",
      sessionId: f.sessionId,
      turnId: "event-source",
      origin: "player",
      commitStatus: "committed",
      durationMs: 1,
      createdAt: "2026-01-02T00:00:00Z",
      runtimeResults: [
        producer("first", "success"),
        producer("second", "success"),
        producer("dropped", "failed"),
        follower("a", "source-second"),
        follower("b", "source-dropped"),
        follower("c", "source-missing"),
        seedResult("d", "failed"),
        follower("moved", "source-first"),
      ],
    });
    const subscriber = (name: string, topic = "found") =>
      ({ name, trigger: { type: "event", topic } }) as RuntimeManifest;
    const ids = ["a", "b", "c", "d", "moved"];
    const plan = await prepareRuntimeRetry(
      f.store,
      f.sessionId,
      {
        type: "retry_failed_runtimes",
        requestId: "request",
        sessionId: f.sessionId,
        payload: { runtimeIds: ids, retryFromTurnId: "event-source" },
      },
      [
        ...ids.slice(0, 4).map((id) => subscriber(id)),
        subscriber("moved", "lost"),
      ],
    );
    expect(plan.targets).toEqual({
      // The producer the source chain selected, not the first with the topic.
      a: {
        sourceFailed: true,
        triggerEvent: {
          topic: "found",
          producerRunId: "source-second",
          data: { n: 1 },
        },
      },
      // A failed or missing producer, no recorded trigger, or a target that
      // no longer subscribes to the topic: no event.
      b: { sourceFailed: true },
      c: { sourceFailed: true },
      d: { sourceFailed: true },
      moved: { sourceFailed: true },
    });
  });
  it("preserves a skipped dependency as failed while reusing only committed successful siblings", async () => {
    const f = await batchRetryFixture();
    const results: RuntimeResult[] = [
      {
        ...seedResult("a", "success"),
        turnId: "attempt",
        output: { text: "Fresh a" },
      },
      { ...seedResult("b", "skipped"), turnId: "attempt" },
    ];
    await f.store.saveTurnResult({
      id: "attempt",
      sessionId: f.sessionId,
      turnId: "attempt",
      origin: "manual",
      commitStatus: "committed",
      runtimeResults: results,
      retryScope: {
        sourceTurnId: "source",
        runtimeIds: ["a", "b"],
        recovery: true,
      },
      durationMs: 1,
      createdAt: "2026-01-02T00:00:00Z",
    });
    // Trace retention must not erase the durable retry ledger.
    await f.store.deleteTraceEventsBefore(f.sessionId, "9999-01-01");
    const plan = await prepareRuntimeRetry(
      f.store,
      f.sessionId,
      {
        type: "retry_failed_runtimes",
        requestId: "request",
        sessionId: f.sessionId,
        payload: { runtimeIds: ["b"], retryFromTurnId: "source" },
      },
      [{ name: "a" }, { name: "b" }] as RuntimeManifest[],
    );
    expect(plan.scope).toEqual({
      sourceTurnId: "source",
      runtimeIds: ["b"],
      sourceCommitted: true,
      sourceFailedRuntimeIds: ["b"],
    });
    expect(plan.seedResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runtimeId: "a",
          output: { text: "Fresh a" },
        }),
        expect.objectContaining({
          runtimeId: "story",
          output: { text: "Original story" },
        }),
      ]),
    );
    expect(plan.seedResults.some((result) => result.runtimeId === "b")).toBe(
      false,
    );
    expect(
      (await f.post({ runtimeIds: ["a"], retryFromTurnId: "source" })).text,
    ).toContain("no longer failed");
    expect(
      (await f.post({ runtimeIds: ["b"], retryFromTurnId: "attempt" })).text,
    ).toContain("original source");
  });

  it("validates an explicit retry source against the active branch", async () => {
    const { retry, advance } = await branchedRetryFixture();

    expect((await retry("active-player")).scope?.sourceTurnId).toBe(
      "active-player",
    );
    await expect(retry("sibling-player")).rejects.toMatchObject({
      code: "retry_source_not_found",
    });

    await advance();
    await expect(retry("active-player")).rejects.toMatchObject({
      code: "retry_source_stale",
    });
  });

  it("defaults the retry source to the latest player turn on the active branch", async () => {
    const { retry, advance } = await branchedRetryFixture();
    await advance();

    expect((await retry()).scope?.sourceTurnId).toBe("active-player");
  });
});
