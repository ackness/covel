import { ArrowLeft, SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import { streamGameEvents, type Screen, type ScreenEvent } from "@/api/client.ts";
import { StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { useApp } from "@/state/app.tsx";

type StreamState = { key: string; screen: Screen | null; error: string };

/**
 * Slice 1 Game workspace mount.
 * Slice 3 owns `src/features/game/*` and builds the full Story feed, Composer, Stage VN mode,
 * Side panel, Branching/Versions, Auto-advance, and Audio/Illustration controls here.
 */
export default function GameView({ encodedId }: { encodedId: string }) {
  const { language, activeWorld, navigateHome, setGameSettingsOpen, t } = useApp();
  const streamKey = `${encodedId}:${language}`;
  const [state, setState] = useState<StreamState>({ key: streamKey, screen: null, error: "" });

  const gameId = (() => {
    try { return decodeURIComponent(encodedId); } catch { return encodedId; }
  })();

  useEffect(() => {
    const ac = new AbortController();
    void streamGameEvents(
      encodedId,
      language,
      {
        onEvent(event: ScreenEvent) {
          if (event.type === "screen") {
            setState({ key: streamKey, screen: event, error: "" });
          } else if (event.type === "step") {
            setState((prev) =>
              prev.key === streamKey && prev.screen
                ? { ...prev, screen: { ...prev.screen, steps: [...prev.screen.steps, event.step] } }
                : prev,
            );
          } else if (event.type === "failed") {
            setState((prev) => ({ key: streamKey, screen: prev.key === streamKey ? prev.screen : null, error: event.error.message }));
          }
        },
        onHttpError(err) {
          setState({ key: streamKey, screen: null, error: t(err.failure.code) });
        },
      },
      ac.signal,
    );
    return () => ac.abort();
  }, [encodedId, language, streamKey, t]);

  const screen = state.key === streamKey ? state.screen : null;
  const error = state.key === streamKey ? state.error : "";

  return (
    <div className="game anim-view-swap flex min-h-0 flex-1 flex-col">
      <header className="sticky top-0 z-[var(--z-sticky)] flex items-center justify-between gap-3 border-b border-border bg-[var(--header-bg)]/95 px-4 py-2.5 backdrop-blur-sm">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button variant="ghost" size="sm" onClick={navigateHome}>
            <ArrowLeft aria-hidden="true" />
            {t("worlds")}
          </Button>
          <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
            {activeWorld?.title || gameId}
          </h1>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {screen ? <StatusBadge tone="active">{t("turn", { count: screen.steps.length })}</StatusBadge> : null}
          <Button variant="secondary" size="sm" onClick={() => setGameSettingsOpen(true)}>
            <SlidersHorizontal aria-hidden="true" />
            {t("adjust_short")}
          </Button>
        </div>
      </header>

      <ScrollArea className="flex-1">
        <div className="mx-auto flex w-full max-w-[var(--measure)] flex-col gap-4 px-4 py-6 sm:px-6">
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {!screen && !error ? (
            <p className="text-sm text-muted-foreground">{t("loading")}</p>
          ) : null}
          {screen?.steps.map((step) => (
            <SurfaceCard key={step.seq} className="anim-prose-in space-y-2">
              {step.said ? (
                <p className="said-text rounded-sm border border-[var(--said-line)] bg-[var(--said-bg)] px-3 py-2 text-sm text-foreground">
                  {step.said}
                </p>
              ) : null}
              <div className="covel-prose space-y-2">
                {step.shows.map((item, idx) =>
                  item.block.type === "text" ? (
                    <p key={idx}>{item.block.text}</p>
                  ) : null,
                )}
              </div>
            </SurfaceCard>
          ))}
        </div>
      </ScrollArea>
    </div>
  );
}
