import type { Failure, Json, Result } from "#kernel";
import type {
  Branch, BuildInfo, CacheMode, CatalogPackView, Choice, ConnectionDiagnosticsView, DebugReportView,
  DiscoveredModelDetailView, ExternalPluginPermission, GameplayPackView, HistoryEpisode, HistoryExpandResult,
  HistoryHit, HistorySearchResult, HistoryTurnView, InstalledPackView, ModelCatalogHintView, ModelPriceView,
  ModelSpecView, ModelsView, NetworkView, PriceTierView, ReplyVersion, SchemaNode, ScreenEvent, ShownStep,
  Start, StudioSummary, ThemeSettingMeta, TrustedSourcesView, UpdateStatusView, ViewBlock, WorldEditorState,
} from "../../../web/messages.ts";
import { browserRelay, type RelayConfig } from "@/lib/model-relay.ts";
import type { RelayEvent } from "../../../web/shared/model-relay.ts";
import { streamEventFeed, type StreamError } from "../../../web/shared/sse.ts";
import {
  applyAppearanceToElement, applyThemeSettingsToElement, enforceSafeModeOnDocument, isSafeMode,
  loadAppearance, loadCustomThemes, loadScopedAppearance, loadThemeSettings, pluginSchemasOf,
  resolveEffectiveAppearance, resolveThemeSelection, sanitizePluginDefaults,
} from "@/lib/headless.ts";
import { applyTrialOverlay, type ThemeTrialDraft } from "@/lib/theme-rescue.ts";
import type { ActionDrafts, PendingEdit } from "@/lib/action-drafts.ts";

export type Screen = Extract<ScreenEvent, { type: "screen" }>;
export type ViewsEvent = Extract<ScreenEvent, { type: "views" }>;
export type {
  Branch, BuildInfo, CacheMode, CatalogPackView, Choice, ConnectionDiagnosticsView, DebugReportView,
  DiscoveredModelDetailView, ExternalPluginPermission, GameplayPackView, HistoryEpisode, HistoryExpandResult,
  HistoryHit, HistorySearchResult, HistoryTurnView, InstalledPackView, ModelCatalogHintView, ModelPriceView,
  ModelSpecView, ModelsView, NetworkView, PriceTierView, ReplyVersion, SchemaNode, ScreenEvent, ShownStep,
  Start, StudioSummary, ThemeSettingMeta, TrustedSourcesView, UpdateStatusView, ViewBlock, WorldEditorState,
};

export type WorldInfo = Start["worlds"][number];
export type Rewrite = { parent: number; text?: string };
export type CallFailure = { failure: Failure; call?: { name: string; input: Json; request: string; seen: number }; rewrite?: Rewrite };
export type OpenHandoff = { error?: CallFailure; rewrite?: Rewrite & { request: string; stopped?: boolean }; edit?: PendingEdit; modelLost?: boolean; drafts?: ActionDrafts };
export type ApiFailure = Extract<Result, { ok: false }>;

const JSON_HEADERS = { "content-type": "application/json" } as const;
const httpStatus = new WeakMap<object, number>();

export const statusOf = (value: unknown): number | undefined => (value && typeof value === "object" ? httpStatus.get(value) : undefined);

export const withLanguage = (path: string, language: string): string =>
  `${path}${path.includes("?") ? "&" : "?"}language=${encodeURIComponent(language)}`;

export async function fetchUpdateStatus(signal?: AbortSignal): Promise<UpdateStatusView | null> {
  try {
    const res = await fetch("/update", { signal });
    return res.ok ? ((await res.json()) as UpdateStatusView) : null;
  } catch {
    return null;
  }
}

export type UpdateActionPayload =
  | { action: "check" }
  | { action: "apply"; mode?: "incremental" | "full" }
  | { action: "restart" }
  | { action: "open_data_dir" }
  | { action: "channel"; source: "github" | "custom"; customUrl?: string };

export async function postUpdateAction(payload: UpdateActionPayload): Promise<UpdateStatusView | { ok: true; restarting?: true } | ApiFailure> {
  return postApi<UpdateStatusView | { ok: true; restarting?: true }>("/update", payload);
}

/** Fetches `/start` localized to `language`, returning status + payload. */
export async function fetchStart(language: string, signal?: AbortSignal): Promise<{ ok: true; data: Start } | { ok: false; status: number }> {
  try {
    const res = await fetch(withLanguage("/start", language), { signal });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, data: (await res.json()) as Start };
  } catch {
    return { ok: false, status: 0 };
  }
}

/** Sends a JSON or File POST request and tracks its HTTP status via WeakMap. */
export async function postApi<T>(path: string, body: Json | File, signal?: AbortSignal, testRelay?: RelayConfig): Promise<T | ApiFailure> {
  const relay = path.startsWith("/games") || testRelay ? browserRelay(testRelay, path === "/models/discover") : undefined;
  try {
    const response = await fetch(path, {
      method: "POST",
      headers: { ...JSON_HEADERS, ...relay?.headers },
      body: body instanceof File ? body : JSON.stringify(body),
      signal,
    });
    let data, status = response.status;
    if (relay && response.headers.get("x-covel-stream") === "relay") {
      await streamEventFeed<RelayEvent | { type: "result"; value: T; status: number }>(path, {
        onEvent(event) {
          if (event.type === "result") { data = event.value; status = event.status; }
          else relay.handle(event);
        },
      }, signal ?? new AbortController().signal, { response });
      if (data === undefined) throw new Error("Model relay disconnected");
    } else data = await response.json();
    if (data && typeof data === "object") httpStatus.set(data, status);
    return data as T | ApiFailure;
  } catch (error) {
    return { ok: false, error: { code: "unavailable", message: String(error), retryable: true } };
  } finally { relay?.close(); }
}

export type ModelList = {
  ok: true;
  models: string[];
  modelDetails?: Record<string, DiscoveredModelDetailView>;
  truncated?: true;
};
export function fetchModelList(body: Json, relay?: RelayConfig) {
  return postApi<ModelList | { ok: false; error: string }>("/models/discover", body, undefined, relay);
}

export { type StreamError };

/**
 * Connects to `POST /games/:id/events` SSE stream cleanly and yields parsed ScreenEvents.
 * Aborts immediately when `signal` fires or when the feed stalls silently; invokes `onHttpError` on non-200 status.
 */
export function streamGameEvents(
  encodedGameId: string,
  language: string,
  handlers: {
    onEvent: (event: ScreenEvent) => void;
    onHttpError?: (err: StreamError) => void;
    onDisconnect?: () => void;
  },
  signal: AbortSignal,
  apiPrefix = "/games",
): Promise<void> {
  const relay = apiPrefix === "/games" ? browserRelay() : undefined;
  return streamEventFeed<ScreenEvent | RelayEvent>(withLanguage(`${apiPrefix}/${encodedGameId}/events`, language), {
    ...handlers,
    onEvent(event) {
      if (event.type === "relay" || event.type === "relay-cancel") relay?.handle(event);
      else handlers.onEvent(event);
    },
  }, signal, { headers: relay?.headers }).finally(() => relay?.close());
}

/* Browser-persisted plugin defaults & public model session flag helpers. */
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

export function playerDefaultsPayload(plugins: Start["plugins"]): Record<string, Record<string, Json>> | undefined {
  const checked = sanitizePluginDefaults(readPluginDefaults(), pluginSchemasOf(plugins), false);
  return checked.ok && Object.keys(checked.value).length > 0 ? checked.value : undefined;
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
  return !active && !explicitClear && prev;
}

/* Theme resolution & atomic stylesheet swapping. */
export function resolveTheme(
  themes: Start["themes"],
  selectedTheme: string,
  world: WorldInfo | undefined,
) {
  return resolveThemeSelection(themes, selectedTheme, world?.theme);
}

let swapGen = 0;
let pendingSwap: { key: string; promise: Promise<void> } | null = null;

/** Applies theme dataset attributes, declarative theme settings, scoped overrides, and atomic CSS swaps (or Safe Mode unload). */
export async function applyThemeStyles(
  themes: Start["themes"],
  selectedTheme: string,
  savedMode: "dark" | "light" | null,
  world: WorldInfo | undefined,
  gameId?: string | null,
  trialDraft: ThemeTrialDraft | null = null,
): Promise<void> {
  if (isSafeMode()) {
    swapGen++;
    pendingSwap = null;
    enforceSafeModeOnDocument(document);
    return;
  }
  delete document.documentElement.dataset.safeMode;
  const overlayed = applyTrialOverlay(
    {
      globalTheme: selectedTheme,
      globalOverrides: loadAppearance(),
      worldId: world?.id,
      worldScope: world ? loadScopedAppearance("world", world.id) : undefined,
      gameId,
      gameScope: gameId ? loadScopedAppearance("game", gameId) : undefined,
    },
    trialDraft,
  );
  const effective = resolveEffectiveAppearance({
    themes,
    globalTheme: overlayed.globalTheme,
    globalMode: savedMode,
    globalOverrides: overlayed.globalOverrides,
    globalThemeSettings: loadThemeSettings(),
    worldTheme: world?.theme,
    worldThemeSettings: world?.themeSettings,
    worldThemePresets: world?.themePresets,
    worldScope: overlayed.worldScope,
    gameScope: overlayed.gameScope,
    customThemes: loadCustomThemes(),
  });
  const { active, meta } = effective.resolution;
  if (active) document.documentElement.dataset.theme = active;
  document.documentElement.dataset.mode = effective.mode;
  applyAppearanceToElement(document.documentElement, effective.overrides);
  applyThemeSettingsToElement(document.documentElement, meta?.settings, effective.themeSettings);
  const wanted = [
    ...(active ? [`/themes/${active}/theme.css`] : []),
    ...(world?.style && effective.useWorldStyle ? [`/worlds/${world.id}/${world.style}`] : []),
  ];
  const wantedKey = wanted.join("\n");
  // Reuse identical in-flight stylesheet swap so toggling mode during a slow load neither unloads links nor arms the sentinel early.
  if (pendingSwap && pendingSwap.key === wantedKey) {
    await pendingSwap.promise;
    return;
  }
  const old = [...document.head.querySelectorAll<HTMLLinkElement>("link[data-theme]")];
  if (!pendingSwap && old.map((link) => link.getAttribute("href") ?? "").join("\n") === wantedKey) return;
  const gen = ++swapGen;
  const links = wanted.map((href) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.dataset.theme = "";
    return link;
  });
  const keep = new Set(links);
  const promise = Promise.all(
    links.map((link) => new Promise<unknown>((done) => { link.onload = link.onerror = done; document.head.append(link); })),
  ).then(() => {
    if (gen === swapGen) {
      for (const existing of document.head.querySelectorAll<HTMLLinkElement>("link[data-theme]")) {
        if (!keep.has(existing)) existing.remove();
      }
      if (pendingSwap?.promise === promise) pendingSwap = null;
    } else {
      for (const link of links) link.remove();
    }
  });
  pendingSwap = { key: wantedKey, promise };
  await promise;
}
