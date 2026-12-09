import { useState } from "react";
import { MapIcon, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";
import { pluginPitchSchema, resolveI18nText } from "@covel/shared";
import { Badge } from "@/components/ui/badge.js";
import { Card, CardContent } from "@/components/ui/card.js";
import { worldDisplayText } from "@/lib/world-locale.js";
import { worldVisual } from "@/lib/world-visuals.js";
import { packageByline, worldPackageInfo } from "@/lib/package-info.js";
import { PackageCredits } from "@/components/shared/package-credits.js";
import {
  WorldGalleryLightbox,
  WorldGalleryStrip,
  useWorldArt,
} from "@/components/world/world-gallery.js";
import type * as api from "@/services/api.js";
import { CollapsibleCardHeader } from "./collapsible-card-header.js";

interface WorldInfoCardProps {
  world: api.WorldSummary;
  playLocale: string;
  expanded: boolean;
  onToggle: () => void;
}

/**
 * Spoiler-free overview of the world below the hero banner: recommended mode
 * pitch, character/scene gallery, tags, and credits — without repeating the
 * cover image or summary already shown in the banner above, and without
 * leaking narrator-only `WORLD.md` notes.
 */
export function WorldInfoCard({
  world,
  playLocale,
  expanded,
  onToggle,
}: WorldInfoCardProps) {
  const { t } = useTranslation();
  const visual = worldVisual(world);
  const displayText = worldDisplayText(world, playLocale);
  const packageInfo = worldPackageInfo(world);
  const byline = packageByline(packageInfo, t);
  const parsedPitch = pluginPitchSchema.safeParse(world.metadata?.pluginPitch);
  const pitch = parsedPitch.success ? parsedPitch.data : undefined;
  const pitchLabel = pitch?.label
    ? resolveI18nText(pitch.label, playLocale)?.trim() || undefined
    : undefined;
  const pitchDescription = pitch?.description
    ? resolveI18nText(pitch.description, playLocale)?.trim() || undefined
    : undefined;
  const pitchReason = pitch?.reason
    ? resolveI18nText(pitch.reason, playLocale)?.trim() || undefined
    : undefined;

  const { pictures } = useWorldArt(expanded ? world : null, visual.image);
  const [openImage, setOpenImage] = useState<number | null>(null);
  const tags = world.tags ?? [];

  const summaryParts = [
    pitchDescription?.replace(/[\u3002.\uFF01!\uFF1F?]+$/u, ""),
    byline || undefined,
    tags.length > 0 && !pitchDescription
      ? t("session.tagsCount", { count: tags.length })
      : undefined,
  ].filter((part): part is string => Boolean(part));

  return (
    <Card className="ui-prep-card">
      <CollapsibleCardHeader
        expanded={expanded}
        onToggle={onToggle}
        contentId="world-info-card-content"
        level={2}
        summary={summaryParts.join(" · ") || undefined}
      >
        <MapIcon
          className="h-4 w-4 shrink-0 text-(--accent-primary)"
          aria-hidden
        />
        <span className="truncate">{displayText.name || world.id}</span>
        {pitchLabel && (
          <Badge
            variant="outline"
            className="ml-0.5 shrink-0 border-(--accent-primary)/28 bg-(--accent-primary)/10 px-2 py-0.5 text-[11px] font-medium text-(--accent-primary)"
          >
            {pitchLabel}
          </Badge>
        )}
        {tags.length > 0 && (
          <Badge
            variant="outline"
            className="shrink-0 border-(--rule-color) bg-(--surface-inset)/55 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
          >
            {t("session.tagsCount", { count: tags.length })}
          </Badge>
        )}
      </CollapsibleCardHeader>
      {expanded && (
        <CardContent
          id="world-info-card-content"
          className="space-y-4 px-4 pb-5 pt-1 sm:px-5"
        >
          {(pitchDescription || pitchReason) && (
            <div className="space-y-1.5 rounded-(--radius-control) border border-(--rule-color) bg-(--surface-inset)/45 px-4 py-3.5">
              {pitchLabel && (
                <p className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Sparkles
                    className="h-3.5 w-3.5 text-(--accent-primary)"
                    aria-hidden
                  />
                  {pitchLabel}
                </p>
              )}
              {pitchDescription && (
                <p className="text-sm leading-relaxed text-foreground/90 wrap-break-word">
                  {pitchDescription}
                </p>
              )}
              {pitchReason && (
                <p className="text-xs leading-relaxed text-muted-foreground wrap-break-word">
                  {pitchReason}
                </p>
              )}
            </div>
          )}

          {pictures.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">
                {t("world.gallery")}
              </p>
              <WorldGalleryStrip
                items={pictures}
                limit={8}
                surface
                size="sm"
                onOpen={setOpenImage}
                t={t}
              />
            </div>
          )}

          {tags.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {tags.map((tag) => (
                <Badge
                  key={tag}
                  variant="outline"
                  className="border-(--rule-color) bg-(--surface-inset)/45 px-2.5 py-0.5 text-xs font-normal text-muted-foreground"
                >
                  {tag}
                </Badge>
              ))}
            </div>
          )}

          <PackageCredits
            info={packageInfo}
            packageName={displayText.name || world.id}
          />
        </CardContent>
      )}
      <WorldGalleryLightbox
        items={pictures}
        index={openImage}
        title={displayText.name || world.id}
        onIndexChange={setOpenImage}
        t={t}
      />
    </Card>
  );
}
