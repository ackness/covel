import { lazy, Suspense } from "react";
import { ConfirmProvider } from "@/components/ConfirmDialog.tsx";
import { ErrorBoundary } from "@/components/ErrorBoundary.tsx";
import { Shell } from "@/components/Shell.tsx";
import { TooltipProvider } from "@/components/ui/tooltip.tsx";
import { AppProvider, useApp } from "@/state/app.tsx";
import { ToastProvider } from "@/state/toast.tsx";

const HomeView = lazy(() => import("@/features/home/index.tsx"));
const GameView = lazy(() => import("@/features/game/index.tsx"));
const SettingsDialog = lazy(() => import("@/features/settings/index.tsx"));
const GameSettingsSheet = lazy(() => import("@/features/game-settings/index.tsx"));

function ViewFallback({ label }: { label: string }) {
  return (
    <div role="status" aria-busy="true" className="flex flex-1 flex-col items-center justify-center gap-3 p-8">
      <div className="covel-working-bar h-0.5 w-36 rounded-full" aria-hidden="true" />
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

function AppWorkspace() {
  const { info, offline, encodedGameId, settingsOpen, settingsFocusModels, gameSettingsOpen, t } = useApp();

  if (!info) {
    return (
      <div
        role="status"
        aria-busy="true"
        className="flex h-dvh w-full flex-col items-center justify-center gap-3 bg-background text-foreground"
      >
        <img src="/icon.png" alt="" className="size-10 rounded-lg opacity-90" />
        <div className="covel-working-bar h-0.5 w-32 rounded-full" aria-hidden="true" />
        {offline ? <span className="sr-only">Offline</span> : null}
      </div>
    );
  }

  return (
    <ToastProvider closeLabel={t("close")}>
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
    <AppProvider>
      <AppWorkspace />
    </AppProvider>
  );
}
