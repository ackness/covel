import { ArrowRight, BookOpen, Play, Settings, Trash2 } from "lucide-react";
import { useState } from "react";
import { playerDefaultsPayload, postApi } from "@/api/client.ts";
import { EmptyState, PanelSection, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { useDeleteGame } from "@/hooks/use-delete-game.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

/**
 * Slice 1 Home feature mount.
 * Slice 2 owns `src/features/home/*` and expands this with Getting Ready (gameplay/plugin presets),
 * Save Upload/Download, World Authoring, World Editor, and Pack Installation.
 */
export default function HomeView() {
  const { info, language, activeWorld, setLookingAt, openSettings, navigateGame, refreshStart, t } = useApp();
  const deleteGame = useDeleteGame();
  const { toast } = useToast();
  const [starting, setStarting] = useState(false);

  if (!info) return null;

  const world = activeWorld ?? info.worlds[0];
  const worldGames = world ? info.games.filter((g) => g.world === world.id) : info.games;
  const latestGame = worldGames[0];

  const handleStartNew = async () => {
    if (!world || starting) return;
    setStarting(true);
    const defaults = playerDefaultsPayload(info.plugins);
    const res = await postApi<{ id: string }>("/games", {
      world: world.id,
      language,
      extensions: [],
      ...(defaults ? { settings: defaults } : {}),
    });
    setStarting(false);
    if ("ok" in res && !res.ok) {
      toast({ title: t(res.error.code), description: res.error.message, variant: "destructive" });
      return;
    }
    await refreshStart();
    navigateGame((res as { id: string }).id);
  };

  return (
    <ScrollArea className="anim-view-swap flex-1">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-4 py-6 sm:px-8 sm:py-10">
        {!info.hasModel ? (
          <Alert
            variant="info"
            title={t("model_guide_title")}
            action={
              <Button variant="secondary" size="sm" onClick={() => openSettings(true)}>
                <Settings aria-hidden="true" />
                {t("setup_models")}
              </Button>
            }
          >
            {t("model_guide_body")}
          </Alert>
        ) : null}

        {world ? (
          <section
            aria-labelledby="home-world-heading"
            className="relative overflow-hidden rounded-lg border border-border bg-card/92 p-6 shadow-[var(--shadow-md)] backdrop-blur-md sm:p-8"
          >
            {world.cover ? (
              <div aria-hidden="true" className="covel-backdrop-layer pointer-events-none absolute inset-0 overflow-hidden">
                <img
                  src={`/worlds/${world.cover}`}
                  alt=""
                  className="covel-backdrop-img size-full object-cover"
                />
                <div className="covel-backdrop-scrim absolute inset-0" />
              </div>
            ) : null}
            <div className="relative flex max-w-2xl flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone={info.hasModel ? "success" : "info"}>{world.id}</StatusBadge>
              </div>
              <h1 id="home-world-heading" className="font-display text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
                {world.title}
              </h1>
              {world.summary ? (
                <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">{world.summary}</p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2.5 pt-2">
                <Button variant="primary" size="lg" loading={starting} onClick={() => void handleStartNew()}>
                  <Play aria-hidden="true" />
                  {t("enter")}
                </Button>
                {latestGame ? (
                  <Button variant="secondary" size="lg" onClick={() => navigateGame(latestGame.id)}>
                    <ArrowRight aria-hidden="true" />
                    {t("continue_latest")}
                  </Button>
                ) : null}
              </div>
            </div>
          </section>
        ) : null}

        <PanelSection title={t("worlds")}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {info.worlds.map((item) => {
              const selected = item.id === world?.id;
              return (
                <SurfaceCard
                  key={item.id}
                  interactive
                  role="button"
                  tabIndex={0}
                  aria-pressed={selected}
                  onClick={() => setLookingAt(item.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setLookingAt(item.id);
                    }
                  }}
                  className={cn(
                    "flex flex-col gap-1.5 text-start",
                    selected && "border-primary/70 ring-1 ring-primary/30",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-semibold text-foreground">{item.title}</span>
                    {selected ? <StatusBadge tone="active">{t("current")}</StatusBadge> : null}
                  </div>
                  {item.summary ? (
                    <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{item.summary}</p>
                  ) : null}
                </SurfaceCard>
              );
            })}
          </div>
        </PanelSection>

        <PanelSection title={t("saves")}>
          {info.games.length === 0 ? (
            <EmptyState
              icon={<BookOpen aria-hidden="true" />}
              title={t("new_game")}
              description={world?.summary}
            />
          ) : (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {info.games.map((game) => (
                <SurfaceCard key={game.id} className="flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => navigateGame(game.id)}
                    className="flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-0.5 text-start"
                  >
                    <span className="w-full truncate text-sm font-medium text-foreground">{game.title || game.id}</span>
                    <span className="text-xs text-muted-foreground">{game.world}</span>
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button variant="secondary" size="sm" onClick={() => navigateGame(game.id)}>
                      {t("continue")}
                    </Button>
                    <IconButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("delete")}
                      onClick={() => void deleteGame(game.id)}
                    >
                      <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                    </IconButton>
                  </div>
                </SurfaceCard>
              ))}
            </div>
          )}
        </PanelSection>
      </div>
    </ScrollArea>
  );
}
