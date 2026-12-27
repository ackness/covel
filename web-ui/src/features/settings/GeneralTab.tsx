import { Moon, Sun } from "lucide-react";
import { PanelSection, SettingRow } from "@/components/patterns.tsx";
import { SelectField } from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { CUSTOM_PREFIX, DEFAULT_THEME_ID, loadAppearance, loadCustomThemes, saveAppearance, stripColorOverrides } from "@/lib/headless.ts";
import { isBuiltinTheme } from "@/lib/theme-rescue.ts";
import { resolveTheme } from "@/api/client.ts";
import { useApp, type ReadingWidth } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

const LANGUAGE_LABELS: Record<string, string> = {
  en: "English",
  zh: "\u4e2d\u6587",
  ja: "\u65e5\u672c\u8a9e",
  ru: "\u0420\u0443\u0441\u0441\u043a\u0438\u0439",
};

export function languageDisplayName(code: string): string {
  if (LANGUAGE_LABELS[code]) return LANGUAGE_LABELS[code]!;
  try {
    return new Intl.DisplayNames(code, { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

export function GeneralTab({
  developerMode,
  onDeveloperChange,
  customThemesRev,
}: {
  developerMode: boolean;
  onDeveloperChange: (on: boolean) => void;
  customThemesRev: number;
}) {
  const {
    info, language, theme, activeMode, dualMode, readingWidth, activeWorld, themeTrial,
    setLanguage, setTheme, setEffectiveMode, setReadingWidth, reapplyAppearance,
    startThemeTrial, cancelThemeTrial, t,
  } = useApp();
  const { toast } = useToast();

  if (!info) return null;

  void customThemesRev;
  const customThemes = loadCustomThemes();
  const activeLanguage = info.languages.includes(language)
    ? language
    : (info.languages.find((c) => language.toLowerCase() === c.toLowerCase() || language.toLowerCase().startsWith(`${c.toLowerCase()}-`)) ?? info.languages[0] ?? "en");

  const currentTheme = themeTrial?.draft.scope === "global" ? themeTrial.draft.theme : theme;
  const validTheme =
    currentTheme === "follow" ||
    info.themes.some((item) => item.id === currentTheme) ||
    customThemes.some((item) => `${CUSTOM_PREFIX}${item.id}` === currentTheme)
      ? currentTheme
      : DEFAULT_THEME_ID;

  const notifySaved = () => toast({ title: t("saved"), variant: "success", durationMs: 2200 });

  return (
    <PanelSection title={t("general_settings")}>
      <div className="divide-y divide-border/70">
        <SettingRow
          label={t("language")}
          htmlFor="settings-language"
          control={
            <SelectField
              id="settings-language"
              aria-label={t("language")}
              className="w-full sm:w-48"
              value={activeLanguage}
              options={info.languages.map((code) => ({ value: code, label: languageDisplayName(code) }))}
              onValueChange={(next) => { setLanguage(next); notifySaved(); }}
            />
          }
        />

        <SettingRow
          label={t("theme")}
          htmlFor="settings-theme"
          control={
            <SelectField
              id="settings-theme"
              aria-label={t("theme")}
              className="w-full sm:w-48"
              value={validTheme}
              options={[
                { value: "follow", label: t("follow_world") },
                ...info.themes.map((item) => ({ value: item.id, label: item.title })),
                ...customThemes.map((item) => ({ value: `${CUSTOM_PREFIX}${item.id}`, label: item.name })),
              ]}
              onValueChange={(next) => {
                const resolved = resolveTheme(info.themes, next, activeWorld);
                const needsTrial = Boolean(next.startsWith(CUSTOM_PREFIX) || (resolved.active && !isBuiltinTheme(resolved.active)));
                if (needsTrial) startThemeTrial({ scope: "global", theme: next });
                else {
                  cancelThemeTrial({ scope: "global" });
                  saveAppearance(stripColorOverrides(loadAppearance()));
                  setTheme(next);
                  reapplyAppearance();
                  notifySaved();
                }
              }}
            />
          }
        />

        {dualMode ? (
          <SettingRow
            label={activeMode === "dark" ? t("dark_mode") : t("light_mode")}
            htmlFor="settings-mode"
            control={
              <div className="flex items-center gap-2">
                <Sun className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <Switch
                  id="settings-mode"
                  checked={activeMode === "dark"}
                  aria-label={activeMode === "dark" ? t("light_mode") : t("dark_mode")}
                  onCheckedChange={(checked) => {
                    setEffectiveMode(checked ? "dark" : "light");
                    notifySaved();
                  }}
                />
                <Moon className="size-3.5 text-muted-foreground" aria-hidden="true" />
              </div>
            }
          />
        ) : null}

        <SettingRow
          label={t("reading_width")}
          htmlFor="settings-width"
          control={
            <SelectField
              id="settings-width"
              aria-label={t("reading_width")}
              className="w-full sm:w-48"
              value={readingWidth}
              options={[
                { value: "narrow", label: t("width_narrow") },
                { value: "normal", label: t("width_normal") },
                { value: "wide", label: t("width_wide") },
              ]}
              onValueChange={(next) => { setReadingWidth(next as ReadingWidth); notifySaved(); }}
            />
          }
        />

        {info.canDebug ? (
          <SettingRow
            label={t("developer_mode")}
            htmlFor="settings-developer-mode"
            control={
              <Switch
                id="settings-developer-mode"
                checked={developerMode}
                aria-label={t("developer_mode")}
                onCheckedChange={(checked) => {
                  localStorage.setItem("developerMode", checked ? "1" : "0");
                  onDeveloperChange(checked);
                  notifySaved();
                }}
              />
            }
          />
        ) : null}
      </div>
    </PanelSection>
  );
}
