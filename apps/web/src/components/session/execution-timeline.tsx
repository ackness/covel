import {
  Loader2,
  XCircle,
  ChevronDown,
  ChevronUp,
  RotateCw,
} from "lucide-react";
import { useState } from "react";
import { classifyActionableError } from "@/lib/actionable-error.js";
import { useTranslation } from "react-i18next";
import { resolveI18nText } from "@covel/shared";
import type { ExecutionStep } from "@/stores/session-store.js";
import type { PluginSummary } from "@/services/api.js";
import { ProviderFailureNotice } from "./provider-failure-notice.js";
import {
  executionPresentation,
  executionTone,
} from "./execution-presentation.js";
import type { StreamMessage } from "@/stores/session-store.js";
import { SettingsDialog } from "@/settings/SettingsDialog.js";

import {
  formatDuration,
  deriveStatuses,
  RuntimeChip,
  resolveI18nSentinel,
  I18N_SENTINEL_PREFIX,
  type RuntimeStatus,
} from "./execution-runtime-status.js";

function RuntimeFailureNotice({
  rt,
  canRetry,
  onRetry,
  retryFromLabel,
  onConfigureModel,
  onOpenAiRoles,
}: {
  rt: RuntimeStatus;
  canRetry?: boolean;
  onRetry?: (runtimeId: string) => void;
  retryFromLabel: string;
  onConfigureModel: () => void;
  onOpenAiRoles: () => void;
}) {
  const { t } = useTranslation();
  const resolvedDetail =
    resolveI18nSentinel(rt.detail, t) ??
    t("session.runtimeFailedDetail", {
      defaultValue:
        "This task did not complete. Retry it or inspect its trace.",
    });

  const isIncomplete = rt.detail?.startsWith(
    `${I18N_SENTINEL_PREFIX}session.reasonConnectionClosed`,
  );
  const isInterrupted = rt.detail?.startsWith(
    `${I18N_SENTINEL_PREFIX}session.reasonInterrupted`,
  );

  return (
    <div
      role="alert"
      className={`w-full min-w-0 overflow-hidden rounded-(--radius-control) border p-3 ${isInterrupted ? "border-amber-500/30 bg-amber-500/5" : "border-destructive/35 bg-destructive/5"}`}
    >
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-xs font-medium text-foreground">
              {rt.label}
            </span>
            {rt.durationMs != null && (
              <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                {formatDuration(rt.durationMs)}
              </span>
            )}
          </div>
          <div className="mt-1">
            {rt.detail?.startsWith(I18N_SENTINEL_PREFIX) && !isIncomplete ? (
              <p className="text-xs leading-relaxed text-muted-foreground">
                {resolvedDetail}
              </p>
            ) : (
              <ProviderFailureNotice
                error={resolvedDetail}
                providerFailureKind={rt.errorKind}
                errorKind={rt.errorKind}
                failureTarget={rt.failureTarget}
                kind={isIncomplete ? "incomplete" : undefined}
                layout="panel"
                onOpenAiRoles={onOpenAiRoles}
              />
            )}
          </div>
        </div>
        {canRetry && onRetry && (
          <div className="flex flex-col items-end gap-2">
            <button
              type="button"
              onClick={onConfigureModel}
              className="text-xs text-foreground underline underline-offset-2"
            >
              {t(
                "session.configureModelBeforeRetry",
                "Change model / parameters",
              )}
            </button>
            <button
              type="button"
              onClick={() => onRetry(rt.runtimeId)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-(--radius-control) border border-border px-3 py-2 text-xs text-foreground transition-colors hover:bg-muted"
              title={retryFromLabel}
              aria-label={t("session.retryTaskNamed", { label: rt.label })}
            >
              <RotateCw className="h-3 w-3" />
              {t("session.retryTask")}
            </button>
          </div>
        )}
      </div>
      {canRetry && (
        <p className="mt-2 text-xs text-muted-foreground">
          {t(
            "session.retryModelSettingsHint",
            "Change the model or lower its output limit, then retry this task. The retry uses your current settings.",
          )}
        </p>
      )}
    </div>
  );
}

/** Group steps by turnId, preserving insertion order. */
function groupStepsByTurn(
  steps: ExecutionStep[],
): Array<{ turnId: string; steps: ExecutionStep[] }> {
  const order: string[] = [];
  const map = new Map<string, ExecutionStep[]>();
  for (const step of steps) {
    const tid = step.turnId ?? "unknown";
    if (!map.has(tid)) {
      order.push(tid);
      map.set(tid, []);
    }
    map.get(tid)!.push(step);
  }
  return order.map((tid) => ({ turnId: tid, steps: map.get(tid)! }));
}

export function ExecutionTimeline({
  steps,
  executing,
  plugins = [],
  onRetryRuntime,
  isLatestTurn = true,
  turnNumberStart = 1,
  canRetryTasks = true,
  messages = [],
  recoveryTurnId,
}: {
  steps: ExecutionStep[];
  executing: boolean;
  plugins?: PluginSummary[];
  onRetryRuntime?: (
    runtimeId: string | readonly string[],
    sourceTurnId?: string,
  ) => void;
  isLatestTurn?: boolean;
  turnNumberStart?: number;
  canRetryTasks?: boolean;
  messages?: readonly StreamMessage[];
  /** Source turn whose recovery notice owns failure presentation and retry. */
  recoveryTurnId?: string;
}) {
  const { i18n, t } = useTranslation();
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false);
  const [modelSettingsKey, setModelSettingsKey] = useState("llm.slots");
  // Keep runtime details folded until explicitly opened; the summary carries
  // live progress and retry actions without interrupting the story flow.
  const [foldOverrides, setFoldOverrides] = useState<Record<string, boolean>>(
    {},
  );

  // Build label map from plugin manifests (pluginId → display name)
  const RUNTIME_LABELS: Record<string, string> = {};
  for (const plugin of plugins) {
    const name = resolveI18nText(plugin.displayName, i18n.language);
    if (name) RUNTIME_LABELS[plugin.id] = name;
  }

  const turnGroups = groupStepsByTurn(steps);

  if (turnGroups.length === 0 && executing) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground py-1">
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
        <span>{t("session.startingUp")}</span>
      </div>
    );
  }

  if (turnGroups.length === 0) return null;

  const latestTurnId = turnGroups[turnGroups.length - 1]?.turnId;

  const toggleTurn = (turnId: string, collapsed: boolean) => {
    setFoldOverrides((prev) => ({ ...prev, [turnId]: !collapsed }));
  };

  return (
    <div className="space-y-2 py-1">
      {turnGroups.map((group, groupIdx) => {
        // Execution-time metadata survives the session moving into play and reloads.
        const setupExecution = group.steps.some(
          (step) => step.stage === "setup",
        );
        const statuses = deriveStatuses(group.steps, RUNTIME_LABELS);
        const isLatest = isLatestTurn && group.turnId === latestTurnId;
        const presentation = executionPresentation({
          executing: executing && isLatest,
          steps: group.steps,
          messages,
        });
        const recoveryOwned =
          !!recoveryTurnId && group.turnId === recoveryTurnId;
        const summaryTone =
          recoveryOwned && !["generating", "updating"].includes(presentation)
            ? "text-muted-foreground"
            : executionTone(presentation);
        const stopped = presentation === "stopped";
        const active = statuses.find(
          (r) =>
            r.status === "running" ||
            r.status === "llm" ||
            r.status === "tool" ||
            r.status === "deferred",
        );
        const activeBackgroundCount = statuses.filter(
          (runtime) => runtime.status === "deferred",
        ).length;
        const activeForeground = statuses.some(
          (runtime) =>
            !runtime.detached &&
            ["running", "llm", "tool"].includes(runtime.status),
        );
        const allDone = (!executing || !isLatest) && !activeForeground;
        const canRetry =
          !setupExecution &&
          !recoveryOwned &&
          allDone &&
          isLatest &&
          !stopped &&
          canRetryTasks &&
          !!onRetryRuntime;
        const failures = statuses.filter(
          (runtime) => runtime.status === "failed",
        );
        const retryableFailures = failures.filter(
          (runtime) =>
            !runtime.detached &&
            !runtime.detail?.startsWith(
              `${I18N_SENTINEL_PREFIX}session.reasonInterrupted`,
            ) &&
            !runtime.detail?.startsWith(
              `${I18N_SENTINEL_PREFIX}session.reasonConnectionClosed`,
            ),
        );
        // The action contract bounds one atomic retry to twenty targets.
        const retryBatch = retryableFailures.slice(0, 20);
        const isCollapsed = foldOverrides[group.turnId] ?? true;
        const turnNumber = groupIdx + turnNumberStart;

        return (
          <div
            key={group.turnId}
            data-testid="execution-turn"
            data-turn-id={group.turnId}
            data-historical={!isLatest}
            className={`space-y-1 ${!isLatest && failures.length === 0 ? "opacity-70 hover:opacity-100 transition-opacity" : ""}`}
          >
            {/* Turn header */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => toggleTurn(group.turnId, isCollapsed)}
                aria-expanded={!isCollapsed}
                className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground transition-colors"
              >
                {isCollapsed ? (
                  <ChevronDown className="w-3 h-3" />
                ) : (
                  <ChevronUp className="w-3 h-3" />
                )}
                <span>
                  {executing && isLatest && (
                    <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />
                  )}
                  {setupExecution ? (
                    t("session.setupExecutionSummary", {
                      count: statuses.length,
                    })
                  ) : (
                    <>
                      <span className={summaryTone}>
                        {active?.revising
                          ? t("session.revisingResponse")
                          : t(`session.executionState.${presentation}`)}
                      </span>
                      {" · "}
                      {t("session.executionSummary", {
                        count: statuses.length,
                      })}
                    </>
                  )}
                </span>
                <span className="text-[9px] text-muted-foreground/50 font-mono">
                  #{turnNumber}
                </span>
                {!isLatest && <span>{t("session.executionHistory")}</span>}
                {failures.length > 0 && !stopped && (
                  <span
                    className={
                      setupExecution || recoveryOwned
                        ? "text-muted-foreground"
                        : `${summaryTone} font-medium`
                    }
                  >
                    {t("session.executionFailures", {
                      count: failures.length,
                      defaultValue: "Failed: {{count}}",
                    })}
                  </span>
                )}
                {activeBackgroundCount > 0 && (
                  <span className="rounded-full border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 text-[9px] font-medium normal-case tracking-normal text-sky-700 dark:text-sky-300">
                    {t("session.backgroundCount", {
                      count: activeBackgroundCount,
                    })}
                  </span>
                )}
              </button>
              {canRetry && retryableFailures.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    onRetryRuntime?.(
                      retryBatch.length === 1
                        ? retryBatch[0]!.runtimeId
                        : retryBatch.map((rt) => rt.runtimeId),
                      group.turnId,
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-(--radius-control) border border-primary/40 bg-primary/10 px-3 py-2 text-xs font-medium text-foreground hover:bg-primary/20"
                >
                  <RotateCw className="h-3 w-3" />
                  {t(
                    retryBatch.length === 1
                      ? "session.retryTask"
                      : retryableFailures.length > retryBatch.length
                        ? "session.retryFailedBatch"
                        : "session.retryFailedTasks",
                    {
                      count: retryBatch.length,
                    },
                  )}
                </button>
              )}
            </div>

            {!isCollapsed &&
              !setupExecution &&
              !recoveryOwned &&
              !stopped &&
              isLatest &&
              allDone &&
              canRetryTasks &&
              failures.length > 0 &&
              statuses.some((runtime) => runtime.status === "completed") && (
                <p className="text-sm text-destructive">
                  {t("session.partialCompletion", {
                    defaultValue:
                      "Some updates failed. Review the affected tasks below.",
                  })}
                </p>
              )}
            {!isCollapsed && canRetry && retryableFailures.length > 0 && (
              <p className="text-xs leading-relaxed text-muted-foreground">
                {retryableFailures.length > retryBatch.length
                  ? t("session.retryScopeLimited", { count: retryBatch.length })
                  : t("session.retryScopeHint")}
              </p>
            )}

            {/* Chips row */}
            {!isCollapsed && (
              <>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {statuses.map((rt) => (
                    <RuntimeChip
                      key={`${rt.turnId}:${rt.pluginId}:${rt.runtimeId}:${rt.runId ?? ""}`}
                      rt={rt}
                      canRetry={canRetry && retryableFailures.includes(rt)}
                      // Carry the chip's turn id so the retry replays THIS
                      // turn's recorded upstream outputs (server-side seeding).
                      onRetry={
                        onRetryRuntime
                          ? (rid) => onRetryRuntime(rid, group.turnId)
                          : undefined
                      }
                      retryFromLabel={t("session.retryFrom", {
                        label: rt.label,
                      })}
                    />
                  ))}
                </div>
              </>
            )}

            {!stopped && failures.length > 0 && !isCollapsed && (
              <div className="mt-1.5 flex min-w-0 flex-col gap-1.5">
                {failures.map((rt) => (
                  <RuntimeFailureNotice
                    key={`${rt.turnId}:${rt.pluginId}:${rt.runtimeId}:${rt.runId ?? ""}`}
                    rt={rt}
                    canRetry={canRetry && retryableFailures.includes(rt)}
                    onConfigureModel={() => {
                      setModelSettingsKey(
                        classifyActionableError(rt.detail) === "auth"
                          ? "llm.providers"
                          : "llm.slots",
                      );
                      setModelSettingsOpen(true);
                    }}
                    onOpenAiRoles={() => {
                      setModelSettingsKey("llm.slots");
                      setModelSettingsOpen(true);
                    }}
                    onRetry={
                      onRetryRuntime
                        ? (rid) => onRetryRuntime(rid, group.turnId)
                        : undefined
                    }
                    retryFromLabel={t("session.retryFrom", {
                      label: rt.label,
                    })}
                  />
                ))}
              </div>
            )}

            {/* Active detail line (latest turn only) */}
            {!isCollapsed && (isLatest || active?.detached) && active && (
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground animate-pulse">
                <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                <span className="truncate">
                  {active.status === "deferred" ||
                  (active.status === "tool" && !active.toolName)
                    ? t("session.activeTask", { label: active.label })
                    : t("session.activeTaskDetail", {
                        label: active.label,
                        detail:
                          active.status === "llm"
                            ? t("session.statusLlm")
                            : active.status === "tool"
                              ? (active.toolName ??
                                t("session.statusPreparing"))
                              : active.detail?.startsWith(I18N_SENTINEL_PREFIX)
                                ? resolveI18nSentinel(active.detail, t)
                                : t("session.statusPreparing"),
                      })}
                </span>
              </div>
            )}
          </div>
        );
      })}
      {modelSettingsOpen && (
        <SettingsDialog
          open
          onOpenChange={setModelSettingsOpen}
          initialKey={modelSettingsKey}
          plugins={plugins}
        />
      )}
    </div>
  );
}
