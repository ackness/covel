/**
 * HUD overlay for stage mode (spec §2 `StageHud`). Stateless: everything
 * it shows comes from `sceneCurrent` (the `stage.backdrop@1` projection) and
 * every button forwards straight to a prop callback.
 */
import {
  BookOpen,
  GitBranch,
  Maximize2,
  MessagesSquare,
  Minimize2,
  Moon,
  Pause,
  Play,
  Square,
  Sun,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { clsx } from "clsx";
import type { ReactElement } from "react";
import { Button } from "@/components/ui/button.js";
import { resolveI18n } from "@/lib/catalog/helpers.js";
import type { StageCurrentRecord } from "./stage-selectors.js";

export interface StageHudProps {
  readonly sceneCurrent: StageCurrentRecord | null | undefined;
  readonly locale: string;
  readonly autoPlay: boolean;
  readonly immersive: boolean;
  readonly stoppable?: boolean;
  readonly onAbort?: () => void;
  readonly routePill?: { label: string; onOpenRoutes: () => void };
  readonly onOpenHistory: () => void;
  readonly onToggleAutoPlay: () => void;
  readonly onToggleImmersive: () => void;
  readonly onExit: () => void;
}

export function StageHud({
  sceneCurrent,
  locale,
  autoPlay,
  immersive,
  stoppable = false,
  onAbort,
  onOpenHistory,
  routePill,
  onToggleAutoPlay,
  onToggleImmersive,
  onExit,
}: StageHudProps): ReactElement {
  const { t } = useTranslation();
  const isNight = sceneCurrent?.variant === "night";
  const sourceLabel = sceneCurrent?.label;

  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-wrap items-start justify-between gap-2 p-3 md:p-4"
      data-testid="stage-hud"
    >
      {/* Always render both flex children (even empty) so `justify-between`
          keeps the button group pinned to the right when there's no badge. */}
      <div className="min-w-0 flex-1">
        {sceneCurrent?.name && (
          <div
            className={clsx(
              "ui-stage-panel pointer-events-auto inline-flex max-w-full items-center gap-1.5 rounded-(--radius-control) px-2.5 py-1.5 text-xs",
            )}
          >
            {isNight ? (
              <Moon className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <Sun className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="truncate font-medium">{sceneCurrent.name}</span>
            {sourceLabel != null && (
              <span className="shrink-0 text-muted-foreground">
                {resolveI18n(sourceLabel, locale)}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="ui-stage-panel pointer-events-auto flex max-w-full min-w-0 shrink-0 items-center gap-1 rounded-(--radius-control) p-1">
        {stoppable && onAbort && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onAbort}
            aria-label={t("session.abortTurn", "Stop the current turn")}
            title={t("session.abortTurn", "Stop the current turn")}
            data-testid="stage-abort-button"
            className="h-7 gap-1 px-2 text-xs text-destructive hover:text-destructive"
          >
            <Square className="h-3 w-3 fill-current" aria-hidden="true" />
            <span>{t("session.stopTurn", "Stop")}</span>
          </Button>
        )}
        {immersive && routePill && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-6 min-w-6 max-w-36 gap-1 px-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            aria-haspopup="dialog"
            onClick={routePill.onOpenRoutes}
          >
            <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{routePill.label}</span>
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onOpenHistory}
          aria-label={t("stage.historyLabel")}
          title={t("stage.historyLabel")}
        >
          <BookOpen className="h-3.5 w-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onToggleAutoPlay}
          aria-pressed={autoPlay}
          // Ghost buttons have no pressed background, so when auto-play is on
          // only the Play→Pause icon swap signals it. Tint the button accent
          // while active so the on-state reads at a glance.
          className={clsx(autoPlay && "text-(--accent-primary)")}
          aria-label={t(
            autoPlay ? "stage.autoPlayPauseLabel" : "stage.autoPlayLabel",
          )}
          title={t(
            autoPlay ? "stage.autoPlayPauseLabel" : "stage.autoPlayLabel",
          )}
        >
          {autoPlay ? (
            <Pause className="h-3.5 w-3.5" />
          ) : (
            <Play className="h-3.5 w-3.5" />
          )}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onToggleImmersive}
          aria-pressed={immersive}
          className={clsx(immersive && "text-(--accent-primary)")}
          aria-label={t(
            immersive ? "stage.immersiveExitLabel" : "stage.immersiveLabel",
          )}
          title={t(
            immersive ? "stage.immersiveExitLabel" : "stage.immersiveLabel",
          )}
          data-testid="stage-immersive-toggle"
        >
          {immersive ? (
            <Minimize2 className="h-3.5 w-3.5" />
          ) : (
            <Maximize2 className="h-3.5 w-3.5" />
          )}
        </Button>
        {immersive && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onExit}
            aria-label={t("stage.exitLabel")}
            title={t("stage.exitLabel")}
          >
            <MessagesSquare className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
    </div>
  );
}
