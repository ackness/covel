import { deriveSessionRouteIndicator } from "@/lib/branch-tree.js";
import { branchingSupported } from "@/stores/session-store/branch-projection.js";
import { SessionBranchesDrawer } from "./session-branches-drawer.js";
import { StoryRevealProvider } from "@/lib/reveal/story-reveal-context.js";
import { usePluginThemes } from "./game-view/use-plugin-themes.js";
import { SessionThemeSettings } from "./session-theme-settings.js";
import { SessionThemeNotice } from "./session-theme-notice.js";
import { usePluginThemePart } from "@/theme-system/use-plugin-theme.js";
import { AutoAdvanceNotice } from "./auto-advance-notice.js";
import { PluginApprovalNotice } from "./plugin-approval-notice.js";
import { parsePluginViewMode } from "@covel/shared";
import { usePluginViews } from "./game-view/use-plugin-views.js";
import { PluginViewHost } from "./plugin-view-host.js";
import type { PluginViewEntry } from "./game-view/use-plugin-views.js";
import {
  requestedViewGrants,
  usePluginViewConsent,
} from "./plugin-view-consent.js";
import { Button } from "@/components/ui/button.js";
import { useNoticeAnchor } from "@/components/ui/notice-host.js";
import { emitToast } from "@/lib/toast-channel.js";
import {
  clearActiveSessionPaletteCommands,
  setActiveSessionPaletteCommands,
} from "@/lib/platform-ui-events.js";
import { requestConfirm } from "@/lib/confirm-channel.js";
import { exportPlayerArchive } from "@/lib/player-archive-export.js";
import { useSetting } from "@/settings/use-settings.js";
import { useCallback, useMemo, useState, useRef, useEffect } from "react";
import { Info } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "@tanstack/react-router";
import { usePanelCollapse } from "./game-view/use-panel-collapse.js";
import { useNavTabActivation } from "./game-view/use-nav-tab-activation.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { SuspensionsPanel } from "./suspensions-panel.js";
import { ExecutionRecoveryNotice } from "./execution-recovery-notice.js";
import { MemoryIndexNotice } from "./memory-index-notice.js";
import {
  SetupProgressNotice,
  setupProgress,
  useSetupProgressRetry,
} from "./setup-progress-notice.js";
import { WorldDataNoticeCards } from "./world-data-notices.js";
import { SessionPluginNoticeCards } from "./session-plugin-notices.js";
import { WorldStateNotice } from "./world-state-notice.js";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable.js";
import { useDefaultLayout } from "react-resizable-panels";
import { useMediaQuery } from "@/hooks/use-media-query.js";
import { useSlotConfig } from "@/hooks/use-slot-config.js";
import { SettingsDialog } from "@/settings/SettingsDialog.js";
import { ChatMessages } from "./chat-messages.js";
import { StageView } from "./stage/StageView.js";
import { FloatingWindowHost } from "@/components/platform/floating-window-host.js";
import { useSessionPlatformSpecs } from "@/components/platform/use-session-platform-specs.js";
import { hasSubmittedForm } from "./stage/stage-selectors.js";
import { useStageMediaPreload } from "./stage/use-stage-media-preload.js";
import { useSession } from "@/stores/session-store.js";
import type { SessionRecord } from "@/services/api.js";
import { useSettingsDialog } from "@/hooks/use-settings-dialog.js";
import { useDocumentSessionState } from "@/hooks/use-document-session-state.js";
import { runThemeViewTransition } from "@/theme-system/view-transition.js";
import { SessionSettingsDrawer } from "./session-settings-drawer.js";
import { SessionSnapshotsDialog } from "./session-snapshots-dialog.js";
import { useRightPanelState } from "./right-panel-state.js";
import { RightPanel } from "./right-panel.js";
import {
  GameViewHeader,
  type GameViewMode,
} from "./game-view/game-view-header.js";
import { SessionMenu } from "./game-view/session-menu.js";
import { NoticeStatusChips } from "./game-view/notice-status-chips.js";
import { pageHidesHostComposer } from "./game-view/plugin-page-composer.js";
import { MessageComposer } from "./game-view/message-composer.js";
import { PendingDraftsBar } from "./game-view/pending-drafts-bar.js";
import { useGameViewComposer } from "./game-view/use-game-view-composer.js";
import { useGameViewMode } from "./game-view/use-game-view-mode.js";
import { worldVisual } from "@/lib/world-visuals.js";
import { ignoreError } from "@/lib/ignore-error.js";
import {
  emitNavEvent,
  onSettingsRequest,
  type SessionPanel,
} from "@/lib/nav-events.js";
import {
  executionRecoveryNoticeVisible,
  latestExecutionPresentation,
  recoveryNoticeTurnId,
} from "./execution-presentation.js";
import { SessionBackdrop } from "./session-backdrop.js";
import { SessionMusic } from "./session-music.js";
import {
  SessionModelUsesContext,
  UnassignedTextModelContext,
  sessionModelUses,
} from "./provider-failure-notice.js";
import { SceneHud } from "./scene-hud.js";
import { SessionWidthHandle, useSessionWidth } from "./session-width-handle.js";
import { useThemeLayout } from "@/theme-system/use-theme-layout.js";

/** Views the host owns; every plugin page is published as `plugin`. */
const HOST_VIEWS: ReadonlySet<string> = new Set([
  "parsed",
  "detailed",
  "raw",
  "stage",
]);

// ── Extracted Panel Components (see left-panel.tsx, right-panel.tsx) ──

// ── Main Component ──────────────────────────────────────────────

interface GameViewProps {
  /**
   * The active session, passed by the route (whose `state.session` null-check
   * is the narrowing). Everything else is read from the session store.
   */
  session: SessionRecord;
  requestedPanel?: SessionPanel;
  onPanelHandled?: () => void;
}

export function GameView({
  session,
  requestedPanel,
  onPanelHandled,
}: GameViewProps) {
  const {
    state,
    sendMessage: onSendMessage,
    submitBlock: onSubmitBlock,
    submitInteraction: onSubmitInteraction,
    beginAdventure: onBeginAdventure,
    retryRuntime: onRetryRuntime,
    retryInterruptedTurn,
    resolveSetupRuntime,
    refreshExecutionRecovery,
    abortActiveTurn,
    resetSession: onResetSession,
    backToWorldSelect: onBackToWorldSelect,
    resumeSession: onSwitchSession,
    deleteSession: onDeleteSession,
    loadWorldSessions: onLoadWorldSessions,
    renameCurrentSave,
    loadSessionPlugins: onLoadSessionPlugins,
    toggleSessionPlugin: onTogglePlugin,
    refreshBranches,
  } = useSession();
  const {
    world,
    messages,
    executing,
    executionError,
    plugins,
    pluginLoadErrors,
    sessionPlugins,
    sessionCommands,
    sessionCommandsLoaded,
    unavailableSessionPlugins,
    worldDataNotices,
    presets,
    llmConfig,
    executionSteps,
    worldSessions,
    submittedBlockIds,
    submittedBlockValues,
  } = state;
  const { t, i18n } = useTranslation();
  const recoveryNoticeVisible = executionRecoveryNoticeVisible(
    state.executionRecovery,
  );
  const recoveryTurnId = recoveryNoticeTurnId(
    state.executionRecovery,
    executionSteps,
  );
  const executionState = useMemo(
    () =>
      latestExecutionPresentation({
        executing,
        executionSteps,
        messages,
        executionRecovery: state.executionRecovery,
      }),
    [executing, executionSteps, messages, state.executionRecovery?.status],
  );
  const navigate = useNavigate();
  const {
    resolvedSlots,
    hasUnassignedTextModel,
    refresh: refreshSlots,
  } = useSlotConfig(presets, llmConfig);

  const pluginThemes = usePluginThemes(
    session.id,
    sessionPlugins,
    i18n.language,
  );
  const decorativePart = usePluginThemePart(session.id, "surface");
  const pluginViews = usePluginViews(session.id, sessionPlugins, i18n.language);
  const viewConsent = usePluginViewConsent(pluginViews.views, session.id);
  const [viewMode, setViewMode, viewInfo] = useGameViewMode(
    world?.id === session.worldId ? world : null,
    pluginViews,
    viewConsent.isAllowed,
    session.id,
  );
  const activePluginView = pluginViews.views.find(
    (entry) => entry.mode === viewMode,
  );
  const consentEntry = viewInfo.consentView;
  const consentVisit = useRef(0);
  const selectionOwner = useRef<{ sessionId: string; main?: string }>({
    sessionId: session.id,
    main: viewMode,
  });
  selectionOwner.current = { sessionId: session.id, main: viewMode };
  const currentView = (entry: PluginViewEntry) => {
    const allowed = viewConsent.isCurrent(entry);
    return () =>
      selectionOwner.current.sessionId === session.id &&
      selectionOwner.current.main === entry.mode &&
      allowed();
  };
  const declineConsent = () => {
    consentVisit.current++;
    setViewMode(viewInfo.hostDefault);
  };
  // Once the active page loses its declaration or permission, require a new explicit choice.
  const lastActive = useRef<{
    sessionId?: string;
    main?: PluginViewEntry;
  }>({});
  useEffect(() => {
    const previous = lastActive.current;
    // A request failure is not evidence that a provider disappeared. Cached
    // declarations remain usable only within their session and while authorized.
    const retired = (entry: PluginViewEntry) =>
      pluginViews.status === "ready" ||
      !sessionPlugins.some(
        (plugin) => plugin.id === entry.pluginId && plugin.active,
      ) ||
      pluginViews.views.some(
        (current) =>
          current.mode === entry.mode && !viewConsent.isAllowed(current),
      );
    if (
      previous.sessionId === session.id &&
      previous.main &&
      !activePluginView &&
      retired(previous.main) &&
      viewInfo.requestedMode === previous.main.mode
    )
      setViewMode(viewInfo.hostDefault);
    lastActive.current = { sessionId: session.id, main: activePluginView };
  }, [
    activePluginView,
    setViewMode,
    viewInfo.hostDefault,
    viewInfo.requestedMode,
    session.id,
    sessionPlugins,
    pluginViews.status,
    pluginViews.views,
    viewConsent.isAllowed,
  ]);
  const consentDialog = useRef(consentEntry);
  consentDialog.current = consentEntry;
  const [savingViewConsent, setSavingViewConsent] = useState(false);
  // Full-screen stage: collapse both studio rails + hide the session header so
  // the stage fills the viewport. Session-memory only (no persistence).
  const [immersive, setImmersive] = useState(false);
  // Warm the media cache with known stage art (sprites + scene backdrops)
  // during pre-game, so the opening turn paints them without a download stall.
  useStageMediaPreload(session.id);
  // Enter the stage as soon as the player submits the opening (character
  // creation) form, instead of waiting for pre-game to fully complete —
  // the backdrop shows the world hero image until the narrator's first
  // scene.set lands.
  const stageReady =
    session.phase === "playing" ||
    hasSubmittedForm(messages, submittedBlockIds);
  const settings = useSettingsDialog(refreshSlots);
  // The top bar's Settings item opens the dialog owned by this screen.
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  useEffect(
    () =>
      onSettingsRequest((key) => {
        if (key) settingsRef.current.openWithKey(key);
        else settingsRef.current.setOpen(true);
        return true;
      }),
    [],
  );
  // Publishes turn, session and view state on <html> for theme CSS to hook into.
  useDocumentSessionState(HOST_VIEWS.has(viewMode) ? viewMode : "plugin");

  const handleCommandClientAction = useCallback(
    (action: {
      readonly type: string;
      readonly pluginId?: string;
      readonly panelId?: string;
    }) => {
      if (action.type === "open-debug") {
        void navigate({ to: "/debug", search: { sid: session.id } });
        return;
      }
      if (action.type === "open-plugin-diagnostics") {
        void navigate({
          to: "/debug",
          search: {
            sid: session.id,
            view: "plugins",
            pluginId: action.pluginId,
          },
        });
        return;
      }
      if (
        action.type === "open-plugin-panel" &&
        action.pluginId &&
        action.panelId
      ) {
        emitNavEvent({
          type: "open-plugin-panel",
          pluginId: action.pluginId,
          panelId: action.panelId,
        });
      }
    },
    [navigate, session.id],
  );

  const {
    inputValue,
    composerModes,
    canSubmit,
    setInputValue,
    pendingDrafts,
    suspensions,
    composerBlocked,
    composerDisabled,
    awaitingBegin,
    handleConfirmDrafts,
    handleSubmit,
    handleAbort,
    handleKeyDown,
    commandMatches,
    commandMenuOpen,
    selectedCommandIndex,
    commandExecuting,
    commandFeedback,
    applyCommandCompletion,
    removeInteractionDraft,
    resumeSuspension,
    cancelSuspension,
  } = useGameViewComposer({
    messages,
    submittedBlockIds,
    executing,
    session,
    onSendMessage,
    commands: sessionCommands,
    commandsLoaded: sessionCommandsLoaded,
    onCommandClientAction: handleCommandClientAction,
  });
  const [suspensionsOpen, setSuspensionsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [branchesSessionId, setBranchesSessionId] = useState<string>();
  const branchesTrigger = useRef<HTMLElement | null>(null);
  const branchesEnabled = branchingSupported();
  const openBranches = () => {
    branchesTrigger.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setBranchesSessionId(session.id);
    void refreshBranches();
  };
  const indicator = useMemo(
    () => deriveSessionRouteIndicator(state.branchTree),
    [state.branchTree],
  );
  const routePill =
    branchesEnabled && indicator.showHeaderPill
      ? {
          label: indicator.isAtHistoricalNode
            ? t("session.branches.historicalPill", {
                turn: indicator.activeLogicalTurn ?? 0,
              })
            : indicator.activeLabel ||
              t("session.branches.routePill", {
                current: indicator.currentRouteIndex,
                total: indicator.totalRoutes,
              }),
          onOpenRoutes: openBranches,
        }
      : undefined;
  const [snapshotSessionId, setSnapshotSessionId] = useState<string>();
  const openSnapshots = () => {
    void onLoadWorldSessions();
    setSnapshotSessionId(session.id);
  };
  const [mobileRightOpen, setMobileRightOpen] = useState(false);
  const sessionPlatformSpecs = useSessionPlatformSpecs(
    session.id,
    sessionPlugins,
    state.projectedBranchEpoch,
  );
  useEffect(() => {
    setActiveSessionPaletteCommands(session.id, sessionCommands);
    return () => {
      clearActiveSessionPaletteCommands(session.id);
    };
  }, [session.id, sessionCommands]);

  // Load session-scoped plugin list whenever the session changes.
  useEffect(() => {
    onLoadSessionPlugins().catch(
      ignoreError("load session plugins on session change"),
    );
  }, [session.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const isMobile = useMediaQuery("(max-width: 767.98px)");
  const isTablet = useMediaQuery("(max-width: 1023.98px)");
  const rightPanelElement = useRef<HTMLDivElement>(null);
  useNoticeAnchor(rightPanelElement, "right", !isMobile);

  const {
    rightPanelRef,
    isRightCollapsed,
    handleRightResize,
    toggleRightPanel,
  } = usePanelCollapse();

  // Immersive stage: collapse the side panel on enter, restore prior expansion on
  // exit. Only an explicit mode change drives mounted desktop panels; resize
  // transitions must not query the panel registry while rails re-register.
  const isCompactViewportRef = useRef(isMobile || isTablet);
  isCompactViewportRef.current = isMobile || isTablet;
  const priorRailState = useRef<{ right: boolean } | null>(null);
  useEffect(() => {
    if (isCompactViewportRef.current) {
      if (!immersive) priorRailState.current = null;
      return;
    }
    const right = rightPanelRef.current;
    if (!right) return;
    if (immersive) {
      priorRailState.current = { right: right.isCollapsed() };
      right.collapse();
    } else if (priorRailState.current) {
      if (!priorRailState.current.right) right.expand();
      priorRailState.current = null;
    }
  }, [immersive, rightPanelRef]);

  // Esc leaves immersive — but only when nothing editable is focused (the stage
  // free-text composer owns Esc to cancel input) and no modal already ate it.
  useEffect(() => {
    if (!immersive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const el = e.target as HTMLElement | null;
      if (
        el &&
        (el.isContentEditable ||
          el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA")
      )
        return;
      setImmersive(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [immersive]);

  // Leaving stage always drops immersion so a hidden header can't strand the
  // player in a chrome-less non-stage view.
  const handleViewModeChange = (mode: GameViewMode) => {
    consentVisit.current++;
    runThemeViewTransition(() => {
      if (mode !== "stage") setImmersive(false);
      setViewMode(mode);
    });
  };

  // Sentinel ref for the bottom of the message list. Auto-scroll behaviour
  // (sticky-bottom + jump-to-latest) lives in ChatMessages via useAutoScroll;
  // this ref is shared so external callers can still reach the list tail.
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Topbar nav → in-page panel actions. The global topbar dispatches via
  // nav-events because it can't reach this component's local state directly.
  const panelRequest = useNavTabActivation({
    rightPanelRef,
    onOpenPlugins: () => settings.openWithKey("plugin"),
    onOpenContext: isMobile ? () => setMobileRightOpen(true) : undefined,
    requestedPanel,
    onPanelHandled,
  });
  const rightPanelState = useRightPanelState(
    session.id,
    panelRequest,
    state.projectedBranchEpoch,
  );

  const direction = "horizontal";
  const visual = worldVisual(world);
  const layout = useThemeLayout();
  const readingWidth = useSessionWidth("reading", layout.backdrop === "scene");
  const stageActive = viewMode === "stage" && stageReady;
  const rightCollapsed = isMobile ? !mobileRightOpen : isRightCollapsed;
  const handleToggleRight = isMobile
    ? () => setMobileRightOpen((open) => !open)
    : toggleRightPanel;

  // Remember how the player left the rails — collapsed, or dragged to a
  // particular width. Mobile and desktop keep separate layouts: the mobile
  // group stacks vertically and renders the right rail in a different slot,
  // so one layout cannot describe both. Until a layout is stored, each
  // panel's own `defaultSize` applies.
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: isMobile ? "covel:game-layout:mobile" : "covel:game-layout:desktop",
    storage: localStorage,
  });

  // ── Session menu ──────────────────────────────────────────────

  const [developerMode] = useSetting<boolean>("ui.developerView");
  const otherSessions = worldSessions.filter((s) => s.id !== session.id);
  const listedSave = worldSessions.find((save) => save.id === session.id);
  // The author views belong to developer mode; without it, read.
  useEffect(() => {
    if (!developerMode && (viewMode === "detailed" || viewMode === "raw"))
      setViewMode("parsed");
  }, [developerMode, viewMode, setViewMode]);

  const handleRestart = async () => {
    const confirmed = await requestConfirm({
      title: t("session.restartConfirmTitle"),
      message: t("session.restartConfirmMessage"),
      confirmLabel: t("session.menuRestart"),
      cancelLabel: t("common.cancel", "Cancel"),
    });
    if (confirmed) onResetSession();
  };

  const currentSetupProgress = useMemo(
    () =>
      setupProgress({
        session,
        plugins,
        locale: i18n.language,
        messages,
        submittedBlockIds,
        executing,
        recovery: state.executionRecovery,
        steps: executionSteps,
      }),
    [
      session,
      plugins,
      i18n.language,
      messages,
      submittedBlockIds,
      executing,
      state.executionRecovery,
      executionSteps,
    ],
  );
  const rearmSetupRuntime = useCallback(
    (runtimeId: string) => resolveSetupRuntime(session.id, runtimeId, "retry"),
    [resolveSetupRuntime, session.id],
  );
  const setupRetry = useSetupProgressRetry({
    progress: currentSetupProgress,
    onRearm: rearmSetupRuntime,
    onRun: onBeginAdventure,
  });

  // ── Layout ─────────────────────────────────────────────────────

  const renderMessages = (content?: "story" | "pending") => (
    <ChatMessages
      content={content}
      recoveryTurnId={recoveryTurnId}
      messages={messages}
      executionSteps={executionSteps}
      executionError={executionError}
      executing={executing}
      session={session}
      world={world}
      plugins={plugins}
      sessionPlugins={sessionPlugins}
      submittedBlockIds={submittedBlockIds}
      submittedBlockValues={submittedBlockValues}
      viewMode={
        content
          ? "parsed"
          : viewMode === "detailed" ||
              viewMode === "raw" ||
              viewMode === "stage"
            ? viewMode
            : "parsed"
      }
      onSendMessage={onSendMessage}
      onSubmitBlock={onSubmitBlock}
      onSubmitInteraction={onSubmitInteraction}
      onRetryRuntime={onRetryRuntime}
      onBeginAdventure={onBeginAdventure}
      setupProgress={setupRetry}
      onOpenSettings={settings.openWithKey}
      messagesEndRef={messagesEndRef}
      messageActions={sessionPlatformSpecs.messageAction}
      messageBelow={sessionPlatformSpecs.messageBelow}
    />
  );

  const leaveFailedPage = () => {
    // The page host has already toasted the failure.
    selectionOwner.current.main = undefined;
    setViewMode(viewInfo.hostDefault);
  };
  const reloadPageViews = () => {
    void Promise.resolve(pluginViews.reload()).catch(() =>
      emitToast("error", t("session.pageLoadFailed")),
    );
  };
  const hostComposer = (
    <MessageComposer
      recoveryNoticeVisible={recoveryNoticeVisible}
      executionState={executionState}
      t={t}
      session={session}
      executing={executing}
      inputValue={inputValue}
      composerBlocked={composerBlocked}
      composerDisabled={composerDisabled}
      awaitingBegin={awaitingBegin}
      onInputValueChange={setInputValue}
      onSubmit={handleSubmit}
      onAbort={handleAbort}
      onKeyDown={handleKeyDown}
      pendingDraftCount={pendingDrafts.length}
      commandMatches={commandMatches}
      commandMenuOpen={commandMenuOpen}
      selectedCommandIndex={selectedCommandIndex}
      commandExecuting={commandExecuting}
      commandFeedback={commandFeedback}
      onCommandSelect={applyCommandCompletion}
      composerModes={composerModes}
      canSubmit={canSubmit}
      composerActions={sessionPlatformSpecs.composerAction}
    />
  );
  const renderComposer = () => (
    <>
      <PendingDraftsBar
        t={t}
        pendingDrafts={pendingDrafts}
        executing={executing}
        onConfirmDrafts={handleConfirmDrafts}
        onRemoveDraft={removeInteractionDraft}
      />

      {/* Input — always fixed at bottom */}
      {hostComposer}
    </>
  );

  const content = (
    <div className="flex h-full w-full overflow-hidden border-t border-border">
      <FloatingWindowHost
        scope="session"
        entries={sessionPlatformSpecs.window}
        sessionId={session.id}
      />
      <SettingsDialog
        open={settings.open}
        onOpenChange={settings.onOpenChange}
        initialKey={settings.initialKey}
        plugins={plugins}
      />

      <Dialog open={suspensionsOpen} onOpenChange={setSuspensionsOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{t("session.suspensionsTitle")}</DialogTitle>
            <DialogDescription>
              {t("session.suspensionsDescription")}
            </DialogDescription>
          </DialogHeader>
          <SuspensionsPanel
            suspensions={suspensions}
            onResume={resumeSuspension}
            onCancel={cancelSuspension}
          />
        </DialogContent>
      </Dialog>

      <SessionSettingsDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        session={{ ...session, forkOrigin: listedSave?.forkOrigin }}
        world={world}
        otherSessions={otherSessions}
        plugins={plugins}
        pluginLoadErrors={pluginLoadErrors}
        sessionPlugins={sessionPlugins}
        executing={executing}
        resolvedSlots={resolvedSlots}
        onLoadSessions={onLoadWorldSessions}
        onRenameSave={renameCurrentSave}
        onSwitchSession={onSwitchSession}
        onDeleteSession={onDeleteSession}
        onTogglePlugin={onTogglePlugin}
        onOpenModelSettings={() => {
          setDrawerOpen(false);
          settings.openWithKey("llm.slots");
        }}
      />

      {branchesEnabled && (
        <SessionBranchesDrawer
          key={session.id}
          open={branchesSessionId === session.id}
          onOpenChange={(open) =>
            setBranchesSessionId(open ? session.id : undefined)
          }
          onCloseAutoFocus={(event) => {
            if (branchesTrigger.current?.isConnected) {
              event.preventDefault();
              branchesTrigger.current.focus();
            }
          }}
          onOpenSnapshots={openSnapshots}
        />
      )}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {state.branchAnnouncement}
      </div>

      {snapshotSessionId === session.id && (
        <SessionSnapshotsDialog
          key={session.id}
          worldSessions={worldSessions}
          session={session}
          executing={executing}
          onClose={() => setSnapshotSessionId(undefined)}
          onViewSaves={() => {
            setSnapshotSessionId(undefined);
            setDrawerOpen(true);
          }}
          onOpenFork={(id) => {
            void navigate({ to: "/session", search: { sid: id } });
          }}
        />
      )}

      <Dialog open={mobileRightOpen} onOpenChange={setMobileRightOpen}>
        <DialogContent className="bottom-3 left-3 right-3 top-auto h-[min(88dvh,48rem)] w-auto max-w-none translate-x-0 translate-y-0 gap-0 overflow-hidden p-0">
          <DialogTitle className="sr-only">
            {t("session.toggleContextPanel")}
          </DialogTitle>
          <RightPanel
            panelState={rightPanelState}
            sessionId={session.id}
            world={world}
          />
        </DialogContent>
      </Dialog>

      <ResizablePanelGroup
        id="game-layout"
        orientation={direction}
        defaultLayout={defaultLayout}
        onLayoutChanged={onLayoutChanged}
        className="w-full h-full"
      >
        {/* Center Panel */}
        <ResizablePanel
          id="center-panel"
          elementRef={readingWidth.host}
          defaultSize={isMobile ? "100%" : "74%"}
          minSize={isMobile ? "100%" : "30%"}
          className="ui-session-center relative flex flex-col min-w-0 min-h-0 overflow-hidden"
          style={
            {
              "--world-accent": visual.accent,
              "--session-reading-width": `${readingWidth.width}px`,
              background: "var(--surface-session, var(--surface-page))",
              overflowY: activePluginView?.spec.webview ? "auto" : undefined,
            } as React.CSSProperties
          }
        >
          <SessionMusic sessionId={session.id} />
          {/* The stage view paints its own backdrop layer. */}
          {!stageActive && (
            <SessionBackdrop
              mode={layout.backdrop}
              sessionId={session.id}
              world={world}
              visual={visual}
            />
          )}
          {!stageActive && layout.backdrop === "scene" && (
            <SceneHud
              sessionId={session.id}
              storyWidth={readingWidth.width}
              hostWidth={readingWidth.hostWidth}
            />
          )}
          {/* Header — hidden while the stage is immersive so it fills the
              viewport. Fades back in on exit (rails snap; chrome fades). */}
          {immersive && viewMode === "stage" && (
            // The header is gone, so its status chips (such as stopping
            // auto-advance) float cleanly below the stage HUD row instead.
            <div
              data-covel-host-controls=""
              className="absolute left-3 top-14 z-40 flex max-w-[calc(100%-1.5rem)] flex-wrap gap-1 empty:hidden md:left-4 md:top-16"
            >
              <NoticeStatusChips scope={session.id} />
            </div>
          )}
          {!(immersive && viewMode === "stage") && (
            // Host menus must open above the notice cards (z 30).
            <div
              data-testid="session-header"
              className="ui-fade-in relative"
              style={{ zIndex: 40 }}
            >
              <GameViewHeader
                menu={
                  <SessionMenu
                    t={t}
                    sessionId={session.id}
                    executing={executing}
                    developerMode={developerMode}
                    viewMode={viewMode}
                    onViewModeChange={handleViewModeChange}
                    themeSection={
                      <SessionThemeSettings
                        key={pluginThemes.source?.scope ?? session.id}
                        source={pluginThemes.source}
                        onReload={pluginThemes.reload}
                      />
                    }
                    onOpenGameSettings={() => setDrawerOpen(true)}
                    onOpenSnapshots={openSnapshots}
                    onOpenBranches={branchesEnabled ? openBranches : undefined}
                    onOpenSettings={() => settings.setOpen(true)}
                    onRestart={() => void handleRestart()}
                    onExport={() => void exportPlayerArchive(t, session.id)}
                    onOpenDatabase={() => emitNavEvent("open-database")}
                  />
                }
                recoveryNoticeVisible={recoveryNoticeVisible}
                executionState={executionState}
                t={t}
                sessionId={session.id}
                sessionPhase={session.phase}
                locale={session.locale}
                turnCount={session.completedPlayerTurns}
                routePill={routePill}
                world={world}
                executing={executing}
                composerHidden={
                  activePluginView
                    ? pageHidesHostComposer(activePluginView.spec)
                    : false
                }
                stoppable={
                  executing ||
                  (!!state.advance && state.advance.phase !== "stopped")
                }
                onStop={() => void abortActiveTurn()}
                hideSceneLabel={stageActive}
                viewMode={viewMode}
                pluginViews={pluginViews.views}
                isRightCollapsed={rightCollapsed}
                onViewModeChange={handleViewModeChange}
                onToggleRightPanel={handleToggleRight}
                onOpenSuspensions={() => setSuspensionsOpen(true)}
                onBackToWorldSelect={onBackToWorldSelect}
                suspensionsCount={suspensions.length}
              />
            </div>
          )}

          {/* Notices: each is a card or header chip owned by the notice
              center; none takes space in the column. */}
          <SessionThemeNotice
            theme={pluginThemes.source}
            sessionId={session.id}
          />
          <AutoAdvanceNotice
            key={`auto-advance:${session.id}`}
            sessionId={session.id}
          />
          <PluginApprovalNotice
            plugins={sessionPlugins}
            sessionId={session.id}
            busy={executing}
            onReview={(pluginId) => void onTogglePlugin(pluginId, true)}
          />
          <SessionPluginNoticeCards
            sessionId={session.id}
            plugins={sessionPlugins}
            unavailable={unavailableSessionPlugins}
            offTitle={t("plugin.unavailable")}
            busy={executing}
            onTurnOn={(pluginId) => void onTogglePlugin(pluginId, true)}
          />
          <WorldDataNoticeCards
            notices={worldDataNotices}
            sessionId={session.id}
          />
          <WorldStateNotice
            providerPluginId={state.gameState.dimensionProviderPluginId}
            plugins={sessionPlugins}
            notices={worldDataNotices}
            sessionId={session.id}
          />

          <ExecutionRecoveryNotice
            recovery={state.executionRecovery}
            steps={executionSteps}
            onOpenSettings={settings.openWithKey}
            onRetry={retryInterruptedTurn}
            onRefresh={refreshExecutionRecovery}
            onStop={abortActiveTurn}
          />
          <MemoryIndexNotice
            sessionId={session.id}
            refreshKey={settings.open}
          />
          {(Boolean(activePluginView && parsePluginViewMode(viewMode)) ||
            currentSetupProgress?.kind !== "failed") && (
            <SetupProgressNotice
              controller={setupRetry}
              onOpenSettings={settings.openWithKey}
            />
          )}
          {consentEntry && (
            <Dialog
              open={viewConsent.ready(consentEntry)}
              onOpenChange={(open) => {
                if (!open) declineConsent();
              }}
            >
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>
                    {t("session.viewConsentTitle", {
                      label: consentEntry.label,
                    })}
                  </DialogTitle>
                  <DialogDescription>
                    {t("session.viewConsentDescription", {
                      plugin: consentEntry.pluginName,
                    })}
                  </DialogDescription>
                </DialogHeader>
                <ul className="list-disc pl-5">
                  {requestedViewGrants(consentEntry).map((capability) => (
                    <li key={capability}>
                      {t(`session.viewCapability.${capability}`)}
                    </li>
                  ))}
                </ul>
                <div
                  data-covel-host-controls=""
                  className="flex flex-wrap justify-end gap-2"
                >
                  {executing && (
                    <Button
                      variant="outline"
                      onClick={() => void abortActiveTurn()}
                    >
                      {t("session.stopTurn")}
                    </Button>
                  )}
                  <Button variant="outline" onClick={declineConsent}>
                    {t("session.viewConsentDecline")}
                  </Button>
                  <Button
                    disabled={savingViewConsent}
                    onClick={() => {
                      setSavingViewConsent(true);
                      const visit = consentVisit.current;
                      void viewConsent
                        .grant(
                          consentEntry,
                          () =>
                            consentVisit.current === visit &&
                            consentDialog.current === consentEntry,
                        )
                        .catch(() =>
                          emitToast("error", t("settings.saveFailed")),
                        )
                        .finally(() => setSavingViewConsent(false));
                    }}
                  >
                    {t("session.viewConsentAllow")}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          )}
          {activePluginView && parsePluginViewMode(viewMode) ? (
            <>
              <div
                className="relative z-1 flex min-h-0 flex-1 flex-col overflow-hidden"
                // Let stacked host notices scroll instead of collapsing the page.
                style={
                  activePluginView.spec.webview
                    ? { minHeight: "20rem", flexShrink: 0 }
                    : undefined
                }
              >
                <PluginViewHost
                  onRetry={reloadPageViews}
                  key={JSON.stringify([session.id, activePluginView.mode])}
                  entry={activePluginView}
                  sessionId={session.id}
                  executing={executing}
                  onStop={handleAbort}
                  awaitingBegin={awaitingBegin}
                  onBegin={onBeginAdventure}
                  liveSession={{
                    sessionId: session.id,
                    renderMessages: (content) => (
                      <div
                        className={
                          content === "story"
                            ? "flex h-[60dvh] min-h-48 flex-col"
                            : "flex max-h-[50dvh] min-h-24 flex-col"
                        }
                      >
                        {renderMessages(content)}
                      </div>
                    ),
                    renderComposer,
                    // The same entry the session menu uses; the dialog below
                    // owns every save decision for this session.
                    openSnapshots,
                  }}
                  sessionBridgeAllowed={viewConsent.isAllowed(activePluginView)}
                  isCurrent={currentView(activePluginView)}
                  onFallback={(reason) => {
                    if (reason) leaveFailedPage();
                    else handleViewModeChange(viewInfo.hostDefault);
                  }}
                  onRevoke={(capability) => {
                    handleViewModeChange(viewInfo.hostDefault);
                    void viewConsent
                      .revoke(activePluginView, capability)
                      .catch(() =>
                        emitToast("error", t("settings.saveFailed")),
                      );
                  }}
                />
              </div>
              {!pageHidesHostComposer(activePluginView.spec) &&
                renderComposer()}
            </>
          ) : stageActive ? (
            <StageView
              routePill={routePill}
              advancing={!!state.advance && state.advance.phase !== "stopped"}
              stoppable={
                executing ||
                (!!state.advance && state.advance.phase !== "stopped")
              }
              onAbort={handleAbort}
              pendingDrafts={pendingDrafts}
              onConfirmDrafts={handleConfirmDrafts}
              onRemoveDraft={removeInteractionDraft}
              recoveryTurnId={recoveryTurnId}
              composerDraft={{ value: inputValue, onChange: setInputValue }}
              composerModes={composerModes}
              panelState={rightPanelState}
              key={session.id}
              session={session}
              world={world}
              messages={messages}
              executing={executing}
              executionError={executionError}
              executionSteps={executionSteps}
              plugins={plugins}
              sessionPlugins={sessionPlugins}
              submittedBlockIds={submittedBlockIds}
              submittedBlockValues={submittedBlockValues}
              onSendMessage={onSendMessage}
              onSubmitBlock={onSubmitBlock}
              onSubmitInteraction={onSubmitInteraction}
              onRetryRuntime={onRetryRuntime}
              onBeginAdventure={onBeginAdventure}
              setupProgress={setupRetry}
              onOpenSettings={settings.openWithKey}
              onViewModeChange={handleViewModeChange}
              immersive={immersive}
              onToggleImmersive={() => setImmersive((v) => !v)}
              messagesEndRef={messagesEndRef}
            />
          ) : (
            <div
              id="session-reading-panel"
              className="ui-story-surface relative z-1 flex min-h-0 flex-1 flex-col"
            >
              {layout.backdrop === "scene" && readingWidth.enabled && (
                <SessionWidthHandle
                  {...readingWidth.handle}
                  label={t("session.resizeReading")}
                  controls="session-reading-panel"
                />
              )}
              <div className="relative isolate flex min-h-0 flex-1 flex-col overflow-hidden">
                <div
                  aria-hidden="true"
                  className="ui-session-theme-plane"
                  {...decorativePart}
                />
                {viewMode === "stage" && !stageReady && (
                  <div className="ui-workspace-content shrink-0 pt-3">
                    <div
                      role="status"
                      data-testid="stage-pending-setup-notice"
                      className="mx-auto flex max-w-4xl items-center gap-2 rounded-(--radius-control) border border-(--rule-color) bg-(--surface-inset)/65 px-3.5 py-2 text-xs text-muted-foreground"
                    >
                      <Info
                        className="h-3.5 w-3.5 shrink-0 text-(--accent-primary)"
                        aria-hidden="true"
                      />
                      <span>{t("session.stagePendingSetup")}</span>
                    </div>
                  </div>
                )}
                {renderMessages()}
              </div>

              {renderComposer()}
            </div>
          )}
        </ResizablePanel>

        {/* Desktop: Right panel */}
        {!isMobile && (
          <>
            <ResizableHandle
              orientation={direction}
              className={isRightCollapsed ? "hidden" : ""}
            />
            <ResizablePanel
              id="right-panel"
              elementRef={rightPanelElement}
              panelRef={rightPanelRef}
              defaultSize={isTablet || immersive ? "0%" : "26%"}
              minSize="320px"
              maxSize="42%"
              collapsible={true}
              collapsedSize="0%"
              onResize={handleRightResize}
              className="ui-rail flex flex-col min-h-0 min-w-0"
            >
              <RightPanel
                panelState={rightPanelState}
                sessionId={session.id}
                world={world}
              />
            </ResizablePanel>
          </>
        )}
      </ResizablePanelGroup>
    </div>
  );
  const modelUses = useMemo(
    () =>
      sessionModelUses(
        sessionPlugins,
        resolvedSlots,
        session.runtimeModelOverrides,
      ),
    [sessionPlugins, resolvedSlots, session.runtimeModelOverrides],
  );
  return (
    <SessionModelUsesContext.Provider value={modelUses}>
      <UnassignedTextModelContext.Provider value={hasUnassignedTextModel}>
        <StoryRevealProvider sessionId={session.id} messages={messages}>
          {content}
        </StoryRevealProvider>
      </UnassignedTextModelContext.Provider>
    </SessionModelUsesContext.Provider>
  );
}
