import { useCallback } from "react";
import { isLiveOnServer, readBrowserSave } from "@/lib/headless.ts";
import { downloadBlob, formatDateTime } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

/** Downloads the live server save when expected online, falling back to the local browser backup with timestamp or error toast. */
export function useDownloadSave() {
  const { info, gameId, language, t } = useApp();
  const { toast } = useToast();

  return useCallback(async (id: string) => {
    const publicMode = Boolean(info?.publicMode);
    if (!publicMode || id === gameId || isLiveOnServer(id)) {
      try {
        const res = await fetch(`/games/${encodeURIComponent(id)}/save`);
        if (res.ok) {
          downloadBlob(await res.blob(), `${id}.json`);
          toast(t("save_warning"));
          return;
        }
      } catch {
        // Offline or evicted on server: fall back to browser IndexedDB snapshot below.
      }
    }
    const local = publicMode ? await readBrowserSave(id) : null;
    if (local) {
      downloadBlob(new Blob([JSON.stringify(local.save)], { type: "application/json" }), `${id}.json`);
      const rawTime = local.time || local.updatedAt;
      const stamp = rawTime ? formatDateTime(rawTime, language) : "";
      toast({
        title: t("data_backup_at"),
        description: [stamp, t("save_warning")].filter(Boolean).join(" "),
        variant: "warning",
        durationMs: 6500,
      });
      return;
    }
    toast({
      title: t("save_failed"),
      description: t("unavailable"),
      variant: "destructive",
      durationMs: 6500,
    });
  }, [info?.publicMode, gameId, language, t, toast]);
}
