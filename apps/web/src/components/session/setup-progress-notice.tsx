import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AlertCircle, Info } from "lucide-react";
import { useTranslation } from "react-i18next";
import { resolveI18nText, type PluginSummary } from "@covel/shared";
import { useNotice } from "@/lib/notice-center.js";
import {
  ProviderFailureNotice,
  SessionModelUsesContext,
  UnassignedTextModelContext,
} from "./provider-failure-notice.js";
import type { SessionRecord, SetupRuntimeState } from "@/services/api.js";
import type { StreamMessage } from "@/stores/session-store.js";
import type {
  ExecutionRecovery,
  ExecutionStep,
} from "@/stores/session-store/types.js";
import { isPendingInteractionMessage } from "./game-view/interaction-blocks.js";
import { FailureRecoveryActions } from "./failure-recovery-actions.js";
import { executionRecoveryNoticeVisible } from "./execution-presentation.js";

/**
 * A session that sits in setup with nothing on screen to act on: a setup step
 * failed, or the page was closed between a form and the run that reads it.
 */
export interface SetupProgress {
  /** `failed`: a step reported an error. `unfinished`: setup only has to run again. */
  readonly kind: "failed" | "unfinished";
  /** Steps out of retries; each is re-armed before setup runs again. */
  readonly blocked: readonly string[];
  /** The error of the first failing step, when it recorded one. */
  readonly error?: string;
  readonly errorKind?: string;
  readonly failureTarget?: ExecutionStep["failureTarget"];
  readonly waitingOn?: readonly string[];
}

function setupError(state: SetupRuntimeState): string | undefined {
  if (state.state === "pending") return state.lastError;
  if (state.state === "blocked") return state.lastError ?? state.reason;
  return undefined;
}

export function setupProgress(input: {
  readonly session: SessionRecord;
  readonly messages: StreamMessage[];
  readonly submittedBlockIds: ReadonlySet<string>;
  readonly executing: boolean;
  readonly recovery?: ExecutionRecovery | null;
  readonly steps?: readonly ExecutionStep[];
  readonly plugins?: readonly Pick<PluginSummary, "id" | "displayName">[];
  readonly locale?: string;
}): SetupProgress | null {
  const { session, messages, submittedBlockIds, executing } = input;
  if (session.status !== "active" || session.phase !== "setup") return null;
  if (executing || executionRecoveryNoticeVisible(input.recovery)) return null;
  const states = Object.entries(session.setupRuntimes ?? {});
  // Keep the initial hero clear, but an attempted setup can leave no chat
  // messages at all (for example a function waiting on unavailable state).
  const attempted =
    states.some(
      ([, state]) => state.state !== "pending" || state.attempts > 0,
    ) ||
    input.steps?.some((step) => step.stage === "setup") ||
    input.recovery?.status?.state === "completed";
  if (messages.length === 0 && !attempted) return null;
  // A form or choice on screen is what setup waits for.
  if (
    messages.some((message) =>
      isPendingInteractionMessage(message, messages, submittedBlockIds),
    )
  )
    return null;
  const blocked = states
    .filter(([, state]) => state.state === "blocked")
    .map(([runtimeId]) => runtimeId);
  const failed = states.find(([, state]) => setupError(state) !== undefined);
  const error = failed ? setupError(failed[1]) : undefined;
  // The session clock identifies the outstanding setup failure; its matching
  // lifecycle row supplies the structured target, live or after hydration.
  const step = failed
    ? [...(input.steps ?? [])]
        .reverse()
        .find(
          (step) =>
            step.runtimeId === failed[0] &&
            step.status === "failed" &&
            step.detail === error,
        )
    : undefined;
  const waitingOn = [
    ...new Set(
      states
        .filter(([, state]) => state.state === "pending")
        .map(([runtimeId]) => {
          const pluginId = runtimeId.split("/")[0] ?? runtimeId;
          const plugin = input.plugins?.find(
            (plugin) => plugin.id === pluginId,
          );
          return resolveI18nText(plugin?.displayName, input.locale) || pluginId;
        }),
    ),
  ];
  return blocked.length > 0 || error !== undefined
    ? {
        kind: "failed",
        blocked,
        ...(error ? { error } : {}),
        ...(step
          ? { errorKind: step.errorKind, failureTarget: step.failureTarget }
          : {}),
      }
    : {
        kind: "unfinished",
        blocked,
        ...(waitingOn.length > 0 ? { waitingOn } : {}),
      };
}

/** The session record trails the end of a run by one request; wait it out. */
const SETTLE_MS = 1200;

export interface SetupProgressController {
  readonly progress: SetupProgress | null;
  readonly settled: boolean;
  readonly busy: boolean;
  readonly rearmFailed: boolean;
  readonly run: () => Promise<void>;
}

/**
 * Shared retry state and API for setup recovery across the notice center and
 * inline dialogue/stage cards.
 */
export function useSetupProgressRetry({
  progress,
  onRearm,
  onRun,
}: {
  progress: SetupProgress | null;
  /** Re-arm one blocked setup step. */
  onRearm: (runtimeId: string) => Promise<void>;
  /** Run setup again without a player message. */
  onRun: () => void;
}): SetupProgressController {
  const [settled, setSettled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rearmFailed, setRearmFailed] = useState(false);
  const retryInProgress = useRef(false);
  const visible = progress !== null;
  useEffect(() => {
    setSettled(false);
    setBusy(false);
    setRearmFailed(false);
    retryInProgress.current = false;
    if (!visible) return;
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [visible]);
  const run = useCallback(async () => {
    if (!progress || retryInProgress.current) return;
    retryInProgress.current = true;
    setBusy(true);
    setRearmFailed(false);
    try {
      for (const runtimeId of progress.blocked) await onRearm(runtimeId);
      onRun();
    } catch {
      retryInProgress.current = false;
      setRearmFailed(true);
      setBusy(false);
    }
  }, [progress, onRearm, onRun]);
  return useMemo(
    () => ({ progress, settled, busy, rearmFailed, run }),
    [progress, settled, busy, rearmFailed, run],
  );
}

function setupProgressFallbackBody(
  t: ReturnType<typeof useTranslation>["t"],
  progress: SetupProgress,
): string {
  const failed = progress.kind === "failed";
  return [
    t(failed ? "session.setupFailedDetail" : "session.setupUnfinishedDetail"),
    ...(!failed && progress.waitingOn
      ? [
          t("session.setupWaitingOn", {
            plugins: progress.waitingOn.join(", "),
          }),
        ]
      : []),
  ].join("\n");
}

function SetupProgressCardBody({
  progress,
  busy,
  rearmFailed,
  onRun,
  onOpenSettings,
  includeFallbackBody,
}: {
  progress: SetupProgress;
  busy: boolean;
  rearmFailed: boolean;
  onRun: () => void;
  onOpenSettings: (key: "llm.providers" | "llm.slots") => void;
  includeFallbackBody?: boolean;
}) {
  const { t } = useTranslation();
  const failed = progress.kind === "failed";
  return (
    <>
      {progress.error ? (
        <ProviderFailureNotice
          error={progress.error}
          errorKind={progress.errorKind}
          failureTarget={progress.failureTarget}
          layout="panel"
        />
      ) : (
        includeFallbackBody && (
          <p className="whitespace-pre-line text-xs leading-relaxed text-muted-foreground">
            {setupProgressFallbackBody(t, progress)}
          </p>
        )
      )}
      {rearmFailed && (
        <p className="text-xs text-destructive">
          {t("session.setupRetryFailed")}
        </p>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <FailureRecoveryActions
          error={failed ? progress.error : undefined}
          errorKind={failed ? progress.errorKind : undefined}
          retryLabel={t(
            failed ? "session.setupRetry" : "session.setupContinue",
          )}
          disabled={busy}
          onRetry={onRun}
          onOpenSettings={onOpenSettings}
        />
      </div>
    </>
  );
}

/**
 * Inline card inside the dialogue/stage so setup failures and retries stay in
 * the player's reading focus, sharing the same retry API as SetupProgressNotice.
 */
export function SetupProgressInlineCard({
  controller,
  onOpenSettings,
}: {
  controller: SetupProgressController;
  onOpenSettings: (key: "llm.providers" | "llm.slots") => void;
}) {
  const { t } = useTranslation();
  const { progress, settled, busy, rearmFailed, run } = controller;
  if (!progress || !settled) return null;
  const failed = progress.kind === "failed";
  return (
    <div
      role={failed ? "alert" : "status"}
      data-testid="setup-progress-inline"
      className={`flex items-start gap-2.5 rounded-(--radius-card) border p-3.5 text-sm ${
        failed
          ? "border-destructive/40 bg-destructive/5"
          : "border-border bg-card/80"
      }`}
    >
      {failed ? (
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
      ) : (
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      )}
      <div className="min-w-0 flex-1 space-y-1.5">
        <p
          className={`text-xs font-medium ${
            failed ? "text-destructive" : "text-foreground"
          }`}
        >
          {t(
            failed
              ? "session.setupFailedTitle"
              : "session.setupUnfinishedTitle",
          )}
        </p>
        <SetupProgressCardBody
          progress={progress}
          busy={busy}
          rearmFailed={rearmFailed}
          onRun={() => void run()}
          onOpenSettings={onOpenSettings}
          includeFallbackBody
        />
      </div>
    </div>
  );
}

/**
 * A game stuck in its preparation with nothing on screen to act on, as a card
 * with the way to continue. While preparation runs, the session header's
 * status chip says so.
 */
export function SetupProgressNotice({
  controller,
  onOpenSettings,
}: {
  controller: SetupProgressController;
  onOpenSettings: (key: "llm.providers" | "llm.slots") => void;
}): null {
  const { t } = useTranslation();
  const { progress, settled, busy, rearmFailed, run } = controller;
  // The card body renders in the notice host, outside the game view.
  const modelUses = useContext(SessionModelUsesContext);
  const hasUnassignedTextModel = useContext(UnassignedTextModelContext);
  const failed = progress?.kind === "failed";
  useNotice(
    !progress || !settled
      ? null
      : {
          key: "setup-progress",
          kind: "card",
          tone: failed ? "error" : "info",
          title: t(
            failed
              ? "session.setupFailedTitle"
              : "session.setupUnfinishedTitle",
          ),
          ...(progress.error
            ? {}
            : {
                body: setupProgressFallbackBody(t, progress),
              }),
          render: () => (
            <SessionModelUsesContext.Provider value={modelUses}>
              <UnassignedTextModelContext.Provider
                value={hasUnassignedTextModel}
              >
                <SetupProgressCardBody
                  progress={progress}
                  busy={busy}
                  rearmFailed={rearmFailed}
                  onRun={() => void run()}
                  onOpenSettings={onOpenSettings}
                />
              </UnassignedTextModelContext.Provider>
            </SessionModelUsesContext.Provider>
          ),
        },
  );
  return null;
}
