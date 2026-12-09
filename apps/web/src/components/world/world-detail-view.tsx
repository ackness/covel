import {
  WORLD_LORE_TOKEN_BUDGET,
  fitWorldLore,
  localizedWorldText,
  playerVisibleLore,
} from "@covel/shared";
import { useWorldThemeMusic } from "./world-music.js";
import { useTranslation } from "react-i18next";
import { useSetting } from "@/settings/use-settings.js";
import type { CSSProperties } from "react";
import { ArrowLeft, ArrowRight, Play, Trash2 } from "lucide-react";
import type { SessionRecord, WorldRecord, WorldSummary } from "@/services/api.js";
import { sessionContinueLabel } from "@/lib/session-display.js";
import { useWorldRecord } from "@/services/world-records.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Separator } from "@/components/ui/separator.js";
import { text } from "./world-detail/detail-primitives.js";
import { resolveDisplayText } from "@/lib/i18n-text.js";
import {
  worldLanguageBadge,
  worldLanguageName,
  worldPlayLocale,
} from "@/lib/world-locale.js";
import { worldVisual } from "@/lib/world-visuals.js";
import { worldPackageInfo } from "@/lib/package-info.js";
import { PackageCredits } from "@/components/shared/package-credits.js";
import { DimensionValueView } from "@/components/session/dimension-value-view.js";
import { WorldGallerySection } from "./world-gallery.js";
import { WorldRevisePanel, isWorldRevisable } from "./world-revise-panel.js";
import {
  WorldTranslatePanel,
  isWorldTranslatable,
} from "./world-translate-panel.js";
import {
  WorldPackageRestore,
  canRestoreWorldPackage,
} from "./world-package-restore.js";
export interface WorldDetailViewProps {
  /** The list's summary: it paints the header while the full record loads. */
  world: WorldSummary;
  recentSession?: SessionRecord;
  entering?: boolean;
  busy?: boolean;
  onEnter?: (worldId: string) => void;
  onResume?: (session: SessionRecord) => void;
  onClose: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  /** The world was changed here; the caller keeps the new record. */
  onRevised?: (world: WorldRecord) => void;
}

export function WorldDetailView({
  world,
  recentSession,
  entering = false,
  busy = false,
  onEnter,
  onResume,
  onClose,
  onEdit,
  onDelete,
  onRevised,
}: WorldDetailViewProps) {
  const { t, i18n } = useTranslation();
  const record = useWorldRecord(world.id);
  // The lore, the dimensions and the panels that edit the record need it whole.
  const full = record.world;
  const dims = full?.dimensions;
  const interfaceLocale = i18n.resolvedLanguage ?? i18n.language;
  // The language this player would play the world in.
  const playLocale = worldPlayLocale(world, interfaceLocale);
  const languageBadge = worldLanguageBadge(playLocale);
  const languageName = worldLanguageName(playLocale, interfaceLocale);
  const [developerMode] = useSetting<boolean>("ui.developerView");
  // The world list plays the world's theme music while it is shown.
  useWorldThemeMusic(world);
  // The name and summary of that edition, not always the world's own language.
  const shown = localizedWorldText(
    {
      name: text(world.name),
      description: text(world.description),
      lore: text(full?.lore),
      locale: world.locale,
      // The lore translations are in the full record's metadata only.
      metadata: full?.metadata ?? world.metadata,
    },
    playLocale,
  );
  const visual = worldVisual(world);
  const lore = playerVisibleLore(shown.lore ?? "").trim();
  // The model reads the narrator-only parts too, so the whole text counts.
  const fitted = fitWorldLore(shown.lore ?? "");

  const hasDimensions =
    dims &&
    Object.values(dims).some((v) =>
      Array.isArray(v) ? v.length > 0 : v != null,
    );

  return (
    <div className="h-full overflow-y-auto overscroll-contain">
      <div className="mx-auto max-w-6xl space-y-6 px-4 py-5 sm:px-6 md:px-8 md:py-8">
        <header
          className="relative min-h-64 overflow-hidden rounded-(--radius-card) border border-border bg-card"
          style={{ "--world-accent": visual.accent } as CSSProperties}
        >
          <img
            src={visual.image}
            alt=""
            aria-hidden="true"
            width={1536}
            height={1024}
            loading="eager"
            className="absolute inset-0 h-full w-full object-cover"
            draggable={false}
          />
          <div className="absolute inset-0 bg-linear-to-r from-black/85 via-black/62 to-black/24" />
          <div className="relative z-10 flex min-h-64 flex-col justify-between gap-8 p-5 text-white sm:p-7">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                aria-label={t("world.backToList")}
                className="ui-btn ui-world-glass h-10 px-3 text-sm font-medium whitespace-nowrap focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-white/40"
              >
                <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden />
                <span>{t("world.backToList")}</span>
              </button>
              <div className="flex-1" />
              {languageBadge && languageName && (
                <Badge
                  variant="outline"
                  className="border-white/25 bg-black/24 text-white"
                  title={t("world.languageLabel", {
                    language: languageName,
                    defaultValue: "World language: {{language}}",
                  })}
                >
                  {languageBadge}
                </Badge>
              )}
              {onEdit && (
                <button
                  type="button"
                  className="ui-btn ui-world-glass h-10 px-3 text-sm font-medium whitespace-nowrap focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-white/40"
                  onClick={onEdit}
                >
                  {t("common.edit")}
                </button>
              )}
              {onDelete && (
                <Button
                  variant="destructive"
                  size="sm"
                  className="h-10"
                  onClick={onDelete}
                >
                  <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                  {t("world.delete", "Delete world")}
                </Button>
              )}
              {recentSession && onResume ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    aria-busy={entering || undefined}
                    onClick={() => onResume(recentSession)}
                    className="h-10 gap-1.5 px-4 text-sm font-medium"
                  >
                    <Play className="h-3.5 w-3.5" aria-hidden />
                    {sessionContinueLabel(
                      t,
                      recentSession.completedPlayerTurns,
                    )}
                  </Button>
                  {onEnter && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onEnter(world.id)}
                      className="ui-btn ui-world-glass h-10 px-3.5 text-sm font-medium whitespace-nowrap focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-white/40"
                    >
                      {t("session.enter", "Enter")}
                    </button>
                  )}
                </>
              ) : (
                onEnter && (
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    aria-busy={entering || undefined}
                    onClick={() => onEnter(world.id)}
                    className="h-10 gap-1.5 px-4 text-sm font-medium"
                  >
                    {t("session.enter", "Enter")}
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                )
              )}
            </div>
            <div className="max-w-3xl space-y-4">
              <h1 className="ui-title text-3xl leading-[1.15] text-white sm:text-5xl">
                {shown.name}
              </h1>
              {world.tags && world.tags.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {world.tags.map((tag) => (
                    <Badge
                      key={tag}
                      variant="secondary"
                      className="border-white/15 bg-white/12 text-xs text-white"
                    >
                      {tag}
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Description */}
        {world.description && (
          <p className="max-w-3xl text-base leading-relaxed text-muted-foreground wrap-break-word">
            {shown.description}
          </p>
        )}

        <PackageCredits
          info={worldPackageInfo(world)}
          packageName={shown.name ?? world.id}
          className="max-w-3xl text-sm"
        />

        {developerMode && fitted.truncated && (
          <p
            role="note"
            className="max-w-3xl rounded border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground"
          >
            {t("world.loreTooLong", {
              tokens: fitted.tokens,
              budget: WORLD_LORE_TOKEN_BUDGET,
            })}
          </p>
        )}

        <WorldGallerySection
          world={world}
          title={shown.name ?? text(world.name)}
          t={t}
        />

        {full && onRevised && canRestoreWorldPackage(full) && (
          <WorldPackageRestore world={full} onRestored={onRevised} />
        )}
        {full && onRevised && isWorldTranslatable(full, interfaceLocale) && (
          <WorldTranslatePanel
            world={full}
            locale={interfaceLocale}
            onTranslated={onRevised}
          />
        )}
        {full && onRevised && isWorldRevisable(full) && (
          <WorldRevisePanel world={full} onRevised={onRevised} />
        )}

        <Separator />

        {/* Dimensions */}
        {!full ? (
          <p className="text-sm text-muted-foreground" role="status">
            {record.status !== "loading" ? (
              <>
                {t("common.error")}{" "}
                <Button variant="link" size="sm" onClick={record.retry}>
                  {t("common.retry")}
                </Button>
              </>
            ) : (
              t("common.loading")
            )}
          </p>
        ) : hasDimensions && dims ? (
          <div className="space-y-4">
            {Object.entries(dims).map(([id, definition]) => (
              <section key={id} className="space-y-2 rounded border p-4">
                <h2 className="font-medium">
                  {resolveDisplayText(
                    definition.name,
                    playLocale ?? interfaceLocale,
                  )}
                  {developerMode && (
                    <>
                      {" "}
                      <span className="text-xs text-muted-foreground">
                        {id}
                      </span>
                    </>
                  )}
                </h2>
                {definition.description && (
                  <p className="text-sm text-muted-foreground">
                    {resolveDisplayText(
                      definition.description,
                      playLocale ?? interfaceLocale,
                    )}
                  </p>
                )}
                <DimensionValueView
                  schema={definition.schema}
                  value={definition.initialValue}
                  locale={playLocale ?? interfaceLocale}
                  baseLocale={world.locale}
                />
              </section>
            ))}
          </div>
        ) : (
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>{t("world.noStructuredData")}</p>
            {lore && (
              <div className="whitespace-pre-wrap rounded border border-border p-3 text-xs">
                {lore}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
