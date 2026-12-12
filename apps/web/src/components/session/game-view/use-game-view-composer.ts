import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import {
  parseSlashCommandInvocation,
  type SessionSlashCommand,
} from "@covel/shared";
import { useSession, type StreamMessage } from "@/stores/session-store.js";
import { isPreGameSession } from "@/stores/session-store/selectors.js";
import type { SessionRecord } from "@/services/api.js";
import {
  getPluginRpcFailureMessage,
  postPluginRpcWithApproval,
} from "../plugin-rpc-ui.js";
import { requestConfirm } from "@/lib/confirm-channel.js";
import { resolveDisplayText } from "@/lib/i18n-text.js";
import { isPendingInteractionMessage } from "./interaction-blocks.js";
import { isImeComposing } from "@/lib/ime-composition.js";
import { useComposerModes, type ComposerDraft } from "./use-composer-modes.js";
import {
  commandAcceptsTypedName,
  completeSlashCommand,
  matchSlashCommands,
  readSlashCommandQuery,
} from "./slash-command.js";

export interface CommandFeedback {
  readonly tone: "info" | "error";
  readonly message: string;
}

interface CommandClientAction {
  readonly type: string;
  readonly pluginId?: string;
  readonly panelId?: string;
}

interface UseGameViewComposerArgs {
  messages: StreamMessage[];
  submittedBlockIds: ReadonlySet<string>;
  executing: boolean;
  session: SessionRecord;
  onSendMessage: (content: string) => boolean;
  commands?: readonly SessionSlashCommand[];
  /** False while the session's command directory has not been read yet. */
  commandsLoaded?: boolean;
  onCommandClientAction?: (action: CommandClientAction) => void;
}

export function useGameViewComposer({
  messages,
  submittedBlockIds,
  executing,
  session,
  onSendMessage,
  commands = [],
  commandsLoaded = true,
  onCommandClientAction,
}: UseGameViewComposerArgs) {
  const { t, i18n } = useTranslation();
  const [inputValue, setInputValue] = useState("");
  const [commandQueued, setCommandQueued] = useState(false);
  const [commandMenuDismissed, setCommandMenuDismissed] = useState(false);
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(0);
  const [commandExecuting, setCommandExecuting] = useState(false);
  const [commandFeedback, setCommandFeedback] =
    useState<CommandFeedback | null>(null);

  const {
    state: sessionState,
    clearInteractionDrafts,
    clearRestoredInput,
    removeInteractionDraft,
    submitBlock,
    resumeSuspension,
    cancelSuspension,
    steerMessage,
    abortActiveTurn,
    loadSessionPlugins,
  } = useSession();

  const modes = useComposerModes({ session, executing, onSendMessage });
  const { restore, editedDraft, mode } = modes;
  // A stopped action and the next draft can have different recipients. Keep
  // their text, fields and queued selections together when switching drafts.
  type Draft = ComposerDraft & { content: string };
  const [savedDrafts, setSavedDrafts] = useState<Draft[]>([]);
  const saved = savedDrafts.find((draft) =>
    modes.modes.some((candidate) => candidate.kind === draft.kind),
  );
  const switchDraft = useCallback(() => {
    if (!saved) return;
    const remaining = savedDrafts.filter((draft) => draft !== saved);
    if (editedDraft || inputValue) {
      remaining.push({ kind: mode.kind, ...editedDraft, content: inputValue });
    }
    setSavedDrafts(remaining);
    setInputValue(saved.content);
    restore(saved);
  }, [saved, savedDrafts, editedDraft, inputValue, mode.kind, restore]);
  const composerModes = useMemo(
    () => (saved ? { ...modes, switchDraft } : modes),
    [modes, saved, switchDraft],
  );

  const restoredRequest = useRef<string | null>(null);
  const restoredInput = sessionState.restoredInput;
  useEffect(() => {
    if (!restoredInput || restoredRequest.current === restoredInput.requestId)
      return;
    restoredRequest.current = restoredInput.requestId;
    const kind = restoredInput.kind ?? "say";
    const plainText = kind === "say" && mode.kind === "say";
    if (editedDraft || (inputValue && !plainText)) {
      setSavedDrafts((previous) => [...previous, { ...restoredInput, kind }]);
    } else {
      setInputValue((current) =>
        current
          ? `${restoredInput.content}\n${current}`
          : restoredInput.content,
      );
      restore(restoredInput);
    }
    clearRestoredInput(restoredInput.requestId);
  }, [
    restoredInput,
    clearRestoredInput,
    restore,
    editedDraft,
    inputValue,
    mode.kind,
  ]);

  const commandQuery = useMemo(
    () => readSlashCommandQuery(inputValue),
    [inputValue],
  );
  const commandMatches = useMemo(
    () => matchSlashCommands(commands, inputValue).slice(0, 8),
    [commands, inputValue],
  );
  const commandMenuOpen =
    commandQuery !== null && !commandMenuDismissed && !commandExecuting;
  const selectedCommand = commandMatches[selectedCommandIndex];

  useEffect(() => {
    setSelectedCommandIndex(0);
  }, [commandQuery?.name, commandQuery?.hasArguments, commands]);

  const handleInputValueChange = useCallback((value: string) => {
    setInputValue(value);
    setCommandMenuDismissed(false);
    setCommandFeedback(null);
    setCommandQueued(false);
  }, []);

  const autoAdvancing =
    !!sessionState.advance && sessionState.advance.phase !== "stopped";
  const steering = executing && !autoAdvancing;
  const pendingDrafts = sessionState.pendingInteractionDrafts;
  const suspensions = sessionState.suspensions;
  const hasActiveInteractionBlock = useMemo(
    () =>
      messages.some((msg) =>
        isPendingInteractionMessage(msg, messages, submittedBlockIds),
      ),
    [messages, submittedBlockIds],
  );
  // Only a must-answer block (form / choice) locks the composer. Queued
  // suggestion drafts don't: the player can keep typing, and submitting sends
  // the selections and the typed line together as one turn.
  const composerBlocked = hasActiveInteractionBlock;
  /**
   * The "begin adventure" hero is still on screen. Its render condition is
   * mirrored here on purpose — sending a message in this state would open a
   * turn before any setup runtime has run, so the narrator would be answering
   * in a world with no character and no opening scene.
   */
  const awaitingBegin =
    isPreGameSession(session) && messages.length === 0 && !executing;
  // While a turn is executing the composer stays usable — submitting
  // steers the in-flight turn instead of starting a new one.
  const composerDisabled =
    sessionState.branchSwitching ||
    sessionState.pendingBranchEpoch != null ||
    composerBlocked ||
    awaitingBegin ||
    session.status === "ended" ||
    !composerModes.ready;

  /**
   * Send the queued selections, and the typed line with them, as one
   * submission. False when nothing was sent (nothing to send, or a required
   * field of the selected mode is empty); the queue is then kept.
   */
  const commitDrafts = useCallback(
    (extraText?: string): boolean => {
      if (pendingDrafts.length === 0) return false;
      const draftText = pendingDrafts
        .map((d) => String(d.values?.text ?? d.label ?? "").trim())
        .filter(Boolean)
        .join("\n");
      if (!composerModes.submit(extraText ?? "", draftText || undefined)) {
        if (!draftText && !extraText) clearInteractionDrafts();
        return false;
      }
      // Stamp each source block with the player's selection so the disabled
      // re-render can show what was chosen. Generic across plugin types: any
      // draft that names a sourceBlockId participates without per-plugin code.
      const bySource = new Map<string, typeof pendingDrafts>();
      for (const draft of pendingDrafts) {
        if (!draft.sourceBlockId) continue;
        const list = bySource.get(draft.sourceBlockId) ?? [];
        list.push(draft);
        bySource.set(draft.sourceBlockId, list);
      }
      for (const [blockId, drafts] of bySource) {
        const items = drafts.map((d) => ({
          type: d.type,
          label: d.label,
          values: d.values,
          interactionId: d.interactionId,
          selectionGroup: d.selectionGroup,
        }));
        const labelSummary = drafts
          .map((d) => d.label)
          .filter(Boolean)
          .join(" / ");
        submitBlock(blockId, {
          _kind: "selection",
          _label: labelSummary,
          items,
        });
      }
      clearInteractionDrafts();
      return true;
    },
    [pendingDrafts, clearInteractionDrafts, composerModes, submitBlock],
  );

  const applyCommandCompletion = useCallback((command: SessionSlashCommand) => {
    setInputValue(completeSlashCommand(command));
    setCommandMenuDismissed(false);
    setSelectedCommandIndex(0);
  }, []);

  const runSlashCommand = useCallback(
    async (command: SessionSlashCommand, raw: string) => {
      const parsed = parseSlashCommandInvocation(command, raw);
      if (!parsed.ok) {
        setCommandFeedback({ tone: "error", message: parsed.message });
        return;
      }
      setCommandExecuting(true);
      setCommandFeedback(null);
      try {
        const response = await postPluginRpcWithApproval({
          sessionId: session.id,
          request: { kind: "command", commandId: command.id, input: raw },
          pluginId: command.pluginId,
          actionLabel: `/${command.name}`,
          confirm: requestConfirm,
          t,
        });
        if (!response) return;
        const failure = getPluginRpcFailureMessage(response, t);
        if (failure) {
          setCommandFeedback({ tone: "error", message: failure });
          return;
        }
        if (response.status !== "ok") {
          setCommandFeedback({
            tone: "info",
            message: t("session.commandAccepted", "Command accepted."),
          });
          setInputValue("");
          return;
        }

        const result =
          response.result && typeof response.result === "object"
            ? (response.result as Record<string, unknown>)
            : undefined;
        if (result?.ok === false) {
          setCommandFeedback({
            tone: "error",
            message:
              resolveDisplayText(
                result.message ?? result.reason,
                i18n.language,
              ) || t("session.commandFailed", "Command failed."),
          });
          return;
        }
        const message = resolveDisplayText(result?.message, i18n.language);
        setCommandFeedback({
          tone: "info",
          message:
            message ||
            t("session.commandCompleted", {
              command: `/${command.name}`,
              defaultValue: "{{command}} completed.",
            }),
        });
        setInputValue("");
        setCommandMenuDismissed(true);

        const clientAction = result?.clientAction;
        if (
          clientAction &&
          typeof clientAction === "object" &&
          !Array.isArray(clientAction)
        ) {
          const action = clientAction as Record<string, unknown>;
          if (typeof action.type === "string") {
            onCommandClientAction?.({
              type: action.type,
              pluginId:
                action.type === "open-plugin-diagnostics"
                  ? typeof action.pluginId === "string"
                    ? action.pluginId
                    : undefined
                  : command.pluginId,
              ...(typeof action.panelId === "string"
                ? { panelId: action.panelId }
                : {}),
            });
          }
        }
      } catch (error) {
        setCommandFeedback({
          tone: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setCommandExecuting(false);
        await loadSessionPlugins();
      }
    },
    [i18n.language, loadSessionPlugins, onCommandClientAction, session.id, t],
  );

  const handleSubmit = useCallback(() => {
    const val = inputValue.trim();
    if (composerDisabled || commandExecuting) return;
    if (!val) {
      if (steering) return;
      if (pendingDrafts.length > 0) commitDrafts();
      else if (
        composerModes.mode.kind !== "say" &&
        composerModes.acceptsInput("")
      )
        composerModes.submit("");
      return;
    }
    if (commandQuery && !commandsLoaded) {
      // The command list is read after the session opens. Sent now, the line
      // would reach the story as a player turn; hold it until the list is
      // here. Asking again covers a read that failed.
      setCommandQueued(true);
      setCommandFeedback({
        tone: "info",
        message: t("session.commandsLoading", "Loading commands…"),
      });
      void loadSessionPlugins();
      return;
    }
    if (commandQuery && selectedCommand) {
      if (!commandAcceptsTypedName(selectedCommand, val)) {
        if (!commandMenuDismissed) applyCommandCompletion(selectedCommand);
        return;
      }
      void runSlashCommand(selectedCommand, val);
      return;
    }
    // A note about an earlier submission does not describe this one.
    setCommandFeedback(null);
    // Queued selections ride along with the typed line as a single turn.
    if (!steering && pendingDrafts.length > 0) {
      if (commitDrafts(val)) setInputValue("");
      return;
    }
    // Steering takes text only, so the other modes wait for the turn to end.
    if (steering && composerModes.mode.kind !== "say") return;
    if (steering) {
      // Steer the in-flight turn. The turn may not take the text (409): it
      // ended first, or its story is written and only bookkeeping is left.
      // Then the text was never sent, so restore it to the composer and say
      // so; the player sends it as the next message. Merge with anything typed
      // during the round-trip instead of dropping it: steered text first,
      // newer draft after.
      setInputValue("");
      const restoreSteeredText = () => {
        setInputValue((current) => (current ? `${val}\n${current}` : val));
        setCommandFeedback({
          tone: "info",
          message: t(
            "session.steerNotTaken",
            "This turn did not take your message. It is back in the input box for you to send next.",
          ),
        });
      };
      void steerMessage(val)
        .then((ok) => {
          if (!ok) restoreSteeredText();
        })
        .catch(restoreSteeredText);
      return;
    }
    if (composerModes.submit(val)) setInputValue("");
  }, [
    inputValue,
    composerDisabled,
    commandExecuting,
    commandQuery,
    commandsLoaded,
    loadSessionPlugins,
    selectedCommand,
    commandMenuDismissed,
    applyCommandCompletion,
    runSlashCommand,
    executing,
    steering,
    pendingDrafts.length,
    commitDrafts,
    steerMessage,
    composerModes,
    t,
  ]);

  useEffect(() => {
    if (!commandQueued || !commandsLoaded) return;
    setCommandQueued(false);
    setCommandFeedback(null);
    handleSubmit();
  }, [commandQueued, commandsLoaded, handleSubmit]);

  const handleAbort = useCallback(() => {
    void abortActiveTurn().catch(() => {
      // The API transport already surfaced the actionable failure.
    });
  }, [abortActiveTurn]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (commandMenuOpen) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          if (commandMatches.length > 0) {
            setSelectedCommandIndex((current) =>
              e.key === "ArrowDown"
                ? (current + 1) % commandMatches.length
                : (current - 1 + commandMatches.length) % commandMatches.length,
            );
          }
          return;
        }
        if (e.key === "Tab" && selectedCommand) {
          e.preventDefault();
          applyCommandCompletion(selectedCommand);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setCommandMenuDismissed(true);
          return;
        }
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handleSubmit();
      }
    },
    [
      applyCommandCompletion,
      commandMatches.length,
      commandMenuOpen,
      handleSubmit,
      selectedCommand,
    ],
  );

  // Steering takes text only, so in another mode the send waits for the turn.
  // A slash command is not steering and runs at any time.
  const commandRunnable =
    commandQuery !== null && selectedCommand !== undefined;
  const canSubmit =
    composerModes.mode.kind === "say"
      ? inputValue.trim().length > 0 || (!steering && pendingDrafts.length > 0)
      : composerModes.acceptsInput(inputValue) &&
        (!steering || commandRunnable);

  return {
    inputValue,
    composerModes,
    canSubmit,
    setInputValue: handleInputValueChange,
    pendingDrafts,
    suspensions,
    composerBlocked,
    composerDisabled,
    awaitingBegin,
    commandMatches,
    commandMenuOpen,
    selectedCommandIndex,
    commandExecuting,
    commandFeedback:
      commandFeedback ??
      (!composerModes.ready
        ? { tone: "info" as const, message: t("session.actionsLoading") }
        : null),
    applyCommandCompletion,
    handleConfirmDrafts: handleSubmit,
    handleSubmit,
    handleAbort,
    handleKeyDown,
    removeInteractionDraft,
    resumeSuspension,
    cancelSuspension,
  };
}
