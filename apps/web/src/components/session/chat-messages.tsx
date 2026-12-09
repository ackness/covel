import {
  buildTurnBranchLookup,
  type TurnNodeBranchInfo,
} from "@/lib/branch-tree.js";
import { branchingSupported } from "@/stores/session-store/branch-projection.js";
import type { SessionActions } from "@/stores/session-store/context.js";
import type { SessionState } from "@/stores/session-store/types.js";
import { ActionableErrorNotice } from "@/components/shared/actionable-error-notice.js";
import type { InteractionSubmitResult } from "@/stores/session-store/types.js";
import { resolveI18nSentinel } from "./execution-runtime-status.js";
import { memo, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, ArrowDown, Loader2, MessageSquare } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useAutoScroll } from "@/hooks/use-auto-scroll.js";
import { useChoiceHotkeys } from "@/hooks/use-choice-hotkeys.js";
import { ChapterBanner } from "./chapter-banner.js";
import type { StreamMessage, ExecutionStep } from "@/stores/session-store.js";
import { useSession } from "@/stores/session-store.js";
import { useSetting } from "@/settings/use-settings.js";
import { useThemeLayout } from "@/theme-system/use-theme-layout.js";
import { SessionCanvasHero } from "./chat-messages/session-canvas-hero.js";
import { ChatMessageRenderer } from "./chat-messages/chat-message-renderer.js";
import { ChatBlockRenderer } from "./chat-messages/chat-block-renderer.js";
import { useImageGeneration } from "./chat-messages/use-image-generation.js";
import { useLoadOlderMessages } from "./chat-messages/use-load-older-messages.js";
import { useMessageGrouping } from "./chat-messages/use-message-grouping.js";
import { OutputDraftMessage } from "./chat-messages/output-draft-message.js";
import {
  readLiveOutputPreference,
  visibleDraftUnits,
} from "@/stores/session-store/output-drafts.js";
import { isPreGameSession } from "@/stores/session-store/selectors.js";
import { isPendingInteractionMessage } from "./game-view/interaction-blocks.js";
import {
  SetupProgressInlineCard,
  type SetupProgressController,
} from "./setup-progress-notice.js";
import type {
  WorldRecord,
  PluginSummary,
  SessionRecord,
  SessionPlugin,
  UISlotEntry,
} from "@/services/api.js";

// ── Types ────────────────────────────────────────────────────────

export interface ChatMessagesProps {
  /** Public live-view regions omit execution detail and separate mandatory waits. */
  content?: "story" | "pending";
  messages: StreamMessage[];
  executionSteps: ExecutionStep[];
  showExecutionTimeline?: boolean;
  recoveryTurnId?: string;
  executionError: string | null;
  executing: boolean;
  session: SessionRecord;
  world: WorldRecord | null;
  plugins: PluginSummary[];
  sessionPlugins: SessionPlugin[];
  submittedBlockIds: ReadonlySet<string>;
  /** Form values keyed by submitted block id — used to repopulate disabled forms. */
  submittedBlockValues: Readonly<Record<string, Record<string, unknown>>>;
  viewMode: "parsed" | "detailed" | "raw" | "stage";
  onSendMessage: (msg: string) => void;
  onSubmitBlock: (blockId: string) => void;
  onSubmitInteraction?: (
    blockId: string,
    turnId: string,
    interactionId: string,
    type: "form" | "choice" | "confirmation",
    values: Record<string, unknown>,
  ) => Promise<InteractionSubmitResult>;
  onRetryRuntime?: (
    runtimeId: string | readonly string[] | undefined,
    sourceTurnId?: string,
  ) => void;
  onBeginAdventure: () => void;
  setupProgress?: SetupProgressController;
  onOpenSettings?: (key: "llm.providers" | "llm.slots") => void;
  messagesEndRef: React.RefObject<HTMLDivElement | null>;
  messageActions?: readonly UISlotEntry[];
  messageBelow?: readonly UISlotEntry[];
}

// ── Component ────────────────────────────────────────────────────

export const ChatMessages = memo(function ChatMessages(
  props: ChatMessagesProps,
) {
  const { state, loadOlderMessages, switchBranch, branchFromNodeWithActions } =
    useSession();
  const tree = branchingSupported() ? state.branchTree : null;
  const branchLookup = useMemo(() => buildTurnBranchLookup(tree), [tree]);
  return (
    <ChatMessagesContent
      {...props}
      olderMessagesCursor={state.olderMessagesCursor}
      outputDrafts={state.outputDrafts}
      dimensions={state.gameState.dimensions}
      loadOlderMessages={loadOlderMessages}
      branchLookup={branchLookup}
      branchSwitching={
        state.branchSwitching || state.pendingBranchEpoch != null
      }
      onSwitchBranch={switchBranch}
      onBranchWithActions={branchFromNodeWithActions}
    />
  );
});

const ChatMessagesContent = memo(function ChatMessagesContent({
  content,
  outputDrafts,
  olderMessagesCursor,
  dimensions,
  loadOlderMessages,
  branchLookup,
  branchSwitching,
  onSwitchBranch,
  onBranchWithActions,
  messages,
  executionSteps,
  showExecutionTimeline,
  recoveryTurnId,
  executionError,
  executing,
  session,
  world,
  plugins,
  sessionPlugins,
  submittedBlockIds,
  submittedBlockValues,
  viewMode,
  onSendMessage,
  onSubmitBlock,
  onSubmitInteraction,
  onRetryRuntime,
  onBeginAdventure,
  setupProgress,
  onOpenSettings,
  messagesEndRef,
  messageActions,
  messageBelow,
}: ChatMessagesProps & {
  outputDrafts: SessionState["outputDrafts"];
  olderMessagesCursor: SessionState["olderMessagesCursor"];
  dimensions: SessionState["gameState"]["dimensions"];
  loadOlderMessages: () => Promise<void>;
  branchLookup: ReadonlyMap<string, TurnNodeBranchInfo>;
  branchSwitching: boolean;
  onSwitchBranch: SessionActions["switchBranch"];
  onBranchWithActions: SessionActions["branchFromNodeWithActions"];
}) {
  const { t } = useTranslation();
  const [expandUpdates] = useSetting<boolean>("ui.expandTurnUpdates");
  const [liveOutput] = useSetting<string>("ui.liveOutput");
  const preference = readLiveOutputPreference(liveOutput);
  const { turnNotes, backdrop } = useThemeLayout();
  const sessionId = session.id;
  // Sticky-bottom auto-scroll. Follows new messages only while the user is
  // pinned to the bottom; surfaces a "jump to latest" button after they
  // scroll up. Keep the native scroll element in state because auto-scroll,
  // older-message observation, and prepend compensation all share it.
  const [viewportEl, setViewportEl] = useState<HTMLElement | null>(null);
  // Growing drafts follow the bottom like new messages do.
  const draftSize = outputDrafts.reduce(
    (size, draft) =>
      size +
      draft.units.length +
      (draft.partial?.text.length ?? 0) +
      Number(draft.revising),
    0,
  );
  const { scrollRef, showJumpButton, jumpToBottom } = useAutoScroll(
    `${messages.length}:${draftSize}`,
  );
  const setScrollViewport = useCallback(
    (node: HTMLDivElement | null) => {
      setViewportEl(node);
      scrollRef(node);
    },
    [scrollRef],
  );

  // Cursor-paginated upward scrollback: prefetch when the top sentinel enters
  // view, then compensate scrollTop by scrollHeight delta so the view does not jump.
  const { topSentinelRef, loadingOlder, loadFailed, retry } =
    useLoadOlderMessages({
      viewportEl,
      hasOlder: content !== "pending" && olderMessagesCursor != null,
      firstMessageId: messages[0]?.id,
      onLoadOlder: loadOlderMessages,
    });
  useChoiceHotkeys(viewportEl, !executing);
  const isPreGame = isPreGameSession(session);
  const isPlaying = session.status === "active" && session.phase === "playing";
  const isEnded = session.status === "ended";

  const { isImageGenActive, generatingImage, handleGenerateImage } =
    useImageGeneration({ sessionPlugins, sessionId, t });

  const onGenerateImage = useCallback(() => {
    void handleGenerateImage();
  }, [handleGenerateImage]);

  // Precompute the index of the last user message once (O(n)). An interactive
  // block is "locked" iff a later user message exists, i.e. its index is below
  // the last user index — an O(1) check that replaces the previous per-block
  // O(n) scan (which made block rendering O(n²) across the whole list).
  const lastUserMsgIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === "user") return i;
    }
    return -1;
  }, [messages]);

  // ChatMessages accepts "stage" only so GameViewHeader's viewMode type-checks
  // when passed through (game-view swaps ChatMessages out entirely in stage
  // mode); the per-message renderers below only know parsed/detailed/raw.
  const renderViewMode = content || viewMode === "stage" ? "parsed" : viewMode;

  const primaryUserByTurn = useMemo(() => {
    const primary = new Map<string, string>();
    for (const message of messages) {
      if (
        message.role === "user" &&
        message.turnId &&
        !primary.has(message.turnId)
      )
        primary.set(message.turnId, message.id);
    }
    return primary;
  }, [messages]);

  const renderMessage = useCallback(
    (msg: StreamMessage, index: number) => {
      if (msg.block) {
        return (
          <ChatBlockRenderer
            key={msg.id}
            msg={msg}
            index={index}
            viewMode={renderViewMode}
            plugins={plugins}
            lastUserMsgIndex={lastUserMsgIndex}
            sessionId={sessionId}
            executing={executing}
            submittedBlockIds={submittedBlockIds}
            submittedBlockValues={submittedBlockValues}
            onSendMessage={onSendMessage}
            onSubmitBlock={onSubmitBlock}
            onSubmitInteraction={onSubmitInteraction}
            t={t}
          />
        );
      }
      const info =
        msg.role === "user" &&
        msg.turnId &&
        renderViewMode !== "raw" &&
        primaryUserByTurn.get(msg.turnId) === msg.id
          ? branchLookup.get(msg.turnId)
          : undefined;
      return (
        <ChatMessageRenderer
          key={msg.id}
          msg={msg}
          viewMode={renderViewMode}
          isImageGenActive={isImageGenActive}
          sessionId={sessionId}
          executing={executing}
          generatingImage={generatingImage}
          onGenerateImage={onGenerateImage}
          t={t}
          messageActions={messageActions}
          messageBelow={messageBelow}
          branchControls={
            info
              ? {
                  info,
                  disabled: executing || branchSwitching,
                  onSwitch: onSwitchBranch,
                  onBranch: onBranchWithActions,
                }
              : undefined
          }
        />
      );
    },
    [
      renderViewMode,
      primaryUserByTurn,
      branchLookup,
      branchSwitching,
      onSwitchBranch,
      onBranchWithActions,
      plugins,
      lastUserMsgIndex,
      sessionId,
      executing,
      submittedBlockIds,
      submittedBlockValues,
      onSendMessage,
      onSubmitBlock,
      onSubmitInteraction,
      isImageGenActive,
      generatingImage,
      onGenerateImage,
      t,
      messageActions,
      messageBelow,
    ],
  );

  const renderPublicMessage = (msg: StreamMessage, index: number) => {
    if (
      msg.role === "system" ||
      (msg.role !== "user" &&
        msg.kind &&
        !["story", "plugin-message", "plugin"].includes(msg.kind))
    )
      return null;
    if (
      msg.block &&
      ![
        "plugin_message",
        "ui.render",
        "interactive_form",
        "interactive_choice",
        "interactive_confirmation",
        "form",
        "choice",
        "confirmation",
        "notification",
      ].includes(String(msg.block.type))
    )
      return null;
    const pending = isPendingInteractionMessage(
      msg,
      messages,
      submittedBlockIds,
    );
    if (content === "pending")
      return pending ? renderMessage(msg, index) : null;
    // Only public parsed content. Message-only grouping below omits reasoning,
    // execution details and asset administration while preserving turn rows.
    if (pending) return null;
    if (
      !msg.block &&
      msg.role !== "user" &&
      msg.kind !== "story" &&
      msg.kind !== "plugin-message"
    )
      return null;
    return renderMessage(msg, index);
  };

  const renderDrafts = (
    turnId: string,
    sourceOf: (turnId: string) => string | undefined,
  ) => {
    if (preference === "committed") return null;
    const drafts = outputDrafts.filter(
      (draft) =>
        sourceOf(draft.turnId) === turnId &&
        (draft.revising || visibleDraftUnits(draft, preference)),
    );
    if (drafts.length === 0) return null;
    return drafts.map((draft) => (
      <OutputDraftMessage
        key={draft.runtimeId}
        draft={draft}
        preference={preference}
        sessionId={sessionId}
        viewMode={renderViewMode}
        t={t}
      />
    ));
  };

  const publicRows = useMessageGrouping({
    recoveryTurnId,
    messages,
    executionSteps,
    showExecutionTimeline,
    executing,
    plugins,
    onRetryRuntime,
    renderMessage: content ? renderPublicMessage : renderMessage,
    messagesOnly: Boolean(content),
    foldUpdates: viewMode === "parsed",
    expandUpdates: expandUpdates === true,
    expandLatestUpdates: turnNotes === "inline",
    ...(content === "pending" ? {} : { renderDrafts }),
  });

  return (
    <>
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={setScrollViewport}
          data-testid="chat-scroll-viewport"
          className="ui-workspace-content min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          <div
            role="log"
            aria-live="polite"
            className="ui-session-column mx-auto flex w-full flex-col gap-(--ui-gap-section) py-(--ui-gap-section)"
          >
            {/* Zero-height top sentinel inside the scroll container to trigger cursor
                pagination without distorting scrollHeight compensation. */}
            <div ref={topSentinelRef} aria-hidden="true" />

            {/* Only above the true first message, not above a loaded page. */}
            {backdrop === "banner" &&
              content !== "pending" &&
              messages.length > 0 &&
              olderMessagesCursor == null && (
                <ChapterBanner world={world} locale={session.locale} />
              )}

            {content === "pending" && publicRows.length === 0 && (
              <p role="status" className="text-sm text-muted-foreground">
                {t("session.noPendingInteractions")}
              </p>
            )}

            {!content &&
              messages.length === 0 &&
              !executing &&
              !(setupProgress?.progress && setupProgress.settled) &&
              (isPreGame ? (
                <SessionCanvasHero
                  dimensions={dimensions}
                  world={world}
                  locale={session.locale}
                  onBegin={onBeginAdventure}
                  beginLabel={t("session.beginAdventure")}
                  hintLabel={t("session.beginAdventureHint")}
                />
              ) : (
                <div className="flex flex-col items-center justify-center py-20 text-center space-y-6">
                  <MessageSquare className="w-8 h-8 text-muted-foreground/50" />
                  <p className="text-sm text-muted-foreground">
                    {isPlaying && t("session.emptyPlaying")}
                    {isEnded && t("session.emptyEnded")}
                  </p>
                </div>
              ))}

            {/* Render messages with per-turn execution timelines inline */}
            {publicRows}

            {content !== "pending" && setupProgress && onOpenSettings && (
              <SetupProgressInlineCard
                controller={setupProgress}
                onOpenSettings={onOpenSettings}
              />
            )}

            {content !== "pending" &&
              executionError &&
              (() => {
                const resolved = resolveI18nSentinel(executionError, t);
                return (
                  <div
                    role="alert"
                    className="flex items-start gap-2 border border-destructive/50 bg-destructive/5 p-4 text-sm"
                  >
                    <AlertCircle className="w-4 h-4 text-destructive shrink-0 mt-0.5" />
                    <div>
                      <p className="font-medium text-destructive">
                        {t("common.error", "Something went wrong")}
                      </p>
                      {resolved !== executionError ? (
                        <p className="text-destructive">{resolved}</p>
                      ) : (
                        <ActionableErrorNotice
                          error={executionError}
                          layout="panel"
                        />
                      )}
                    </div>
                  </div>
                );
              })()}

            <div ref={messagesEndRef} />
          </div>
        </div>
        {/* Floating indicator positioned outside scroll flow so toggling it does
            not alter scrollHeight compensation calculations. */}
        {loadingOlder && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none absolute top-2 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-background/90 px-3 py-1 text-xs text-muted-foreground shadow-sm"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("session.loadingOlder", "Loading earlier messages…")}
          </div>
        )}
        {loadFailed && !loadingOlder && (
          <div
            role="alert"
            className="absolute top-2 left-1/2 z-10 flex -translate-x-1/2 items-center gap-2 rounded-full bg-background/90 px-3 py-1 text-xs text-destructive shadow-sm"
          >
            <AlertCircle className="h-3.5 w-3.5" />
            {t("session.loadOlderFailed", "Could not load earlier messages.")}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2"
              onClick={retry}
            >
              {t("session.retry", "Retry")}
            </Button>
          </div>
        )}
        {showJumpButton && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={jumpToBottom}
            aria-label={t("session.jumpToLatest", "Jump to latest")}
            className="absolute right-4 bottom-3 z-10 h-8 gap-1.5 rounded-full border border-border/70 bg-background/90 px-3 shadow-md backdrop-blur-md hover:border-(--accent-primary)/50"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            {t("session.jumpToLatest", "Jump to latest")}
          </Button>
        )}
      </div>
    </>
  );
});
