import { Download } from "lucide-react";
import { useTranslation } from "react-i18next";
import * as api from "@/services/api.js";
import { DimensionImportButton } from "./dimension-import-button.js";

interface DimensionActionsProps {
  worldId: string;
  enabled: boolean;
}

export function DimensionActions({ worldId, enabled }: DimensionActionsProps) {
  const { t } = useTranslation();

  if (!enabled) return null;

  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      <a
        href={api.exportDimensionsUrl(worldId)}
        download
        className="inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-(--radius-control) border bg-background px-2.5 text-xs font-medium whitespace-nowrap shadow-xs transition-all outline-none hover:bg-accent hover:text-accent-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:border-input dark:bg-input/30 dark:hover:bg-input/50 dark:hover:text-foreground"
      >
        <Download className="h-3 w-3 shrink-0" aria-hidden />
        {t("session.exportDimensions")}
      </a>
      <DimensionImportButton worldId={worldId} />
    </div>
  );
}
