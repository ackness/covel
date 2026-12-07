import { PluginModelNotice } from "../plugin-model-notice.js";
import { Cpu, Wrench } from "lucide-react";
import { useTranslation } from "react-i18next";
import { pluginTagLabel } from "@/lib/session-plugin-selection.js";
import { pluginHasTextIn } from "@covel/shared";
import { Badge } from "@/components/ui/badge.js";
import { text } from "@/components/world/editor-helpers.js";
import { RuntimeStageBadges } from "../runtime-stage-badges.js";
import type { ResolvedSlot } from "@/hooks/use-slot-config.js";
import {
  effectiveSlotModel,
  formatSlotBindingLabel,
} from "@/hooks/use-slot-config.js";
import { resolveTextRuntimeSlot } from "./model-slot-helpers.js";
import type { UseRuntimeBindingsResult } from "@/hooks/use-runtime-bindings.js";
import {
  recommendationReason,
  type PluginPack,
} from "@/lib/session-plugin-selection.js";
import { ProviderSlotSetting } from "./provider-slot-setting.js";
import { pluginPackageInfo } from "@/lib/package-info.js";
import { PackageCredits } from "@/components/shared/package-credits.js";
import { PluginLoadWarnings } from "@/components/shared/plugin-load-warnings.js";
import type * as api from "@/services/api.js";
import { RuntimeCollectionFeatureBadges } from "../runtime-feature-badges.js";
import { FunctionRuntimeModels } from "../function-runtime-models.js";

export interface PluginPackageRowProps {
  worldPluginSettings?: import("@covel/shared").WorldPluginSettings;
  pkg: api.PluginSummary;
  pluginPlan: api.WorldPluginPlan | null;
  activePluginPack: PluginPack | null;
  selectedPluginIdSet: ReadonlySet<string>;
  corePluginIds: ReadonlySet<string>;
  lockedPluginIds: ReadonlySet<string>;
  bindingState: UseRuntimeBindingsResult;
  resolvedSlots: ResolvedSlot[];
  isMissingDeclaredSlot: (slotId: string) => boolean;
  onTogglePlugin: (name: string) => void;
  /** Opens this plugin's page in Settings. */
  onOpenPluginSettings: (pluginId: string) => void;
  /** Developer mode shows the per-step model choices of this game. */
  developerMode?: boolean;
}

export function PluginPackageRow({
  worldPluginSettings,
  pkg,
  pluginPlan,
  activePluginPack,
  selectedPluginIdSet,
  lockedPluginIds,
  bindingState,
  resolvedSlots,
  isMissingDeclaredSlot,
  onTogglePlugin,
  onOpenPluginSettings,
  developerMode = false,
}: PluginPackageRowProps) {
  const { t, i18n } = useTranslation();
  const displayName = text(pkg.displayName) || pkg.id;
  const description = text(pkg.description);
  const isSelected = selectedPluginIdSet.has(pkg.id);
  const isLocked = lockedPluginIds.has(pkg.id);
  const isCore = pkg.kind === "core";
  const reason = recommendationReason(pkg, pluginPlan, activePluginPack, {
    locale: i18n.language,
    requiredByWorld: t(
      "session.recommendationReasons.requiredByWorld",
      "Required by world",
    ),
    requestedByWorld: t(
      "session.recommendationReasons.requestedByWorld",
      "World default",
    ),
    packOptional: t(
      "session.recommendationReasons.packOptional",
      "Optional in this mode",
    ),
  });
  const runtimes = pkg.runtimes ?? [];
  const tools = pkg.tools ?? [];
  const pluginBindings = bindingState.entries.filter(
    (entry) => entry.pluginId === pkg.id,
  );
  const textSlots = resolvedSlots.filter(
    (slot) => slot.tag === "text" && slot.isAvailable !== false,
  );
  const providerSlotSettings = pkg.userSettings.filter(
    (setting) => setting.type === "slot",
  );

  return (
    <div
      data-plugin-id={pkg.id}
      className={`prep-plugin-row h-full rounded-(--radius-card) border px-3.5 py-3 transition-colors ${
        isSelected
          ? "border-(--accent-primary)/42 bg-(--accent-primary)/7"
          : "border-(--rule-color) bg-(--surface-inset)/35"
      }`}
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          role="switch"
          aria-label={displayName}
          aria-checked={isSelected}
          disabled={isLocked}
          title={isLocked ? t("plugin.locked") : undefined}
          className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border-2 border-transparent transition-colors after:absolute after:-inset-2.5 after:content-[''] ${
            isSelected ? "bg-primary" : "bg-input"
          } ${isLocked ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}`}
          onClick={() => !isLocked && onTogglePlugin(pkg.id)}
        >
          <span
            className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition ${
              isSelected ? "translate-x-4" : "translate-x-0"
            }`}
          />
        </button>

        <span
          className="min-w-0 flex-1 truncate text-sm font-medium"
          title={displayName}
        >
          {displayName}
        </span>
        {isCore && (
          <span
            title={t("plugin.defaultEnabledHint")}
            className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground"
          >
            {t("plugin.defaultEnabled")}
          </span>
        )}
        {tools.length > 0 && (
          <span className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground">
            <Wrench className="w-2.5 h-2.5" />
            {tools.length}
          </span>
        )}
      </div>
      {description && (
        <p className="text-xs text-muted-foreground mt-1.5 ml-11 line-clamp-2">
          {description}
        </p>
      )}
      {runtimes.length > 0 && (
        <div className="mt-2 ml-11 flex flex-wrap items-center gap-1.5">
          <RuntimeStageBadges
            runtimes={runtimes}
            badgeClassName="h-5 shrink-0 rounded-(--radius-sm) border-(--rule-color) bg-(--surface-inset)/65 px-1.5 text-[10.5px] font-medium leading-none text-muted-foreground"
          />
          <RuntimeCollectionFeatureBadges runtimes={runtimes} />
        </div>
      )}
      {pkg.executionMode === "declarative" && (
        <p className="mt-1.5 ml-11 text-xs text-muted-foreground">
          {t("plugin.declarative")}
        </p>
      )}
      <PluginModelNotice
        runtimes={pkg.runtimes}
        className="mt-1.5 ml-11 text-xs text-muted-foreground"
      />
      <PluginLoadWarnings diagnostics={pkg} />
      <PackageCredits
        info={pluginPackageInfo(pkg)}
        packageName={displayName}
        compact
        className="mt-1.5 ml-11"
      />
      <div className="mt-1.5 ml-11 flex flex-wrap gap-1">
        {reason && (
          <Badge variant="secondary" className="h-5 px-1.5 py-0 text-[11px]">
            {reason}
          </Badge>
        )}
        {/* Every tag: the written ones come first and would push the
            derived ones (model calls, panels) out of a shorter list. */}
        {(pkg.tags ?? []).map((tag) => (
          <Badge
            key={tag}
            variant="outline"
            className="h-5 px-1.5 py-0 text-[11px] text-muted-foreground"
          >
            {pluginTagLabel(tag, t)}
          </Badge>
        ))}
        {!pluginHasTextIn(pkg.languages, i18n.language) && (
          <Badge
            variant="outline"
            className="h-5 px-1.5 py-0 text-[11px] text-muted-foreground"
            title={t(
              "plugin.untranslatedHint",
              "This plugin has no text in your language. Its panels show English.",
            )}
          >
            {t("plugin.untranslated", "Not translated")}
          </Badge>
        )}
      </div>
      {isSelected &&
        providerSlotSettings.map((setting) => (
          <ProviderSlotSetting
            key={setting.key}
            pluginId={pkg.id}
            setting={setting}
            worldDefault={worldPluginSettings?.[pkg.id]?.[setting.key]}
            isMissingDeclaredSlot={isMissingDeclaredSlot}
            onOpenSettings={() => onOpenPluginSettings(pkg.id)}
          />
        ))}
      {isSelected && developerMode && pluginBindings.length > 0 && (
        <div className="mt-2.5 ml-11 space-y-2">
          {pluginBindings.map((binding) => {
            const declared = binding.defaultSlot;
            // A declared slot that is not set up runs on the first text slot.
            const runtimeDefault = resolveTextRuntimeSlot(
              resolvedSlots,
              declared,
            );
            const configuredDefault = runtimeDefault?.slot ?? null;
            const effectiveName = binding.slotName || declared;
            const selectedSlot = binding.slotName
              ? textSlots.find((slot) => slot.slotId === binding.slotName)
              : configuredDefault;
            const usesFallback =
              !binding.slotName && runtimeDefault?.fallback === true;
            const missingOverride =
              binding.slotName &&
              !textSlots.some((slot) => slot.slotId === binding.slotName);
            return (
              <label
                key={binding.qualifiedId}
                className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground"
              >
                <Cpu className="h-3 w-3 shrink-0" aria-hidden />
                <span className="break-all font-mono">
                  {binding.qualifiedId}
                </span>
                <Badge
                  variant={selectedSlot ? "outline" : "destructive"}
                  className="max-w-full break-all whitespace-normal text-xs"
                  role={selectedSlot ? undefined : "status"}
                >
                  {selectedSlot
                    ? usesFallback
                      ? t("plugin.runtimeModelFallback", {
                          slot: declared,
                          model: formatSlotBindingLabel(selectedSlot),
                        })
                      : formatSlotBindingLabel(selectedSlot)
                    : t("plugin.runtimeModelMissing", { slot: effectiveName })}
                </Badge>
                <select
                  aria-label={`${t("plugin.modelBinding")} · ${binding.qualifiedId}`}
                  value={binding.slotName}
                  onChange={(event) =>
                    bindingState.setBinding(
                      binding.qualifiedId,
                      event.target.value,
                    )
                  }
                  className="ml-auto w-full min-w-0 max-w-full rounded-(--radius-control) border border-border bg-background px-2 py-1 text-xs sm:max-w-70"
                >
                  <option value="">
                    {effectiveSlotModel(configuredDefault)
                      ? t("plugin.runtimeDefaultSummaryWithModel", {
                          slot: declared,
                          model: effectiveSlotModel(configuredDefault),
                        })
                      : t("plugin.useRuntimeDefault", { slot: declared })}
                  </option>
                  {missingOverride && (
                    <option value={binding.slotName}>
                      {t("plugin.runtimeModelMissing", {
                        slot: binding.slotName,
                      })}
                    </option>
                  )}
                  {textSlots.map((slot) => (
                    <option key={slot.slotId} value={slot.slotId}>
                      {formatSlotBindingLabel(slot)}
                    </option>
                  ))}
                </select>
              </label>
            );
          })}
        </div>
      )}
      {isSelected && (
        <FunctionRuntimeModels
          runtimes={runtimes}
          resolvedSlots={resolvedSlots}
          className="mt-2.5 ml-11 space-y-2"
        />
      )}
    </div>
  );
}
