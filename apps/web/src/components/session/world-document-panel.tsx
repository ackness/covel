/**
 * WorldDocumentPanel — renders the current world's public WORLD.md (lore field)
 * as Markdown in the right-panel "World" tab.
 * Falls back to description when lore is empty.
 */

import { localizedWorldText } from "@covel/shared";
import { useTranslation } from "react-i18next";
import type { BoundWorldProjection, WorldSummary } from "@/services/api.js";
import { useWorldRecord } from "@/services/world-records.js";
import { Markdown } from "@/components/ui/markdown.js";
import { text as resolveText } from "@/components/world/editor-helpers.js";

export interface WorldDocumentPanelProps {
  /** Immutable public projection of the session's bound world revision `R`. */
  boundWorld?: BoundWorldProjection | null;
  /** Fallback summary when the session has no bound revision projection. */
  world: WorldSummary | null;
  /** The session's content language; the world's own language without one. */
  locale?: string;
}

export function WorldDocumentPanel({
  boundWorld,
  world,
  locale,
}: WorldDocumentPanelProps) {
  const { t } = useTranslation();
  // Read live global catalog data only for unbound sessions.
  const record = useWorldRecord(boundWorld ? undefined : world?.id);

  if (boundWorld) {
    const body = boundWorld.lore.trim() || boundWorld.description.trim();
    if (!body) {
      return (
        <div className="flex items-center justify-center h-20 text-muted-foreground text-xs">
          {t("session.worldDocumentEmpty", "No world document")}
        </div>
      );
    }
    return (
      <article className="prose prose-sm max-w-none text-[12px] leading-relaxed">
        <Markdown>{body}</Markdown>
      </article>
    );
  }

  if (!world) {
    return (
      <div className="flex items-center justify-center h-20 text-muted-foreground text-xs">
        {t("session.worldDocumentEmpty", "No world document")}
      </div>
    );
  }

  // The edition the session plays in, not always the world's own language.
  const shown = localizedWorldText(
    {
      description: resolveText(world.description),
      lore: resolveText(record.world?.lore),
      locale: world.locale,
      // The lore translations are in the full record's metadata only.
      metadata: record.world?.metadata ?? world.metadata,
    },
    locale,
  );
  const lore = (shown.lore ?? "").trim();
  const description = shown.description ?? "";
  const body = lore || description;

  if (!body) {
    return (
      <div className="flex items-center justify-center h-20 text-muted-foreground text-xs">
        {t("session.worldDocumentEmpty", "No world document")}
      </div>
    );
  }

  return (
    <article className="prose prose-sm max-w-none text-[12px] leading-relaxed">
      <Markdown>{body}</Markdown>
    </article>
  );
}
