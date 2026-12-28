import { Download, GitFork, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import type { Start } from "@/api/client.ts";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { useDeleteGame } from "@/hooks/use-delete-game.tsx";
import { downloadBrowserSave, isLiveOnServer } from "@/lib/headless.ts";
import { useApp } from "@/state/app.tsx";

export type SavedGameItem = Start["games"][number];

export function SavesSection({
  games,
  allGames,
  knownWorlds,
  publicMode,
  busy = false,
  restoreError,
}: {
  games: SavedGameItem[];
  allGames?: SavedGameItem[];
  knownWorlds: Set<string>;
  publicMode: boolean;
  busy?: boolean;
  restoreError: string | null;
}) {
  const { language, navigateGame, t } = useApp();
  const deleteGame = useDeleteGame();
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const deletingRef = useRef(false);

  if (games.length === 0 && !restoreError) return null;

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
    <section data-slot="home-saves" className="covel-home-saves space-y-2.5">
      {restoreError ? (
        <Alert variant="destructive" data-slot="restore-error">
          {restoreError}
        </Alert>
      ) : null}

      {games.length > 0 ? (
        <>
          <div className="flex items-center justify-between gap-2">
            <h2 className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              <span>{t("saves")}</span>
              <Badge variant="outline" className="covel-tabular">{games.length}</Badge>
            </h2>
          </div>

          <nav aria-label={t("continue")} data-slot="saves-list" className="divide-y divide-border/60 border-t border-border/60">
            {games.map((game) => {
              const formattedTime = (() => {
                try { return when.format(new Date(game.time)); } catch { return game.time; }
              })();
              const removedWorld = game.world !== null && !knownWorlds.has(game.world);
              const forkedFrom = game.forkedFrom;
              const forkSource = forkedFrom ? (titleById.get(forkedFrom.game) ?? forkedFrom.game) : undefined;
              const downloadHref = `/games/${encodeURIComponent(game.id)}/save`;
              const rowDeleting = deletingId === game.id;
              return (
                <div
                  key={game.id}
                  data-slot="save-row"
                  data-game-id={game.id}
                  className="-mx-2 flex items-center justify-between gap-3 rounded-md px-2 py-2.5 transition-colors hover:bg-accent/45"
                >
                  <button
                    type="button"
                    disabled={busy || rowDeleting}
                    onClick={() => navigateGame(game.id)}
                    className="group/save flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-0.5 rounded-sm text-start transition-colors hover:text-primary disabled:pointer-events-none disabled:opacity-50"
                  >
                    <span className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="truncate text-sm font-medium text-foreground transition-colors group-hover/save:text-primary">
                        {game.title || formattedTime}
                      </span>
                      {removedWorld ? (
                        <Badge variant="warning" className="covel-tabular shrink-0 text-[10px]">
                          {game.world}
                        </Badge>
                      ) : null}
                      {forkedFrom && forkSource ? (
                        <Badge
                          data-slot="fork-lineage"
                          variant="outline"
                          className="covel-tabular max-w-full truncate text-[10px]"
                        >
                          <GitFork className="size-2.5 shrink-0" aria-hidden="true" />
                          <span className="truncate">
                            {t("forked_from", { names: forkSource, count: forkedFrom.step })}
                          </span>
                        </Badge>
                      ) : null}
                    </span>
                    <span className="covel-tabular w-full truncate text-xs text-muted-foreground">
                      {game.title ? `${formattedTime} \u00b7 ${game.id}` : game.id}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-1">
                    <Button variant="ghost" size="sm" disabled={busy || rowDeleting} onClick={() => navigateGame(game.id)}>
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
                </div>
              );
            })}
          </nav>
        </>
      ) : null}
    </section>
  );
}
