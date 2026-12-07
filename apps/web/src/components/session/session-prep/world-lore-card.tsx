import { useMemo, useRef } from "react";
import { FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSetting } from "@/settings/use-settings.js";
import { WORLD_LORE_TOKEN_BUDGET, fitWorldLore } from "@covel/shared";
import { Badge } from "@/components/ui/badge.js";
import { Card, CardContent } from "@/components/ui/card.js";
import { CollapsibleCardHeader } from "./collapsible-card-header.js";
import type { LoreDraftStatus } from "./use-world-lore.js";

interface WorldLoreCardProps {
  expanded: boolean;
  onToggle: () => void;
  loreValue: string;
  originalLore: string;
  isModified: boolean;
  onLoreChange: (value: string) => void;
  onResetLore: () => void;
  draftStatus: LoreDraftStatus;
  /** The world's full record has not arrived: there is no text to edit yet. */
  locked?: boolean;
  onRetry: () => void;
}

export function WorldLoreCard({
  expanded,
  onToggle,
  loreValue,
  originalLore,
  isModified,
  onLoreChange,
  onResetLore,
  draftStatus,
  locked = false,
  onRetry,
}: WorldLoreCardProps) {
  const { t } = useTranslation();
  const [developerMode] = useSetting<boolean>("ui.developerView");
  const cardRef = useRef<HTMLDivElement>(null);
  // The story prompt carries only the first part of the lore: say so while the
  // player edits, with the measure the world page and `validate:world` use.
  const fitted = useMemo(() => fitWorldLore(loreValue), [loreValue]);

  const handleToggle = () => {
    const collapsing = expanded;
    onToggle();
    if (collapsing) {
      requestAnimationFrame(() => {
        cardRef.current?.scrollIntoView?.({ block: "nearest" });
      });
    }
  };

  return (
    <Card ref={cardRef} className="ui-prep-card">
      <CollapsibleCardHeader
        expanded={expanded}
        onToggle={handleToggle}
        contentId="world-lore-card-content"
        summary={
          isModified
            ? t("session.modified")
            : t("session.loreSummaryHint", {
                count: originalLore.length,
                defaultValue: "{{count}} characters · click to edit world lore",
              })
        }
      >
        <FileText className="h-4 w-4 text-(--accent-primary)" aria-hidden />
        {t("session.worldLore", "World Document")}
        {isModified && (
          <Badge
            variant="outline"
            className="ml-0.5 border-(--accent-primary)/30 bg-(--accent-primary)/10 px-2 py-0.5 text-[11px] font-medium text-(--accent-primary)"
          >
            {t("session.modified")}
          </Badge>
        )}
      </CollapsibleCardHeader>
      {draftStatus !== "ready" && (
        <div
          className="px-4 pb-3 text-xs text-muted-foreground sm:px-5"
          role={draftStatus.endsWith("error") ? "alert" : "status"}
        >
          {t(`session.loreDraft.${draftStatus}`)}
          {draftStatus.endsWith("error") && (
            <button
              type="button"
              className="ml-2 underline hover:text-primary"
              onClick={onRetry}
            >
              {t("common.retry", "Retry")}
            </button>
          )}
        </div>
      )}
      {expanded && (
        <CardContent
          id="world-lore-card-content"
          className="space-y-3 px-4 pb-5 pt-1 sm:px-5"
        >
          <div className="max-w-[82ch] space-y-3">
            <textarea
              value={loreValue}
              disabled={locked}
              onChange={(event) => onLoreChange(event.target.value)}
              className="h-[min(60vh,40rem)] min-h-75 w-full resize-y rounded-(--radius-control) border border-(--rule-color) bg-(--surface-inset) px-4 py-3 font-mono text-sm leading-relaxed text-foreground outline-none transition-colors focus:border-(--accent-primary) focus:ring-1 focus:ring-ring"
              placeholder={t("session.lorePlaceholder")}
              aria-label={t("session.worldLore", "World Document")}
            />
            {fitted.truncated && (
              <p
                role="note"
                className="rounded-(--radius-control) border border-(--rule-color) bg-(--surface-inset)/55 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground"
              >
                {developerMode
                  ? t("world.loreTooLong", {
                      tokens: fitted.tokens,
                      budget: WORLD_LORE_TOKEN_BUDGET,
                    })
                  : t(
                      "world.loreTooLongPlayer",
                      "This world document is quite long; text past the narrator's context limit won't be included in the prompt. Consider trimming it or moving key details near the top.",
                    )}
              </p>
            )}
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {isModified
                  ? t("session.loreModified", { count: loreValue.length })
                  : t("session.loreOriginal", {
                      count: originalLore.length,
                    })}
              </span>
              {isModified && (
                <button
                  type="button"
                  className="text-xs text-muted-foreground underline hover:text-primary"
                  onClick={onResetLore}
                >
                  {t("session.resetLore", "Reset to original")}
                </button>
              )}
            </div>
          </div>
        </CardContent>
      )}
    </Card>
  );
}
