/** Session turn-tree topology and branch checkout routes. */
import { Hono, type Context } from "hono";
import {
  BranchNodeNotFoundError,
  CannotDeleteBranchRootError,
  branchPathToNode,
  checkoutSessionBranchNode,
  deleteSessionBranchSubtree,
} from "@covel/runtime";
import {
  branchSubtree,
  branchDeleteRequestSchema,
  branchLabelRequestSchema,
  branchSwitchRequestSchema,
  type BranchDeleteResponse,
  type BranchSwitchResponse,
  type SessionBranchSummary,
  type SessionBranchView,
  type TurnNodeSummary,
} from "@covel/shared/branch";
import type {
  DataStore,
  SessionRecord,
  StoreTransaction,
  TurnNodeRecord,
} from "@covel/store";
import {
  errorBody,
  okBody,
  parseJsonBody,
  SESSION_BUSY_CODE,
  SESSION_BUSY_MESSAGE,
} from "../../api-error.js";
import type { SessionLock } from "../../lib/session-lock.js";
import {
  BRANCH_UNSETTLED_WORK_CODE,
  BRANCH_UNSETTLED_WORK_MESSAGE,
  cancelBranchJobs,
  emitBranchUpdated,
  finishBranchDiscard,
  hasUnsettledBranchWork,
  inspectBranchUnsettledWork,
  lockBranchJobWrites,
  readSessionAfterCheckout,
  syncBranchCheckout,
} from "./branch-host-sync.js";
import { readLockedSession } from "./session/locked-mutation.js";
import {
  resolveSessionParam,
  SESSION_NOT_FOUND_CODE,
} from "./session/session-guard.js";
import { buildHydratedSessionView } from "./session/view-route.js";

type Env = {
  Variables: {
    store: DataStore;
    sessionLock: SessionLock;
  };
};

export const branchRoutes = new Hono<Env>();

function summary(node: TurnNodeRecord, childCount?: number): TurnNodeSummary {
  return {
    id: node.id,
    parentNodeId: node.parentNodeId ?? null,
    activeChildId: node.activeChildId ?? null,
    turnId: node.turnId,
    logicalTurn: node.logicalTurn,
    seq: node.seq,
    ...(node.label == null ? {} : { label: node.label }),
    ...(node.inputSummary == null ? {} : { inputSummary: node.inputSummary }),
    checkpointKind: node.checkpointKind,
    createdAt: node.createdAt,
    ...(childCount === undefined ? {} : { childCount }),
  };
}

async function branchSummary(
  store: DataStore,
  session: SessionRecord,
): Promise<SessionBranchSummary> {
  const nodes = await store.listTurnNodes(session.id);
  const childCounts = new Map<string, number>();
  for (const node of nodes) {
    if (node.parentNodeId != null) {
      childCounts.set(
        node.parentNodeId,
        (childCounts.get(node.parentNodeId) ?? 0) + 1,
      );
    }
  }
  return {
    activeNodeId: session.activeNodeId ?? null,
    branchEpoch: session.branchEpoch ?? 0,
    nodes: nodes.map((node) => summary(node, childCounts.get(node.id) ?? 0)),
  };
}

async function withLockedBranch(
  c: Context,
  expectedSession: SessionRecord,
  mutate: (session: SessionRecord) => Promise<Response>,
): Promise<Response> {
  const sessionId = expectedSession.id;
  const lock = c.get("sessionLock");
  const run = async () => {
    const live = await readLockedSession({
      c,
      store: c.get("store"),
      sessionId,
      expectedSession,
      allowedStatuses: "any",
    });
    if (live instanceof Response) return live;
    try {
      return await mutate(live);
    } catch (error) {
      if (error instanceof BranchNodeNotFoundError)
        return c.json(
          errorBody("Branch node not found", { code: "not_found" }),
          404,
        );
      if (error instanceof CannotDeleteBranchRootError)
        return c.json(
          errorBody(error.message, { code: "cannot_delete_root_node" }),
          400,
        );
      throw error;
    }
  };
  if (!lock.tryWithLock) return lock.withLock(sessionId, run);
  const result = await lock.tryWithLock(sessionId, run);
  return result.acquired
    ? result.value
    : c.json(
        errorBody(SESSION_BUSY_MESSAGE, { code: SESSION_BUSY_CODE }),
        result.reason === "busy" ? 409 : 503,
      );
}

async function checkUnsettled(
  c: Context,
  tx: StoreTransaction,
  sessionId: string,
): Promise<Response | undefined> {
  await lockBranchJobWrites(tx, sessionId);
  const details = await inspectBranchUnsettledWork(
    tx,
    sessionId,
    c.get("rpcApprovalGate"),
  );
  if (hasUnsettledBranchWork(details))
    return c.json(
      errorBody(BRANCH_UNSETTLED_WORK_MESSAGE, {
        code: BRANCH_UNSETTLED_WORK_CODE,
        details,
      }),
      409,
    );
}

branchRoutes.get("/:id/branches", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  return c.json(await branchSummary(c.get("store"), guard.session));
});

branchRoutes.get("/:id/branches/view", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  return withLockedBranch(c, guard.session, async (session) => {
    const view = await buildHydratedSessionView(c, session.id);
    if (!view)
      return c.json(
        errorBody(`Session not found: ${session.id}`, {
          code: SESSION_NOT_FOUND_CODE,
        }),
        404,
      );
    const response: SessionBranchView = {
      ...(await branchSummary(c.get("store"), session)),
      view,
    };
    return c.json(response);
  });
});

branchRoutes.post("/:id/branches/switch", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const parsed = await parseJsonBody(c, branchSwitchRequestSchema);
  if (parsed instanceof Response) return parsed;
  const store = c.get("store");
  const id = guard.session.id;
  return withLockedBranch(c, guard.session, async (session) => {
    const { nodeId, discardUnsettled } = parsed.body;
    if ((await store.getTurnNode(nodeId))?.sessionId !== id)
      throw new BranchNodeNotFoundError(nodeId);
    const switching = nodeId !== session.activeNodeId;
    const result = await store.withTransaction(async (tx) => {
      if (switching && !discardUnsettled) {
        const denied = await checkUnsettled(c, tx, id);
        if (denied) return denied;
      }
      const cancelled =
        switching && discardUnsettled ? await cancelBranchJobs(tx, id) : [];
      return {
        checkout: await checkoutSessionBranchNode(tx, id, nodeId),
        cancelled,
      };
    });
    if (result instanceof Response) return result;
    const { checkout, cancelled } = result;
    const live = await readSessionAfterCheckout(store, id);
    if (checkout.previousActiveNodeId !== checkout.activeNodeId) {
      if (discardUnsettled) await finishBranchDiscard(c, id, cancelled);
      await syncBranchCheckout(c, live, checkout.previousActiveNodeId);
    }
    const response: BranchSwitchResponse = {
      ...(await branchSummary(store, live)),
      view: await buildHydratedSessionView(c, id),
    };
    return c.json(response);
  });
});

branchRoutes.patch("/:id/branches/nodes/:nodeId", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const parsed = await parseJsonBody(c, branchLabelRequestSchema);
  if (parsed instanceof Response) return parsed;
  const store = c.get("store");
  const id = guard.session.id;
  const nodeId = c.req.param("nodeId");
  return withLockedBranch(c, guard.session, async (session) => {
    const node = await store.getTurnNode(nodeId);
    if (node?.sessionId !== id) throw new BranchNodeNotFoundError(nodeId);
    if (node.parentNodeId == null) {
      return c.json(
        errorBody("The root branch cannot be renamed", {
          code: "cannot_rename_root_node",
        }),
        400,
      );
    }
    const updated = { ...node, label: parsed.body.label };
    await store.saveTurnNode(updated);
    emitBranchUpdated(c, session, "rename");
    return c.json(summary(updated));
  });
});

branchRoutes.delete("/:id/branches/nodes/:nodeId", async (c) => {
  const guard = await resolveSessionParam(c);
  if (!guard.ok) return guard.response;
  const parsed = await parseJsonBody(c, branchDeleteRequestSchema, {
    allowEmpty: true,
  });
  if (parsed instanceof Response) return parsed;
  const store = c.get("store");
  const id = guard.session.id;
  const nodeId = c.req.param("nodeId");
  return withLockedBranch(c, guard.session, async (session) => {
    const target = await store.getTurnNode(nodeId);
    if (target?.sessionId !== id) throw new BranchNodeNotFoundError(nodeId);
    if (target.parentNodeId == null) throw new CannotDeleteBranchRootError();
    const allNodes = await store.listTurnNodes(id);
    // Deleting a non-leaf drops every descendant along with the node. That is
    // destructive across independent player-authored lines, so it must be
    // confirmed explicitly; otherwise nothing cancels, mutates, or deletes.
    const actualIds = branchSubtree(allNodes, nodeId).ids;
    const descendantCount = actualIds.size - 1;
    const confirmed = parsed.body.expectedDeletedNodeIds;
    if (
      (descendantCount > 0 && (!parsed.body.cascade || !confirmed)) ||
      (confirmed &&
        (confirmed.length !== actualIds.size ||
          new Set(confirmed).size !== actualIds.size ||
          confirmed.some((id) => !actualIds.has(id))))
    ) {
      return c.json(
        errorBody("Refresh the branch tree and confirm the deletion scope", {
          code: "branch_has_descendants",
          details: { descendantCount },
        }),
        409,
      );
    }
    const switching =
      session.activeNodeId != null &&
      branchPathToNode(allNodes, session.activeNodeId).some(
        (node) => node.id === nodeId,
      );
    const result = await store.withTransaction(async (tx) => {
      if (switching && !parsed.body.discardUnsettled) {
        const denied = await checkUnsettled(c, tx, id);
        if (denied) return denied;
      }
      const cancelled =
        switching && parsed.body.discardUnsettled
          ? await cancelBranchJobs(tx, id)
          : [];
      return {
        outcome: await deleteSessionBranchSubtree(tx, id, nodeId),
        cancelled,
      };
    });
    if (result instanceof Response) return result;
    const { outcome, cancelled } = result;
    const live = await readSessionAfterCheckout(store, id);
    if (outcome.switched) {
      if (parsed.body.discardUnsettled)
        await finishBranchDiscard(c, id, cancelled);
      await syncBranchCheckout(c, live, session.activeNodeId ?? null);
    }
    emitBranchUpdated(c, live, "delete");
    const response: BranchDeleteResponse = okBody({
      ...outcome,
      nodes: (await branchSummary(store, live)).nodes,
      ...(outcome.switched
        ? { view: await buildHydratedSessionView(c, id) }
        : {}),
    });
    return c.json(response);
  });
});
