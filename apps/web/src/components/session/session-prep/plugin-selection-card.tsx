import { useRef, type ReactNode } from "react";
import { ChevronUp, Puzzle, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge.js";
import { Card, CardContent } from "@/components/ui/card.js";
import type { ResolvedSlot } from "@/hooks/use-slot-config.js";
import type { UseRuntimeBindingsResult } from "@/hooks/use-runtime-bindings.js";
import {
  textValue,
  type PluginGroup,
  type PluginPack,
} from "@/lib/session-plugin-selection.js";
import type * as api from "@/services/api.js";
import { CollapsibleCardHeader } from "./collapsible-card-header.js";
import { ExecutionFlowPreview } from "./execution-flow-preview.js";
import { PluginFilterBar, PluginSearchInput } from "./plugin-filter-bar.js";
import { PluginPackageRow } from "./plugin-package-row.js";
import { WorldDataPreflightPanel } from "./world-data-preflight-panel.js";
import type { PrepSectionStatus } from "./types.js";

interface PluginSelectionCardProps {
  worldPluginSettings?: import("@covel/shared").WorldPluginSettings;
  pluginPlan: api.WorldPluginPlan | null;
  pluginPlanLoading: boolean;
  plugins: api.PluginSummary[];
  enabledPluginIds: string[];
  selectedPluginIdSet: ReadonlySet<string>;
  enabledPluginSummaries: api.PluginSummary[];
  expanded: boolean;
  onToggleExpanded: () => void;
  pluginPacks: readonly PluginPack[];
  activePluginPack: PluginPack | null;
  activePluginTags: ReadonlySet<string>;
  availablePluginTags: string[];
  pluginSearch: string;
  onPluginSearchChange: (value: string) => void;
  onTogglePluginTag: (tag: string) => void;
  onClearPluginFilters?: () => void;
  onApplyPack: (packId: string) => void;
  onResetToMinimal: () => void;
  pluginGroups: PluginGroup[];
  corePluginIds: ReadonlySet<string>;
  lockedPluginIds: ReadonlySet<string>;
  bindingState: UseRuntimeBindingsResult;
  resolvedSlots: ResolvedSlot[];
  isMissingDeclaredSlot: (slotId: string) => boolean;
  onTogglePlugin: (name: string) => void;
  onOpenPluginSettings: (pluginId: string) => void;
  developerMode?: boolean;
  worldDataPreflight: api.WorldDataPreflightResponse | null;
  worldDataPreflightStatus: PrepSectionStatus;
  worldDataPreflightError: string | null;
  onRetryWorldDataPreflight: () => void;
  worldStateActions?: ReactNode;
  flowData: api.PluginFlowResponse | null;
  selectedFlowSteps: api.PluginFlowStep[];
}

function PluginPackSelector({
  pluginPacks,
  activePluginPack,
  onApplyPack,
}: {
  pluginPacks: readonly PluginPack[];
  activePluginPack: PluginPack | null;
  onApplyPack: (packId: string) => void;
}) {
  const { i18n, t } = useTranslation();

  if (pluginPacks.length === 0) return null;

  return (
    <div className="grid grid-cols-1 gap-2.5 @xl:grid-cols-2 @4xl:grid-cols-3">
      {pluginPacks.map((pack) => {
        const isActive = activePluginPack?.id === pack.id;
        const descriptionText = pack.description
          ? textValue(pack.description, i18n.language)
          : "";
        const reasonText = pack.reason
          ? textValue(pack.reason, i18n.language)
          : pack.source === "world" && pack.tags.length > 0
            ? t("session.worldSelectionTags", {
                tags: pack.tags.join(", "),
              })
            : "";
        const fullTitle =
          [descriptionText, reasonText].filter(Boolean).join("\n") || undefined;
        return (
          <button
            key={pack.id}
            type="button"
            className={`flex h-full flex-col items-stretch justify-start rounded-(--radius-card) border px-3.5 py-3 text-left transition-colors ${
              isActive
                ? "border-(--accent-primary)/55 bg-(--accent-primary)/10 ring-1 ring-inset ring-(--accent-primary)/16"
                : "border-(--rule-color) bg-(--surface-inset)/45 hover:border-(--rule-strong-color) hover:bg-(--surface-inset)/70"
            }`}
            title={fullTitle}
            aria-pressed={isActive}
            onClick={() => onApplyPack(pack.id)}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-[13.5px] font-semibold leading-snug text-foreground">
                {textValue(pack.label, i18n.language) || pack.id}
              </span>
              <span
                className={`inline-flex shrink-0 items-center rounded-(--radius-sm) border px-2 py-0.5 text-[11px] font-medium tabular-nums leading-none ${
                  isActive
                    ? "border-(--accent-primary)/32 bg-(--accent-primary)/15 text-(--accent-primary)"
                    : "border-(--rule-color) bg-(--surface-inset)/75 text-muted-foreground"
                }`}
              >
                {pack.requested.length}
              </span>
            </div>
            {descriptionText && (
              <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-foreground/78">
                {descriptionText}
              </p>
            )}
            {reasonText && (
              <p className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed text-muted-foreground">
                {reasonText}
              </p>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function PluginSelectionCard({
  worldPluginSettings,
  pluginPlan,
  pluginPlanLoading,
  plugins,
  enabledPluginIds,
  selectedPluginIdSet,
  enabledPluginSummaries,
  expanded,
  onToggleExpanded,
  pluginPacks,
  activePluginPack,
  activePluginTags,
  availablePluginTags,
  pluginSearch,
  onPluginSearchChange,
  onTogglePluginTag,
  onClearPluginFilters,
  onApplyPack,
  onResetToMinimal,
  pluginGroups,
  corePluginIds,
  lockedPluginIds,
  bindingState,
  resolvedSlots,
  isMissingDeclaredSlot,
  onTogglePlugin,
  onOpenPluginSettings,
  developerMode,
  worldDataPreflight,
  worldDataPreflightStatus,
  worldDataPreflightError,
  onRetryWorldDataPreflight,
  worldStateActions,
  flowData,
  selectedFlowSteps,
}: PluginSelectionCardProps) {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);

  const totalRuntimes = enabledPluginSummaries.reduce(
    (sum, pkg) => sum + (pkg.runtimes?.length ?? 0),
    0,
  );
  const visiblePluginCount = pluginGroups.reduce(
    (sum, group) => sum + group.plugins.length,
    0,
  );
  const hasFilters =
    pluginSearch.trim().length > 0 || activePluginTags.size > 0;

  const handleClearFilters = () => {
    if (onClearPluginFilters) {
      onClearPluginFilters();
      return;
    }
    onPluginSearchChange("");
    for (const tag of activePluginTags) onTogglePluginTag(tag);
  };

  const handleSearchChange = (value: string) => {
    onPluginSearchChange(value);
    if (
      value.trim().length > 0 &&
      detailsRef.current &&
      !detailsRef.current.open
    ) {
      detailsRef.current.open = true;
    }
  };

  const handleToggleCard = () => {
    const collapsing = expanded;
    onToggleExpanded();
    if (collapsing) {
      requestAnimationFrame(() => {
        cardRef.current?.scrollIntoView?.({ block: "nearest" });
      });
    }
  };

  const handleCollapseDetails = () => {
    const details = detailsRef.current;
    if (!details) return;
    details.open = false;
    requestAnimationFrame(() => {
      details.scrollIntoView?.({ block: "nearest" });
    });
  };

  return (
    <Card ref={cardRef} className="ui-prep-card">
      <div
        className={
          expanded
            ? "prep-sticky-header sticky top-0 z-20 rounded-t-(--radius-card) border-b border-(--rule-color)"
            : undefined
        }
      >
        <CollapsibleCardHeader
          expanded={expanded}
          onToggle={handleToggleCard}
          contentId="plugin-selection-card-content"
          summary={t("session.pluginsSelectionSummary", {
            selectedCount: enabledPluginIds.length,
            pluginCount: plugins.length,
            runtimeCount: totalRuntimes,
          })}
          className={expanded ? "pb-2.5" : undefined}
        >
          <Puzzle className="h-4 w-4 text-(--accent-primary)" aria-hidden />
          {t("session.plugins", "Loaded Plugins")}
          <Badge
            variant="outline"
            className="ml-0.5 border-(--rule-color) bg-(--surface-inset)/65 px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground"
          >
            {enabledPluginIds.length}/{plugins.length}
          </Badge>
        </CollapsibleCardHeader>

        {expanded && plugins.length > 0 && (
          <div className="flex flex-wrap items-center gap-2.5 px-4 pb-3.5 sm:px-5">
            <PluginSearchInput
              pluginSearch={pluginSearch}
              onPluginSearchChange={handleSearchChange}
              className="w-full sm:max-w-sm"
            />
            {hasFilters && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="tabular-nums">
                  {t("session.showingPluginsCount", {
                    shown: visiblePluginCount,
                    total: plugins.length,
                    defaultValue: "Showing {{shown}} of {{total}} plugins",
                  })}
                </span>
                <button
                  type="button"
                  onClick={handleClearFilters}
                  className="rounded-(--radius-control) border border-(--rule-color) bg-(--surface-inset)/55 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-(--rule-strong-color) hover:bg-(--surface-inset)"
                >
                  {t("session.clearPluginFilters", "Clear search & tags")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {expanded && (
        <CardContent
          id="plugin-selection-card-content"
          className="@container space-y-5 px-4 pb-5 pt-4 sm:px-5"
        >
          <fieldset
            disabled={pluginPlanLoading}
            aria-label={t("session.plugins", "Loaded Plugins")}
            className="min-w-0 space-y-3"
          >
            <PluginPackSelector
              pluginPacks={pluginPacks}
              activePluginPack={activePluginPack}
              onApplyPack={onApplyPack}
            />
            <div className="flex flex-wrap items-center gap-2.5 pt-0.5 text-xs text-muted-foreground">
              <button
                type="button"
                className="rounded-(--radius-control) border border-(--rule-color) bg-(--surface-inset)/55 px-2.5 py-1 font-medium text-foreground transition-colors hover:border-(--rule-strong-color) hover:bg-(--surface-inset)"
                data-testid="plugin-minimal-set"
                onClick={onResetToMinimal}
              >
                {t("session.minimalPluginSet")}
              </button>
              <span>{t("session.minimalPluginSetHint")}</span>
            </div>
            <details
              ref={detailsRef}
              className="space-y-2.5"
              data-testid="advanced-plugin-settings"
              onToggle={(event) => {
                const details = event.currentTarget;
                if (!details.open) {
                  requestAnimationFrame(() => {
                    details.scrollIntoView?.({ block: "nearest" });
                  });
                }
              }}
            >
              <summary className="cursor-pointer py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
                {t("session.advancedPluginSettings")}
              </summary>
              <PluginFilterBar
                showSearch={false}
                availablePluginTags={availablePluginTags}
                activePluginTags={activePluginTags}
                onTogglePluginTag={onTogglePluginTag}
              />

              {pluginGroups.length === 0 ? (
                <div
                  role="status"
                  className="flex flex-col items-center gap-2.5 rounded-(--radius-card) border border-dashed border-(--rule-color) px-4 py-8 text-center"
                >
                  <Search
                    className="h-5 w-5 text-muted-foreground/60"
                    aria-hidden
                  />
                  <p className="text-sm text-muted-foreground">
                    {t("session.searchPluginsEmpty", "No matching plugins")}
                  </p>
                  {hasFilters && (
                    <button
                      type="button"
                      onClick={handleClearFilters}
                      className="rounded-(--radius-control) border border-border bg-muted/20 px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/40"
                    >
                      {t("session.clearPluginFilters", "Clear search & tags")}
                    </button>
                  )}
                </div>
              ) : (
                pluginGroups.map((group) => (
                  <section key={group.id} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-3 pt-2">
                      <h4 className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                        {group.label}
                      </h4>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {group.plugins.length}
                      </span>
                    </div>
                    <div className="grid gap-2.5 @4xl:grid-cols-2">
                      {group.plugins.map((pkg) => (
                        <PluginPackageRow
                          worldPluginSettings={worldPluginSettings}
                          key={pkg.id}
                          pkg={pkg}
                          pluginPlan={pluginPlan}
                          activePluginPack={activePluginPack}
                          selectedPluginIdSet={selectedPluginIdSet}
                          corePluginIds={corePluginIds}
                          lockedPluginIds={lockedPluginIds}
                          bindingState={bindingState}
                          resolvedSlots={resolvedSlots}
                          isMissingDeclaredSlot={isMissingDeclaredSlot}
                          onTogglePlugin={onTogglePlugin}
                          onOpenPluginSettings={onOpenPluginSettings}
                          developerMode={developerMode}
                        />
                      ))}
                    </div>
                  </section>
                ))
              )}

              <ExecutionFlowPreview
                flowData={flowData}
                selectedFlowSteps={selectedFlowSteps}
                bindingState={bindingState}
              />

              {visiblePluginCount > 6 && (
                <div className="flex justify-end pt-2">
                  <button
                    type="button"
                    onClick={handleCollapseDetails}
                    className="inline-flex items-center gap-1.5 rounded-(--radius-control) border border-border bg-muted/20 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
                  >
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden />
                    {t("session.collapsePluginList", "Collapse plugin list")}
                  </button>
                </div>
              )}
            </details>
          </fieldset>

          <WorldDataPreflightPanel
            result={worldDataPreflight}
            status={worldDataPreflightStatus}
            error={worldDataPreflightError}
            onRetry={onRetryWorldDataPreflight}
            actions={worldStateActions}
          />

          {pluginPlanLoading && (
            <p className="text-xs text-muted-foreground">
              {t(
                "session.pluginPlanLoading",
                "Loading the plugin execution plan…",
              )}
            </p>
          )}
        </CardContent>
      )}
    </Card>
  );
}
