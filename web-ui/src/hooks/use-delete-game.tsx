import { useCallback } from "react";
import { postApi, statusOf } from "@/api/client.ts";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useDownloadSave } from "@/hooks/use-download-save.ts";
import { moveActionDrafts } from "@/lib/action-drafts.ts";
import { removeBrowserSave } from "@/lib/headless.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

/** Shared destructive save-deletion flow using Tier 3 ConfirmDialog + Tier 1 Toast feedback. */
export function useDeleteGame() {
  const { info, t, gameId, activeWorld, setLookingAt, refreshStart, navigateHome } = useApp();
  const downloadSave = useDownloadSave();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  return useCallback(async (id: string): Promise<boolean> => {
    if (!info) return false;
    const confirmed = await confirm({
      title: t("delete_game", { names: id }),
      description: t("save_warning"),
      confirmLabel: t("delete"),
      cancelLabel: t("cancel"),
      variant: "destructive",
      extraAction: (
        <Button asChild variant="outline" size="md">
          <a
            href={`/games/${encodeURIComponent(id)}/save`}
            download={`${id}.json`}
            onClick={(e) => {
              e.preventDefault();
              void downloadSave(id, { forceServer: id === gameId });
            }}
          >
            {t("download")}
          </a>
        </Button>
      ),
      onConfirm: async () => {
        if (info.publicMode) {
          const err = await removeBrowserSave(id, async (targetId) => {
            const res = await postApi<null>(`/games/${encodeURIComponent(targetId)}/remove`, null);
            return res && !res.ok ? { ok: false, code: res.error.code, status: statusOf(res) } : { ok: true };
          });
          return err ? t(err) : undefined;
        }
        const res = await postApi<null>(`/games/${encodeURIComponent(id)}/remove`, null);
        if (res && !res.ok) return t(res.error.code);
        return undefined;
      },
    });
    if (!confirmed) return false;
    moveActionDrafts(id);
    if (activeWorld?.id) setLookingAt(activeWorld.id);
    toast({ title: t("removed"), variant: "success" });
    if (gameId === id) {
      navigateHome();
      return true;
    }
    await refreshStart();
    return true;
  }, [info, t, gameId, activeWorld?.id, setLookingAt, downloadSave, confirm, toast, navigateHome, refreshStart]);
}
