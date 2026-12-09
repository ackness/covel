import { useContext, type ComponentProps, type ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n/index.js";
import type { SessionRecord } from "@/services/api.js";
import { SessionStateContext } from "@/stores/session-store/context.js";
import { initialState } from "@/stores/session-store/reducer.js";
import { NoticeHost } from "@/components/ui/notice-host.js";
import { GameView } from "../game-view.js";
import type { StageView } from "../stage/StageView.js";

const actions = vi.hoisted(() => ({
  abortActiveTurn: vi.fn<() => Promise<void>>(),
  setAutoAdvanceLimit: vi.fn<(limit: number) => Promise<void>>(),
  loadSessionPlugins: vi.fn(async () => {}),
  resolveSetupRuntime: vi.fn(async () => {}),
  beginAdventure: vi.fn(),
}));

const slotState = vi.hoisted(() => ({
  backdrop: undefined as { name: string } | undefined,
}));

vi.mock("@/stores/session-store.js", () => ({
  useSession: () => ({ state: useContext(SessionStateContext), ...actions }),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/components/ui/resizable.js", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  ResizablePanel: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  ResizableHandle: () => null,
}));
vi.mock("@/hooks/use-media-query.js", () => ({ useMediaQuery: () => false }));
vi.mock("@/hooks/use-slot-config.js", () => ({
  useSlotConfig: () => ({ resolvedSlots: [], refresh: vi.fn() }),
}));
vi.mock("@/theme-system/use-theme-layout.js", () => ({
  useThemeLayout: () => ({ backdrop: "plain" }),
}));
vi.mock("@/stores/ui-slot-store.js", () => ({
  useUiSlot: (_sessionId: string, slot: string) =>
    slot === "stage.backdrop@1" && slotState.backdrop
      ? { value: slotState.backdrop }
      : undefined,
}));
vi.mock("@/settings/SettingsDialog.js", () => ({ SettingsDialog: () => null }));
vi.mock("../game-view/use-plugin-views.js", () => ({
  usePluginViews: () => ({ views: [], status: "ready" }),
}));
vi.mock("../plugin-view-consent.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../plugin-view-consent.js")>();
  return {
    ...actual,
    usePluginViewConsent: () => ({ isAllowed: () => true }),
  };
});
vi.mock("../game-view/use-game-view-composer.js", () => ({
  useGameViewComposer: () => ({
    inputValue: "",
    setInputValue: vi.fn(),
    pendingDrafts: [],
    suspensions: [],
    composerBlocked: false,
    composerDisabled: false,
    awaitingBegin: true,
    handleSubmit: vi.fn(),
    handleAbort: vi.fn(),
    handleKeyDown: vi.fn(),
    handleConfirmDrafts: vi.fn(),
    removeInteractionDraft: vi.fn(),
  }),
}));
vi.mock("../right-panel-state.js", () => ({ useRightPanelState: () => ({}) }));
vi.mock("../stage/use-stage-media-preload.js", () => ({
  useStageMediaPreload: () => {},
}));
vi.mock("../game-view/connection-status.js", () => ({
  ConnectionStatus: () => null,
}));
vi.mock("../session-music.js", () => ({
  SessionMusic: () => null,
  MusicMenuControls: () => null,
}));
vi.mock("../session-backdrop.js", () => ({ SessionBackdrop: () => null }));
vi.mock("../scene-hud.js", () => ({ SceneHud: () => null }));
vi.mock("../session-dimensions-panel.js", () => ({
  SessionDimensionsPanel: () => null,
}));
vi.mock("../memory-index-notice.js", () => ({ MemoryIndexNotice: () => null }));
vi.mock("../right-panel.js", () => ({ RightPanel: () => null }));
vi.mock("../chat-messages.js", () => ({
  ChatMessages: ({
    setupProgress,
  }: {
    setupProgress?: {
      progress: { kind: string } | null;
      settled: boolean;
    };
  }) =>
    setupProgress?.progress && setupProgress.settled ? (
      <div data-testid="setup-progress-inline">inline</div>
    ) : (
      <div data-testid="chat-messages" />
    ),
}));
vi.mock("../game-view/message-composer.js", () => ({
  MessageComposer: () => null,
}));
vi.mock("../stage/StageView.js", () => ({
  StageView: (props: ComponentProps<typeof StageView>) => (
    <div
      data-testid="stage-view-mock"
      data-stoppable={String(props.stoppable)}
    />
  ),
}));

const baseSession: SessionRecord = {
  id: "session",
  worldId: "world",
  status: "active",
  phase: "setup",
  locale: "en-US",
  autoAdvanceLimit: 2,
  completedPlayerTurns: 0,
  setupRuntimes: {},
  seats: [
    { id: "human", role: "host", controller: "human", characters: "auto" },
  ],
  activePlugins: [],
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};

beforeEach(async () => {
  vi.clearAllMocks();
  slotState.backdrop = undefined;
  await i18n.changeLanguage("en-US");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("GameView stage parity and setup failure deduplication", () => {
  it("explains why Stage hasn't opened yet when toggled before Begin Adventure and hides duplicate header scene label once active", () => {
    slotState.backdrop = { name: "Harbor Pier" };
    const { rerender } = render(
      <SessionStateContext.Provider
        value={{ ...initialState, session: baseSession }}
      >
        <GameView session={baseSession} />
      </SessionStateContext.Provider>,
    );

    const header = screen.getByTestId("session-header");
    expect(header.textContent).toContain("Harbor Pier");
    expect(screen.queryByTestId("stage-pending-setup-notice")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("session.viewStage") }),
    );
    expect(screen.getByTestId("stage-pending-setup-notice").textContent).toBe(
      i18n.t("session.stagePendingSetup"),
    );

    const playingSession: SessionRecord = { ...baseSession, phase: "playing" };
    rerender(
      <SessionStateContext.Provider
        value={{ ...initialState, session: playingSession }}
      >
        <GameView session={playingSession} />
      </SessionStateContext.Provider>,
    );
    expect(screen.queryByTestId("stage-pending-setup-notice")).toBeNull();
    expect(screen.getByTestId("stage-view-mock")).toBeTruthy();
    expect(screen.getByTestId("session-header").textContent).not.toContain(
      "Harbor Pier",
    );
  });

  it("suppresses the duplicate NoticeHost setup failure card when the inline stream renders it", () => {
    vi.useFakeTimers();
    const failedSession: SessionRecord = {
      ...baseSession,
      setupRuntimes: {
        "world/setup": {
          state: "blocked",
          pluginVersion: "1.0.0",
          generation: 1,
          attempts: 1,
          reason: "failed",
          blockedAt: "2026-01-01T00:00:00Z",
          lastError: "401 Unauthorized",
        },
      },
    };
    render(
      <>
        <NoticeHost />
        <SessionStateContext.Provider
          value={{ ...initialState, session: failedSession }}
        >
          <GameView session={failedSession} />
        </SessionStateContext.Provider>
      </>,
    );
    act(() => vi.advanceTimersByTime(1500));
    expect(screen.getByTestId("setup-progress-inline")).toBeTruthy();
    expect(screen.queryByTestId("notice-setup-progress")).toBeNull();
  });
});
