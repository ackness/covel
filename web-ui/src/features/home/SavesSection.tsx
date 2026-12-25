import { BookOpen, Download, GitFork, Trash2, Upload } from "lucide-react";
import { useRef, useState } from "react";
import type { Start } from "@/api/client.ts";
import { EmptyState, PanelSection, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { useDeleteGame } from "@/hooks/use-delete-game.tsx";
import { downloadBrowserSave, isLiveOnServer } from "@/lib/headless.ts";
import { useApp } from "@/state/app.tsx";

export type SavedGameItem = Start["games"][number];
type ForkLineage = { game: string; step: number };

function readForkLineage(game: SavedGameItem): ForkLineage | undefined {
  const candidate = (game as SavedGameItem & { forkedFrom?: unknown }).forkedFrom;
  if (!candidate || typeof candidate !== "object") return undefined;
  const { game: source, step } = candidate as { game?: unknown; step?: unknown };
  return typeof source === "string" && source.length > 0 && typeof step === "number" && Number.isFinite(step)
    ? { game: source, step }
    : undefined;
}

export function SavesSection({
  games,
  allGames,
  knownWorlds,
  publicMode,
  busy = false,
  restoring,
  restoreError,
  onOpenRestore,
}: {
  games: SavedGameItem[];
  allGames?: SavedGameItem[];
  knownWorlds: Set<string>;
  publicMode: boolean;
  busy?: boolean;
  restoring: boolean;
  restoreError: string | null;
  onOpenRestore: () => void;
}) {
  const { language, navigateGame, t } = useApp();
  const deleteGame = useDeleteGame();
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const deletingRef = useRef(false);
  const when = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
  const titleById = new Map((allGames ?? games).map((g) => [g.id, g.title || g.id]));

  const handleDelete = async (gameId: string) => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeletingId(gameId);
    try {
      await deleteGame(gameId);
    } finally {
      deletingRef.current = false;
      setDeletingId(null);
    }
  };

  return (
    <PanelSection
      title={
        <span className="inline-flex items-center gap-2">
          <span>{t("saves")}</span>
          {games.length > 0 ? (
            <Badge variant="outline" className="covel-tabular">
              {games.length}
            </Badge>
          ) : null}
        </span>
      }
      description={t("save_warning")}
      action={
        <Button variant="outline" size="sm" disabled={busy} loading={restoring} onClick={onOpenRestore}>
          <Upload aria-hidden="true" />
          {t("open_save")}
        </Button>
      }
    >
      {restoreError ? (
        <Alert variant="destructive" data-slot="restore-error">
          {restoreError}
        </Alert>
      ) : null}

      {games.length === 0 ? (
        <EmptyState
          icon={<BookOpen aria-hidden="true" />}
          title={t("new_game")}
          description={t("save_warning")}
        />
      ) : (
        <nav aria-label={t("continue")} data-slot="saves-list" className="@container/saves">
          <div className="grid grid-cols-1 gap-2.5 @xl/saves:grid-cols-2">
            {games.map((game) => {
              const formattedTime = (() => {
                try {
                  return when.format(new Date(game.time));
                } catch {
                  return game.time;
                }
              })();
              const removedWorld = game.world !== null && !knownWorlds.has(game.world);
              const forkedFrom = readForkLineage(game);
              const forkSource = forkedFrom ? (titleById.get(forkedFrom.game) ?? forkedFrom.game) : undefined;
              const downloadHref = `/games/${encodeURIComponent(game.id)}/save`;
              const rowDeleting = deletingId === game.id;
              return (
                <SurfaceCard
                  key={game.id}
                  data-slot="save-row"
                  data-game-id={game.id}
                  className="flex items-center justify-between gap-3 py-3"
                >
                  <button
                    type="button"
                    disabled={busy || rowDeleting}
                    onClick={() => navigateGame(game.id)}
                    className="group/save flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-0.5 rounded-sm px-1 py-0.5 text-start transition-colors hover:text-primary disabled:pointer-events-none disabled:opacity-50"
                  >
                    <span className="flex w-full items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground transition-colors group-hover/save:text-primary">
                        {game.title || formattedTime}
                      </span>
                      {removedWorld ? (
                        <Badge variant="warning" className="covel-tabular shrink-0 text-[10px]">
                          {game.world}
                        </Badge>
                      ) : null}
                    </span>
                    <span className="covel-tabular w-full truncate text-xs text-muted-foreground">
                      {game.title ? `${formattedTime} - ${game.id}` : game.id}
                    </span>
                    {forkedFrom && forkSource ? (
                      <Badge
                        data-slot="fork-lineage"
                        variant="outline"
                        className="covel-tabular mt-0.5 max-w-full truncate text-[10px]"
                      >
                        <GitFork className="size-2.5 shrink-0" aria-hidden="true" />
                        <span className="truncate">
                          {t("forked_from", { names: forkSource, count: forkedFrom.step })}
                        </span>
                      </Badge>
                    ) : null}
                  </button>

                  <div className="flex shrink-0 items-center gap-1">
                    <Button variant="secondary" size="sm" disabled={busy || rowDeleting} onClick={() => navigateGame(game.id)}>
                      {t("continue")}
                    </Button>
                    <Button asChild variant="ghost" size="icon-sm">
                      <a
                        href={downloadHref}
                        download={`${game.id}.json`}
                        aria-label={t("download")}
                        title={t("download")}
                        onClick={(event) => {
                          if (publicMode && !isLiveOnServer(game.id)) {
                            event.preventDefault();
                            void downloadBrowserSave(game.id);
                          }
                        }}
                      >
                        <Download aria-hidden="true" />
                      </a>
                    </Button>
                    <IconButton
                      variant="ghost"
                      size="icon-sm"
                      loading={rowDeleting}
                      disabled={deletingId !== null && !rowDeleting}
                      aria-label={t("delete")}
                      onClick={() => void handleDelete(game.id)}
                    >
                      <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                    </IconButton>
                  </div>
                </SurfaceCard>
              );
            })}
          </div>
        </nav>
      )}
    </PanelSection>
  );
}
