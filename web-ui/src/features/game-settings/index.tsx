import type { Json, Result } from "#kernel";
import { GitBranch, Plus, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { postApi, streamGameEvents, withLanguage, type ScreenEvent, type ViewsEvent } from "@/api/client.ts";
import { ActionBar } from "@/components/ActionBar.tsx";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { PanelSection, SettingRow, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { ThemeRescueBanners } from "@/components/SafeModeBanner.tsx";
import { SchemaForm } from "@/components/SchemaForm.tsx";
import type { SchemaFormHandle } from "@/components/schema-form-types.ts";
import { SegmentedControl, type SegmentOption } from "@/components/SegmentedControl.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import {
  loadAppearance, loadCustomThemes, loadScopedAppearance, loadThemeSettings,
  resolveEffectiveAppearance, type AppearanceScope,
} from "@/lib/headless.ts";
import {
  applyTrialOverlay, clearScopedThemeSettings, computeThemeSettingDelta, resolveParentThemeSettings,
  themeSettingsToSchema, updateScopedThemeSettings,
} from "@/lib/theme-rescue.ts";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";
import { PortraitsPanel } from "./PortraitsPanel.tsx";
import { ProposalPanel } from "./ProposalPanel.tsx";
import { SavesPanel } from "./SavesPanel.tsx";

/**
 * Right-side Game Settings Sheet:
 * Per-game player settings (`kernel@1/change.set`, preserved across live SSE ticks),
 * scoped theme settings (`This save` / `This world` / `Global`), story routes/branches,
 * saved games, portraits, proposals, and extensions/plugins (keeping sheet open across toggles).
 */
export default function GameSettingsSheet() {
  const {
    info, language, theme, mode, activeWorld, encodedGameId, gameId: routeGameId,
    gameSettingsOpen, activeGame, themeTrial, appearanceRev, setGameSettingsOpen, refreshStart,
    reapplyAppearance, updateThemeTrialSettings, clearThemeTrialSettings, t,
  } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const shared = activeGame && activeGame.encodedId === encodedGameId ? activeGame : null;
  const [fallbackViews, setFallbackViews] = useState<ViewsEvent | null>(null);
  const [fallbackError, setFallbackError] = useState("");
  const [viewsRev, setViewsRev] = useState(0);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState<{ text: string; problem?: boolean } | null>(null);
  const [mutatingKey, setMutatingKey] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState("");
  const [dirtyPlugins, setDirtyPlugins] = useState<Set<string>>(() => new Set());
  const [proposalDirty, setProposalDirty] = useState(false);
  const [savesDirty, setSavesDirty] = useState(false);
  const [themeScope, setThemeScope] = useState<AppearanceScope>("game");
  const [themeScopeRev, setThemeScopeRev] = useState(0);
  const [themeSettingsResetRev, setThemeSettingsResetRev] = useState(0);

  const views = shared ? shared.views : fallbackViews;
  const viewsError = shared ? shared.error : fallbackError;

  const formRefs = useRef(new Map<string, { current: SchemaFormHandle | null }>());
  const lastServerSettingsRef = useRef(new Map<string, string>());
  const dirtyPluginsRef = useRef(dirtyPlugins);
  dirtyPluginsRef.current = dirtyPlugins;

  const refFor = (id: string) => {
    let ref = formRefs.current.get(id);
    if (!ref) {
      ref = { current: null };
      formRefs.current.set(id, ref);
    }
    return ref;
  };

  const gameId = routeGameId ?? "";

  const when = useMemo(
    () => new Intl.DateTimeFormat(language, { dateStyle: "short", timeStyle: "short" }),
    [language],
  );

  useEffect(() => {
    if (gameSettingsOpen) void refreshStart();
  }, [gameSettingsOpen, refreshStart]);

  useEffect(() => {
    if (!gameSettingsOpen || !encodedGameId || shared) return;
    const ac = new AbortController();
    setFallbackError("");
    void streamGameEvents(
      encodedGameId,
      language,
      {
        onEvent(event: ScreenEvent) {
          if (event.type === "views") {
            setFallbackViews(event);
            ac.abort();
          } else if (event.type === "failed") {
            setFallbackError(event.error.message || t(event.error.code));
          }
        },
        onHttpError(err) {
          setFallbackError(err.failure.message || t(err.failure.code));
        },
      },
      ac.signal,
    );
    return () => ac.abort();
  }, [gameSettingsOpen, encodedGameId, language, viewsRev, shared, t]);

  // Keep clean plugin SchemaForms synced with server values without ever wiping dirty edits on SSE ticks.
  useEffect(() => {
    if (!views?.settings) return;
    for (const [pluginId, vals] of Object.entries(views.settings)) {
      const serialized = JSON.stringify(vals);
      const prev = lastServerSettingsRef.current.get(pluginId);
      if (prev === serialized) continue;
      lastServerSettingsRef.current.set(pluginId, serialized);
      if (!dirtyPluginsRef.current.has(pluginId)) {
        formRefs.current.get(pluginId)?.current?.reset(vals);
      }
    }
  }, [views?.settings]);

  // Reset local dirty state when switching games.
  useEffect(() => {
    setDirtyPlugins(new Set());
    lastServerSettingsRef.current.clear();
  }, [gameId]);

  // Prune dirty plugin entries whenever a plugin is turned off so unmounted forms never trigger phantom unsaved prompts.
  useEffect(() => {
    if (!views?.on) return;
    const active = new Set(views.on);
    setDirtyPlugins((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (active.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [views?.on]);

  const callGame = useCallback(
    async (
      name: string,
      input: Json,
      at?: number,
    ): Promise<{ ok: true; value: Json } | { ok: false; code: string; message: string }> => {
      if (shared) return shared.call(name, input, at);
      if (!encodedGameId) return { ok: false, code: "not_found", message: t("not_found") };
      const res = await postApi<Result>(withLanguage(`/games/${encodedGameId}/call`, language), {
        name,
        input,
        request: crypto.randomUUID(),
        ...(at !== undefined ? { seen: at } : {}),
      });
      if ("ok" in res && res.ok) {
        setViewsRev((n) => n + 1);
        return { ok: true, value: res.value };
      }
      const err = "error" in res ? res.error : { code: "unavailable", message: t("unavailable") };
      return { ok: false, code: err.code, message: err.message || t(err.code) };
    },
    [shared, encodedGameId, language, t],
  );

  const effectiveScope: AppearanceScope =
    themeScope === "game" && !gameId ? (activeWorld ? "world" : "global") : themeScope === "world" && !activeWorld ? "global" : themeScope;
  const activeScopeId = effectiveScope === "world" ? activeWorld?.id : effectiveScope === "game" ? gameId : undefined;

  const trialDraft = themeTrial?.draft ?? null;
  const trialMatchesScope = Boolean(
    trialDraft && trialDraft.scope === effectiveScope && trialDraft.scopeId === activeScopeId,
  );
  const trialKey = trialDraft ? `${trialDraft.scope}:${trialDraft.scopeId ?? ""}:${trialDraft.theme}` : "none";
  const themeBundle = useMemo(() => {
    void themeScopeRev;
    void appearanceRev;
    if (!info) return undefined;
    const overlayed = applyTrialOverlay(
      {
        globalTheme: theme,
        globalOverrides: loadAppearance(),
        globalThemeSettings: loadThemeSettings(),
        worldId: effectiveScope === "global" ? undefined : activeWorld?.id,
        worldScope: effectiveScope === "global" || !activeWorld ? undefined : loadScopedAppearance("world", activeWorld.id),
        gameId: effectiveScope === "game" ? gameId : undefined,
        gameScope: effectiveScope === "game" && gameId ? loadScopedAppearance("game", gameId) : undefined,
      },
      trialDraft,
    );
    const effective = resolveEffectiveAppearance({
      themes: info.themes,
      globalTheme: overlayed.globalTheme,
      globalMode: mode,
      globalOverrides: overlayed.globalOverrides,
      globalThemeSettings: overlayed.globalThemeSettings,
      worldTheme: activeWorld?.theme,
      worldThemeSettings: activeWorld?.themeSettings,
      worldScope: overlayed.worldScope,
      gameScope: overlayed.gameScope,
      customThemes: loadCustomThemes(),
    });
    return { effective, overlayed };
  }, [info, theme, mode, activeWorld, gameId, effectiveScope, themeScopeRev, appearanceRev, trialDraft]);
  const effectiveThemeState = themeBundle?.effective;

  const themeSpecs = effectiveThemeState?.resolution.meta?.settings;
  const themeSchema = useMemo(
    () => (themeSpecs && Object.keys(themeSpecs).length > 0 ? themeSettingsToSchema(themeSpecs) : null),
    [themeSpecs],
  );

  const hasDirty = dirtyPlugins.size > 0 || proposalDirty || savesDirty;
  const leavingRef = useRef(false);

  const confirmLeave = useCallback(async (): Promise<boolean> => {
    if (savingSettings || mutatingKey !== null || leavingRef.current) return false;
    if (!hasDirty) return true;
    leavingRef.current = true;
    try {
      return await confirm({
        title: t("unsaved_changes"),
        description: t("discard_changes"),
        confirmLabel: t("discard_changes"),
        cancelLabel: t("keep_editing"),
        variant: "destructive",
      });
    } finally {
      leavingRef.current = false;
    }
  }, [savingSettings, mutatingKey, hasDirty, confirm, t]);

  const closeConfirmed = useCallback(() => {
    setDirtyPlugins(new Set());
    setProposalDirty(false);
    setSavesDirty(false);
    setGameSettingsOpen(false);
  }, [setGameSettingsOpen]);

  const requestClose = useCallback(async () => {
    if (!(await confirmLeave())) return;
    closeConfirmed();
  }, [confirmLeave, closeConfirmed]);

  if (!info || !encodedGameId) return null;

  const configurable = views
    ? info.plugins.filter(
        (p) => views.on.includes(p.id) && p.playerSettings?.properties && Object.keys(p.playerSettings.properties).length > 0,
      )
    : [];

  const availableExtensions = views && activeWorld
    ? activeWorld.extensions.filter((e) => !views.extensions.includes(e.id))
    : [];

  const handlePluginFormChange = (pluginId: string, values: Record<string, Json>) => {
    const initial = views?.settings?.[pluginId] ?? {};
    const changed = Object.entries(values).some(([k, v]) => JSON.stringify(v) !== JSON.stringify(initial[k]));
    setDirtyPlugins((prev) => {
      if (prev.has(pluginId) === changed) return prev;
      const next = new Set(prev);
      if (changed) next.add(pluginId);
      else next.delete(pluginId);
      return next;
    });
  };

  const handleSavePluginSettings = async () => {
    if (!views || savingSettings) return;
    setSettingsMsg(null);
    const setPayload: Record<string, Record<string, Json>> = {};
    for (const p of configurable) {
      const handle = formRefs.current.get(p.id)?.current;
      if (!handle) continue;
      const read = handle.read();
      if (!read.ok) {
        setSettingsMsg({ text: read.message, problem: true });
        return;
      }
      const initial = views.settings?.[p.id] ?? {};
      const changed: Record<string, Json> = {};
      for (const [k, v] of Object.entries(read.value)) {
        if (JSON.stringify(v) !== JSON.stringify(initial[k])) changed[k] = v;
      }
      if (Object.keys(changed).length > 0) setPayload[p.id] = changed;
    }
    if (Object.keys(setPayload).length === 0) {
      setSettingsMsg({ text: t("no_changes") });
      return;
    }
    setSavingSettings(true);
    const res = await callGame("kernel@1/change", { set: setPayload }, views.seen);
    setSavingSettings(false);
    if (res.ok) {
      setDirtyPlugins(new Set());
      toast({ title: t("saved"), variant: "success" });
      setGameSettingsOpen(false);
    } else {
      setSettingsMsg({ text: `${t(res.code)}${res.message && res.message !== t(res.code) ? `: ${res.message}` : ""}`, problem: true });
    }
  };

  const handleChangeAction = async (key: string, input: Json) => {
    if (!views || mutatingKey) return;
    setMutatingKey(key);
    setActionErr("");
    const res = await callGame("kernel@1/change", input, views.seen);
    setMutatingKey(null);
    if (res.ok) {
      if (input && typeof input === "object" && !Array.isArray(input) && Array.isArray(input.off)) {
        const turnedOff = input.off.filter((id): id is string => typeof id === "string");
        if (turnedOff.length > 0) {
          setDirtyPlugins((prev) => {
            let changed = false;
            const next = new Set(prev);
            for (const id of turnedOff) {
              if (next.delete(id)) changed = true;
            }
            return changed ? next : prev;
          });
        }
      }
      toast({ title: t("saved"), variant: "success", durationMs: 2200 });
    } else {
      setActionErr(res.message || t(res.code));
    }
  };

  const handleGotoBranch = async (seq: number) => {
    if (!views || mutatingKey || savingSettings) return;
    if (!(await confirmLeave())) return;
    setMutatingKey(`branch:${seq}`);
    setActionErr("");
    const res = await callGame("kernel@1/goto", { step: seq }, views.seen);
    setMutatingKey(null);
    if (res.ok) {
      toast({ title: t("switch"), variant: "success", durationMs: 2200 });
      closeConfirmed();
    } else {
      setActionErr(res.message || t(res.code));
    }
  };

  const scopeOptions: SegmentOption<AppearanceScope>[] = [
    { value: "global", label: t("scope_global") },
    ...(activeWorld ? [{ value: "world" as const, label: t("scope_world") }] : []),
    ...(gameId ? [{ value: "game" as const, label: t("scope_game") }] : []),
  ];

  const activeThemeId = effectiveThemeState?.resolution.active;

  const handleScopedThemeSettingsChange = (nextValues: Record<string, Json>) => {
    if (!themeSpecs || !activeThemeId || !effectiveThemeState) return;
    const parentValues = resolveParentThemeSettings({
      scope: effectiveScope,
      themeId: activeThemeId,
      specs: themeSpecs,
      useWorldStyle: effectiveThemeState.useWorldStyle,
      worldThemeSettings: activeWorld?.themeSettings,
      worldId: activeWorld?.id,
      trial: trialDraft,
    });
    if (trialMatchesScope) {
      const ov = themeBundle?.overlayed;
      const prevOwn =
        effectiveScope === "global"
          ? (ov?.globalThemeSettings?.[activeThemeId] ?? {})
          : effectiveScope === "world"
            ? (ov?.worldScope?.themeSettings?.[activeThemeId] ?? {})
            : (ov?.gameScope?.themeSettings?.[activeThemeId] ?? {});
      const delta = computeThemeSettingDelta({
        scope: effectiveScope,
        specs: themeSpecs,
        nextValues,
        parentValues,
        prevOwn,
      });
      updateThemeTrialSettings(activeThemeId, delta);
      setThemeScopeRev((n) => n + 1);
      return;
    }
    updateScopedThemeSettings({
      scope: effectiveScope,
      scopeId: activeScopeId,
      themeId: activeThemeId,
      specs: themeSpecs,
      nextValues,
      parentValues,
    });
    setThemeScopeRev((n) => n + 1);
    reapplyAppearance();
  };

  const handleResetScopedThemeSettings = () => {
    if (!activeThemeId) return;
    if (trialMatchesScope) {
      clearThemeTrialSettings(activeThemeId);
      setThemeScopeRev((n) => n + 1);
      setThemeSettingsResetRev((n) => n + 1);
      toast({ title: t("theme_settings_reset"), variant: "success", durationMs: 2200 });
      return;
    }
    clearScopedThemeSettings(effectiveScope, activeScopeId, activeThemeId);
    setThemeScopeRev((n) => n + 1);
    setThemeSettingsResetRev((n) => n + 1);
    reapplyAppearance();
    toast({ title: t("theme_settings_reset"), variant: "success", durationMs: 2200 });
  };

  return (
    <Sheet open={gameSettingsOpen} onOpenChange={(next) => { if (!next) void requestClose(); else setGameSettingsOpen(true); }}>
      <SheetContent side="right" closeLabel={t("close")} className="w-[min(94vw,28rem)]">
        <SheetHeader>
          <SheetTitle>{t("adjust")}</SheetTitle>
          <SheetDescription className="covel-tabular truncate">
            {activeWorld ? `${activeWorld.title} \u00b7 ${gameId}` : gameId}
          </SheetDescription>
        </SheetHeader>

        <ThemeRescueBanners inline />

        <ScrollArea className="flex-1 px-4 py-4">
          <div className="space-y-6 pb-4">
            {viewsError ? <Alert variant="destructive">{viewsError}</Alert> : null}
            {actionErr ? <Alert variant="destructive">{actionErr}</Alert> : null}

            {/* Per-game player-editable plugin settings */}
            {views && configurable.length > 0 ? (
              <>
                <PanelSection title={t("plugin_settings")}>
                  <div className="space-y-3">
                    {configurable.map((p) => (
                      <SurfaceCard key={`${gameId}:${p.id}`} className="space-y-2.5">
                        <strong className="text-sm font-semibold text-foreground">{p.title}</strong>
                        <SchemaForm
                          key={`${gameId}:${p.id}`}
                          schema={p.playerSettings!}
                          values={views.settings?.[p.id] ?? {}}
                          labels={p.labels}
                          formRef={refFor(p.id)}
                          onChange={(vals) => handlePluginFormChange(p.id, vals)}
                        />
                      </SurfaceCard>
                    ))}
                  </div>
                  {settingsMsg ? (
                    <Alert variant={settingsMsg.problem ? "destructive" : "info"}>{settingsMsg.text}</Alert>
                  ) : null}
                  <ActionBar
                    dirty={dirtyPlugins.size > 0}
                    dirtyLabel={t("unsaved_changes")}
                    end={
                      <Button variant="primary" size="sm" loading={savingSettings} onClick={() => void handleSavePluginSettings()}>
                        {t("save")}
                      </Button>
                    }
                  />
                </PanelSection>
                <Separator />
              </>
            ) : null}

            {/* Story routes / branches */}
            {views ? (
              <>
                <PanelSection title={t("branches")}>
                  {views.branches.length > 1 ? (
                    <div className="space-y-2">
                      {views.branches.map((b) => {
                        const formatted = (() => {
                          const d = new Date(b.time);
                          return Number.isNaN(d.getTime()) ? b.time : when.format(d);
                        })();
                        return (
                          <SurfaceCard
                            key={b.seq}
                            level={b.active ? "raised" : "surface"}
                            className={cn("space-y-1.5 py-2.5", b.active && "border-primary/60")}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
                                <GitBranch className="size-3.5 text-muted-foreground" aria-hidden="true" />
                                <strong className="covel-tabular text-xs font-semibold text-foreground">
                                  {t("turn", { count: b.turn })}
                                </strong>
                                {b.active ? <StatusBadge tone="active">{t("current")}</StatusBadge> : null}
                              </div>
                              <span className="covel-tabular text-xs text-muted-foreground">{formatted}</span>
                            </div>
                            {b.preview ? (
                              <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{b.preview}</p>
                            ) : null}
                            {!b.active ? (
                              <div className="flex justify-end pt-0.5">
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  loading={mutatingKey === `branch:${b.seq}`}
                                  onClick={() => void handleGotoBranch(b.seq)}
                                >
                                  {t("switch")}
                                </Button>
                              </div>
                            ) : null}
                          </SurfaceCard>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t("no_branches")}</p>
                  )}
                </PanelSection>
                <Separator />
              </>
            ) : null}

            {/* Saved games (world saves + removed-world saves) */}
            <SavesPanel
              gameId={gameId}
              onBeforeSwitch={confirmLeave}
              onCloseSheet={closeConfirmed}
              onDirtyChange={setSavesDirty}
            />

            {/* Scoped declarative Theme Settings for active save/world */}
            {themeSchema && activeThemeId ? (
              <>
                <Separator />
                <PanelSection
                  title={t("theme_settings")}
                  action={
                    <Button variant="outline" size="xs" onClick={handleResetScopedThemeSettings}>
                      <RotateCcw aria-hidden="true" />
                      {t("theme_settings_reset")}
                    </Button>
                  }
                >
                  {scopeOptions.length > 1 ? (
                    <SegmentedControl
                      options={scopeOptions}
                      value={effectiveScope}
                      onValueChange={(next) => {
                        setThemeScope(next);
                        setThemeSettingsResetRev((n) => n + 1);
                      }}
                      aria-label={t("theme_settings")}
                      size="sm"
                      fullWidth
                    />
                  ) : null}
                  <SurfaceCard data-slot="game-theme-settings" className="py-1">
                    <SchemaForm
                      compact
                      key={`${effectiveScope}:${activeScopeId ?? ""}:${activeThemeId}:${trialKey}:${themeSettingsResetRev}`}
                      schema={themeSchema.schema}
                      values={(effectiveThemeState?.themeSettings ?? {}) as Record<string, Json>}
                      labels={themeSchema.labels}
                      onChange={handleScopedThemeSettingsChange}
                    />
                  </SurfaceCard>
                </PanelSection>
              </>
            ) : null}

            {/* Portraits (D5 assets, private mode) */}
            {views && !info.publicMode ? (
              <>
                <Separator />
                <PortraitsPanel
                  gameId={gameId}
                  hasScene={views.on.includes("official.scene")}
                  seen={views.seen}
                  onCall={callGame}
                />
              </>
            ) : null}

            {/* Wish / Proposals */}
            {views && views.canPropose ? (
              <>
                <Separator />
                <ProposalPanel
                  gameId={gameId}
                  seen={views.seen}
                  onCall={callGame}
                  onDone={() => setGameSettingsOpen(false)}
                  onDirtyChange={setProposalDirty}
                />
              </>
            ) : null}

            {/* World extensions & active plugin switches */}
            {views && views.main ? (
              <>
                {availableExtensions.length > 0 ? (
                  <>
                    <Separator />
                    <PanelSection title={t("extensions")}>
                      <div className="divide-y divide-border/70">
                        {availableExtensions.map((ext) => (
                          <SettingRow
                            key={ext.id}
                            label={ext.title}
                            description={ext.problem || ext.summary}
                            control={
                              <Button
                                variant="secondary"
                                size="xs"
                                disabled={Boolean(ext.problem) || mutatingKey !== null}
                                loading={mutatingKey === `ext:${ext.id}`}
                                onClick={() => void handleChangeAction(`ext:${ext.id}`, { extension: ext.id })}
                              >
                                <Plus aria-hidden="true" />
                                {t("add")}
                              </Button>
                            }
                          />
                        ))}
                      </div>
                    </PanelSection>
                  </>
                ) : null}

                <Separator />
                <PanelSection title={t("plugins")}>
                  <div className="divide-y divide-border/70">
                    {info.plugins
                      .filter((p) => p.id !== views.main)
                      .map((p) => {
                        const checked = views.on.includes(p.id);
                        return (
                          <SettingRow
                            key={p.id}
                            label={p.title}
                            description={p.problem || p.summary}
                            htmlFor={`game-plugin-${p.id}`}
                            control={
                              <Switch
                                id={`game-plugin-${p.id}`}
                                checked={checked}
                                disabled={mutatingKey !== null}
                                aria-label={p.title}
                                onCheckedChange={() =>
                                  void handleChangeAction(`plugin:${p.id}`, checked ? { off: [p.id] } : { on: [p.id] })
                                }
                              />
                            }
                          />
                        );
                      })}
                  </div>
                </PanelSection>
              </>
            ) : null}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
