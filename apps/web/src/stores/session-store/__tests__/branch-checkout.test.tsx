import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionSnapshot } from "@covel/shared";
import type { SessionBranchSummary } from "@covel/shared/branch";
import i18n from "@/i18n";
import * as api from "@/services/api";
import { ApiError } from "@/services/api/request.js";
import {
  setStorageMode,
  type DataService,
  type SessionWorkspace,
} from "@/services/data-service.js";
import { subscribeToast } from "@/lib/toast-channel.js";
import { createSessionWorkspace } from "@/services/data-service/workspace.js";
import { subscribeConfirm } from "@/lib/confirm-channel.js";
import * as slots from "@/stores/ui-slot-store.js";
import { handleBranchSwitchedEvent } from "../branch-projection.js";
import {
  createSubscriptionEventHandler,
  rehydrateSessionSideState,
} from "../subscription.js";
import { createSseEventHandler } from "../sse-handler.js";
import type { SessionActions } from "../context.js";
import { useBuildSessionActions } from "../actions.js";
import { initialState, reducer } from "../reducer.js";
import type { SessionAction, SessionState, StreamMessage } from "../types.js";

const timestamp = "2026-09-19T00:00:00Z";
const session: api.SessionRecord = {
  id: "test-session",
  worldId: "world",
  locale: "en-US",
  status: "active",
  phase: "playing",
  autoAdvanceLimit: 3,
  completedPlayerTurns: 2,
  setupRuntimes: {},
  seats: [],
  activePlugins: [],
  createdAt: timestamp,
  updatedAt: timestamp,
};
const summary: SessionBranchSummary = {
  activeNodeId: "opening",
  branchEpoch: 2,
  nodes: [],
};
const snapshot: SessionSnapshot = {
  session: { ...session, branchEpoch: 2, completedPlayerTurns: 1 },
  dimensions: {},
  characters: [],
  plugins: [],
  messages: [
    {
      id: "form",
      turnId: "kept",
      role: "assistant",
      content: "Question",
      createdAt: timestamp,
      block: { interactionId: "answer" },
    },
  ],
  submittedInteractions: [
    { turnId: "kept", interactionId: "answer", values: { answer: "yes" } },
  ],
  executionSteps: [
    {
      type: "runtime.started",
      turnId: "kept",
      timestamp,
      payload: { runtimeId: "runtime", pluginId: "provider" },
    },
  ],
};
const oldMessage: StreamMessage = {
  id: "old",
  turnId: "old-turn",
  role: "user",
  content: "Old route",
  timestamp,
};
const opening = {
  id: "opening",
  parentNodeId: null,
  activeChildId: "old",
  turnId: "opening-turn",
  logicalTurn: 0,
  seq: 0,
  checkpointKind: "base",
  createdAt: timestamp,
} as const;
const old = {
  ...opening,
  id: "old",
  parentNodeId: opening.id,
  activeChildId: null,
  turnId: oldMessage.turnId!,
  logicalTurn: 1,
  seq: 1,
};
const oldTree = {
  activeNodeId: old.id,
  branchEpoch: 1,
  nodes: [opening, old],
};

function priorState(): SessionState {
  return {
    ...initialState,
    projectedBranchEpoch: 0,
    session,
    messages: [oldMessage],
    submittedBlockIds: new Set(["old-form"]),
    submittedBlockValues: { "old-form": { answer: "no" } },
    gameState: { previousOnly: true },
    executionSteps: [
      {
        runtimeId: "old",
        pluginId: "provider",
        status: "completed",
        turnId: "old-turn",
      },
    ],
  };
}

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  setStorageMode("remote");
  await i18n.changeLanguage("zh-CN");
});

it("pins the first published epoch before the history loads and ignores later record-only refreshes", async () => {
  const { actions, dispatch } = setup({ session: null });
  const send = vi
    .spyOn(api, "sendAction")
    .mockImplementation((_request, _onEvent, _onError, onDone) => {
      onDone?.();
      return new AbortController();
    });
  const refreshed = { ...session, phase: "setup" as const, branchEpoch: 2 };
  vi.spyOn(api, "getSession").mockResolvedValue(refreshed);
  await act(async () => {
    dispatch({
      type: "SET_SESSION",
      session: { ...refreshed, branchEpoch: 0 },
    });
    dispatch({ type: "SET_SESSION", session: refreshed });
    actions.beginAdventure();
  });
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    type: "start_session",
    expectedBranchEpoch: 0,
  });
});

it("cannot send with an unknown remote epoch", async () => {
  const { actions, dispatch } = setup({ projectedBranchEpoch: null });
  const send = vi
    .spyOn(api, "sendAction")
    .mockImplementation((_request, _event, _error, done) => {
      done?.();
      return new AbortController();
    });
  vi.spyOn(api, "getSession").mockResolvedValue(session);
  expect(actions.sendMessage("wait")).toBe(false);
  expect(send).not.toHaveBeenCalled();
  dispatch({
    type: "MARK_BRANCH_PROJECTION_PENDING",
    sessionId: session.id,
    branchEpoch: 0,
  });
  dispatch({
    type: "CONFIRM_BRANCH_PROJECTION",
    sessionId: session.id,
    branchEpoch: 0,
  });
  await act(async () => expect(actions.sendMessage("ready")).toBe(true));
  expect(send.mock.calls[0]?.[0]).toMatchObject({ expectedBranchEpoch: 0 });
});

it("replaces messages, answers, execution rows and game state on checkout", () => {
  const state = reducer(priorState(), {
    type: "REPLACE_SESSION_FOR_BRANCH",
    sessionId: session.id,
    snapshot,
    summary,
  });
  expect(state.messages.map((message) => message.id)).toEqual(["form"]);
  expect(state.submittedBlockIds).toEqual(new Set(["form"]));
  expect(state.submittedBlockValues).toEqual({ form: { answer: "yes" } });
  expect(state.executionSteps.map((step) => step.turnId)).toEqual(["kept"]);
  expect(state.gameState).toMatchObject({ characters: [], dimensions: {} });
  expect(state.gameState).not.toHaveProperty("previousOnly");
  expect(state.session).toMatchObject({
    completedPlayerTurns: 1,
    activeNodeId: "opening",
    branchEpoch: 2,
  });
});

it("keeps only the admitted request and its live progress when checkout hydration arrives during a stream", () => {
  const state = priorState();
  const live = {
    ...oldMessage,
    id: "new",
    requestId: "request",
    turnId: "new-turn",
  };
  const next = reducer(
    {
      ...state,
      messages: [oldMessage, live],
      executing: true,
      executionSteps: [
        ...state.executionSteps,
        {
          runtimeId: "new",
          pluginId: "provider",
          turnId: "new-turn",
          status: "running",
        },
      ],
    },
    {
      type: "REPLACE_SESSION_FOR_BRANCH",
      sessionId: session.id,
      snapshot,
      summary,
      preserveRequestId: "request",
    },
  );
  expect(next.messages.map((message) => message.id)).toEqual(["form", "new"]);
  expect(next.executionSteps.map((step) => step.turnId)).toEqual([
    "new-turn",
    "kept",
  ]);
  expect(next.executing).toBe(true);
});

function setup(initial: Partial<SessionState> = {}, deferred?: Promise<void>) {
  const stateRef = { current: { ...priorState(), ...initial } };
  const refs = {
    stateRef,
    sessionIdRef: { current: session.id },
    sessionGenerationRef: { current: 1 },
    lastBackfilledTurnIdRef: { current: null },
  };
  const dispatch = (action: SessionAction) => {
    stateRef.current = reducer(stateRef.current, action);
  };
  const ds = {} as DataService;
  const remote = createSessionWorkspace(ds, "remote");
  const workspace: SessionWorkspace = deferred
    ? {
        hydrate: remote.hydrate,
        checkpoint: remote.checkpoint,
        run: async (id, request, mutate, options) => {
          await deferred;
          return remote.run(id, request, mutate, options);
        },
      }
    : remote;
  const handleSseEvent = vi.fn(createSseEventHandler({ dispatch, ...refs }));
  const result = renderHook(() =>
    useBuildSessionActions({
      state: stateRef.current,
      dispatch,
      refs,
      ds,
      workspace,
      handleSseEvent,
    }),
  );
  return {
    actions: result.result.current,
    handleSseEvent,
    stateRef,
    dispatch,
    refs,
  };
}
const details = {
  activeJobs: [
    {
      jobId: "job",
      runtimeId: "runtime",
      pluginId: "provider",
      status: "queued",
    },
  ],
  pendingApprovals: 1,
};

it("retries a checkout with discardUnsettled only after the player confirms", async () => {
  const { actions, stateRef } = setup();
  const switchRoute = vi
    .spyOn(api, "switchSessionBranch")
    .mockRejectedValueOnce(
      new ApiError(
        409,
        "/branches/switch",
        JSON.stringify({
          error: "Unsettled",
          code: "branch_unsettled_work",
          details,
        }),
      ),
    )
    .mockResolvedValueOnce({ ...summary, view: snapshot });
  vi.spyOn(api, "listSessionPlugins").mockResolvedValue({
    items: [],
    commands: [],
    unavailable: [],
  });
  vi.spyOn(api, "listSessionPluginData").mockResolvedValue([]);
  vi.spyOn(api, "listSuspensions").mockResolvedValue([]);
  vi.spyOn(api, "getSessionActionKinds").mockResolvedValue({
    kinds: [],
    seats: [],
  });
  vi.spyOn(slots, "recoverUiSlots").mockResolvedValue(undefined);
  vi.spyOn(api, "getSession").mockResolvedValue({
    ...session,
    branchEpoch: summary.branchEpoch,
    completedPlayerTurns: snapshot.session.completedPlayerTurns,
  });
  const confirm = vi.fn(
    (request: Parameters<Parameters<typeof subscribeConfirm>[0]>[0]) =>
      request.resolve(true),
  );
  const stop = subscribeConfirm(confirm);
  try {
    await act(async () =>
      expect(await actions.switchBranch("opening")).toBe(true),
    );
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({ destructive: true });
    expect(switchRoute.mock.calls).toEqual([
      [session.id, "opening", { discardUnsettled: false }],
      [session.id, "opening", { discardUnsettled: true }],
    ]);
    expect(stateRef.current.branchTree).toEqual(summary);
  } finally {
    stop();
  }
});

it.each([false, true])(
  "handles SSE unsettled work with confirmation %s and keeps the editor in charge of the draft",
  async (confirmed) => {
    const { actions, stateRef, handleSseEvent } = setup({
      session: {
        ...session,
        status: confirmed ? "ended" : "paused",
        branchEpoch: 3,
      },
      projectedBranchEpoch: 0,
    });
    const send = vi
      .spyOn(api, "sendAction")
      .mockImplementation((request, onEvent, _onError, onDone) => {
        const discard =
          request.type === "submit_actions" && request.payload.discardUnsettled;
        onEvent({
          type: discard ? "execution.started" : "error.occurred",
          payload: discard ? {} : { code: "branch_unsettled_work", details },
          flowId: "flow",
          traceId: "trace",
          sessionId: session.id,
          requestId: request.requestId,
          turnId: "new-turn",
          seq: 1,
          timestamp,
        });
        if (discard)
          onEvent({
            type: "execution.completed",
            payload: { committed: true },
            flowId: "flow",
            traceId: "trace",
            sessionId: session.id,
            requestId: request.requestId,
            turnId: "new-turn",
            seq: 2,
            timestamp,
          });
        onDone?.();
        return new AbortController();
      });
    vi.spyOn(api, "getSessionBranches").mockResolvedValue(summary);
    vi.spyOn(api, "getSession").mockResolvedValue(session);
    const stop = subscribeConfirm((request) => request.resolve(confirmed));
    const draft = [{ kind: "act", text: "My draft" }];
    try {
      await act(async () =>
        expect(
          await actions.branchFromNodeWithActions("opening", "old", draft),
        ).toBe(confirmed),
      );
      expect(send).toHaveBeenCalledTimes(confirmed ? 2 : 1);
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        expectedBranchEpoch: 0,
        payload: {
          branchFromNodeId: "opening",
          beforeNodeId: "old",
          actions: draft,
        },
      });
      if (confirmed)
        expect(send.mock.calls[1]?.[0]).toMatchObject({
          expectedBranchEpoch: 0,
          payload: {
            branchFromNodeId: "opening",
            beforeNodeId: "old",
            discardUnsettled: true,
            actions: draft,
          },
        });
      else expect(stateRef.current.messages).toEqual([oldMessage]);
      expect(stateRef.current.restoredInput).toBeNull();
      expect(
        handleSseEvent.mock.calls.every(
          ([event]) => event.type !== "error.occurred",
        ),
      ).toBe(true);
    } finally {
      stop();
    }
  },
);

it("restores the parent without the failed rewrite echo and returns the input as a draft", async () => {
  const { actions, stateRef } = setup({
    projectedBranchEpoch: 2,
    branchTree: summary,
  });
  vi.spyOn(api, "getSessionBranchView").mockResolvedValue({
    ...summary,
    view: snapshot,
  });
  vi.spyOn(api, "getSessionBranches").mockResolvedValue(summary);
  vi.spyOn(api, "getSession").mockResolvedValue(session);
  vi.spyOn(api, "listSessionPlugins").mockResolvedValue({
    items: [],
    commands: [],
    unavailable: [],
  });
  vi.spyOn(api, "listSessionPluginData").mockResolvedValue([]);
  vi.spyOn(api, "listSuspensions").mockResolvedValue([]);
  vi.spyOn(api, "getSessionActionKinds").mockResolvedValue({
    kinds: [],
    seats: [],
  });
  vi.spyOn(slots, "recoverUiSlots").mockResolvedValue(undefined);
  vi.spyOn(api, "sendAction").mockImplementation(
    (request, onEvent, _onError, onDone) => {
      const meta = {
        flowId: "flow",
        traceId: "trace",
        sessionId: session.id,
        requestId: request.requestId,
        turnId: "new-turn",
        timestamp,
      };
      onEvent({ ...meta, seq: 1, type: "execution.started", payload: {} });
      onEvent({
        ...meta,
        seq: 2,
        type: "branch.switched",
        payload: {
          activeNodeId: "opening",
          previousActiveNodeId: "opening",
          sessionId: session.id,
          branchEpoch: 2,
          reason: "rewrite-rollback",
        },
      });
      onEvent({
        ...meta,
        seq: 3,
        type: "execution.completed",
        payload: { committed: false },
      });
      onDone?.();
      return new AbortController();
    },
  );
  await act(async () =>
    expect(
      await actions.branchFromNodeWithActions("opening", "old", [
        { kind: "say", text: "try again" },
      ]),
    ).toBe(false),
  );
  expect(stateRef.current.messages.map(({ id }) => id)).toEqual(["form"]);
  expect(stateRef.current.restoredInput).toMatchObject({
    content: "try again",
    kind: "say",
  });
});

function rejection(code: string, branchDetails?: unknown): ApiError {
  return new ApiError(
    409,
    "/api/actions",
    JSON.stringify({ error: "Server text", code, details: branchDetails }),
  );
}

it.each<{
  name: string;
  run: (actions: SessionActions) => unknown;
  type: api.ActionRequest["type"];
}>([
  {
    name: "input",
    run: (actions) => actions.sendMessage("New input"),
    type: "submit_actions",
  },
  {
    name: "form",
    run: (actions) =>
      actions.submitInteraction("form", "kept", "answer", "form", {
        answer: "yes",
      }),
    type: "submit_actions",
  },
  {
    name: "start",
    run: (actions) => actions.beginAdventure(),
    type: "start_session",
  },
  {
    name: "retry",
    run: (actions) => actions.retryInterruptedTurn(),
    type: "retry_turn",
  },
])(
  "sends the displayed epoch for $name even after workspace admission waits",
  async ({ run, type }) => {
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { actions, stateRef } = setup(
      {
        session: { ...session, branchEpoch: 2 },
        projectedBranchEpoch: 0,
        executionRecovery: {
          sessionId: session.id,
          status: {
            state: "failed",
            turnId: "kept",
            retry: { type: "retry_turn", payload: {} },
          },
          checking: false,
          hydrating: false,
        },
      },
      deferred,
    );
    const send = vi
      .spyOn(api, "sendAction")
      .mockImplementation((_request, _onEvent, onError) => {
        onError?.(rejection("branch_changed"));
        return new AbortController();
      });
    vi.spyOn(api, "getSession").mockResolvedValue(session);
    let result: unknown;
    act(() => {
      result = run(actions);
    });
    expect(send).not.toHaveBeenCalled();
    stateRef.current = { ...stateRef.current, projectedBranchEpoch: 2 };
    await act(async () => {
      release();
      await result;
    });
    const request = send.mock.calls[0]?.[0];
    expect(request).toMatchObject({ type, expectedBranchEpoch: 0 });
    expect(request?.payload).not.toHaveProperty("expectedBranchEpoch");
    expect(stateRef.current.executionError).toBe(
      "__i18n:session.reasonBranchChanged__",
    );
    if (
      request?.type === "submit_actions" &&
      !request.payload.actions[0]?.interaction
    )
      expect(stateRef.current.restoredInput?.content).toBe("New input");
  },
);

it("retains the input's epoch while an earlier seat change settles", async () => {
  const { actions, stateRef } = setup({ projectedBranchEpoch: 0 });
  let release!: (result: { seats: [] }) => void;
  vi.spyOn(api, "setSeatCurrentCharacter").mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const send = vi
    .spyOn(api, "sendAction")
    .mockImplementation((_request, _onEvent, onError) => {
      onError?.(rejection("branch_changed"));
      return new AbortController();
    });
  vi.spyOn(api, "getSession").mockResolvedValue(session);
  const switchSeat = actions.switchSeatCharacter("main", "hero");
  expect(actions.sendMessage("Queued input")).toBe(true);
  expect(send).not.toHaveBeenCalled();
  stateRef.current = { ...stateRef.current, projectedBranchEpoch: 2 };
  await act(async () => {
    release({ seats: [] });
    await switchSeat;
  });
  expect(send.mock.calls[0]?.[0]).toMatchObject({ expectedBranchEpoch: 0 });
  expect(stateRef.current.restoredInput?.content).toBe("Queued input");
});

it.each([false, true])(
  "names the affected turns and routes and deletes only after confirmation: %s",
  async (confirmed) => {
    await i18n.changeLanguage("en-US");
    const tail = {
      ...old,
      id: "tail",
      parentNodeId: old.id,
      logicalTurn: 2,
      seq: 2,
    };
    const otherTail = { ...tail, id: "other-tail", seq: 3 };
    const tree = {
      ...oldTree,
      activeNodeId: opening.id,
      nodes: [...oldTree.nodes, tail, otherTail],
    };
    const { actions } = setup({ branchTree: tree });
    const mutate = vi.spyOn(api, "deleteSessionBranchNode").mockResolvedValue({
      ok: true,
      deletedNodeIds: [old.id, tail.id, otherTail.id],
      activeNodeId: opening.id,
      branchEpoch: tree.branchEpoch,
      switched: false,
      nodes: [opening],
    });
    const confirm = vi.fn(
      (request: Parameters<Parameters<typeof subscribeConfirm>[0]>[0]) => {
        expect(mutate).not.toHaveBeenCalled();
        request.resolve(confirmed);
      },
    );
    const stop = subscribeConfirm(confirm);
    try {
      await act(async () =>
        expect(await actions.deleteBranchNode(old.id)).toBe(confirmed),
      );
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "This permanently deletes 3 turns across 2 routes.",
          destructive: true,
        }),
      );
      if (confirmed)
        expect(mutate).toHaveBeenCalledExactlyOnceWith(session.id, old.id, {
          cascade: true,
          expectedDeletedNodeIds: expect.arrayContaining([
            old.id,
            tail.id,
            otherTail.id,
          ]),
          discardUnsettled: false,
        });
      else expect(mutate).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  },
);

it("sends the original confirmed deletion scope on both attempts when the tree grows", async () => {
  const tail = { ...old, id: "tail", parentNodeId: old.id };
  const tree = {
    ...oldTree,
    activeNodeId: tail.id,
    nodes: [...oldTree.nodes, tail],
  };
  const newChild = { ...tail, id: "new-child", parentNodeId: tail.id };
  const afterOpening = { ...tree, nodes: [...tree.nodes, newChild] };
  const afterRetryPrompt = {
    ...tree,
    nodes: [...afterOpening.nodes, { ...newChild, id: "another-child" }],
  };
  const { actions, dispatch } = setup({ branchTree: tree });
  vi.spyOn(api, "getSessionBranches").mockResolvedValue(afterRetryPrompt);
  const fetchDelete = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json(
        { error: "Unsettled", code: "branch_unsettled_work", details },
        { status: 409 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json(
        {
          error: "Branch deletion scope changed",
          code: "branch_has_descendants",
          details: { descendantCount: 3 },
        },
        { status: 409 },
      ),
    );
  const confirm = vi.fn(
    (request: Parameters<Parameters<typeof subscribeConfirm>[0]>[0]) => {
      dispatch({
        type: "SET_BRANCH_TREE",
        sessionId: session.id,
        summary:
          fetchDelete.mock.calls.length === 0 ? afterOpening : afterRetryPrompt,
      });
      request.resolve(true);
    },
  );
  const stop = subscribeConfirm(confirm);
  try {
    await act(async () =>
      expect(await actions.deleteBranchNode(old.id)).toBe(false),
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    const url = `/api/sessions/${session.id}/branches/nodes/${old.id}`;
    const body = { cascade: true, expectedDeletedNodeIds: [old.id, tail.id] };
    expect(
      fetchDelete.mock.calls.map(([path, init]) => ({
        path,
        method: init?.method,
        body: JSON.parse(String(init?.body)),
      })),
    ).toEqual([
      { path: url, method: "DELETE", body },
      {
        path: url,
        method: "DELETE",
        body: { ...body, discardUnsettled: true },
      },
    ]);
  } finally {
    stop();
  }
});

it("does not upgrade a stale leaf confirmation to cascade when the server reports new descendants", async () => {
  await i18n.changeLanguage("en-US");
  const { actions, stateRef } = setup({ branchTree: oldTree });
  const mutate = vi
    .spyOn(api, "deleteSessionBranchNode")
    .mockRejectedValue(
      rejection("branch_has_descendants", { descendantCount: 1 }),
    );
  const updated = {
    ...oldTree,
    nodes: [
      ...oldTree.nodes,
      { ...old, id: "tail", parentNodeId: old.id, logicalTurn: 2, seq: 2 },
    ],
  };
  const refresh = vi
    .spyOn(api, "getSessionBranches")
    .mockResolvedValue(updated);
  const toast = vi.fn();
  const stopToast = subscribeToast(toast);
  const stop = subscribeConfirm((request) => request.resolve(true));
  try {
    await act(async () =>
      expect(await actions.deleteBranchNode(old.id)).toBe(false),
    );
    expect(mutate).toHaveBeenCalledExactlyOnceWith(session.id, old.id, {
      expectedDeletedNodeIds: [old.id],
      discardUnsettled: false,
    });
    expect(refresh).toHaveBeenCalledOnce();
    expect(stateRef.current.branchTree).toEqual(updated);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: i18n.t("session.reasonBranchHasDescendants"),
      }),
    );
  } finally {
    stop();
    stopToast();
  }
});

it("skips topology reads and branch mutations for BrowserVault games", async () => {
  setStorageMode("local");
  const { actions } = setup({ projectedBranchEpoch: 5 });
  const read = vi.spyOn(api, "getSessionBranches");
  const mutate = vi.spyOn(api, "switchSessionBranch");
  await actions.refreshBranches();
  expect(await actions.switchBranch("opening")).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(mutate).not.toHaveBeenCalled();
  const send = vi
    .spyOn(api, "sendAction")
    .mockImplementation((_request, _onEvent, _onError, onDone) => {
      onDone?.();
      return new AbortController();
    });
  vi.spyOn(api, "getSession").mockResolvedValue(session);
  await act(async () => actions.beginAdventure());
  expect(send.mock.calls[0]?.[0].expectedBranchEpoch).toBeUndefined();
});

it("replaces a stale cross-tab projection even if the session record already names the new epoch", async () => {
  const { dispatch, refs, stateRef } = setup();
  const newTree = { ...summary, nodes: oldTree.nodes };
  const openingMessage = {
    ...oldMessage,
    id: "opening-story",
    role: "assistant" as const,
    turnId: "opening-story-turn",
  };
  stateRef.current = {
    ...stateRef.current,
    session: { ...session, branchEpoch: 2 },
    branchTree: oldTree,
    projectedBranchEpoch: 1,
    messages: [openingMessage, { ...oldMessage, requestId: "old-request" }],
  };
  vi.spyOn(api, "getSessionBranchView").mockResolvedValue({
    ...newTree,
    view: snapshot,
  });
  vi.spyOn(api, "listSessionPlugins").mockResolvedValue({
    items: [],
    commands: [],
    unavailable: [],
  });
  vi.spyOn(api, "listSessionPluginData").mockResolvedValue([]);
  vi.spyOn(api, "listSuspensions").mockResolvedValue([]);
  vi.spyOn(api, "getSessionActionKinds").mockResolvedValue({
    kinds: [],
    seats: [],
  });
  vi.spyOn(slots, "recoverUiSlots").mockResolvedValue(undefined);
  vi.spyOn(api, "getSession").mockResolvedValue({
    ...session,
    branchEpoch: summary.branchEpoch,
    completedPlayerTurns: snapshot.session.completedPlayerTurns,
  });
  const settled = handleBranchSwitchedEvent({ dispatch, ...refs }, session.id, {
    activeNodeId: opening.id,
    branchEpoch: 2,
  });
  expect(stateRef.current.messages).toEqual([
    openingMessage,
    { ...oldMessage, requestId: "old-request" },
  ]);
  await settled;
  expect(stateRef.current.messages.map((message) => message.id)).toEqual([
    "form",
  ]);
  expect(stateRef.current.projectedBranchEpoch).toBe(2);
  expect(stateRef.current.session?.branchEpoch).toBe(2);
});

function mockBranchSideReads() {
  vi.spyOn(api, "listSessionPlugins").mockResolvedValue({
    items: [],
    commands: [],
    unavailable: [],
  });
  vi.spyOn(api, "listSessionPluginData").mockResolvedValue([]);
  vi.spyOn(api, "listSuspensions").mockResolvedValue([]);
  vi.spyOn(api, "getSessionActionKinds").mockResolvedValue({
    kinds: [],
    seats: [],
  });
  vi.spyOn(slots, "recoverUiSlots").mockResolvedValue(undefined);
  vi.spyOn(api, "getSession").mockResolvedValue({ ...session, branchEpoch: 2 });
}

it("keeps the previous projection and blocks submission until retry succeeds without another event", async () => {
  vi.useFakeTimers();
  const { actions, dispatch, refs, stateRef } = setup({
    branchTree: oldTree,
    projectedBranchEpoch: 1,
    executing: true,
  });
  mockBranchSideReads();
  const read = vi
    .spyOn(api, "getSessionBranchView")
    .mockRejectedValueOnce(rejection("session_busy"))
    .mockResolvedValueOnce({ ...summary, view: snapshot });
  const send = vi.spyOn(api, "sendAction");
  const onEvent = createSubscriptionEventHandler({
    dispatch,
    ...refs,
    isCurrent: () => true,
    onReset: vi.fn(),
    onBackgroundJobEnded: vi.fn(),
    getRecoveryGeneration: () => 0,
  });
  await act(async () => {
    onEvent({
      id: "other-device",
      type: "branch.switched",
      topic: "session",
      sessionId: session.id,
      timestamp,
      payload: { activeNodeId: "opening", branchEpoch: 2 },
    });
  });
  dispatch({ type: "SET_EXECUTING", value: false });
  expect(stateRef.current.messages).toEqual([oldMessage]);
  expect(stateRef.current.gameState).toEqual({ previousOnly: true });
  expect(stateRef.current.projectedBranchEpoch).toBe(1);
  expect(actions.sendMessage("wait for the projection")).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();

  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(read).toHaveBeenCalledTimes(2);
  expect(stateRef.current.messages.map(({ id }) => id)).toEqual(["form"]);
  expect(stateRef.current.projectedBranchEpoch).toBe(2);
  expect(stateRef.current.pendingBranchEpoch).toBeNull();
});

it("does not replace the projection with a late explicit POST older than an observed SSE", async () => {
  const { actions, dispatch, refs, stateRef } = setup({
    projectedBranchEpoch: 1,
    branchTree: oldTree,
  });
  mockBranchSideReads();
  let finishPost!: (value: api.BranchSwitchResponse) => void;
  vi.spyOn(api, "switchSessionBranch").mockImplementation(
    () =>
      new Promise((resolve) => {
        finishPost = resolve;
      }),
  );
  let finishRead!: (
    value: Awaited<ReturnType<typeof api.getSessionBranchView>>,
  ) => void;
  vi.spyOn(api, "getSessionBranchView").mockImplementation(
    () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
  );
  const switched = actions.switchBranch(opening.id);
  const applying = handleBranchSwitchedEvent(
    { dispatch, ...refs },
    session.id,
    {
      activeNodeId: old.id,
      branchEpoch: 3,
    },
  );
  finishPost({ ...summary, view: snapshot });
  expect(await switched).toBe(true);
  expect(stateRef.current.pendingBranchEpoch).toBe(3);
  expect(stateRef.current.messages).toEqual([oldMessage]);
  expect(actions.sendMessage("still blocked")).toBe(false);

  finishRead({
    ...oldTree,
    branchEpoch: 3,
    view: { ...snapshot, session: { ...snapshot.session, branchEpoch: 3 } },
  });
  await applying;
  expect(stateRef.current.projectedBranchEpoch).toBe(3);
  expect(stateRef.current.pendingBranchEpoch).toBeNull();
});

it("uses a fresh pair on reconnect instead of merging messages across checkouts", async () => {
  const { dispatch, refs, stateRef } = setup({
    projectedBranchEpoch: 1,
    branchTree: oldTree,
  });
  mockBranchSideReads();
  vi.spyOn(api, "getSessionView").mockResolvedValue(snapshot);
  const treeOnly = vi.spyOn(api, "getSessionBranches");
  const newView = {
    ...snapshot,
    session: { ...snapshot.session, branchEpoch: 3 },
  };
  vi.spyOn(api, "getSessionBranchView").mockResolvedValue({
    ...oldTree,
    branchEpoch: 3,
    view: newView,
  });
  await rehydrateSessionSideState(
    session.id,
    refs.sessionIdRef,
    dispatch,
    () => true,
    {
      stateRef,
      sessionGenerationRef: refs.sessionGenerationRef,
      activeTurnIdRef: refs.lastBackfilledTurnIdRef,
    },
    "state",
  );
  expect(treeOnly).not.toHaveBeenCalled();
  expect(stateRef.current.projectedBranchEpoch).toBe(3);
  expect(stateRef.current.messages.map(({ id }) => id)).toEqual(["form"]);
});

it("does not publish a checkout read from an earlier visit to the same session", async () => {
  const { dispatch, refs, stateRef } = setup({ projectedBranchEpoch: 1 });
  let finishRead!: (
    value: Awaited<ReturnType<typeof api.getSessionBranchView>>,
  ) => void;
  vi.spyOn(api, "getSessionBranchView").mockImplementation(
    () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
  );
  const applying = handleBranchSwitchedEvent(
    { dispatch, ...refs },
    session.id,
    {
      activeNodeId: opening.id,
      branchEpoch: 2,
    },
  );
  refs.sessionGenerationRef.current += 1;
  dispatch({ type: "RESET_SESSION" });
  dispatch({ type: "SET_SESSION", session: { ...session, branchEpoch: 1 } });
  finishRead({ ...summary, view: snapshot });
  await applying;
  expect(stateRef.current.projectedBranchEpoch).toBe(1);
  expect(stateRef.current.pendingBranchEpoch).toBeNull();
  expect(stateRef.current.messages).toEqual([]);
});
