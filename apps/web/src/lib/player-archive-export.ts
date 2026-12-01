import { downloadJson } from "@/lib/download-json.js";
import type { TFunction } from "i18next";
import { requestConfirm } from "@/lib/confirm-channel.js";
import { emitToast } from "@/lib/toast-channel.js";
import { getDataService } from "@/services/data-service.js";

const exporting = new Set<string>();

export async function exportPlayerArchive(
  t: TFunction,
  sessionId: string,
): Promise<void> {
  if (exporting.has(sessionId)) return;
  exporting.add(sessionId);
  try {
    const confirmed = await requestConfirm({
      title: t("session.menuExport"),
      message: t("session.exportWarning"),
      confirmLabel: t("session.exportDownload"),
      cancelLabel: t("common.cancel"),
    });
    if (!confirmed) return;

    const archive = await getDataService().getPlayerArchive(sessionId);
    downloadJson("covel-archive.json", JSON.stringify(archive, null, 2) + "\n");
    emitToast("success", t("session.exportSuccess"));
  } catch {
    emitToast("error", t("session.exportFailed"));
  } finally {
    exporting.delete(sessionId);
  }
}
