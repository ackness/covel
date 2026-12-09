import type { TFunction } from "i18next";
import { useMemo, useState } from "react";
import {
  Sparkles,
  Plug,
  Cpu,
  Wand2,
  FolderOpen,
  ArrowRight,
  BookOpen,
  Search,
  X,
  Download,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import type { SessionRecord, WorldRecord } from "@/services/api.js";
import { WorldCard } from "@/components/world/world-card.js";
import {
  WorldContinueBanner,
  WorldRowItem,
  WorldTileCard,
} from "@/components/world/world-list-variants.js";
import { WorldShowcase } from "@/components/world/world-showcase.js";
import { useThemeLayout } from "@/theme-system/use-theme-layout.js";
import { matchesWorldQuery } from "@/components/world/editor-helpers.js";
import { mostRecentSession } from "@/components/world/use-recent-sessions.js";

export interface WorldListViewProps {
  worlds: WorldRecord[];
  t: TFunction;
  /** Label for the primary configured model slot, if any. */
  primarySlotLabel: string | null;
  /** Count of enabled plugin packages, for the footer chip. */
  enabledPluginCount: number;
  /** World currently being entered (drives per-card busy/dimmed state). */
  enteringWorldId: string | null;
  /** Resolve a storage label for a world (Built-in / Server / Browser …). */
  storageLabel: (world: WorldRecord) => string;
  interfaceLocale: string;
  onOpenGenerator: () => void;
  /** Opens Settings at the providers and models page. */
  onOpenSettings: () => void;
  /** Opens Settings at Install & manage, where world packages are added. */
  onOpenInstall?: () => void;
  /** Opens Settings at its first page. */
  onOpenAllSettings?: () => void;
  onOpenOnboarding?: () => void;
  onEnterWorld: (worldId: string) => void;
  /** Latest playable session per world id; empty when "continue" is off. */
  recentSessions?: ReadonlyMap<string, SessionRecord>;
  onResumeSession?: (session: SessionRecord) => void;
  onViewDetails: (e: React.MouseEvent, worldId: string) => void;
  onDeleteWorld: (e: React.MouseEvent, worldId: string) => void;
}

/** One row of the header's studio action frame: icon, title, context, arrow. */
function HeaderAction({
  icon: Icon,
  title,
  detail,
  accent = false,
  warn = false,
  onClick,
}: {
  icon: LucideIcon;
  title: string;
  detail: string;
  /** The page's main studio action takes the theme accent. */
  accent?: boolean;
  /** The detail reports something the player has to fix. */
  warn?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex w-full items-center gap-3.5 px-4 py-3.5 text-left transition-colors hover:bg-[color-mix(in_oklab,var(--color-foreground)_4%,transparent)]"
    >
      <span
        className={
          "flex size-9 shrink-0 items-center justify-center rounded-(--radius-control) transition-colors " +
          (accent
            ? "bg-[color-mix(in_oklab,var(--accent-primary)_16%,transparent)] text-(--accent-primary) group-hover:bg-[color-mix(in_oklab,var(--accent-primary)_24%,transparent)]"
            : warn
              ? "bg-[color-mix(in_oklab,var(--accent-warning)_16%,transparent)] text-(--accent-warning)"
              : "bg-[color-mix(in_oklab,var(--color-foreground)_7%,transparent)] text-muted-foreground")
        }
      >
        <Icon className="size-4" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium leading-snug">{title}</span>
        <span
          className={
            "mt-0.5 line-clamp-2 block text-xs leading-snug " +
            (warn ? "text-(--accent-warning)" : "text-muted-foreground")
          }
        >
          {detail}
        </span>
      </span>
      <ArrowRight
        className="size-3.5 shrink-0 text-muted-foreground transition-all group-hover:translate-x-0.5 group-hover:text-(--accent-primary)"
        aria-hidden
      />
    </button>
  );
}

/**
 * Tags that group at least two worlds — useful as quick filters once a library
 * grows, without cluttering small libraries with single-use raw tag slugs.
 */
function sharedWorldTags(worlds: readonly WorldRecord[]): string[] {
  const counts = new Map<string, number>();
  for (const world of worlds) {
    const seen = new Set<string>();
    for (const raw of world.tags ?? []) {
      const tag = raw.trim();
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([tag]) => tag);
}

export function WorldListView(props: WorldListViewProps) {
  const {
    worlds,
    t,
    primarySlotLabel,
    enabledPluginCount,
    enteringWorldId,
    storageLabel,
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
  } = props;
  const { worldList } = useThemeLayout();
  const [query, setQuery] = useState("");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);

  const filterTags = useMemo(() => sharedWorldTags(worlds), [worlds]);
  const activeTag =
    selectedTag && filterTags.includes(selectedTag) ? selectedTag : null;

  const visibleWorlds = useMemo(
    () =>
      worlds.filter(
        (world) =>
          matchesWorldQuery(world, query) &&
          (!activeTag || (world.tags ?? []).includes(activeTag)),
      ),
    [worlds, query, activeTag],
  );

  const continueSession =
    recentSessions && onResumeSession
      ? mostRecentSession(recentSessions)
      : undefined;
  const continueWorld = continueSession
    ? worlds.find((world) => world.id === continueSession.worldId)
    : undefined;

  // The showcase needs a world to feature; with none, the plain list carries
  // the empty state and the create actions.
  if (worldList === "showcase" && worlds.length > 0) {
    return <WorldShowcase {...props} />;
  }

  const WorldItem =
    worldList === "list"
      ? WorldRowItem
      : worldList === "cards"
        ? WorldTileCard
        : WorldCard;

  const listClassName =
    worldList === "list"
      ? "flex flex-col border-b border-(--rule-color)"
      : worldList === "cards"
        ? visibleWorlds.length === 1
          ? "grid grid-cols-1 gap-5 @2xl:max-w-2xl"
          : visibleWorlds.length === 2 || visibleWorlds.length === 4
            ? "grid grid-cols-1 gap-5 @2xl:grid-cols-2"
            : "grid grid-cols-1 gap-5 @2xl:grid-cols-2 @5xl:grid-cols-3"
        : visibleWorlds.length === 1
          ? "grid grid-cols-1 gap-5 @3xl:max-w-3xl"
          : "grid grid-cols-1 gap-5 @3xl:grid-cols-2";

  const continueVariant =
    worldList === "list"
      ? "bookmark"
      : worldList === "cards"
        ? "spotlight"
        : "bar";

  const isFiltered = query.trim().length > 0 || activeTag !== null;
  const containerWidth = worldList === "list" ? "max-w-5xl" : "max-w-6xl";

  return (
    <div className="ui-world-select h-full w-full overflow-y-auto overscroll-contain">
      <div
        className={`@container mx-auto ${containerWidth} px-4 py-5 sm:px-6 md:px-10 md:py-7`}
      >
        {/* Editorial header */}
        <header className="ui-world-header ui-drag-region mb-6 grid grid-cols-1 gap-5 pb-5 @3xl:grid-cols-12 @3xl:items-end @3xl:gap-8">
          <div className="min-w-0 @3xl:col-span-7">
            <p className="ui-eyebrow mb-2 text-muted-foreground">
              {t(
                "session.worldsHeaderEyebrow",
                `${worlds.length} worlds available`,
                {
                  count: worlds.length,
                },
              )}
            </p>
            <h1 className="ui-world-heading ui-title leading-[1.12] text-[clamp(2rem,4.6vw,3.5rem)]">
              {t("session.selectWorld", "Choose a world")}
            </h1>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-[15px]">
              {t(
                "session.worldSelectDesc",
                "Each world is a self-contained setting — its own tone, characters, and ruleset. Pick one to begin.",
              )}
            </p>
            {(onOpenOnboarding || (onOpenInstall && worlds.length > 0)) && (
              <div className="mt-3.5 flex flex-wrap items-center gap-2">
                {onOpenOnboarding && (
                  <button
                    type="button"
                    onClick={onOpenOnboarding}
                    className="ui-btn ui-btn-quiet h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <BookOpen className="h-3.5 w-3.5" aria-hidden />
                    {t("onboarding.guide")}
                  </button>
                )}
                {onOpenInstall && worlds.length > 0 && (
                  <button
                    type="button"
                    onClick={onOpenInstall}
                    className="ui-btn ui-btn-quiet h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden />
                    {t("session.worldsEmptyInstall")}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Studio actions framed cleanly against the header baseline. */}
          <aside className="ui-world-studio-card divide-y divide-(--rule-color) overflow-hidden rounded-(--radius-card) border border-(--rule-color) @3xl:col-span-5">
            <HeaderAction
              icon={Wand2}
              accent
              title={t("world.aiCreate", "AI Create World")}
              detail={t(
                "session.aiCreateTeaser",
                "Build setting, cast, rules, and lore with a worldsmith agent.",
              )}
              onClick={onOpenGenerator}
            />
            {/* Only while no model can run: after that, Settings → Models is
                the one place to change it. */}
            {!primarySlotLabel && (
              <HeaderAction
                icon={Plug}
                title={t("session.setupAiTitle")}
                detail={t("session.setupAiDetail")}
                warn
                onClick={onOpenSettings}
              />
            )}
          </aside>
        </header>

        {/* Continue spotlight for the player's latest playable session. */}
        {continueSession && continueWorld && onResumeSession && (
          <WorldContinueBanner
            world={continueWorld}
            recentSession={continueSession}
            disabled={enteringWorldId !== null}
            variant={continueVariant}
            t={t}
            onResume={onResumeSession}
            onViewDetails={onViewDetails}
          />
        )}

        {/* Unified library toolbar: count / tag filters on left, search on right. */}
        {worlds.length > 0 && (
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground tabular-nums">
                {isFiltered
                  ? t("session.showingWorldsCount", {
                      shown: visibleWorlds.length,
                      total: worlds.length,
                      defaultValue: "Showing {{shown}} of {{total}} worlds",
                    })
                  : t("session.allWorlds", { total: worlds.length })}
              </span>
              {filterTags.length > 0 && (
                <div
                  role="group"
                  aria-label={t("session.filterByTag", "Filter by tag")}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  <button
                    type="button"
                    aria-pressed={activeTag === null}
                    onClick={() => setSelectedTag(null)}
                    className="ui-world-filter-chip"
                  >
                    {t("session.allTags", "All")}
                  </button>
                  {filterTags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      aria-pressed={activeTag === tag}
                      onClick={() =>
                        setSelectedTag((current) =>
                          current === tag ? null : tag,
                        )
                      }
                      className="ui-world-filter-chip"
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <label className="ui-world-search flex h-9.5 w-full items-center gap-2 rounded-(--radius-control) border border-(--rule-color) px-3 text-muted-foreground transition-colors sm:w-64">
              <Search className="h-3.5 w-3.5 shrink-0" aria-hidden />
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
                  className="flex size-6 shrink-0 items-center justify-center rounded-(--radius-sm) text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              )}
            </label>
          </div>
        )}

        {worlds.length > 0 && visibleWorlds.length > 0 && (
          <div className={listClassName}>
            {visibleWorlds.map((world, index) => {
              const isEntering = enteringWorldId === world.id;
              const dimmed = enteringWorldId !== null && !isEntering;
              return (
                <WorldItem
                  key={world.id}
                  world={world}
                  index={index}
                  isEntering={isEntering}
                  dimmed={dimmed}
                  storageLabel={storageLabel(world)}
                  interfaceLocale={interfaceLocale}
                  t={t}
                  onEnter={onEnterWorld}
                  onViewDetails={onViewDetails}
                  onDelete={onDeleteWorld}
                  recentSession={recentSessions?.get(world.id)}
                  onResume={onResumeSession}
                />
              );
            })}
          </div>
        )}

        {worlds.length > 0 && visibleWorlds.length === 0 && (
          <div className="flex flex-col items-center gap-3 rounded-(--radius-card) border border-dashed border-(--rule-color) py-12 text-center">
            <Search className="h-6 w-6 text-muted-foreground/50" aria-hidden />
            <p className="text-sm text-muted-foreground">
              {t("session.searchWorldsEmpty")}
            </p>
            {isFiltered && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setSelectedTag(null);
                }}
                className="ui-btn h-8.5 px-3 text-xs"
              >
                {t("session.clearSearch", "Clear search")}
              </button>
            )}
          </div>
        )}

        {worlds.length === 0 && (
          <div className="border-y border-dashed border-(--rule-color) py-16 text-center md:py-24">
            <FolderOpen
              className="mx-auto h-10 w-10 text-muted-foreground/60"
              aria-hidden
            />
            <h2 className="ui-title mt-5 text-xl">
              {t("session.worldsEmptyTitle", "No worlds yet")}
            </h2>
            <p className="mx-auto mt-2 max-w-md text-sm font-light text-muted-foreground">
              {t("session.worldsEmptyDesc")}
            </p>
            <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
              <Button
                size="sm"
                className="text-xs uppercase tracking-widest"
                onClick={onOpenGenerator}
              >
                <Wand2 className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                {t("world.aiCreate", "AI Create World")}
              </Button>
              {onOpenInstall && (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-xs uppercase tracking-widest"
                  onClick={onOpenInstall}
                >
                  {t("session.worldsEmptyInstall")}
                </Button>
              )}
            </div>
          </div>
        )}

        {/* Footer info chips */}
        {(enabledPluginCount > 0 || primarySlotLabel) && (
          <footer className="mt-10 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 border-t border-(--rule-color) pt-5 text-xs text-muted-foreground/85">
            {enabledPluginCount > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 opacity-75" aria-hidden />
                {t("session.pluginsLoaded", { count: enabledPluginCount })}
              </span>
            )}
            {primarySlotLabel && (
              <span className="inline-flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 opacity-75" aria-hidden />
                {primarySlotLabel}
              </span>
            )}
          </footer>
        )}
      </div>
    </div>
  );
}
