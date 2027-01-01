import type { Json } from "#kernel";
import { useMemo, useState } from "react";
import type { SegmentOption } from "@/components/SegmentedControl.tsx";
import {
  DEFAULT_THEME_ID, loadAppearance, loadCustomThemes, loadScopedAppearance, loadThemeSettings,
  resolveEffectiveAppearance, type AppearanceScope,
} from "@/lib/headless.ts";
import {
  applyTrialOverlay, clearScopedThemeSettings, computeThemeSettingDelta,
  resolveParentThemeSettings, themeSettingsToSchema, updateScopedThemeSettings,
} from "@/lib/theme-rescue.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

/** Shared Global/World/Game scoped appearance + declarative theme-settings controller for Settings and Game Settings. */
export function useScopedTheme(scope: AppearanceScope, syncRev = 0, customThemesRev = 0) {
  const {
    info, theme, mode, activeWorld, gameId, themeTrial, appearanceRev,
    reapplyAppearance, updateThemeTrialSettings, clearThemeTrialSettings, t,
  } = useApp();
  const { toast } = useToast();

  const [localRev, setLocalRev] = useState(0);
  const [settingsResetRev, setSettingsResetRev] = useState(0);
  const bumpLocalRev = () => setLocalRev((n) => n + 1);
  const bumpSettingsResetRev = () => setSettingsResetRev((n) => n + 1);

  const effectiveScope: AppearanceScope =
    scope === "game" && !gameId ? (activeWorld ? "world" : "global") : scope === "world" && !activeWorld ? "global" : scope;
  const scopeId = effectiveScope === "world" ? activeWorld?.id : effectiveScope === "game" ? (gameId ?? undefined) : undefined;

  const customThemes = useMemo(() => {
    void syncRev;
    void customThemesRev;
    void localRev;
    return loadCustomThemes();
  }, [syncRev, customThemesRev, localRev]);

  const scopeData = useMemo(() => {
    void syncRev;
    void localRev;
    void appearanceRev;
    return {
      globalOverrides: loadAppearance(),
      globalThemeSettings: loadThemeSettings(),
      worldScope: activeWorld ? loadScopedAppearance("world", activeWorld.id) : undefined,
      gameScope: gameId ? loadScopedAppearance("game", gameId) : undefined,
    };
  }, [syncRev, localRev, appearanceRev, activeWorld, gameId]);

  const trialDraft = themeTrial?.draft ?? null;
  const trialMatchesScope = Boolean(trialDraft && trialDraft.scope === effectiveScope && trialDraft.scopeId === scopeId);
  const trialKey = trialDraft ? `${trialDraft.scope}:${trialDraft.scopeId ?? ""}:${trialDraft.theme}` : "none";

  const overlayedScope = useMemo(
    () =>
      applyTrialOverlay(
        {
          globalTheme: theme,
          globalOverrides: scopeData.globalOverrides,
          globalThemeSettings: scopeData.globalThemeSettings,
          worldId: effectiveScope === "global" ? undefined : activeWorld?.id,
          worldScope: effectiveScope === "global" ? undefined : scopeData.worldScope,
          gameId: effectiveScope === "game" ? gameId : undefined,
          gameScope: effectiveScope === "game" ? scopeData.gameScope : undefined,
        },
        trialDraft,
      ),
    [theme, scopeData, activeWorld, gameId, effectiveScope, trialDraft],
  );

  const effective = useMemo(() => {
    if (!info) return undefined;
    return resolveEffectiveAppearance({
      themes: info.themes,
      globalTheme: overlayedScope.globalTheme,
      globalMode: mode,
      globalOverrides: overlayedScope.globalOverrides,
      globalThemeSettings: overlayedScope.globalThemeSettings,
      worldTheme: activeWorld?.theme,
      worldThemeSettings: activeWorld?.themeSettings,
      worldThemePresets: activeWorld?.themePresets,
      worldScope: overlayedScope.worldScope,
      gameScope: overlayedScope.gameScope,
      customThemes,
    });
  }, [info, mode, overlayedScope, activeWorld, customThemes]);

  const resolution = effective?.resolution ?? { active: DEFAULT_THEME_ID, own: DEFAULT_THEME_ID, meta: undefined, custom: undefined };
  const activeThemeId = resolution.active ?? DEFAULT_THEME_ID;
  const activeSettingsSpecs = resolution.meta?.settings;
  const themeSchema = useMemo(
    () => (activeSettingsSpecs && Object.keys(activeSettingsSpecs).length > 0 ? themeSettingsToSchema(activeSettingsSpecs) : null),
    [activeSettingsSpecs],
  );

  const scopeOptions: SegmentOption<AppearanceScope>[] = [
    { value: "global", label: t("scope_global") },
    ...(activeWorld ? [{ value: "world" as const, label: t("scope_world") }] : []),
    ...(gameId ? [{ value: "game" as const, label: t("scope_game") }] : []),
  ];

  const handleThemeSettingsChange = (nextValues: Record<string, Json>) => {
    if (!activeSettingsSpecs || !effective) return;
    const parentValues = resolveParentThemeSettings({
      scope: effectiveScope,
      themeId: activeThemeId,
      specs: activeSettingsSpecs,
      useWorldStyle: effective.useWorldStyle,
      worldThemeSettings: activeWorld?.themeSettings,
      worldThemePresets: activeWorld?.themePresets,
      worldId: activeWorld?.id,
      trial: trialDraft,
    });
    if (trialMatchesScope) {
      const prevOwn =
        effectiveScope === "global"
          ? (overlayedScope.globalThemeSettings?.[activeThemeId] ?? {})
          : effectiveScope === "world"
            ? (overlayedScope.worldScope?.themeSettings?.[activeThemeId] ?? {})
            : (overlayedScope.gameScope?.themeSettings?.[activeThemeId] ?? {});
      updateThemeTrialSettings(
        activeThemeId,
        computeThemeSettingDelta({ scope: effectiveScope, specs: activeSettingsSpecs, nextValues, parentValues, prevOwn }),
      );
      bumpLocalRev();
      return;
    }
    updateScopedThemeSettings({ scope: effectiveScope, scopeId, themeId: activeThemeId, specs: activeSettingsSpecs, nextValues, parentValues });
    bumpLocalRev();
    reapplyAppearance();
  };

  const handleResetThemeSettings = () => {
    if (trialMatchesScope) {
      clearThemeTrialSettings(activeThemeId);
    } else {
      clearScopedThemeSettings(effectiveScope, scopeId, activeThemeId);
      reapplyAppearance();
    }
    bumpLocalRev();
    bumpSettingsResetRev();
    toast({ title: t("theme_settings_reset"), variant: "success", durationMs: 2200 });
  };

  const settingsFormKey = `${effectiveScope}:${scopeId ?? ""}:${activeThemeId}:${trialKey}:${syncRev}:${settingsResetRev}`;

  return {
    effectiveScope, scopeId, scopeOptions, customThemes, scopeData,
    trialDraft, trialMatchesScope, overlayedScope, effective, resolution,
    activeThemeId, themeSchema, settingsFormKey,
    bumpLocalRev, bumpSettingsResetRev, handleThemeSettingsChange, handleResetThemeSettings,
  };
}
