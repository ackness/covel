import { Loader2, Send, Square } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { SessionSlashCommand } from "@covel/shared";
import type { SessionRecord, UISlotEntry } from "@/services/api.js";
import { ComposerActionButtons } from "./composer-action-buttons.js";
import { resolveDisplayText } from "@/lib/i18n-text.js";
import { slashCommandUsage } from "./slash-command.js";
import type { CommandFeedback } from "./use-game-view-composer.js";
import type { ComposerModes } from "./use-composer-modes.js";
import { ComposerFields } from "./composer-fields.js";
import { ComposerModeBar } from "./composer-mode-bar.js";
import { useNoticeAnchor } from "@/components/ui/notice-host.js";
import {
  executionTone,
  type ExecutionPresentation,
} from "../execution-presentation.js";

interface MessageComposerProps {
  t: TFunction;
  session: SessionRecord;
  executing: boolean;
  executionState?: ExecutionPresentation;
  recoveryNoticeVisible?: boolean;
  inputValue: string;
  composerBlocked: boolean;
  composerDisabled: boolean;
  /** The "begin adventure" hero is still waiting to be clicked. */
  awaitingBegin: boolean;
  onInputValueChange: (value: string) => void;
  onSubmit: () => void;
  onAbort?: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
  commandMatches?: readonly SessionSlashCommand[];
  commandMenuOpen?: boolean;
  selectedCommandIndex?: number;
  commandExecuting?: boolean;
  commandFeedback?: CommandFeedback | null;
  pendingDraftCount?: number;
  onCommandSelect?: (command: SessionSlashCommand) => void;
  /** The seat's modes, fields and character switcher; plain text without it. */
  composerModes?: ComposerModes;
  /** Whether the send button is on; derived from the text and mode if omitted. */
  canSubmit?: boolean;
  /** Session-scoped composer toolbar buttons (`contributes.ui.composerAction`). */
  composerActions?: readonly UISlotEntry[];
}

export function MessageComposer({
  t,
  session,
  executing,
  executionState,
  recoveryNoticeVisible = false,
  inputValue,
  composerBlocked,
  composerDisabled,
  awaitingBegin,
  onInputValueChange,
  onSubmit,
  onAbort,
  onKeyDown,
  commandMatches = [],
  commandMenuOpen = false,
  selectedCommandIndex = 0,
  commandExecuting = false,
  commandFeedback,
  pendingDraftCount = 0,
  onCommandSelect,
  composerModes,
  canSubmit,
  composerActions = [],
}: MessageComposerProps) {
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const selectedCommandRef = useRef<HTMLButtonElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  useNoticeAnchor(composerRef, "bottom");
  const isPlaying = session.status === "active" && session.phase === "playing";
  const isEnded = session.status === "ended";
  const mode = composerModes?.mode;
  // A mode that takes no text (an advance) is one button, not an input.
  const textless = mode?.text === "none";
  const sendEnabled =
    canSubmit ??
    !(
      composerDisabled ||
      commandExecuting ||
      (!inputValue.trim() && (executing || pendingDraftCount === 0))
    );
  // Steering takes text only, so another mode waits for the turn to end;
  // a slash command is not steering and leaves the send on.
  const waitsForTurn =
    executing && mode !== undefined && mode.kind !== "say" && !sendEnabled;

  useEffect(() => {
    if (!commandMenuOpen) return;
    selectedCommandRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [commandMenuOpen, selectedCommandIndex]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) {
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [inputValue, awaitingBegin, textless]);

  return (
    // `data-executing` / `data-blocked` are orthogonal: a turn can be running
    // (composer still usable — submitting steers it) while nothing blocks it.
    // E2E reads both instead of inferring turn state from `input:disabled`.
    <div
      ref={composerRef}
      data-testid="game-composer"
      data-executing={executing}
      data-blocked={composerBlocked}
      className={`ui-composer ui-workspace-content shrink-0 border-t border-(--rule-color) bg-(--surface-page) ${
        awaitingBegin ? "py-2 opacity-75" : "py-(--ui-gap-group)"
      }`}
    >
      {isEnded ? (
        <p className="ui-empty-copy mx-auto text-center text-sm">
          {t("session.ended", "This game has ended.")}
        </p>
      ) : (
        <div className="ui-composer-frame relative mx-auto">
          {commandMenuOpen && (
            <div
              id="game-composer-command-list"
              role="listbox"
              aria-label={t("session.commandMenu", "Available commands")}
              className="absolute inset-x-0 bottom-full z-30 mb-2 overflow-hidden rounded-(--radius-control) border border-(--rule-color) bg-(--surface-page) shadow-xl"
            >
              {commandMatches.length > 0 ? (
                <div className="max-h-72 overflow-y-auto p-1.5">
                  {commandMatches.map((command, index) => {
                    const selected = index === selectedCommandIndex;
                    return (
                      <button
                        id={`game-composer-command-${index}`}
                        key={command.id}
                        ref={selected ? selectedCommandRef : undefined}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          onCommandSelect?.(command);
                        }}
                        className={`flex w-full items-start gap-3 rounded-sm px-3 py-2 text-left transition-colors ${
                          selected
                            ? "bg-[color-mix(in_oklab,var(--accent-primary)_12%,transparent)] text-foreground"
                            : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
                        }`}
                      >
                        <code className="mt-0.5 shrink-0 text-xs font-semibold text-(--accent-primary)">
                          /{command.name}
                        </code>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs">
                            {resolveDisplayText(command.description)}
                          </span>
                          <span className="ui-meta mt-0.5 block truncate text-[11px] text-muted-foreground/70">
                            {slashCommandUsage(command)} ·{" "}
                            {resolveDisplayText(command.sourceLabel) ||
                              command.pluginId}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p
                  aria-live="polite"
                  className="px-3 py-3 text-xs text-muted-foreground"
                >
                  {t(
                    "session.commandNoMatch",
                    "No matching command. Enter sends it as a normal message.",
                  )}
                </p>
              )}
              {commandMatches[selectedCommandIndex] && (
                <div className="border-t border-(--rule-color) px-3 py-2 ui-meta text-[9px] text-muted-foreground/70">
                  <kbd className="ui-tag px-1 py-0">↑↓</kbd>{" "}
                  {t("session.commandNavigate", "navigate")} ·{" "}
                  <kbd className="ui-tag px-1 py-0">Tab</kbd>{" "}
                  {t("session.commandComplete", "complete")} ·{" "}
                  <kbd className="ui-tag px-1 py-0">Esc</kbd>{" "}
                  {t("session.commandDismiss", "dismiss")}
                </div>
              )}
            </div>
          )}
          {composerModes && (
            <>
              <ComposerModeBar
                t={t}
                composerModes={composerModes}
                executing={executing}
              />
              <ComposerFields composerModes={composerModes} />
            </>
          )}
          {composerActions.length > 0 && (
            <ComposerActionButtons
              sessionId={session.id}
              entries={composerActions}
              disabled={composerDisabled || commandExecuting}
              locale={locale}
              t={t}
            />
          )}
          <div className="ui-composer-input">
            {textless && mode ? (
              <span
                data-testid="game-composer-input"
                className="ui-composer-field truncate text-muted-foreground"
              >
                {mode.placeholder ?? mode.label}
              </span>
            ) : (
              <textarea
                ref={textareaRef}
                rows={1}
                data-testid="game-composer-input"
                value={inputValue}
                onChange={(e) => onInputValueChange(e.target.value)}
                onKeyDown={onKeyDown}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={commandMenuOpen}
                aria-controls={
                  commandMenuOpen ? "game-composer-command-list" : undefined
                }
                aria-activedescendant={
                  commandMenuOpen && commandMatches[selectedCommandIndex]
                    ? `game-composer-command-${selectedCommandIndex}`
                    : undefined
                }
                aria-label={t(
                  "session.inputAriaLabel",
                  "Story input — press Enter to send",
                )}
                placeholder={
                  composerBlocked
                    ? t("session.composerBlockedPlaceholder")
                    : awaitingBegin
                      ? t("session.composerAwaitingBeginPlaceholder")
                      : executing
                        ? t("session.steerPlaceholder", "Interject mid-turn...")
                        : mode?.placeholder
                          ? mode.placeholder
                          : isPlaying
                            ? t(
                                "session.inputPlaceholder",
                                "Enter action or command...",
                              )
                            : t(
                                "session.inputPlaceholderAny",
                                "Send a message...",
                              )
                }
                disabled={composerDisabled || commandExecuting}
                className={`ui-composer-field max-h-40 resize-none overflow-y-auto border-0 bg-transparent outline-none disabled:opacity-50 ${
                  awaitingBegin ? "py-1.5 text-xs" : ""
                }`}
              />
            )}
            {executing && onAbort && (
              <button
                type="button"
                onClick={onAbort}
                aria-label={t("session.abortTurn", "Stop the current turn")}
                title={t("session.abortTurn", "Stop the current turn")}
                className="ui-composer-abort"
              >
                <Square className="w-3 h-3 animate-pulse" />
              </button>
            )}
            <button
              type="button"
              onClick={onSubmit}
              disabled={composerDisabled || commandExecuting || !sendEnabled}
              aria-label={
                waitsForTurn
                  ? t(
                      "session.composerModeAfterTurn",
                      "Available after this turn",
                    )
                  : executing
                    ? t("session.steerSend", "interject")
                    : textless && mode
                      ? mode.label
                      : t("session.inputKbdHint", "to send")
              }
              className="ui-composer-submit disabled:cursor-not-allowed disabled:opacity-30"
            >
              {commandExecuting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Send className="size-4" />
              )}
            </button>
          </div>
          {commandFeedback ? (
            <p
              role={commandFeedback.tone === "error" ? "alert" : "status"}
              className={`ui-meta px-1 mt-1.5 text-xs ${
                commandFeedback.tone === "error"
                  ? "text-destructive"
                  : "text-(--accent-primary)"
              }`}
            >
              {commandFeedback.message}
            </p>
          ) : waitsForTurn ? (
            <p
              role="status"
              className="ui-meta text-xs text-muted-foreground/80 px-1 mt-1.5"
            >
              {t("session.composerModeAfterTurn", "Available after this turn")}
            </p>
          ) : executionState &&
            !["idle", "completed"].includes(executionState) &&
            !(
              recoveryNoticeVisible &&
              ["failed", "interrupted"].includes(executionState)
            ) &&
            (session.phase !== "setup" ||
              ["generating", "updating"].includes(executionState)) ? (
            <p
              role="status"
              aria-live="polite"
              className={`px-1 mt-1.5 text-xs ${executionTone(executionState)}`}
            >
              {t(
                session.phase === "setup"
                  ? "session.setupRunning"
                  : `session.executionState.${executionState}`,
              )}
            </p>
          ) : composerBlocked ? (
            <p className="ui-meta text-xs text-muted-foreground/80 px-1 mt-1.5">
              {t("session.composerBlockedHint")}
            </p>
          ) : awaitingBegin ? null : (
            <div className="ui-meta mt-1.5 hidden select-none items-center justify-end gap-1.5 pr-1 text-xs text-muted-foreground md:flex">
              <kbd className="ui-tag px-1.5 py-0">{"\u23CE"}</kbd>
              <span>{t("session.inputKbdHint", "to send")}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
