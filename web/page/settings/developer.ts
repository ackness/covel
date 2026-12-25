import type { DebugReportView, DebugRetentionView } from "../../messages.ts";
import { el } from "../dom.ts";
import { post, state, t } from "../start.ts";

export const isDeveloperMode = (): boolean => Boolean(state.info.canDebug) && localStorage.getItem("developerMode") === "1";
export const setDeveloperMode = (on: boolean): void => localStorage.setItem("developerMode", on ? "1" : "0");

const fmtCost = (cost?: number) => (cost === undefined ? t("debug_unpriced") : `$${cost < 0.01 ? cost.toFixed(5) : cost.toFixed(4)}`);
const fmtTime = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); };
const countText = (key: string, n: number) => t(key).replace("{count}", String(n));
const fillSelect = (sel: HTMLSelectElement, presets: number[], value: number, key: string) => {
  const vals = presets.includes(value) ? presets : [...presets, value].sort((a, b) => a - b);
  sel.replaceChildren(...vals.map((v) => el("option", { value: String(v), selected: v === value }, countText(key, v))));
};

const hashGame = () => {
  if (!location.hash.startsWith("#/")) return "";
  try { return decodeURIComponent(location.hash.slice(2)); } catch { return ""; }
};

export function createDeveloperSection() {
  let activeGame = hashGame();
  let reqId = 0;

  const gameSelect = el("select", { ariaLabel: t("debug_game"), onchange: () => ((activeGame = gameSelect.value), void load()) });
  const daysSelect = el("select", { ariaLabel: t("debug_retention"), onchange: () => void saveRetention() });
  const maxSelect = el("select", { ariaLabel: t("debug_retention"), onchange: () => void saveRetention() });
  const refreshBtn = el("button", { type: "button", textContent: t("debug_refresh"), onclick: () => void load() });
  const clearBtn = el("button", { type: "button", className: "problem", textContent: t("debug_clear"), onclick: () => void clearLogs() });
  const summary = el("div", { className: "readonly-item" });
  const status = el("small", { className: "models-status", ariaLive: "polite" });
  const list = el("div", { className: "save-list" });
  list.style.maxHeight = "15rem";
  list.style.overflowY = "auto";

  const section = el(
    "section",
    { className: "drawer-section dev-section", hidden: !isDeveloperMode() },
    el("h3", { textContent: t("developer") }),
    el("div", { className: "settings-row" }, el("span", { textContent: t("debug_game") }), el("div", { className: "branch-meta" }, gameSelect, refreshBtn)),
    el("div", { className: "settings-row" }, el("span", { textContent: t("debug_retention") }), el("div", { className: "branch-meta" }, daysSelect, maxSelect, clearBtn)),
    summary, status, list,
  );

  const render = (report: DebugReportView) => {
    const ids = [...new Set([...(activeGame ? [activeGame] : []), ...state.info.games.map((g) => g.id), ...report.games])];
    gameSelect.replaceChildren(
      el("option", { value: "", selected: activeGame === "" }, t("debug_all_games")),
      ...ids.map((id) => el("option", { value: id, selected: id === activeGame }, state.info.games.find((g) => g.id === id)?.title || id)),
    );
    fillSelect(daysSelect, [1, 7, 30, 90], report.retention.days, "debug_days");
    fillSelect(maxSelect, [100, 500, 2000], report.retention.maxRecords, "debug_calls_count");
    const { calls, failed, input, cached, output, cacheShare, ms, cost } = report.totals;
    const head = failed > 0 ? `${countText("debug_calls_count", calls)} (${countText("debug_failed_count", failed)})` : countText("debug_calls_count", calls);
    summary.replaceChildren(
      el("strong", { textContent: `${head} | ${fmtCost(cost)} | ${ms} ms` }),
      el("small", { textContent: `${input} in / ${output} out | ${t("debug_cache")} ${cached} (${cacheShare}%)` }),
    );
    if (report.calls.length === 0) return list.replaceChildren(el("small", { className: "models-status", textContent: t("debug_empty") }));
    list.replaceChildren(...report.calls.map((c) => el(
      "div", { className: "readonly-item" },
      el("div", { className: "branch-meta" },
        el("strong", { textContent: c.purpose }), c.model && el("span", { className: "badge", textContent: c.model }),
        !c.ok && el("small", { className: "problem", textContent: c.error ?? "unavailable" }), el("small", { textContent: fmtTime(c.time) })),
      el("small", { textContent: `${c.input} in / ${c.output} out | ${t("debug_cache")} ${c.cacheShare}% | ${c.ms} ms | ${fmtCost(c.cost)}` }),
    )));
  };

  async function load(keepStatus = false): Promise<void> {
    if (section.hidden) return;
    const mine = ++reqId;
    const res = await fetch(`/debug${activeGame ? `?game=${encodeURIComponent(activeGame)}` : ""}`).catch(() => undefined);
    if (mine !== reqId || !section.isConnected || section.hidden) return;
    if (!res || !res.ok) return void (status.textContent = t("unavailable"));
    if (!keepStatus) status.textContent = "";
    render((await res.json()) as DebugReportView);
  }
  async function saveRetention(): Promise<void> {
    const res = await post<{ ok: true; retention: DebugRetentionView }>("/debug/retention", { days: Number(daysSelect.value), maxRecords: Number(maxSelect.value) });
    if (!section.isConnected) return;
    status.textContent = "ok" in res && res.ok ? t("saved") : t(res.error.code);
    if ("ok" in res && res.ok) void load(true);
  }
  async function clearLogs(): Promise<void> {
    const res = await post<{ ok: true }>("/debug/clear", activeGame ? { game: activeGame } : {});
    if (!section.isConnected) return;
    status.textContent = "ok" in res && res.ok ? t("debug_cleared") : t(res.error.code);
    if ("ok" in res && res.ok) void load(true);
  }

  if (!section.hidden) void load();
  return { section, setVisible(on: boolean) { section.hidden = !on; if (on) void load(); } };
}
