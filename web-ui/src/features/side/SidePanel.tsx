import type { Json } from "#kernel";
import { ChevronDown, ExternalLink, Minimize2, RefreshCw, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { DebugReportView, ViewBlock, WorldInfo } from "@/api/client.ts";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.tsx";
import { viewBlockKeys } from "@/features/story/FormBlock.tsx";
import { BlockView, type ChooseHandler } from "@/features/story/Prose.tsx";
import { cn } from "@/lib/utils";
import { useApp, type GameCallResult } from "@/state/app.tsx";
import { FloatingPanel } from "./FloatingPanel.tsx";
import { RelationsGraph, type RelationsGraphData } from "./RelationsGraph.tsx";
import { StudioThemePreview } from "./StudioThemePreview.tsx";
import { StudioWorldWorkbench, type WorldWorkbenchDraft } from "./StudioWorldWorkbench.tsx";

const PANEL_WIDTH_KEY = "panelWidth";
const MIN_PANEL_WIDTH = 240;
const MAX_PANEL_WIDTH = 560;
const DEFAULT_PANEL_WIDTH = 320;

function maxAllowedWidth(): number {
  return Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.floor(window.innerWidth * 0.48)));
}

function clampPanelWidth(px: number): number {
  return Math.round(Math.max(MIN_PANEL_WIDTH, Math.min(maxAllowedWidth(), px)));
}

function readStoredPanelWidth(): number | null {
  try {
    const raw = localStorage.getItem(PANEL_WIDTH_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= MIN_PANEL_WIDTH ? clampPanelWidth(parsed) : null;
  } catch {
    return null;
  }
}

export type SidePanelProps = {
  world: WorldInfo | undefined;
  studioKind?: "world" | "theme" | "plugin";
  workbenchDraftRef?: RefObject<WorldWorkbenchDraft | null>;
  relationsPlugin?: string;
  encodedId: string;
  seen: number;
  status: readonly ViewBlock[];
  panel: readonly ViewBlock[];
  trends: ReadonlyMap<string, "up" | "down">;
  busy: boolean;
  pendingChoiceKey?: string | null;
  desktopOpen: boolean;
  mobileOpen: boolean;
  onMobileOpenChange: (open: boolean) => void;
  onChoose: ChooseHandler;
  callDirect: (name: string, input: Json, at?: number) => Promise<GameCallResult>;
};

type GraphState = {
  key: string;
  status: "idle" | "loading" | "ready" | "error";
  data: RelationsGraphData | null;
};

function isDeveloperModeEnabled(): boolean {
  try { return localStorage.getItem("developerMode") === "1"; } catch { return false; }
}

function SessionUsageCard({ encodedId, seen, onOpenSettings }: { encodedId: string; seen: number; onOpenSettings: (tab: string) => void }) {
  const { t } = useApp();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<DebugReportView | null>(null);
  const [error, setError] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [devEnabled, setDevEnabled] = useState(isDeveloperModeEnabled);

  useEffect(() => {
    const sync = () => setDevEnabled(isDeveloperModeEnabled());
    window.addEventListener("covel:dev-mode", sync);
    window.addEventListener("covel:settings", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("covel:dev-mode", sync);
      window.removeEventListener("covel:settings", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const ac = new AbortController();
    setLoading(true);
    setError(false);
    void fetch(`/debug?game=${encodedId}&summary=1`, { signal: ac.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as DebugReportView;
      })
      .then((data) => {
        if (!ac.signal.aborted) setReport(data);
      })
      .catch(() => {
        if (!ac.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [open, encodedId, seen, reloadTick]);

  const fmtCost = (cost?: number) => (cost === undefined ? t("debug_unpriced") : `$${cost < 0.01 ? cost.toFixed(5) : cost.toFixed(4)}`);
  const totals = report?.totals;
  const okCalls = totals ? Math.max(0, totals.calls - totals.failed) : 0;
  const reportedCalls = totals?.reportedCalls ?? okCalls;
  const pricedCalls = totals?.pricedCalls ?? 0;
  const costLabel = !totals
    ? ""
    : totals.cost === undefined
      ? t("debug_unpriced")
      : pricedCalls < okCalls
        ? `~${fmtCost(totals.cost)} (${pricedCalls}/${okCalls})`
        : fmtCost(totals.cost);

  return (
    <section
      data-slot="side-card"
      className="card min-w-0 rounded-md border border-transparent bg-card p-3 shadow-[var(--card-shadow)]"
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="xs" className="w-full justify-between px-1 text-xs font-medium text-foreground">
            <span>{t("usage_summary")}</span>
            <ChevronDown className={cn("size-3.5 text-muted-foreground transition-transform", open && "rotate-180")} aria-hidden="true" />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 pt-2 text-xs text-muted-foreground">
          {error ? (
            <p className="text-destructive">{t("unavailable")}</p>
          ) : !totals ? (
            <p>{t("loading")}</p>
          ) : totals.calls === 0 ? (
            <p>{t("debug_empty")}</p>
          ) : (
            <div className="covel-tabular space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2 text-foreground">
                <span>{t("debug_calls_count", { count: totals.calls })}</span>
                <span className="font-mono">{costLabel}</span>
              </div>
              {reportedCalls > 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {`${t("debug_input", { count: totals.input })} / ${t("debug_output", { count: totals.output })}${reportedCalls < okCalls ? ` (${reportedCalls}/${okCalls})` : ""}`}
                  </span>
                  {totals.input > 0 ? <span>{`${t("debug_cache")} ${totals.cacheShare}%`}</span> : null}
                </div>
              ) : null}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1">
            <Button type="button" variant="ghost" size="xs" disabled={loading} onClick={() => setReloadTick((n) => n + 1)}>
              <RefreshCw className={cn(loading && "animate-spin")} aria-hidden="true" />
              {t("debug_refresh")}
            </Button>
            <Button type="button" variant="secondary" size="xs" onClick={() => onOpenSettings(devEnabled ? "developer" : "general")}>
              {t(devEnabled ? "developer" : "developer_mode")}
            </Button>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}

/**
 * Collapsible, drag-resizable desktop right rail (`>= 64rem`) paired with a mobile Radix Sheet (`< 64rem`),
 * unread tab indicators, session-bridged Relations Graph loading, and detachable FloatingPanel pop-out.
 */
export function SidePanel({
  world,
  studioKind,
  workbenchDraftRef,
  relationsPlugin,
  encodedId,
  seen,
  status,
  panel,
  trends,
  busy,
  pendingChoiceKey = null,
  desktopOpen,
  mobileOpen,
  onMobileOpenChange,
  onChoose,
  callDirect,
}: SidePanelProps) {
  const { info, openSettings, t } = useApp();

  const asideRef = useRef<HTMLElement | null>(null);
  const [selectedTab, setSelectedTab] = useState("");
  const [poppedTab, setPoppedTab] = useState<string | null>(null);
  const [unreadTabs, setUnreadTabs] = useState<ReadonlySet<string>>(() => new Set());
  const [graphState, setGraphState] = useState<GraphState>({ key: "", status: "idle", data: null });
  const [graphRetry, setGraphRetry] = useState(0);

  const [userWidth, setUserWidth] = useState<number | null>(readStoredPanelWidth);
  const [measuredWidth, setMeasuredWidth] = useState<number>(() => readStoredPanelWidth() ?? DEFAULT_PANEL_WIDTH);
  const [dragging, setDragging] = useState(false);
  const [maxWidth, setMaxWidth] = useState<number>(maxAllowedWidth);
  const dragRef = useRef<{ startX: number; startWidth: number; rtl: boolean } | null>(null);

  const grouped = useMemo(() => {
    const map = new Map<string, ViewBlock[]>();
    for (const item of panel) {
      if (item.block.type === "sound") continue;
      const list = map.get(item.plugin);
      if (list) list.push(item);
      else map.set(item.plugin, [item]);
    }
    return map;
  }, [panel]);

  const tabIds = useMemo(() => [...grouped.keys(), ...(world ? ["__world__"] : [])], [grouped, world]);
  const activeTab = tabIds.includes(selectedTab) ? selectedTab : (tabIds[0] ?? "");
  const activePopped = poppedTab && tabIds.includes(poppedTab) ? poppedTab : null;

  /* Track per-plugin tab digests after live turns (`seen` increments) to flag unseen background tab updates. */
  const prevDigestsRef = useRef<Map<string, string>>(new Map());
  const prevSeenRef = useRef<number>(0);
  const prevGameRef = useRef<string>(encodedId);
  useEffect(() => {
    const nextDigests = new Map<string, string>();
    for (const [id, blocks] of grouped) {
      nextDigests.set(id, JSON.stringify(blocks));
    }
    if (prevGameRef.current !== encodedId) {
      prevGameRef.current = encodedId;
      prevDigestsRef.current = nextDigests;
      prevSeenRef.current = seen;
      setUnreadTabs(new Set());
      return;
    }
    const prevSeen = prevSeenRef.current;
    if (seen > prevSeen && prevSeen > 0) {
      const changed: string[] = [];
      for (const [id, digest] of nextDigests) {
        const prev = prevDigestsRef.current.get(id);
        if (prev !== digest && id !== activeTab && id !== activePopped) {
          changed.push(id);
        }
      }
      if (changed.length > 0) {
        setUnreadTabs((prev) => {
          const next = new Set(prev);
          for (const id of changed) next.add(id);
          return next;
        });
      }
    }
    prevDigestsRef.current = nextDigests;
    prevSeenRef.current = seen;
  }, [encodedId, grouped, seen, activeTab, activePopped]);

  const handleSelectTab = useCallback((nextTab: string) => {
    setSelectedTab(nextTab);
    setUnreadTabs((prev) => {
      if (!prev.has(nextTab)) return prev;
      const next = new Set(prev);
      next.delete(nextTab);
      return next;
    });
  }, []);

  const handlePopOut = useCallback(
    (tabId: string) => {
      setPoppedTab(tabId);
      setUnreadTabs((prev) => {
        if (!prev.has(tabId)) return prev;
        const next = new Set(prev);
        next.delete(tabId);
        return next;
      });
      const fallbackDocked = tabIds.find((id) => id !== tabId);
      if (fallbackDocked) setSelectedTab(fallbackDocked);
    },
    [tabIds],
  );

  const handleDock = useCallback(() => {
    if (activePopped) handleSelectTab(activePopped);
    setPoppedTab(null);
  }, [activePopped, handleSelectTab]);

  /* Load relations graph through `relations@1` contract capability, refreshing whenever `seen` advances. */
  const relationsBlocks = relationsPlugin ? grouped.get(relationsPlugin) : undefined;
  const graphKey = relationsPlugin ? `${encodedId}:${relationsPlugin}:${seen}` : "";
  const needGraph = Boolean(
    relationsPlugin &&
    encodedId &&
    (activeTab === relationsPlugin || activePopped === relationsPlugin) &&
    relationsBlocks &&
    relationsBlocks.length > 0,
  );

  useEffect(() => {
    if (!needGraph) return;
    let alive = true;
    setGraphState((prev) =>
      prev.key === graphKey && prev.status === "ready"
        ? prev
        : { key: graphKey, status: "loading", data: null },
    );
    void callDirect("relations@1/list", null, seen).then((res) => {
      if (!alive) return;
      if (res.ok && res.value && typeof res.value === "object" && "nodes" in res.value) {
        setGraphState({ key: graphKey, status: "ready", data: res.value as RelationsGraphData });
      } else {
        setGraphState({ key: graphKey, status: "error", data: null });
      }
    });
    return () => {
      alive = false;
    };
  }, [needGraph, encodedId, relationsPlugin, seen, graphKey, graphRetry, callDirect]);

  const commitWidth = useCallback((next: number | null) => {
    if (next === null) {
      setUserWidth(null);
      try { localStorage.removeItem(PANEL_WIDTH_KEY); } catch {}
      return;
    }
    const clamped = clampPanelWidth(next);
    setUserWidth(clamped);
    setMeasuredWidth(clamped);
    try { localStorage.setItem(PANEL_WIDTH_KEY, String(clamped)); } catch {}
  }, []);

  const hasSideContent =
    status.length > 0 ||
    panel.some((item) => item.block.type !== "sound") ||
    Boolean(world);

  /* Apply persisted user width via CSSOM custom property & maintain concrete `aria-valuenow`. */
  useLayoutEffect(() => {
    const el = asideRef.current;
    if (!el) return;
    if (userWidth !== null) el.style.setProperty("--user-panel-width", `${clampPanelWidth(userWidth)}px`);
    else el.style.removeProperty("--user-panel-width");
    const rect = el.getBoundingClientRect().width;
    if (rect > 0) setMeasuredWidth(Math.round(rect));
  }, [userWidth, maxWidth, desktopOpen, hasSideContent]);

  /* Keep bounds, floating panel & mobile Sheet synchronized across viewport resizes. */
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 64rem)");
    if (!mq.matches) setPoppedTab(null);
    const onMqChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        onMobileOpenChange(false);
      } else {
        setPoppedTab(null);
      }
    };
    const onResize = () => {
      setMaxWidth(maxAllowedWidth());
      if (!mq.matches) setPoppedTab(null);
      const rect = asideRef.current?.getBoundingClientRect().width;
      if (rect && rect > 0) setMeasuredWidth(Math.round(rect));
    };
    mq.addEventListener("change", onMqChange);
    window.addEventListener("resize", onResize);
    return () => {
      mq.removeEventListener("change", onMqChange);
      window.removeEventListener("resize", onResize);
    };
  }, [onMobileOpenChange]);

  const currentMeasuredWidth = () => {
    if (userWidth !== null) return clampPanelWidth(userWidth);
    const rect = asideRef.current?.getBoundingClientRect().width;
    return rect && rect > 0 ? Math.round(rect) : measuredWidth;
  };

  const tabTitle = useCallback(
    (id: string) => (id === "__world__" ? t("world") : id === "official.studio" ? t("studio_title") : (info?.plugins.find((p) => p.id === id)?.title ?? id)),
    [info?.plugins, t],
  );

  const loadingLabel = t("asset_loading");
  const failedLabel = t("asset_failed");
  const relationsTitle = relationsPlugin ? tabTitle(relationsPlugin) : "";

  const statusKeys = useMemo(() => viewBlockKeys(status, "status:"), [status]);

  const renderBlock = (item: ViewBlock, key: string) => (
    <BlockView
      key={key}
      block={item.block}
      plugin={item.plugin}
      trends={trends}
      disabled={busy}
      pendingChoiceKey={pendingChoiceKey}
      onChoose={onChoose}
      loadingLabel={loadingLabel}
      failedLabel={failedLabel}
    />
  );

  const renderTab = (id: string) => {
    if (id === "__world__" && world) {
      return (
        <div className="space-y-3">
          <section
            data-slot="side-card"
            className="card min-w-0 space-y-2.5 overflow-hidden rounded-md border border-transparent bg-card p-3.5 shadow-[var(--card-shadow)]"
          >
            {world.cover ? (
              <div className="overflow-hidden rounded-sm border border-border/60">
                <img src={`/worlds/${world.cover}`} alt="" className="world-tab-cover aspect-[16/10] w-full object-cover" />
              </div>
            ) : null}
            <h2 className="break-words text-sm font-semibold text-foreground">{world.title}</h2>
            {world.summary ? <p className="break-words text-xs leading-relaxed text-muted-foreground">{world.summary}</p> : null}
          </section>
          {info?.canDebug && !info.publicMode && !studioKind ? (
            <SessionUsageCard encodedId={encodedId} seen={seen} onOpenSettings={openSettings} />
          ) : null}
        </div>
      );
    }
    const isRelationsTab = Boolean(relationsPlugin && id === relationsPlugin);
    const graphMatches = graphState.key === graphKey;
    const graphData = graphMatches ? graphState.data : null;
    const items = isRelationsTab && graphData && graphData.nodes.length > 0
      ? (grouped.get(id) ?? []).filter((item) => item.block.type !== "card")
      : (grouped.get(id) ?? []);
    const keys = viewBlockKeys(items, `panel:${id}:`);
    return (
      <>
        {isRelationsTab ? (
          graphData && graphData.nodes.length > 0 ? (
            <RelationsGraph data={graphData} title={relationsTitle} pluginId={relationsPlugin} />
          ) : graphMatches && graphState.status === "error" ? (
            <div data-slot="relations-error" className="flex items-center justify-between gap-2 rounded-md border border-border bg-secondary/40 px-3 py-2 text-xs text-muted-foreground">
              <span>{t("unavailable")}</span>
              <Button variant="secondary" size="xs" onClick={() => setGraphRetry((n) => n + 1)}>
                <RotateCcw aria-hidden="true" />
                {t("retry")}
              </Button>
            </div>
          ) : graphMatches && graphState.status === "loading" ? (
            <div data-slot="relations-loading" aria-busy="true" className="covel-shimmer h-28 rounded-md border border-border/60" />
          ) : null
        ) : null}
        {id === "official.studio" && studioKind === "world" ? (
          <StudioWorldWorkbench key={encodedId} encodedId={encodedId} seen={seen} busy={busy} draftRef={workbenchDraftRef} onChoose={onChoose} callDirect={callDirect} />
        ) : null}
        {items.map((item, idx) => renderBlock(item, keys[idx]!))}
        {id === "official.studio" && studioKind === "theme" ? (
          <StudioThemePreview key={encodedId} encodedId={encodedId} seen={seen} callDirect={callDirect} />
        ) : null}
      </>
    );
  };

  const renderSideBody = (allowPopOut: boolean) => (
    <div className="@container/side flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
      {status.length > 0 ? (
        <div className="side-status max-h-[30vh] min-w-0 space-y-2.5 overflow-y-auto border-b border-border p-3.5">
          {status.map((item, i) => renderBlock(item, statusKeys[i]!))}
        </div>
      ) : null}

      {tabIds.length > 0 ? (
        <Tabs value={activeTab} onValueChange={handleSelectTab} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex items-start justify-between gap-1.5 border-b border-border px-3 py-2">
            <TabsList
              data-slot="side-tabs"
              className="side-tabs flex h-auto min-w-0 flex-1 flex-wrap justify-start gap-1 border-0 bg-transparent p-0"
            >
              {tabIds.map((id) => {
                const unread = unreadTabs.has(id) && id !== activeTab && id !== activePopped;
                return (
                  <TabsTrigger
                    key={id}
                    value={id}
                    className="max-w-full truncate rounded-sm border border-transparent px-2.5 py-1 text-xs data-[state=active]:border-primary/40 data-[state=active]:bg-primary/12 data-[state=active]:text-foreground data-[state=active]:shadow-none"
                  >
                    <span className="truncate">{tabTitle(id)}</span>
                    {unread ? (
                      <span
                        data-slot="tab-unread"
                        aria-label={t("unread_updates")}
                        title={t("unread_updates")}
                        className="ms-1.5 inline-block size-1.5 shrink-0 rounded-full bg-primary"
                      />
                    ) : null}
                  </TabsTrigger>
                );
              })}
            </TabsList>
            {allowPopOut && activeTab ? (
              <IconButton
                variant="ghost"
                size="icon-sm"
                data-slot="panel-pop-out"
                aria-label={activePopped === activeTab ? t("panel_dock") : t("panel_pop_out")}
                onClick={() => (activePopped === activeTab ? handleDock() : handlePopOut(activeTab))}
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                {activePopped === activeTab ? (
                  <Minimize2 aria-hidden="true" />
                ) : (
                  <ExternalLink aria-hidden="true" />
                )}
              </IconButton>
            ) : null}
          </div>

          <ScrollArea className="side-body min-h-0 min-w-0 flex-1 overflow-x-hidden px-3.5 py-3">
            {tabIds.map((id) => (
              <TabsContent key={id} value={id} className="mt-0 min-w-0 space-y-3">
                {allowPopOut && activePopped === id ? (
                  <div
                    data-slot="floating-placeholder"
                    className="flex flex-col items-start gap-2 rounded-md border border-dashed border-border bg-secondary/35 p-3.5 text-xs text-muted-foreground"
                  >
                    <span>{t("panel_floating")}</span>
                    <Button variant="secondary" size="xs" onClick={handleDock}>
                      <Minimize2 aria-hidden="true" />
                      {t("panel_dock")}
                    </Button>
                  </div>
                ) : (
                  renderTab(id)
                )}
              </TabsContent>
            ))}
          </ScrollArea>
        </Tabs>
      ) : null}
    </div>
  );

  return (
    <>
      {desktopOpen && hasSideContent ? (
        <aside
          ref={asideRef}
          aria-label={t("panel")}
          data-slot="side-panel"
          className="covel-side-panel relative hidden min-h-0 shrink-0 flex-col border-s border-border bg-card lg:flex"
        >
          {/* Tactile start-edge drag & RTL-aware keyboard resize handle (double-click or Home resets to theme --panel-width) */}
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t("panel")}
            aria-valuemin={MIN_PANEL_WIDTH}
            aria-valuemax={maxWidth}
            aria-valuenow={measuredWidth}
            data-slot="side-resize-handle"
            data-dragging={dragging ? "true" : undefined}
            onDoubleClick={() => commitWidth(null)}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              const rtl = getComputedStyle(document.documentElement).direction === "rtl";
              dragRef.current = { startX: e.clientX, startWidth: currentMeasuredWidth(), rtl };
              setDragging(true);
            }}
            onPointerMove={(e) => {
              const drag = dragRef.current;
              if (!drag) return;
              const delta = drag.rtl ? e.clientX - drag.startX : drag.startX - e.clientX;
              const next = clampPanelWidth(drag.startWidth + delta);
              setUserWidth(next);
              setMeasuredWidth(next);
            }}
            onPointerUp={(e) => {
              if (!dragRef.current) return;
              const drag = dragRef.current;
              dragRef.current = null;
              setDragging(false);
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
              const delta = drag.rtl ? e.clientX - drag.startX : drag.startX - e.clientX;
              commitWidth(drag.startWidth + delta);
            }}
            onPointerCancel={() => {
              dragRef.current = null;
              setDragging(false);
            }}
            onKeyDown={(e) => {
              const step = e.shiftKey ? 40 : 16;
              const rtl = getComputedStyle(document.documentElement).direction === "rtl";
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                commitWidth(currentMeasuredWidth() + (rtl ? -step : step));
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                commitWidth(currentMeasuredWidth() + (rtl ? step : -step));
              } else if (e.key === "Home") {
                e.preventDefault();
                commitWidth(null);
              }
            }}
            className={cn(
              "group/resize absolute inset-y-0 -start-1 z-20 flex w-2.5 cursor-col-resize touch-none items-center justify-center outline-none",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "h-full w-0.5 rounded-full transition-colors duration-[var(--dur-fast)]",
                dragging
                  ? "w-0.5 bg-primary"
                  : "bg-transparent group-hover/resize:bg-primary/65 group-focus-visible/resize:bg-primary",
              )}
            />
          </div>

          {renderSideBody(true)}
        </aside>
      ) : null}

      {activePopped ? (
        <FloatingPanel
          title={tabTitle(activePopped)}
          pluginId={activePopped}
          dockedWidth={desktopOpen && hasSideContent ? measuredWidth : 0}
          onDock={handleDock}
        >
          {renderTab(activePopped)}
        </FloatingPanel>
      ) : null}

      <Sheet open={mobileOpen} onOpenChange={onMobileOpenChange}>
        <SheetContent side="right" closeLabel={t("close")} className="p-0 lg:hidden">
          <SheetHeader>
            <SheetTitle>{t("panel")}</SheetTitle>
          </SheetHeader>
          {renderSideBody(false)}
        </SheetContent>
      </Sheet>
    </>
  );
}
