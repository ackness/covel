import { Download } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button.js";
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
      <a href={api.exportDimensionsUrl(worldId)} download>
        <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs">
          <Download className="h-3 w-3" aria-hidden />
          {t("session.exportDimensions")}
        </Button>
      </a>
      <DimensionImportButton worldId={worldId} />
    </div>
  );
}
