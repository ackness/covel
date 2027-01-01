import type { Json } from "#kernel";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  applyThemeStyles, fetchStart, fetchUpdateStatus, postUpdateAction, syncPublicModelFlag,
  type OpenHandoff, type ShownStep, type Start, type UpdateActionPayload, type UpdateStatusView, type ViewsEvent, type WorldInfo,
} from "@/api/client.ts";
import { useRouteHash } from "@/hooks/use-route-hash.ts";
import { moveActionDrafts } from "@/lib/action-drafts.ts";
import {
  DEFAULT_THEME_ID, INITIAL_THEME_ID, applySettings, applyThemeSettingsToElement, enforceSafeModeOnDocument, initialWorld, isSafeMode, isSafeModeUrl,
  loadAppearance, loadCustomThemes, loadScopedAppearance, loadThemeSettings, resolveEffectiveAppearance,
  saveAppearance, saveScopedAppearance, saveThemeSettings, setSafeMode, subscribeBrowserSaves, syncBrowserGames,
  type AppearanceOverrides, type AppearanceScope, type ScopedAppearance,
  type ThemeSettingsByTheme, type ThemeSettingsMap,
} from "@/lib/headless.ts";
import {
  SENTINEL_DELAY_MS, THEME_TRIAL_SECONDS, applyTrialOverlay, checkUiVisibilityHealth,
  createEscapeRescueDetector, exitSafeModeUrl, isBuiltinTheme, resolveTrialOverrides,
  resolveTrialThemeSettings, type ThemeTrialDraft,
} from "@/lib/theme-rescue.ts";
import { approveRelay } from "@/lib/model-relay.ts";
import { loadStoredPublicModel, readStoredPublicModel, rehydratePublicModel, subscribeStoredPublicModel } from "@/lib/public-model-store.ts";
import { useOverlayCount } from "@/state/overlays.tsx";

export type Mode = "dark" | "light";
export type ReadingWidth = "narrow" | "normal" | "wide";
export type GameCallResult = { ok: true; value: Json; seen?: number } | { ok: false; code: string; message: string };
export type ActiveGameBridge = {
  encodedId: string;
  removed?: boolean;
  steps: readonly ShownStep[];
  hasScene: boolean;
  undoable: boolean;
  muted: boolean;
  views: ViewsEvent | null;
  error: string;
  call: (name: string, input: Json, at?: number, signal?: AbortSignal) => Promise<GameCallResult>;
};
export type ThemeTrialState = { remaining: number; draft: ThemeTrialDraft };

const safeGet = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const safeSet = (key: string, value: string): void => { try { localStorage.setItem(key, value); } catch {} };
const safeRemove = (key: string): void => { try { localStorage.removeItem(key); } catch {} };
const safeRead = <T,>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };

function readStoredMode(): Mode | null {
  const v = safeGet("mode");
  return v === "dark" || v === "light" ? v : null;
}

function readStoredWidth(): ReadingWidth {
  const v = safeGet("readingWidth");
  return v === "narrow" || v === "wide" ? v : "normal";
}

function syncDocumentLocale(language: string, readingWidth: ReadingWidth): void {
  document.documentElement.lang = language;
  document.documentElement.dataset.width = readingWidth;
  try {
    const locale = new Intl.Locale(language) as Intl.Locale & { getTextInfo?: () => { direction: string } };
    document.documentElement.dir = locale.getTextInfo?.().direction ?? "ltr";
  } catch {
    document.documentElement.dir = "ltr";
  }
}

function emitAppToast(titleKey: string, options?: { values?: Record<string, string | number>; variant?: "default" | "success" | "warning" | "destructive" }): void {
  dispatchEvent(new CustomEvent("covel:toast", { detail: { titleKey, ...options } }));
}

export type AppContextValue = ReturnType<typeof useAppValue>;
const AppContext = createContext<AppContextValue | null>(null);

function useAppValue() {
  const { encodedGameId, gameId, isStudio, notFound, badPath } = useRouteHash();
  const encodedGameIdRef = useRef(encodedGameId);
  encodedGameIdRef.current = encodedGameId;
  const openOverlays = useOverlayCount();
  const openOverlaysRef = useRef(openOverlays);
  const staleHomeRef = useRef(false);
  const lastFallbackRef = useRef<string | undefined>(undefined);
  const [info, setInfo] = useState<Start | null>(null);
  const [offline, setOffline] = useState(false);
  const [language, setLanguageState] = useState<string>(() => safeGet("language") ?? navigator.language ?? "en");
  const [theme, setThemeState] = useState<string>(() => safeGet("theme") ?? INITIAL_THEME_ID);
  const [mode, setModeState] = useState<Mode | null>(readStoredMode);
  const [readingWidth, setReadingWidthState] = useState<ReadingWidth>(readStoredWidth);
  const [lookingAt, setLookingAtState] = useState<string | undefined>(undefined);
  const [modelLost, setModelLost] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<string>("general");
  const [gameSettingsRequested, setGameSettingsRequested] = useState(false);
  const [activeGame, setActiveGame] = useState<ActiveGameBridge | null>(null);
  const [appearanceRev, setAppearanceRev] = useState(0);
  const [safeMode, setSafeModeState] = useState<boolean>(() => isSafeMode());
  const [themeTrial, setThemeTrial] = useState<ThemeTrialState | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusView | null>(null);
  const updateInitRef = useRef(false);
  const updateSeqRef = useRef(0);
  const updateActionBusyRef = useRef(0);
  const [installBusy, setInstallBusy] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);

  const loadSeq = useRef(0);
  const handoffRef = useRef<{ targetId: string; handoff: OpenHandoff } | undefined>(undefined);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const themeTrialRef = useRef<ThemeTrialState | null>(null);
  themeTrialRef.current = themeTrial;

  const loadStart = useCallback(async (lang: string): Promise<Start | null> => {
    const seq = ++loadSeq.current;
    if (retryTimer.current) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
    const res = await fetchStart(lang);
    if (seq !== loadSeq.current) return null;
    if (!res.ok) {
      if (res.status === 400 && lang !== "en") {
        safeSet("language", "en");
        setLanguageState("en");
        return loadStart("en");
      }
      setOffline(true);
      retryTimer.current = setTimeout(() => {
        if (seq === loadSeq.current) void loadStart(lang);
      }, 2000);
      return null;
    }
    let data = res.data;
    if (data.publicMode) {
      if (data.hasModel) await loadStoredPublicModel();
      else if ((await rehydratePublicModel(lang)) === "restored") {
        if (seq !== loadSeq.current) return null;
        const again = await fetchStart(lang);
        if (seq !== loadSeq.current) return null;
        if (again.ok) data = again.data;
      }
      if (seq !== loadSeq.current) return null;
      const stored = readStoredPublicModel();
      if (!data.publicModels?.relay || !data.hasModel) approveRelay();
      else if (stored) approveRelay(stored);
      await syncBrowserGames(data);
      if (seq !== loadSeq.current) return null;
      const lost = syncPublicModelFlag(data.hasModel) || (!data.hasModel && Boolean(readStoredPublicModel()));
      if (lost) setModelLost(true);
      else if (data.hasModel) setModelLost(false);
    }
    setOffline(false);
    setInfo(data);
    if (!encodedGameIdRef.current) {
      setLookingAtState((prev) =>
        prev && data.worlds.some((w) => w.id === prev) ? prev : initialWorld(data)?.id,
      );
    }
    return data;
  }, []);

  useEffect(() => {
    syncDocumentLocale(language, readingWidth);
  }, [language, readingWidth]);

  useEffect(() => {
    void loadStart(language);
    return () => {
      if (retryTimer.current) {
        clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
    };
  }, [language, loadStart]);

  /* Sync openOverlays ref & flush any deferred cross-tab Home reload once overlays close. */
  useEffect(() => {
    openOverlaysRef.current = openOverlays;
    if (openOverlays === 0 && staleHomeRef.current && !encodedGameId && !notFound) {
      staleHomeRef.current = false;
      void loadStart(language);
    }
  }, [openOverlays, encodedGameId, notFound, language, loadStart]);

  /* Sync cross-tab IndexedDB save mutations & local public-model key updates across ALL views. */
  useEffect(() => {
    if (!info?.publicMode) return;
    const ac = new AbortController();
    subscribeStoredPublicModel((cleared) => {
      if (cleared) setModelLost(false);
      void loadStart(language);
    }, ac.signal);
    subscribeBrowserSaves((msg) => {
      if (msg.type === "deleted" || msg.type === "renamed" || msg.type === "remapped") {
        if (msg.type === "deleted") for (const id of msg.ids) moveActionDrafts(id);
        if (msg.type === "remapped") moveActionDrafts(msg.oldId, msg.newId);
        setInfo((prev) => {
          if (!prev) return prev;
          const games =
            msg.type === "deleted"
              ? prev.games.filter((g) => !msg.ids.includes(g.id))
              : msg.type === "renamed"
                ? prev.games.map((g) =>
                    g.id === msg.id ? { ...g, ...(msg.title ? { title: msg.title } : { title: undefined }) } : g,
                  )
                : prev.games.map((g) => (g.id === msg.oldId ? { ...g, id: msg.newId } : g));
          return { ...prev, games };
        });
        if (msg.type === "remapped") {
          setThemeTrial((prev) =>
            prev && prev.draft.scope === "game" && prev.draft.scopeId === msg.oldId
              ? { ...prev, draft: { ...prev.draft, scopeId: msg.newId } }
              : prev,
          );
          setAppearanceRev((n) => n + 1);
        }
      }
      if (encodedGameId) return;
      if (msg.type === "saved" && msg.rev !== 1) return;
      if (openOverlaysRef.current > 0) {
        staleHomeRef.current = true;
        return;
      }
      void loadStart(language);
    }, ac.signal);
    return () => ac.abort();
  }, [info?.publicMode, encodedGameId, language, loadStart]);

  const activeWorld = useMemo<WorldInfo | undefined>(() => {
    if (!info || notFound) return undefined;
    if (gameId) {
      const game = info.games.find((g) => g.id === gameId);
      return game?.world ? info.worlds.find((w) => w.id === game.world) : undefined;
    }
    return initialWorld(info, lookingAt);
  }, [info, notFound, gameId, lookingAt]);

  const trialDraft = themeTrial?.draft ?? null;

  const effectiveAppearance = useMemo(() => {
    void appearanceRev;
    if (!info) return undefined;
    const overlayed = applyTrialOverlay(
      {
        globalTheme: theme,
        globalMode: mode,
        globalOverrides: safeRead(loadAppearance, {}),
        globalThemeSettings: safeRead(loadThemeSettings, {}),
        customThemes: safeRead(loadCustomThemes, []),
        worldId: activeWorld?.id,
        worldScope: activeWorld ? safeRead(() => loadScopedAppearance("world", activeWorld.id), undefined) : undefined,
        gameId,
        gameScope: gameId ? safeRead(() => loadScopedAppearance("game", gameId), undefined) : undefined,
      },
      trialDraft,
    );
    return resolveEffectiveAppearance({
      themes: info.themes,
      globalTheme: overlayed.globalTheme,
      globalMode: overlayed.globalMode !== undefined ? overlayed.globalMode : mode,
      globalOverrides: overlayed.globalOverrides,
      globalThemeSettings: overlayed.globalThemeSettings,
      worldTheme: activeWorld?.theme,
      worldThemeSettings: activeWorld?.themeSettings,
      worldThemePresets: activeWorld?.themePresets,
      worldScope: overlayed.worldScope,
      gameScope: overlayed.gameScope,
      customThemes: overlayed.customThemes ?? safeRead(loadCustomThemes, []),
    });
  }, [info, theme, mode, activeWorld, gameId, appearanceRev, trialDraft]);

  const activeTheme = effectiveAppearance?.resolution.active ?? DEFAULT_THEME_ID;
  const activeMode: Mode = effectiveAppearance?.mode ?? "dark";
  const dualMode = (effectiveAppearance?.resolution.meta?.modes.length ?? 1) > 1;
  const fellBackFrom = effectiveAppearance?.resolution.fellBackFrom;
  const gameSettingsOpen = gameSettingsRequested && encodedGameId !== null;

  const setTheme = useCallback((next: string) => {
    safeSet("theme", next);
    setThemeState(next);
  }, []);

  const setMode = useCallback((next: Mode | null) => {
    if (next === null) safeRemove("mode");
    else safeSet("mode", next);
    setModeState(next);
  }, []);

  const reapplyAppearance = useCallback(() => {
    setAppearanceRev((n) => n + 1);
  }, []);

  const enterSafeMode = useCallback((opts?: { revertToDefault?: boolean; toastKey?: string }) => {
    setThemeTrial(null);
    enforceSafeModeOnDocument(document);
    setSafeMode(true);
    setSafeModeState(true);
    if (opts?.revertToDefault) setThemeState(DEFAULT_THEME_ID);
    setAppearanceRev((n) => n + 1);
    if (opts?.revertToDefault) {
      try {
        for (const [scope, id] of [["game", gameId], ["world", activeWorld?.id]] as const) {
          if (!id) continue;
          const cur = loadScopedAppearance(scope, id);
          if (!cur?.theme) continue;
          const { theme: _drop, ...rest } = cur;
          saveScopedAppearance(scope, id, Object.keys(rest).length > 0 ? rest : undefined);
        }
        safeSet("theme", DEFAULT_THEME_ID);
      } catch {}
    }
    if (opts?.toastKey) emitAppToast(opts.toastKey, { variant: "warning" });
  }, [gameId, activeWorld]);

  const exitSafeMode = useCallback(() => {
    exitSafeModeUrl();
    setSafeMode(false);
    setSafeModeState(false);
    setAppearanceRev((n) => n + 1);
  }, []);

  const resetAppearanceSafe = useCallback(() => {
    setThemeTrial(null);
    setThemeState(DEFAULT_THEME_ID);
    exitSafeModeUrl();
    setSafeMode(false);
    setSafeModeState(false);
    setAppearanceRev((n) => n + 1);
    try {
      safeSet("theme", DEFAULT_THEME_ID);
      saveAppearance({});
      saveThemeSettings({});
      if (activeWorld) saveScopedAppearance("world", activeWorld.id, undefined);
      if (gameId) saveScopedAppearance("game", gameId, undefined);
    } catch {}
    emitAppToast("reset_theme", { variant: "success" });
  }, [activeWorld, gameId]);

  const startThemeTrial = useCallback((draft: ThemeTrialDraft) => {
    if (isSafeMode()) return;
    setThemeTrial({ remaining: THEME_TRIAL_SECONDS, draft });
  }, []);

  const updateThemeTrialOverrides = useCallback((patch: Partial<AppearanceOverrides>) => {
    setThemeTrial((prev) => {
      if (!prev) return null;
      const nextOv: AppearanceOverrides = { ...prev.draft.overrides, ...patch };
      for (const k of Object.keys(nextOv) as (keyof AppearanceOverrides)[]) {
        if (nextOv[k] === undefined) delete nextOv[k];
      }
      return { ...prev, draft: { ...prev.draft, overrides: nextOv } };
    });
  }, []);

  const updateThemeTrialSettings = useCallback((themeId: string, delta: ThemeSettingsMap) => {
    setThemeTrial((prev) => {
      if (!prev) return null;
      const nextSettings: ThemeSettingsByTheme = { ...(prev.draft.themeSettings ?? {}), [themeId]: delta };
      const nextReset = (prev.draft.resetThemeSettings ?? []).filter((id) => id !== themeId);
      const nextDraft: ThemeTrialDraft = { ...prev.draft, themeSettings: nextSettings };
      if (nextReset.length > 0) nextDraft.resetThemeSettings = nextReset;
      else delete nextDraft.resetThemeSettings;
      return { ...prev, draft: nextDraft };
    });
  }, []);

  const clearThemeTrialSettings = useCallback((themeId: string) => {
    setThemeTrial((prev) => {
      if (!prev) return null;
      const nextSettings: ThemeSettingsByTheme = { ...(prev.draft.themeSettings ?? {}) };
      delete nextSettings[themeId];
      const nextReset = [...new Set([...(prev.draft.resetThemeSettings ?? []), themeId])];
      const nextDraft: ThemeTrialDraft = { ...prev.draft, resetThemeSettings: nextReset };
      if (Object.keys(nextSettings).length > 0) nextDraft.themeSettings = nextSettings;
      else delete nextDraft.themeSettings;
      return { ...prev, draft: nextDraft };
    });
  }, []);

  const keepThemeTrial = useCallback(() => {
    const current = themeTrialRef.current;
    if (!current) return;
    const { draft } = current;
    if (draft.pendingCommit) {
      try {
        applySettings(draft.pendingCommit.bundle, undefined, draft.pendingCommit.keys ? new Set(draft.pendingCommit.keys) : undefined);
      } catch {}
      setThemeState(safeGet("theme") ?? INITIAL_THEME_ID);
      setModeState(readStoredMode());
      dispatchEvent(new Event("covel:settings"));
    } else if (draft.scope === "global") {
      try {
        saveAppearance(resolveTrialOverrides(safeRead(loadAppearance, {}), draft));
        if (draft.themeSettings || draft.resetThemeSettings?.length) {
          saveThemeSettings(resolveTrialThemeSettings(safeRead(loadThemeSettings, {}), draft));
        }
        if (draft.mode !== undefined) {
          if (draft.mode === null) safeRemove("mode"); else safeSet("mode", draft.mode);
          setModeState(draft.mode);
        }
        safeSet("theme", draft.theme);
      } catch {}
      setThemeState(draft.theme);
    } else if (draft.scopeId) {
      const scope = draft.scope;
      const scopeId = draft.scopeId;
      try {
        const cur = safeRead(() => loadScopedAppearance(scope, scopeId), undefined) ?? {};
        const nextOv = resolveTrialOverrides(cur.overrides ?? {}, draft);
        const nextTs = resolveTrialThemeSettings(cur.themeSettings, draft);
        const next: ScopedAppearance = { ...cur, theme: draft.theme };
        if (draft.mode === "dark" || draft.mode === "light") next.mode = draft.mode;
        else if (draft.mode === null) delete next.mode;
        if (Object.keys(nextOv).length > 0) next.overrides = nextOv;
        else delete next.overrides;
        if (Object.keys(nextTs).length > 0) next.themeSettings = nextTs;
        else delete next.themeSettings;
        saveScopedAppearance(scope, scopeId, next);
      } catch {}
    }
    setThemeTrial(null);
    setAppearanceRev((n) => n + 1);
  }, []);

  const cancelThemeTrial = useCallback((match?: { scope: AppearanceScope; scopeId?: string }) => {
    setThemeTrial((prev) => {
      if (!prev) return null;
      if (!match) return null;
      if (prev.draft.scope === match.scope && prev.draft.scopeId === match.scopeId) return null;
      return prev;
    });
  }, []);

  const revertThemeTrial = useCallback((auto = false) => {
    if (!themeTrialRef.current) return;
    setThemeTrial(null);
    setAppearanceRev((n) => n + 1);
    if (auto) emitAppToast("theme_auto_reverted", { variant: "warning" });
  }, []);

  /* Layer 2: 5x quick Escape within 2s triggers Safe Mode immediately. */
  useEffect(() => {
    const onKeyDown = createEscapeRescueDetector(() => enterSafeMode());
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [enterSafeMode]);

  /* Layer 3: 15-second trial countdown auto-reverts if not confirmed. */
  const hasThemeTrial = themeTrial !== null;
  useEffect(() => {
    if (!hasThemeTrial) return;
    const timer = setInterval(() => {
      const current = themeTrialRef.current;
      if (!current) return;
      if (current.remaining <= 1) {
        revertThemeTrial(true);
      } else {
        setThemeTrial({ ...current, remaining: current.remaining - 1 });
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [hasThemeTrial, revertThemeTrial]);

  /* Apply styles & schedule Layer 4 300ms DOM visibility sentinel for external/custom themes. */
  useEffect(() => {
    if (!info) return;
    document.title = notFound || activeGame?.removed || (isStudio && !info.canAuthorWorlds)
      ? `${info.texts.not_found_title ?? "Not found"} - Covel`
      : activeWorld ? `${activeWorld.title} - Covel` : "Covel";
    let cancelled = false;
    let sentinelTimer: ReturnType<typeof setTimeout> | null = null;
    const activeId = effectiveAppearance?.resolution.active;
    const isRiskyTheme = Boolean(
      !safeMode &&
        (effectiveAppearance?.resolution.custom ||
          (activeId && !isBuiltinTheme(activeId)) ||
          (activeWorld?.style && effectiveAppearance?.useWorldStyle)),
    );

    const swap = applyThemeStyles(info.themes, theme, mode, activeWorld, gameId, trialDraft);
    void swap.then((status) => {
      if (cancelled || isSafeMode()) return;
      if (status === "failed") {
        if (trialDraft) setThemeTrial(null);
        emitAppToast("unavailable", { variant: "warning" });
        return;
      }
      if (status !== "loaded" || !isRiskyTheme) return;
      sentinelTimer = setTimeout(() => {
        if (cancelled || isSafeMode()) return;
        const health = checkUiVisibilityHealth(document, window);
        if (!health.healthy) {
          enterSafeMode({ revertToDefault: true, toastKey: "theme_auto_reverted" });
        }
      }, SENTINEL_DELAY_MS);
    });

    return () => {
      cancelled = true;
      if (sentinelTimer) clearTimeout(sentinelTimer);
    };
  }, [info, theme, mode, activeWorld, gameId, isStudio, activeGame?.removed, notFound, appearanceRev, safeMode, trialDraft, effectiveAppearance, enterSafeMode]);

  /* One-time subtle notice when a stored legacy/uninstalled theme ID falls back to default. */
  useEffect(() => {
    if (!info || safeMode || !fellBackFrom) return;
    if (lastFallbackRef.current === fellBackFrom) return;
    lastFallbackRef.current = fellBackFrom;
    emitAppToast("theme_fallback_notice", { values: { names: fellBackFrom }, variant: "warning" });
  }, [info, safeMode, fellBackFrom]);

  const t = useCallback((key: string, values?: Record<string, string | number>): string => {
    let text = info?.texts[key] ?? key;
    if (values) {
      for (const [k, v] of Object.entries(values)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  }, [info]);

  const setLanguage = useCallback((next: string) => {
    safeSet("language", next);
    setLanguageState(next);
  }, []);

  const setEffectiveMode = useCallback((nextMode: Mode) => {
    if (!dualMode) return;
    if (gameId) {
      const gameScoped = safeRead(() => loadScopedAppearance("game", gameId), undefined);
      if (gameScoped?.mode) {
        try { saveScopedAppearance("game", gameId, { ...gameScoped, mode: nextMode }); } catch {}
        setAppearanceRev((n) => n + 1);
        return;
      }
    }
    if (activeWorld) {
      const worldScoped = safeRead(() => loadScopedAppearance("world", activeWorld.id), undefined);
      if (worldScoped?.mode) {
        try { saveScopedAppearance("world", activeWorld.id, { ...worldScoped, mode: nextMode }); } catch {}
        setAppearanceRev((n) => n + 1);
        return;
      }
    }
    setMode(nextMode);
  }, [dualMode, gameId, activeWorld, setMode]);

  const toggleMode = useCallback(() => {
    setEffectiveMode(activeMode === "dark" ? "light" : "dark");
  }, [activeMode, setEffectiveMode]);

  const setReadingWidth = useCallback((next: ReadingWidth) => {
    safeSet("readingWidth", next);
    setReadingWidthState(next);
  }, []);

  const setLookingAt = useCallback((worldId: string) => {
    setLookingAtState(worldId);
  }, []);

  const refreshStart = useCallback(() => loadStart(language), [loadStart, language]);

  const openSettings = useCallback((target: boolean | string = false) => {
    const nextTab = typeof target === "string" ? target : target ? "models" : "general";
    setSettingsTab(nextTab);
    setSettingsOpen(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsTab("general");
  }, []);

  const setGameSettingsOpen = useCallback((open: boolean) => {
    setGameSettingsRequested(open);
  }, []);

  const pushRootRoute = useCallback((nextHash: string) => {
    const search = isSafeModeUrl() ? "?safe=1" : "";
    if (location.pathname !== "/") {
      history.pushState(null, "", `/${search}${nextHash}`);
      dispatchEvent(new Event("covel:route"));
    } else if (nextHash) {
      location.hash = nextHash;
    } else if (location.hash) {
      location.hash = "";
    }
  }, []);

  const navigateHome = useCallback(() => {
    setGameSettingsRequested(false);
    handoffRef.current = undefined;
    pushRootRoute("");
    void loadStart(language);
  }, [language, loadStart, pushRootRoute]);

  const navigateGame = useCallback((targetId: string, handoff?: OpenHandoff) => {
    setGameSettingsRequested(false);
    handoffRef.current = handoff && { targetId, handoff };
    pushRootRoute(`#/${encodeURIComponent(targetId)}`);
  }, [pushRootRoute]);

  const navigateStudio = useCallback((studioId: string) => {
    setGameSettingsRequested(false);
    handoffRef.current = undefined;
    pushRootRoute(`#/studio/${encodeURIComponent(studioId)}`);
  }, [pushRootRoute]);

  const consumeHandoff = useCallback(() => {
    const next = handoffRef.current;
    handoffRef.current = undefined;
    return next?.targetId === gameId && !isStudio ? next?.handoff : undefined;
  }, [gameId, isStudio]);

  const clearModelLost = useCallback(() => setModelLost(false), []);

  const applyUpdateStatus = useCallback((next: UpdateStatusView | null, seq?: number) => {
    if (!next || (seq !== undefined && seq !== updateSeqRef.current)) return;
    setUpdateStatus(next);
  }, []);

  useEffect(() => {
    if (!info?.canCheckUpdates || updateInitRef.current) return;
    updateInitRef.current = true;
    const seq = ++updateSeqRef.current;
    const ac = new AbortController();
    void fetchUpdateStatus(ac.signal).then((st) => { if (!ac.signal.aborted) applyUpdateStatus(st, seq); });
    return () => ac.abort();
  }, [info?.canCheckUpdates, applyUpdateStatus]);

  useEffect(() => {
    if (!info?.canCheckUpdates || (updateStatus?.state !== "checking" && updateStatus?.state !== "downloading")) return;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      if (ac.signal.aborted) return;
      if (updateActionBusyRef.current > 0) {
        timer = setTimeout(() => void poll(), 300);
        return;
      }
      const seq = updateSeqRef.current;
      const st = await fetchUpdateStatus(ac.signal);
      if (ac.signal.aborted) return;
      if (seq === updateSeqRef.current && st) applyUpdateStatus(st, seq);
      if (!ac.signal.aborted && (seq !== updateSeqRef.current || !st || st.state === "checking" || st.state === "downloading")) {
        timer = setTimeout(() => void poll(), 500);
      }
    };
    timer = setTimeout(() => void poll(), 400);
    return () => { if (timer) clearTimeout(timer); ac.abort(); };
  }, [info?.canCheckUpdates, updateStatus?.state, applyUpdateStatus]);

  const runUpdateAction = useCallback(async (payload: UpdateActionPayload): Promise<boolean> => {
    if (payload.action === "open_data_dir") { const r = await postUpdateAction(payload); return "ok" in r && r.ok; }
    const seq = ++updateSeqRef.current;
    const blocksPoll = payload.action === "check" || payload.action === "channel";
    if (blocksPoll) {
      updateActionBusyRef.current++;
      setUpdateStatus((prev) => ({
        channel: prev?.channel ?? "github",
        ...(prev?.customUrl ? { customUrl: prev.customUrl } : {}),
        currentVersion: prev?.currentVersion ?? info?.build.version ?? "0.0.0",
        ...(prev?.currentCommit ? { currentCommit: prev.currentCommit } : {}),
        ...(prev?.canConfigureChannel ? { canConfigureChannel: prev.canConfigureChannel } : {}),
        state: "checking",
      }));
    }
    try {
      const res = await postUpdateAction(payload);
      if (seq !== updateSeqRef.current) return false;
      if ("channel" in res) {
        applyUpdateStatus(res, seq);
        return true;
      }
      if ("ok" in res && res.ok) return true;
      const errText = "error" in res ? (typeof res.error === "string" ? res.error : res.error.message || res.error.code) : "Update failed";
      setUpdateStatus((prev) => ({
        channel: prev?.channel ?? "github",
        ...(prev?.customUrl ? { customUrl: prev.customUrl } : {}),
        state: "error",
        currentVersion: prev?.currentVersion ?? info?.build.version ?? "0.0.0",
        ...(prev?.currentCommit ? { currentCommit: prev.currentCommit } : {}),
        ...(prev?.latestVersion ? { latestVersion: prev.latestVersion } : {}),
        ...(prev?.releaseUrl ? { releaseUrl: prev.releaseUrl } : {}),
        ...(prev?.canApply ? { canApply: prev.canApply } : {}),
        ...(prev?.canApplyFull ? { canApplyFull: prev.canApplyFull } : {}),
        ...(prev?.canConfigureChannel ? { canConfigureChannel: prev.canConfigureChannel } : {}),
        error: errText,
      }));
      return false;
    } finally {
      if (blocksPoll) updateActionBusyRef.current = Math.max(0, updateActionBusyRef.current - 1);
    }
  }, [applyUpdateStatus, info?.build.version]);

  return useMemo(() => ({
    info, loading: info === null, offline, language, theme, activeTheme, mode, activeMode, dualMode,
    safeMode, themeTrial, appearanceRev, readingWidth, activeWorld, encodedGameId, gameId, isStudio, notFound, badPath,
    modelLost, settingsOpen, settingsTab, gameSettingsOpen, openOverlays, activeGame, updateStatus, notesOpen, setNotesOpen, installBusy, setInstallBusy,
    t, setLanguage, setTheme, setMode, setEffectiveMode, toggleMode, setReadingWidth, setLookingAt,
    reapplyAppearance, enterSafeMode, exitSafeMode, resetAppearanceSafe, startThemeTrial,
    updateThemeTrialOverrides, updateThemeTrialSettings, clearThemeTrialSettings, keepThemeTrial,
    cancelThemeTrial, revertThemeTrial, refreshStart, openSettings, closeSettings,
    setGameSettingsOpen, setActiveGame, navigateHome, navigateGame, navigateStudio, consumeHandoff, clearModelLost, runUpdateAction,
  }), [
    info, offline, language, theme, activeTheme, mode, activeMode, dualMode, safeMode, themeTrial,
    appearanceRev, readingWidth, activeWorld, encodedGameId, gameId, isStudio, notFound, badPath, modelLost, settingsOpen, settingsTab,
    gameSettingsOpen, openOverlays, activeGame, updateStatus, notesOpen, setNotesOpen, installBusy, setInstallBusy, t, setLanguage, setTheme, setMode, setEffectiveMode, toggleMode, setReadingWidth,
    setLookingAt, reapplyAppearance, enterSafeMode, exitSafeMode, resetAppearanceSafe, startThemeTrial,
    updateThemeTrialOverrides, updateThemeTrialSettings, clearThemeTrialSettings, keepThemeTrial, cancelThemeTrial,
    revertThemeTrial, refreshStart, openSettings,
    closeSettings, setGameSettingsOpen, navigateHome, navigateGame, navigateStudio, consumeHandoff, clearModelLost, runUpdateAction,
  ]);
}

export function AppProvider({ children }: { children: ReactNode }) {
  const value = useAppValue();
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used within AppProvider");
  return ctx;
}
