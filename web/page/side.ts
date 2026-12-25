import type { Result } from "#kernel";
import type { ViewBlock } from "../messages.ts";
import { el, ICONS, svgIcon } from "./dom.ts";
import { drawRelationsGraph, type RelationsGraphData } from "./relations-graph.ts";
import { post, state, t, type WorldInfo } from "./start.ts";
import { drawBlock, type ChooseHandler } from "./story.ts";

export function createSide(options: {
  world: WorldInfo | undefined;
  onChoose: ChooseHandler;
  signal: AbortSignal;
}) {
  const { world, onChoose, signal } = options;
  const sideStatus = el("div", { className: "side-status" });
  const sideTabs = el("div", { className: "side-tabs", role: "tablist" });
  const sideBody = el("div", { className: "side-body", role: "tabpanel" });
  const panel = el("aside", {}, sideStatus, sideTabs, sideBody);
  let activeTab = "";
  let lastPanel: ViewBlock[] = [];
  let mainEl: HTMLElement | undefined;
  let graphReq = 0;

  const drawerBody = el("div", { className: "drawer-body" });
  const drawer: HTMLDialogElement = el(
    "dialog",
    {
      className: "drawer",
      ariaLabel: t("panel"),
      onclick: (event) => event.target === drawer && drawer.close(),
      onclose: () => {
        mainEl?.append(panel);
        panelButton.ariaExpanded = "false";
      },
    },
    el("div", {}, el("div", { className: "drawer-head" }, el("h2", { textContent: t("panel") }), el("button", { textContent: t("close"), onclick: () => drawer.close() })), drawerBody),
  );
  const panelButton = el(
    "button",
    {
      type: "button",
      className: "icon-btn panel-toggle",
      ariaLabel: t("toggle_panel"),
      title: t("toggle_panel"),
      onclick: () => {
        if (matchMedia("(min-width: 64rem)").matches) {
          const closed = mainEl?.classList.toggle("panel-closed") ?? false;
          localStorage.setItem("panelClosed", closed ? "1" : "0");
        } else {
          drawerBody.append(panel);
          panelButton.ariaExpanded = "true";
          drawer.showModal();
        }
      },
    },
    svgIcon(ICONS.panel),
  );

  matchMedia("(min-width: 64rem)").addEventListener("change", (event) => event.matches && drawer.open && drawer.close(), { signal });

  function renderTabs(items: ViewBlock[], shares?: Map<string, number>, nextShares?: Map<string, number>): void {
    lastPanel = items;
    const grouped = Map.groupBy(items.filter((item) => item.block.type !== "sound"), (item) => item.plugin);
    const tabIds = [...grouped.keys(), ...(world ? ["__world__"] : [])];
    if (!tabIds.includes(activeTab)) activeTab = tabIds[0] ?? "";
    sideTabs.replaceChildren(
      ...tabIds.map((id) => {
        const label = id === "__world__" ? t("world") : (state.info.plugins.find((p) => p.id === id)?.title ?? id);
        return el("button", {
          type: "button",
          role: "tab",
          ariaSelected: String(id === activeTab),
          textContent: label,
          onclick: () => {
            activeTab = id;
            renderTabs(lastPanel);
          },
        });
      }),
    );
    const req = ++graphReq;
    if (activeTab === "__world__" && world) {
      sideBody.replaceChildren(
        el(
          "section",
          { className: "card" },
          world.cover && el("img", { className: "world-tab-cover", src: `/worlds/${world.cover}`, alt: "" }),
          el("h2", { textContent: world.title }),
          world.summary && el("p", { textContent: world.summary }),
        ),
      );
    } else {
      const blocks = grouped.get(activeTab) ?? [];
      const drawn = blocks.flatMap(({ plugin, block }) => drawBlock(block, { plugin, shares, nextShares, onChoose }) ?? []);
      if (activeTab === "official.relations" && blocks.length > 0 && location.hash.startsWith("#/")) {
        const slot = el("div", { className: "rel-graph-slot" });
        const title = state.info.plugins.find((p) => p.id === "official.relations")?.title ?? "Relations";
        sideBody.replaceChildren(slot, ...drawn);
        void post<Result>(`/games/${location.hash.slice(2)}/call`, {
          name: "relations@1/list",
          input: null,
          request: crypto.randomUUID(),
        }).then((res) => {
          if (req !== graphReq || activeTab !== "official.relations" || signal.aborted) return;
          if (!res || !res.ok || !res.value || typeof res.value !== "object" || !("nodes" in res.value)) return;
          const graph = res.value as RelationsGraphData;
          if (graph.nodes.length > 0) slot.replaceChildren(drawRelationsGraph(graph, title));
        });
      } else {
        sideBody.replaceChildren(...drawn);
      }
    }
  }

  return {
    panel,
    drawer,
    button: panelButton,
    bindMain(main: HTMLElement) {
      mainEl = main;
      if (localStorage.getItem("panelClosed") === "1") main.classList.add("panel-closed");
    },
    syncPanel() {
      mainEl?.classList.toggle("panel-closed", localStorage.getItem("panelClosed") === "1");
    },
    render(status: ViewBlock[], panelItems: ViewBlock[], shares: Map<string, number> | undefined, nextShares: Map<string, number>) {
      sideStatus.replaceChildren(...status.flatMap(({ plugin, block }) => drawBlock(block, { plugin, shares, nextShares, onChoose }) ?? []));
      renderTabs(panelItems, shares, nextShares);
    },
    closeDrawer() {
      drawer.close();
    },
  };
}
