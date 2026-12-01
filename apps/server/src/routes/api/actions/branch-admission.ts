import type { Context } from "hono";
import {
  checkoutSessionBranchNode,
  interactionSubmissionPayload,
  materializeBranchState,
  restoreSessionBranchAfterRewrite,
} from "@covel/runtime";
import type { ValidatedActionRequest } from "@covel/shared";
import type { DataStore, SessionRecord } from "@covel/store";
import {
  BRANCH_UNSETTLED_WORK_CODE,
  BRANCH_UNSETTLED_WORK_MESSAGE,
  cancelBranchJobs,
  finishBranchDiscard,
  hasUnsettledBranchWork,
  inspectBranchUnsettledWork,
  readSessionAfterCheckout,
  lockBranchJobWrites,
  syncBranchCheckout,
} from "../branch-host-sync.js";
import { preflightFormApprovals } from "../plugin-rpc/form-approvals.js";
import { ActionRejectedError, entryRejection } from "./action-rejection.js";
import { preflightActionApprovals } from "./approval-preflight.js";
import { assertRecoverableTurn } from "./execution-recovery.js";
import {
  actionContext,
  assertInputUncommitted,
  resolveActionsFor,
} from "./player-input.js";
import { ActionValidationError } from "./submit-actions.js";

export type SubmitActions = Extract<
  ValidatedActionRequest,
  { type: "submit_actions" }
>;
export type BranchActionPayload = SubmitActions["payload"] & {
  readonly branchFromNodeId: string;
};
export type BranchAction = SubmitActions & {
  readonly payload: BranchActionPayload;
};
export type ActionAdmissionReader = Pick<
  DataStore,
  "listCharacters" | "listTurnMessages" | "listPlayerInputs" | "getMessage"
>;

export function isBranchAction(
  body: ValidatedActionRequest,
): body is BranchAction {
  return (
    body.type === "submit_actions" &&
    body.payload.branchFromNodeId !== undefined
  );
}

export function branchChanged(): ActionRejectedError {
  return new ActionRejectedError(
    "The active branch changed; refresh the session before trying again",
    "branch_changed",
  );
}

/** 只读还原目标视图；同节点改写也使用原回合开始时的状态，而不是当前投影。 */
export async function readActionBranch(
  store: DataStore,
  session: SessionRecord,
  { branchFromNodeId, beforeNodeId }: BranchActionPayload,
): Promise<{ session: SessionRecord; reader: ActionAdmissionReader }> {
  const nodes = await store.listTurnNodes(session.id);
  if (
    !nodes.some((node) => node.id === branchFromNodeId) ||
    (beforeNodeId !== undefined &&
      !nodes.some(
        (node) =>
          node.id === beforeNodeId && node.parentNodeId === branchFromNodeId,
      ))
  ) {
    throw new ActionRejectedError(
      "The requested branch node was not found",
      "branch_node_not_found",
    );
  }
  if (branchFromNodeId === session.activeNodeId && beforeNodeId === undefined)
    return { session, reader: store };
  const state = materializeBranchState(nodes, branchFromNodeId, {
    beforeNodeId,
  });
  return {
    session: { ...session, ...state.session },
    reader: {
      listCharacters: async () => [...state.characters],
      listTurnMessages: async (_id, options) =>
        state.turnMessages.filter(
          (row) =>
            options?.turnId === undefined || row.turnId === options.turnId,
        ),
      listPlayerInputs: async () => [...state.playerInputs],
      getMessage: async (_id, id) =>
        state.messages.find((row) => row.id === id) ?? null,
    },
  };
}

export function assertActionBranchActive(session: SessionRecord): void {
  if (session.status !== "active")
    throw new ActionRejectedError(
      "The requested branch must be active to accept actions",
      "session_not_active",
    );
}

/** 不切换节点的普通历史请求可让当前分支的作业照常结算。 */
export async function assertNoUnsettledBranchWork(
  c: Context,
  sessionId: string,
  reader: Pick<DataStore, "queryPluginData"> = c.get("store"),
  settlingPlugins?: readonly string[],
): Promise<void> {
  const details = await inspectBranchUnsettledWork(
    reader,
    sessionId,
    c.get("rpcApprovalGate"),
    settlingPlugins,
  );
  if (hasUnsettledBranchWork(details))
    throw new ActionRejectedError(
      BRANCH_UNSETTLED_WORK_MESSAGE,
      BRANCH_UNSETTLED_WORK_CODE,
      details,
    );
}

/** 在 checkout 前复核准入。此前的 HTTP 预检已负责发起审批。 */
export async function assertLockedActionBranch(
  c: Context,
  live: SessionRecord,
  body: BranchAction,
): Promise<void> {
  const store = c.get("store");
  const { session, reader } = await readActionBranch(store, live, body.payload);
  assertActionBranchActive(session);
  const denied = await preflightActionApprovals(c, session, body, {
    allowPrompt: false,
  });
  if (denied) throw await entryRejection(denied);
  try {
    const context = await actionContext(
      reader,
      c.get("pluginRegistry"),
      session,
    );
    const actions = await resolveActionsFor(
      reader,
      context,
      session,
      body.payload.actions,
    );
    const answers = interactionSubmissionPayload(actions);
    if (answers) {
      const denied = await preflightFormApprovals(c, session, answers, reader, {
        allowPrompt: false,
      });
      if (denied) throw await entryRejection(denied);
    }
  } catch (error) {
    if (!(error instanceof ActionValidationError)) throw error;
    throw new ActionRejectedError(error.message, error.code, error.details);
  }
  await assertRecoverableTurn(
    store,
    live.id,
    body.payload.recoverFromTurnId,
    body,
  );
  await assertInputUncommitted(reader, live.id, body.payload.inputMessageId);
}

type ActionBranchCheckout = Awaited<
  ReturnType<typeof checkoutSessionBranchNode>
>;
export type FrozenActionBranch = Pick<
  ActionBranchCheckout,
  "activeNodeId" | "branchEpoch" | "writeSeq"
> & {
  readonly parentTailDelta: NonNullable<
    ActionBranchCheckout["parentTailDelta"]
  > | null;
};

/** 调用者持有会话锁；批准丢弃的作业与 checkout 一起提交。 */
export async function checkoutActionBranch(
  c: Context,
  sessionId: string,
  { branchFromNodeId, beforeNodeId, discardUnsettled }: BranchActionPayload,
) {
  const store = c.get("store");
  return store.withTransaction(async (tx) => {
    if (!discardUnsettled) {
      await lockBranchJobWrites(tx, sessionId);
      await assertNoUnsettledBranchWork(c, sessionId, tx);
    }
    const cancelled = discardUnsettled
      ? await cancelBranchJobs(tx, sessionId)
      : [];
    const checkout = await checkoutSessionBranchNode(
      tx,
      sessionId,
      branchFromNodeId,
      { beforeNodeId },
    );
    return { checkout, cancelled };
  });
}

export async function syncActionBranch(
  c: Context,
  sessionId: string,
  result: Awaited<ReturnType<typeof checkoutActionBranch>>,
  discardUnsettled?: boolean,
): Promise<SessionRecord> {
  if (discardUnsettled)
    await finishBranchDiscard(c, sessionId, result.cancelled);
  const live = await readSessionAfterCheckout(c.get("store"), sessionId);
  await syncBranchCheckout(c, live, result.checkout.previousActiveNodeId);
  return live;
}

/** 用节点和 epoch 限定恢复；提交的子节点不会被回滚。 */
export async function restoreActionBranch(
  c: Context,
  sessionId: string,
  branch: FrozenActionBranch,
): Promise<void> {
  const store = c.get("store");
  if (await restoreSessionBranchAfterRewrite(store, sessionId, branch)) {
    const live = await readSessionAfterCheckout(store, sessionId);
    await syncBranchCheckout(c, live, branch.activeNodeId, "rewrite-rollback");
  }
}
