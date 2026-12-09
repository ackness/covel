// @vitest-environment node
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n, { i18nReady } from "@/i18n";
import type { SessionWorkspace } from "@/services/data-service.js";
import type { SessionRecord } from "@/services/api";
import { ApiError } from "@/services/api/request.js";
import type { SessionAction, SessionState } from "../types.js";
import { refreshSessionResource } from "../session-resource-reads.js";

const {
  resumeSuspension,
  resolveApproval,
  listSessionPlugins,
  requestConfirm,
  getSession,
} = vi.hoisted(() => ({
  resumeSuspension: vi.fn(),
  resolveApproval: vi.fn(),
  listSessionPlugins: vi.fn(),
  requestConfirm: vi.fn(),
  getSession: vi.fn(),
}));
const { emitToast } = vi.hoisted(() => ({ emitToast: vi.fn() }));
vi.mock("@/services/api", () => ({
  resumeSuspension,
  resolveApproval,
  listSessionPlugins,
  getSession,
}));
vi.mock("@/lib/confirm-channel.js", () => ({ requestConfirm }));
vi.mock("@/lib/toast-channel.js", () => ({ emitToast }));
const { resumeSessionSuspension } = await import("../runtime-rpc.js");
const { reducer, initialState } = await import("../reducer.js");
const { reduceTurnSuspended } = await import("../event-reducers.js");

const session: SessionRecord = {
  id: "session-1",
  worldId: "world",
  locale: "en-US",
  status: "active",
  phase: "playing",
  autoAdvanceLimit: 3,
  completedPlayerTurns: 1,
  setupRuntimes: {},
  activePlugins: ["external"],
  seats: [
    { id: "main", controller: "human", role: "player", characters: "auto" },
  ],
  createdAt: "2026-10-30T00:00:00Z",
  updatedAt: "2026-10-30T00:00:00Z",
};

function fixture() {
  const dispatch = vi.fn();
  const applyResumeEvents = vi.fn();
  let inWorkspace = false;
  const run = vi.fn(
    async (_sid: string, _id: string, mutate: () => unknown) => {
      inWorkspace = true;
      try {
        return await mutate();
      } finally {
        inWorkspace = false;
      }
    },
  );
  const sessionIdRef = { current: "session-1" };
  const sessionGenerationRef = { current: 0 };
  const workspace = { run } as unknown as SessionWorkspace;
  const resume = () =>
    resumeSessionSuspension(
      "susp-1",
      { name: "Ada" },
      {
        workspace,
        sessionIdRef,
        sessionGenerationRef,
        dispatch,
        applyResumeEvents,
      },
    );
  return {
    dispatch,
    applyResumeEvents,
    resume,
    sessionIdRef,
    sessionGenerationRef,
    inWorkspace: () => inWorkspace,
  };
}

beforeAll(async () => {
  await i18nReady;
  await i18n.changeLanguage("zh-CN");
});

beforeEach(() => {
  vi.resetAllMocks();
  resolveApproval.mockResolvedValue({ ok: true });
  listSessionPlugins.mockResolvedValue({ items: [], commands: [] });
  requestConfirm.mockResolvedValue(true);
  getSession.mockResolvedValue(session);
});

describe("resuming an out-of-date suspension", () => {
  it("removes the withdrawn suspension and tells the player why", async () => {
    resumeSuspension.mockRejectedValue(
      new ApiError(
        409,
        "/api/sessions/session-1/suspensions/susp-1/resume",
        JSON.stringify({
          error: "This request is out of date.",
          code: "suspension_outdated",
          details: { reason: "plugin-updated" },
        }),
      ),
    );
    const { dispatch, applyResumeEvents, resume } = fixture();

    await resume();

    expect(dispatch).toHaveBeenCalledWith({
      type: "REMOVE_SUSPENSION",
      suspensionId: "susp-1",
    });
    expect(applyResumeEvents).not.toHaveBeenCalled();
    expect(emitToast).toHaveBeenCalledWith(
      "info",
      expect.any(String),
      // The test setup runs the UI in Simplified Chinese.
      "提出它的插件之后更新过。",
    );
  });

  it("says when what it would change was changed since it was asked", async () => {
    resumeSuspension.mockRejectedValue(
      new ApiError(
        409,
        "/api/sessions/session-1/suspensions/susp-1/resume",
        JSON.stringify({
          error: "This request is out of date.",
          code: "suspension_outdated",
          details: { reason: "data-changed" },
        }),
      ),
    );
    const { dispatch, resume } = fixture();

    await resume();

    expect(dispatch).toHaveBeenCalledWith({
      type: "REMOVE_SUSPENSION",
      suspensionId: "susp-1",
    });
    expect(emitToast).toHaveBeenCalledWith(
      "info",
      expect.any(String),
      "提出它之后，它要改的内容已经被改过了。",
    );
  });

  it("still fails a resume the server rejected for another reason", async () => {
    resumeSuspension.mockRejectedValue(
      new ApiError(
        409,
        "/api/sessions/session-1/suspensions/susp-1/resume",
        JSON.stringify({ error: "Suspension already resolved" }),
      ),
    );
    const { dispatch, resume } = fixture();

    await expect(resume()).rejects.toBeInstanceOf(ApiError);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

function approval(action: string, sessionId = "session-1") {
  return {
    status: "approval-required",
    approvalId: `approval:${action}`,
    pending: { sessionId, pluginId: "external", action },
  };
}
const completed = {
  result: {
    runtimeId: "external/run",
    pluginId: "external",
    status: "success",
    turnId: "turn-1",
  },
  events: [],
};

describe("resuming with missing approval", () => {
  it("asks outside the workspace queue and retries after each grant", async () => {
    const state = fixture();
    requestConfirm.mockImplementation(async () => {
      expect(state.inWorkspace()).toBe(false);
      return true;
    });
    resumeSuspension
      .mockResolvedValueOnce(approval("covel:plugin-server-code"))
      .mockResolvedValueOnce(approval("runtime:external/run"))
      .mockResolvedValueOnce(completed);
    await state.resume();
    expect(requestConfirm).toHaveBeenCalledTimes(2);
    expect(resolveApproval.mock.calls).toEqual([
      ["approval:covel:plugin-server-code", "allow", "session", "session-1"],
      ["approval:runtime:external/run", "allow", "session", "session-1"],
    ]);
    expect(resumeSuspension.mock.calls).toEqual(
      Array(3).fill(["session-1", "susp-1", { name: "Ada" }]),
    );
    expect(state.applyResumeEvents).toHaveBeenCalledWith([]);
    expect(state.dispatch).toHaveBeenCalledWith({
      type: "REMOVE_SUSPENSION",
      suspensionId: "susp-1",
    });
  });

  it("retains the suspension when the player denies approval", async () => {
    resumeSuspension.mockResolvedValue(approval("runtime:external/run"));
    requestConfirm.mockResolvedValue(false);
    const state = fixture();
    await state.resume();
    expect(resolveApproval).toHaveBeenCalledWith(
      "approval:runtime:external/run",
      "deny",
      "session",
      "session-1",
    );
    expect(resumeSuspension).toHaveBeenCalledOnce();
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.applyResumeEvents).not.toHaveBeenCalled();
  });

  it("denies the captured session's approval if the session changes during the dialog", async () => {
    resumeSuspension.mockResolvedValue(approval("runtime:external/run"));
    const state = fixture();
    requestConfirm.mockImplementation(async () => {
      state.sessionIdRef.current = "session-2";
      state.sessionGenerationRef.current++;
      return true;
    });
    await state.resume();
    expect(resolveApproval).toHaveBeenCalledWith(
      "approval:runtime:external/run",
      "deny",
      "session",
      "session-1",
    );
    expect(resumeSuspension).toHaveBeenCalledOnce();
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it("stops repeated requests for the same grant", async () => {
    resumeSuspension.mockResolvedValue(approval("runtime:external/run"));
    await expect(fixture().resume()).rejects.toThrow();
    expect(resumeSuspension).toHaveBeenCalledTimes(2);
    expect(requestConfirm).toHaveBeenCalledOnce();
    expect(resolveApproval).toHaveBeenCalledOnce();
  });

  it("rejects an approval for another session", async () => {
    resumeSuspension.mockResolvedValue(
      approval("runtime:external/run", "session-2"),
    );
    await expect(fixture().resume()).rejects.toThrow();
    expect(requestConfirm).not.toHaveBeenCalled();
    expect(resolveApproval).not.toHaveBeenCalled();
  });
});

describe("a resume that suspends again", () => {
  const original = {
    id: "susp-1",
    sessionId: "session-1",
    turnId: "turn-1",
    runtimeId: "external/run",
    pluginId: "external",
    createdAt: "2026-10-29T00:00:00.000Z",
    reason: "Who are you?",
  };
  const suspendedAgain = {
    result: {
      runtimeId: "external/run",
      pluginId: "external",
      status: "suspended",
      turnId: "turn-1",
      output: { suspensionId: "susp-2" },
    },
    events: [],
  };
  // The live event the server emits once the new suspension is committed.
  const announceNext = (dispatch: (action: SessionAction) => void) =>
    reduceTurnSuspended(
      dispatch,
      {
        suspensionId: "susp-2",
        sessionId: "session-1",
        turnId: "turn-1",
        runtimeId: "external/run",
        pluginId: "external",
        suspendedAt: "2026-10-29T00:01:00.000Z",
        reason: "And your surname?",
      },
      {
        sessionId: "session-1",
        timestamp: "2026-10-29T00:01:00.000Z",
        turnId: "turn-1",
      },
    );

  function withReducer() {
    const state = fixture();
    let session: SessionState = {
      ...initialState,
      suspensions: [original],
    };
    const apply = (action: SessionAction) => {
      session = reducer(session, action);
    };
    state.dispatch.mockImplementation(apply);
    return { ...state, apply, session: () => session };
  }

  function expectOnlyTheNewSuspension(session: SessionState) {
    expect(session.suspensions.map((suspension) => suspension.id)).toEqual([
      "susp-2",
    ]);
    expect(session.executionSteps).toEqual([
      expect.objectContaining({
        runtimeId: "external/run",
        turnId: "turn-1",
        status: "suspended",
      }),
    ]);
  }

  it("keeps only the new suspension when its event arrives before the response", async () => {
    const state = withReducer();
    resumeSuspension.mockImplementation(async () => {
      announceNext(state.apply);
      return suspendedAgain;
    });
    await state.resume();
    expectOnlyTheNewSuspension(state.session());
  });

  it("keeps only the new suspension when its event arrives after the response", async () => {
    const state = withReducer();
    resumeSuspension.mockResolvedValue(suspendedAgain);
    await state.resume();
    announceNext(state.apply);
    expectOnlyTheNewSuspension(state.session());
  });
});

describe("publishing the committed session clock after resume", () => {
  it("does not overwrite a later committed turn with a delayed resume read", async () => {
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let finishRead!: (value: SessionRecord) => void;
    const pending = new Promise<SessionRecord>((resolve) => {
      finishRead = resolve;
    });
    const latest = { ...session, completedPlayerTurns: 3 };
    getSession
      .mockImplementationOnce(() => {
        readStarted();
        return pending;
      })
      .mockResolvedValue(latest);
    resumeSuspension.mockResolvedValue(completed);
    const state = fixture();
    const running = state.resume();
    await started;
    await refreshSessionResource(
      state.dispatch,
      ["game-state", "session-1", "reconnect"],
      {
        isCurrent: () => true,
        read: async () => latest,
        apply: (record) =>
          state.dispatch({ type: "SET_SESSION", session: record }),
      },
    );
    finishRead({ ...session, completedPlayerTurns: 2 });
    await running;
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(state.dispatch).not.toHaveBeenCalledWith({
      type: "SET_SESSION",
      session: { ...session, completedPlayerTurns: 2 },
    });
    expect(state.dispatch).toHaveBeenLastCalledWith({
      type: "SET_SESSION",
      session: latest,
    });
  });
  it.each(["success", "suspended"])(
    "reads the clock after a settled %s result",
    async (status) => {
      resumeSuspension.mockResolvedValue({
        ...completed,
        result: { ...completed.result, status },
      });
      const updated = {
        ...session,
        completedPlayerTurns: status === "success" ? 2 : 1,
      };
      getSession.mockResolvedValue(updated);
      const state = fixture();
      await state.resume();
      expect(getSession).toHaveBeenCalledExactlyOnceWith("session-1");
      expect(state.dispatch).toHaveBeenCalledWith({
        type: "SET_SESSION",
        session: updated,
      });
    },
  );

  it("does not publish a delayed clock after leaving and revisiting the same session", async () => {
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let finishRead!: (value: SessionRecord) => void;
    const pending = new Promise<SessionRecord>((resolve) => {
      finishRead = resolve;
    });
    getSession.mockImplementation(() => {
      readStarted();
      return pending;
    });
    resumeSuspension.mockResolvedValue(completed);
    const state = fixture();
    const running = state.resume();
    await started;
    state.sessionGenerationRef.current += 2;
    finishRead({ ...session, completedPlayerTurns: 2 });
    await running;
    expect(
      state.dispatch.mock.calls.some(
        ([action]) => action.type === "SET_SESSION",
      ),
    ).toBe(false);
  });

  it("does not turn a committed resume into a failed retry when clock refresh fails", async () => {
    resumeSuspension.mockResolvedValue(completed);
    getSession.mockRejectedValue(new Error("Connection lost after commit"));
    const state = fixture();
    await expect(state.resume()).resolves.toBeUndefined();
    expect(resumeSuspension).toHaveBeenCalledOnce();
    expect(state.dispatch).toHaveBeenCalledWith({
      type: "REMOVE_SUSPENSION",
      suspensionId: "susp-1",
    });
  });
});
