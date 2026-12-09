import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { SessionExecutionStatus } from "@covel/shared";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  Wrench,
  XCircle,
  Zap,
} from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import type * as api from "@/services/api.js";
import {
  categorize,
  CATEGORY_STYLES,
  extractDetail,
  fmtDuration,
  fmtTime,
  getDisplayType,
  getTraceData,
  getTraceError,
  isTerminalTraceFailure,
  traceEventIdentity,
  type EventCategory,
  type RuntimeInfo,
} from "./-debug-helpers.js";
import { getTurnRuntimes, isTurnInterrupted } from "./-execution-status.js";

export function TurnCard({
  turn,
  execution,
  turnIndex,
  expanded,
  onToggle,
  expandedRuntimes,
  onToggleRuntime,
  filterCategory,
  onSelectEvent,
  selectedEventId,
}: {
  turn: api.TurnTrace;
  execution?: SessionExecutionStatus;
  turnIndex: number;
  expanded: boolean;
  onToggle: () => void;
  expandedRuntimes: Set<string>;
  onToggleRuntime: (key: string) => void;
  filterCategory: EventCategory | null;
  onSelectEvent: (event: api.TraceEvent) => void;
  selectedEventId?: string;
}) {
  const { t } = useTranslation();
  const runtimes = useMemo(
    () => getTurnRuntimes(turn, execution),
    [turn, execution],
  );
  const interrupted = isTurnInterrupted(turn, execution);
  const filteredRuntimes = useMemo(
    () =>
      filterCategory
        ? runtimes.filter((runtime) =>
            runtime.events.some(
              (event) =>
                categorize(getDisplayType(event)) === filterCategory ||
                categorize(event.type) === filterCategory,
            ),
          )
        : runtimes,
    [filterCategory, runtimes],
  );

  const errorEvents = useMemo(
    () => turn.events.filter((event) => getTraceError(event) != null),
    [turn.events],
  );
  const firstErrorEvent = errorEvents[0];
  const firstError = firstErrorEvent
    ? getTraceError(firstErrorEvent)
    : undefined;
  const promptCount = turn.events.filter(
    (event) =>
      getDisplayType(event) === "llm.calling" ||
      getDisplayType(event) === "gateway.calling",
  ).length;
  const hasError = errorEvents.some(isTerminalTraceFailure);
  const isCompleted = turn.events.some(
    (event) =>
      getDisplayType(event) === "turn.completed" ||
      getDisplayType(event) === "flow.completed",
  );
  const duration = fmtDuration(turn.startedAt, turn.completedAt);

  const manualTrigger = useMemo(() => {
    for (const event of turn.events) {
      if (event.type !== "turn.started") continue;
      const manual = event.payload?.manualTrigger as
        { runtimeId?: string; pluginId?: string } | undefined;
      if (manual && typeof manual.runtimeId === "string") {
        return { runtimeId: manual.runtimeId, pluginId: manual.pluginId };
      }
    }
    return null;
  }, [turn.events]);

  const runtimeEventIds = useMemo(() => {
    const ids = new Set<string>();
    for (const runtime of runtimes) {
      for (const event of runtime.events) ids.add(traceEventIdentity(event));
    }
    return ids;
  }, [runtimes]);

  const orphanEvents = useMemo(() => {
    const events =
      runtimes.length > 0
        ? turn.events.filter(
            (event) => !runtimeEventIds.has(traceEventIdentity(event)),
          )
        : turn.events;
    const filtered = filterCategory
      ? events.filter(
          (event) =>
            categorize(event.type) === filterCategory ||
            categorize((event.payload.type as string) || event.type) ===
              filterCategory,
        )
      : events;
    return filtered;
  }, [turn.events, filterCategory, runtimes, runtimeEventIds]);

  return (
    <div
      className={`debug-card debug-turn-card ${hasError ? "border-destructive/40" : ""}`}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex min-h-11 w-full flex-wrap items-center gap-3 rounded-(--radius-card) px-3 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset @2xl:flex-nowrap"
      >
        {expanded ? (
          <ChevronDown
            aria-hidden="true"
            className="w-3.5 h-3.5 text-muted-foreground shrink-0"
          />
        ) : (
          <ChevronRight
            aria-hidden="true"
            className="w-3.5 h-3.5 text-muted-foreground shrink-0"
          />
        )}

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            {manualTrigger ? (
              <>
                <span className="ui-title text-xs uppercase tracking-wider shrink-0 text-violet-700 dark:text-violet-400">
                  {t("debugger.pluginInvocation")}
                </span>
                <span
                  className="min-w-0 truncate font-mono text-xs text-violet-700/90 dark:text-violet-400/90"
                  title={manualTrigger.runtimeId}
                >
                  {manualTrigger.runtimeId}
                </span>
                <span
                  className="truncate font-mono text-xs text-muted-foreground"
                  title={turn.turnId}
                >
                  {turn.turnId}
                </span>
              </>
            ) : (
              <>
                <span className="ui-title text-xs uppercase tracking-wider shrink-0">
                  {t("debugger.turn", { count: turnIndex })}
                </span>
                <span
                  className="truncate font-mono text-xs text-muted-foreground"
                  title={turn.turnId}
                >
                  {turn.turnId}
                </span>
              </>
            )}
          </div>
          {firstErrorEvent && firstError && (
            <div
              className={`mt-1 flex items-center gap-1.5 min-w-0 text-xs ${hasError ? "text-destructive" : "text-amber-800 dark:text-amber-400"}`}
            >
              <XCircle className="w-3 h-3 shrink-0" />
              <span className="font-mono shrink-0">
                {firstErrorEvent.diagnostic?.runtimeId ||
                  (firstErrorEvent.payload.runtimeId as string) ||
                  getDisplayType(firstErrorEvent)}
              </span>
              <span className="truncate">{firstError.message}</span>
              {errorEvents.length > 1 && (
                <span className="shrink-0 opacity-70">
                  +{errorEvents.length - 1}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 pl-6 @2xl:w-auto @2xl:shrink-0 @2xl:justify-end @2xl:pl-0">
          {filteredRuntimes.length > 0 && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs border border-border bg-muted/10 text-muted-foreground">
              <Activity className="w-2.5 h-2.5" />
              {t("debugger.nRuntimes", { count: filteredRuntimes.length })}
              {filteredRuntimes.some(
                (runtime) => runtime.status === "failed",
              ) && <XCircle className="w-2.5 h-2.5 text-destructive" />}
            </span>
          )}

          {promptCount > 0 && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs border border-amber-500/20 bg-amber-500/5 text-amber-800 dark:text-amber-400">
              <Zap className="w-2.5 h-2.5" />
              {t("debugger.promptCount", { count: promptCount })}
            </span>
          )}

          <Badge
            variant={
              hasError ? "destructive" : isCompleted ? "secondary" : "outline"
            }
            className="text-xs h-4"
          >
            {interrupted
              ? t("debugger.interrupted", { defaultValue: "Interrupted" })
              : hasError
                ? t("debugger.error")
                : isCompleted
                  ? duration
                  : t("debugger.running")}
          </Badge>

          <span className="text-xs text-muted-foreground font-mono">
            {fmtTime(turn.startedAt)}
          </span>
        </div>
      </button>

      {interrupted && (
        <p className="px-3 pb-2 text-xs text-amber-800 dark:text-amber-400">
          {t("debugger.interruptedHint", {
            defaultValue:
              "The server reports this execution was interrupted. The trace is preserved and may have no terminal event.",
          })}
        </p>
      )}

      {expanded && (
        <div className="border-t border-border">
          {filteredRuntimes.length > 0 && (
            <div className="px-3 py-2 space-y-1 border-b border-(--rule-color) ui-rail">
              <h4 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground mb-1.5">
                {t("debugger.runtimes")}
              </h4>
              {filteredRuntimes.map((runtime) => {
                const runtimeKey = `${turn.turnId}:${runtime.runtimeId}`;
                return (
                  <RuntimeRow
                    key={runtime.runtimeId}
                    runtime={runtime}
                    expanded={expandedRuntimes.has(runtimeKey)}
                    onToggle={() => onToggleRuntime(runtimeKey)}
                    filterCategory={filterCategory}
                    onSelectEvent={onSelectEvent}
                    selectedEventId={selectedEventId}
                  />
                );
              })}
            </div>
          )}

          {orphanEvents.length > 0 && (
            <div className="divide-y divide-border/50">
              {filteredRuntimes.length > 0 && (
                <div className="px-3 py-1.5 ui-rail">
                  <h4 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                    {t("debugger.flowEvents")}
                  </h4>
                </div>
              )}
              {orphanEvents.map((event) => (
                <EventRow
                  key={traceEventIdentity(event)}
                  event={event}
                  selected={selectedEventId === traceEventIdentity(event)}
                  onClick={() => onSelectEvent(event)}
                />
              ))}
            </div>
          )}
          {orphanEvents.length === 0 && filteredRuntimes.length === 0 && (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">
              {t("debugger.noEventsMatchingFilter")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RuntimeRow({
  runtime,
  expanded,
  onToggle,
  filterCategory,
  onSelectEvent,
  selectedEventId,
}: {
  runtime: RuntimeInfo;
  expanded: boolean;
  onToggle: () => void;
  filterCategory: EventCategory | null;
  onSelectEvent: (event: api.TraceEvent) => void;
  selectedEventId?: string;
}) {
  const { t } = useTranslation();
  const duration = runtime.completedAt
    ? fmtDuration(runtime.startedAt, runtime.completedAt)
    : runtime.status === "interrupted"
      ? t("debugger.interrupted", { defaultValue: "Interrupted" })
      : "...";

  const llmCalls = runtime.events.filter(
    (event) =>
      getDisplayType(event) === "llm.calling" ||
      getDisplayType(event) === "gateway.calling",
  ).length;
  const toolCalls = runtime.events.filter(
    (event) => getDisplayType(event) === "tool.calling",
  ).length;
  const toolNames = Array.from(
    runtime.events.reduce((names, event) => {
      if (getDisplayType(event) !== "tool.calling") return names;
      const data = getTraceData(event.payload);
      const name =
        event.diagnostic?.tool?.name ??
        (typeof data.toolName === "string" ? data.toolName : undefined) ??
        (typeof data.label === "string" ? data.label : undefined);
      if (name) names.add(name);
      return names;
    }, new Set<string>()),
  );
  const slowWarnings = runtime.events.filter(
    (event) => event.diagnostic?.warning?.code === "slow",
  ).length;
  const errors = runtime.events
    .map((event) => ({ event, error: getTraceError(event) }))
    .filter(
      (
        item,
      ): item is {
        event: api.TraceEvent;
        error: NonNullable<typeof item.error>;
      } => item.error != null,
    );

  const filteredRuntimeEvents = useMemo(() => {
    const events = filterCategory
      ? runtime.events.filter(
          (event) => categorize(getDisplayType(event)) === filterCategory,
        )
      : runtime.events;
    return events;
  }, [runtime.events, filterCategory]);

  return (
    <div
      className={`border ${
        runtime.status === "completed"
          ? "border-emerald-500/15 bg-emerald-500/2"
          : runtime.status === "failed"
            ? "border-destructive/15 bg-destructive/2"
            : runtime.status === "interrupted"
              ? "border-amber-500/15 bg-amber-500/2"
              : "border-blue-500/15 bg-blue-500/2"
      }`}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="w-full rounded-(--radius-control) px-2.5 py-1.5 flex items-center gap-2 text-left hover:bg-muted/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {expanded ? (
          <ChevronDown
            aria-hidden="true"
            className="w-3 h-3 text-muted-foreground"
          />
        ) : (
          <ChevronRight
            aria-hidden="true"
            className="w-3 h-3 text-muted-foreground"
          />
        )}

        {runtime.status === "completed" ? (
          <CheckCircle2
            aria-hidden="true"
            className="w-3 h-3 shrink-0 text-emerald-600 dark:text-emerald-400"
          />
        ) : runtime.status === "failed" ? (
          <XCircle
            aria-hidden="true"
            className="w-3 h-3 shrink-0 text-destructive"
          />
        ) : runtime.status === "interrupted" ? (
          <AlertTriangle
            aria-hidden="true"
            className="w-3 h-3 shrink-0 text-amber-600 dark:text-amber-400"
          />
        ) : (
          <Loader2
            aria-hidden="true"
            className="w-3 h-3 shrink-0 text-blue-600 dark:text-blue-400 animate-spin"
          />
        )}
        <span className="sr-only">
          {t("debugger.runtimeStatusLabel", {
            status: t(`debugger.runtimeStatus.${runtime.status}`),
          })}
        </span>

        <span className="block flex-1 min-w-0">
          <span className="block font-mono text-xs font-medium truncate">
            {runtime.label}
          </span>
          {(runtime.pluginId !== runtime.runtimeId || runtime.stage) && (
            <span className="mt-0.5 block font-mono text-xs text-muted-foreground truncate">
              {[runtime.pluginId, runtime.stage].filter(Boolean).join(" · ")}
            </span>
          )}
          {toolNames.length > 0 && (
            <span className="mt-0.5 block font-mono text-xs text-violet-700/90 dark:text-violet-400/90 truncate">
              {toolNames.map((name) => `${name}()`).join(" · ")}
            </span>
          )}
          {errors[0] && (
            <span
              className={`mt-0.5 block text-xs truncate ${runtime.status === "failed" ? "text-destructive" : "text-amber-800 dark:text-amber-400"}`}
            >
              {getDisplayType(errors[0].event)}: {errors[0].error.message}
            </span>
          )}
        </span>

        <span className="flex items-center gap-2 text-xs text-muted-foreground shrink-0">
          {llmCalls > 0 && (
            <span className="flex items-center gap-0.5">
              <Zap
                aria-hidden="true"
                className="w-2.5 h-2.5 text-amber-800 dark:text-amber-400"
              />
              {llmCalls}
            </span>
          )}
          {toolCalls > 0 && (
            <span className="flex items-center gap-0.5">
              <Wrench
                aria-hidden="true"
                className="w-2.5 h-2.5 text-violet-700 dark:text-violet-400"
              />
              {toolCalls}
            </span>
          )}
          {slowWarnings > 0 && (
            <span
              className="flex items-center gap-0.5 text-amber-800 dark:text-amber-400"
              title={t("debugger.slowCalls", { count: slowWarnings })}
            >
              <AlertTriangle aria-hidden="true" className="w-2.5 h-2.5" />
              {slowWarnings}
            </span>
          )}
          <span className="font-mono">{duration}</span>
        </span>
      </button>

      {expanded && filteredRuntimeEvents.length > 0 && (
        <div className="border-t border-border/30 divide-y divide-border/30">
          {filteredRuntimeEvents.map((event) => (
            <EventRow
              key={traceEventIdentity(event)}
              event={event}
              compact
              selected={selectedEventId === traceEventIdentity(event)}
              onClick={() => onSelectEvent(event)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function EventRow({
  event,
  compact,
  selected,
  onClick,
}: {
  event: api.TraceEvent;
  compact?: boolean;
  selected?: boolean;
  onClick: () => void;
}) {
  const displayType = getDisplayType(event);

  const category = categorize(displayType);
  const style = CATEGORY_STYLES[category];
  const Icon = style.icon;
  const detail = extractDetail(event);
  const error = getTraceError(event);
  const warning = event.diagnostic?.warning?.code === "slow";
  const data = getTraceData(event.payload);
  const operationStartedAt =
    event.diagnostic?.startedAt ??
    (typeof data.startedAt === "string" ? data.startedAt : undefined);

  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={selected ? "true" : undefined}
      className={`w-full text-left flex items-center gap-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${
        compact ? "px-2.5 py-1" : "px-3 py-1.5"
      } ${
        selected
          ? "bg-primary/5 border-l-2 border-l-primary"
          : "hover:bg-muted/10 border-l-2 border-l-transparent"
      }`}
    >
      {error ? (
        <XCircle
          aria-hidden="true"
          className="w-3 h-3 shrink-0 text-destructive"
        />
      ) : warning ? (
        <AlertTriangle
          aria-hidden="true"
          className="w-3 h-3 shrink-0 text-amber-800 dark:text-amber-400"
        />
      ) : (
        <Icon
          aria-hidden="true"
          className={`w-3 h-3 shrink-0 ${style.color}`}
        />
      )}

      <span
        className={`font-mono text-xs ${error ? "text-destructive" : warning ? "text-amber-800 dark:text-amber-400" : style.color} shrink-0 min-w-30`}
      >
        {displayType}
      </span>

      {detail && (
        <span className="text-xs text-muted-foreground truncate flex-1 min-w-0">
          {detail}
        </span>
      )}

      <span className="text-xs text-muted-foreground/60 font-mono shrink-0 ml-auto">
        {fmtTime(operationStartedAt ?? event.timestamp)}
      </span>
    </button>
  );
}
