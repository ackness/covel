import { useState, type CSSProperties } from "react";
import type { TFunction } from "i18next";
import { Eye, Images, Trash2 } from "lucide-react";
import type { SessionRecord, WorldRecord } from "@/services/api.js";
import { useInView } from "@/hooks/use-in-view.js";
import { useSetting } from "@/settings/use-settings.js";
import { worldPitchLabel, worldVisual } from "@/lib/world-visuals.js";
import { packageByline, worldPackageInfo } from "@/lib/package-info.js";
import {
  worldLanguageBadge,
  worldLanguageName,
  worldTextForPlayer,
} from "@/lib/world-locale.js";
import { isWorldDeletable } from "./world-deletion.js";
import { WorldUpdateBadge } from "./world-update-badge.js";
import {
  ShowcaseBackdrop,
  WorldGalleryLightbox,
  useSlideshow,
  useWorldArt,
} from "./world-gallery.js";
import { WorldPrimaryActions } from "./world-list-variants.js";

const COVER_SLIDE_INTERVAL_MS = 2600;

export interface WorldCardProps {
  world: WorldRecord;
  /** Zero-based position in the list — drives the № label and eager loading. */
  index: number;
  /** Whether this card is currently entering its world. */
  isEntering: boolean;
  /** Whether another card is entering (dims and disables this one). */
  dimmed: boolean;
  /** Resolved storage label (e.g. "Built-in", "Server file"). */
  storageLabel: string;
  interfaceLocale: string;
  t: TFunction;
  onEnter: (worldId: string) => void;
  onViewDetails: (e: React.MouseEvent, worldId: string) => void;
  onDelete: (e: React.MouseEvent, worldId: string) => void;
  /** This world's latest playable session, when the list offers "continue". */
  recentSession?: SessionRecord;
  onResume?: (session: SessionRecord) => void;
}

/**
 * Single cover-led world plate in the classic world-select grid. Renders the
 * full-bleed cover art (rotating world scenes on hover), protective scrims,
 * title/description, frosted tag chips, and continue/enter/details actions.
 */
export function WorldCard({
  world,
  index,
  isEntering,
  dimmed,
  storageLabel,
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
  const languageBadge = worldLanguageBadge(shown.playLocale);
  const languageName = worldLanguageName(shown.playLocale, interfaceLocale);
  const byline = packageByline(worldPackageInfo(world), t);
  const [developerView] = useSetting<boolean>("ui.developerView");

  const [ref, inView] = useInView<HTMLElement>({ rootMargin: "200px" });
  const { slides, figures, pictures } = useWorldArt(
    inView ? world : null,
    visual.image,
  );
  const [resting, setResting] = useState(false);
  const [openGallery, setOpenGallery] = useState<number | null>(null);
  const slideshow = useSlideshow(
    world.id,
    resting ? slides.length : 1,
    COVER_SLIDE_INTERVAL_MS,
  );
  const tags = world.tags ?? [];

  return (
    <article
      ref={ref}
      aria-busy={isEntering}
      onPointerEnter={() => setResting(true)}
      onPointerLeave={() => setResting(false)}
      className={`ui-world-plate group relative min-h-84 min-w-0 overflow-hidden rounded-(--radius-card) border border-(--rule-color) md:min-h-92 ${
        isEntering ? "opacity-100" : ""
      } ${dimmed ? "pointer-events-none opacity-30" : ""}`}
      style={
        {
          "--world-accent": visual.accent,
          boxShadow: isEntering
            ? "0 24px 80px -42px var(--world-accent)"
            : undefined,
        } as CSSProperties
      }
    >
      <ShowcaseBackdrop
        slides={slides}
        index={slideshow.index}
        loading={index < 2 ? "eager" : "lazy"}
        imgClassName="motion-safe:transition-transform motion-safe:duration-500 motion-safe:group-hover:scale-[1.03]"
      />
      <div aria-hidden="true" className="ui-world-plate-scrim" />
      <div
        aria-hidden="true"
        className="ui-world-accent-bar pointer-events-none absolute inset-x-0 top-0 h-0.5 opacity-75 transition-opacity duration-200 group-hover:opacity-100"
      />

      <div className="relative z-10 flex min-h-84 flex-col justify-between p-5 text-white md:min-h-92 md:p-6">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-(--radius-sm) border border-white/18 bg-black/45 px-2 py-0.5 text-[11px] font-medium tabular-nums text-white/90 backdrop-blur-md">
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-(--world-accent)"
              />
              № {String(index + 1).padStart(2, "0")}
              {pitch && (
                <span className="truncate font-normal text-white/80">
                  · {pitch}
                </span>
              )}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <WorldUpdateBadge world={world} t={t} />
            {languageBadge && languageName && (
              <span
                className="ui-world-cover-badge"
                title={t("world.languageLabel", {
                  language: languageName,
                  defaultValue: "World language: {{language}}",
                })}
              >
                {languageBadge}
              </span>
            )}
            {developerView && storageLabel && (
              <span
                className="ui-world-cover-badge text-white/82"
                title={t("session.worldStorage", "World storage")}
              >
                {storageLabel}
              </span>
            )}
          </div>
        </div>

        <div className="space-y-3.5 pt-8">
          <div className="max-w-124 space-y-2">
            <h2
              className="ui-title text-2xl leading-[1.15] text-white [text-shadow:0_2px_16px_rgb(0_0_0/0.55)] wrap-anywhere transition-colors sm:text-3xl md:text-[2.1rem]"
              style={isEntering ? { color: "var(--world-accent)" } : undefined}
            >
              {shown.name}
            </h2>
            <p className="line-clamp-3 text-[13.5px] leading-relaxed text-white/84 wrap-break-word sm:text-sm">
              {shown.description}
            </p>
            {byline && (
              <p className="truncate text-xs text-white/65">{byline}</p>
            )}
          </div>

          {(tags.length > 0 || pictures.length > 0) && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              {tags.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {tags.slice(0, 4).map((tag) => (
                    <span
                      key={tag}
                      className="rounded-(--radius-sm) border border-white/18 bg-white/10 px-2 py-0.5 text-[11.5px] text-white/88 backdrop-blur-md"
                    >
                      {tag}
                    </span>
                  ))}
                  {tags.length > 4 && (
                    <span className="text-[11.5px] tabular-nums text-white/75">
                      +{tags.length - 4}
                    </span>
                  )}
                </div>
              )}

              {pictures.length > 0 && (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpenGallery(0);
                  }}
                  aria-label={t("world.galleryAll", { total: pictures.length })}
                  title={t("world.galleryAll", { total: pictures.length })}
                  className="group/gal flex cursor-zoom-in items-center"
                >
                  {figures.slice(0, 3).map((item) => (
                    <img
                      key={item.id}
                      src={item.url}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="-ml-1.5 size-7 rounded-full border border-black/60 bg-black/45 object-cover object-top ring-1 ring-white/35 first:ml-0"
                      draggable={false}
                    />
                  ))}
                  <span className="ml-1.5 inline-flex items-center gap-1 rounded-full border border-white/18 bg-black/50 px-2 py-0.5 text-[11px] tabular-nums text-white/90 backdrop-blur-md transition-colors group-hover/gal:bg-black/75">
                    <Images className="h-3 w-3 opacity-85" aria-hidden />
                    {pictures.length}
                  </span>
                </button>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-white/14 pt-3.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={(e) => onViewDetails(e, world.id)}
                aria-label={t("world.viewDetails", "View Details")}
                title={t("world.viewDetails", "View Details")}
                className="ui-btn ui-world-glass h-9 gap-1.5 px-2.5 md:h-8.5"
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
                  className="ui-btn ui-world-glass h-9 gap-1.5 px-2.5 text-white/72 hover:text-(--accent-danger) md:h-8.5"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  <span className="text-xs">
                    {t("world.delete", "Delete world")}
                  </span>
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <WorldPrimaryActions
                world={world}
                recentSession={recentSession}
                onResume={onResume}
                onEnter={onEnter}
                disabled={dimmed}
                busy={isEntering}
                t={t}
                size="sm"
                onDarkSurface
              />
            </div>
          </div>
        </div>
      </div>

      <WorldGalleryLightbox
        items={pictures}
        index={openGallery}
        title={shown.name}
        onIndexChange={setOpenGallery}
        t={t}
      />
    </article>
  );
}
