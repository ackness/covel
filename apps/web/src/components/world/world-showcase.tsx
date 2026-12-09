import { useEffect, useRef, useState, type ReactNode } from "react";
import { useWorldThemeMusic } from "./world-music.js";
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  LayoutGrid,
  Play,
  Plug,
  Search,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import type { SessionRecord, WorldRecord } from "@/services/api.js";
import { matchesWorldQuery, text } from "@/components/world/editor-helpers.js";
import { useOverflowEdges } from "@/hooks/use-overflow-edges.js";
import {
  applyFallbackWorldImage,
  worldPitchLabel,
  worldVisual,
} from "@/lib/world-visuals.js";
import { packageByline, worldPackageInfo } from "@/lib/package-info.js";
import { worldLanguageName, worldTextForPlayer } from "@/lib/world-locale.js";
import { isWorldDeletable } from "./world-deletion.js";
import { WorldUpdateBadge } from "./world-update-badge.js";
import {
  ShowcaseBackdrop,
  SlideIndicator,
  WorldGalleryLightbox,
  WorldGalleryStrip,
  useSlideshow,
  useWorldArt,
} from "./world-gallery.js";
import { WorldPrimaryActions, accentStyle } from "./world-list-variants.js";
import type { WorldListViewProps } from "./world-list-view.js";
import { mostRecentSession } from "./use-recent-sessions.js";

type Translate = WorldListViewProps["t"];

/** Every world as a searchable grid, for a list too long for the strip. */
function AllWorldsDialog({
  worlds,
  selectedId,
  open,
  onOpenChange,
  onSelect,
  t,
  interfaceLocale,
}: {
  readonly worlds: readonly WorldRecord[];
  readonly selectedId: string;
  readonly interfaceLocale: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelect: (worldId: string) => void;
  readonly t: Translate;
}) {
  const [query, setQuery] = useState("");
  const visible = worlds.filter((world) => matchesWorldQuery(world, query));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {t("session.allWorlds", { total: worlds.length })}
          </DialogTitle>
        </DialogHeader>
        <label className="ui-world-search flex h-10 items-center gap-2 rounded-(--radius-control) border border-border bg-card px-3 text-muted-foreground">
          <Search className="h-4 w-4 shrink-0" aria-hidden />
          <span className="sr-only">{t("session.searchWorlds")}</span>
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("session.searchWorlds")}
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          {query.length > 0 && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label={t("session.clearSearch", "Clear search")}
              className="flex size-6 shrink-0 items-center justify-center rounded-(--radius-sm) text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
        </label>
        <div className="grid max-h-[60vh] grid-cols-1 gap-3 overflow-y-auto overscroll-contain sm:grid-cols-2 md:grid-cols-3">
          {visible.map((world) => {
            const shown = worldTextForPlayer(world, interfaceLocale);
            const pitch = worldPitchLabel(
              world,
              shown.playLocale ?? interfaceLocale,
            );
            const visual = worldVisual(world);
            const tagLine = (world.tags ?? []).slice(0, 3).join(" · ");
            return (
              <button
                key={world.id}
                type="button"
                aria-pressed={world.id === selectedId}
                onClick={() => {
                  onSelect(world.id);
                  onOpenChange(false);
                }}
                style={accentStyle(visual.accent)}
                className="group overflow-hidden rounded-(--radius-card) border border-border bg-card text-left transition-all hover:border-(--rule-strong-color) aria-pressed:border-(--accent-primary)"
              >
                <div className="relative aspect-16/10 w-full overflow-hidden bg-muted">
                  <img
                    src={visual.image}
                    onError={applyFallbackWorldImage}
                    alt=""
                    aria-hidden="true"
                    loading="lazy"
                    className="h-full w-full object-cover motion-safe:transition-transform motion-safe:duration-300 motion-safe:group-hover:scale-105"
                    draggable={false}
                  />
                </div>
                <span className="block px-3 py-2.5">
                  <span className="ui-title line-clamp-1 block text-sm">
                    {shown.name}
                  </span>
                  <WorldUpdateBadge world={world} t={t} />
                  {(pitch || tagLine) && (
                    <span className="mt-0.5 line-clamp-1 block text-xs text-muted-foreground">
                      {pitch ?? tagLine}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
        {visible.length === 0 && (
          <div className="flex flex-col items-center gap-2 py-8 text-center">
            <p className="text-sm text-muted-foreground">
              {t("session.searchWorldsEmpty")}
            </p>
            {query.length > 0 && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="ui-btn h-8 px-3 text-xs"
              >
                {t("session.clearSearch", "Clear search")}
              </button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The strip of landscape world posters. Any number of worlds stays one row:
 * what does not fit scrolls, with the cut-off edge faded, and the controls
 * above the strip offer steps to either side and the full searchable list.
 */
function WorldRail({
  worlds,
  selectedId,
  busy,
  leading,
  recentSessions,
  onSelect,
  t,
  interfaceLocale,
}: {
  readonly worlds: readonly WorldRecord[];
  readonly selectedId: string;
  readonly busy: boolean;
  readonly interfaceLocale: string;
  /** Controls that share the row above the strip. */
  readonly leading: ReactNode;
  readonly recentSessions?: ReadonlyMap<string, SessionRecord>;
  readonly onSelect: (worldId: string) => void;
  readonly t: Translate;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const edges = useOverflowEdges(railRef, worlds.length);
  const overflowing = edges.start || edges.end;
  const [browsing, setBrowsing] = useState(false);

  // Scrolls the strip only: the page keeps its place.
  useEffect(() => {
    const rail = railRef.current;
    const active = rail?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!rail || !active) return;
    const start = active.offsetLeft;
    const end = start + active.offsetWidth;
    if (start < rail.scrollLeft) rail.scrollTo?.({ left: start - 24 });
    else if (end > rail.scrollLeft + rail.clientWidth)
      rail.scrollTo?.({
        left: end - rail.clientWidth + 24,
      });
  }, [selectedId]);

  const step = (direction: 1 | -1) => {
    const rail = railRef.current;
    rail?.scrollBy?.({
      left: direction * rail.clientWidth * 0.8,
    });
  };

  return (
    <div className="flex min-w-0 max-w-full flex-col items-end gap-3">
      <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
        {leading}
        {overflowing && (
          <>
            <button
              type="button"
              onClick={() => step(-1)}
              disabled={!edges.start}
              aria-label={t("session.worldsScrollBack")}
              title={t("session.worldsScrollBack")}
              className="ui-btn ui-world-glass size-9 p-0"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden />
            </button>
            <button
              type="button"
              onClick={() => step(1)}
              disabled={!edges.end}
              aria-label={t("session.worldsScrollForward")}
              title={t("session.worldsScrollForward")}
              className="ui-btn ui-world-glass size-9 p-0"
            >
              <ChevronRight className="h-4 w-4" aria-hidden />
            </button>
          </>
        )}
        {worlds.length > 1 && (
          <button
            type="button"
            onClick={() => setBrowsing(true)}
            disabled={busy}
            className="ui-btn ui-world-glass h-9 px-3 text-xs sm:text-[13px]"
          >
            <LayoutGrid className="h-3.5 w-3.5" aria-hidden />
            {t("session.allWorlds", { total: worlds.length })}
          </button>
        )}
      </div>
      {worlds.length > 1 && (
        <div
          ref={railRef}
          data-fade-start={edges.start}
          data-fade-end={edges.end}
          className="ui-scroll-fade ui-world-rail relative flex max-w-full gap-2.5 overflow-x-auto overscroll-x-contain pb-1.5 pt-1 motion-safe:scroll-smooth sm:gap-3"
          onKeyDown={(event) => {
            const delta =
              event.key === "ArrowRight"
                ? 1
                : event.key === "ArrowLeft"
                  ? -1
                  : 0;
            const next =
              worlds[
                worlds.findIndex((world) => world.id === selectedId) + delta
              ];
            if (!delta || !next || busy) return;
            event.preventDefault();
            onSelect(next.id);
            event.currentTarget
              .querySelector<HTMLElement>(
                `[data-world-id="${CSS.escape(next.id)}"]`,
              )
              ?.focus({ preventScroll: true });
          }}
        >
          {worlds.map((world) => {
            const active = world.id === selectedId;
            const visual = worldVisual(world);
            const hasSave = Boolean(recentSessions?.get(world.id));
            return (
              <button
                key={world.id}
                type="button"
                data-world-id={world.id}
                onClick={() => onSelect(world.id)}
                aria-pressed={active}
                disabled={busy}
                style={accentStyle(visual.accent)}
                className="ui-world-thumb group relative h-22 w-34 shrink-0 overflow-hidden rounded-(--radius-card) text-left sm:h-25 sm:w-38 xl:h-26 xl:w-40"
              >
                <img
                  src={visual.image}
                  onError={applyFallbackWorldImage}
                  alt=""
                  aria-hidden="true"
                  width={1536}
                  height={1024}
                  loading="lazy"
                  className="ui-world-thumb-img absolute inset-0 h-full w-full object-cover motion-safe:transition-all motion-safe:duration-300"
                  draggable={false}
                />
                <span
                  aria-hidden="true"
                  className="absolute inset-x-0 bottom-0 h-18 bg-linear-to-t from-black/92 via-black/48 to-transparent"
                />
                <span
                  aria-hidden="true"
                  className="ui-world-thumb-bar pointer-events-none absolute inset-x-0 top-0 h-0.5"
                />
                {hasSave && (
                  <span
                    aria-hidden="true"
                    className="absolute right-2 top-2 flex size-5 items-center justify-center rounded-full border border-white/25 bg-black/55 text-(--accent-primary) backdrop-blur-md"
                  >
                    <Play className="ml-0.5 h-2.5 w-2.5 fill-current" />
                  </span>
                )}
                <span className="ui-title absolute inset-x-2.5 bottom-2 line-clamp-2 text-[13px] leading-snug text-white [text-shadow:0_1px_8px_rgb(0_0_0/0.8)] wrap-break-word sm:inset-x-3 sm:bottom-2.5 sm:text-sm">
                  {worldTextForPlayer(world, interfaceLocale).name}
                </span>
                <WorldUpdateBadge
                  world={world}
                  t={t}
                  className="absolute left-2.5 top-2.5"
                />
              </button>
            );
          })}
        </div>
      )}
      <AllWorldsDialog
        worlds={worlds}
        selectedId={selectedId}
        open={browsing}
        onOpenChange={setBrowsing}
        onSelect={onSelect}
        t={t}
        interfaceLocale={interfaceLocale}
      />
    </div>
  );
}

/**
 * `showcase` — the selected world fills the screen: its cover and scenes
 * rotate behind the title and actions, its portraits sit under the summary,
 * and the other worlds wait in a landscape poster strip. Text stays legible on
 * dark protective scrims in every world palette.
 */
export function WorldShowcase({
  worlds,
  t,
  primarySlotLabel,
  enteringWorldId,
  interfaceLocale,
  onOpenGenerator,
  onOpenSettings,
  onOpenInstall,
  onOpenOnboarding,
  onEnterWorld,
  recentSessions,
  onResumeSession,
  onViewDetails,
  onDeleteWorld,
}: WorldListViewProps) {
  // Until the player picks a thumbnail, feature the world they last played.
  const [pickedId, setSelectedId] = useState<string | undefined>();
  const [openImage, setOpenImage] = useState<number | null>(null);
  const selectedId =
    pickedId ??
    (recentSessions ? mostRecentSession(recentSessions)?.worldId : undefined);
  const selectedIndex = Math.max(
    0,
    worlds.findIndex((world) => world.id === selectedId),
  );
  const selected = worlds[selectedIndex] ?? worlds[0];
  const { slides, slideNames, pictures } = useWorldArt(
    selected,
    worldVisual(selected).image,
  );
  const slideshow = useSlideshow(selected?.id ?? "", slides.length);
  useWorldThemeMusic(selected);

  // Allow Left/Right arrow keys anywhere on the stage when no dialog or input
  // owns keyboard focus.
  useEffect(() => {
    if (worlds.length < 2 || enteringWorldId !== null || openImage !== null) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (
        document.querySelector('[role="dialog"]') ||
        (target &&
          (target.closest(".ui-world-rail") ||
            target.isContentEditable ||
            /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)))
      ) {
        return;
      }
      const delta = event.key === "ArrowRight" ? 1 : -1;
      const next =
        worlds[(selectedIndex + delta + worlds.length) % worlds.length];
      if (!next) return;
      event.preventDefault();
      setOpenImage(null);
      setSelectedId(next.id);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [worlds, selectedIndex, enteringWorldId, openImage]);

  if (!selected) return null;
  const resumable = Boolean(
    recentSessions?.get(selected.id) && onResumeSession,
  );
  const visual = worldVisual(selected);
  // The edition a new game would be played in, as on the cover cards.
  const shown = worldTextForPlayer(selected, interfaceLocale);
  const pitch = worldPitchLabel(selected, shown.playLocale ?? interfaceLocale);
  const languageName = worldLanguageName(shown.playLocale, interfaceLocale);
  const busy = enteringWorldId !== null;
  const tags = selected.tags ?? [];
  const byline = packageByline(worldPackageInfo(selected), t);
  const select = (worldId: string) => {
    setOpenImage(null);
    setSelectedId(worldId);
  };

  return (
    <div
      className="ui-world-showcase relative h-full w-full overflow-y-auto overscroll-contain bg-black text-white"
      style={accentStyle(visual.accent)}
    >
      <ShowcaseBackdrop
        slides={slides}
        index={slideshow.index}
        loading="eager"
      />
      <div aria-hidden="true" className="ui-world-showcase-scrim" />
      <div aria-hidden="true" className="ui-world-showcase-aura" />

      <div className="relative z-1 flex min-h-full flex-col">
        <div className="ui-drag-region flex flex-wrap items-center justify-between gap-3 px-4 pt-4 sm:px-6 md:px-10 md:pt-5">
          <div className="flex items-center gap-2">
            {worlds.length > 1 && (
              <span className="ui-world-glass inline-flex h-9 items-center gap-2 rounded-(--radius-control) border px-3 text-xs font-medium tabular-nums text-white/88">
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-(--world-accent)"
                />
                {String(selectedIndex + 1).padStart(2, "0")} /{" "}
                {String(worlds.length).padStart(2, "0")}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={onOpenGenerator}
              className="ui-btn ui-world-glass h-9.5 px-3.5 text-[13px]"
            >
              <Wand2
                className="h-3.5 w-3.5 text-(--accent-primary)"
                aria-hidden
              />
              {t("world.aiCreate", "AI Create World")}
            </button>
            {onOpenInstall && (
              <button
                type="button"
                onClick={onOpenInstall}
                className="ui-btn ui-world-glass h-9.5 px-3 text-[13px]"
              >
                <Download className="h-3.5 w-3.5" aria-hidden />
                {t("session.worldsEmptyInstall")}
              </button>
            )}
            {onOpenOnboarding && (
              <button
                type="button"
                onClick={onOpenOnboarding}
                className="ui-btn ui-world-glass h-9.5 px-3 text-[13px]"
              >
                <BookOpen className="h-3.5 w-3.5" aria-hidden />
                {t("onboarding.guide")}
              </button>
            )}
            {!primarySlotLabel && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="ui-btn h-9.5 border-amber-300/90 bg-amber-400 px-3.5 text-[13px] font-semibold text-zinc-950 shadow-[0_8px_24px_-8px_rgb(251_191_36/0.6)] hover:bg-amber-300"
              >
                <Plug className="h-3.5 w-3.5" aria-hidden />
                {t("session.setupAiTitle")}
              </button>
            )}
          </div>
        </div>

        <div className="min-h-10 flex-1" />

        <div className="grid items-end gap-x-8 gap-y-6 px-4 pb-6 sm:px-6 md:px-10 md:pb-10 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
          <div
            key={selected.id}
            className="ui-world-hero-enter min-w-0 max-w-xl space-y-3.5"
          >
            <div className="flex flex-wrap items-center gap-2">
              <p className="ui-eyebrow inline-flex items-center gap-2 text-(--accent-primary)">
                {resumable && (
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-(--accent-primary) shadow-[0_0_8px_var(--accent-primary)]"
                  />
                )}
                {resumable
                  ? t("session.continueLatest")
                  : t(
                      "session.worldsHeaderEyebrow",
                      `${worlds.length} worlds available`,
                      { count: worlds.length },
                    )}
              </p>
              {pitch && (
                <span className="inline-flex items-center gap-1.5 rounded-(--radius-sm) border border-white/18 bg-black/40 px-2 py-0.5 text-xs font-medium text-white/90 backdrop-blur-md">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-(--world-accent)"
                  />
                  {pitch}
                </span>
              )}
              <WorldUpdateBadge world={selected} t={t} />
            </div>

            <h1 className="ui-title text-3xl leading-[1.08] [text-shadow:0_2px_28px_rgb(0_0_0/0.65)] wrap-anywhere sm:text-5xl xl:text-[3.5rem]">
              {shown.name}
            </h1>

            <p className="line-clamp-3 max-w-lg text-[15px] leading-[1.78] text-white/86 [text-shadow:0_1px_12px_rgb(0_0_0/0.55)] wrap-break-word sm:line-clamp-4">
              {shown.description}
            </p>

            {(tags.length > 0 || languageName || byline) && (
              <div className="space-y-2">
                {(tags.length > 0 || languageName) && (
                  <div className="flex flex-wrap gap-1.5">
                    {tags.slice(0, 5).map((tag) => (
                      <span key={tag} className="ui-world-chip">
                        {tag}
                      </span>
                    ))}
                    {languageName && (
                      <span className="ui-world-chip">{languageName}</span>
                    )}
                  </div>
                )}
                {byline && (
                  <p className="truncate text-xs text-white/62">{byline}</p>
                )}
              </div>
            )}

            <WorldGalleryStrip
              items={pictures}
              limit={6}
              eager
              onOpen={setOpenImage}
              t={t}
            />

            <div className="flex flex-wrap items-center gap-2.5 pt-1.5">
              <WorldPrimaryActions
                world={selected}
                recentSession={recentSessions?.get(selected.id)}
                onResume={onResumeSession}
                onEnter={onEnterWorld}
                disabled={busy}
                busy={enteringWorldId === selected.id}
                t={t}
                size="lg"
                onDarkSurface
              />
              <button
                type="button"
                onClick={(e) => onViewDetails(e, selected.id)}
                className="ui-btn ui-world-glass h-11 px-4.5 text-[15px] sm:h-12 sm:px-5"
              >
                <Eye className="h-4 w-4" aria-hidden />
                {t("world.viewDetails", "View Details")}
              </button>
              {isWorldDeletable(selected) && (
                <button
                  type="button"
                  onClick={(e) => onDeleteWorld(e, selected.id)}
                  aria-label={t("world.delete", "Delete world")}
                  className="ui-btn ui-world-glass h-11 px-4 text-[15px] hover:text-(--accent-danger) sm:h-12 sm:px-5"
                >
                  <Trash2 className="h-4 w-4" aria-hidden />
                  {t("world.delete", "Delete world")}
                </button>
              )}
            </div>
          </div>

          {(worlds.length > 1 || slides.length > 1) && (
            <WorldRail
              worlds={worlds}
              selectedId={selected.id}
              busy={busy}
              recentSessions={recentSessions}
              leading={
                <SlideIndicator
                  count={slides.length}
                  slideshow={slideshow}
                  label={text(slideNames[slideshow.index])}
                  t={t}
                />
              }
              onSelect={select}
              interfaceLocale={interfaceLocale}
              t={t}
            />
          )}
        </div>
      </div>

      <WorldGalleryLightbox
        items={pictures}
        index={openImage}
        title={shown.name}
        onIndexChange={setOpenImage}
        t={t}
      />
    </div>
  );
}
