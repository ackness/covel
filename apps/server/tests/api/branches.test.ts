/**
 * Tests for session turn-tree branch routes and `submit_actions.payload.branchFromNodeId`.
 *
 * GET    /api/sessions/:id/branches
 * POST   /api/sessions/:id/branches/switch
 * PATCH  /api/sessions/:id/branches/nodes/:nodeId
 * DELETE /api/sessions/:id/branches/nodes/:nodeId
 * POST   /api/actions (submit_actions.payload.branchFromNodeId)
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createRpcApprovalGate, type RpcApprovalGate } from "@covel/approval";
import { createEventBus } from "@covel/events";
import { captureBranchBasePayload, createHookPipeline } from "@covel/runtime";
import { createPluginRegistry } from "@covel/plugin-loader";
import type { DataStore, TurnNodeRecord } from "@covel/store";
import { createMemoryStore } from "@covel/store/memory";
import { makeTurnNode } from "@covel/store/testing";
import { makeErrorHandler } from "../../src/api-error.js";
import {
  createInProcessSessionLock,
  type SessionLock,
} from "../../src/lib/session-lock.js";
import { actionRoutes } from "../../src/routes/api/actions.js";
import { snapshotRoutes } from "../../src/routes/api/snapshots.js";
import { createRuntimeJob, getRuntimeJob } from "../../src/routes/api/plugin-rpc/jobs.js";
import { sessionApprovalScope } from "../../src/routes/api/session/session-guard.js";
import { branchRoutes } from "../../src/routes/api/branches.js";
import { SESSION_DELETION_PENDING_KEY } from "../../src/routes/api/session/session-guard.js";
import { makeFakeLLM, makeFakeLoadedRuntime, narratorEntry } from "./__helpers/fake-llm.js";

import { parseJsonFrames } from "./sse-test-utils.js";

const client = vi.hoisted(() => ({ address: "" }));
vi.mock("@hono/node-server/conninfo", () => ({
  getConnInfo: () => ({ remote: { address: client.address } }),
}));

function makeNode(
  overrides: Partial<TurnNodeRecord> & { id: string; sessionId: string },
): TurnNodeRecord {
  return makeTurnNode({
    parentNodeId: null,
    activeChildId: null,
    turnId: `turn-${overrides.id}`,
    turnIds: [`turn-${overrides.id}`],
    logicalTurn: 0,
    seq: 0,
    checkpointKind: "delta",
    baseNodeId: "root",
    depthFromBase: 1,
    statePayload: {},
    ...overrides,
  });
}

async function seedSession(
  store: DataStore,
  id: string,
  overrides: {
    activeNodeId?: string | null;
    branchEpoch?: number;
    metadata?: Record<string, unknown>;
  } = {},
) {
  const now = new Date().toISOString();
  await store.createSession({
    id,
    status: "active",
    phase: "playing",
    locale: "en",
    activePlugins: ["fake-narrator"],
    completedPlayerTurns: 1,
    setupRuntimes: {},
    seats: [
      { id: "main", controller: "human", role: "player", characters: "auto" },
    ],
    activeNodeId: overrides.activeNodeId ?? null,
    branchEpoch: overrides.branchEpoch ?? 0,
    branchWriteWatermark: 0,
    metadata: {
      approvalScopeNonce: crypto.randomUUID(),
      sessionIncarnationNonce: crypto.randomUUID(),
      ...overrides.metadata,
    },
    createdAt: now,
    updatedAt: now,
  });
}

function createApp(
  store: DataStore,
  options: {
    sessionLock?: SessionLock;
    ensureEmbeddingLock?: (sessionId: string) => Promise<void>;
    rpcApprovalGate?: RpcApprovalGate;
    communityPluginId?: string;
  } = {},
) {
  const registry = createPluginRegistry();
  const narrator = makeFakeLoadedRuntime({
    name: "fake-narrator",
    pluginId: "fake-narrator",
    outputKind: "story",
  });
  registry.register(narratorEntry(narrator));
  if (options.communityPluginId) {
    const communityRuntime = makeFakeLoadedRuntime({
      name: options.communityPluginId,
      pluginId: options.communityPluginId,
      outputKind: "story",
    });
    registry.register(narratorEntry(communityRuntime, "community"));
  }

  const { llm } = makeFakeLLM("ok");
  const eventBus = createEventBus(store);
  const hookPipeline = createHookPipeline();
  const sessionLock = options.sessionLock ?? createInProcessSessionLock();

  const app = new Hono();
  app.onError(makeErrorHandler("[branches test]", false));
  app.use("*", async (c, next) => {
    c.set("store", store);
    c.set("sessionLock", sessionLock);
    c.set("pluginRegistry", registry);
    c.set("llmAdapter", llm);
    c.set("loadRuntimeFn", async () => narrator);
    c.set("resolveModel", () => undefined);
    c.set("eventBus", eventBus);
    c.set("hookPipeline", hookPipeline);
    if (options.rpcApprovalGate) {
      c.set("rpcApprovalGate", options.rpcApprovalGate);
    }
    if (options.ensureEmbeddingLock) {
      c.set("ensureEmbeddingLock", options.ensureEmbeddingLock);
    }
    await next();
  });
  app.route("/api/sessions", branchRoutes);
  app.route("/api/sessions", snapshotRoutes);
  app.route("/api/actions", actionRoutes);
  return app;
}

describe("session branch routes", () => {
  let store: DataStore;
  let app: Hono;
  const sessionId = "sess-branches";
  const otherSessionId = "sess-other";

  beforeEach(async () => {
    client.address = crypto.randomUUID();
    store = createMemoryStore();
    await seedSession(store, sessionId, {
      activeNodeId: "leaf-a",
      branchEpoch: 1,
    });
    await seedSession(store, otherSessionId, {
      activeNodeId: "other-root",
      branchEpoch: 0,
    });
    await store.saveTurnNode(
      makeNode({
        id: "root",
        sessionId,
        parentNodeId: null,
        activeChildId: "branch-a",
        checkpointKind: "base",
        statePayload: (await captureBranchBasePayload(store, sessionId)).payload,
        depthFromBase: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await store.saveTurnNode(
      makeNode({
        id: "branch-a",
        sessionId,
        parentNodeId: "root",
        activeChildId: "leaf-a",
        seq: 0,
        label: "Main line",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await store.saveTurnNode(
      makeNode({
        id: "leaf-a",
        sessionId,
        parentNodeId: "branch-a",
        seq: 0,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await store.saveTurnNode(
      makeNode({
        id: "branch-b",
        sessionId,
        parentNodeId: "root",
        activeChildId: "leaf-b",
        seq: 1,
        label: "Side line",
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await store.saveTurnNode(
      makeNode({
        id: "leaf-b",
        sessionId,
        parentNodeId: "branch-b",
        seq: 0,
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );
    await store.saveTurnNode(
      makeNode({
        id: "other-root",
        sessionId: otherSessionId,
        parentNodeId: null,
        checkpointKind: "base",
        statePayload: (await captureBranchBasePayload(store, otherSessionId)).payload,
        baseNodeId: "other-root",
        depthFromBase: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    app = createApp(store);
  });

  it("lists branch topology with accurate child counts and returns 404 for unknown sessions", async () => {
    const res = await app.request(`/api/sessions/${sessionId}/branches`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      activeNodeId: string | null;
      branchEpoch: number;
      nodes: Array<{ id: string; childCount?: number; label?: string }>;
    };
    expect(body.activeNodeId).toBe("leaf-a");
    expect(body.branchEpoch).toBe(1);
    expect(body.nodes.map((n) => [n.id, n.childCount, n.label])).toEqual([
      ["root", 2, undefined],
      ["branch-a", 1, "Main line"],
      ["leaf-a", 0, undefined],
      ["branch-b", 1, "Side line"],
      ["leaf-b", 0, undefined],
    ]);

    const missing = await app.request("/api/sessions/does-not-exist/branches");
    expect(missing.status).toBe(404);
  });

  it("rejects a concurrent checkout while reading a matching branch view and topology", async () => {
    let release!: () => void;
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const listMessagesPage = store.listMessagesPage.bind(store);
    const read = vi.spyOn(store, "listMessagesPage").mockImplementationOnce(async (...args) => {
      entered();
      await blocked;
      return listMessagesPage(...args);
    });
    const branchUrl = `/api/sessions/${sessionId}/branches`;
    const view = app.request(`${branchUrl}/view`);
    await reading;
    const switchTo = () => app.request(`${branchUrl}/switch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nodeId: "leaf-b" }),
    });
    try {
      const competing = await switchTo();
      expect(competing.status).toBe(409);
      expect(await competing.json()).toMatchObject({ code: "session_busy" });
    } finally {
      release();
      read.mockRestore();
    }
    const projection = await view;
    expect(projection.status).toBe(200);
    expect(await projection.json()).toMatchObject({
      activeNodeId: "leaf-a",
      branchEpoch: 1,
      view: { session: { id: sessionId, branchEpoch: 1 } },
    });
    const switched = await switchTo();
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({
      activeNodeId: "leaf-b",
      branchEpoch: 2,
      view: { session: { id: sessionId, branchEpoch: 2 } },
    });
    expect((await app.request("/api/sessions/missing/branches/view")).status).toBe(404);
  });

  it("renames and clears branch node labels while guarding root nodes, cross-session nodes, and deleting sessions", async () => {
    const rename = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/branch-b`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Dark ending" }),
      },
    );
    expect(rename.status).toBe(200);
    expect(await rename.json()).toMatchObject({
      id: "branch-b",
      label: "Dark ending",
    });

    const clear = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/branch-b`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: null }),
      },
    );
    expect(clear.status).toBe(200);
    const clearedBody = (await clear.json()) as Record<string, unknown>;
    expect("label" in clearedBody).toBe(false);

    const renameRoot = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/root`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Nope" }),
      },
    );
    expect(renameRoot.status).toBe(400);
    expect(await renameRoot.json()).toMatchObject({
      code: "cannot_rename_root_node",
    });

    const crossSession = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/other-root`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Cross" }),
      },
    );
    expect(crossSession.status).toBe(404);

    const invalidBody = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/branch-b`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "x".repeat(257) }),
      },
    );
    expect(invalidBody.status).toBe(400);

    // A session with deletion pending must reject mutations under the lock.
    await store.updateSession(sessionId, {
      metadata: { [SESSION_DELETION_PENDING_KEY]: "deleting-nonce" },
    });
    const whileDeleting = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/branch-b`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Blocked" }),
      },
    );
    expect(whileDeleting.status).toBe(409);
    expect(await whileDeleting.json()).toMatchObject({
      code: "session_deleting",
    });
  });

  it("deletes inactive subtrees atomically, updates parent activeChildId, and rejects malformed bodies", async () => {
    // Malformed JSON must fail closed instead of silently deleting the branch.
    const malformed = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/leaf-b`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      },
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ code: "invalid_json_body" });
    expect(await store.getTurnNode("leaf-b")).not.toBeNull();

    const extraField = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/leaf-b`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ unexpected: true }),
      },
    );
    expect(extraField.status).toBe(400);
    expect(await store.getTurnNode("leaf-b")).not.toBeNull();

    // Deleting the root is refused even with cascade.
    const deleteRoot = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/root`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cascade: true,
          expectedDeletedNodeIds: [
            "root",
            "branch-a",
            "leaf-a",
            "branch-b",
            "leaf-b",
          ],
        }),
      },
    );
    expect(deleteRoot.status).toBe(400);
    expect(await deleteRoot.json()).toMatchObject({
      code: "cannot_delete_root_node",
    });

    // Add a third child under root and point root.activeChildId to branch-b to test replacement.
    await store.saveTurnNode(
      makeNode({
        id: "branch-c",
        sessionId,
        parentNodeId: "root",
        seq: 2,
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    const rootNode = (await store.getTurnNode("root"))!;
    await store.saveTurnNode({ ...rootNode, activeChildId: "branch-b" });

    // A leaf has no descendants and needs no cascade.
    const leafOnly = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/branch-c`,
      { method: "DELETE" },
    );
    expect(leafOnly.status).toBe(200);
    expect(await leafOnly.json()).toMatchObject({
      ok: true,
      deletedNodeIds: ["branch-c"],
      switched: false,
    });
    expect(await store.getTurnNode("branch-c")).toBeNull();

    // A non-leaf without cascade is refused before anything cancels or mutates.
    const nonLeafRefused = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/branch-b`,
      { method: "DELETE" },
    );
    expect(nonLeafRefused.status).toBe(409);
    expect(await nonLeafRefused.json()).toMatchObject({
      code: "branch_has_descendants",
      details: { descendantCount: 1 },
    });
    expect(await store.getTurnNode("branch-b")).not.toBeNull();
    expect(await store.getTurnNode("leaf-b")).not.toBeNull();
    expect((await store.getSession(sessionId))?.branchEpoch).toBe(1);

    // discardUnsettled alone does not bypass the cascade requirement.
    const unsettledOnly = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/branch-b`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ discardUnsettled: true }),
      },
    );
    expect(unsettledOnly.status).toBe(409);
    expect(await unsettledOnly.json()).toMatchObject({
      code: "branch_has_descendants",
    });
    expect(await store.getTurnNode("branch-b")).not.toBeNull();

    const deleted = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/branch-b`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cascade: true,
          expectedDeletedNodeIds: ["leaf-b", "branch-b"],
        }),
      },
    );
    expect(deleted.status).toBe(200);
    const body = (await deleted.json()) as {
      ok: boolean;
      deletedNodeIds: string[];
      activeNodeId: string | null;
      branchEpoch: number;
      switched: boolean;
    };
    expect(body.ok).toBe(true);
    expect(new Set(body.deletedNodeIds)).toEqual(
      new Set(["branch-b", "leaf-b"]),
    );
    expect(body.activeNodeId).toBe("leaf-a");
    expect(body.branchEpoch).toBe(1);
    expect(body.switched).toBe(false);
    expect(await store.getTurnNode("branch-b")).toBeNull();
    expect(await store.getTurnNode("leaf-b")).toBeNull();
    expect((await store.getTurnNode("root"))?.activeChildId).toBe("branch-a");
  });

  it("preserves the subtree when a new descendant appears after cascade confirmation", async () => {
    const expectedDeletedNodeIds = ["branch-b", "leaf-b"];
    await store.saveTurnNode(
      makeNode({
        id: "new-descendant",
        sessionId,
        parentNodeId: "leaf-b",
      }),
    );
    const before = await store.listTurnNodes(sessionId);

    const refused = await app.request(
      `/api/sessions/${sessionId}/branches/nodes/branch-b`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cascade: true, expectedDeletedNodeIds }),
      },
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "branch_has_descendants",
      details: { descendantCount: 2 },
    });
    expect(await store.listTurnNodes(sessionId)).toEqual(before);
  });

  const switchTo = (nodeId: string, discardUnsettled?: boolean) =>
    app.request(`/api/sessions/${sessionId}/branches/switch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeId, discardUnsettled }),
    });

  it("switches to a session-owned node, hydrates its state and keeps repeated checkout idempotent", async () => {
    expect((await switchTo("")).status).toBe(400);
    expect((await switchTo("other-root")).status).toBe(404);
    const response = await switchTo("leaf-b");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ activeNodeId: "leaf-b", branchEpoch: 2,
      view: { session: { id: sessionId, completedPlayerTurns: 1 }, messages: [], plugins: expect.any(Array), characterSchema: null } });
    expect((await store.getTurnNode("root"))?.activeChildId).toBe("branch-b");
    expect(await (await switchTo("leaf-b")).json()).toMatchObject({ branchEpoch: 2 });
  });

  it("switches when deleting an active subtree and falls back to its parent without siblings", async () => {
    const remove = (nodeId: string, childId: string) =>
      app.request(`/api/sessions/${sessionId}/branches/nodes/${nodeId}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cascade: true,
          expectedDeletedNodeIds: [nodeId, childId],
        }),
      });
    const first = await remove("branch-a", "leaf-a");
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ switched: true, activeNodeId: "leaf-b", branchEpoch: 2, deletedNodeIds: ["branch-a", "leaf-a"], view: { session: { id: sessionId } } });
    const second = await remove("branch-b", "leaf-b");
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ switched: true, activeNodeId: "root", branchEpoch: 3, nodes: [{ id: "root", activeChildId: null }] });
  });

  it("refuses unsettled work until explicitly discarded", async () => {
    const rpcApprovalGate = createRpcApprovalGate();
    const live = (await store.getSession(sessionId))!;
    const pending = rpcApprovalGate.evaluate({ sessionId, sessionScope: sessionApprovalScope(live, "test-plugin"), pluginId: "test-plugin", action: "test", trustLevel: "community", payload: {} });
    expect(pending.status).toBe("pending");
    const job = await createRuntimeJob(store, { sessionId, jobId: "job-1", pluginId: "test-plugin", runtimeId: "test-runtime", origin: { activation: "manual", sourceTurnId: "turn-leaf-a" }, payload: {} });
    app = createApp(store, { rpcApprovalGate });
    const refused = await switchTo("leaf-b");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "branch_unsettled_work", details: { activeJobs: [{ jobId: job.jobId, status: "queued" }], pendingApprovals: 1 } });
    expect((await store.getSession(sessionId))?.activeNodeId).toBe("leaf-a");
    expect((await switchTo("leaf-b", true)).status).toBe(200);
    expect((await getRuntimeJob(store, job))?.status).toBe("cancelled");
    expect(rpcApprovalGate.listAllPendingForSession(sessionId)).toEqual([]);
  });

  it.each([
    {
      reason: "missing cascade",
      confirmation: { expectedDeletedNodeIds: ["branch-a", "leaf-a"] },
    },
    { reason: "missing scope", confirmation: { cascade: true } },
    {
      reason: "wrong scope",
      confirmation: {
        cascade: true,
        expectedDeletedNodeIds: ["branch-a", "leaf-b"],
      },
    },
    {
      reason: "duplicate IDs",
      confirmation: {
        cascade: true,
        expectedDeletedNodeIds: ["branch-a", "leaf-a", "leaf-a"],
      },
    },
  ])(
    "preserves queued work when a non-leaf delete is refused for $reason",
    async ({ confirmation }) => {
      const job = await createRuntimeJob(store, {
        sessionId,
        jobId: "job-delete-guard",
        pluginId: "test-plugin",
        runtimeId: "test-runtime",
        origin: { activation: "manual", sourceTurnId: "turn-leaf-a" },
        payload: {},
      });

      const before = await store.listTurnNodes(sessionId);
      const refused = await app.request(
        `/api/sessions/${sessionId}/branches/nodes/branch-a`,
        {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...confirmation, discardUnsettled: true }),
        },
      );
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: "branch_has_descendants",
        details: { descendantCount: 1 },
      });
      expect((await getRuntimeJob(store, job))?.status).toBe("queued");
      expect(await store.getSession(sessionId)).toMatchObject({
        activeNodeId: "leaf-a",
        branchEpoch: 1,
      });
      expect(await store.listTurnNodes(sessionId)).toEqual(before);
    },
  );

  it("rejects submit_actions.payload.branchFromNodeId during pre-registration admission without side effects", async () => {
    const ensureEmbeddingLock = vi.fn(async () => {});
    const actionApp = createApp(store, { ensureEmbeddingLock });

    const missingNodeRes = await actionApp.request("/api/actions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "req-missing",
        sessionId,
        type: "submit_actions",
        payload: {
          actions: [{ kind: "say", text: "What if?" }],
          branchFromNodeId: "other-root",
        },
      }),
    });
    expect(missingNodeRes.status).toBe(200);
    const missingEvents = parseJsonFrames(await missingNodeRes.text());
    expect(missingEvents).toContainEqual(
      expect.objectContaining({
        type: "error.occurred",
        payload: expect.objectContaining({ code: "branch_node_not_found" }),
      }),
    );

    expect(ensureEmbeddingLock).not.toHaveBeenCalled();
    expect(await store.listMessages(sessionId)).toHaveLength(0);
  });

  it("uses target plugin approvals before checking out the parent", async () => {
    const communityPluginId = "community-story";
    const rpcApprovalGate = createRpcApprovalGate();
    const ensureEmbeddingLock = vi.fn(async () => {});
    const target = (await store.getTurnNode("branch-a"))!;
    const { payload } = await captureBranchBasePayload(store, sessionId);
    await store.saveTurnNode({ ...target, statePayload: { session: { ...payload.session, activePlugins: ["fake-narrator", communityPluginId] } } });
    const actionApp = createApp(store, { rpcApprovalGate, communityPluginId, ensureEmbeddingLock });
    const response = await actionApp.request("/api/actions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "req-preflight-order", sessionId, type: "submit_actions", payload: { actions: [{ kind: "say", text: "Branch before approvals" }], branchFromNodeId: target.id } }),
    });
    expect(response.status).toBe(202);
    expect(rpcApprovalGate.listAllPendingForSession(sessionId)).toHaveLength(1);
    expect(ensureEmbeddingLock).not.toHaveBeenCalled();
    expect((await store.getSession(sessionId))?.activeNodeId).toBe("leaf-a");
  });

  it("refuses a frozen rewrite on the current parent before prompting for its plugins", async () => {
    const communityPluginId = "community-story";
    const gate = createRpcApprovalGate();
    const parent = (await store.getTurnNode("branch-a"))!;
    const { payload } = await captureBranchBasePayload(store, sessionId);
    await store.saveTurnNode({ ...parent, statePayload: { session: { ...payload.session, activePlugins: [communityPluginId] } } });
    await store.updateSession(sessionId, { activeNodeId: parent.id });
    const job = await createRuntimeJob(store, { sessionId, jobId: "non-settling", pluginId: communityPluginId, runtimeId: communityPluginId, origin: { activation: "manual", sourceTurnId: parent.turnId }, payload: {} });
    const actionApp = createApp(store, { rpcApprovalGate: gate, communityPluginId });
    const response = await actionApp.request("/api/actions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "req-same-parent", sessionId, type: "submit_actions", payload: { actions: [{ kind: "say", text: "alternative" }], branchFromNodeId: parent.id, beforeNodeId: "leaf-a" } }),
    });
    expect(response.status).toBe(200);
    expect(parseJsonFrames(await response.text())).toContainEqual(expect.objectContaining({ type: "error.occurred", payload: expect.objectContaining({ code: "branch_unsettled_work" }) }));
    expect(gate.listAllPendingForSession(sessionId)).toEqual([]);
    expect(await getRuntimeJob(store, job)).toMatchObject({ status: "queued" });
    expect(await store.getSession(sessionId)).toMatchObject({ activeNodeId: parent.id, branchEpoch: 1 });
  });

  it("branches from prior input and restores historical messages and world records in both directions", async () => {
    const id = "played-session";
    await seedSession(store, id);
    await store.updateSession(id, { completedPlayerTurns: 0 });
    const play = async (label: string, branchFromNodeId?: string, inputMessageId?: string) => {
      const response = await app.request("/api/actions", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId: `req-${label}`, sessionId: id, type: "submit_actions", payload: { actions: [{ kind: "say", text: label }], branchFromNodeId, inputMessageId } }),
      });
      expect(response.status).toBe(200);
      const events = parseJsonFrames(await response.text());
      expect(events).toContainEqual(expect.objectContaining({ type: "execution.completed", payload: expect.objectContaining({ committed: true }) }));
      expect(events).toContainEqual(expect.objectContaining({ type: "branch.updated", payload: expect.objectContaining({ reason: "commit" }) }));
      if (branchFromNodeId) expect(events[0]).toMatchObject({ type: "branch.switched", payload: { activeNodeId: branchFromNodeId, branchEpoch: 1 } });
      return (await store.getSession(id))!.activeNodeId!;
    };
    const createdAt = new Date().toISOString();
    await store.addMessage({ sessionId: id, id: "draft", content: "one", role: "user", createdAt });
    const one = await play("one", undefined, "draft");
    await store.upsertCharacter({ sessionId: id, id: "hero", name: "One", type: "pc", version: 1, createdAt, updatedAt: createdAt });
    await play("two");
    await store.setPluginData({ sessionId: id, id: "state", pluginId: "test-plugin", namespace: "facts", key: "fact", value: "two", createdAt, updatedAt: createdAt });
    const three = await play("three");
    await store.upsertLorebookEntries([{ sessionId: id, id: "lore", owner: { kind: "world" }, keys: ["city"], content: "Three", strategy: "constant", position: "before_char", insertionOrder: 1, enabled: true, createdAt, updatedAt: createdAt }]);
    await store.addMessage({ sessionId: id, id: "route-note", content: "only on main", role: "system", createdAt });
    const side = await play("two-b", one);
    const live = await store.getSession(id);
    expect(live).toMatchObject({ completedPlayerTurns: 2, activeNodeId: side, branchEpoch: 1 });
    expect((await store.listMessages(id)).filter((row) => row.role === "user").map(({ content }) => content)).toEqual(["one", "two-b"]);
    expect((await store.getMessage(id, "draft"))?.metadata).toMatchObject({ turnId: expect.any(String) });
    expect(await store.getMessage(id, "route-note")).toBeNull();
    expect((await store.listCharacters(id)).map(({ name }) => name)).toEqual(["One"]);
    expect(await store.listPluginDataSessionScope(id)).not.toContainEqual(expect.objectContaining({ id: "state" }));
    expect(await store.listSessionLorebookEntries(id)).toEqual([]);
    const manual = await app.request(`/api/sessions/${id}/snapshots`, { method: "POST" });
    expect(manual.status).toBe(201);
    expect(await manual.json()).toMatchObject({ branchNodeId: side });
    expect((await store.listSnapshots(id)).find((row) => row.kind === "auto")?.branchNodeId).toBe(one);
    const restored = await app.request(`/api/sessions/${id}/branches/switch`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nodeId: three }),
    });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ activeNodeId: three, branchEpoch: 2, view: { session: { completedPlayerTurns: 3 } } });
    expect((await store.getMessage(id, "draft"))?.content).toBe("one");
    expect((await store.getMessage(id, "route-note"))?.content).toBe("only on main");
    expect((await store.listSessionLorebookEntries(id)).map(({ content }) => content)).toEqual(["Three"]);
    expect((await store.getPluginData(id, "test-plugin", "facts", "fact"))?.value).toBe("two");
  });
});
