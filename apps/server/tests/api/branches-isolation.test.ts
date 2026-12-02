import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createRpcApprovalGate } from "@covel/approval";
import { createEventBus } from "@covel/events";
import { createPluginRegistry } from "@covel/plugin-loader";
import {
  checkoutSessionBranchNode,
  createHookPipeline,
  type LLMAdapter,
} from "@covel/runtime";
import { createMemoryStore } from "@covel/store/memory";
import { PENDING_BRANCH_REWRITE_KEY } from "@covel/store/session";
import {
  makeCharacter,
  makeMessage,
  makeSession,
  makeTurnMessage,
} from "@covel/store/testing";
import { createInProcessSessionLock } from "../../src/lib/session-lock.js";
import { actionRoutes } from "../../src/routes/api/actions.js";
import { branchRoutes } from "../../src/routes/api/branches.js";
import {
  createRuntimeJob,
  getRuntimeJob,
  listRuntimeJobs,
  listSettlingRuntimeJobs,
} from "../../src/routes/api/plugin-rpc/jobs.js";
import { createSettledSessionLock } from "../../src/routes/api/plugin-rpc/settled-session-lock.js";
import { abortActiveTurn } from "../../src/routes/api/turn-control.js";
import {
  createRuntimeJobWorker,
  RuntimeJobNoLongerCurrentError,
  type ActivatedRuntimeJobPayload,
} from "../../src/routes/api/plugin-rpc/runtime-job-worker.js";
import { runtimeJobRoutes } from "../../src/routes/api/runtime-jobs.js";
import type { SessionRouteEnv } from "../../src/routes/api/session/route-env.js";
import {
  sessionApprovalScope,
  sessionIncarnationIdentity,
} from "../../src/routes/api/session/session-guard.js";
import { registerSessionViewRoute } from "../../src/routes/api/session/view-route.js";
import { snapshotRoutes } from "../../src/routes/api/snapshots.js";
import { events } from "./__helpers/auto-advance.js";
import { makeFakeLLM, makeFakeLoadedRuntime, narratorEntry } from "./__helpers/fake-llm.js";
const client = vi.hoisted(() => ({ address: "" }));
vi.mock("@hono/node-server/conninfo", () => ({
  getConnInfo: () => ({ remote: { address: client.address } }),
}));

async function fixture(llm: LLMAdapter = makeFakeLLM("A story beat").llm) {
  client.address = crypto.randomUUID();
  const store = createMemoryStore();
  const sessionId = `branch-isolation-${crypto.randomUUID()}`;
  const pluginId = "test-narrator";
  const session = makeSession({
    id: sessionId,
    worldId: undefined,
    phase: "playing",
    locale: "en",
    activePlugins: [pluginId],
    metadata: {
      approvalScopeNonce: crypto.randomUUID(),
      sessionIncarnationNonce: crypto.randomUUID(),
    },
  });
  await store.createSession(session);
  const narrator = makeFakeLoadedRuntime({ name: pluginId });
  const registry = createPluginRegistry();
  registry.register(narratorEntry(narrator));
  const eventBus = createEventBus(store);
  const sessionLock = createInProcessSessionLock();
  const rpcApprovalGate = createRpcApprovalGate();
  const hookPipeline = createHookPipeline();
  const waitingForSettle = Promise.withResolvers<void>();
  const settledSessionLock = createSettledSessionLock({
    sessionLock,
    listPendingJobs: (id) => listSettlingRuntimeJobs(store, id),
    wake: () => waitingForSettle.resolve(),
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("store", store);
    c.set("sessionLock", sessionLock);
    c.set("settledSessionLock", settledSessionLock);
    c.set("pluginRegistry", registry);
    c.set("llmAdapter", llm);
    c.set("loadRuntimeFn", async () => narrator);
    c.set("resolveModel", () => undefined);
    c.set("eventBus", eventBus);
    c.set("hookPipeline", hookPipeline);
    c.set("rpcApprovalGate", rpcApprovalGate);
    await next();
  });
  const views = new Hono<SessionRouteEnv>();
  registerSessionViewRoute(views);
  app.route("/api/sessions", views);
  app.route("/api/sessions", branchRoutes);
  app.route("/api/sessions", snapshotRoutes);
  app.route("/api/sessions", runtimeJobRoutes);
  app.route("/api/actions", actionRoutes);

  const url = `/api/sessions/${sessionId}`;
  const post = (path: string, body?: unknown) =>
    app.request(path, {
      method: "POST",
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
  const play = async (
    text: string,
    branch?: {
      branchFromNodeId: string;
      beforeNodeId?: string;
      discardUnsettled?: boolean;
    },
  ) => {
    const response = await post("/api/actions", {
      requestId: `req-${text}`,
      sessionId,
      type: "submit_actions",
      payload: { actions: [{ kind: "say", text }], ...branch },
    });
    expect(response.status).toBe(200);
    return events(await response.text());
  };
  const playCommitted = async (text: string) => {
    expect(await play(text)).toContainEqual(
      expect.objectContaining({
        type: "execution.completed",
        payload: expect.objectContaining({ committed: true }),
      }),
    );
    return (await store.getTurnNode(
      (await store.getSession(sessionId))!.activeNodeId!,
    ))!;
  };
  const switchTo = async (nodeId: string, discardUnsettled?: boolean) => {
    const response = await post(`${url}/branches/switch`, {
      nodeId,
      discardUnsettled,
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const capture = async () => {
    const response = await post(`${url}/snapshots`);
    expect(response.status).toBe(201);
    return response.json() as Promise<{
      id: string;
      branchNodeId: string;
      turnId: string;
    }>;
  };
  const queueJob = async (
    settle?: "before-next-execution",
    maxSettleWaitMs = 2000,
  ) => {
    const live = (await store.getSession(sessionId))!;
    const payload: ActivatedRuntimeJobPayload = {
      schemaVersion: 2,
      activation: "manual",
      turnId: "background-turn",
      expectedSessionIncarnation: sessionIncarnationIdentity(live),
      expectedBranchEpoch: live.branchEpoch ?? 0,
      expectedApprovalScope: sessionApprovalScope(live, pluginId),
      locale: live.locale,
    };
    return createRuntimeJob(store, {
      jobId: "branch-job",
      sessionId,
      pluginId,
      runtimeId: pluginId,
      origin: { activation: "manual", sourceTurnId: payload.turnId },
      payload,
      ...(settle ? { settle, maxSettleWaitMs } : {}),
    });
  };
  return {
    app,
    store,
    sessionId,
    pluginId,
    rpcApprovalGate,
    sessionLock,
    eventBus,
    url,
    post,
    play,
    playCommitted,
    switchTo,
    capture,
    queueJob,
    waitingForSettle: waitingForSettle.promise,
  };
}

describe("cross-branch isolation", () => {
  it("blocks an in-flight job at the commit barrier after a discarded checkout and refuses retry", async () => {
    const f = await fixture();
    const first = await f.playCommitted("one");
    const job = await f.queueJob();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const execute = vi.fn<
      Parameters<typeof createRuntimeJobWorker>[0]["execute"]
    >(async (_job, control) => {
      await control.assertCurrent();
      started.resolve();
      await finish.promise;
      control.executionFinished();
      await f.sessionLock.withLock(f.sessionId, async () => {
        await control.beforeCommit({
          backgroundTurnId: "background-turn",
          backgroundExecutionId: "background-execution",
        });
        await f.store.withTransaction(async (tx) => {
          await tx.addMessage(
            makeMessage({ sessionId: f.sessionId, id: "job-write" }),
          );
          await control.completeInTx(tx);
        });
      });
    });
    const worker = createRuntimeJobWorker({
      store: f.store,
      eventBus: f.eventBus,
      tryWithCommitLock: f.sessionLock.tryWithLock.bind(f.sessionLock),
      execute,
    });
    try {
      worker.wake(f.sessionId);
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      await started.promise;
      expect(await getRuntimeJob(f.store, job)).toMatchObject({
        status: "running",
      });
      expect(await f.switchTo(first.parentNodeId!, true)).toMatchObject({
        branchEpoch: 1,
      });
      expect(await getRuntimeJob(f.store, job)).toMatchObject({
        status: "cancelled",
      });
      finish.resolve();
      await expect(execute.mock.results[0]!.value).rejects.toBeInstanceOf(
        RuntimeJobNoLongerCurrentError,
      );
      expect(await f.store.listMessages(f.sessionId)).toEqual([]);

      const retry = await f.post(`${f.url}/runtime-jobs/${job.jobId}/retry`);
      expect(retry.status).toBe(409);
      expect(await retry.json()).toMatchObject({
        code: "runtime_job_branch_mismatch",
      });
      expect(
        await listRuntimeJobs(f.store, { sessionId: f.sessionId }),
      ).toHaveLength(1);
    } finally {
      finish.resolve();
      await worker.close();
      await f.eventBus.close();
    }
  });

  it("refuses a historical action without creating messages or approvals, then discards and commits", async () => {
    const f = await fixture();
    const first = await f.playCommitted("one");
    const branchFromNodeId = first.parentNodeId!;
    const job = await f.queueJob();
    const pending = f.rpcApprovalGate.evaluate({
      sessionId: f.sessionId,
      sessionScope: sessionApprovalScope(
        (await f.store.getSession(f.sessionId))!,
        f.pluginId,
      ),
      pluginId: f.pluginId,
      action: "test",
      trustLevel: "community",
      payload: {},
    });
    expect(pending.status).toBe("pending");
    const approvals = f.rpcApprovalGate.listAllPendingForSession(f.sessionId);
    const messages = await f.store.listMessages(f.sessionId);
    expect(await f.play("blocked", { branchFromNodeId })).toContainEqual(
      expect.objectContaining({
        type: "error.occurred",
        payload: expect.objectContaining({
          code: "branch_unsettled_work",
          details: {
            activeJobs: [
              {
                jobId: job.jobId,
                pluginId: job.pluginId,
                runtimeId: job.runtimeId,
                status: "queued",
              },
            ],
            pendingApprovals: 1,
          },
        }),
      }),
    );
    expect(await f.store.getSession(f.sessionId)).toMatchObject({
      activeNodeId: first.id,
      branchEpoch: 0,
    });
    expect(await f.store.listMessages(f.sessionId)).toEqual(messages);
    expect(f.rpcApprovalGate.listAllPendingForSession(f.sessionId)).toEqual(
      approvals,
    );

    const committed = await f.play("alternative", {
      branchFromNodeId,
      discardUnsettled: true,
    });
    expect(
      committed.find((event) => event.type === "branch.switched"),
    ).toMatchObject({
      type: "branch.switched",
      payload: { activeNodeId: branchFromNodeId, branchEpoch: 1 },
    });
    expect(committed).toContainEqual(
      expect.objectContaining({
        type: "execution.completed",
        payload: expect.objectContaining({ committed: true }),
      }),
    );
    expect(await getRuntimeJob(f.store, job)).toMatchObject({
      status: "cancelled",
    });
    expect(f.rpcApprovalGate.listAllPendingForSession(f.sessionId)).toEqual([]);
    const live = (await f.store.getSession(f.sessionId))!;
    expect(await f.store.getTurnNode(live.activeNodeId!)).toMatchObject({
      parentNodeId: branchFromNodeId,
    });
    expect(
      (await f.store.listMessages(f.sessionId))
        .filter(({ role }) => role === "user")
        .map(({ content }) => content),
    ).toEqual(["alternative"]);
  });

  it.each([false, true])(
    "waits outside the session lock for same-node settling work (rewrite: %s)",
    async (rewrite) => {
      const f = await fixture();
      const first = await f.playCommitted("one");
      const second = rewrite ? await f.playCommitted("two") : undefined;
      if (second) await f.switchTo(first.id);
      const job = await f.queueJob("before-next-execution");
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const committed = Promise.withResolvers<void>();
      const worker = createRuntimeJobWorker({
        store: f.store,
        eventBus: f.eventBus,
        tryWithCommitLock: f.sessionLock.tryWithLock.bind(f.sessionLock),
        async execute(_job, control) {
          await control.assertCurrent();
          started.resolve();
          await finish.promise;
          control.executionFinished();
          await f.sessionLock.withLock(f.sessionId, async () => {
            await control.beforeCommit({
              backgroundTurnId: "background-turn",
              backgroundExecutionId: "background-execution",
            });
            await f.store.withTransaction((tx) => control.completeInTx(tx));
          });
          committed.resolve();
        },
      });
      try {
        worker.wake(f.sessionId);
        await started.promise;
        const request = f.play("after-settle", {
          branchFromNodeId: first.id,
          beforeNodeId: second?.id,
        });
        expect(
          await Promise.race([
            f.waitingForSettle.then(() => "settling"),
            request.then(() => "finished"),
          ]),
        ).toBe("settling");
        expect(
          (
            await f.sessionLock.tryWithLock(f.sessionId, async () => {
              const live = await f.store.getSession(f.sessionId);
              expect(live).toMatchObject({
                activeNodeId: first.id,
                branchEpoch: rewrite ? 1 : 0,
              });
              expect(await getRuntimeJob(f.store, job)).toMatchObject({
                status: "running",
              });
            })
          ).acquired,
        ).toBe(true);
        finish.resolve();
        await committed.promise;
        const stream = await request;
        expect(stream).toContainEqual(
          expect.objectContaining({
            type: "execution.completed",
            payload: expect.objectContaining({ committed: true }),
          }),
        );
        expect(
          stream.filter(({ type }) => type === "branch.switched"),
        ).toHaveLength(rewrite ? 1 : 0);
        expect(await getRuntimeJob(f.store, job)).toMatchObject({
          status: "succeeded",
        });
        expect(
          await f.store.queryTraceEvents(f.sessionId, {
            types: ["execution.settle-timeout"],
          }),
        ).toEqual([]);
      } finally {
        finish.resolve();
        await worker.close();
        await f.eventBus.close();
      }
    },
  );

  it.each(["commit", "failure", "cancel"] as const)(
    "uses the frozen active state of a later-paused parent and handles %s under the lock",
    async (outcome) => {
      const { llm } = makeFakeLLM("A story beat");
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      let runRewrite = false;
      const f = await fixture({
        async generate(params) {
          if (runRewrite) {
            entered.resolve();
            await finish.promise;
            if (outcome === "failure")
              throw new Error("synthetic rewrite failure");
          }
          return llm.generate(params);
        },
      });
      const first = await f.playCommitted("one");
      const hero = makeCharacter({
        sessionId: f.sessionId,
        name: "Before rewrite",
      });
      await f.store.upsertCharacter(hero);
      const second = await f.playCommitted("two");
      await f.switchTo(first.id);
      await f.store.upsertCharacter({ ...hero, name: "Edited later" });
      await f.store.updateSession(f.sessionId, { status: "paused" });
      runRewrite = true;
      const request = f.play("two-alternative", {
        branchFromNodeId: first.id,
        beforeNodeId: second.id,
      });
      let readAfterLock: Promise<unknown> | undefined;
      try {
        expect(
          await Promise.race([
            entered.promise.then(() => "entered"),
            request.then(() => "finished"),
          ]),
        ).toBe("entered");
        expect(await f.store.getSession(f.sessionId)).toMatchObject({
          status: "active",
          activeNodeId: first.id,
          branchEpoch: 2,
        });
        expect(await f.store.listCharacters(f.sessionId)).toMatchObject([
          { id: hero.id, name: "Before rewrite" },
        ]);
        const observe = vi.fn(async () => ({
          session: await f.store.getSession(f.sessionId),
          characters: await f.store.listCharacters(f.sessionId),
        }));
        readAfterLock = f.sessionLock.withLock(f.sessionId, observe);
        expect(observe).not.toHaveBeenCalled();
        if (outcome === "cancel")
          expect(abortActiveTurn(f.sessionId)).not.toBeNull();
        finish.resolve();
        const stream = await request;
        expect(stream).toContainEqual(
          expect.objectContaining({
            type: "execution.completed",
            payload: expect.objectContaining({
              committed: outcome === "commit",
            }),
          }),
        );
        const switches = stream.filter(
          ({ type }) => type === "branch.switched",
        );
        expect(switches.map(({ payload }) => payload.branchEpoch)).toEqual(
          outcome === "commit" ? [2] : [2, 3],
        );
        const parent = await f.store.getTurnNode(first.id);
        expect(parent?.tailDelta).toMatchObject({
          session: { status: "paused" },
          characters: { upserts: [{ id: hero.id, name: "Edited later" }] },
        });
        if (outcome === "commit") {
          const live = (await f.store.getSession(f.sessionId))!;
          const child = await f.store.getTurnNode(live.activeNodeId!);
          const original = second.statePayload as { parentTailDelta?: unknown };
          expect(original.parentTailDelta).toBeDefined();
          expect(child).toMatchObject({
            parentNodeId: first.id,
            statePayload: { parentTailDelta: original.parentTailDelta },
          });
          expect(await readAfterLock).toMatchObject({
            session: { status: "active", branchEpoch: 2 },
            characters: [{ name: "Before rewrite" }],
          });
        } else {
          expect(switches.at(-1)?.payload.reason).toBe("rewrite-rollback");
          expect(await f.store.listTurnNodes(f.sessionId)).toHaveLength(3);
          expect(await readAfterLock).toMatchObject({
            session: {
              status: "paused",
              activeNodeId: first.id,
              branchEpoch: 3,
            },
            characters: [{ name: "Edited later" }],
          });
          expect(await f.store.listMessages(f.sessionId)).not.toContainEqual(
            expect.objectContaining({ content: "two-alternative" }),
          );
        }
      } finally {
        finish.resolve();
        await request;
        await readAfterLock;
        await f.eventBus.close();
      }
    },
  );

  it.each([
    {
      type: "submit_actions",
      payload: { actions: [{ kind: "say", text: "stale draft" }] },
    },
    { type: "start_session", payload: {} },
    { type: "retry_turn", payload: { recoverFromTurnId: "stale-turn" } },
  ] as const)(
    "refuses stale $type both before the stream and after waiting for settlement",
    async (action) => {
      const f = await fixture();
      const first = await f.playCommitted("one");
      await f.switchTo(first.parentNodeId!);
      const send = (requestId: string, expectedBranchEpoch?: number) =>
        f.post("/api/actions", {
          ...action,
          sessionId: f.sessionId,
          requestId,
          expectedBranchEpoch,
        });
      try {
        const stale = await send("stale", 0);
        expect(stale.status).toBe(409);
        expect(await stale.json()).toMatchObject({ code: "branch_changed" });
        const queuedJob = await f.queueJob("before-next-execution");
        // Even clients that omit expectedBranchEpoch are bound to the route
        // observed during admission, not the one that wins the lock later.
        const queued = await send(
          "queued",
          action.type === "submit_actions" ? undefined : 1,
        );
        expect(queued.status).toBe(200);
        const frames = queued.text().then(events);
        expect(
          await Promise.race([
            f.waitingForSettle.then(() => "settling"),
            frames.then(() => "finished"),
          ]),
        ).toBe("settling");
        await f.switchTo(first.id, true);
        expect(await frames).toEqual([
          expect.objectContaining({
            type: "error.occurred",
            payload: expect.objectContaining({ code: "branch_changed" }),
          }),
        ]);
        expect(await f.store.getSession(f.sessionId)).toMatchObject({
          activeNodeId: first.id,
          branchEpoch: 2,
        });
        expect(await f.store.listTurnNodes(f.sessionId)).toHaveLength(2);
        expect(await getRuntimeJob(f.store, queuedJob)).toMatchObject({
          status: "cancelled",
        });
        expect(
          await f.store.queryTraceEvents(f.sessionId, {
            types: ["turn.started"],
          }),
        ).toHaveLength(1);
      } finally {
        await f.eventBus.close();
      }
    },
  );

  it("refuses a waiting rewrite when a normal commit advances the active node in the same epoch", async () => {
    const f = await fixture();
    const first = await f.playCommitted("one");
    const second = await f.playCommitted("two");
    await f.switchTo(first.id);
    const job = await f.queueJob("before-next-execution", 10_000);
    const execute = vi.fn<
      Parameters<typeof createRuntimeJobWorker>[0]["execute"]
    >(async (_job, control) => {
      await control.assertCurrent();
      control.executionFinished();
      await f.sessionLock.withLock(f.sessionId, async () => {
        await control.beforeCommit({
          backgroundTurnId: "background-turn",
          backgroundExecutionId: "background-execution",
        });
        await f.store.withTransaction((tx) => control.completeInTx(tx));
        await f.playCommitted("ordinary");
      });
    });
    const worker = createRuntimeJobWorker({
      store: f.store,
      eventBus: f.eventBus,
      tryWithCommitLock: f.sessionLock.tryWithLock.bind(f.sessionLock),
      execute,
    });
    const rewrite = f.play("stale-rewrite", {
      branchFromNodeId: first.id,
      beforeNodeId: second.id,
    });
    try {
      expect(
        await Promise.race([
          f.waitingForSettle.then(() => "settling"),
          rewrite.then(() => "finished"),
        ]),
      ).toBe("settling");
      expect(await f.store.getSession(f.sessionId)).toMatchObject({
        activeNodeId: first.id,
        branchEpoch: 1,
      });
      worker.wake(f.sessionId);
      expect(await rewrite).toEqual([
        expect.objectContaining({
          type: "error.occurred",
          payload: expect.objectContaining({ code: "branch_changed" }),
        }),
      ]);
      await expect(execute.mock.results[0]?.value).resolves.toBeUndefined();
      expect(await getRuntimeJob(f.store, job)).toMatchObject({
        status: "succeeded",
      });
      const live = (await f.store.getSession(f.sessionId))!;
      expect(live).toMatchObject({ branchEpoch: 1, completedPlayerTurns: 2 });
      expect(await f.store.getTurnNode(live.activeNodeId!)).toMatchObject({
        parentNodeId: first.id,
        inputSummary: { content: "ordinary" },
      });
      expect(await f.store.listTurnNodes(f.sessionId)).toHaveLength(4);
      expect(
        await f.store.queryTraceEvents(f.sessionId, {
          types: ["turn.started"],
        }),
      ).toHaveLength(3);
      expect(
        await f.store.queryTraceEvents(f.sessionId, {
          types: ["execution.settle-timeout"],
        }),
      ).toEqual([]);
    } finally {
      await worker.close();
      await f.eventBus.close();
    }
  });

  it("rejects unrelated, missing and cross-session rewrite points without discarding live work", async () => {
    const f = await fixture();
    const first = await f.playCommitted("one");
    const second = await f.playCommitted("two");
    const otherSessionId = "other-session";
    await f.store.createSession(makeSession({ id: otherSessionId }));
    await f.store.saveTurnNode({
      ...second,
      id: "foreign-node",
      sessionId: otherSessionId,
      parentNodeId: null,
      baseNodeId: "foreign-node",
    });
    const job = await f.queueJob();
    const messages = await f.store.listMessages(f.sessionId);
    try {
      for (const beforeNodeId of ["missing", first.id, "foreign-node"]) {
        expect(
          await f.play(`invalid-${beforeNodeId}`, {
            branchFromNodeId: first.id,
            beforeNodeId,
            discardUnsettled: true,
          }),
        ).toContainEqual(
          expect.objectContaining({
            type: "error.occurred",
            payload: expect.objectContaining({ code: "branch_node_not_found" }),
          }),
        );
      }
      expect(await f.store.getSession(f.sessionId)).toMatchObject({
        activeNodeId: second.id,
        branchEpoch: 0,
      });
      expect(await f.store.listMessages(f.sessionId)).toEqual(messages);
      expect(await getRuntimeJob(f.store, job)).toMatchObject({
        status: "queued",
      });
    } finally {
      await f.eventBus.close();
    }
  });

  it("does not discard unsettled work when the rewrite target disappears while waiting", async () => {
    const f = await fixture();
    const before = await f.playCommitted("one");
    const rootId = before.parentNodeId!;
    await f.switchTo(rootId);
    const current = await f.playCommitted("two");
    const pending = f.rpcApprovalGate.evaluate({
      sessionId: f.sessionId,
      sessionScope: sessionApprovalScope(
        (await f.store.getSession(f.sessionId))!,
        f.pluginId,
      ),
      pluginId: f.pluginId,
      action: "test",
      trustLevel: "community",
      payload: {},
    });
    expect(pending.status).toBe("pending");
    const job = await f.queueJob("before-next-execution", 400);
    const messages = await f.store.listMessages(f.sessionId);
    try {
      const request = f.play("rewrite-removed-target", {
        branchFromNodeId: rootId,
        beforeNodeId: before.id,
        discardUnsettled: true,
      });
      expect(
        await Promise.race([
          f.waitingForSettle.then(() => "settling"),
          request.then(() => "finished"),
        ]),
      ).toBe("settling");
      const deletion = await f.app.request(
        `${f.url}/branches/nodes/${before.id}`,
        { method: "DELETE" },
      );
      expect(deletion.status).toBe(200);
      const stream = await request;
      expect(stream).toContainEqual(
        expect.objectContaining({
          type: "error.occurred",
          payload: expect.objectContaining({ code: "branch_node_not_found" }),
        }),
      );
      expect(stream.some(({ type }) => type === "branch.switched")).toBe(false);
      expect(await getRuntimeJob(f.store, job)).toMatchObject({
        status: "queued",
      });
      expect(
        f.rpcApprovalGate.listAllPendingForSession(f.sessionId),
      ).toHaveLength(1);
      expect(await f.store.listMessages(f.sessionId)).toEqual(messages);
      expect(await f.store.getSession(f.sessionId)).toMatchObject({
        activeNodeId: current.id,
        branchEpoch: 1,
      });
    } finally {
      await f.eventBus.close();
    }
  });

  it("keeps current-epoch failures and ancestor steps visible, and hides off-branch steps after checkout", async () => {
    let fail = false;
    const { llm } = makeFakeLLM("A story beat");
    const f = await fixture({
      async generate(params) {
        if (fail) throw new Error("synthetic narrator failure");
        return llm.generate(params);
      },
    });
    const first = await f.playCommitted("one");
    const second = await f.playCommitted("two");
    fail = true;
    const failed = await f.play("failed");
    const terminal = failed.find(
      (event) => event.type === "execution.completed",
    );
    expect(terminal).toMatchObject({ payload: { committed: false } });
    const failedTurnId = terminal!.turnId;
    const [started] = await f.store.queryTraceEvents(f.sessionId, {
      types: ["turn.started"],
      turnId: failedTurnId,
    });
    expect(started?.payload).toMatchObject({ branchEpoch: 0 });

    const readView = async () => {
      const response = await f.app.request(`${f.url}/view`);
      expect(response.status).toBe(200);
      return response.json() as Promise<{
        execution: { state: string; turnId?: string };
        executionSteps: { turnId: string }[];
      }>;
    };
    const before = await readView();
    expect(before.execution).toMatchObject({
      state: "failed",
      turnId: failedTurnId,
    });
    expect(before.executionSteps.map(({ turnId }) => turnId)).toEqual(
      expect.arrayContaining([first.turnId, second.turnId, failedTurnId]),
    );

    await f.switchTo(first.id);
    const after = await readView();
    expect(after.execution).toEqual({ state: "idle" });
    expect(new Set(after.executionSteps.map(({ turnId }) => turnId))).toEqual(
      new Set([first.turnId]),
    );
    expect(
      await f.store.queryTraceEvents(f.sessionId, { turnId: failedTurnId }),
    ).not.toHaveLength(0);
  });

  it("restores an orphaned frozen rewrite projection before returning the session view", async () => {
    const f = await fixture();
    try {
      const first = await f.playCommitted("one");
      const hero = makeCharacter({
        sessionId: f.sessionId,
        name: "Before rewrite",
      });
      await f.store.upsertCharacter(hero);
      const second = await f.playCommitted("two");
      await f.switchTo(first.id);
      const edited = { ...hero, name: "Edited later" };
      await f.store.upsertCharacter(edited);
      const note = makeMessage({
        sessionId: f.sessionId,
        content: "Added after the original turn",
      });
      await f.store.addMessage(note);

      const frozen = await f.sessionLock.withLock(f.sessionId, () =>
        checkoutSessionBranchNode(f.store, f.sessionId, first.id, {
          beforeNodeId: second.id,
        }),
      );
      expect(await f.store.getSession(f.sessionId)).toMatchObject({
        activeNodeId: first.id,
        branchEpoch: frozen.branchEpoch,
        metadata: {
          [PENDING_BRANCH_REWRITE_KEY]: {
            activeNodeId: first.id,
            branchEpoch: frozen.branchEpoch,
          },
        },
      });
      expect(await f.store.listCharacters(f.sessionId)).toEqual([hero]);
      expect(await f.store.getMessage(f.sessionId, note.id)).toBeNull();

      const response = await f.app.request(`${f.url}/view`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        characters: [{ id: edited.id, name: edited.name }],
        messages: expect.arrayContaining([
          expect.objectContaining({ id: note.id, content: note.content }),
        ]),
      });
      const live = await f.store.getSession(f.sessionId);
      expect(live).toMatchObject({
        activeNodeId: first.id,
        branchEpoch: frozen.branchEpoch + 1,
      });
      expect(live?.metadata).not.toHaveProperty(PENDING_BRANCH_REWRITE_KEY);
      expect(await f.store.getMessage(f.sessionId, note.id)).toEqual(note);
    } finally {
      await f.eventBus.close();
    }
  });

  it.each(["inactive", "deleted"] as const)(
    "stamps manual snapshots on the selected branch and forks from a %s source",
    async (source) => {
      const f = await fixture();
      try {
        const first = await f.playCommitted("one");
        const branchB = await f.playCommitted("two");
        const hero = makeCharacter({
          sessionId: f.sessionId,
          name: "Branch B hero",
        });
        await f.store.upsertCharacter(hero);
        const note = makeMessage({
          id: "branch-note",
          sessionId: f.sessionId,
          content: "Branch B note",
          createdAt: "2099-01-01T00:00:00.000Z",
        });
        await f.store.addMessage(note);
        const snapshot = await f.capture();
        expect(snapshot).toMatchObject({
          branchNodeId: branchB.id,
          turnId: branchB.turnId,
        });
        expect(await f.store.getTurnNode(branchB.id)).toMatchObject({
          tailDelta: { messagesAdded: [note] },
        });
        const expectedDisplay = (await f.store.listMessages(f.sessionId)).map(
          ({ content }) => content,
        );
        const expectedJournal = (
          await f.store.listTurnMessages(f.sessionId)
        ).map(({ content }) => content);
        await f.store.addMessage({
          ...note,
          id: "later-branch-note",
          content: "Later display message at the same timestamp",
        });
        await f.store.appendTurnMessage(
          makeTurnMessage({
            sessionId: f.sessionId,
            turnId: branchB.turnId,
            content: "Later model message",
            createdAt: note.createdAt,
          }),
        );

        await f.switchTo(first.id);
        expect(await f.capture()).toMatchObject({
          branchNodeId: first.id,
          turnId: first.turnId,
        });
        const branchA = await f.playCommitted("alternative");
        expect(await f.store.listCharacters(f.sessionId)).toEqual([]);
        if (source === "deleted") {
          const deletion = await f.app.request(
            `${f.url}/branches/nodes/${branchB.id}`,
            { method: "DELETE" },
          );
          expect(deletion.status).toBe(200);
          expect(await deletion.json()).toMatchObject({
            deletedNodeIds: [branchB.id],
            activeNodeId: branchA.id,
            switched: false,
          });
          expect(await f.store.getTurnNode(branchB.id)).toBeNull();
          const detail = await f.app.request(
            `${f.url}/snapshots/${snapshot.id}`,
          );
          expect(detail.status).toBe(200);
          const { payload } = (await detail.json()) as { payload: unknown };
          expect(payload).not.toHaveProperty("messages");
          expect(payload).not.toHaveProperty("turnMessages");
        }
        const fork = await f.post(`${f.url}/fork`, {
          fromSnapshotId: snapshot.id,
        });
        expect(fork.status).toBe(201);
        const child = ((await fork.json()) as { sessionId: string }).sessionId;
        expect(
          (await f.store.listMessages(child)).map(({ content }) => content),
        ).toEqual(expectedDisplay);
        expect(
          (await f.store.listTurnMessages(child)).map(({ content }) => content),
        ).toEqual(expectedJournal);
        expect(await f.store.listCharacters(child)).toEqual([
          expect.objectContaining({ id: hero.id, name: hero.name }),
        ]);
        expect(await f.store.getSession(child)).toMatchObject({
          completedPlayerTurns: 2,
        });
      } finally {
        await f.eventBus.close();
      }
    },
  );

  it("refuses a fork from a missing source node without an archive even when the live cursors match", async () => {
    const f = await fixture();
    try {
      await f.playCommitted("one");
      const { id } = await f.capture();
      const snapshot = (await f.store.getSnapshot(id))!;
      expect(snapshot.payload.displayMessagesBoundary).not.toBeNull();
      expect(snapshot.payload.messagesCursor).not.toBe("");
      await f.store.saveSnapshot({
        ...snapshot,
        branchNodeId: "missing-source",
      });
      const fork = await f.post(`${f.url}/fork`, { fromSnapshotId: id });
      expect(fork.status).toBe(409);
      expect(await fork.json()).toMatchObject({ code: "cursor_missing" });
      expect(
        (await f.store.listSessions()).map((session) => session.id),
      ).toEqual([f.sessionId]);
    } finally {
      await f.eventBus.close();
    }
  });
});
