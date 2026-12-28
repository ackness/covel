import { AlertTriangle, Check, Package, RotateCcw, ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

/**
 * Renders the Safe Mode recovery bar (`data-slot="safe-mode-banner"`) and/or the 15-second
 * external/custom theme trial bar (`data-slot="theme-trial-banner"`).
 * Mount with `inline` inside open Settings/GameSettings overlays so controls stay inside the
 * active modal focus scope, or floating at top-center when no modal overlay is open.
 */
export function ThemeRescueBanners({ inline = false }: { inline?: boolean }) {
  const {
    info, safeMode, themeTrial, resetAppearanceSafe, exitSafeMode,
    openSettings, keepThemeTrial, revertThemeTrial, t,
  } = useApp();

  if (!info || (!safeMode && !themeTrial)) return null;

  const wrapperClass = inline
    ? "flex shrink-0 flex-col gap-2 border-b border-border bg-secondary/45 px-4 py-2.5 sm:px-5"
    : "pointer-events-none fixed inset-x-0 top-3 z-[var(--z-toast)] mx-auto flex w-[min(44rem,calc(100vw-1.5rem))] flex-col gap-2";

  return (
    <div className={wrapperClass}>
      {safeMode ? (
        <div
          data-slot="safe-mode-banner"
          role="alert"
          className={cn(
            "pointer-events-auto flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-warning/50 bg-popover px-3.5 py-2.5 text-popover-foreground shadow-[var(--shadow-md)]",
          )}
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-sm font-semibold leading-snug text-foreground">{t("safe_mode_title")}</p>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{t("safe_mode_body")}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="primary" size="xs" onClick={resetAppearanceSafe}>
              <RotateCcw aria-hidden="true" />
              {t("safe_mode_reset")}
            </Button>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => openSettings(info.canInstallPacks ? "packs" : "appearance")}
            >
              <Package aria-hidden="true" />
              {t("safe_mode_packs")}
            </Button>
            <Button variant="outline" size="xs" onClick={exitSafeMode}>
              <X aria-hidden="true" />
              {t("safe_mode_exit")}
            </Button>
          </div>
        </div>
      ) : null}

      {themeTrial ? (
        <div
          data-slot="theme-trial-banner"
          role="status"
          aria-live="polite"
          className="pointer-events-auto flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-primary/45 bg-popover px-3.5 py-2.5 text-popover-foreground shadow-[var(--shadow-md)]"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-sm font-semibold leading-snug text-foreground">{t("theme_trial_title")}</p>
              <p className="covel-tabular mt-0.5 text-xs text-muted-foreground">
                {t("theme_trial_body", { count: themeTrial.remaining })}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="primary" size="xs" onClick={() => keepThemeTrial()}>
              <Check aria-hidden="true" />
              {t("theme_trial_keep")}
            </Button>
            <Button variant="secondary" size="xs" onClick={() => revertThemeTrial(false)}>
              <RotateCcw aria-hidden="true" />
              {t("theme_trial_revert")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
