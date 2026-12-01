import {
  PlayerTurnBranchControls,
  type PlayerTurnBranchControlsProps,
} from "./player-turn-branch-controls.js";
import { projectStoryOperationFailures } from "@covel/shared";
import { StoryOperationFailureNotice } from "./story-operation-failure-notice.js";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ImageIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import type { UISlotEntry } from "@/services/api.js";
import type { StreamMessage } from "@/stores/session-store.js";
import { PlayerMessageLabel } from "./player-message-label.js";
import {
  NarrativeMessageBody,
  SystemMessageLine,
} from "./message-primitives.js";
import { StoryMessageBody } from "./story-segments-body.js";
import {
  MessageActionButtons,
  MessageBelowMounts,
} from "./message-micro-mounts.js";

export interface ChatMessageRendererProps {
  readonly msg: StreamMessage;
  readonly viewMode: "parsed" | "detailed" | "raw";
  readonly isImageGenActive: boolean;
  readonly sessionId: string | undefined;
  readonly executing: boolean;
  readonly generatingImage: boolean;
  readonly onGenerateImage: () => void;
  readonly t: TFunction;
  readonly messageActions?: readonly UISlotEntry[];
  readonly messageBelow?: readonly UISlotEntry[];
  readonly branchControls?: Omit<PlayerTurnBranchControlsProps, "message">;
}

/**
 * Renders a single non-block message.
 *
 * Visibility rules per view mode:
 *   parsed   — user/narrative/plugin-inline only. System + debug kinds hidden.
 *   detailed — everything parsed shows, PLUS system messages as compact
 *              one-liners. Raw JSON / internal LLM trace stays hidden.
 *   raw      — show every message as JSON for inspection.
 */
export const ChatMessageRenderer = memo(function ChatMessageRenderer({
  msg,
  viewMode,
  isImageGenActive,
  sessionId,
  executing,
  generatingImage,
  onGenerateImage,
  t,
  messageActions,
  messageBelow,
  branchControls,
}: ChatMessageRendererProps) {
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  // Raw mode: show everything as JSON, no filtering
  if (viewMode === "raw") {
    return (
      <div className="flex flex-col gap-1.5">
        <span className="text-xs text-muted-foreground uppercase tracking-wider font-semibold">
          {msg.role}
          {msg.kind && (
            <span className="ml-1.5 text-[10px] font-mono opacity-60">
              [{msg.kind}]
            </span>
          )}
          {msg.runtimeId && (
            <span className="ml-1.5 text-[10px] font-mono opacity-60">
              {msg.runtimeId}
            </span>
          )}
          {msg.turnId && (
            <span className="ml-2 font-mono text-[10px]">{msg.turnId}</span>
          )}
        </span>
        <div className="border border-border p-4 bg-muted/10 text-xs font-mono text-muted-foreground whitespace-pre-wrap break-all max-w-[90%] md:max-w-[85%]">
          {JSON.stringify(
            {
              role: msg.role,
              kind: msg.kind,
              runtimeId: msg.runtimeId,
              content: msg.content,
              turnId: msg.turnId,
              segments: msg.segments,
              ...projectStoryOperationFailures(msg),
            },
            null,
            2,
          )}
        </div>
      </div>
    );
  }

  // System messages — hidden in parsed mode; compact line in detailed mode.
  if (msg.role === "system") {
    if (viewMode !== "detailed") return null;
    return <SystemMessageLine msg={msg} />;
  }
  // Non-story assistant kinds (plugin debug traces, intermediate runtime
  // chatter) stay hidden in parsed mode — the player only wants narrative.
  // Detailed mode surfaces them with a runtime badge so the author can see
  // which runtime emitted what without leaving the chat surface.
  const isAssistant = msg.role === "assistant";
  const isHiddenAssistantKind =
    isAssistant &&
    msg.kind &&
    msg.kind !== "story" &&
    msg.kind !== "plugin-message";
  if (isHiddenAssistantKind && viewMode !== "detailed") return null;

  const isUser = msg.role === "user";
  const showImageButton =
    !isUser &&
    isImageGenActive &&
    msg.kind === "story" &&
    msg.content &&
    sessionId;
  // Detailed view affordance: show the runtime/plugin source above each
  // assistant message so the author knows which runtime produced it. Hidden
  // in parsed mode to keep the narrative immersive.
  const showSourceBadge =
    viewMode === "detailed" && isAssistant && (msg.runtimeId || msg.kind);

  return (
    <div
      data-role={isUser ? "user" : "assistant"}
      className={`ui-message-row flex flex-col gap-1.5 w-full ${isUser ? "group/player items-end" : "items-start"}`}
    >
      {showSourceBadge && (
        <span className="text-[10px] font-mono text-muted-foreground/70 uppercase tracking-wider">
          {msg.runtimeId ?? t("session.assistant", "Assistant")}
          {msg.kind && msg.kind !== "story" && (
            <span className="ml-1.5 opacity-60">· {msg.kind}</span>
          )}
        </span>
      )}
      <span
        className={`ui-message-role ui-eyebrow text-xs ${isUser ? "text-primary" : "text-muted-foreground"}`}
      >
        {isUser ? (
          <PlayerMessageLabel actions={msg.actions} />
        ) : (
          t("session.assistant", "Assistant")
        )}
        {/* Author-facing detail, same gate as the source badge above: a raw
            turn UUID means nothing to a player and eats a full line on a
            phone. */}
        {msg.turnId && viewMode !== "parsed" && (
          <span className="ml-2 font-mono text-[10px]">
            {isUser ? `· ${msg.turnId}` : msg.turnId}
          </span>
        )}
      </span>

      {/* Committed segments may use declarative plugin templates. */}
      {isAssistant && msg.kind === "story" && msg.segments?.length ? (
        <StoryMessageBody message={msg} sessionId={sessionId} />
      ) : (
        <NarrativeMessageBody
          themeSessionId={
            isAssistant && msg.kind === "story" ? sessionId : undefined
          }
          isUser={isUser}
          isHiddenAssistantKind={Boolean(isHiddenAssistantKind)}
          content={msg.content}
        />
      )}

      <StoryOperationFailureNotice message={msg} />
      {isUser && branchControls && (
        <PlayerTurnBranchControls
          key={branchControls.info.node.id}
          {...branchControls}
          message={msg}
        />
      )}

      {(showImageButton || (messageActions && messageActions.length > 0)) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {showImageButton && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[10px] text-muted-foreground hover:text-foreground gap-1 ui-eyebrow"
              disabled={executing || generatingImage}
              onClick={onGenerateImage}
              title={t("coreImage.generateButton")}
            >
              <ImageIcon
                className={`h-3 w-3 ${generatingImage ? "animate-pulse" : ""}`}
              />
              {generatingImage
                ? t("session.stateStreaming")
                : t("coreImage.generateButton")}
            </Button>
          )}
          {messageActions && messageActions.length > 0 && (
            <MessageActionButtons
              msg={msg}
              sessionId={sessionId}
              entries={messageActions}
              executing={executing}
              locale={locale}
              t={t}
            />
          )}
        </div>
      )}

      {messageBelow && messageBelow.length > 0 && (
        <MessageBelowMounts msg={msg} entries={messageBelow} />
      )}
    </div>
  );
});
