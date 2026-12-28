import type { Json } from "#kernel";
import { Check, Download, Moon, Plus, RotateCcw, Sun, Trash2, Upload, Wand2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { postApi, resolveTheme } from "@/api/client.ts";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { PanelSection, SettingRow, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { SchemaForm } from "@/components/SchemaForm.tsx";
import { SegmentedControl } from "@/components/SegmentedControl.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { SelectField } from "@/components/ui/select.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { Slider } from "@/components/ui/slider.tsx";
import {
  APPEARANCE_LIMITS, CUSTOM_PREFIX, DEFAULT_THEME_ID, FONT_PRESETS,
  applyAppearanceToElement, colorToHex, contrastRatio, exportCustomThemeJson, hasDangerousCss,
  importCustomThemeJson, loadAppearance, loadCustomThemes, loadScopedAppearance,
  saveAppearance, saveCustomThemes, saveScopedAppearance, slugThemeId, stripColorOverrides,
  type AppearanceOverrides, type AppearanceScope, type CustomTheme, type FontPreset, type ScopedAppearance,
} from "@/lib/headless.ts";
import { isBuiltinTheme } from "@/lib/theme-rescue.ts";
import { useScopedTheme } from "@/hooks/use-scoped-theme.ts";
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
    info, language, theme, activeMode, activeWorld, gameId,
    setTheme, setMode, reapplyAppearance, startThemeTrial, updateThemeTrialOverrides,
    cancelThemeTrial, refreshStart, closeSettings, navigateStudio, t,
  } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const previewRef = useRef<HTMLDivElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const [scope, setScope] = useState<AppearanceScope>("global");
  const [themeName, setThemeName] = useState("");
  const [openingStudio, setOpeningStudio] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [computedColors, setComputedColors] = useState(() => readComputedColors(loadAppearance(), activeMode));

  const {
    effectiveScope, scopeId, scopeOptions, customThemes, scopeData,
    trialDraft, trialMatchesScope, effective, resolution,
    activeThemeId, themeSchema, settingsFormKey,
    bumpLocalRev, bumpSettingsResetRev, handleThemeSettingsChange, handleResetThemeSettings,
  } = useScopedTheme(scope, syncRev, customThemesRev);

  const activeOverrides = effective?.overrides ?? {};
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

  useEffect(() => {
    if (previewRef.current) applyAppearanceToElement(previewRef.current, activeOverrides);
    const frame = requestAnimationFrame(() => setComputedColors(readComputedColors(activeOverrides, scopeMode)));
    return () => cancelAnimationFrame(frame);
  }, [activeOverrides, selectedThemeInScope, scopeMode]);

  if (!info) return null;

  const writeScoped = (updater: (cur: ScopedAppearance) => ScopedAppearance) => {
    if (effectiveScope === "global" || !scopeId) return;
    const cur = loadScopedAppearance(effectiveScope, scopeId) ?? {};
    const next = updater(cur);
    saveScopedAppearance(effectiveScope, scopeId, Object.keys(next).length > 0 ? next : undefined);
  };

  const commitOverrides = (patch: Partial<AppearanceOverrides>) => {
    if (trialMatchesScope) {
      updateThemeTrialOverrides(patch);
      bumpLocalRev();
      return;
    }
    const mergeOv = (base: AppearanceOverrides | undefined) => {
      const next: AppearanceOverrides = { ...base, ...patch };
      for (const k of Object.keys(next) as (keyof AppearanceOverrides)[]) if (next[k] === undefined) delete next[k];
      return next;
    };
    if (effectiveScope === "global") {
      const next = mergeOv(loadAppearance());
      saveAppearance(next);
      const merged: AppearanceOverrides = { ...resolution.custom?.overrides, ...next };
      applyAppearanceToElement(document.documentElement, merged);
      if (previewRef.current) applyAppearanceToElement(previewRef.current, merged);
      setComputedColors(readComputedColors(merged, scopeMode));
    } else {
      writeScoped((cur) => {
        const nextOv = mergeOv(cur.overrides);
        const rest = { ...cur };
        if (Object.keys(nextOv).length > 0) rest.overrides = nextOv;
        else delete rest.overrides;
        return rest;
      });
    }
    bumpLocalRev();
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
      bumpLocalRev();
      bumpSettingsResetRev();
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
    bumpLocalRev();
    bumpSettingsResetRev();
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
      onThemesChanged();
    } else if (scopeId) {
      saveScopedAppearance(effectiveScope, scopeId, undefined);
      cancelThemeTrial({ scope: effectiveScope, scopeId });
    }
    bumpLocalRev();
    bumpSettingsResetRev();
    reapplyAppearance();
    toast({ title: t("reset_theme"), variant: "success", durationMs: 2200 });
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
      bumpLocalRev();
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
              bumpSettingsResetRev();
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
          {([
            { id: "follow", title: t("follow_world"), modes: undefined },
            ...info.themes,
          ] as const).map((item) => {
            const active = selectedThemeInScope === item.id;
            const dual = (item.modes?.length ?? 0) > 1;
            const darkOnly = item.modes && !dual && item.modes[0] === "dark";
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
                  {dual ? (<><Sun className="size-3" aria-hidden="true" /><Moon className="size-3" aria-hidden="true" /></>) : darkOnly ? <Moon className="size-3" aria-hidden="true" /> : item.modes ? <Sun className="size-3" aria-hidden="true" /> : null}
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
                    bumpLocalRev();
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
              key={settingsFormKey}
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
              <SelectField
                id="appearance-font"
                aria-label={t("font_family")}
                className="w-full sm:w-48"
                value={fontVal}
                options={FONT_PRESETS.map((preset) => ({ value: preset, label: t(`font_${preset}`) }))}
                onValueChange={(next) => {
                  const picked = next as FontPreset;
                  commitOverrides({ font: picked === "default" ? (resolution.custom?.overrides.font ? "default" : undefined) : picked });
                }}
              />
            }
          />

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            {([
              ["fontSize", "font_size", fontSize, `${fontSize}px`, APPEARANCE_LIMITS.fontSize, 1],
              ["lineHeight", "line_height", lineHeight, lineHeight.toFixed(2), APPEARANCE_LIMITS.lineHeight, 0.05],
              ["spacing", "reading_spacing", spacing, `${spacing.toFixed(2)}x`, APPEARANCE_LIMITS.spacing, 0.05],
            ] as const).map(([key, labelKey, val, formatted, [min, max], step]) => (
              <div key={key} className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground">{t(labelKey)}</span>
                  <span className="covel-tabular text-muted-foreground">{formatted}</span>
                </div>
                <Slider
                  min={min}
                  max={max}
                  step={step}
                  value={[val]}
                  aria-label={t(labelKey)}
                  onValueChange={(vals) => {
                    if (vals[0] !== undefined) commitOverrides({ [key]: step === 1 ? vals[0] : Number(vals[0].toFixed(2)) });
                  }}
                />
              </div>
            ))}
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
