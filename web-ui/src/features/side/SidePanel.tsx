import type { Result } from "#kernel";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { postApi, type ViewBlock, type WorldInfo } from "@/api/client.ts";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.tsx";
import { BlockView, type ChooseHandler } from "@/features/story/Prose.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { RelationsGraph, type RelationsGraphData } from "./RelationsGraph.tsx";

const PANEL_WIDTH_KEY = "panelWidth";
const MIN_PANEL_WIDTH = 240;
const MAX_PANEL_WIDTH = 560;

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
  encodedId: string;
  status: readonly ViewBlock[];
  panel: readonly ViewBlock[];
  trends: ReadonlyMap<string, "up" | "down">;
  busy: boolean;
  desktopOpen: boolean;
  mobileOpen: boolean;
  onMobileOpenChange: (open: boolean) => void;
  onChoose: ChooseHandler;
};

function SideBody({
  world,
  encodedId,
  status,
  panel,
  trends,
  busy,
  onChoose,
}: Omit<SidePanelProps, "desktopOpen" | "mobileOpen" | "onMobileOpenChange">) {
  const { info, t } = useApp();
  const [selectedTab, setSelectedTab] = useState("");
  const [graphState, setGraphState] = useState<{ key: string; data: RelationsGraphData | null }>({ key: "", data: null });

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

  const relationsBlocks = grouped.get("official.relations");
  const graphKey = `${encodedId}:${relationsBlocks?.length ?? 0}:${JSON.stringify(relationsBlocks ?? [])}`;
  const needGraph = activeTab === "official.relations" && Boolean(relationsBlocks && relationsBlocks.length > 0 && encodedId);

  useEffect(() => {
    if (!needGraph) return;
    const ac = new AbortController();
    void postApi<Result>(
      `/games/${encodedId}/call`,
      { name: "relations@1/list", input: null, request: crypto.randomUUID() },
      ac.signal,
    ).then((res) => {
      if (ac.signal.aborted) return;
      if (res && "ok" in res && res.ok && res.value && typeof res.value === "object" && "nodes" in res.value) {
        setGraphState({ key: graphKey, data: res.value as RelationsGraphData });
      }
    });
    return () => ac.abort();
  }, [needGraph, encodedId, graphKey]);

  const loadingLabel = t("asset_loading");
  const failedLabel = t("asset_failed");
  const relationsTitle = info?.plugins.find((p) => p.id === "official.relations")?.title ?? "official.relations";
  const graphData = graphState.key === graphKey ? graphState.data : null;

  return (
    <div className="@container/side flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
      {status.length > 0 ? (
        <div className="side-status min-w-0 space-y-2.5 border-b border-border p-3.5">
          {status.map((item, i) => (
            <BlockView
              key={`${item.plugin}-${i}`}
              block={item.block}
              plugin={item.plugin}
              trends={trends}
              disabled={busy}
              onChoose={onChoose}
              loadingLabel={loadingLabel}
              failedLabel={failedLabel}
            />
          ))}
        </div>
      ) : null}

      {tabIds.length > 0 ? (
        <Tabs value={activeTab} onValueChange={setSelectedTab} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="border-b border-border px-3 py-2">
            <TabsList
              data-slot="side-tabs"
              className="side-tabs flex h-auto w-full flex-wrap justify-start gap-1 bg-transparent p-0"
            >
              {tabIds.map((id) => (
                <TabsTrigger
                  key={id}
                  value={id}
                  className="max-w-full truncate rounded-sm border border-transparent px-2.5 py-1 text-xs data-[state=active]:border-primary/40 data-[state=active]:bg-primary/12 data-[state=active]:text-foreground data-[state=active]:shadow-none"
                >
                  {id === "__world__" ? t("world") : (info?.plugins.find((p) => p.id === id)?.title ?? id)}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <ScrollArea className="side-body min-h-0 min-w-0 flex-1 overflow-x-hidden px-3.5 py-3">
            {tabIds.map((id) => (
              <TabsContent key={id} value={id} className="mt-0 min-w-0 space-y-3">
                {id === "__world__" && world ? (
                  <section
                    data-slot="side-card"
                    className="card min-w-0 space-y-2.5 overflow-hidden rounded-md border border-border bg-card p-3.5 shadow-[var(--card-shadow)]"
                  >
                    {world.cover ? (
                      <div className="overflow-hidden rounded-sm border border-border/60">
                        <img
                          src={`/worlds/${world.cover}`}
                          alt=""
                          className="world-tab-cover aspect-[16/10] w-full object-cover"
                        />
                      </div>
                    ) : null}
                    <h2 className="break-words text-sm font-semibold tracking-tight text-foreground">{world.title}</h2>
                    {world.summary ? (
                      <p className="break-words text-xs leading-relaxed text-muted-foreground">{world.summary}</p>
                    ) : null}
                  </section>
                ) : (
                  <>
                    {id === "official.relations" && graphData && graphData.nodes.length > 0 ? (
                      <RelationsGraph data={graphData} title={relationsTitle} />
                    ) : null}
                    {(grouped.get(id) ?? []).map((item, idx) => (
                      <BlockView
                        key={`${item.plugin}-${idx}`}
                        block={item.block}
                        plugin={item.plugin}
                        trends={trends}
                        disabled={busy}
                        onChoose={onChoose}
                        loadingLabel={loadingLabel}
                        failedLabel={failedLabel}
                      />
                    ))}
                  </>
                )}
              </TabsContent>
            ))}
          </ScrollArea>
        </Tabs>
      ) : null}
    </div>
  );
}

/** Collapsible, drag-resizable desktop right rail (`>= 64rem`) paired with a mobile Radix Sheet (`< 64rem`). */
export function SidePanel(props: SidePanelProps) {
  const { t } = useApp();
  const { desktopOpen, mobileOpen, onMobileOpenChange, ...bodyProps } = props;

  const asideRef = useRef<HTMLElement | null>(null);
  const [userWidth, setUserWidth] = useState<number | null>(readStoredPanelWidth);
  const [dragging, setDragging] = useState(false);
  const [maxWidth, setMaxWidth] = useState<number>(maxAllowedWidth);
  const dragRef = useRef<{ startX: number; startWidth: number; rtl: boolean } | null>(null);

  const commitWidth = useCallback((next: number | null) => {
    if (next === null) {
      setUserWidth(null);
      try { localStorage.removeItem(PANEL_WIDTH_KEY); } catch {}
      return;
    }
    const clamped = clampPanelWidth(next);
    setUserWidth(clamped);
    try { localStorage.setItem(PANEL_WIDTH_KEY, String(clamped)); } catch {}
  }, []);

  /* Apply persisted user width via CSSOM custom property (strictly CSP-compliant, zero <style> tags). */
  useLayoutEffect(() => {
    const el = asideRef.current;
    if (!el) return;
    if (userWidth !== null) el.style.setProperty("--user-panel-width", `${clampPanelWidth(userWidth)}px`);
    else el.style.removeProperty("--user-panel-width");
  }, [userWidth, desktopOpen]);

  /* Keep bounds & mobile Sheet synchronized across viewport resizes. */
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 64rem)");
    const onMqChange = (e: MediaQueryListEvent) => {
      if (e.matches) onMobileOpenChange(false);
    };
    const onResize = () => {
      setMaxWidth(maxAllowedWidth());
      setUserWidth((prev) => (prev === null ? null : clampPanelWidth(prev)));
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
    return rect && rect > 0 ? Math.round(rect) : 320;
  };

  const hasSideContent =
    bodyProps.status.length > 0 ||
    bodyProps.panel.some((item) => item.block.type !== "sound") ||
    Boolean(bodyProps.world);

  return (
    <>
      {desktopOpen && hasSideContent ? (
        <aside
          ref={asideRef}
          aria-label={t("panel")}
          data-slot="side-panel"
          className="covel-side-panel relative hidden min-h-0 shrink-0 flex-col border-s border-border bg-card/75 backdrop-blur-sm lg:flex"
        >
          {/* Tactile left-edge drag & keyboard resize handle (double-click or Home resets to theme --panel-width) */}
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t("panel")}
            aria-valuemin={MIN_PANEL_WIDTH}
            aria-valuemax={maxWidth}
            aria-valuenow={userWidth ?? undefined}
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
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                commitWidth(currentMeasuredWidth() + step);
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                commitWidth(currentMeasuredWidth() - step);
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

          <SideBody {...bodyProps} />
        </aside>
      ) : null}

      <Sheet open={mobileOpen} onOpenChange={onMobileOpenChange}>
        <SheetContent side="right" closeLabel={t("close")} className="p-0 lg:hidden">
          <SheetHeader>
            <SheetTitle>{t("panel")}</SheetTitle>
          </SheetHeader>
          <SideBody {...bodyProps} />
        </SheetContent>
      </Sheet>
    </>
  );
}
