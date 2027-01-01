import { ReleaseDialog } from "@/features/settings/ReleaseDialog.tsx";
import { Suspense, useEffect, useState } from "react";
import { CommandPalette } from "@/components/CommandPalette.tsx";
import { ConfirmProvider } from "@/components/ConfirmDialog.tsx";
import { ErrorBoundary } from "@/components/ErrorBoundary.tsx";
import { NotFoundView } from "@/components/NotFoundView.tsx";
import { ThemeRescueBanners } from "@/components/SafeModeBanner.tsx";
import { Shell } from "@/components/Shell.tsx";
import { Button } from "@/components/ui/button.tsx";
import { OnboardingDialog } from "@/features/home/OnboardingDialog.tsx";
import { useRetryableLazy } from "@/hooks/use-retryable-lazy.ts";
import bootstrapTexts from "@/lib/bootstrap-texts.json";
import { consumePublicModelClearWarning } from "@/lib/public-model-store.ts";
import { AppProvider, useApp } from "@/state/app.tsx";
import { OverlayProvider } from "@/state/overlays.tsx";
import { ToastProvider, useToast } from "@/state/toast.tsx";

const loadHome = () => import("@/features/home/index.tsx");
const loadGame = () => import("@/features/game/index.tsx");
const loadSettings = () => import("@/features/settings/index.tsx");
const loadGameSettings = () => import("@/features/game-settings/index.tsx");

type BootstrapLocale = keyof typeof bootstrapTexts;
function bootstrapCopy(language: string): { offline: string; retry: string } {
  const base = language.toLowerCase().split("-")[0] as BootstrapLocale;
  return bootstrapTexts[base] ?? bootstrapTexts.en;
}

function ViewFallback({ label }: { label: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-5 px-6 py-10">
      <span className="sr-only forced-colors:not-sr-only forced-colors:block forced-colors:text-xs">{label}</span>
      <div className="covel-shimmer h-9 w-56 rounded-md" />
      <div className="covel-shimmer h-4 w-full max-w-xl rounded-sm" />
      <div className="grid grid-cols-2 gap-3 pt-2 sm:grid-cols-4">
        <div className="covel-shimmer aspect-video rounded-md" />
        <div className="covel-shimmer aspect-video rounded-md" />
      </div>
    </div>
  );
}

/** Surfaces Vite lazy-chunk preload failures and app-level theme/rescue toasts without losing user drafts. */
function PreloadErrorListener() {
  const { t } = useApp();
  const { toast } = useToast();
  useEffect(() => {
    const onPreloadError = () => {
      toast({ title: t("error_boundary_title"), description: t("unavailable"), variant: "warning", durationMs: 6500 });
    };
    const onAppToast = (ev: Event) => {
      const detail = (ev as CustomEvent<{ titleKey: string; values?: Record<string, string | number>; variant?: "default" | "success" | "warning" | "destructive" }>).detail;
      if (!detail?.titleKey) return;
      if (detail.titleKey === "public_model_clear_local_failed") consumePublicModelClearWarning();
      toast({ title: t(detail.titleKey, detail.values), variant: detail.variant ?? "default" });
    };
    window.addEventListener("covel:preload-error", onPreloadError);
    window.addEventListener("covel:toast", onAppToast);
    if (consumePublicModelClearWarning()) {
      toast({ title: t("public_model_clear_local_failed"), variant: "warning" });
    }
    return () => {
      window.removeEventListener("covel:preload-error", onPreloadError);
      window.removeEventListener("covel:toast", onAppToast);
    };
  }, [t, toast]);
  return null;
}

function AppWorkspace() {
  const {
    info, offline, language, encodedGameId, gameId, isStudio, notFound, badPath, activeGame, settingsOpen, settingsTab,
    gameSettingsOpen, closeSettings, setGameSettingsOpen, navigateHome, refreshStart, t,
  } = useApp();
  const [homeRetry, setHomeRetry] = useState(0);
  const [gameRetry, setGameRetry] = useState(0);
  const [settingsRetry, setSettingsRetry] = useState(0);
  const [gameSettingsRetry, setGameSettingsRetry] = useState(0);
  const [onboardingOpen, setOnboardingOpen] = useState(false);

  useEffect(() => {
    const onOpenOnboarding = () => setOnboardingOpen(true);
    window.addEventListener("covel:open-onboarding", onOpenOnboarding);
    return () => window.removeEventListener("covel:open-onboarding", onOpenOnboarding);
  }, []);

  const HomeView = useRetryableLazy(loadHome, homeRetry);
  const GameView = useRetryableLazy(loadGame, gameRetry);
  const SettingsDialog = useRetryableLazy(loadSettings, settingsRetry);
  const GameSettingsSheet = useRetryableLazy(loadGameSettings, gameSettingsRetry);
  const reloadPage = () => window.location.reload();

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
        <CommandPalette />
        {info.canCheckUpdates ? <ReleaseDialog /> : null}
        <OnboardingDialog open={onboardingOpen} onOpenChange={setOnboardingOpen} />
        {!settingsOpen && !gameSettingsOpen ? <ThemeRescueBanners /> : null}
        <Shell>
          <ErrorBoundary
            resetKey={notFound ? `not-found:${badPath ?? ""}` : (encodedGameId ?? "home")}
            title={t("error_boundary_title")}
            description={t("unavailable")}
            detailsLabel={t("developer")}
            resetLabel={t("error_boundary_reset")}
            refreshLabel={t("debug_refresh")}
            onReset={() => (encodedGameId ? setGameRetry((n) => n + 1) : setHomeRetry((n) => n + 1))}
            onAutoReset={(failedKey) => (failedKey === "home" ? setHomeRetry((n) => n + 1) : setGameRetry((n) => n + 1))}
            onRefresh={reloadPage}
          >
            <Suspense fallback={<ViewFallback label={t("loading")} />}>
              {notFound ? (
                <NotFoundView path={badPath} onReturnHome={navigateHome} />
              ) : isStudio && !info.canAuthorWorlds ? (
                <NotFoundView title={t("not_allowed")} description="" path={`#/studio/${gameId ?? ""}`} onReturnHome={navigateHome} />
              ) : encodedGameId ? (
                <GameView encodedId={encodedGameId} isStudio={isStudio} />
              ) : (
                <HomeView />
              )}
            </Suspense>
          </ErrorBoundary>
        </Shell>

        {settingsOpen ? (
          <ErrorBoundary
            overlay
            resetKey="settings"
            title={t("error_boundary_title")}
            description={t("unavailable")}
            detailsLabel={t("developer")}
            resetLabel={t("error_boundary_reset")}
            refreshLabel={t("debug_refresh")}
            closeLabel={t("close")}
            onReset={() => setSettingsRetry((n) => n + 1)}
            onAutoReset={() => setSettingsRetry((n) => n + 1)}
            onClose={() => {
              setSettingsRetry((n) => n + 1);
              closeSettings();
            }}
            onRefresh={reloadPage}
          >
            <Suspense fallback={null}>
              <SettingsDialog initialTab={settingsTab} />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        {gameSettingsOpen && encodedGameId && !isStudio && !activeGame?.removed ? (
          <ErrorBoundary
            overlay
            resetKey={`game-settings:${encodedGameId}`}
            title={t("error_boundary_title")}
            description={t("unavailable")}
            detailsLabel={t("developer")}
            resetLabel={t("error_boundary_reset")}
            refreshLabel={t("debug_refresh")}
            closeLabel={t("close")}
            onReset={() => setGameSettingsRetry((n) => n + 1)}
            onAutoReset={() => setGameSettingsRetry((n) => n + 1)}
            onClose={() => {
              setGameSettingsRetry((n) => n + 1);
              setGameSettingsOpen(false);
            }}
            onRefresh={reloadPage}
          >
            <Suspense fallback={null}>
              <GameSettingsSheet />
            </Suspense>
          </ErrorBoundary>
        ) : null}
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
