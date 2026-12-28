import { Download, Pencil, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { postApi, statusOf, type Start } from "@/api/client.ts";
import { PanelSection, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { useDeleteGame } from "@/hooks/use-delete-game.tsx";
import { downloadBrowserSave, isLiveOnServer, renameBrowserSave, subscribeBrowserSaves } from "@/lib/headless.ts";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

type GameRow = Start["games"][number];

export function SavesPanel({
  gameId,
  onBeforeSwitch,
  onCloseSheet,
  onDirtyChange,
}: {
  gameId: string;
  onBeforeSwitch?: () => Promise<boolean>;
  onCloseSheet: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { info, language, activeWorld, refreshStart, navigateGame, t } = useApp();
  const deleteGame = useDeleteGame();
  const { toast } = useToast();

  const [localGames, setLocalGames] = useState<GameRow[] | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameErr, setRenameErr] = useState("");

  useEffect(() => {
    onDirtyChange?.(renamingId !== null);
    return () => onDirtyChange?.(false);
  }, [renamingId, onDirtyChange]);

  useEffect(() => {
    setLocalGames(null);
  }, [info?.games]);

  useEffect(() => {
    if (!info?.publicMode) return;
    const ac = new AbortController();
    subscribeBrowserSaves((msg) => {
      setLocalGames((prev) => {
        const list = [...(prev ?? info.games)];
        if (msg.type === "deleted") return list.filter((g) => !msg.ids.includes(g.id));
        if (msg.type === "renamed") {
          return list.map((g) =>
            g.id === msg.id ? { ...g, ...(msg.title ? { title: msg.title } : { title: undefined }) } : g,
          );
        }
        if (msg.type === "remapped") {
          return list.map((g) => (g.id === msg.oldId ? { ...g, id: msg.newId } : g));
        }
        return list;
      });
    }, ac.signal);
    return () => ac.abort();
  }, [info?.publicMode, info?.games]);

  const when = useMemo(
    () => new Intl.DateTimeFormat(language, { dateStyle: "short", timeStyle: "short" }),
    [language],
  );

  if (!info) return null;

  const knownWorlds = new Set(info.worlds.map((w) => w.id));
  const sourceGames = localGames ?? info.games;
  // Show saves for this world PLUS any saves belonging to removed/unknown worlds (or null world) and the active save.
  const visibleGames = sourceGames.filter(
    (g) => g.id === gameId || g.world === null || g.world === activeWorld?.id || !knownWorlds.has(g.world),
  );

  const submitRename = async (row: GameRow) => {
    setRenameBusy(true);
    setRenameErr("");
    const nextTitle = renameDraft.trim();
    if (info.publicMode) {
      const out = await renameBrowserSave(row.id, nextTitle, async (targetId, title) => {
        const res = await postApi<null>(`/games/${encodeURIComponent(targetId)}/rename`, { title });
        return res && !res.ok ? { ok: false, code: res.error.code, status: statusOf(res) } : { ok: true };
      });
      setRenameBusy(false);
      if (!out.ok) {
        setRenameErr(t(out.code));
        return;
      }
    } else {
      const res = await postApi<null>(`/games/${encodeURIComponent(row.id)}/rename`, { title: nextTitle });
      setRenameBusy(false);
      if (res && !res.ok) {
        setRenameErr(t(res.error.code));
        return;
      }
    }
    setRenamingId(null);
    await refreshStart();
    toast({ title: t("saved"), variant: "success", durationMs: 2200 });
  };

  return (
    <PanelSection title={t("saves")}>
      <div className="space-y-2">
        {visibleGames.map((g) => {
          const isCurrent = g.id === gameId;
          const isRenaming = renamingId === g.id;
          const label = g.title || g.id;
          const formattedTime = (() => {
            const d = new Date(g.time);
            return Number.isNaN(d.getTime()) ? g.time : when.format(d);
          })();
          const removedWorld = Boolean(g.world && !knownWorlds.has(g.world));

          return (
            <SurfaceCard
              key={g.id}
              level={isCurrent ? "raised" : "surface"}
              className={cn("space-y-2 py-2.5", isCurrent && "border-primary/60")}
            >
              {isRenaming ? (
                <form
                  className="space-y-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitRename(g);
                  }}
                >
                  <Input
                    value={renameDraft}
                    maxLength={120}
                    placeholder={g.id}
                    aria-label={t("save_name")}
                    autoFocus
                    onChange={(e) => setRenameDraft(e.target.value)}
                  />
                  {renameErr ? <Alert variant="destructive">{renameErr}</Alert> : null}
                  <div className="flex items-center justify-end gap-1.5">
                    <Button variant="secondary" size="xs" disabled={renameBusy} onClick={() => setRenamingId(null)}>
                      {t("cancel")}
                    </Button>
                    <Button type="submit" variant="primary" size="xs" loading={renameBusy}>
                      {t("save")}
                    </Button>
                  </div>
                </form>
              ) : (
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isCurrent ? (
                        <strong className="truncate text-sm font-medium text-foreground">{label}</strong>
                      ) : (
                        <button
                          type="button"
                          onClick={async () => {
                            if (onBeforeSwitch && !(await onBeforeSwitch())) return;
                            onCloseSheet();
                            navigateGame(g.id);
                          }}
                          className="cursor-pointer truncate text-start text-sm font-medium text-primary hover:underline"
                        >
                          {label}
                        </button>
                      )}
                      {isCurrent ? <StatusBadge tone="active">{t("current")}</StatusBadge> : null}
                      {removedWorld ? <StatusBadge tone="warning">{g.world}</StatusBadge> : null}
                    </div>
                    <p className="covel-tabular truncate text-xs text-muted-foreground">
                      {`${formattedTime}${g.title ? ` - ${g.id}` : ""}`}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <IconButton asChild variant="ghost" size="icon-sm" aria-label={t("download")}>
                      <a
                        href={`/games/${encodeURIComponent(g.id)}/save`}
                        download={`${g.id}.json`}
                        onClick={(e) => {
                          if (info.publicMode && !isLiveOnServer(g.id)) {
                            e.preventDefault();
                            void downloadBrowserSave(g.id);
                          }
                        }}
                      >
                        <Download aria-hidden="true" />
                      </a>
                    </IconButton>
                    <IconButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("rename")}
                      onClick={() => {
                        setRenamingId(g.id);
                        setRenameDraft(g.title ?? "");
                        setRenameErr("");
                      }}
                    >
                      <Pencil aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("delete")}
                      onClick={() => void deleteGame(g.id)}
                    >
                      <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>
              )}
            </SurfaceCard>
          );
        })}
      </div>
    </PanelSection>
  );
}
