import {
  BookOpen, BookText, Compass, Download, Eye, Globe, HardDrive, Maximize2, Moon, Package, Palette,
  RotateCcw, Search, Settings, ShieldAlert, Sparkles, Sun, Volume2, VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { docsUrlFor, GITHUB_URL, GitHubMark } from "@/components/ExternalLinks.tsx";
import { KeyCap } from "@/components/KeyCap.tsx";
import { SearchField } from "@/components/SearchField.tsx";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { cn, downloadBlob } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";
import { formatStoryMarkdown, markdownFilename } from "../../../web/shared/export-markdown.ts";

type PaletteGroup = "game" | "nav" | "view" | "worlds" | "saves";
type PaletteItem = { id: string; group: PaletteGroup; label: string; hint?: string; keywords: string; icon: ReactNode; run: () => void | Promise<void> };

const GROUPS: readonly [PaletteGroup, string][] = [
  ["game", "cmd_group_game"], ["nav", "cmd_group_nav"], ["view", "cmd_group_view"], ["worlds", "cmd_group_worlds"], ["saves", "cmd_group_saves"],
];
const emitGameCmd = (action: string) => { window.dispatchEvent(new CustomEvent("covel:game-command", { detail: { action } })); };

/** Global Ctrl+K / Cmd+K quick-action palette across navigation, active game controls, worlds, and saves. */
export function CommandPalette() {
  const {
    info, language, activeMode, dualMode, safeMode, activeWorld, activeGame, encodedGameId, gameId, isStudio, notFound, openOverlays,
    setLookingAt, toggleMode, enterSafeMode, exitSafeMode, openSettings, setGameSettingsOpen, navigateHome, navigateGame, t,
  } = useApp();
  const { toast } = useToast();

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const itemRefs = useRef(new Map<number, HTMLButtonElement>());
  const stateRef = useRef({ open, openOverlays });
  stateRef.current = { open, openOverlays };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        if (!stateRef.current.open && stateRef.current.openOverlays > 0) return;
        e.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => { if (open) { setQuery(""); setActiveIdx(0); } }, [open]);

  const exportMarkdown = useCallback(() => {
    if (!activeGame || activeGame.steps.length === 0) return void toast({ title: t("unavailable"), variant: "destructive" });
    const title = info?.games.find((g) => g.id === gameId)?.title || activeWorld?.title || gameId || "Story";
    downloadBlob(new Blob([formatStoryMarkdown(title, activeGame.steps)], { type: "text/markdown;charset=utf-8" }), markdownFilename(title, gameId ?? undefined));
    toast({ title: t("export_markdown_done"), variant: "success" });
  }, [activeGame, info?.games, gameId, activeWorld?.title, toast, t]);

  const items = useMemo<PaletteItem[]>(() => {
    if (!info) return [];
    const list: PaletteItem[] = [];
    const liveGame = Boolean(encodedGameId && !activeGame?.removed && !(isStudio && !info.canAuthorWorlds));
    if (liveGame && !isStudio) {
      list.push(
        ...(activeGame?.undoable ? [{ id: "game:undo", group: "game" as const, label: t("undo"), keywords: "undo rewind", icon: <RotateCcw className="size-3.5" aria-hidden="true" />, run: () => emitGameCmd("undo") }] : []),
        ...(activeGame?.views?.canSearchHistory ? [{ id: "game:history", group: "game" as const, label: t("history_title"), keywords: "history search episodes turns log", icon: <Search className="size-3.5" aria-hidden="true" />, run: () => emitGameCmd("history") }] : []),
        ...(activeGame?.hasScene ? [
          { id: "game:view", group: "game" as const, label: `${t("view_read")} / ${t("view_stage")}`, keywords: "read stage view mode", icon: <Eye className="size-3.5" aria-hidden="true" />, run: () => emitGameCmd("toggle-view") },
          { id: "game:immersive", group: "game" as const, label: t("stage_immersive"), keywords: "immersive fullscreen stage", icon: <Maximize2 className="size-3.5" aria-hidden="true" />, run: () => emitGameCmd("immersive") },
        ] : []),
        {
          id: "game:mute",
          group: "game",
          label: activeGame?.muted ? t("sound_unmute") : t("sound_mute"),
          keywords: "mute unmute audio sound",
          icon: activeGame?.muted ? <Volume2 className="size-3.5" aria-hidden="true" /> : <VolumeX className="size-3.5" aria-hidden="true" />,
          run: () => emitGameCmd("mute"),
        },
        { id: "game:export-md", group: "game", label: t("export_markdown"), keywords: "export markdown md story", icon: <Download className="size-3.5" aria-hidden="true" />, run: exportMarkdown },
        { id: "game:adjust", group: "game", label: t("adjust"), keywords: "game settings plugins branches", icon: <Settings className="size-3.5" aria-hidden="true" />, run: () => setGameSettingsOpen(true) },
      );
    }
    if (encodedGameId || notFound) {
      list.push({ id: "nav:home", group: "nav", label: t("worlds"), keywords: "home worlds lobby", icon: <Globe className="size-3.5" aria-hidden="true" />, run: navigateHome });
    }
    list.push(
      { id: "nav:settings", group: "nav", label: t("settings"), keywords: "settings general preferences", icon: <Settings className="size-3.5" aria-hidden="true" />, run: () => openSettings("general") },
      { id: "nav:appearance", group: "nav", label: t("appearance"), keywords: "appearance theme colors font", icon: <Palette className="size-3.5" aria-hidden="true" />, run: () => openSettings("appearance") },
      { id: "nav:models", group: "nav", label: t("models"), keywords: "models ai api key provider", icon: <Sparkles className="size-3.5" aria-hidden="true" />, run: () => openSettings("models") },
      { id: "nav:data", group: "nav", label: t("data_settings"), keywords: "data export import backup", icon: <HardDrive className="size-3.5" aria-hidden="true" />, run: () => openSettings("data") },
      ...(info.canInstallPacks ? [{ id: "nav:packs", group: "nav" as const, label: t("install_packs"), keywords: "packs import zip", icon: <Package className="size-3.5" aria-hidden="true" />, run: () => openSettings("packs") }] : []),
      { id: "nav:onboarding", group: "nav", label: t("onboarding_open"), keywords: "onboarding setup wizard guide", icon: <Compass className="size-3.5" aria-hidden="true" />, run: () => { window.dispatchEvent(new Event("covel:open-onboarding")); } },
      { id: "nav:docs", group: "nav", label: t("docs_link"), keywords: "docs documentation guide manual help", icon: <BookText className="size-3.5" aria-hidden="true" />, run: () => { window.open(docsUrlFor(language), "_blank", "noopener,noreferrer"); } },
      { id: "nav:github", group: "nav", label: t("github_link"), keywords: "github repo source code open source", icon: <GitHubMark className="size-3.5" />, run: () => { window.open(GITHUB_URL, "_blank", "noopener,noreferrer"); } },
    );
    if (dualMode) {
      list.push({ id: "view:mode", group: "view", label: activeMode === "dark" ? t("light_mode") : t("dark_mode"), keywords: "dark light mode theme color", icon: activeMode === "dark" ? <Sun className="size-3.5" aria-hidden="true" /> : <Moon className="size-3.5" aria-hidden="true" />, run: toggleMode });
    }
    list.push({ id: "view:safe", group: "view", label: safeMode ? t("safe_mode_exit") : t("safe_mode_title"), keywords: "safe mode rescue reset", icon: <ShieldAlert className="size-3.5" aria-hidden="true" />, run: () => (safeMode ? exitSafeMode() : enterSafeMode()) });
    for (const w of info.worlds) {
      list.push({ id: `world:${w.id}`, group: "worlds", label: w.title, hint: w.id, keywords: `${w.title} ${w.id} ${w.summary}`, icon: <Globe className="size-3.5" aria-hidden="true" />, run: () => { setLookingAt(w.id); navigateHome(); } });
    }
    for (const g of info.games.slice(0, 12)) {
      list.push({ id: `save:${g.id}`, group: "saves", label: g.title || g.id, hint: g.world ?? undefined, keywords: `${g.title ?? ""} ${g.id} ${g.world ?? ""}`, icon: <BookOpen className="size-3.5" aria-hidden="true" />, run: () => navigateGame(g.id) });
    }
    return list;
  }, [info, language, encodedGameId, isStudio, notFound, activeGame?.removed, activeGame?.hasScene, activeGame?.undoable, activeGame?.muted, activeGame?.views?.canSearchHistory, dualMode, activeMode, safeMode, t, exportMarkdown, setGameSettingsOpen, navigateHome, openSettings, toggleMode, exitSafeMode, enterSafeMode, setLookingAt, navigateGame]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? items.filter((item) => item.label.toLowerCase().includes(q) || item.keywords.toLowerCase().includes(q)) : items;
  }, [items, query]);
  const clampedIdx = filtered.length > 0 ? Math.min(activeIdx, filtered.length - 1) : 0;

  useEffect(() => { itemRefs.current.get(clampedIdx)?.scrollIntoView({ block: "nearest" }); }, [clampedIdx]);
  if (!info) return null;

  const execute = (item: PaletteItem) => { setOpen(false); void item.run(); };
  const grouped = GROUPS.map(([group, labelKey]) => ({
    group, labelKey, entries: filtered.map((item, flatIndex) => ({ item, flatIndex })).filter(({ item }) => item.group === group),
  })).filter((g) => g.entries.length > 0);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent showClose={false} closeLabel={t("close")} data-slot="command-palette" className="top-[18%] max-h-[68dvh] w-[min(94vw,34rem)] translate-y-0 gap-0 p-0">
        <DialogTitle className="sr-only">{t("cmd_palette")}</DialogTitle>
        <DialogDescription className="sr-only">{t("cmd_palette_placeholder")}</DialogDescription>
        <div className="border-b border-border p-3">
          <SearchField
            autoFocus
            value={query}
            placeholder={t("cmd_palette_placeholder")}
            aria-label={t("cmd_palette")}
            clearLabel={t("clear")}
            onValueChange={(next) => { setQuery(next); setActiveIdx(0); }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && filtered.length) { e.preventDefault(); setActiveIdx((i) => (i + 1) % filtered.length); }
              else if (e.key === "ArrowUp" && filtered.length) { e.preventDefault(); setActiveIdx((i) => (i - 1 + filtered.length) % filtered.length); }
              else if (e.key === "Home") { e.preventDefault(); setActiveIdx(0); }
              else if (e.key === "End" && filtered.length) { e.preventDefault(); setActiveIdx(filtered.length - 1); }
              else if (e.key === "Enter" && filtered[clampedIdx]) { e.preventDefault(); execute(filtered[clampedIdx]!); }
            }}
          />
        </div>
        <ScrollArea className="max-h-[48dvh] min-h-0 flex-1 p-2">
          {grouped.length === 0 ? (
            <p data-slot="command-palette-empty" className="py-8 text-center text-xs text-muted-foreground">{t("cmd_palette_empty")}</p>
          ) : (
            <div role="listbox" aria-label={t("cmd_palette")} className="space-y-2">
              {grouped.map(({ group, labelKey, entries }) => (
                <div key={group} data-slot="command-palette-group" className="space-y-0.5">
                  <div className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{t(labelKey)}</div>
                  {entries.map(({ item, flatIndex }) => {
                    const active = flatIndex === clampedIdx;
                    return (
                      <button
                        key={item.id}
                        ref={(node) => { if (node) itemRefs.current.set(flatIndex, node); else itemRefs.current.delete(flatIndex); }}
                        type="button"
                        role="option"
                        aria-selected={active}
                        data-slot="command-palette-item"
                        onMouseEnter={() => setActiveIdx(flatIndex)}
                        onClick={() => execute(item)}
                        className={cn("flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2.5 py-2 text-start text-xs font-medium transition-colors", active ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-accent/60")}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="shrink-0 text-muted-foreground">{item.icon}</span>
                          <span className="truncate">{item.label}</span>
                        </span>
                        {item.hint ? <span className="covel-tabular shrink-0 text-[11px] text-muted-foreground">{item.hint}</span> : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </ScrollArea>
        <div className="flex items-center justify-between border-t border-border bg-secondary/40 px-3 py-1.5 text-[11px] text-muted-foreground">
          <span>{t("cmd_palette")}</span>
          <span className="flex items-center gap-1.5"><KeyCap>Enter</KeyCap><KeyCap>Esc</KeyCap></span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
