import { act, renderHook } from "@testing-library/react";
import { useReducer } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionNavigation } from "@/hooks/use-session-navigation.js";
import type { DataService, SessionWorkspace } from "@/services/data-service.js";
import type { SessionRecord, WorldRecord } from "@/services/api.js";
import { useBuildSessionActions } from "../actions.js";
import { initialState, reducer } from "../reducer.js";
import { useSessionRuntimeRefs } from "../runtime-refs.js";
import {
  __clearAllPluginDataForTest,
  getPluginNamespaceSnapshot,
  loadPluginDataForSession,
  setActiveSession,
} from "@/stores/plugin-data-store.js";

const api = vi.hoisted(() => ({
  getSessionView: vi.fn(),
  getSessionBranches: vi.fn(async () => ({
    branches: [],
    activeBranchId: null,
    epoch: 0,
  })),
  takeCreatedWorldDataNotices: vi.fn(() => []),
  getSession: vi.fn(),
  listSessionPlugins: vi.fn(),
  listSuspensions: vi.fn(),
  getSlotConfig: vi.fn(() => ({})),
  getPrepRuntimeBindings: vi.fn(() => ({})),
  steerTurn: vi.fn(),
}));
vi.mock("@/services/api", () => api);

const world: WorldRecord = {
  id: "world-1",
  name: "World",
  description: "",
  createdAt: "2026-09-06T00:00:00.000Z",
};
const session: SessionRecord = {
  id: "sess-1",
  branchEpoch: 0,
  worldId: world.id,
  status: "active",
  phase: "setup",
  autoAdvanceLimit: 3,
  completedPlayerTurns: 0,
  setupRuntimes: {},
  seats: [
    { id: "main", controller: "human", role: "player", characters: "auto" },
  ],
  activePlugins: [],
  locale: "en-US",
  createdAt: world.createdAt,
  updatedAt: world.createdAt,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup() {
  const handleSseEvent = vi.fn();
  const ds = {
    getSession: vi.fn(async () => session),
    createSession: vi.fn(async () => session),
    loadSubmittedBlocks: vi.fn(async () => ({ ids: [], values: {} })),
    loadExecutionSteps: vi.fn(async () => []),
    listMessagesPage: vi.fn(),
    deleteSession: vi.fn(async () => undefined),
  };
  const workspace = {
    hydrate: vi.fn(async (): Promise<void> => undefined),
    run: vi.fn(),
    checkpoint: vi.fn(),
  };
  const hook = renderHook(() => {
    const [state, dispatch] = useReducer(reducer, {
      ...initialState,
      world,
      worlds: [world],
    });
    const refs = useSessionRuntimeRefs(state);
    const actions = useBuildSessionActions({
      state,
      dispatch,
      refs,
      ds: ds as unknown as DataService,
      workspace: workspace as SessionWorkspace,
      handleSseEvent,
    });
    return { actions, state };
  });
  return { ...hook, ds, workspace, handleSseEvent };
}

beforeEach(() => {
  vi.clearAllMocks();
  __clearAllPluginDataForTest();
  api.getSessionView.mockResolvedValue({
    session,
    messages: [],
    messagesCursor: "latest-cursor",
    characters: [],
    characterSchema: null,
    executionSteps: [],
    submittedInteractions: [],
    execution: { state: "idle" },
  });
  api.getSession.mockImplementation(async (id: string) => ({ ...session, id }));
  api.listSessionPlugins.mockResolvedValue({ items: [], commands: [] });
  api.listSuspensions.mockResolvedValue([]);
});

describe("session navigation lifecycle", () => {
  it("drops plugin data only after a successful delete, even if the active session changes", async () => {
    const { result, ds } = setup();
    setActiveSession("sess-1");
    loadPluginDataForSession("sess-1", "codex", "message", [
      { key: "old", value: "A" },
    ]);
    const deletion = deferred<undefined>();
    ds.deleteSession.mockReturnValueOnce(deletion.promise);

    let deleting!: Promise<void>;
    await act(async () => {
      deleting = result.current.actions.deleteSession("sess-1");
    });
    setActiveSession("sess-2");
    loadPluginDataForSession("sess-2", "codex", "message", [
      { key: "current", value: "B" },
    ]);
    expect(getPluginNamespaceSnapshot("codex", "message")).toEqual({
      current: "B",
    });

    await act(async () => {
      deletion.resolve(undefined);
      await deleting;
    });
    expect(getPluginNamespaceSnapshot("codex", "message")).toEqual({
      current: "B",
    });
    setActiveSession("sess-1");
    expect(getPluginNamespaceSnapshot("codex", "message")).toEqual({});
  });

  it("keeps plugin data when deleting a session fails", async () => {
    const { result, ds } = setup();
    setActiveSession("sess-1");
    loadPluginDataForSession("sess-1", "codex", "message", [
      { key: "saved", value: "A" },
    ]);
    ds.deleteSession.mockRejectedValueOnce(new Error("delete failed"));

    await expect(
      result.current.actions.deleteSession("sess-1"),
    ).rejects.toThrow("delete failed");
    expect(getPluginNamespaceSnapshot("codex", "message")).toEqual({
      saved: "A",
    });
  });

  it("applies steering and resumed runtime results while the same visit remains active", async () => {
    const { result, workspace } = setup();
    await act(async () => {
      await result.current.actions.resumeSession(session);
    });
    api.steerTurn.mockResolvedValueOnce({ turnId: "turn-live" });
    let applied!: boolean;
    await act(async () => {
      applied = await result.current.actions.steerMessage("current input");
    });
    expect(applied).toBe(true);
    expect(result.current.state.messages[0]?.content).toBe("current input");
    workspace.run.mockResolvedValueOnce({
      result: {
        runtimeId: "current-runtime",
        pluginId: "current-plugin",
        status: "completed",
        durationMs: 7,
      },
      events: [],
    });
    await act(async () => {
      await result.current.actions.resumeSuspension("current-suspension", {});
    });
    expect(result.current.state.executionSteps).toEqual([
      expect.objectContaining({
        runtimeId: "current-runtime",
        status: "completed",
        durationMs: 7,
      }),
    ]);
  });

  it("replaces the steering echo with the server's copy when the turn is recovered", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.actions.resumeSession(session);
    });
    api.steerTurn.mockResolvedValueOnce({ turnId: "turn-live" });
    await act(async () => {
      await result.current.actions.steerMessage("wait, look up");
    });
    const [echo] = result.current.state.messages;
    expect(echo).toMatchObject({ role: "user", turnId: "turn-live" });

    // The server allocated its own ID for the same interjection.
    const recovered = reducer(result.current.state, {
      type: "MERGE_RECOVERED_MESSAGES",
      messages: [
        {
          id: "server-steer-1",
          role: "user",
          content: "wait, look up",
          timestamp: "2026-09-06T00:00:05.000Z",
          turnId: "turn-live",
        },
      ],
    });
    expect(recovered.messages.map((message) => message.id)).toEqual([
      "server-steer-1",
    ]);
  });

  it("adds no echo when the turn does not take the interjection", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.actions.resumeSession(session);
    });
    api.steerTurn.mockResolvedValueOnce(null);
    let applied!: boolean;
    await act(async () => {
      applied = await result.current.actions.steerMessage("too late");
    });
    expect(applied).toBe(false);
    expect(result.current.state.messages).toEqual([]);
  });

  it.each(["sess-1", "sess-2"])(
    "drops a steering reply after navigating to %s",
    async (nextId) => {
      const { result } = setup();
      await act(async () => {
        await result.current.actions.resumeSession(session);
      });
      const response = deferred<{ turnId: string }>();
      api.steerTurn.mockReturnValueOnce(response.promise);
      const steering =
        result.current.actions.steerMessage("old steering input");
      act(() => result.current.actions.backToWorldSelect());
      await act(async () => {
        await result.current.actions.resumeSession({ ...session, id: nextId });
      });
      let applied!: boolean;
      await act(async () => {
        response.resolve({ turnId: "turn-old" });
        applied = await steering;
      });
      expect(applied).toBe(false);
      expect(result.current.state.messages).toEqual([]);
    },
  );

  it.each(["sess-1", "sess-2"])(
    "drops a resumed runtime after navigating to %s",
    async (nextId) => {
      const { result, workspace, handleSseEvent } = setup();
      await act(async () => {
        await result.current.actions.resumeSession(session);
      });
      const response = deferred<unknown>();
      workspace.run.mockReturnValueOnce(response.promise);
      const resuming = result.current.actions.resumeSuspension(
        "old-suspension",
        {},
      );
      act(() => result.current.actions.backToWorldSelect());
      await act(async () => {
        await result.current.actions.resumeSession({ ...session, id: nextId });
      });
      await act(async () => {
        response.resolve({
          result: {
            runtimeId: "old-runtime",
            pluginId: "old-plugin",
            status: "completed",
          },
          events: [
            {
              type: "runtime.completed",
              sessionId: session.id,
              turnId: "old-turn",
              timestamp: session.updatedAt,
              payload: {},
              source: { runtimeId: "old-runtime", pluginId: "old-plugin" },
            },
          ],
        });
        await resuming;
      });
      expect(result.current.state.executionSteps).toEqual([]);
      expect(handleSseEvent).not.toHaveBeenCalled();
    },
  );

  it("does not rewind pagination when a duplicate older request settles late", async () => {
    const { result, ds } = setup();
    await act(async () => {
      await result.current.actions.resumeSession(session);
    });
    const stale = deferred<unknown>();
    ds.listMessagesPage.mockReturnValueOnce(stale.promise);
    const delayed = result.current.actions.loadOlderMessages();
    ds.listMessagesPage.mockResolvedValueOnce({
      items: [],
      nextCursor: "middle-cursor",
    });
    await act(async () => {
      await result.current.actions.loadOlderMessages();
    });
    ds.listMessagesPage.mockResolvedValueOnce({ items: [], nextCursor: null });
    await act(async () => {
      await result.current.actions.loadOlderMessages();
    });
    await act(async () => {
      stale.resolve({ items: [], nextCursor: "middle-cursor" });
      await delayed;
    });
    expect(result.current.state.olderMessagesCursor).toBeNull();
  });

  it("drops history from a previous visit to the same session", async () => {
    const { result, ds } = setup();
    await act(async () => {
      await result.current.actions.resumeSession(session);
    });
    const response = deferred<unknown>();
    ds.listMessagesPage.mockReturnValueOnce(response.promise);
    const loading = result.current.actions.loadOlderMessages();
    act(() => result.current.actions.backToWorldSelect());
    await act(async () => {
      await result.current.actions.resumeSession(session);
    });
    await act(async () => {
      response.resolve({
        items: [
          {
            id: "obsolete-history",
            role: "assistant",
            content: "old",
            createdAt: session.createdAt,
          },
        ],
        nextCursor: null,
      });
      await loading;
    });
    expect(result.current.state.messages).toEqual([]);
    expect(result.current.state.olderMessagesCursor).toBe("latest-cursor");
  });

  it("keeps the active session when Back abandons a pending fork lookup", async () => {
    const { result, ds, workspace } = setup();
    await act(async () => result.current.actions.resumeSession(session));
    const history = deferred<unknown>();
    ds.listMessagesPage.mockReturnValueOnce(history.promise);
    const loading = result.current.actions.loadOlderMessages();
    const lookup = deferred<SessionRecord>();
    ds.getSession.mockReturnValueOnce(lookup.promise);
    const replaceSessionUrl = vi.fn();
    const navigation = renderHook(
      (sid: string) =>
        useSessionNavigation({
          sid,
          booted: true,
          sessionId: result.current.state.session?.id,
          hasRecovery: false,
          resumeSessionById: result.current.actions.resumeSessionById,
          backToWorldSelect: result.current.actions.backToWorldSelect,
          replaceSessionUrl,
        }),
      { initialProps: session.id },
    );
    navigation.rerender("fork");
    expect(ds.getSession).toHaveBeenCalledWith("fork");
    navigation.rerender(session.id);
    await act(async () => {
      lookup.resolve({ ...session, id: "fork" });
      history.resolve({ items: [], nextCursor: "earlier-page" });
      await Promise.all([lookup.promise, loading]);
    });
    navigation.rerender(session.id);
    expect(workspace.hydrate).toHaveBeenCalledExactlyOnceWith(session.id);
    expect(result.current.state.session?.id).toBe(session.id);
    expect(replaceSessionUrl).not.toHaveBeenCalled();
    expect(result.current.state.olderMessagesCursor).toBe("earlier-page");
  });

  it("retires an unpublished hydration when a new lookup starts", async () => {
    const { result, ds, workspace } = setup();
    const hydration = deferred<void>();
    workspace.hydrate.mockReturnValueOnce(hydration.promise);
    let first!: Promise<void>;
    act(() => {
      first = result.current.actions.resumeSession({ ...session, id: "fork" });
    });
    const lookup = deferred<SessionRecord>();
    ds.getSession.mockReturnValueOnce(lookup.promise);
    const second = result.current.actions.resumeSessionById(session.id);
    await act(async () => {
      hydration.resolve();
      await first;
    });
    expect(result.current.state.session).toBeNull();
    await act(async () => {
      lookup.resolve(session);
      await second;
    });
    expect(result.current.state.session?.id).toBe(session.id);
  });

  it("uses the last requested lookup even when the earlier one finishes first", async () => {
    const { result, ds, workspace } = setup();
    const first = deferred<SessionRecord>();
    const second = deferred<SessionRecord>();
    ds.getSession
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const abandoned = result.current.actions.resumeSessionById("fork");
    const current = result.current.actions.resumeSessionById(session.id);
    await act(async () => {
      first.resolve({ ...session, id: "fork" });
      await abandoned;
      second.resolve(session);
      await current;
    });
    expect(workspace.hydrate).toHaveBeenCalledExactlyOnceWith(session.id);
  });

  it("does not let a slow session lookup replace a newer selection", async () => {
    const { result, ds, workspace } = setup();
    const lookup = deferred<SessionRecord>();
    ds.getSession.mockReturnValueOnce(lookup.promise);
    const first = result.current.actions.resumeSessionById(session.id);
    await act(async () => {
      await result.current.actions.resumeSession({ ...session, id: "sess-2" });
    });
    await act(async () => {
      lookup.resolve(session);
      await first;
    });
    expect(result.current.state.session?.id).toBe("sess-2");
    expect(workspace.hydrate).toHaveBeenCalledTimes(1);
  });

  it.each(["resetSession", "backToWorldSelect", "selectWorld"] as const)(
    "cancels a pending lookup when %s leaves an already empty session",
    async (action) => {
      const { result, ds, workspace } = setup();
      const lookup = deferred<SessionRecord>();
      ds.getSession.mockReturnValueOnce(lookup.promise);
      const restoring = result.current.actions.resumeSessionById(session.id);
      act(() => result.current.actions[action](world.id));
      await act(async () => {
        lookup.resolve(session);
        await restoring;
      });
      expect(result.current.state.session).toBeNull();
      expect(workspace.hydrate).not.toHaveBeenCalled();
    },
  );

  it("does not hydrate after its provider unmounts during a lookup", async () => {
    const { result, ds, workspace, unmount } = setup();
    const lookup = deferred<SessionRecord>();
    ds.getSession.mockReturnValueOnce(lookup.promise);
    const restoring = result.current.actions.resumeSessionById(session.id);
    unmount();
    lookup.resolve(session);
    await restoring;
    expect(workspace.hydrate).not.toHaveBeenCalled();
  });

  it("discards a stale hydration failure after the player leaves", async () => {
    const { result, workspace } = setup();
    const hydration = deferred<void>();
    workspace.hydrate.mockReturnValueOnce(hydration.promise);
    let restoring!: Promise<void>;
    act(() => {
      restoring = result.current.actions.resumeSession(session);
    });
    act(() => result.current.actions.backToWorldSelect());
    await act(async () => {
      hydration.reject(new Error("old failure"));
      await restoring;
    });
    expect(result.current.state.session).toBeNull();
    expect(result.current.state.executionError).toBeNull();
  });

  it("does not publish an in-progress new game after leaving its world", async () => {
    const { result, workspace } = setup();
    const hydration = deferred<void>();
    workspace.hydrate.mockReturnValueOnce(hydration.promise);
    let starting!: Promise<void>;
    await act(async () => {
      starting = result.current.actions.startGame();
      await Promise.resolve();
    });
    expect(workspace.hydrate).toHaveBeenCalledOnce();
    act(() => result.current.actions.backToWorldSelect());
    await act(async () => {
      hydration.resolve();
      await starting;
    });
    expect(result.current.state.session).toBeNull();
    expect(result.current.state.world).toBeNull();
  });

  it.each([
    { stage: "workspace", nextId: null },
    { stage: "workspace", nextId: "sess-2" },
    { stage: "snapshot", nextId: null },
    { stage: "snapshot", nextId: "sess-2" },
  ])(
    "handles a failed $stage bootstrap after navigating to $nextId",
    async ({ stage, nextId }) => {
      const { result, ds, workspace } = setup();
      const failure = deferred<never>();
      if (stage === "workspace") {
        workspace.hydrate.mockReturnValueOnce(failure.promise);
      } else {
        api.getSessionView.mockReturnValueOnce(failure.promise);
      }

      let starting!: Promise<void>;
      await act(async () => {
        starting = result.current.actions.startGame();
      });
      expect(workspace.hydrate).toHaveBeenCalledOnce();
      if (stage === "snapshot") {
        expect(api.getSessionView).toHaveBeenCalledOnce();
        expect(result.current.state.session?.id).toBe(session.id);
      }

      act(() => result.current.actions.backToWorldSelect());
      if (nextId) {
        await act(async () => {
          await result.current.actions.resumeSession({
            ...session,
            id: nextId,
          });
        });
      }
      const stateAfterNavigation = result.current.state;

      await act(async () => {
        failure.reject(new Error("old bootstrap failed"));
        await starting;
      });

      if (stage === "workspace") {
        expect(ds.deleteSession).toHaveBeenCalledExactlyOnceWith(session.id);
      } else {
        expect(ds.deleteSession).not.toHaveBeenCalled();
      }
      expect(result.current.state).toBe(stateAfterNavigation);
      expect(result.current.state.executionError).toBeNull();
    },
  );

  it("preserves a published session reopened and left before its old snapshot fails", async () => {
    const { result, ds } = setup();
    const snapshot = deferred<never>();
    api.getSessionView.mockReturnValueOnce(snapshot.promise);
    let starting!: Promise<void>;
    await act(async () => {
      starting = result.current.actions.startGame();
    });
    expect(result.current.state.session?.id).toBe(session.id);

    act(() => result.current.actions.backToWorldSelect());
    await act(async () => {
      await result.current.actions.resumeSession(session);
    });
    expect(result.current.state.session?.id).toBe(session.id);
    act(() => result.current.actions.backToWorldSelect());
    const stateAfterNavigation = result.current.state;

    await act(async () => {
      snapshot.reject(new Error("old snapshot failed"));
      await starting;
    });

    expect(ds.deleteSession).not.toHaveBeenCalled();
    expect(result.current.state).toBe(stateAfterNavigation);
  });
});
