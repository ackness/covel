import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  type CSSProperties,
} from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import {
  localizedWorldText,
  playerVisibleLore,
  withNarratorOnlyLore,
} from "@covel/shared";
import { AlertCircle, AlertTriangle, Play, Loader2 } from "lucide-react";
import * as api from "@/services/api.js";
import { Button } from "@/components/ui/button.js";
import { SettingsDialog } from "@/settings/SettingsDialog.js";
import { SessionBreadcrumb } from "./session-breadcrumb.js";
import { confirmDeleteSession } from "./confirm-delete-session.js";
import { text } from "@/components/world/editor-helpers.js";
import { formatSlotLabel, useSlotConfig } from "@/hooks/use-slot-config.js";
import { isUsableTextSlot } from "@/lib/usable-text-slot.js";
import { isDeclaredSlotMissing } from "./session-prep/model-slot-helpers.js";
import {
  removeSessionById,
  startPluginsPayload,
} from "./session-prep/session-actions.js";
import { WorldInfoCard } from "./session-prep/world-info-card.js";
import { SessionHistoryCard } from "./session-prep/session-history-card.js";
import { WorldLoreCard } from "./session-prep/world-lore-card.js";
import {
  useWorldLore,
  type LoreDraftStatus,
} from "./session-prep/use-world-lore.js";
import { useWorldRecord } from "@/services/world-records.js";
import { DimensionActions } from "./session-prep/dimension-actions.js";
import { StartPanel, type ModelLine } from "./session-prep/start-panel.js";
import { useSetting } from "@/settings/use-settings.js";
import { MissingCredentialsDialog } from "./session-prep/missing-credentials-dialog.js";
import { sessionModelUses } from "./provider-failure-notice.js";
import { PluginSelectionCard } from "./session-prep/plugin-selection-card.js";
import { SessionPluginNotices } from "./session-plugin-notices.js";
import { pluginName } from "@/lib/plugin-notices.js";
import { formatList } from "@/lib/i18n-text.js";
import { emitToast } from "@/lib/toast-channel.js";
import type { SessionPrepScreenProps } from "./session-prep/types.js";
import { worldDisplayText, worldPlayLocale } from "@/lib/world-locale.js";
import { worldPitchLabel, worldVisual } from "@/lib/world-visuals.js";
import { usePluginSelection } from "./session-prep/use-plugin-selection.js";
import { useWorldDataPreflight } from "./session-prep/use-world-data-preflight.js";
import { usePrepRuntimeBindings } from "./session-prep/use-prep-runtime-bindings.js";
import { useSessionHistory } from "./session-prep/use-session-history.js";
import { ignoreError } from "@/lib/ignore-error.js";
import { getDataService } from "@/services/data-service.js";
import { isDefaultPackage } from "./session-prep/plugin-selection-helpers.js";

export { isDefaultPackage };

const SEAT_ROLES = ["player", "host", "spectator"] as const;

const worldPluginSettingsSchema = z.record(
  z.string(),
  z.record(z.string(), z.unknown()),
);

export function SessionPrepScreen({
  world,
  plugins,
  presets,
  llmConfig,
  startError,
  onBack,
  onStart,
  onResume,
  onDeleteSession,
  settingsOpen,
  onSettingsOpenChange,
  settingsInitialKey,
}: SessionPrepScreenProps) {
  const { t, i18n } = useTranslation();
  const playLocale = worldPlayLocale(world, i18n.language) ?? i18n.language;
  const [seatRole, setSeatRole] =
    useState<import("@covel/shared").SeatRole>("player");
  useEffect(() => setSeatRole("player"), [world.id]);
  const worldPluginSettings = worldPluginSettingsSchema.safeParse(
    world.metadata?.pluginSettings,
  );
  const {
    resolvedSlots,
    hasUnassignedTextModel,
    refresh: refreshSlots,
  } = useSlotConfig(presets, llmConfig);

  const prepareWorldForServer = useMemo(() => {
    let prepared = false;
    let pending: Promise<void> | null = null;
    return async () => {
      if (prepared) return;
      pending ??= getDataService().prepareWorldForServer(world.id);
      try {
        await pending;
        prepared = true;
      } catch (error) {
        pending = null;
        throw error;
      }
    };
  }, [world.id]);

  const {
    corePluginIds,
    lockedPluginIds,
    enabledPluginSummaries,
    enabledPluginIds,
    pendingApproval,
    requestedPluginIds,
    excludedPluginIds,
    selectedPluginIdSet,
    pluginPlan,
    pluginPlanLoading,
    pluginPlanError,
    missingPluginIds,
    unmetRequirements,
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
  } = usePluginSelection(world.id, plugins, prepareWorldForServer);

  // A switch can move others with it: a provider another plugin needs comes
  // on, a plugin that conflicts goes off. Say so once, or the list just
  // changes under the player.
  const toldSideEffects = useRef<string>(undefined);
  useEffect(() => {
    if (!toggleSideEffects) return;
    const plugin = pluginName(plugins, toggleSideEffects.pluginId);
    const names = (ids: readonly string[]) =>
      formatList(
        ids.map((id) => pluginName(plugins, id)),
        "and",
      );
    const lines: string[] = [];
    if (toggleSideEffects.turnedOn.length > 0)
      lines.push(
        t("session.toggleSideEffects.turnedOn", {
          plugins: names(toggleSideEffects.turnedOn),
          plugin,
        }),
      );
    if (toggleSideEffects.turnedOff.length > 0)
      lines.push(
        t(
          toggleSideEffects.enabled
            ? "session.toggleSideEffects.turnedOffConflict"
            : "session.toggleSideEffects.turnedOffNeeds",
          { plugins: names(toggleSideEffects.turnedOff), plugin },
        ),
      );
    const message = lines.join(" ");
    if (toldSideEffects.current === message) return;
    toldSideEffects.current = message;
    emitToast("info", message);
  }, [toggleSideEffects, plugins, t]);

  const {
    worldDataPreflight,
    worldDataPreflightStatus,
    worldDataPreflightError,
    dimensionProviderConflict,
    runWorldDataPreflight,
  } = useWorldDataPreflight(
    world.id,
    enabledPluginIds,
    prepareWorldForServer,
    excludedPluginIds,
    playLocale,
    !pluginPlanLoading,
  );

  const pluginPlanUnavailable =
    pluginPlanLoading || pluginPlanError !== null || pluginPlan === null;
  const unavailablePacks =
    pluginPlan?.diagnostics?.filter((item) => item.code === "unknown-pack") ??
    [];
  // Nothing the world relies on stops the game: the session starts without
  // it. The notice says what will be missing and how to add it back.
  const dimensionsLeftOut = worldDataPreflight?.diagnostics.some(
    (item) => item.code === "dimension-provider-missing",
  );
  // A game keeps its dimensions with one plugin. The server names the
  // candidates and refuses to start until the player keeps one of them.
  const providerConflict = (dimensionProviderConflict?.length ?? 0) > 1;
  const { bindingState } = usePrepRuntimeBindings(
    world.id,
    enabledPluginSummaries,
    resolvedSlots,
    !pluginPlanUnavailable,
  );
  const missingModelUses = useMemo(
    () =>
      sessionModelUses(
        enabledPluginSummaries,
        resolvedSlots,
        bindingState.bindings,
      ).filter((use) => use.hasCredentials === false),
    [enabledPluginSummaries, resolvedSlots, bindingState.bindings],
  );
  const [credentialConfirmOpen, setCredentialConfirmOpen] = useState(false);
  const [settingsFocusKey, setSettingsFocusKey] = useState<string>();

  const [flowData, setFlowData] = useState<api.PluginFlowResponse | null>(null);
  useEffect(() => {
    api
      .fetchPluginFlows()
      .then(setFlowData)
      .catch(ignoreError("fetch plugin flows"));
  }, []);

  const [worldInfoExpanded, setWorldInfoExpanded] = useState(false);
  const [sessionsExpanded, setSessionsExpanded] = useState(false);
  const [loreExpanded, setLoreExpanded] = useState(false);
  // The recommended settings are enough to play; the custom start stays shut
  // until the player asks for it, and its plugin list opens with it.
  const [customOpen, setCustomOpen] = useState(false);
  const [pluginSectionExpanded, setPluginSectionExpanded] = useState(true);
  const [developerMode] = useSetting<boolean>("ui.developerView");
  const {
    sessions: existingSessions,
    setSessions: setExistingSessions,
    status: sessionHistoryStatus,
    retry: retrySessionHistory,
  } = useSessionHistory(world.id);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const displayText = worldDisplayText(world, playLocale);
  const pitchLabel = worldPitchLabel(world, playLocale);

  const handleRequestDelete = useCallback(
    async (target: api.SessionRecord) => {
      if (deletingId) return;
      const approved = await confirmDeleteSession(
        t,
        i18n.resolvedLanguage ?? i18n.language,
        target,
        displayText.name ?? "",
      );
      if (!approved) return;
      setDeletingId(target.id);
      try {
        await onDeleteSession(target.id);
        setExistingSessions((prev) => removeSessionById(prev, target.id));
      } finally {
        setDeletingId(null);
      }
    },
    [
      deletingId,
      t,
      i18n,
      displayText.name,
      onDeleteSession,
      setExistingSessions,
    ],
  );

  // The list's summary paints the header; the lore and the dimension flag come
  // from the full record, and Begin waits for them so a session never starts
  // with a lore override built from an empty placeholder.
  const record = useWorldRecord(world.id);
  const recordReady = record.status === "ready";
  // The edition the session will play in: the same rule that picks the
  // session's content locale. A session whose lore the player left alone
  // carries no override, so the server reads this edition itself.
  const originalLore =
    localizedWorldText(
      {
        lore: text(record.world?.lore),
        locale: record.world?.locale ?? world.locale,
        metadata: record.world?.metadata ?? world.metadata,
      },
      playLocale,
    ).lore ?? "";
  const lore = useWorldLore(world.id, originalLore);
  // The card shows and edits the lore a player may read. The narrator-only
  // blocks of the world stay in the text that the session starts with.
  const visibleOriginalLore = useMemo(
    () => playerVisibleLore(originalLore),
    [originalLore],
  );
  const visibleLore = useMemo(
    () => playerVisibleLore(lore.value),
    [lore.value],
  );
  const changeVisibleLore = (value: string) =>
    lore.change(
      value === visibleOriginalLore
        ? originalLore
        : withNarratorOnlyLore(value, originalLore),
    );
  const loreStatus: LoreDraftStatus = recordReady
    ? lore.status
    : record.status === "loading"
      ? "loading"
      : "load-error";
  const retryLore = recordReady ? lore.retry : record.retry;
  const loreUnavailable =
    loreStatus === "loading" || loreStatus === "load-error";

  const openSettingsAt = useCallback(
    (key: string) => {
      setSettingsFocusKey(key);
      onSettingsOpenChange(true);
    },
    [onSettingsOpenChange],
  );

  const handleSettingsOpenChange = useCallback(
    (open: boolean) => {
      onSettingsOpenChange(open);
      if (!open) {
        setSettingsFocusKey(undefined);
        refreshSlots();
      }
    },
    [onSettingsOpenChange, refreshSlots],
  );

  const visual = useMemo(() => worldVisual(world), [world]);
  const selectedFlowSteps = useMemo(() => {
    if (!flowData) return [];
    const runtimeMetadata = new Map(
      plugins.map(
        (pkg) =>
          [
            pkg.id,
            new Map(
              (pkg.runtimes ?? []).map(
                (runtime) => [runtime.id, runtime] as const,
              ),
            ),
          ] as const,
      ),
    );
    return flowData.steps
      .filter((step) => enabledPluginIds.includes(step.pluginId))
      .map((step) => {
        const runtime = runtimeMetadata.get(step.pluginId)?.get(step.runtimeId);
        if (!runtime) return step;
        return {
          ...step,
          runtimeType: step.runtimeType ?? runtime.runtimeType,
          outputKind: step.outputKind ?? runtime.outputKind,
          outputContract: step.outputContract ?? runtime.outputContract,
          execution: step.execution ?? runtime.execution,
          turnCompletion: step.turnCompletion ??
            runtime.turnCompletion ?? { mode: "await" },
        };
      });
  }, [flowData, plugins, enabledPluginIds]);

  const isSelectedDeclaredSlotMissing = useCallback(
    (slotId: string) => isDeclaredSlotMissing(resolvedSlots, slotId),
    [resolvedSlots],
  );

  // In-flight guards: startGame / resume run several serial network round
  // trips, so lock the relevant button to prevent duplicate session creation
  // or double resume on a slow connection.
  const [isStarting, setIsStarting] = useState(false);
  const [resumingId, setResumingId] = useState<string | null>(null);
  const [saveName, setSaveName] = useState("");
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const startButtonRef = useRef<HTMLButtonElement>(null);
  const [primaryStartVisible, setPrimaryStartVisible] = useState(true);

  useEffect(() => {
    const button = startButtonRef.current;
    const root = scrollContainerRef.current;
    if (!button || typeof IntersectionObserver === "undefined") {
      setPrimaryStartVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setPrimaryStartVisible(entry.isIntersecting);
      },
      { root, threshold: 0 },
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, []);

  const handleStart = useCallback(
    async (allowMissingCredentials = false) => {
      if (
        isStarting ||
        pluginPlanUnavailable ||
        loreUnavailable ||
        providerConflict
      )
        return;
      if (!allowMissingCredentials && missingModelUses.length > 0) {
        setCredentialConfirmOpen(true);
        return;
      }
      setCredentialConfirmOpen(false);
      setIsStarting(true);
      try {
        await onStart(
          startPluginsPayload(requestedPluginIds),
          lore.value === originalLore ? undefined : lore.value,
          excludedPluginIds,
          seatRole,
          ...(saveName.trim() ? [saveName.trim()] : []),
        );
      } catch {
        // startGameSession stores the actionable message in session state; keep
        // this handler settled while the getting-ready screen renders that message.
      } finally {
        setIsStarting(false);
      }
    },
    [
      isStarting,
      pluginPlanUnavailable,
      loreUnavailable,
      providerConflict,
      lore.value,
      originalLore,
      requestedPluginIds,
      excludedPluginIds,
      seatRole,
      saveName,
      onStart,
      missingModelUses,
    ],
  );

  const handleResume = useCallback(
    async (session: api.SessionRecord) => {
      if (resumingId) return;
      setResumingId(session.id);
      try {
        await onResume(session);
      } catch {
        // restoreSessionState reports the actionable error through session
        // state (and transport failures already emit a global toast).
      } finally {
        setResumingId(null);
      }
    },
    [resumingId, onResume],
  );

  const usableTextSlot = resolvedSlots.find(isUsableTextSlot);
  const modelLine: ModelLine =
    usableTextSlot && missingModelUses.length === 0
      ? { kind: "ready", model: formatSlotLabel(usableTextSlot) ?? "" }
      : hasUnassignedTextModel
        ? { kind: "unassigned" }
        : resolvedSlots.some(
              (slot) =>
                slot.tag === "text" &&
                slot.hasCredentials === false &&
                slot.isAvailable !== false,
            )
          ? { kind: "no-key" }
          : { kind: "none" };
  const canStart =
    !isStarting &&
    !pluginPlanUnavailable &&
    !loreUnavailable &&
    !providerConflict;

  return (
    <div className="relative flex h-full w-full overflow-hidden">
      <SettingsDialog
        open={settingsOpen}
        onOpenChange={handleSettingsOpenChange}
        initialKey={settingsFocusKey ?? settingsInitialKey}
        plugins={plugins}
      />
      <MissingCredentialsDialog
        open={credentialConfirmOpen}
        onOpenChange={setCredentialConfirmOpen}
        uses={missingModelUses}
        hasReadyAlternative={hasUnassignedTextModel}
        onConfigure={() => {
          setCredentialConfirmOpen(false);
          openSettingsAt("llm.providers");
        }}
        onOpenAiRoles={() => {
          setCredentialConfirmOpen(false);
          openSettingsAt("llm.slots");
        }}
        onStart={() => void handleStart(true)}
      />
      <div
        ref={scrollContainerRef}
        className="h-full w-full overflow-y-auto overscroll-contain"
      >
        <div className="mx-auto max-w-6xl px-4 sm:px-6 pb-24 pt-5 md:px-10 md:py-8">
          <header
            className="ui-prep-hero relative mb-6 overflow-hidden rounded-(--radius-card) border border-(--rule-color)"
            style={{ "--world-accent": visual.accent } as CSSProperties}
          >
            <img
              src={visual.image}
              alt=""
              aria-hidden="true"
              width={1536}
              height={1024}
              loading="eager"
              fetchPriority="high"
              className="absolute inset-0 h-full w-full object-cover"
              draggable={false}
            />
            <div aria-hidden="true" className="ui-prep-hero-scrim" />
            <div
              aria-hidden="true"
              className="ui-world-accent-bar pointer-events-none absolute inset-x-0 top-0 h-0.5"
            />
            <div className="relative z-10 flex min-h-56 flex-col justify-between gap-7 p-5 text-white sm:p-6 md:min-h-62 md:p-8">
              <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
                <SessionBreadcrumb
                  step="prep"
                  worldName={displayText.name ?? ""}
                  onGoWorldSelect={onBack}
                  onDarkSurface
                />
              </div>

              <div className="max-w-2xl space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="ui-eyebrow text-white/70">
                    {t("session.preparation", "Getting ready")}
                  </p>
                  {pitchLabel && (
                    <span className="ui-world-cover-badge inline-flex items-center gap-1.5 normal-case tracking-normal">
                      <span
                        aria-hidden="true"
                        className="size-1.5 rounded-full bg-(--world-accent)"
                      />
                      {pitchLabel}
                    </span>
                  )}
                </div>
                <h1 className="ui-title text-3xl leading-[1.12] text-white [text-shadow:0_2px_20px_rgb(0_0_0/0.5)] sm:text-4xl md:text-[2.75rem]">
                  {displayText.name ?? ""}
                </h1>
                {displayText.description && (
                  <p className="max-w-xl text-sm leading-relaxed text-white/82 [text-shadow:0_1px_10px_rgb(0_0_0/0.4)] md:text-[15px]">
                    {displayText.description}
                  </p>
                )}
              </div>
            </div>
          </header>

          <StartPanel
            isStarting={isStarting}
            canStart={canStart}
            onStart={() => void handleStart()}
            startButtonRef={startButtonRef}
            saveName={saveName}
            onSaveNameChange={setSaveName}
            roles={SEAT_ROLES}
            seatRole={seatRole}
            onSeatRoleChange={setSeatRole}
            model={modelLine}
            onChangeModel={() =>
              openSettingsAt(
                modelLine.kind === "ready" || modelLine.kind === "unassigned"
                  ? "llm.slots"
                  : "llm.providers",
              )
            }
            customOpen={customOpen}
            onToggleCustom={() => setCustomOpen((open) => !open)}
          />

          {!customOpen && loreStatus !== "ready" && (
            // The saved draft of the world document is read before a game can
            // start; say so here while the editor is folded away.
            <div
              className="mb-5 text-xs text-muted-foreground"
              role={loreStatus.endsWith("error") ? "alert" : "status"}
            >
              {t(`session.loreDraft.${loreStatus}`)}
              {loreStatus.endsWith("error") && (
                <button
                  type="button"
                  className="ml-2 underline hover:text-primary"
                  onClick={retryLore}
                >
                  {t("common.retry", "Retry")}
                </button>
              )}
            </div>
          )}

          {startError && (
            <div
              className="mb-5 flex items-start gap-2 rounded-(--radius-card) border border-destructive/50 bg-destructive/5 px-4 py-3 text-sm"
              role="alert"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              <div className="min-w-0">
                <p className="font-medium text-destructive">
                  {t("session.startFailed", "Could not start the game")}
                </p>
                <p className="mt-1 wrap-break-word text-xs text-muted-foreground">
                  {startError}
                </p>
              </div>
            </div>
          )}

          {pluginPlanError && (
            <div
              className="mb-5 flex items-start justify-between gap-3 rounded-(--radius-card) border border-destructive/50 bg-destructive/5 px-4 py-3 text-sm"
              role="alert"
            >
              <div className="flex min-w-0 items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                <div className="min-w-0">
                  <p className="font-medium text-destructive">
                    {t(
                      "session.pluginPlanFailed",
                      "Could not resolve the world plugin plan",
                    )}
                  </p>
                  <p className="mt-1 wrap-break-word text-xs text-muted-foreground">
                    {pluginPlanError}
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0"
                onClick={retryPluginPlan}
              >
                {t("common.retry", "Retry")}
              </Button>
            </div>
          )}

          {unavailablePacks.length > 0 && (
            <div
              role="status"
              data-testid="unavailable-world-packs"
              className="mb-5 text-sm text-muted-foreground"
            >
              {t("session.unavailableWorldPacks")}{" "}
              {unavailablePacks.map((item) => item.packId).join(", ")}
            </div>
          )}

          {missingPluginIds.length > 0 && (
            <div
              className="mb-5 flex items-start gap-2 rounded-(--radius-card) border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-sm"
              role="status"
              data-testid="missing-world-plugins"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div className="min-w-0">
                <p className="font-medium">
                  {t(
                    "session.missingPlugins.title",
                    "This world asks for plugins that are not installed",
                  )}
                </p>
                <p className="mt-1 wrap-break-word font-mono text-xs">
                  {missingPluginIds.join(", ")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t(
                    "session.missingPlugins.detail",
                    "You can start without them, but what they add to this world will be missing. Install them under Settings → Plugins → Install & manage; Covel must restart to load them.",
                  )}
                </p>
              </div>
            </div>
          )}

          {(unmetRequirements.length > 0 || dimensionsLeftOut) && (
            <div
              className="mb-5 flex items-start gap-2 rounded-(--radius-card) border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-sm"
              role="status"
              data-testid="unmet-world-requirements"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div className="min-w-0">
                <p className="font-medium">
                  {t(
                    "session.worldRequirements.degradedTitle",
                    "This world will run without something it relies on",
                  )}
                </p>
                <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
                  {unmetRequirements.map((item) => (
                    <li key={item.contract} className="wrap-break-word">
                      {t(
                        `session.worldRequirements.${
                          item.code === "missing-provider" && item.candidates
                            ? "unavailable"
                            : item.code
                        }`,
                        {
                          contract: item.contract,
                          plugins: formatList(
                            (item.candidates ?? []).map((id) =>
                              pluginName(plugins, id),
                            ),
                            item.code === "ambiguous-provider" ? "or" : "and",
                          ),
                        },
                      )}
                    </li>
                  ))}
                  {dimensionsLeftOut && (
                    <li className="wrap-break-word">
                      {t("session.worldRequirements.dimensions")}
                    </li>
                  )}
                </ul>
              </div>
            </div>
          )}

          {providerConflict && dimensionProviderConflict && (
            <div
              className="mb-5 flex items-start gap-2 rounded-(--radius-card) border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-sm"
              role="alert"
              data-testid="dimension-provider-conflict"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div className="min-w-0">
                <p className="font-medium">
                  {t("session.dimensionProvider.conflictTitle")}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {t("session.dimensionProvider.conflictDetail", {
                    plugins: formatList(
                      dimensionProviderConflict.map((id) =>
                        pluginName(plugins, id),
                      ),
                    ),
                  })}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {dimensionProviderConflict.map((id) => (
                    <Button
                      key={id}
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isStarting}
                      onClick={() =>
                        turnOffPlugins(
                          dimensionProviderConflict.filter(
                            (other) => other !== id,
                          ),
                        )
                      }
                    >
                      {t("session.dimensionProvider.keep", {
                        plugin: pluginName(plugins, id),
                      })}
                    </Button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {!pluginPlanUnavailable && (
            <SessionPluginNotices
              plugins={plugins.map((plugin) => ({
                ...plugin,
                active: enabledPluginIds.includes(plugin.id),
              }))}
              pendingApproval={pendingApproval}
              unavailable={dependentsOff}
              offTitle={t("plugin.dependentsOff")}
              busy={isStarting}
              onTurnOn={togglePlugin}
            />
          )}

          <WorldInfoCard
            world={world}
            playLocale={playLocale}
            expanded={worldInfoExpanded}
            onToggle={() => setWorldInfoExpanded(!worldInfoExpanded)}
          />

          {customOpen && (
            <section
              id="custom-start-content"
              data-testid="custom-start"
              aria-label={t("session.customStart")}
              className="mt-6 space-y-4"
            >
              <div className="flex items-baseline justify-between gap-3">
                <h2 className="ui-title text-lg">{t("session.customStart")}</h2>
              </div>
              <div className="space-y-4">
                <WorldLoreCard
                  expanded={loreExpanded}
                  onToggle={() => setLoreExpanded(!loreExpanded)}
                  loreValue={visibleLore}
                  originalLore={visibleOriginalLore}
                  isModified={recordReady && lore.value !== originalLore}
                  locked={!recordReady}
                  onLoreChange={changeVisibleLore}
                  onResetLore={lore.reset}
                  draftStatus={loreStatus}
                  onRetry={retryLore}
                />

                <PluginSelectionCard
                  worldPluginSettings={
                    worldPluginSettings.success
                      ? worldPluginSettings.data
                      : undefined
                  }
                  pluginPlan={pluginPlan}
                  pluginPlanLoading={pluginPlanLoading}
                  plugins={plugins}
                  enabledPluginIds={enabledPluginIds}
                  selectedPluginIdSet={selectedPluginIdSet}
                  enabledPluginSummaries={enabledPluginSummaries}
                  expanded={pluginSectionExpanded}
                  onToggleExpanded={() =>
                    setPluginSectionExpanded(!pluginSectionExpanded)
                  }
                  pluginPacks={pluginPacks}
                  activePluginPack={activePluginPack}
                  activePluginTags={activePluginTags}
                  availablePluginTags={availablePluginTags}
                  pluginSearch={pluginSearch}
                  onPluginSearchChange={setPluginSearch}
                  onTogglePluginTag={togglePluginTag}
                  onClearPluginFilters={clearPluginFilters}
                  onApplyPack={applyPack}
                  onResetToMinimal={resetToMinimal}
                  pluginGroups={pluginGroups}
                  corePluginIds={corePluginIds}
                  lockedPluginIds={lockedPluginIds}
                  bindingState={bindingState}
                  resolvedSlots={resolvedSlots}
                  isMissingDeclaredSlot={isSelectedDeclaredSlotMissing}
                  onTogglePlugin={togglePlugin}
                  onOpenPluginSettings={(pluginId) =>
                    openSettingsAt(`plugin.${pluginId}`)
                  }
                  developerMode={developerMode === true}
                  worldDataPreflight={worldDataPreflight}
                  worldDataPreflightStatus={worldDataPreflightStatus}
                  worldDataPreflightError={worldDataPreflightError}
                  onRetryWorldDataPreflight={runWorldDataPreflight}
                  worldStateActions={
                    <DimensionActions
                      worldId={world.id}
                      enabled={Boolean(record.world?.dimensions)}
                    />
                  }
                  flowData={flowData}
                  selectedFlowSteps={selectedFlowSteps}
                />
              </div>
            </section>
          )}

          <div className="mt-5">
            <SessionHistoryCard
              key={world.id}
              sessions={existingSessions}
              onRename={async (id, name) => {
                const updated = await getDataService().updateSession(id, {
                  saveName: name,
                });
                setExistingSessions((current) =>
                  current.map((save) =>
                    save.id === id
                      ? { ...save, saveName: updated.saveName }
                      : save,
                  ),
                );
              }}
              status={sessionHistoryStatus}
              onRetry={retrySessionHistory}
              expanded={sessionsExpanded}
              onToggle={() => setSessionsExpanded(!sessionsExpanded)}
              onResume={handleResume}
              resumingId={resumingId}
              deletingId={deletingId}
              onRequestDelete={(session) =>
                void handleRequestDelete(session).catch(
                  // The transport has already reported why it failed.
                  ignoreError("delete session"),
                )
              }
            />
          </div>
        </div>
      </div>

      {!primaryStartVisible && (
        <div
          data-testid="mobile-start-bar"
          className="absolute inset-x-0 bottom-0 z-30 border-t border-border bg-background/92 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-xl md:hidden"
        >
          <Button
            type="button"
            className="h-12 w-full font-semibold shadow-(--shadow-pop)"
            disabled={!canStart}
            onClick={() => void handleStart()}
          >
            {isStarting ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Play className="mr-2 h-4 w-4" />
            )}
            {isStarting
              ? t("session.startingGame", "Creating…")
              : t("session.startGame", "Start Game")}
          </Button>
        </div>
      )}
    </div>
  );
}
