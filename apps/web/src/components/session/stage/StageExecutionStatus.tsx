import { useMemo } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { projectExecutionTurns } from "@/stores/session-store/execution-projection.js";
import { ExecutionTimeline } from "../execution-timeline.js";
import { resolveI18nSentinel } from "../execution-runtime-status.js";
import type { StageViewProps } from "./StageView.js";
import { ActionableErrorNotice } from "@/components/shared/actionable-error-notice.js";
import { SetupProgressInlineCard } from "../setup-progress-notice.js";

type Props = Pick<
  StageViewProps,
  | "messages"
  | "executionSteps"
  | "recoveryTurnId"
  | "executing"
  | "executionError"
  | "plugins"
  | "onRetryRuntime"
  | "setupProgress"
  | "onOpenSettings"
>;

/** Stage and chat share the same source-turn task projection and retry target. */
export function StageExecutionStatus({
  messages,
  executionSteps,
  recoveryTurnId,
  executing,
  executionError,
  plugins,
  onRetryRuntime,
  setupProgress,
  onOpenSettings,
}: Props) {
  const { t } = useTranslation();
  const { latestTurn } = useMemo(
    () => projectExecutionTurns(messages, executionSteps),
    [messages, executionSteps],
  );
  const pendingMessage = messages.at(-1);
  const awaitingTurnIdentity =
    executing && pendingMessage?.role === "user" && !pendingMessage.turnId;
  const turn = awaitingTurnIdentity ? undefined : latestTurn;
  const showTasks =
    !!turn?.steps.length &&
    (executing || turn.steps.some((step) => step.status === "failed"));
  const showSetupProgress = Boolean(
    setupProgress?.progress && setupProgress.settled && onOpenSettings,
  );
  if (!executing && !showTasks && !executionError && !showSetupProgress)
    return null;
  const resolvedError = resolveI18nSentinel(executionError ?? undefined, t);
  const canRetry = !executing && !!turn?.turnId && !!onRetryRuntime;
  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-14 bottom-[60%] z-30 flex items-start justify-center px-4 pb-2 md:bottom-[65%]"
      data-testid="stage-execution-status"
      data-turn-id={turn?.turnId}
    >
      <div className="ui-stage-panel pointer-events-auto max-h-[min(100%,calc(40vh-4rem))] w-full max-w-2xl overflow-y-auto rounded-(--radius-card) px-4 py-3 text-sm">
        {/* One surface: the progress line heads the task list instead of
            sitting under it. */}
        {executing && (
          <div
            role="status"
            className="flex items-center gap-2 text-xs text-muted-foreground"
            data-testid="stage-thinking"
            aria-live="polite"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            <span>{t("stage.thinkingLabel")}</span>
          </div>
        )}
        {showTasks && turn && (
          <ExecutionTimeline
            recoveryTurnId={recoveryTurnId}
            steps={turn.steps}
            messages={turn.messages.map((entry) => entry.message)}
            executing={executing}
            plugins={plugins}
            turnNumberStart={turn.turnNumber}
            canRetryTasks={turn.sourceCommitted === true}
            onRetryRuntime={
              canRetry && turn.sourceCommitted === true
                ? (runtimeId) => onRetryRuntime?.(runtimeId, turn.turnId)
                : undefined
            }
          />
        )}
        {showSetupProgress && setupProgress && onOpenSettings && (
          <div className={showTasks || executing ? "mt-2" : undefined}>
            <SetupProgressInlineCard
              controller={setupProgress}
              onOpenSettings={onOpenSettings}
            />
          </div>
        )}
        {executionError && (
          <div
            role="alert"
            className="flex items-start gap-2"
            data-testid="stage-error"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-destructive">
                {t("common.error")}
              </p>
              {resolvedError !== executionError ? (
                <p className="text-destructive">{resolvedError}</p>
              ) : (
                <ActionableErrorNotice error={executionError} layout="panel" />
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
