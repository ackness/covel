import { BookOpen, Download, Trash2, Upload } from "lucide-react";
import type { Start } from "@/api/client.ts";
import { EmptyState, PanelSection, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { useDeleteGame } from "@/hooks/use-delete-game.tsx";
import { downloadBrowserSave, isLiveOnServer } from "@/lib/headless.ts";
import { useApp } from "@/state/app.tsx";

export type SavedGameItem = Start["games"][number];

export function SavesSection({
  games,
  knownWorlds,
  publicMode,
  restoring,
  restoreError,
  onOpenRestore,
}: {
  games: SavedGameItem[];
  knownWorlds: Set<string>;
  publicMode: boolean;
  restoring: boolean;
  restoreError: string | null;
  onOpenRestore: () => void;
}) {
  const { language, navigateGame, t } = useApp();
  const deleteGame = useDeleteGame();
  const when = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });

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
        <Button variant="outline" size="sm" loading={restoring} onClick={onOpenRestore}>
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
              const downloadHref = `/games/${encodeURIComponent(game.id)}/save`;
              return (
                <SurfaceCard
                  key={game.id}
                  data-game-id={game.id}
                  className="flex items-center justify-between gap-3 py-3"
                >
                  <button
                    type="button"
                    onClick={() => navigateGame(game.id)}
                    className="flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-0.5 text-start"
                  >
                    <span className="flex w-full items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {game.title || formattedTime}
                      </span>
                      {removedWorld ? (
                        <Badge variant="outline" className="covel-tabular shrink-0 text-[10px]">
                          {game.world}
                        </Badge>
                      ) : null}
                    </span>
                    <span className="covel-tabular w-full truncate text-xs text-muted-foreground">
                      {game.title ? `${formattedTime} - ${game.id}` : game.id}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-1">
                    <Button variant="secondary" size="sm" onClick={() => navigateGame(game.id)}>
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
                      aria-label={t("delete")}
                      onClick={() => void deleteGame(game.id)}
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
