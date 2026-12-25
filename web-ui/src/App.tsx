import { lazy, Suspense, useEffect } from "react";
import { ConfirmProvider } from "@/components/ConfirmDialog.tsx";
import { ErrorBoundary } from "@/components/ErrorBoundary.tsx";
import { Shell } from "@/components/Shell.tsx";
import { Button } from "@/components/ui/button.tsx";
import { TooltipProvider } from "@/components/ui/tooltip.tsx";
import bootstrapTexts from "@/lib/bootstrap-texts.json";
import { AppProvider, useApp } from "@/state/app.tsx";
import { OverlayProvider } from "@/state/overlays.tsx";
import { ToastProvider, useToast } from "@/state/toast.tsx";

const HomeView = lazy(() => import("@/features/home/index.tsx"));
const GameView = lazy(() => import("@/features/game/index.tsx"));
const SettingsDialog = lazy(() => import("@/features/settings/index.tsx"));
const GameSettingsSheet = lazy(() => import("@/features/game-settings/index.tsx"));

type BootstrapLocale = keyof typeof bootstrapTexts;
function bootstrapCopy(language: string): { offline: string; retry: string } {
  const base = language.toLowerCase().split("-")[0] as BootstrapLocale;
  return bootstrapTexts[base] ?? bootstrapTexts.en;
}

function ViewFallback({ label }: { label: string }) {
  return (
    <div role="status" aria-busy="true" className="flex flex-1 flex-col items-center justify-center gap-3 p-8">
      <div className="covel-working-bar h-0.5 w-36 rounded-full" aria-hidden="true" />
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

/** Surfaces Vite lazy-chunk preload failures as a non-destructive Toast without losing user drafts. */
function PreloadErrorListener() {
  const { t } = useApp();
  const { toast } = useToast();
  useEffect(() => {
    const onPreloadError = () => {
      toast({ title: t("error_boundary_title"), description: t("unavailable"), variant: "warning", durationMs: 6500 });
    };
    window.addEventListener("covel:preload-error", onPreloadError);
    return () => window.removeEventListener("covel:preload-error", onPreloadError);
  }, [t, toast]);
  return null;
}

function AppWorkspace() {
  const { info, offline, language, encodedGameId, settingsOpen, settingsFocusModels, gameSettingsOpen, refreshStart, t } = useApp();

  if (!info) {
    const boot = bootstrapCopy(language);
    return (
      <div
        role="status"
        aria-busy={!offline}
        className="flex h-dvh w-full flex-col items-center justify-center gap-3 bg-background px-4 text-center text-foreground"
      >
        <img src="/icon.png" alt="" className="size-10 rounded-lg opacity-90" />
        <div className="covel-working-bar h-0.5 w-32 rounded-full" aria-hidden="true" />
        {offline ? (
          <div className="flex flex-col items-center gap-2 pt-1">
            <p className="text-xs text-muted-foreground">{boot.offline}</p>
            <Button variant="secondary" size="sm" onClick={() => void refreshStart()}>
              {boot.retry}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <ToastProvider closeLabel={t("close")}>
      <PreloadErrorListener />
      <ConfirmProvider>
        <TooltipProvider delayDuration={300}>
          <Shell>
            <ErrorBoundary
              resetKey={encodedGameId ?? "home"}
              title={t("error_boundary_title")}
              resetLabel={t("error_boundary_reset")}
            >
              <Suspense fallback={<ViewFallback label={t("loading")} />}>
                {encodedGameId ? <GameView encodedId={encodedGameId} /> : <HomeView />}
              </Suspense>
            </ErrorBoundary>
          </Shell>

          {settingsOpen ? (
            <ErrorBoundary
              resetKey="settings"
              title={t("error_boundary_title")}
              resetLabel={t("error_boundary_reset")}
            >
              <Suspense fallback={null}>
                <SettingsDialog key={settingsFocusModels ? "models" : "general"} initialTab={settingsFocusModels ? "models" : "general"} />
              </Suspense>
            </ErrorBoundary>
          ) : null}

          {gameSettingsOpen && encodedGameId ? (
            <ErrorBoundary
              resetKey={`game-settings:${encodedGameId}`}
              title={t("error_boundary_title")}
              resetLabel={t("error_boundary_reset")}
            >
              <Suspense fallback={null}>
                <GameSettingsSheet />
              </Suspense>
            </ErrorBoundary>
          ) : null}
        </TooltipProvider>
      </ConfirmProvider>
    </ToastProvider>
  );
}

export function App() {
  return (
    <OverlayProvider>
      <AppProvider>
        <AppWorkspace />
      </AppProvider>
    </OverlayProvider>
  );
}
