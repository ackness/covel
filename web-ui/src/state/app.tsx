import type { Json } from "#kernel";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  applyThemeStyles, fetchStart, resolveMode, resolveTheme, syncPublicModelFlag,
  type OpenHandoff, type Start, type ViewsEvent, type WorldInfo,
} from "@/api/client.ts";
import { useRouteHash } from "@/hooks/use-route-hash.ts";
import { DEFAULT_THEME_ID, initialWorld, subscribeBrowserSaves, syncBrowserGames } from "@/lib/headless.ts";
import { useOverlayCount } from "@/state/overlays.tsx";

export type Mode = "dark" | "light";
export type ReadingWidth = "narrow" | "normal" | "wide";
export type GameCallResult = { ok: true; value: Json } | { ok: false; code: string; message: string };
export type ActiveGameBridge = {
  encodedId: string;
  views: ViewsEvent | null;
  error: string;
  call: (name: string, input: Json, at?: number) => Promise<GameCallResult>;
};

function readStoredMode(): Mode | null {
  const v = localStorage.getItem("mode");
  return v === "dark" || v === "light" ? v : null;
}

function readStoredWidth(): ReadingWidth {
  const v = localStorage.getItem("readingWidth");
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

export type AppContextValue = {
  info: Start | null;
  loading: boolean;
  offline: boolean;
  language: string;
  theme: string;
  activeTheme: string;
  mode: Mode | null;
  activeMode: Mode;
  dualMode: boolean;
  readingWidth: ReadingWidth;
  lookingAt: string | undefined;
  activeWorld: WorldInfo | undefined;
  encodedGameId: string | null;
  gameId: string | null;
  modelLost: boolean;
  settingsOpen: boolean;
  settingsFocusModels: boolean;
  gameSettingsOpen: boolean;
  openOverlays: number;
  activeGame: ActiveGameBridge | null;
  t: (key: string, values?: Record<string, string | number>) => string;
  setLanguage: (next: string) => void;
  setTheme: (next: string) => void;
  setMode: (next: Mode) => void;
  toggleMode: () => void;
  setReadingWidth: (next: ReadingWidth) => void;
  setLookingAt: (worldId: string) => void;
  reapplyAppearance: () => void;
  refreshStart: () => Promise<Start | null>;
  openSettings: (focusModels?: boolean) => void;
  closeSettings: () => void;
  setGameSettingsOpen: (open: boolean) => void;
  setActiveGame: (next: ActiveGameBridge | null) => void;
  navigateHome: () => void;
  navigateGame: (gameId: string, handoff?: OpenHandoff) => void;
  consumeHandoff: () => OpenHandoff | undefined;
  clearModelLost: () => void;
};

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const { encodedGameId, gameId } = useRouteHash();
  const openOverlays = useOverlayCount();
  const openOverlaysRef = useRef(openOverlays);
  const staleHomeRef = useRef(false);
  const [info, setInfo] = useState<Start | null>(null);
  const [offline, setOffline] = useState(false);
  const [language, setLanguageState] = useState<string>(() => localStorage.getItem("language") ?? navigator.language ?? "en");
  const [theme, setThemeState] = useState<string>(() => localStorage.getItem("theme") ?? DEFAULT_THEME_ID);
  const [mode, setModeState] = useState<Mode | null>(readStoredMode);
  const [readingWidth, setReadingWidthState] = useState<ReadingWidth>(readStoredWidth);
  const [lookingAt, setLookingAtState] = useState<string | undefined>(undefined);
  const [modelLost, setModelLost] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsFocusModels, setSettingsFocusModels] = useState(false);
  const [gameSettingsRequested, setGameSettingsRequested] = useState(false);
  const [activeGame, setActiveGame] = useState<ActiveGameBridge | null>(null);
  const [appearanceRev, setAppearanceRev] = useState(0);

  const loadSeq = useRef(0);
  const handoffRef = useRef<OpenHandoff | undefined>(undefined);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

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
        localStorage.setItem("language", "en");
        setLanguageState("en");
        return loadStart("en");
      }
      setOffline(true);
      retryTimer.current = setTimeout(() => {
        if (seq === loadSeq.current) void loadStart(lang);
      }, 2000);
      return null;
    }
    const data = res.data;
    if (data.publicMode) {
      const lost = syncPublicModelFlag(data.hasModel);
      if (lost) setModelLost(true);
      else if (data.hasModel) setModelLost(false);
      await syncBrowserGames(data);
      if (seq !== loadSeq.current) return null;
    }
    setOffline(false);
    setInfo(data);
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
    if (openOverlays === 0 && staleHomeRef.current && !encodedGameId) {
      staleHomeRef.current = false;
      void loadStart(language);
    }
  }, [openOverlays, encodedGameId, language, loadStart]);

  /* Sync cross-tab IndexedDB save changes on Home in public mode, deferring while any modal is open. */
  useEffect(() => {
    if (!info?.publicMode || encodedGameId) return;
    const ac = new AbortController();
    subscribeBrowserSaves((msg) => {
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
    if (!info) return undefined;
    if (gameId) {
      const game = info.games.find((g) => g.id === gameId);
      return game?.world ? info.worlds.find((w) => w.id === game.world) : undefined;
    }
    return initialWorld(info, lookingAt);
  }, [info, gameId, lookingAt]);

  const themeResolution = useMemo(() => {
    if (!info) return { active: undefined, own: DEFAULT_THEME_ID, meta: undefined, custom: undefined };
    return resolveTheme(info.themes, theme, activeWorld);
  }, [info, theme, activeWorld]);

  const activeTheme = themeResolution.active ?? DEFAULT_THEME_ID;
  const activeMode = useMemo<Mode>(
    () => resolveMode(themeResolution.meta, mode, themeResolution.custom?.mode),
    [themeResolution.meta, mode, themeResolution.custom?.mode],
  );
  const dualMode = (themeResolution.meta?.modes.length ?? 1) > 1;
  const gameSettingsOpen = gameSettingsRequested && encodedGameId !== null;

  useEffect(() => {
    if (!info) return;
    document.title = activeWorld ? `${activeWorld.title} - Covel` : "Covel";
    void applyThemeStyles(info.themes, theme, mode, activeWorld, gameId);
  }, [info, theme, mode, activeWorld, gameId, appearanceRev]);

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
    localStorage.setItem("language", next);
    setLanguageState(next);
  }, []);

  const setTheme = useCallback((next: string) => {
    localStorage.setItem("theme", next);
    setThemeState(next);
  }, []);

  const setMode = useCallback((next: Mode) => {
    localStorage.setItem("mode", next);
    setModeState(next);
  }, []);

  const toggleMode = useCallback(() => {
    if (!dualMode) return;
    setMode(activeMode === "dark" ? "light" : "dark");
  }, [dualMode, activeMode, setMode]);

  const setReadingWidth = useCallback((next: ReadingWidth) => {
    localStorage.setItem("readingWidth", next);
    setReadingWidthState(next);
  }, []);

  const setLookingAt = useCallback((worldId: string) => {
    setLookingAtState(worldId);
  }, []);

  const reapplyAppearance = useCallback(() => {
    setAppearanceRev((n) => n + 1);
  }, []);

  const refreshStart = useCallback(() => loadStart(language), [loadStart, language]);

  const openSettings = useCallback((focusModels = false) => {
    setSettingsFocusModels(focusModels);
    setSettingsOpen(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsFocusModels(false);
  }, []);

  const setGameSettingsOpen = useCallback((open: boolean) => {
    setGameSettingsRequested(open);
  }, []);

  const navigateHome = useCallback(() => {
    setGameSettingsRequested(false);
    if (location.hash) location.hash = "";
    void loadStart(language);
  }, [language, loadStart]);

  const navigateGame = useCallback((gameId: string, handoff?: OpenHandoff) => {
    setGameSettingsRequested(false);
    handoffRef.current = handoff;
    location.hash = `#/${encodeURIComponent(gameId)}`;
  }, []);

  const consumeHandoff = useCallback(() => {
    const next = handoffRef.current;
    handoffRef.current = undefined;
    return next;
  }, []);

  const clearModelLost = useCallback(() => setModelLost(false), []);

  const value = useMemo<AppContextValue>(() => ({
    info,
    loading: info === null,
    offline,
    language,
    theme,
    activeTheme,
    mode,
    activeMode,
    dualMode,
    readingWidth,
    lookingAt,
    activeWorld,
    encodedGameId,
    gameId,
    modelLost,
    settingsOpen,
    settingsFocusModels,
    gameSettingsOpen,
    openOverlays,
    activeGame,
    t,
    setLanguage,
    setTheme,
    setMode,
    toggleMode,
    setReadingWidth,
    setLookingAt,
    reapplyAppearance,
    refreshStart,
    openSettings,
    closeSettings,
    setGameSettingsOpen,
    setActiveGame,
    navigateHome,
    navigateGame,
    consumeHandoff,
    clearModelLost,
  }), [
    info, offline, language, theme, activeTheme, mode, activeMode, dualMode, readingWidth, lookingAt, activeWorld,
    encodedGameId, gameId, modelLost, settingsOpen, settingsFocusModels, gameSettingsOpen, openOverlays, activeGame, t, setLanguage,
    setTheme, setMode, toggleMode, setReadingWidth, setLookingAt, reapplyAppearance, refreshStart,
    openSettings, closeSettings, setGameSettingsOpen, navigateHome, navigateGame, consumeHandoff, clearModelLost,
  ]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used within AppProvider");
  return ctx;
}
