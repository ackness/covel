import {
  BookOpen, Globe, HardDrive, Package, Palette, Puzzle, ShieldCheck,
  SlidersHorizontal, Sparkles, Terminal, Volume2, type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { ThemeRescueBanners } from "@/components/SafeModeBanner.tsx";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { DEFAULT_THEME_ID } from "@/lib/headless.ts";
import { getSoundVolume, isSoundEnabled, setSoundEnabled, setSoundVolume } from "@/lib/sound.ts";
import { cn } from "@/lib/utils";
import { useApp, type ReadingWidth } from "@/state/app.tsx";
import { AppearanceTab } from "./AppearanceTab.tsx";
import { DataTab } from "./DataTab.tsx";
import { DeveloperTab } from "./DeveloperTab.tsx";
import { GeneralTab } from "./GeneralTab.tsx";
import { ModelsTab } from "./ModelsTab.tsx";
import { NetworkTab } from "./NetworkTab.tsx";
import { PacksTab } from "./PacksTab.tsx";
import { PermissionsTab } from "./PermissionsTab.tsx";
import { PluginsTab } from "./PluginsTab.tsx";
import { ReadingTab, SoundTab } from "./ReadingSoundTabs.tsx";

export type DirtyGuard = () => { dirty: boolean; busy: boolean };

type TabId =
  | "general"
  | "appearance"
  | "reading"
  | "sound"
  | "models"
  | "network"
  | "plugins"
  | "permissions"
  | "packs"
  | "data"
  | "developer";

type NavItem = { id: TabId; labelKey: string; icon: LucideIcon };

function readDevMode(canDebug: boolean | undefined): boolean {
  return Boolean(canDebug) && localStorage.getItem("developerMode") === "1";
}

/**
 * Tabbed Global Settings Dialog:
 * Desktop vertical left rail + responsive mobile horizontal pill bar, dirty-state protection on
 * tab switches and close, and inline Safe Mode / Trial banners inside the modal focus scope.
 */
export default function SettingsDialog({ initialTab = "general" }: { initialTab?: string }) {
  const {
    info, language, settingsOpen, setLanguage, setTheme, setMode,
    setReadingWidth, reapplyAppearance, cancelThemeTrial, closeSettings, t,
  } = useApp();
  const { confirm } = useConfirm();

  const tabsId = useId();
  const panelId = `${tabsId}-panel`;
  const tabRefs = useRef(new Map<TabId, HTMLButtonElement>());
  const dirtyGuardRef = useRef<DirtyGuard | null>(null);
  const [isDesktop, setIsDesktop] = useState<boolean>(() => window.matchMedia("(min-width: 768px)").matches);
  const [tab, setTab] = useState<TabId>((initialTab as TabId) || "general");
  const [developerMode, setDeveloperMode] = useState<boolean>(() => readDevMode(info?.canDebug));
  const [syncRev, setSyncRev] = useState(0);
  const [customThemesRev, setCustomThemesRev] = useState(0);

  const registerDirtyGuard = useCallback((guard: DirtyGuard | null) => {
    dirtyGuardRef.current = guard;
  }, []);

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = () => setIsDesktop(mq.matches);
    setIsDesktop(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const navItems = useMemo<NavItem[]>(() => {
    if (!info) return [];
    const items: NavItem[] = [
      { id: "general", labelKey: "general_settings", icon: SlidersHorizontal },
      { id: "appearance", labelKey: "appearance", icon: Palette },
      { id: "reading", labelKey: "reading_settings", icon: BookOpen },
      { id: "sound", labelKey: "sound", icon: Volume2 },
      { id: "models", labelKey: "models", icon: Sparkles },
    ];
    if (!info.publicMode) items.push({ id: "network", labelKey: "network", icon: Globe });
    items.push({ id: "plugins", labelKey: "plugins", icon: Puzzle });
    if (!info.publicMode) items.push({ id: "permissions", labelKey: "permissions", icon: ShieldCheck });
    if (info.canInstallPacks) items.push({ id: "packs", labelKey: "install_packs", icon: Package });
    items.push({ id: "data", labelKey: "data_settings", icon: HardDrive });
    if (info.canDebug && developerMode) items.push({ id: "developer", labelKey: "developer", icon: Terminal });
    return items;
  }, [info, developerMode]);

  const activeTab: TabId = navItems.some((item) => item.id === tab) ? tab : "general";
  const activeMeta = navItems.find((item) => item.id === activeTab) ?? navItems[0];

  const guardNavigation = useCallback(async (): Promise<boolean> => {
    const state = dirtyGuardRef.current?.();
    if (!state) return true;
    if (state.busy) return false;
    if (!state.dirty) return true;
    return confirm({
      title: t("unsaved_changes"),
      description: t("discard_changes"),
      confirmLabel: t("discard_changes"),
      cancelLabel: t("keep_editing"),
      variant: "destructive",
    });
  }, [confirm, t]);

  const selectTab = useCallback(async (nextId: TabId, focusTab = false) => {
    if (nextId === activeTab) return;
    const allowed = await guardNavigation();
    if (!allowed) return;
    dirtyGuardRef.current = null;
    setTab(nextId);
    if (focusTab) {
      const btn = tabRefs.current.get(nextId);
      btn?.focus();
      btn?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activeTab, guardNavigation]);

  const requestClose = useCallback(async () => {
    const allowed = await guardNavigation();
    if (!allowed) return;
    dirtyGuardRef.current = null;
    closeSettings();
  }, [guardNavigation, closeSettings]);

  // Sync tab target when openSettings(tab) is called without remounting the Dialog.
  useEffect(() => {
    if (!settingsOpen || !initialTab) return;
    const next = initialTab as TabId;
    if (next !== tab && navItems.some((item) => item.id === next)) {
      void selectTab(next);
    }
  }, [settingsOpen, initialTab]);

  const handleSettingsSynced = useCallback(() => {
    const hadLang = localStorage.getItem("language") !== null;
    const hadTheme = localStorage.getItem("theme") !== null;
    const hadMode = localStorage.getItem("mode") !== null;
    const hadWidth = localStorage.getItem("readingWidth") !== null;
    const hadSound = localStorage.getItem("soundEnabled") !== null;
    const hadVol = localStorage.getItem("soundVolume") !== null;

    const nextLang = localStorage.getItem("language") ?? navigator.language ?? "en";
    const nextTheme = localStorage.getItem("theme") ?? DEFAULT_THEME_ID;
    const storedMode = localStorage.getItem("mode");
    const nextWidthRaw = localStorage.getItem("readingWidth");
    const nextWidth: ReadingWidth = nextWidthRaw === "narrow" || nextWidthRaw === "wide" ? nextWidthRaw : "normal";

    setTheme(nextTheme);
    if (!hadTheme) localStorage.removeItem("theme");
    setReadingWidth(nextWidth);
    if (!hadWidth) localStorage.removeItem("readingWidth");
    const defaultMode = info?.themes.find((item) => item.id === nextTheme)?.modes[0] ?? "dark";
    if (hadMode && (storedMode === "dark" || storedMode === "light")) setMode(storedMode);
    else {
      setMode(defaultMode);
      localStorage.removeItem("mode");
    }
    if (nextLang !== language) {
      setLanguage(nextLang);
      if (!hadLang) localStorage.removeItem("language");
    }

    setSoundEnabled(isSoundEnabled());
    setSoundVolume(getSoundVolume());
    if (!hadSound) localStorage.removeItem("soundEnabled");
    if (!hadVol) localStorage.removeItem("soundVolume");

    cancelThemeTrial();
    setDeveloperMode(readDevMode(info?.canDebug));
    setSyncRev((n) => n + 1);
    setCustomThemesRev((n) => n + 1);
    reapplyAppearance();
    dispatchEvent(new Event("covel:reading"));
    dispatchEvent(new Event("covel:settings"));
  }, [info?.canDebug, info?.themes, language, setLanguage, setTheme, setMode, setReadingWidth, reapplyAppearance, cancelThemeTrial]);

  const handleTabKeyDown = (e: React.KeyboardEvent, orientation: "horizontal" | "vertical") => {
    const idx = navItems.findIndex((item) => item.id === activeTab);
    if (idx < 0 || navItems.length === 0) return;
    const prevKey = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
    const nextKey = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
    let nextIdx = -1;
    if (e.key === nextKey) nextIdx = (idx + 1) % navItems.length;
    else if (e.key === prevKey) nextIdx = (idx - 1 + navItems.length) % navItems.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = navItems.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      void selectTab(navItems[nextIdx]!.id, true);
    }
  };

  const setTabButtonRef = (id: TabId) => (node: HTMLButtonElement | null) => {
    if (node) tabRefs.current.set(id, node);
    else tabRefs.current.delete(id);
  };

  if (!info) return null;

  return (
    <Dialog open={settingsOpen} onOpenChange={(next) => { if (!next) void requestClose(); }}>
      <DialogContent
        closeLabel={t("close")}
        className="@container/settings h-[min(90dvh,46rem)] w-[min(96vw,58rem)] max-w-none gap-0 p-0"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>{t("settings")}</DialogTitle>
          <DialogDescription>{activeMeta ? t(activeMeta.labelKey) : t("settings")}</DialogDescription>
        </DialogHeader>

        <ThemeRescueBanners inline />

        {/* Mobile compact horizontal tab strip */}
        {!isDesktop ? (
          <div
            role="tablist"
            aria-orientation="horizontal"
            aria-label={t("settings")}
            onKeyDown={(e) => handleTabKeyDown(e, "horizontal")}
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-secondary/45 px-3 py-2"
          >
            {navItems.map((item) => {
              const Icon = item.icon;
              const selected = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  ref={setTabButtonRef(item.id)}
                  id={`${tabsId}-tab-${item.id}`}
                  type="button"
                  role="tab"
                  tabIndex={selected ? 0 : -1}
                  aria-selected={selected}
                  aria-controls={panelId}
                  onClick={() => void selectTab(item.id)}
                  className={cn(
                    "inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-sm px-2.5 py-1.5 text-xs font-medium transition-colors",
                    selected
                      ? "border border-border bg-popover text-foreground shadow-[var(--shadow-sm)]"
                      : "border border-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{t(item.labelKey)}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {/* Desktop split: left vertical nav rail + scrollable right content pane */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {isDesktop ? (
            <nav
              role="tablist"
              aria-orientation="vertical"
              aria-label={t("settings")}
              onKeyDown={(e) => handleTabKeyDown(e, "vertical")}
              className="covel-scroll flex w-48 shrink-0 flex-col gap-0.5 border-e border-border bg-secondary/40 p-2.5"
            >
              {navItems.map((item) => {
                const Icon = item.icon;
                const selected = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    ref={setTabButtonRef(item.id)}
                    id={`${tabsId}-tab-${item.id}`}
                    type="button"
                    role="tab"
                    tabIndex={selected ? 0 : -1}
                    aria-selected={selected}
                    aria-controls={panelId}
                    onClick={() => void selectTab(item.id)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-start text-xs font-medium transition-colors active:scale-[0.99]",
                      selected
                        ? "border border-border bg-popover text-foreground shadow-[var(--shadow-sm)]"
                        : "border border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    <Icon className="size-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{t(item.labelKey)}</span>
                  </button>
                );
              })}
            </nav>
          ) : null}

          <ScrollArea className="min-w-0 flex-1 px-4 py-4 sm:px-6 sm:py-5">
            <div
              id={panelId}
              role="tabpanel"
              aria-labelledby={`${tabsId}-tab-${activeTab}`}
              className="mx-auto max-w-2xl pb-4"
            >
              {activeTab === "general" ? (
                <GeneralTab
                  developerMode={developerMode}
                  onDeveloperChange={setDeveloperMode}
                  customThemesRev={customThemesRev}
                />
              ) : null}
              {activeTab === "appearance" ? (
                <AppearanceTab
                  syncRev={syncRev}
                  customThemesRev={customThemesRev}
                  onThemesChanged={() => setCustomThemesRev((n) => n + 1)}
                />
              ) : null}
              {activeTab === "reading" ? <ReadingTab /> : null}
              {activeTab === "sound" ? <SoundTab /> : null}
              {activeTab === "models" ? <ModelsTab registerDirtyGuard={registerDirtyGuard} /> : null}
              {activeTab === "network" ? <NetworkTab registerDirtyGuard={registerDirtyGuard} /> : null}
              {activeTab === "plugins" ? <PluginsTab syncRev={syncRev} /> : null}
              {activeTab === "permissions" ? <PermissionsTab /> : null}
              {activeTab === "packs" ? <PacksTab /> : null}
              {activeTab === "data" ? <DataTab onSettingsSynced={handleSettingsSynced} /> : null}
              {activeTab === "developer" ? <DeveloperTab /> : null}
            </div>
          </ScrollArea>
        </div>
      </DialogContent>
    </Dialog>
  );
}
