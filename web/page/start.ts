import type { Failure, Json, Result } from "#kernel";
import type { Start } from "../messages.ts";
import { applyAppearanceToElement, findCustomTheme, loadAppearance } from "./appearance.ts";
import { downloadBrowserSave, isLiveOnServer, removeBrowserSave, subscribeBrowserSaves, syncBrowserGames } from "./browser-saves.ts";
import { el, ICONS, svgIcon } from "./dom.ts";
import { initialWorld } from "./format.ts";

export type WorldInfo = Start["worlds"][number];
type ShellControls = { syncMode: () => void; openSettings: (focusModels?: boolean) => void; toggleMode: () => void };

export const state = {
  language: localStorage.getItem("language") ?? navigator.language,
  theme: localStorage.getItem("theme") ?? "panel",
  mode: (localStorage.getItem("mode") as "dark" | "light" | null) ?? null,
  readingWidth: localStorage.getItem("readingWidth") ?? "normal",
  info: undefined as unknown as Start,
  modelLost: false,
  /** The world on the first page; another language does not change it. */
  lookingAt: undefined as string | undefined,
  opening: 0,
  /** Ends whatever the last page was still listening to. */
  leave: () => {},
};

export const t = (key: string) => state.info.texts[key] ?? key;
export const address = (path: string) => `${path}?language=${encodeURIComponent(state.language)}`;

export function resolvedTheme(world: WorldInfo | undefined) {
  const own = world?.theme ?? "panel";
  const custom = findCustomTheme(state.theme);
  const wanted = custom ? custom.base : state.theme === "follow" ? own : state.theme;
  const active = [wanted, own, "panel"].find((id) => state.info.themes.some((known) => known.id === id));
  const meta = state.info.themes.find((item) => item.id === active);
  return { active, own, meta, custom };
}

export function activeMode(meta: Start["themes"][number] | undefined, preferred?: "dark" | "light"): "dark" | "light" {
  const modes = meta?.modes ?? ["dark"];
  if (state.mode && modes.includes(state.mode)) return state.mode;
  if (preferred && modes.includes(preferred)) return preferred;
  return modes[0]!;
}

/** The theme the player chose or the world asks for. What a world adds was made for its own theme only. */
function styles(world: WorldInfo | undefined): string[] {
  const { active, own, custom } = resolvedTheme(world);
  return [...(active ? [`/themes/${active}/theme.css`] : []), ...(!custom && world?.style && active === own ? [`/worlds/${world.id}/${world.style}`] : [])];
}

let themeTurn = 0;
/** Waits for the new styles before the old ones go, and pages are drawn after it, so nobody sees a wrong look. */
export async function applyTheme(world: WorldInfo | undefined): Promise<void> {
  const turn = ++themeTurn;
  const { active, meta, custom } = resolvedTheme(world);
  if (active) document.documentElement.dataset.theme = active;
  document.documentElement.dataset.mode = activeMode(meta, custom?.mode);
  applyAppearanceToElement(document.documentElement, { ...custom?.overrides, ...loadAppearance() });
  const old = [...document.head.querySelectorAll<HTMLLinkElement>("link[data-theme]")];
  const wanted = styles(world);
  if (old.map((link) => link.getAttribute("href")).join() === wanted.join()) return;
  const links = wanted.map((href) => el("link", { rel: "stylesheet", href }));
  await Promise.all(
    links.map(
      (link) =>
        new Promise<unknown>((done) => {
          link.dataset.theme = "";
          link.onload = link.onerror = done;
          document.head.append(link);
        }),
    ),
  );
  for (const link of turn === themeTurn ? old : links) link.remove();
}

export const json = { method: "POST", headers: { "content-type": "application/json" } };
const httpStatus = new WeakMap<object, number>();
export const statusOf = (value: unknown): number | undefined => (value && typeof value === "object" ? httpStatus.get(value) : undefined);
export async function post<T>(path: string, body: Json | File): Promise<T | Extract<Result, { ok: false }>> {
  try {
    const response = await fetch(path, { ...json, body: body instanceof File ? body : JSON.stringify(body) });
    const data = await response.json();
    if (data && typeof data === "object") httpStatus.set(data, response.status);
    return data;
  } catch (error) {
    return { ok: false, error: { code: "unavailable", message: String(error), retryable: true } };
  }
}

const DEFAULTS_KEY = "pluginDefaults";
export function readPluginDefaults(): Record<string, Record<string, Json>> {
  try {
    const raw = JSON.parse(localStorage.getItem(DEFAULTS_KEY) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(
      Object.entries(raw).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v)),
    ) as Record<string, Record<string, Json>>;
  } catch {
    return {};
  }
}

export function writePluginDefaults(next: Record<string, Record<string, Json>>): void {
  const cleaned = Object.fromEntries(Object.entries(next).filter(([, fields]) => Object.keys(fields).length > 0));
  if (Object.keys(cleaned).length > 0) localStorage.setItem(DEFAULTS_KEY, JSON.stringify(cleaned));
  else localStorage.removeItem(DEFAULTS_KEY);
}

/** Filters stored browser defaults to currently declared player-editable fields. */
export function playerDefaultsPayload(): Record<string, Record<string, Json>> | undefined {
  const stored = readPluginDefaults();
  const out: Record<string, Record<string, Json>> = {};
  for (const plugin of state.info.plugins) {
    const props = plugin.playerSettings?.properties;
    const saved = stored[plugin.id];
    if (!props || !saved) continue;
    const fields = Object.fromEntries(Object.entries(saved).filter(([k]) => Object.hasOwn(props, k)));
    if (Object.keys(fields).length > 0) out[plugin.id] = fields;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export const download = (id: string) =>
  el("a", { className: "action", href: `/games/${encodeURIComponent(id)}/save`, download: `${id}.json`, textContent: t("download"),
    onclick: (e: MouseEvent) => { if (state.info.publicMode && !isLiveOnServer(id)) { e.preventDefault(); void downloadBrowserSave(id); } } });

const removingGames = new Set<string>();
export const isRemovingGame = (id: string) => removingGames.has(id);

export function askRemoval(id: string) {
  const problem = el("p", { className: "problem", role: "alert" });
  const remove = el("button", { className: "problem", textContent: t("delete") });
  remove.onclick = async () => {
    remove.disabled = true;
    if (state.info.publicMode) {
      removingGames.add(id);
      try {
        const err = await removeBrowserSave(id, async (targetId) => {
          const res = await post<null>(`/games/${encodeURIComponent(targetId)}/remove`, null);
          return res && !res.ok ? { ok: false, code: res.error.code, status: statusOf(res) } : { ok: true };
        });
        if (!err) return (dialog.close(), open());
        problem.textContent = t(err);
        remove.disabled = false;
        return;
      } finally { removingGames.delete(id); }
    }
    const result = await post<null>(`/games/${encodeURIComponent(id)}/remove`, null);
    if (!result) return (dialog.close(), open());
    problem.textContent = t(result.error.code);
    remove.disabled = false;
  };
  const title = t("delete_game").replace("{names}", () => id);
  const dialog = el("dialog", { ariaLabel: title, onclose: () => dialog.remove() },
    el("div", { className: "adjust" }, el("p", { textContent: title }), el("small", { textContent: t("save_warning") }),
      el("div", { className: "hero-actions" }, download(id),
        el("button", { textContent: t("cancel"), onclick: () => dialog.close() }), remove), problem));
  document.body.append(dialog);
  dialog.showModal();
}

const PUBLIC_MODEL_FLAG = "publicModelActive";
let hadPublicModel = false;
export function hasPublicModelFlag(): boolean {
  if (hadPublicModel) return true;
  try { return sessionStorage.getItem(PUBLIC_MODEL_FLAG) === "1"; } catch { return false; }
}
export function syncPublicModelFlag(active: boolean, explicitClear = false): boolean {
  const prev = hasPublicModelFlag();
  hadPublicModel = active;
  try {
    if (active) sessionStorage.setItem(PUBLIC_MODEL_FLAG, "1");
    else sessionStorage.removeItem(PUBLIC_MODEL_FLAG);
  } catch {}
  if (active || explicitClear) state.modelLost = false;
  else if (prev) state.modelLost = true;
  return !active && !explicitClear && prev;
}

export type OpenHandoff = { error?: Failure; rewrite?: { text: string; request: string; parent: number }; modelLost?: boolean };
export type DraftSource = string | (() => string);
type Routes = {
  openHome: (world: WorldInfo | undefined, turn?: number) => Promise<void>;
  openGame: (encoded: string, draft: DraftSource, turn: number, handoff?: OpenHandoff) => Promise<void>;
  openSettings: (world: WorldInfo | undefined, onModeChange: () => void, focusModels?: boolean) => void;
};
let routes: Routes;

export async function open(draft: DraftSource = "", handoff?: OpenHandoff): Promise<void> {
  const turn = ++state.opening;
  const response = await fetch(address("/start")).catch(() => undefined);
  if (turn !== state.opening) return; // Something else was opened in the meantime.
  if (response?.status === 400) {
    state.language = "en"; // What was stored is no language.
    return open(draft, handoff);
  }
  if (!response?.ok) return void setTimeout(() => turn === state.opening && open(draft, handoff), 2000);
  state.info = await response.json();
  if (state.info.publicMode) {
    syncPublicModelFlag(state.info.hasModel);
    if ((await syncBrowserGames(state.info), turn !== state.opening)) return;
  }
  state.leave();
  state.leave = () => {};
  document.documentElement.lang = state.language;
  document.documentElement.dataset.width = state.readingWidth;
  const locale = new Intl.Locale(state.language) as Intl.Locale & { getTextInfo?: () => { direction: string } };
  document.documentElement.dir = locale.getTextInfo?.().direction ?? "ltr";
  const game = location.hash.slice(2);
  if (game) await routes.openGame(game, draft, turn, handoff);
  else {
    if (state.info.publicMode) {
      const homeAbort = new AbortController();
      let staleHome = false;
      state.leave = () => homeAbort.abort();
      subscribeBrowserSaves((msg) => {
        if (msg.type === "saved" && msg.rev !== 1) return;
        const dlg = document.querySelector<HTMLDialogElement>("dialog[open]");
        if (dlg) {
          if (!staleHome) { staleHome = true; dlg.addEventListener("close", () => { if (!homeAbort.signal.aborted && staleHome) { staleHome = false; void open(); } }, { once: true }); }
        } else void open();
      }, homeAbort.signal);
    }
    await routes.openHome(initialWorld(state.info, state.lookingAt), turn);
  }
}

export function frame(
  world: WorldInfo | undefined,
  options: { inGame?: boolean; gameId?: string; topbar?: HTMLElement; onPlugins?: () => void },
  ...content: Node[]
): ShellControls {
  document.title = world ? `${world.title} - Covel` : "Covel";
  const sessionId = options.gameId ?? state.info.games[0]?.id;
  const worldsLink = el("a", { className: "rail-item", href: "#", ariaCurrent: options.inGame ? "" : "page" }, svgIcon(ICONS.worlds), el("span", { textContent: t("worlds") }));
  const sessionLink = sessionId
    ? el("a", { className: "rail-item", href: `#/${encodeURIComponent(sessionId)}`, ariaCurrent: options.inGame ? "page" : "" }, svgIcon(ICONS.session), el("span", { textContent: t("session") }))
    : undefined;
  const pluginsBtn = options.inGame && options.onPlugins
    ? el("button", { type: "button", className: "rail-item", onclick: options.onPlugins }, svgIcon(ICONS.plugins), el("span", { textContent: t("plugins") }))
    : undefined;
  const modeBtn = el("button", { type: "button", className: "rail-item" });
  const syncMode = () => {
    const { meta, custom } = resolvedTheme(world);
    const dual = (meta?.modes.length ?? 1) > 1;
    modeBtn.hidden = !dual;
    const isDark = activeMode(meta, custom?.mode) === "dark";
    modeBtn.title = isDark ? t("light_mode") : t("dark_mode");
    modeBtn.ariaLabel = modeBtn.title;
    modeBtn.replaceChildren(svgIcon(isDark ? ICONS.sun : ICONS.moon));
  };
  const toggleMode = () => {
    const { meta, custom } = resolvedTheme(world);
    if ((meta?.modes.length ?? 1) <= 1) return;
    state.mode = activeMode(meta, custom?.mode) === "dark" ? "light" : "dark";
    localStorage.setItem("mode", state.mode);
    document.documentElement.dataset.mode = state.mode;
    syncMode();
  };
  modeBtn.onclick = toggleMode;
  syncMode();
  const settingsHandler = (focusModels = false) => routes.openSettings(world, syncMode, focusModels);
  const settingsBtn = el("button", { type: "button", className: "rail-item", onclick: () => settingsHandler(false), ariaLabel: t("settings") }, svgIcon(ICONS.settings), el("span", { textContent: t("settings") }));
  const rail = el(
    "nav",
    { className: "rail", ariaLabel: "Covel" },
    el("a", { className: "rail-brand", href: "#", ariaLabel: "Covel" }, el("img", { src: "/icon.png", alt: "" })),
    el("div", { className: "rail-main" }, worldsLink, sessionLink, pluginsBtn),
    el("div", { className: "rail-foot" }, modeBtn, settingsBtn),
  );
  const workspace = el("div", { className: "workspace" }, options.topbar, ...content);
  document.body.replaceChildren(
    world?.cover ? el("img", { className: "backdrop", src: `/worlds/${world.cover}`, alt: "" }) : "",
    el("div", { className: "shell" }, rail, workspace),
  );
  return { syncMode, openSettings: settingsHandler, toggleMode };
}

export function boot(next: Routes): void {
  routes = next;
  addEventListener("hashchange", () => void open());
  void open();
}
