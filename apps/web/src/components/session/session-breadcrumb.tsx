import { ArrowLeft, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";

type SessionStep = "world_select" | "prep" | "game";

interface SessionBreadcrumbProps {
  step: SessionStep;
  currentStepLabel?: string;
  worldName?: string;
  onGoWorldSelect?: () => void;
  onGoPrep?: () => void;
  disabled?: boolean;
  /** Light-on-dark typography when placed over cover photography. */
  onDarkSurface?: boolean;
}

export function SessionBreadcrumb({
  step,
  currentStepLabel,
  worldName,
  onGoWorldSelect,
  onGoPrep,
  disabled,
  onDarkSurface = false,
}: SessionBreadcrumbProps) {
  const { t } = useTranslation();

  const STEP_LABELS: Record<SessionStep, string> = {
    world_select: t("session.breadcrumbWorldSelect"),
    prep: t("session.breadcrumbPrep"),
    game: t("session.breadcrumbGame"),
  };

  type Item = { label: string; active: boolean; onClick?: () => void };
  const items: Item[] = [];

  items.push({
    label: STEP_LABELS.world_select,
    active: step === "world_select",
    onClick: step !== "world_select" && !disabled ? onGoWorldSelect : undefined,
  });

  if (step === "prep" || step === "game") {
    items.push({
      label: worldName ?? STEP_LABELS.prep,
      active: step === "prep",
      onClick: step === "game" && !disabled ? onGoPrep : undefined,
    });
  }

  if (step === "game") {
    items.push({
      label: currentStepLabel ?? STEP_LABELS.game,
      active: true,
    });
  }

  // The breadcrumb sits inside narrow flex containers (chat header), so
  // both the wrapping nav AND each cell must enforce nowrap or CJK content
  // wraps character-by-character into a vertical column.
  return (
    <nav
      aria-label={t("session.breadcrumb")}
      className={`flex items-center gap-1.5 text-xs min-w-0 max-w-full overflow-hidden whitespace-nowrap ${
        onDarkSurface ? "text-white/68" : "text-muted-foreground"
      }`}
    >
      {items.map((item, i) => {
        const isLast = i === items.length - 1;
        // At narrow widths, hide all intermediate steps so the active node
        // (and only the active node) stays readable.
        const intermediate = !isLast && i > 0;
        return (
          <span
            key={i}
            className={`flex items-center gap-1.5 min-w-0 whitespace-nowrap ${
              intermediate ? "hidden lg:inline-flex" : ""
            } ${i === 0 && step === "game" ? "hidden md:inline-flex" : ""}`}
          >
            {i > 0 && (
              <ChevronRight
                className={`w-3 h-3 opacity-60 shrink-0 ${
                  i === 1 && step === "game" ? "hidden md:inline-block" : ""
                }`}
              />
            )}
            {item.onClick ? (
              <button
                type="button"
                className={
                  onDarkSurface
                    ? "ui-btn ui-world-glass h-8.5 gap-2 px-3.5 text-sm font-medium whitespace-nowrap focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-white/40"
                    : "hover:text-primary transition-colors underline-offset-2 hover:underline truncate max-w-56"
                }
                onClick={item.onClick}
              >
                {onDarkSurface && i === 0 && (
                  <ArrowLeft className="h-3.5 w-3.5 shrink-0" aria-hidden />
                )}
                {item.label}
              </button>
            ) : (
              <span
                aria-current={item.active ? "page" : undefined}
                className={`truncate max-w-56 ${
                  item.active
                    ? onDarkSurface
                      ? "text-white/95 font-medium"
                      : "text-foreground font-medium"
                    : ""
                }`}
              >
                {item.label}
              </span>
            )}
          </span>
        );
      })}
    </nav>
  );
}
