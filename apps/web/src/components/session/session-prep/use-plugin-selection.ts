import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { disabledDependents, resolveSessionPlugins } from "@covel/shared";
import {
  collectPluginTags,
  defaultSelectedPluginIds,
  filterPlugins,
  groupPlugins,
  pluginTagLabel,
} from "@/lib/session-plugin-selection.js";
import {
  isAuthorizedPackage,
  isDefaultPackage,
  requiredPluginIdsForWorld,
} from "./plugin-selection-helpers.js";
import * as api from "@/services/api.js";

export interface ToggleSideEffects {
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly turnedOn: readonly string[];
  readonly turnedOff: readonly string[];
}

export interface UsePluginSelectionResult {
  corePluginIds: ReadonlySet<string>;
  lockedPluginIds: ReadonlySet<string>;
  selectedPlugins: ReadonlySet<string>;
  enabledPluginSummaries: api.PluginSummary[];
  enabledPluginIds: string[];
  /** Community plugins awaiting approval, separate from explicit requests. */
  pendingApproval: readonly import("@covel/shared").PluginResolutionRejection[];
  requestedPluginIds: string[];
  excludedPluginIds: string[];
  selectedPluginIdSet: ReadonlySet<string>;
  pluginPlan: api.WorldPluginPlan | null;
  pluginPlanLoading: boolean;
  pluginPlanError: string | null;
  /** World-requested plugins that are not installed on this host. */
  missingPluginIds: string[];
  /** Contracts the world requires that the current selection leaves unprovided. */
  unmetRequirements: readonly import("@covel/shared").UnmetWorldRequirement[];
  /**
   * Selected plugins the session will keep off because something they need
   * is off or missing; the session starts without them.
   */
  dependentsOff: readonly import("@covel/shared").PluginResolutionRejection[];
  pluginPacks: readonly import("@covel/shared").PluginPack[];
  activePluginPack: import("@covel/shared").PluginPack | null;
  pluginSearch: string;
  activePluginTags: ReadonlySet<string>;
  availablePluginTags: string[];
  pluginGroups: ReturnType<typeof groupPlugins>;
  setPluginSearch: (value: string) => void;
  togglePluginTag: (tag: string) => void;
  clearPluginFilters: () => void;
  applyPack: (packId: string) => void;
  /**
   * Back to the smallest set that still tells a story: the narrative plugins
   * (the selected ones, else the core ones) and what they and the world need.
   * Every other core or world-requested plugin is excluded.
   */
  resetToMinimal: () => void;
  togglePlugin: (name: string) => void;
  /**
   * Plugins the last toggle turned on or off besides the one toggled, such
   * as a provider another plugin needs, or one that conflicts with it.
   */
  toggleSideEffects: ToggleSideEffects | null;
  /** Turn several plugins off at once, as a toggle of each would. */
  turnOffPlugins: (ids: readonly string[]) => void;
  retryPluginPlan: () => void;
}

// Stable identity while the plan is loading, so memoized resolutions hold.
const NO_CONTRACTS: readonly string[] = [];

export function usePluginSelection(
  worldId: string,
  plugins: api.PluginSummary[],
  prepareWorldForServer: () => Promise<void>,
): UsePluginSelectionResult {
  const { t } = useTranslation();
  const [pluginPlan, setPluginPlan] = useState<api.WorldPluginPlan | null>(
    null,
  );
  const [pluginPlanLoading, setPluginPlanLoading] = useState(true);
  const [pluginPlanError, setPluginPlanError] = useState<string | null>(null);
  const [pluginPlanRequest, setPluginPlanRequest] = useState(0);

  const retryPluginPlan = useCallback(() => {
    setPluginPlanRequest((request) => request + 1);
  }, []);

  const initializedWorld = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (initializedWorld.current !== worldId) setPluginPlan(null);
    setPluginPlanError(null);
    setPluginPlanLoading(true);
    prepareWorldForServer()
      .then(() =>
        api.getWorldPluginPlan(worldId, {
          silentErrors: true,
        }),
      )
      .then((plan) => {
        if (cancelled) return;
        // Publish defaults and plan together only once per world. A refreshed
        // catalogue or callback must preserve the player's unsaved choices.
        if (initializedWorld.current !== worldId) {
          const initialPack = plan.packs.find(
            (pack) => pack.id === plan.selectedPackId,
          );
          setPackRequestedPlugins(new Set(initialPack?.requested ?? []));
          setWorldRecommendedPlugins(
            new Set([
              ...[...defaultSelectedPluginIds(plan)].filter(
                (id) => !initialPack?.requested.includes(id),
              ),
              ...plan.selection.requestedPluginIds,
            ]),
          );
          setManualSelectedPlugins(new Set());
          setExcludedPlugins(new Set(initialPack?.excluded ?? []));
          setPackExcludedPlugins(new Set(initialPack?.excluded ?? []));
          setActivePluginPackId(plan.selectedPackId ?? null);
          setExplicitOnly(initialPack?.selectionPolicy === "explicit-only");
          initializedWorld.current = worldId;
        }
        setPluginPlan(plan);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setPluginPlanError(
            error instanceof Error ? error.message : String(error),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setPluginPlanLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [worldId, pluginPlanRequest, prepareWorldForServer]);

  const corePluginIds = useMemo(
    () => new Set(plugins.filter(isDefaultPackage).map((plugin) => plugin.id)),
    [plugins],
  );
  const worldRequiredPluginIds = useMemo(
    () => requiredPluginIdsForWorld(pluginPlan),
    [pluginPlan],
  );
  const requiredContracts =
    pluginPlan?.selection.requiredContracts ?? NO_CONTRACTS;
  const requiredDataContracts =
    pluginPlan?.selection.requiredDataContracts ?? NO_CONTRACTS;
  const [worldRecommendedPlugins, setWorldRecommendedPlugins] = useState<
    Set<string>
  >(() => new Set(corePluginIds));
  const [manualSelectedPlugins, setManualSelectedPlugins] = useState<
    Set<string>
  >(() => new Set());
  // Pack ownership survives manual edits that clear the card's highlight.
  const [packRequestedPlugins, setPackRequestedPlugins] = useState<Set<string>>(
    () => new Set(),
  );
  const [explicitOnly, setExplicitOnly] = useState(false);
  const selectedPlugins = useMemo(
    () =>
      explicitOnly
        ? new Set([...manualSelectedPlugins, ...packRequestedPlugins])
        : new Set([
            ...manualSelectedPlugins,
            ...worldRecommendedPlugins,
            ...packRequestedPlugins,
          ]),
    [
      explicitOnly,
      manualSelectedPlugins,
      worldRecommendedPlugins,
      packRequestedPlugins,
    ],
  );
  const [excludedPlugins, setExcludedPlugins] = useState<Set<string>>(
    () => new Set(),
  );
  // The exclusions the active pack added, so the next pack can lift them
  // without lifting the player's own.
  const [packExcludedPlugins, setPackExcludedPlugins] = useState<Set<string>>(
    () => new Set(),
  );
  const candidates = useMemo(
    () =>
      plugins
        .filter((plugin) => plugin.hostState !== "error")
        .map((plugin) => ({
          ...plugin,
          authorized: isAuthorizedPackage(plugin),
        })),
    [plugins],
  );
  const pluginPacks = pluginPlan?.packs ?? [];
  const [activePluginPackId, setActivePluginPackId] = useState<string | null>(
    null,
  );
  const activePluginPack = useMemo(
    () => pluginPacks.find((pack) => pack.id === activePluginPackId) ?? null,
    [pluginPacks, activePluginPackId],
  );
  const selectionPolicy = explicitOnly
    ? ("explicit-only" as const)
    : activePluginPack?.selectionPolicy;
  const effectiveRequested = useMemo(
    () =>
      selectionPolicy === "explicit-only"
        ? [...selectedPlugins]
        : [...selectedPlugins, ...worldRequiredPluginIds],
    [selectionPolicy, selectedPlugins, worldRequiredPluginIds],
  );
  const resolution = useMemo(
    () =>
      resolveSessionPlugins({
        requested: effectiveRequested,
        excluded: [...excludedPlugins],
        plugins: candidates,
        requiredContracts,
        requiredDataContracts,
        selectionPolicy,
      }),
    [
      candidates,
      effectiveRequested,
      excludedPlugins,
      requiredContracts,
      requiredDataContracts,
      selectionPolicy,
    ],
  );
  const enabledPluginIds = resolution.active;
  // The active set when the player last flipped one switch, to tell them what
  // else moved with it. Any other change of the selection clears it.
  const [lastToggle, setLastToggle] = useState<{
    readonly pluginId: string;
    readonly enabled: boolean;
    readonly before: readonly string[];
  } | null>(null);
  const toggleSideEffects = useMemo((): ToggleSideEffects | null => {
    if (!lastToggle) return null;
    const before = new Set(lastToggle.before);
    const after = new Set(enabledPluginIds);
    const moved = (from: ReadonlySet<string>, to: ReadonlySet<string>) =>
      [...from].filter((id) => !to.has(id) && id !== lastToggle.pluginId);
    const turnedOn = moved(after, before);
    const turnedOff = moved(before, after);
    return turnedOn.length > 0 || turnedOff.length > 0
      ? {
          pluginId: lastToggle.pluginId,
          enabled: lastToggle.enabled,
          turnedOn,
          turnedOff,
        }
      : null;
  }, [lastToggle, enabledPluginIds]);
  const pendingApproval = useMemo(
    () =>
      resolution.rejected.filter(
        (item) =>
          item.code === "approval-required" &&
          (selectedPlugins.has(item.pluginId) ||
            (selectionPolicy !== "explicit-only" &&
              (worldRequiredPluginIds.has(item.pluginId) ||
                candidates.some(
                  (candidate) =>
                    candidate.id === item.pluginId &&
                    requiredDataContracts.some((contract) =>
                      candidate.acceptsWorldData?.includes(contract),
                    ),
                )))),
      ),
    [
      resolution,
      selectedPlugins,
      selectionPolicy,
      worldRequiredPluginIds,
      candidates,
      requiredDataContracts,
    ],
  );
  const dependentsOff = useMemo(
    () =>
      disabledDependents(resolution, {
        requested: effectiveRequested,
        plugins: candidates,
      }),
    [resolution, effectiveRequested, candidates],
  );
  const selectedPluginIdSet = useMemo(
    // Keep pending requests checked so they can be deselected and submitted
    // for consent, without counting them as enabled in preflight or summaries.
    () =>
      new Set([
        ...enabledPluginIds,
        ...pendingApproval.map((item) => item.pluginId),
      ]),
    [enabledPluginIds, pendingApproval],
  );
  const lockedPluginIds = useMemo(() => new Set<string>(), []);
  const enabledPluginSummaries = useMemo(
    () => plugins.filter((plugin) => enabledPluginIds.includes(plugin.id)),
    [plugins, enabledPluginIds],
  );
  // Requests this host cannot satisfy. The world policy's always apply; a
  // pack's only while that pack is the active one.
  const missingPluginIds = useMemo(
    () => [
      ...new Set(
        (pluginPlan?.diagnostics ?? [])
          .filter(
            (item) =>
              item.code === "missing-plugin" &&
              (!item.packId || item.packId === activePluginPackId),
          )
          .flatMap((item) => (item.pluginId ? [item.pluginId] : [])),
      ),
    ],
    [pluginPlan, activePluginPackId],
  );
  const [pluginSearch, setPluginSearch] = useState("");
  const [activePluginTags, setActivePluginTags] = useState<Set<string>>(
    () => new Set(),
  );

  const availablePluginTags = useMemo(
    () => collectPluginTags(plugins),
    [plugins],
  );
  const visiblePlugins = useMemo(
    () => filterPlugins(plugins, pluginSearch, activePluginTags),
    [plugins, pluginSearch, activePluginTags],
  );
  const pluginGroups = useMemo(
    () =>
      groupPlugins(visiblePlugins, (tag) =>
        tag === undefined
          ? t("session.pluginGroups.untagged")
          : pluginTagLabel(tag, t),
      ),
    [visiblePlugins, t],
  );

  const togglePluginTag = useCallback((tag: string) => {
    setActivePluginTags((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
  }, []);

  const clearPluginFilters = useCallback(() => {
    setPluginSearch("");
    setActivePluginTags(new Set());
  }, []);

  const applyPack = useCallback(
    (packId: string) => {
      const pack = pluginPacks.find((item) => item.id === packId);
      if (!pack) return;
      setLastToggle(null);
      setActivePluginPackId(pack.id);
      setExplicitOnly(pack.selectionPolicy === "explicit-only");
      setPackRequestedPlugins(new Set(pack.requested));
      const excluded = new Set(excludedPlugins);
      for (const id of packExcludedPlugins) excluded.delete(id);
      const added = (pack.excluded ?? []).filter((id) => !excluded.has(id));
      for (const id of added) excluded.add(id);
      setExcludedPlugins(excluded);
      setPackExcludedPlugins(new Set(added));
    },
    [pluginPacks, excludedPlugins, packExcludedPlugins],
  );

  const resetToMinimal = useCallback(() => {
    setLastToggle(null);
    const tellsStory = (plugin: api.PluginSummary) =>
      plugin.runtimes.some((runtime) => runtime.outputKind === "story");
    const selectedStory = plugins.filter(
      (plugin) => tellsStory(plugin) && selectedPluginIdSet.has(plugin.id),
    );
    const story = (
      selectedStory.length > 0
        ? selectedStory
        : plugins.filter(
            (plugin) => tellsStory(plugin) && plugin.kind === "core",
          )
    ).map((plugin) => plugin.id);
    // Resolve with no core default, so only what the narrative plugins and
    // the world's required contracts pull in stays.
    const minimal = new Set(
      resolveSessionPlugins({
        requested: story,
        plugins: candidates.map((plugin) => ({ ...plugin, kind: "plugin" })),
        requiredContracts,
        requiredDataContracts,
      }).active,
    );
    // The world's defaults stay requested and are turned off the way a pack
    // turns plugins off, so a pack chosen next lifts these exclusions and
    // starts from the same set as on a fresh screen.
    const defaults = defaultSelectedPluginIds(pluginPlan);
    const initialPack = pluginPacks.find(
      (pack) => pack.id === pluginPlan?.selectedPackId,
    );
    const defaultRequests = [...defaults].filter(
      (id) =>
        worldRequiredPluginIds.has(id) || !initialPack?.requested.includes(id),
    );
    const offForMinimal = new Set(
      [
        ...defaults,
        ...plugins
          .filter((plugin) => plugin.kind === "core")
          .map((plugin) => plugin.id),
        ...worldRequiredPluginIds,
      ].filter((id) => !minimal.has(id)),
    );
    setActivePluginPackId(null);
    setExplicitOnly(false);
    setPackRequestedPlugins(new Set(story));
    setPackExcludedPlugins(offForMinimal);
    setWorldRecommendedPlugins(new Set(defaultRequests));
    setManualSelectedPlugins(new Set());
    setExcludedPlugins(new Set(offForMinimal));
  }, [
    plugins,
    candidates,
    pluginPlan,
    pluginPacks,
    selectedPluginIdSet,
    requiredContracts,
    requiredDataContracts,
    worldRequiredPluginIds,
  ]);

  const togglePlugin = useCallback(
    (name: string) => {
      if (lockedPluginIds.has(name)) return;
      setActivePluginPackId(null);
      // Once the player changes it, the previous pack no longer owns its
      // exclusion and cannot lift a later manual "off" choice.
      setPackExcludedPlugins((previous) => {
        const next = new Set(previous);
        next.delete(name);
        return next;
      });
      const enabling = !selectedPluginIdSet.has(name);
      setLastToggle({
        pluginId: name,
        enabled: enabling,
        before: enabledPluginIds,
      });
      const nextManual = new Set(
        enabling ? [name, ...manualSelectedPlugins] : manualSelectedPlugins,
      );
      if (!enabling) nextManual.delete(name);
      const excluded = new Set(excludedPlugins);
      if (enabling) {
        excluded.delete(name);
        const replacement = resolveSessionPlugins({
          requested:
            selectionPolicy === "explicit-only"
              ? [...nextManual, ...packRequestedPlugins]
              : [
                  ...nextManual,
                  ...worldRecommendedPlugins,
                  ...packRequestedPlugins,
                  ...worldRequiredPluginIds,
                ],
          excluded: [...excluded],
          plugins: candidates,
          requiredContracts,
          requiredDataContracts,
          selectionPolicy,
        });
        // A successful explicit choice replaces only previously active conflicts.
        // Keep unresolved requests so missing dependencies still reach validation.
        if (replacement.active.includes(name)) {
          for (const rejected of replacement.rejected) {
            if (
              selectedPluginIdSet.has(rejected.pluginId) &&
              (rejected.code === "conflict" ||
                rejected.code === "single-provider-conflict" ||
                rejected.code === "event-topic-conflict")
            ) {
              nextManual.delete(rejected.pluginId);
              excluded.add(rejected.pluginId);
            }
          }
        }
      } else excluded.add(name);
      setExcludedPlugins(excluded);
      setManualSelectedPlugins(nextManual);
    },
    [
      lockedPluginIds,
      manualSelectedPlugins,
      worldRecommendedPlugins,
      packRequestedPlugins,
      selectedPluginIdSet,
      excludedPlugins,
      candidates,
      worldRequiredPluginIds,
      requiredContracts,
      requiredDataContracts,
      selectionPolicy,
      enabledPluginIds,
    ],
  );

  const turnOffPlugins = useCallback(
    (ids: readonly string[]) => {
      const off = new Set(ids.filter((id) => !lockedPluginIds.has(id)));
      if (off.size === 0) return;
      setLastToggle(null);
      setActivePluginPackId(null);
      const without = (previous: ReadonlySet<string>) =>
        new Set([...previous].filter((id) => !off.has(id)));
      setPackExcludedPlugins(without);
      setManualSelectedPlugins(without);
      setWorldRecommendedPlugins(without);
      setExcludedPlugins((previous) => new Set([...previous, ...off]));
    },
    [lockedPluginIds],
  );

  return {
    corePluginIds,
    lockedPluginIds,
    selectedPlugins: selectedPluginIdSet,
    enabledPluginSummaries,
    enabledPluginIds,
    pendingApproval,
    requestedPluginIds: [...new Set(effectiveRequested)].filter(
      (id) =>
        !excludedPlugins.has(id) && plugins.some((plugin) => plugin.id === id),
    ),
    excludedPluginIds: [...excludedPlugins],
    selectedPluginIdSet,
    pluginPlan,
    pluginPlanLoading,
    pluginPlanError,
    missingPluginIds,
    unmetRequirements: resolution.unmet,
    dependentsOff,
    pluginPacks,
    activePluginPack,
    pluginSearch,
    activePluginTags,
    availablePluginTags,
    pluginGroups,
    setPluginSearch,
    togglePluginTag,
    clearPluginFilters,
    applyPack,
    resetToMinimal,
    togglePlugin,
    toggleSideEffects,
    turnOffPlugins,
    retryPluginPlan,
  };
}
