import type { Result } from "#kernel";
import { useEffect, useMemo, useState } from "react";
import { postApi, type ViewBlock, type WorldInfo } from "@/api/client.ts";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.tsx";
import { BlockView, type ChooseHandler } from "@/features/story/Prose.tsx";
import { useApp } from "@/state/app.tsx";
import { RelationsGraph, type RelationsGraphData } from "./RelationsGraph.tsx";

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
    <div className="@container/side flex min-h-0 flex-1 flex-col">
      {status.length > 0 ? (
        <div className="side-status space-y-2.5 border-b border-border p-3.5">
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
        <Tabs value={activeTab} onValueChange={setSelectedTab} className="flex min-h-0 flex-1 flex-col">
          <div className="border-b border-border px-3 py-2">
            <TabsList className="side-tabs flex h-auto w-full flex-wrap justify-start gap-1">
              {tabIds.map((id) => (
                <TabsTrigger key={id} value={id} className="max-w-full truncate">
                  {id === "__world__" ? t("world") : (info?.plugins.find((p) => p.id === id)?.title ?? id)}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <ScrollArea className="side-body min-h-0 flex-1 px-3.5 py-3">
            {tabIds.map((id) => (
              <TabsContent key={id} value={id} className="mt-0 space-y-3">
                {id === "__world__" && world ? (
                  <section className="card space-y-2.5 rounded-md border border-border bg-card p-3.5 shadow-[var(--shadow-sm)]">
                    {world.cover ? (
                      <div className="overflow-hidden rounded-sm border border-border/60">
                        <img
                          src={`/worlds/${world.cover}`}
                          alt=""
                          className="world-tab-cover aspect-[16/10] w-full object-cover"
                        />
                      </div>
                    ) : null}
                    <h2 className="text-sm font-semibold tracking-tight text-foreground">{world.title}</h2>
                    {world.summary ? (
                      <p className="text-xs leading-relaxed text-muted-foreground">{world.summary}</p>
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

/** Collapsible desktop right rail (`>= 64rem`) paired with a mobile Radix Sheet (`< 64rem`). */
export function SidePanel(props: SidePanelProps) {
  const { t } = useApp();
  const { desktopOpen, mobileOpen, onMobileOpenChange, ...bodyProps } = props;

  /* Close mobile Sheet automatically when resizing up to desktop (`>= 64rem`). */
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 64rem)");
    const onChange = (e: MediaQueryListEvent) => {
      if (e.matches) onMobileOpenChange(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [onMobileOpenChange]);

  const hasSideContent =
    bodyProps.status.length > 0 ||
    bodyProps.panel.some((item) => item.block.type !== "sound") ||
    Boolean(bodyProps.world);

  return (
    <>
      {desktopOpen && hasSideContent ? (
        <aside
          aria-label={t("panel")}
          className="hidden min-h-0 w-[var(--panel-width)] shrink-0 flex-col border-s border-border bg-card/75 backdrop-blur-sm lg:flex"
        >
          <SideBody {...bodyProps} />
        </aside>
      ) : null}

      <Sheet open={mobileOpen} onOpenChange={onMobileOpenChange}>
        {mobileOpen ? (
          <SheetContent side="right" closeLabel={t("close")} className="p-0 lg:hidden">
            <SheetHeader>
              <SheetTitle>{t("panel")}</SheetTitle>
            </SheetHeader>
            <SideBody {...bodyProps} />
          </SheetContent>
        ) : null}
      </Sheet>
    </>
  );
}
