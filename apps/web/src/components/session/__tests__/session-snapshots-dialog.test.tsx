import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import { ApiError } from "@/services/api/request.js";
import type { SessionRecord, SessionViewSnapshot } from "@/services/api.js";
import {
  invalidateAllWorldRecords,
  primeWorldRecord,
} from "@/services/world-records.js";
import { publishSessionViewMetadata } from "@/stores/session-store/game-state.js";
import { initialState, reducer } from "@/stores/session-store/reducer.js";
import { SessionSnapshotsDialog } from "../session-snapshots-dialog.js";

const service = vi.hoisted(() => ({
  getWorld: vi.fn(),
  listSessions: vi.fn(),
  listSessionSnapshots: vi.fn(),
  previewSessionFork: vi.fn(),
  forkSessionFromSnapshot: vi.fn(),
}));
vi.mock("@/services/data-service.js", () => ({
  getDataService: () => service,
}));

beforeEach(() => {
  vi.clearAllMocks();
  invalidateAllWorldRecords();
  service.getWorld.mockResolvedValue(null);
});

it("cancels without creating a save and submits the edited name once", async () => {
  await i18n.changeLanguage("en-US");
  const session: SessionRecord = {
    id: "parent",
    worldId: "world",
    locale: "en-US",
    status: "active",
    phase: "playing",
    completedPlayerTurns: 5,
    setupRuntimes: {},
    seats: [],
    activePlugins: [],
    autoAdvanceLimit: 0,
    saveName: "First",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  service.listSessions.mockResolvedValue([session]);
  service.listSessionSnapshots.mockResolvedValue({
    items: [
      {
        id: "snapshot",
        kind: "manual",
        completedPlayerTurns: 3,
        createdAt: session.createdAt,
      },
    ],
    nextCursor: null,
  });
  let finish!: (fork: { sessionId: string }) => void;
  service.forkSessionFromSnapshot.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const onOpenFork = vi.fn();
  render(
    <SessionSnapshotsDialog
      session={session}
      worldSessions={[session]}
      executing={false}
      onClose={vi.fn()}
      onOpenFork={onOpenFork}
      onViewSaves={vi.fn()}
    />,
  );
  const choose = async () => {
    fireEvent.click(
      await screen.findByRole("button", { name: /^Select Manual snapshot/ }),
    );
    return screen.findByRole("textbox", { name: "Save name" });
  };
  expect(await choose()).toHaveProperty("value", "First-Fork-1");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(service.forkSessionFromSnapshot).not.toHaveBeenCalled();
  const input = await choose();
  fireEvent.change(input, { target: { value: "New path" } });
  const form = input.closest("form")!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(service.forkSessionFromSnapshot).toHaveBeenCalledExactlyOnceWith(
    "parent",
    "snapshot",
    "New path",
  );
  finish({ sessionId: "child" });
  await waitFor(() => expect(onOpenFork).toHaveBeenCalledWith("child"));
});

it("previews Trial-R2 eligibility, forwards targetWorldRevisionId, and displays 409 issues", async () => {
  await i18n.changeLanguage("en-US");
  const session: SessionRecord = {
    id: "parent",
    worldId: "world",
    worldRevisionId: "rev_old",
    locale: "en-US",
    status: "active",
    phase: "playing",
    completedPlayerTurns: 5,
    setupRuntimes: {},
    seats: [],
    activePlugins: [],
    autoAdvanceLimit: 0,
    saveName: "First",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  primeWorldRecord({
    id: "world",
    name: "World",
    description: "Desc",
    currentRevisionId: "rev_new",
    createdAt: session.createdAt,
  });
  service.listSessions.mockResolvedValue([session]);
  service.listSessionSnapshots.mockResolvedValue({
    items: [
      {
        id: "snapshot",
        kind: "manual",
        completedPlayerTurns: 3,
        createdAt: session.createdAt,
      },
    ],
    nextCursor: null,
  });
  service.previewSessionFork.mockResolvedValueOnce({
    eligible: true,
    targetWorldRevisionId: "rev_new",
    issues: [],
  });
  service.forkSessionFromSnapshot.mockRejectedValueOnce(
    new ApiError(
      409,
      "/api/sessions/parent/fork",
      JSON.stringify({
        eligible: false,
        targetWorldRevisionId: "rev_new",
        issues: [
          {
            code: "active_stage_removed",
            message: "Active flow stage was removed in target revision",
            path: "world.flow@1/main",
          },
        ],
      }),
    ),
  );
  render(
    <SessionSnapshotsDialog
      session={session}
      worldSessions={[session]}
      executing={false}
      onClose={vi.fn()}
      onOpenFork={vi.fn()}
      onViewSaves={vi.fn()}
    />,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: /^Select Manual snapshot/ }),
  );
  const checkbox = await screen.findByRole("checkbox", {
    name: /Try latest world revision/i,
  });
  fireEvent.click(checkbox);
  await waitFor(() =>
    expect(service.previewSessionFork).toHaveBeenCalledWith(
      "parent",
      "snapshot",
      "rev_new",
    ),
  );
  expect(
    (await screen.findByTestId("trial-fork-preview")).textContent,
  ).toContain("Ready to fork onto the latest world revision.");
  fireEvent.click(screen.getByRole("button", { name: "Fork and open" }));
  await waitFor(() =>
    expect(service.forkSessionFromSnapshot).toHaveBeenCalledWith(
      "parent",
      "snapshot",
      "First-Fork-1",
      { targetWorldRevisionId: "rev_new" },
    ),
  );
  expect(
    (await screen.findByTestId("trial-fork-issues")).textContent,
  ).toContain(
    "world.flow@1/main: Active flow stage was removed in target revision",
  );
});

it.each(["session", "top-level"] as const)(
  "unlocks Trial-R2 preview when a real /view payload supplies worldRevisionId via %s field",
  async (source) => {
    await i18n.changeLanguage("en-US");
    const baseSession: SessionRecord = {
      id: "parent-view",
      worldId: "world-r",
      locale: "en-US",
      status: "active",
      phase: "playing",
      completedPlayerTurns: 2,
      setupRuntimes: {},
      seats: [],
      activePlugins: [],
      autoAdvanceLimit: 0,
      saveName: "Run 1",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const viewPayload: SessionViewSnapshot = {
      dimensions: {},
      session: {
        id: baseSession.id,
        worldId: baseSession.worldId,
        ...(source === "session" ? { worldRevisionId: "rev_r1" } : {}),
        phase: "playing",
        completedPlayerTurns: 2,
        setupRuntimes: {},
        locale: "en-US",
      },
      ...(source === "top-level" ? { worldRevisionId: "rev_r1" } : {}),
      messages: [],
      submittedInteractions: [],
      characters: [],
      executionSteps: [],
      plugins: [],
    };

    let state = reducer(initialState, {
      type: "SET_SESSION",
      session: baseSession,
    });
    publishSessionViewMetadata(
      (action) => {
        state = reducer(state, action);
      },
      baseSession.id,
      viewPayload,
    );
    expect(state.session?.worldRevisionId).toBe("rev_r1");

    primeWorldRecord({
      id: "world-r",
      name: "World R",
      description: "Desc",
      currentRevisionId: "rev_r2",
      createdAt: baseSession.createdAt,
    });
    service.listSessions.mockResolvedValue([state.session!]);
    service.listSessionSnapshots.mockResolvedValue({
      items: [
        {
          id: "snap-1",
          kind: "manual",
          completedPlayerTurns: 2,
          createdAt: baseSession.createdAt,
        },
      ],
      nextCursor: null,
    });
    service.previewSessionFork.mockResolvedValueOnce({
      eligible: true,
      targetWorldRevisionId: "rev_r2",
      issues: [],
    });

    render(
      <SessionSnapshotsDialog
        session={state.session!}
        worldSessions={[state.session!]}
        executing={false}
        onClose={vi.fn()}
        onOpenFork={vi.fn()}
        onViewSaves={vi.fn()}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /^Select Manual snapshot/ }),
    );
    const checkbox = await screen.findByRole("checkbox", {
      name: /Try latest world revision/i,
    });
    fireEvent.click(checkbox);
    await waitFor(() =>
      expect(service.previewSessionFork).toHaveBeenCalledWith(
        "parent-view",
        "snap-1",
        "rev_r2",
      ),
    );
    expect(
      (await screen.findByTestId("trial-fork-preview")).textContent,
    ).toContain("Ready to fork onto the latest world revision.");
  },
);
