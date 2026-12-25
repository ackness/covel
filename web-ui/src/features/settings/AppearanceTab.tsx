import { Check, Download, Moon, Plus, RotateCcw, Sun, Trash2, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { resolveTheme } from "@/api/client.ts";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { PanelSection, SettingRow, StatusBadge, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { Slider } from "@/components/ui/slider.tsx";
import {
  APPEARANCE_LIMITS, CUSTOM_PREFIX, FONT_PRESETS, applyAppearanceToElement, colorToHex,
  exportCustomThemeJson, hasDangerousCss, importCustomThemeJson, loadAppearance, loadCustomThemes,
  saveAppearance, saveCustomThemes, slugThemeId, type AppearanceOverrides, type CustomTheme, type FontPreset,
} from "@/lib/headless.ts";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

const COLOR_FIELDS = [
  { key: "ground", css: "--ground", label: "color_ground", fallback: "#0d0e12" },
  { key: "surface", css: "--surface", label: "color_surface", fallback: "#15171c" },
  { key: "text", css: "--text", label: "color_text", fallback: "#eceef2" },
  { key: "accent", css: "--accent", label: "color_accent", fallback: "#9b87f5" },
] as const;

type ColorKey = (typeof COLOR_FIELDS)[number]["key"];

function hexLuminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const l1 = hexLuminance(a);
  const l2 = hexLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function readComputedColors(overrides: AppearanceOverrides): Record<ColorKey, string> {
  const computed = typeof getComputedStyle === "function" ? getComputedStyle(document.documentElement) : null;
  const out = {} as Record<ColorKey, string>;
  for (const c of COLOR_FIELDS) {
    out[c.key] = colorToHex(overrides[c.key] ?? computed?.getPropertyValue(c.css), c.fallback);
  }
  return out;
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
  const { info, theme, activeMode, activeWorld, setTheme, reapplyAppearance, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const previewRef = useRef<HTMLDivElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const [localRev, setLocalRev] = useState(0);
  const [themeName, setThemeName] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [computedColors, setComputedColors] = useState<Record<ColorKey, string>>(() => readComputedColors(loadAppearance()));

  const resolution = useMemo(
    () => (info ? resolveTheme(info.themes, theme, activeWorld) : { active: "panel", own: "panel", meta: undefined, custom: undefined }),
    [info, theme, activeWorld, customThemesRev, localRev],
  );

  const storedOverrides = useMemo(() => {
    void syncRev;
    void localRev;
    return loadAppearance();
  }, [syncRev, localRev]);

  const effective = useMemo<AppearanceOverrides>(
    () => ({ ...resolution.custom?.overrides, ...storedOverrides }),
    [resolution.custom, storedOverrides],
  );

  const customThemes = useMemo(() => {
    void syncRev;
    void customThemesRev;
    void localRev;
    return loadCustomThemes();
  }, [syncRev, customThemesRev, localRev]);

  useEffect(() => {
    if (previewRef.current) applyAppearanceToElement(previewRef.current, effective);
    const frame = requestAnimationFrame(() => setComputedColors(readComputedColors(effective)));
    return () => cancelAnimationFrame(frame);
  }, [effective, theme, activeMode]);

  if (!info) return null;

  const commitOverrides = (patch: Partial<AppearanceOverrides>) => {
    const next: AppearanceOverrides = { ...loadAppearance(), ...patch };
    for (const k of Object.keys(next) as (keyof AppearanceOverrides)[]) {
      if (next[k] === undefined) delete next[k];
    }
    saveAppearance(next);
    const merged: AppearanceOverrides = { ...resolution.custom?.overrides, ...next };
    applyAppearanceToElement(document.documentElement, merged);
    if (previewRef.current) applyAppearanceToElement(previewRef.current, merged);
    setComputedColors(readComputedColors(merged));
    setLocalRev((n) => n + 1);
    reapplyAppearance();
  };

  const selectTheme = (nextTheme: string) => {
    setErrorMsg("");
    saveAppearance({});
    setTheme(nextTheme);
    setLocalRev((n) => n + 1);
    reapplyAppearance();
    onThemesChanged();
  };

  const handleReset = () => {
    const base = theme.startsWith(CUSTOM_PREFIX) ? (resolution.active ?? "panel") : theme;
    selectTheme(base);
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
    const overrides: AppearanceOverrides = { ...effective };
    if (overrides.font === "default") delete overrides.font;
    const created: CustomTheme = {
      id: slugThemeId(name, list.map((item) => item.id)),
      name,
      base: resolution.active ?? "panel",
      mode: activeMode,
      overrides,
    };
    saveCustomThemes([created, ...list]);
    setThemeName("");
    setErrorMsg("");
    selectTheme(`${CUSTOM_PREFIX}${created.id}`);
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
    selectTheme(`${CUSTOM_PREFIX}${res.theme.id}`);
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
    if (theme === `${CUSTOM_PREFIX}${item.id}`) {
      selectTheme(item.base || "panel");
    } else {
      setLocalRev((n) => n + 1);
      onThemesChanged();
    }
  };

  const ratio = contrastRatio(computedColors.ground, computedColors.text);
  const ratioTone = ratio >= 4.5 ? "success" : ratio >= 3 ? "warning" : "danger";
  const fontVal: FontPreset = effective.font ?? "default";
  const fontSize = effective.fontSize ?? 17;
  const lineHeight = effective.lineHeight ?? 1.9;
  const spacing = effective.spacing ?? 1;

  return (
    <div className="space-y-6">
      <PanelSection
        title={t("theme")}
        action={
          <Button variant="outline" size="sm" onClick={handleReset}>
            <RotateCcw aria-hidden="true" />
            {t("reset_theme")}
          </Button>
        }
      >
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <button
            type="button"
            aria-pressed={theme === "follow"}
            onClick={() => selectTheme("follow")}
            className={cn(
              "flex cursor-pointer items-center justify-between gap-2 rounded-md border px-3 py-2 text-start text-xs font-medium transition-colors hover:bg-accent/50 active:scale-[0.985]",
              theme === "follow" ? "border-primary bg-primary/10 text-foreground ring-1 ring-primary/30" : "border-border bg-card text-foreground",
            )}
          >
            <span className="truncate">{t("follow_world")}</span>
            {theme === "follow" ? <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" /> : null}
          </button>

          {info.themes.map((item) => {
            const active = theme === item.id;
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
      </PanelSection>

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
                    value={computedColors[c.key]}
                    onChange={(e) => commitOverrides({ [c.key]: e.target.value })}
                    className="h-7 w-10 shrink-0 cursor-pointer rounded-sm border border-input bg-transparent p-0.5"
                  />
                  <span className="covel-tabular truncate text-xs text-muted-foreground">{computedColors[c.key]}</span>
                </div>
              </label>
            ))}
          </div>

          <div className="flex items-center justify-end gap-2">
            <StatusBadge tone={ratioTone} className="covel-tabular">
              {`${ratio.toFixed(1)}:1`}
            </StatusBadge>
          </div>
        </div>
      </PanelSection>

      <Separator />

      <PanelSection title={t("my_themes")}>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={themeName}
            maxLength={40}
            placeholder={t("theme_name_placeholder")}
            aria-label={t("theme_name")}
            onChange={(e) => setThemeName(e.target.value)}
            className="min-w-[10rem] flex-1"
          />
          <Button variant="primary" size="sm" onClick={handleSaveCustom}>
            <Plus aria-hidden="true" />
            {t("save_theme")}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => importInputRef.current?.click()}>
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
        </div>

        {errorMsg ? <Alert variant="destructive">{errorMsg}</Alert> : null}

        {customThemes.length > 0 ? (
          <div className="space-y-2">
            {customThemes.map((item) => {
              const active = theme === `${CUSTOM_PREFIX}${item.id}`;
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
                      onClick={() => {
                        const url = URL.createObjectURL(new Blob([exportCustomThemeJson(item)], { type: "application/json" }));
                        const a = document.createElement("a");
                        a.href = url;
                        a.download = `${item.id}.json`;
                        a.click();
                        setTimeout(() => URL.revokeObjectURL(url), 1000);
                      }}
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
