import { useState, type CSSProperties } from "react";
import { ArrowRight, Eye, Play, Trash2 } from "lucide-react";
import type { SessionRecord, WorldRecord } from "@/services/api.js";
import {
  sessionContinueLabel,
  sessionTurnLabel,
} from "@/lib/session-display.js";
import { worldPitchLabel, worldVisual } from "@/lib/world-visuals.js";
import { packageByline, worldPackageInfo } from "@/lib/package-info.js";
import {
  worldDisplayText,
  worldLanguageBadge,
  worldLanguageName,
  worldTextForPlayer,
} from "@/lib/world-locale.js";
import { isWorldDeletable } from "./world-deletion.js";
import { WorldUpdateBadge } from "./world-update-badge.js";
import type { WorldCardProps } from "./world-card.js";
import {
  ShowcaseBackdrop,
  WorldCardCover,
  WorldGalleryLightbox,
  WorldGalleryStrip,
  useSlideshow,
  useWorldArt,
} from "./world-gallery.js";

/**
 * World-select arrangements other than the classic cover grid. Which one
 * renders is the active theme package's `layout.worldList`; all of them drive
 * the same enter / details / delete handlers as `WorldCard`. The `showcase`
 * arrangement is in `world-showcase.tsx`.
 */

/**
 * A world's primary action. With a playable session it continues that session
 * and a quieter "enter" keeps the way to a fresh start; without one, entering
 * is the primary action.
 */
export function WorldPrimaryActions({
  world,
  recentSession,
  onResume,
  onEnter,
  disabled,
  busy,
  t,
  size,
  onDarkSurface = false,
}: {
  readonly world: WorldRecord;
  readonly recentSession?: SessionRecord;
  readonly onResume?: (session: SessionRecord) => void;
  readonly onEnter: (worldId: string) => void;
  readonly disabled: boolean;
  readonly busy?: boolean;
  readonly t: WorldCardProps["t"];
  readonly size: "sm" | "md" | "lg";
  /** Over dark cover photography (Showcase / Covers), secondary actions use glass. */
  readonly onDarkSurface?: boolean;
}) {
  const sizing =
    size === "lg"
      ? "h-11 px-6 text-[15px] font-semibold sm:h-12"
      : size === "md"
        ? "h-10 px-4 md:h-9"
        : "h-9 px-3.5 md:h-8.5";
  const iconSize = size === "lg" ? "h-4 w-4" : "h-3.5 w-3.5";
  const resumable = recentSession && onResume ? recentSession : undefined;
  const secondaryClass =
    size === "lg"
      ? "ui-btn ui-world-glass h-11 px-5 text-[15px] sm:h-12"
      : onDarkSurface
        ? `ui-btn ui-world-glass ${sizing}`
        : `ui-btn ui-btn-quiet text-muted-foreground hover:text-foreground ${sizing}`;

  // The session list arrives after the first paint. The keys keep "enter" the
  // same element when "continue" appears before it, so a click already aimed
  // at "enter" cannot land on a button that now continues a session.
  return (
    <>
      {resumable && onResume && (
        <button
          key="continue"
          type="button"
          onClick={() => onResume(resumable)}
          disabled={disabled}
          aria-busy={busy}
          className={`ui-btn ui-world-enter ${sizing}`}
        >
          <Play className={iconSize} aria-hidden />
          {sessionContinueLabel(t, resumable.completedPlayerTurns)}
        </button>
      )}
      <button
        key="enter"
        type="button"
        onClick={() => onEnter(world.id)}
        disabled={disabled}
        aria-busy={resumable ? undefined : busy}
        className={
          resumable ? secondaryClass : `ui-btn ui-world-enter ${sizing}`
        }
      >
        {t("session.enter", "Enter")}
        {!resumable && <ArrowRight className={iconSize} aria-hidden />}
      </button>
    </>
  );
}

export function accentStyle(
  accent: string,
  extra?: CSSProperties,
): CSSProperties {
  return { "--world-accent": accent, ...extra } as CSSProperties;
}

/** `cards` — cover on top, copy and actions on a plain surface below. */
export function WorldTileCard({
  world,
  index,
  isEntering,
  dimmed,
  interfaceLocale,
  t,
  onEnter,
  onViewDetails,
  onDelete,
  recentSession,
  onResume,
}: WorldCardProps) {
  const visual = worldVisual(world);
  // The edition a new game would be played in, not always the world's own.
  const shown = worldTextForPlayer(world, interfaceLocale);
  const pitch = worldPitchLabel(world, shown.playLocale ?? interfaceLocale);
  const languageBadge = worldLanguageBadge(shown.playLocale);
  const languageName = worldLanguageName(shown.playLocale, interfaceLocale);
  const tags = world.tags ?? [];
  const byline = packageByline(worldPackageInfo(world), t);

  return (
    <article
      aria-busy={isEntering}
      className={`ui-world-tile group relative flex min-w-0 flex-col overflow-hidden rounded-(--radius-card) border border-border bg-card ${
        dimmed ? "pointer-events-none opacity-30" : ""
      }`}
      style={accentStyle(visual.accent)}
    >
      <WorldCardCover
        world={world}
        title={shown.name}
        cover={visual.image}
        eager={index < 4}
        className="h-46 w-full sm:h-50"
        t={t}
      >
        <div
          aria-hidden="true"
          className="ui-world-accent-bar pointer-events-none absolute inset-x-0 top-0 h-0.5 opacity-0 transition-opacity duration-200 group-hover:opacity-100"
        />
        {languageBadge && languageName && (
          <span
            className="ui-world-cover-badge absolute right-3 top-3"
            title={t("world.languageLabel", {
              language: languageName,
              defaultValue: "World language: {{language}}",
            })}
          >
            {languageBadge}
          </span>
        )}
      </WorldCardCover>

      <div className="flex flex-1 flex-col p-4 sm:p-5">
        {(pitch || world.updateAvailable) && (
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            {pitch && (
              <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-(--world-accent)"
                />
                <span className="truncate">{pitch}</span>
              </span>
            )}
            <WorldUpdateBadge world={world} t={t} />
          </div>
        )}

        <h2 className="ui-title text-[1.15rem] leading-snug wrap-anywhere">
          {shown.name}
        </h2>

        <p className="mt-1.5 line-clamp-3 text-[13.5px] leading-relaxed text-muted-foreground wrap-break-word">
          {shown.description}
        </p>

        <div className="mt-auto space-y-3 pt-4">
          {tags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {tags.slice(0, 3).map((tag) => (
                <span key={tag} className="ui-world-tag">
                  {tag}
                </span>
              ))}
              {tags.length > 3 && (
                <span className="ui-world-tag tabular-nums">
                  +{tags.length - 3}
                </span>
              )}
            </div>
          )}

          {byline && (
            <p className="truncate text-xs text-muted-foreground/75">
              {byline}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/65 pt-3">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={(e) => onViewDetails(e, world.id)}
                aria-label={t("world.viewDetails", "View Details")}
                title={t("world.viewDetails", "View Details")}
                className="ui-btn ui-btn-quiet h-9 gap-1.5 px-2.5 text-foreground/85 hover:text-foreground md:h-8"
              >
                <Eye className="h-3.5 w-3.5" aria-hidden />
                <span className="text-xs">
                  {t("world.viewDetails", "View Details")}
                </span>
              </button>
              {isWorldDeletable(world) && (
                <button
                  type="button"
                  onClick={(e) => onDelete(e, world.id)}
                  aria-label={t("world.delete", "Delete world")}
                  className="ui-btn ui-btn-quiet h-9 gap-1.5 px-2.5 text-muted-foreground/80 hover:text-(--accent-danger) md:h-8"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  <span className="text-xs">
                    {t("world.delete", "Delete world")}
                  </span>
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <WorldPrimaryActions
                world={world}
                recentSession={recentSession}
                onResume={onResume}
                onEnter={onEnter}
                disabled={dimmed}
                t={t}
                size="sm"
              />
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}

/**
 * The world of the latest session above the world list: styled to fit each
 * layout (`spotlight` for cards, `bookmark` for the book reading list, `bar`
 * for the classic cover plates).
 */
export function WorldContinueBanner({
  world,
  recentSession,
  disabled,
  t,
  variant = "spotlight",
  onResume,
  onViewDetails,
}: Pick<WorldCardProps, "world" | "t"> & {
  readonly recentSession: NonNullable<WorldCardProps["recentSession"]>;
  readonly disabled: boolean;
  readonly variant?: "spotlight" | "bookmark" | "bar";
  readonly onResume: NonNullable<WorldCardProps["onResume"]>;
  readonly onViewDetails?: (e: React.MouseEvent, worldId: string) => void;
}) {
  const visual = worldVisual(world);
  const { slides, pictures } = useWorldArt(world, visual.image);
  const slideshow = useSlideshow(world.id, slides.length);
  // The saved game's own language.
  const edition = worldDisplayText(world, recentSession.locale);
  const pitch = worldPitchLabel(world, recentSession.locale);
  const shown = {
    name: edition.name ?? "",
    description: edition.description ?? "",
  };
  const turnText =
    recentSession.completedPlayerTurns > 0
      ? sessionTurnLabel(t, recentSession.completedPlayerTurns)
      : undefined;
  const [open, setOpen] = useState<number | null>(null);

  if (variant === "bookmark") {
    return (
      <section
        aria-label={t("session.continueLatest")}
        style={accentStyle(visual.accent)}
        className="ui-world-continue ui-world-continue-bookmark mb-6 flex flex-wrap items-center gap-4 border-y border-(--rule-color) py-3.5 pl-4 pr-2"
      >
        <div className="relative h-14 w-24 shrink-0 overflow-hidden rounded-(--radius-control) border border-(--rule-color) bg-muted">
          <ShowcaseBackdrop
            slides={slides}
            index={slideshow.index}
            loading="eager"
          />
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-(--accent-primary)">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-(--world-accent)"
              />
              {t("session.continueLatest")}
            </span>
            {pitch && <span className="text-muted-foreground">{pitch}</span>}
            {turnText && (
              <span className="tabular-nums text-muted-foreground">
                · {turnText}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <h2 className="ui-title text-lg leading-snug wrap-anywhere">
              {shown.name}
            </h2>
            {shown.description && (
              <p className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground sm:block">
                {shown.description}
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {onViewDetails && (
            <button
              type="button"
              onClick={(e) => onViewDetails(e, world.id)}
              aria-label={t("world.viewDetails", "View Details")}
              title={t("world.viewDetails", "View Details")}
              className="ui-btn ui-btn-quiet h-9 w-9 p-0 text-muted-foreground hover:text-foreground"
            >
              <Eye className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
          <button
            type="button"
            onClick={() => onResume(recentSession)}
            disabled={disabled}
            className="ui-btn ui-world-enter h-9 px-4"
          >
            <Play className="h-3.5 w-3.5" aria-hidden />
            {sessionContinueLabel(t, recentSession.completedPlayerTurns)}
          </button>
        </div>
      </section>
    );
  }

  if (variant === "bar") {
    return (
      <section
        aria-label={t("session.continueLatest")}
        style={accentStyle(visual.accent)}
        className="ui-world-continue ui-world-continue-bar relative mb-6 flex flex-wrap items-center gap-4 overflow-hidden rounded-(--radius-card) border border-(--rule-color) p-3.5 sm:p-4"
      >
        <div className="relative h-18 w-30 shrink-0 overflow-hidden rounded-(--radius-control) border border-border/70 bg-muted sm:h-20 sm:w-34">
          <ShowcaseBackdrop
            slides={slides}
            index={slideshow.index}
            loading="eager"
          />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-(--accent-primary)">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-(--world-accent)"
              />
              {t("session.continueLatest")}
            </span>
            {pitch && <span className="ui-world-tag">{pitch}</span>}
            <WorldUpdateBadge world={world} t={t} />
          </div>
          <h2 className="ui-title text-xl leading-snug wrap-anywhere">
            {shown.name}
          </h2>
          {shown.description && (
            <p className="line-clamp-1 text-xs leading-relaxed text-muted-foreground sm:text-[13px]">
              {shown.description}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {onViewDetails && (
            <button
              type="button"
              onClick={(e) => onViewDetails(e, world.id)}
              className="ui-btn ui-btn-quiet h-9 px-3 text-muted-foreground hover:text-foreground"
            >
              <Eye className="h-3.5 w-3.5" aria-hidden />
              {t("world.viewDetails", "View Details")}
            </button>
          )}
          <button
            type="button"
            onClick={() => onResume(recentSession)}
            disabled={disabled}
            className="ui-btn ui-world-enter h-9 px-4"
          >
            <Play className="h-3.5 w-3.5" aria-hidden />
            {sessionContinueLabel(t, recentSession.completedPlayerTurns)}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label={t("session.continueLatest")}
      style={accentStyle(visual.accent)}
      className="ui-world-continue ui-world-continue-spotlight relative mb-6 grid overflow-hidden rounded-(--radius-card) border border-border bg-card @2xl:grid-cols-[minmax(0,11fr)_minmax(0,13fr)]"
    >
      <div
        aria-hidden="true"
        className="ui-world-accent-bar pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5"
      />
      <div className="relative min-h-44 overflow-hidden bg-muted @2xl:min-h-50">
        <ShowcaseBackdrop
          slides={slides}
          index={slideshow.index}
          loading="eager"
        />
        <div
          aria-hidden="true"
          className="ui-world-continue-blend pointer-events-none absolute inset-0"
        />
      </div>
      <div className="relative flex min-w-0 flex-col justify-center gap-3 px-5 py-5 sm:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-(--accent-primary)">
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-(--world-accent)"
            />
            {t("session.continueLatest")}
          </span>
          {pitch && <span className="ui-world-tag">{pitch}</span>}
          <WorldUpdateBadge world={world} t={t} />
        </div>

        <div className="space-y-1.5">
          <h2 className="ui-title text-2xl leading-snug wrap-anywhere">
            {shown.name}
          </h2>
          {shown.description && (
            <p className="line-clamp-2 max-w-xl text-[13.5px] leading-relaxed text-muted-foreground">
              {shown.description}
            </p>
          )}
        </div>

        <WorldGalleryStrip
          items={pictures}
          limit={5}
          surface
          size="sm"
          onOpen={setOpen}
          t={t}
        />

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => onResume(recentSession)}
            disabled={disabled}
            className="ui-btn ui-world-enter h-10 px-5"
          >
            <Play className="h-3.5 w-3.5" aria-hidden />
            {sessionContinueLabel(t, recentSession.completedPlayerTurns)}
          </button>
          {onViewDetails && (
            <button
              type="button"
              onClick={(e) => onViewDetails(e, world.id)}
              className="ui-btn ui-btn-quiet h-10 px-3.5 text-muted-foreground hover:text-foreground"
            >
              <Eye className="h-3.5 w-3.5" aria-hidden />
              {t("world.viewDetails", "View Details")}
            </button>
          )}
        </div>
      </div>
      <WorldGalleryLightbox
        items={pictures}
        index={open}
        title={shown.name}
        onIndexChange={setOpen}
        t={t}
      />
    </section>
  );
}

/** `list` — one world per row, read like an illustrated anthology table of contents. */
export function WorldRowItem({
  world,
  index,
  isEntering,
  dimmed,
  interfaceLocale,
  t,
  onEnter,
  onViewDetails,
  onDelete,
  recentSession,
  onResume,
}: WorldCardProps) {
  const visual = worldVisual(world);
  const shown = worldTextForPlayer(world, interfaceLocale);
  const pitch = worldPitchLabel(world, shown.playLocale ?? interfaceLocale);
  const languageName = worldLanguageName(shown.playLocale, interfaceLocale);
  const tags = world.tags ?? [];
  const colophon = [
    languageName,
    packageByline(worldPackageInfo(world), t),
  ].filter((part): part is string => Boolean(part));

  return (
    <article
      aria-busy={isEntering}
      className={`ui-world-row group grid min-w-0 grid-cols-1 items-start gap-x-7 gap-y-4 border-t border-(--rule-color) px-2 py-5 transition-colors md:grid-cols-[3.25rem_minmax(0,1fr)_16.5rem] lg:grid-cols-[3.5rem_minmax(0,1fr)_18.5rem] ${
        dimmed ? "pointer-events-none opacity-30" : ""
      }`}
      style={accentStyle(visual.accent)}
    >
      <div aria-hidden="true" className="hidden pt-1 md:block">
        <span className="ui-world-row-index ui-title block text-[1.625rem] leading-none tabular-nums text-(--accent-primary)">
          {String(index + 1).padStart(2, "0")}
        </span>
        <span className="ui-world-row-rule mt-2.5 block h-0.5 w-4 rounded-full transition-all duration-200 group-hover:w-7" />
      </div>

      <div className="min-w-0 space-y-2.5">
        <div className="space-y-1">
          {(pitch || world.updateAvailable) && (
            <div className="flex flex-wrap items-center gap-2">
              {pitch && (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-(--accent-primary)">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-(--world-accent) md:hidden"
                  />
                  {pitch}
                </span>
              )}
              <WorldUpdateBadge world={world} t={t} />
            </div>
          )}
          <h2 className="ui-title text-xl leading-snug wrap-anywhere sm:text-2xl">
            {shown.name}
          </h2>
        </div>

        <p className="max-w-xl line-clamp-3 text-[14.5px] leading-[1.8] text-muted-foreground wrap-break-word">
          {shown.description}
        </p>

        {(tags.length > 0 || colophon.length > 0) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-0.5">
            {tags.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {tags.slice(0, 4).map((tag) => (
                  <span key={tag} className="ui-world-tag">
                    {tag}
                  </span>
                ))}
                {tags.length > 4 && (
                  <span className="ui-world-tag tabular-nums">
                    +{tags.length - 4}
                  </span>
                )}
              </div>
            )}
            {colophon.length > 0 && (
              <p className="text-xs text-muted-foreground/75 wrap-anywhere">
                {colophon.join(" · ")}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1.5">
          <WorldPrimaryActions
            world={world}
            recentSession={recentSession}
            onResume={onResume}
            onEnter={onEnter}
            disabled={dimmed}
            t={t}
            size="md"
          />
          <button
            type="button"
            onClick={(e) => onViewDetails(e, world.id)}
            className="ui-btn ui-btn-quiet h-10 px-3 text-muted-foreground hover:text-foreground md:h-9"
          >
            <Eye className="h-3.5 w-3.5" aria-hidden />
            {t("world.viewDetails", "View Details")}
          </button>
          {isWorldDeletable(world) && (
            <button
              type="button"
              onClick={(e) => onDelete(e, world.id)}
              aria-label={t("world.delete", "Delete world")}
              className="ui-btn ui-btn-quiet h-10 px-3 text-muted-foreground hover:text-(--accent-danger) md:h-9"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden />
              {t("world.delete", "Delete world")}
            </button>
          )}
        </div>
      </div>

      <WorldCardCover
        world={world}
        title={shown.name}
        cover={visual.image}
        eager={index < 3}
        compact
        className="aspect-16/10 w-full rounded-(--radius-card) border border-(--rule-color)"
        t={t}
      />
    </article>
  );
}
