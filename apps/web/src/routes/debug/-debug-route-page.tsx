import { useTranslation } from "react-i18next";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  ChevronsUp,
  Filter,
  Gamepad2,
  Layers,
  Radio,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { useDebugPageData } from "./-debug-page-data.js";
import { DebugToolbar } from "./-debug-toolbar.js";
import { EventDetailPanel } from "./-event-detail-panel.js";
import { CostPanel } from "./-cost-panel.js";
import { SessionDataView } from "./-session-data-view.js";
import { SessionSidebar } from "./-session-sidebar.js";
import { TraceTimeline } from "./-trace-timeline.js";
import { traceEventIdentity } from "./-debug-helpers.js";
import { PluginDiagnosticsPanel } from "./-plugin-diagnostics-panel.js";
import type { DebugView } from "./-debug-page-model.js";

export function DebugRoutePage({
  sid,
  view,
  pluginId,
}: {
  sid?: string;
  view?: DebugView;
  pluginId?: string;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [pluginRefreshSignal, setPluginRefreshSignal] = useState(0);
  const {
    sessions,
    worldNames,
    selectedSessionId,
    visibleTurns,
    loading,
    refreshing,
    autoRefresh,
    filterCategory,
    expandedTurns,
    expandedRuntimes,
    selectedEvent,
    debugView,
    snapshotData,
    snapshotLoading,
    snapshotError,
    snapshotUpdatedAt,
    execution,
    traceDiscovery,
    totalEvents,
    storyTurnCount,
    isPartial,
    loadingOlder,
    selectSession,
    openSelectedSession,
    refresh,
    refreshSnapshot,
    loadOlder,
    loadAll,
    setAutoRefresh,
    setFilterCategory,
    setSelectedEvent,
    setDebugView,
    toggleTurn,
    toggleRuntime,
  } = useDebugPageData(sid, view, pluginId);

  useEffect(() => {
    setDebugView(view ?? "traces");
  }, [view, setDebugView]);

  const changeView = (nextView: DebugView) => {
    setDebugView(nextView);
    void navigate({
      to: "/debug",
      search: {
        sid: selectedSessionId ?? undefined,
        view: nextView === "traces" ? undefined : nextView,
        pluginId: nextView === "plugins" ? pluginId : undefined,
      },
    });
  };

  const changePluginFilter = (nextPluginId?: string) => {
    void navigate({
      to: "/debug",
      search: {
        sid: selectedSessionId ?? undefined,
        view: "plugins",
        pluginId: nextPluginId,
      },
      replace: true,
    });
  };

  return (
    <div className="flex h-full w-full flex-col border-t border-(--rule-color) overflow-hidden">
      <div
        className="ui-workspace-rule ui-workspace-content min-h-11 shrink-0 py-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2"
        style={{ background: "var(--surface-page)" }}
      >
        <div className="flex items-center gap-3">
          <h1 className="ui-title flex items-center gap-2 text-lg">
            <Terminal className="size-4 text-primary" aria-hidden="true" />
            {t("debugger.title")}
          </h1>
          {selectedSessionId && (
            <Badge
              variant="outline"
              className="font-mono text-xs"
              title={
                isPartial
                  ? t(
                      "debugger.windowedHint",
                      "Only the most recent trace window is loaded — counts are partial.",
                    )
                  : undefined
              }
            >
              {t("debugger.turn", { count: storyTurnCount })} · {totalEvents}{" "}
              {t("session.events")}
              {isPartial && (
                <span className="ml-1 opacity-70">
                  · {t("debugger.windowed", "window")}
                </span>
              )}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {selectedSessionId && (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 gap-1 px-2.5 text-xs text-muted-foreground"
              onClick={openSelectedSession}
            >
              <Gamepad2 className="w-3 h-3" />
              {t("debugger.toSession")}
            </Button>
          )}
          {selectedSessionId && isPartial && (
            <>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 gap-1 px-2.5 text-xs text-muted-foreground"
                onClick={loadOlder}
                disabled={loadingOlder}
              >
                <ChevronsUp
                  className={`w-3 h-3 ${loadingOlder ? "animate-pulse" : ""}`}
                />
                {t("debugger.loadOlder", "Load older")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 gap-1 px-2.5 text-xs text-muted-foreground"
                onClick={loadAll}
                disabled={loading}
              >
                <Layers className="w-3 h-3" />
                {t("debugger.loadAll", "Load all")}
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            className={`h-8 gap-1 px-2.5 text-xs ${autoRefresh ? "text-(--accent-success)" : "text-muted-foreground"}`}
            onClick={() => setAutoRefresh((value) => !value)}
            aria-pressed={autoRefresh}
          >
            <Radio
              className={`w-3 h-3 ${autoRefresh ? "animate-pulse" : ""}`}
            />
            {autoRefresh ? t("debugger.live") : t("debugger.auto")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 px-2.5 text-xs text-muted-foreground"
            onClick={() => {
              void refresh();
              if (debugView === "plugins")
                setPluginRefreshSignal((value) => value + 1);
            }}
            disabled={loading || refreshing || snapshotLoading}
            aria-label={t("debugger.refresh")}
            title={t("debugger.refresh")}
          >
            <RefreshCw
              className={`w-3 h-3 ${loading || refreshing || snapshotLoading ? "animate-spin" : ""}`}
            />
          </Button>
        </div>
      </div>

      {selectedSessionId && (
        <div className="shrink-0 border-b border-(--rule-color) bg-[color-mix(in_oklab,var(--surface-page)_82%,var(--surface-inset))] px-4 py-2">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-muted-foreground">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span className="ui-meta text-xs">
                {t("debugger.session", "Save")}
              </span>
              <span className="truncate font-mono text-foreground">
                {selectedSessionId}
              </span>
            </span>
            {isPartial && (
              <span
                className="inline-flex items-center gap-1.5 text-amber-800 dark:text-amber-400"
                title={t(
                  "debugger.windowedHint",
                  "Only the most recent trace window is loaded — counts are partial.",
                )}
              >
                <Layers className="h-3 w-3" />
                <span>{t("debugger.windowedBadge", "Partial window")}</span>
              </span>
            )}
            {debugView === "traces" && filterCategory && (
              <span className="inline-flex items-center gap-1.5">
                <Filter className="h-3 w-3 text-muted-foreground" />
                <span>{t(`debugger.category.${filterCategory}`)}</span>
              </span>
            )}
          </div>
        </div>
      )}

      <div className="flex flex-1 min-h-0 flex-col overflow-hidden sm:flex-row">
        {(sessions.length > 0 || !selectedSessionId) && (
          <SessionSidebar
            sessions={sessions}
            worldNames={worldNames}
            selectedSessionId={selectedSessionId}
            onSelectSession={selectSession}
          />
        )}

        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          <DebugToolbar
            debugView={debugView}
            filterCategory={filterCategory}
            hasSession={Boolean(selectedSessionId)}
            onDebugViewChange={changeView}
            onFilterCategoryChange={setFilterCategory}
          />

          <div className="relative flex flex-1 min-h-0 overflow-hidden">
            {debugView === "plugins" ? (
              <PluginDiagnosticsPanel
                sessionId={
                  sid && sid !== selectedSessionId ? null : selectedSessionId
                }
                pluginId={pluginId}
                autoRefresh={autoRefresh}
                refreshSignal={pluginRefreshSignal}
                onPluginFilterChange={changePluginFilter}
              />
            ) : debugView === "data" ? (
              <SessionDataView
                onRefresh={refreshSnapshot}
                selectedSessionId={selectedSessionId}
                snapshotData={snapshotData}
                snapshotLoading={snapshotLoading}
                snapshotError={snapshotError}
                snapshotUpdatedAt={snapshotUpdatedAt}
                traceDiscovery={traceDiscovery}
              />
            ) : debugView === "cost" ? (
              <CostPanel
                turns={visibleTurns}
                isPartial={isPartial}
                onLoadAll={loadAll}
              />
            ) : (
              <>
                <TraceTimeline
                  selectedSessionId={selectedSessionId}
                  execution={execution}
                  turns={visibleTurns}
                  loading={loading}
                  expandedTurns={expandedTurns}
                  expandedRuntimes={expandedRuntimes}
                  filterCategory={filterCategory}
                  selectedEventId={
                    selectedEvent
                      ? traceEventIdentity(selectedEvent)
                      : undefined
                  }
                  onToggleTurn={toggleTurn}
                  onToggleRuntime={toggleRuntime}
                  onSelectEvent={setSelectedEvent}
                />
                {selectedEvent && (
                  <EventDetailPanel
                    event={selectedEvent}
                    relatedEvents={
                      visibleTurns.find(
                        ({ turn }) => turn.turnId === selectedEvent.turnId,
                      )?.turn.events ?? []
                    }
                    onClose={() => setSelectedEvent(null)}
                  />
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
