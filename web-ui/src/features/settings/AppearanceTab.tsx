import type { Json } from "#kernel";
import { Check, Download, Moon, Plus, RotateCcw, Sun, Trash2, Upload, Wand2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { postApi, resolveTheme } from "@/api/client.ts";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { PanelSection, SettingRow, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { SchemaForm } from "@/components/SchemaForm.tsx";
import { SegmentedControl, type SegmentOption } from "@/components/SegmentedControl.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { Slider } from "@/components/ui/slider.tsx";
import {
  APPEARANCE_LIMITS, CUSTOM_PREFIX, DEFAULT_THEME_ID, FONT_PRESETS,
  applyAppearanceToElement, colorToHex, contrastRatio, exportCustomThemeJson, hasDangerousCss,
  importCustomThemeJson, loadAppearance, loadCustomThemes, loadScopedAppearance, loadThemeSettings,
  resolveEffectiveAppearance, saveAppearance, saveCustomThemes, saveScopedAppearance,
  slugThemeId, stripColorOverrides,
  type AppearanceOverrides, type AppearanceScope, type CustomTheme, type FontPreset, type ScopedAppearance,
} from "@/lib/headless.ts";
import {
  applyTrialOverlay, clearScopedThemeSettings, computeThemeSettingDelta, isBuiltinTheme,
  resolveParentThemeSettings, themeSettingsToSchema, updateScopedThemeSettings,
} from "@/lib/theme-rescue.ts";
import { cn, downloadBlob } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

const COLOR_FIELDS = [
  { key: "ground", css: "--ground", label: "color_ground", fallback: "#0d0e12" },
  { key: "surface", css: "--surface", label: "color_surface", fallback: "#15171c" },
  { key: "text", css: "--text", label: "color_text", fallback: "#eceef2" },
  { key: "accent", css: "--accent", label: "color_accent", fallback: "#9b87f5" },
] as const;

type ColorKey = (typeof COLOR_FIELDS)[number]["key"];

function readComputedColors(
  overrides: AppearanceOverrides,
  activeMode: "dark" | "light",
): { raw: Record<ColorKey, string>; hex: Record<ColorKey, string>; pageBase: string } {
  const computed = getComputedStyle(document.documentElement);
  const pageBase = activeMode === "light" ? "#ffffff" : "#000000";
  const raw = {} as Record<ColorKey, string>;
  for (const c of COLOR_FIELDS) {
    raw[c.key] = (overrides[c.key] ?? computed.getPropertyValue(c.css).trim()) || c.fallback;
  }
  const groundHex = colorToHex(raw.ground, COLOR_FIELDS[0].fallback, pageBase);
  const surfaceHex = colorToHex(raw.surface, COLOR_FIELDS[1].fallback, groundHex);
  const hex: Record<ColorKey, string> = {
    ground: groundHex,
    surface: surfaceHex,
    text: colorToHex(raw.text, COLOR_FIELDS[2].fallback, surfaceHex),
    accent: colorToHex(raw.accent, COLOR_FIELDS[3].fallback, surfaceHex),
  };
  return { raw, hex, pageBase };
}

export function AppearanceTab({
  syncRev,
  customThemesRev,
  onThemesChanged,
}: {
  syncRev: number;
  customThemesRev: number;
  onThemesChanged: () => void;
}) {
  const {
    info, language, theme, mode, activeMode, activeWorld, gameId, themeTrial, appearanceRev,
    setTheme, setMode, reapplyAppearance, startThemeTrial, updateThemeTrialOverrides,
    updateThemeTrialSettings, clearThemeTrialSettings, cancelThemeTrial, refreshStart,
    closeSettings, navigateStudio, t,
  } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const previewRef = useRef<HTMLDivElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const [scope, setScope] = useState<AppearanceScope>("global");
  const [localRev, setLocalRev] = useState(0);
  const [settingsResetRev, setSettingsResetRev] = useState(0);
  const [themeName, setThemeName] = useState("");
  const [openingStudio, setOpeningStudio] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [computedColors, setComputedColors] = useState(() => readComputedColors(loadAppearance(), activeMode));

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
    const globalOverrides = loadAppearance();
    const globalThemeSettings = loadThemeSettings();
    const worldScope = activeWorld ? loadScopedAppearance("world", activeWorld.id) : undefined;
    const gameScope = gameId ? loadScopedAppearance("game", gameId) : undefined;
    return { globalOverrides, globalThemeSettings, worldScope, gameScope };
  }, [syncRev, localRev, appearanceRev, activeWorld, gameId]);

  const trialDraft = themeTrial?.draft ?? null;
  const trialMatchesScope = Boolean(
    trialDraft && trialDraft.scope === effectiveScope && trialDraft.scopeId === scopeId,
  );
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
      worldScope: overlayedScope.worldScope,
      gameScope: overlayedScope.gameScope,
      customThemes,
    });
  }, [info, mode, overlayedScope, activeWorld, customThemes]);

  const activeOverrides = effective?.overrides ?? {};
  const resolution = effective?.resolution ?? { active: DEFAULT_THEME_ID, own: DEFAULT_THEME_ID, meta: undefined, custom: undefined };
  const overlayedGlobalTheme = trialDraft?.scope === "global" ? trialDraft.theme : theme;
  const overlayedWorldTheme =
    trialDraft?.scope === "world" && activeWorld && trialDraft.scopeId === activeWorld.id
      ? trialDraft.theme
      : scopeData.worldScope?.theme;
  const overlayedGameTheme =
    trialDraft?.scope === "game" && gameId && trialDraft.scopeId === gameId
      ? trialDraft.theme
      : scopeData.gameScope?.theme;
  const selectedThemeInScope =
    effectiveScope === "game"
      ? (overlayedGameTheme ?? overlayedWorldTheme ?? overlayedGlobalTheme)
      : effectiveScope === "world"
        ? (overlayedWorldTheme ?? overlayedGlobalTheme)
        : overlayedGlobalTheme;
  const scopeMode = effective?.mode ?? activeMode;
  const ownScopedMode = effectiveScope === "game" ? scopeData.gameScope?.mode : effectiveScope === "world" ? scopeData.worldScope?.mode : undefined;
  const scopeDualMode = (resolution.meta?.modes.length ?? 1) > 1;

  const activeThemeId = resolution.active ?? DEFAULT_THEME_ID;
  const activeSettingsSpecs = resolution.meta?.settings;
  const themeSchema = useMemo(
    () => (activeSettingsSpecs && Object.keys(activeSettingsSpecs).length > 0 ? themeSettingsToSchema(activeSettingsSpecs) : null),
    [activeSettingsSpecs],
  );

  useEffect(() => {
    if (previewRef.current) applyAppearanceToElement(previewRef.current, activeOverrides);
    const frame = requestAnimationFrame(() => setComputedColors(readComputedColors(activeOverrides, scopeMode)));
    return () => cancelAnimationFrame(frame);
  }, [activeOverrides, selectedThemeInScope, scopeMode]);

  if (!info) return null;

  const scopeOptions: SegmentOption<AppearanceScope>[] = [
    { value: "global", label: t("scope_global") },
    ...(activeWorld ? [{ value: "world" as const, label: t("scope_world") }] : []),
    ...(gameId ? [{ value: "game" as const, label: t("scope_game") }] : []),
  ];

  const writeScoped = (updater: (cur: ScopedAppearance) => ScopedAppearance) => {
    if (effectiveScope === "global" || !scopeId) return;
    const cur = loadScopedAppearance(effectiveScope, scopeId) ?? {};
    const next = updater(cur);
    saveScopedAppearance(effectiveScope, scopeId, Object.keys(next).length > 0 ? next : undefined);
  };

  const commitOverrides = (patch: Partial<AppearanceOverrides>) => {
    if (trialMatchesScope) {
      updateThemeTrialOverrides(patch);
      setLocalRev((n) => n + 1);
      return;
    }
    if (effectiveScope === "global") {
      const next: AppearanceOverrides = { ...loadAppearance(), ...patch };
      for (const k of Object.keys(next) as (keyof AppearanceOverrides)[]) {
        if (next[k] === undefined) delete next[k];
      }
      saveAppearance(next);
      const merged: AppearanceOverrides = { ...resolution.custom?.overrides, ...next };
      applyAppearanceToElement(document.documentElement, merged);
      if (previewRef.current) applyAppearanceToElement(previewRef.current, merged);
      setComputedColors(readComputedColors(merged, scopeMode));
    } else {
      writeScoped((cur) => {
        const nextOv: AppearanceOverrides = { ...cur.overrides, ...patch };
        for (const k of Object.keys(nextOv) as (keyof AppearanceOverrides)[]) {
          if (nextOv[k] === undefined) delete nextOv[k];
        }
        const rest = { ...cur };
        if (Object.keys(nextOv).length > 0) rest.overrides = nextOv;
        else delete rest.overrides;
        return rest;
      });
    }
    setLocalRev((n) => n + 1);
    reapplyAppearance();
  };

  const selectTheme = (nextTheme: string, opts?: { clearAllOverrides?: boolean }) => {
    setErrorMsg("");
    const resolved = resolveTheme(info.themes, nextTheme, activeWorld);
    const shouldTrial = Boolean(nextTheme.startsWith(CUSTOM_PREFIX) || (resolved.active && !isBuiltinTheme(resolved.active)));

    if (shouldTrial) {
      startThemeTrial({
        scope: effectiveScope,
        scopeId,
        theme: nextTheme,
        ...(opts?.clearAllOverrides ? { clearAllOverrides: true } : {}),
      });
      setLocalRev((n) => n + 1);
      setSettingsResetRev((n) => n + 1);
      onThemesChanged();
      return;
    }

    if (effectiveScope === "global") {
      saveAppearance(opts?.clearAllOverrides ? {} : stripColorOverrides(loadAppearance()));
      setTheme(nextTheme);
    } else {
      writeScoped((cur) => {
        const preserved = opts?.clearAllOverrides ? {} : stripColorOverrides(cur.overrides ?? {});
        const next: ScopedAppearance = { ...cur, theme: nextTheme };
        if (Object.keys(preserved).length > 0) next.overrides = preserved;
        else delete next.overrides;
        return next;
      });
    }

    cancelThemeTrial({ scope: effectiveScope, scopeId });
    setLocalRev((n) => n + 1);
    setSettingsResetRev((n) => n + 1);
    reapplyAppearance();
    onThemesChanged();
  };

  const handleReset = () => {
    if (effectiveScope === "global") {
      cancelThemeTrial({ scope: "global" });
      const committed = resolveTheme(info.themes, theme, activeWorld);
      const base = theme.startsWith(CUSTOM_PREFIX) ? (committed.active ?? DEFAULT_THEME_ID) : theme;
      saveAppearance({});
      setTheme(base);
      setLocalRev((n) => n + 1);
      setSettingsResetRev((n) => n + 1);
      reapplyAppearance();
      onThemesChanged();
    } else if (scopeId) {
      saveScopedAppearance(effectiveScope, scopeId, undefined);
      cancelThemeTrial({ scope: effectiveScope, scopeId });
      setLocalRev((n) => n + 1);
      setSettingsResetRev((n) => n + 1);
      reapplyAppearance();
    }
    toast({ title: t("reset_theme"), variant: "success", durationMs: 2200 });
  };

  const handleThemeSettingsChange = (nextValues: Record<string, Json>) => {
    if (!activeSettingsSpecs || !effective) return;
    const parentValues = resolveParentThemeSettings({
      scope: effectiveScope,
      themeId: activeThemeId,
      specs: activeSettingsSpecs,
      useWorldStyle: effective.useWorldStyle,
      worldThemeSettings: activeWorld?.themeSettings,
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
      const delta = computeThemeSettingDelta({
        scope: effectiveScope,
        specs: activeSettingsSpecs,
        nextValues,
        parentValues,
        prevOwn,
      });
      updateThemeTrialSettings(activeThemeId, delta);
      setLocalRev((n) => n + 1);
      return;
    }
    updateScopedThemeSettings({
      scope: effectiveScope,
      scopeId,
      themeId: activeThemeId,
      specs: activeSettingsSpecs,
      nextValues,
      parentValues,
    });
    setLocalRev((n) => n + 1);
    reapplyAppearance();
  };

  const handleResetThemeSettings = () => {
    if (trialMatchesScope) {
      clearThemeTrialSettings(activeThemeId);
      setLocalRev((n) => n + 1);
      setSettingsResetRev((n) => n + 1);
      toast({ title: t("theme_settings_reset"), variant: "success", durationMs: 2200 });
      return;
    }
    clearScopedThemeSettings(effectiveScope, scopeId, activeThemeId);
    setLocalRev((n) => n + 1);
    setSettingsResetRev((n) => n + 1);
    reapplyAppearance();
    toast({ title: t("theme_settings_reset"), variant: "success", durationMs: 2200 });
  };

  const handleSaveCustom = () => {
    const name = themeName.trim();
    if (!name || hasDangerousCss(name)) {
      setErrorMsg(t("theme_name_required"));
      return;
    }
    const list = loadCustomThemes();
    if (list.length >= APPEARANCE_LIMITS.maxThemes) {
      setErrorMsg(t("theme_limit_reached"));
      return;
    }
    const overrides: AppearanceOverrides = { ...activeOverrides };
    if (overrides.font === "default") delete overrides.font;
    const created: CustomTheme = {
      id: slugThemeId(name, list.map((item) => item.id)),
      name,
      base: resolution.active ?? DEFAULT_THEME_ID,
      mode: activeMode,
      overrides,
    };
    saveCustomThemes([created, ...list]);
    setThemeName("");
    setErrorMsg("");
    selectTheme(`${CUSTOM_PREFIX}${created.id}`, { clearAllOverrides: true });
    toast({ title: t("theme_saved"), variant: "success" });
  };

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    setErrorMsg("");
    if (file.size > APPEARANCE_LIMITS.maxJsonChars) {
      setErrorMsg(t("theme_import_rejected"));
      return;
    }
    const list = loadCustomThemes();
    if (list.length >= APPEARANCE_LIMITS.maxThemes) {
      setErrorMsg(t("theme_limit_reached"));
      return;
    }
    const res = importCustomThemeJson(await file.text(), list.map((item) => item.id));
    if (!res.ok) {
      setErrorMsg(t("theme_import_rejected"));
      return;
    }
    saveCustomThemes([res.theme, ...list]);
    selectTheme(`${CUSTOM_PREFIX}${res.theme.id}`, { clearAllOverrides: true });
    toast({ title: t("theme_imported"), variant: "success" });
  };

  const handleDeleteCustom = async (item: CustomTheme) => {
    const ok = await confirm({
      title: `${t("delete")}: ${item.name}`,
      confirmLabel: t("delete"),
      cancelLabel: t("cancel"),
      variant: "destructive",
    });
    if (!ok) return;
    saveCustomThemes(loadCustomThemes().filter((entry) => entry.id !== item.id));
    const customRef = `${CUSTOM_PREFIX}${item.id}`;
    if (trialDraft?.theme === customRef) cancelThemeTrial();
    const persistedSelected =
      effectiveScope === "game"
        ? (scopeData.gameScope?.theme ?? scopeData.worldScope?.theme ?? theme)
        : effectiveScope === "world"
          ? (scopeData.worldScope?.theme ?? theme)
          : theme;
    if (persistedSelected === customRef) {
      selectTheme(item.base || DEFAULT_THEME_ID);
    } else {
      setLocalRev((n) => n + 1);
      onThemesChanged();
    }
  };

  const ratio = contrastRatio(computedColors.raw.ground, computedColors.raw.text, computedColors.pageBase);
  const ratioTone = ratio >= 4.5 ? "success" : ratio >= 3 ? "warning" : "danger";
  const ratioGrade = ratio >= 7 ? " AAA" : ratio >= 4.5 ? " AA" : "";
  const fontVal: FontPreset = activeOverrides.font ?? "default";
  const fontSize = activeOverrides.fontSize ?? 17;
  const lineHeight = activeOverrides.lineHeight ?? 1.9;
  const spacing = activeOverrides.spacing ?? 1;

  const openThemeInStudio = async () => {
    if (openingStudio || !info.canAuthorWorlds || info.publicMode) return;
    setOpeningStudio(true);
    setErrorMsg("");
    try {
      const modeArg = resolution.meta?.editable ? "edit" : "clone";
      const res = await postApi<{ id: string }>("/studio", { kind: "theme", mode: modeArg, sourceSlug: activeThemeId, language });
      if ("id" in res) {
        await refreshStart();
        closeSettings();
        navigateStudio(res.id);
      } else {
        setErrorMsg(res.error.message || t(res.error.code));
      }
    } finally {
      setOpeningStudio(false);
    }
  };

  return (
    <div className="space-y-6" data-slot="appearance-tab">
      {scopeOptions.length > 1 ? (
        <div className="space-y-1.5" data-slot="appearance-scope">
          <SegmentedControl
            options={scopeOptions}
            value={effectiveScope}
            onValueChange={(next) => {
              setScope(next);
              setSettingsResetRev((n) => n + 1);
            }}
            aria-label={t("appearance")}
            size="sm"
          />
          <p className="text-xs text-muted-foreground">{t("theme_scope_hint")}</p>
        </div>
      ) : null}

      <PanelSection
        title={t("theme")}
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            {info.canAuthorWorlds && !info.publicMode ? (
              <Button variant="secondary" size="sm" loading={openingStudio} onClick={() => void openThemeInStudio()}>
                <Wand2 aria-hidden="true" />
                {t(resolution.meta?.editable ? "studio_edit" : "studio_clone")}
              </Button>
            ) : null}
            <Button variant="outline" size="sm" onClick={handleReset}>
              <RotateCcw aria-hidden="true" />
              {t("reset_theme")}
            </Button>
          </div>
        }
      >
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <button
            type="button"
            aria-pressed={selectedThemeInScope === "follow"}
            onClick={() => selectTheme("follow")}
            className={cn(
              "flex cursor-pointer items-center justify-between gap-2 rounded-md border px-3 py-2 text-start text-xs font-medium transition-colors hover:bg-accent/50 active:scale-[0.985]",
              selectedThemeInScope === "follow" ? "border-primary bg-primary/10 text-foreground ring-1 ring-primary/30" : "border-border bg-card text-foreground",
            )}
          >
            <span className="truncate">{t("follow_world")}</span>
            {selectedThemeInScope === "follow" ? <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" /> : null}
          </button>

          {info.themes.map((item) => {
            const active = selectedThemeInScope === item.id;
            const dual = item.modes.length > 1;
            const darkOnly = !dual && item.modes[0] === "dark";
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => selectTheme(item.id)}
                className={cn(
                  "flex cursor-pointer items-center justify-between gap-2 rounded-md border px-3 py-2 text-start text-xs font-medium transition-colors hover:bg-accent/50 active:scale-[0.985]",
                  active ? "border-primary bg-primary/10 text-foreground ring-1 ring-primary/30" : "border-border bg-card text-foreground",
                )}
              >
                <span className="truncate">{item.title}</span>
                <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                  {dual ? (
                    <>
                      <Sun className="size-3" aria-hidden="true" />
                      <Moon className="size-3" aria-hidden="true" />
                    </>
                  ) : darkOnly ? (
                    <Moon className="size-3" aria-hidden="true" />
                  ) : (
                    <Sun className="size-3" aria-hidden="true" />
                  )}
                  {active ? <Check className="size-3.5 text-primary" aria-hidden="true" /> : null}
                </span>
              </button>
            );
          })}
        </div>

        {scopeDualMode ? (
          <SettingRow
            label={scopeMode === "dark" ? t("dark_mode") : t("light_mode")}
            className="pt-2"
            control={
              <div data-slot="appearance-mode">
                <SegmentedControl
                  size="sm"
                  aria-label={scopeMode === "dark" ? t("dark_mode") : t("light_mode")}
                  value={effectiveScope === "global" ? scopeMode : (ownScopedMode ?? "inherit")}
                  options={
                    effectiveScope === "global"
                      ? [
                          { value: "dark", label: t("dark_mode") },
                          { value: "light", label: t("light_mode") },
                        ]
                      : [
                          { value: "inherit", label: t("font_default") },
                          { value: "dark", label: t("dark_mode") },
                          { value: "light", label: t("light_mode") },
                        ]
                  }
                  onValueChange={(next) => {
                    if (effectiveScope === "global") {
                      setMode(next as "dark" | "light");
                    } else {
                      writeScoped((cur) => {
                        const rest = { ...cur };
                        if (next === "inherit") delete rest.mode;
                        else rest.mode = next as "dark" | "light";
                        return rest;
                      });
                    }
                    setLocalRev((n) => n + 1);
                    reapplyAppearance();
                  }}
                />
              </div>
            }
          />
        ) : null}
      </PanelSection>

      {themeSchema ? (
        <PanelSection
          title={t("theme_settings")}
          action={
            <Button variant="outline" size="xs" onClick={handleResetThemeSettings}>
              <RotateCcw aria-hidden="true" />
              {t("theme_settings_reset")}
            </Button>
          }
        >
          <SurfaceCard data-slot="theme-settings-section" className="py-1">
            <SchemaForm
              compact
              key={`${effectiveScope}:${scopeId ?? ""}:${activeThemeId}:${trialKey}:${syncRev}:${settingsResetRev}`}
              schema={themeSchema.schema}
              values={(effective?.themeSettings ?? {}) as Record<string, Json>}
              labels={themeSchema.labels}
              onChange={handleThemeSettingsChange}
            />
          </SurfaceCard>
        </PanelSection>
      ) : null}

      <div
        ref={previewRef}
        data-slot="appearance-preview"
        className="rounded-lg border border-border bg-[var(--ground)] p-4 text-[var(--text)] shadow-[var(--shadow-sm)]"
      >
        <div className="rounded-md border border-border bg-[var(--surface)] p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <strong className="text-sm font-semibold text-[var(--text)]">{t("preview_title")}</strong>
            <span className="covel-accent-fill rounded-full px-2.5 py-0.5 text-xs font-medium text-[var(--on-accent)]">
              {t("preview_accent")}
            </span>
          </div>
          <p className="covel-prose text-[var(--text)]">{t("preview_sample")}</p>
        </div>
      </div>

      <PanelSection title={t("appearance_customize")}>
        <div className="space-y-3">
          <SettingRow
            label={t("font_family")}
            htmlFor="appearance-font"
            control={
              <Select
                value={fontVal}
                onValueChange={(next) => {
                  const picked = next as FontPreset;
                  commitOverrides({
                    font: picked === "default" ? (resolution.custom?.overrides.font ? "default" : undefined) : picked,
                  });
                }}
              >
                <SelectTrigger id="appearance-font" aria-label={t("font_family")} className="w-full sm:w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FONT_PRESETS.map((preset) => (
                    <SelectItem key={preset} value={preset}>
                      {t(`font_${preset}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-foreground">{t("font_size")}</span>
                <span className="covel-tabular text-muted-foreground">{`${fontSize}px`}</span>
              </div>
              <Slider
                min={APPEARANCE_LIMITS.fontSize[0]}
                max={APPEARANCE_LIMITS.fontSize[1]}
                step={1}
                value={[fontSize]}
                aria-label={t("font_size")}
                onValueChange={(vals) => {
                  if (vals[0] !== undefined) commitOverrides({ fontSize: vals[0] });
                }}
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-foreground">{t("line_height")}</span>
                <span className="covel-tabular text-muted-foreground">{lineHeight.toFixed(2)}</span>
              </div>
              <Slider
                min={APPEARANCE_LIMITS.lineHeight[0]}
                max={APPEARANCE_LIMITS.lineHeight[1]}
                step={0.05}
                value={[lineHeight]}
                aria-label={t("line_height")}
                onValueChange={(vals) => {
                  if (vals[0] !== undefined) commitOverrides({ lineHeight: Number(vals[0].toFixed(2)) });
                }}
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-foreground">{t("reading_spacing")}</span>
                <span className="covel-tabular text-muted-foreground">{`${spacing.toFixed(2)}x`}</span>
              </div>
              <Slider
                min={APPEARANCE_LIMITS.spacing[0]}
                max={APPEARANCE_LIMITS.spacing[1]}
                step={0.05}
                value={[spacing]}
                aria-label={t("reading_spacing")}
                onValueChange={(vals) => {
                  if (vals[0] !== undefined) commitOverrides({ spacing: Number(vals[0].toFixed(2)) });
                }}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {COLOR_FIELDS.map((c) => (
              <label
                key={c.key}
                className="flex cursor-pointer flex-col gap-1.5 rounded-md border border-border bg-secondary/40 p-2.5 transition-colors hover:border-input"
              >
                <span className="text-xs font-medium text-foreground">{t(c.label)}</span>
                <div className="flex items-center gap-2">
                  <input
                    type="color"
                    aria-label={t(c.label)}
                    value={computedColors.hex[c.key]}
                    onChange={(e) => commitOverrides({ [c.key]: e.target.value })}
                    className="h-7 w-10 shrink-0 cursor-pointer rounded-sm border border-input bg-transparent p-0.5"
                  />
                  <span className="covel-tabular truncate text-xs text-muted-foreground">{computedColors.hex[c.key]}</span>
                </div>
              </label>
            ))}
          </div>

          <div className="flex items-center justify-end gap-2">
            <StatusBadge tone={ratioTone} className="covel-tabular" aria-label={`WCAG ${ratio.toFixed(1)}:1${ratioGrade}`}>
              {`${ratio.toFixed(1)}:1${ratioGrade}`}
            </StatusBadge>
          </div>
        </div>
      </PanelSection>

      <Separator />

      <PanelSection title={t("my_themes")}>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            handleSaveCustom();
          }}
        >
          <Input
            value={themeName}
            maxLength={40}
            placeholder={t("theme_name_placeholder")}
            aria-label={t("theme_name")}
            onChange={(e) => setThemeName(e.target.value)}
            className="min-w-[10rem] flex-1"
          />
          <Button type="submit" variant="primary" size="sm">
            <Plus aria-hidden="true" />
            {t("save_theme")}
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => importInputRef.current?.click()}>
            <Upload aria-hidden="true" />
            {t("import_theme")}
          </Button>
          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            hidden
            aria-label={t("import_theme")}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              void handleImportFile(file);
            }}
          />
        </form>

        {errorMsg ? <Alert variant="destructive">{errorMsg}</Alert> : null}

        {customThemes.length > 0 ? (
          <div className="space-y-2">
            {customThemes.map((item) => {
              const active = selectedThemeInScope === `${CUSTOM_PREFIX}${item.id}`;
              return (
                <SurfaceCard
                  key={item.id}
                  level={active ? "raised" : "surface"}
                  className={cn("flex flex-wrap items-center justify-between gap-2 py-2.5", active && "border-primary/60")}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <strong className="truncate text-sm font-medium text-foreground">{item.name}</strong>
                    {active ? <StatusBadge tone="active">{t("current")}</StatusBadge> : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {!active ? (
                      <Button variant="secondary" size="xs" onClick={() => selectTheme(`${CUSTOM_PREFIX}${item.id}`)}>
                        {t("use_theme")}
                      </Button>
                    ) : null}
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => downloadBlob(new Blob([exportCustomThemeJson(item)], { type: "application/json" }), `${item.id}.json`)}
                    >
                      <Download aria-hidden="true" />
                      {t("export_theme")}
                    </Button>
                    <Button variant="destructive" size="xs" onClick={() => void handleDeleteCustom(item)}>
                      <Trash2 aria-hidden="true" />
                      {t("delete")}
                    </Button>
                  </div>
                </SurfaceCard>
              );
            })}
          </div>
        ) : null}
      </PanelSection>
    </div>
  );
}
