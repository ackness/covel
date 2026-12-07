import { Zap } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge.js";
import type * as api from "@/services/api.js";
import type { UseRuntimeBindingsResult } from "@/hooks/use-runtime-bindings.js";
import { resolveI18n } from "@/lib/catalog/helpers.js";
import { RuntimeFeatureBadges } from "../runtime-feature-badges.js";

interface ExecutionFlowPreviewProps {
  flowData: api.PluginFlowResponse | null;
  selectedFlowSteps: api.PluginFlowStep[];
  bindingState: UseRuntimeBindingsResult;
}

export function ExecutionFlowPreview({
  flowData,
  selectedFlowSteps,
  bindingState,
}: ExecutionFlowPreviewProps) {
  const { t, i18n } = useTranslation();

  if (selectedFlowSteps.length === 0) return null;

  return (
    <div className="space-y-2.5 border-t border-dashed border-(--rule-color) pt-4">
      <div className="space-y-0.5">
        <h4 className="text-xs font-semibold text-muted-foreground uppercase tracking-widest flex items-center gap-1.5">
          <Zap className="w-3 h-3" />
          {t("session.executionFlow", "Turn steps")}
        </h4>
        <p
          className="text-xs text-muted-foreground/70 leading-snug"
          title={t(
            "session.executionFlowTitle",
            "This is a stage preview. Consult the turn trace for actual execution.",
          )}
        >
          {t(
            "session.executionFlowHint",
            "Steps grouped by stage. Dependencies determine the order within a stage; independent steps may run in parallel.",
          )}
        </p>
      </div>
      <div className="space-y-1">
        {(flowData?.segments ?? []).map((segment) => {
          // Group by stage segment (segmentId), not priority range.
          const stepsInSegment = selectedFlowSteps
            .filter((step) => step.segmentId === segment.id)
            .sort((a, b) => a.runtimeId.localeCompare(b.runtimeId));
          if (stepsInSegment.length === 0) return null;
          return (
            <div key={segment.id}>
              <div className="text-xs text-muted-foreground/70 uppercase tracking-widest mb-0.5">
                {resolveI18n(segment.labelText, i18n.language) || segment.label}
              </div>
              <div className="flex flex-wrap gap-1">
                {stepsInSegment.map((step) => {
                  const bindingEntry = bindingState.entries.find(
                    (entry) =>
                      entry.qualifiedId === step.runtimeId ||
                      entry.qualifiedId === step.pluginId,
                  );
                  return (
                    <div
                      key={step.runtimeId}
                      className="inline-flex items-center gap-1.5 rounded-(--radius-control) border border-(--rule-color) bg-(--surface-inset)/55 px-2.5 py-1 text-xs"
                      title={`${step.runtimeId} — ${step.trigger.type}`}
                    >
                      <span className="max-w-30 truncate font-medium">
                        {step.label}
                      </span>
                      <RuntimeFeatureBadges runtime={step} />
                      {bindingEntry?.slotName && (
                        <Badge
                          variant="outline"
                          className="h-4.5 px-1.5 py-0 text-[10px] leading-none"
                        >
                          {bindingEntry.slotName}
                        </Badge>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
