import { Moon, Sun } from "lucide-react";
import { PanelSection, SettingRow } from "@/components/patterns.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { CUSTOM_PREFIX, DEFAULT_THEME_ID, loadAppearance, loadCustomThemes, loadThemeSettings, saveAppearance, stripColorOverrides } from "@/lib/headless.ts";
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

function languageDisplayName(code: string): string {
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
    info, language, theme, mode, activeMode, dualMode, readingWidth, activeWorld,
    setLanguage, setTheme, setMode, setReadingWidth, reapplyAppearance, startThemeTrial, keepThemeTrial, t,
  } = useApp();
  const { toast } = useToast();

  if (!info) return null;

  void customThemesRev;
  const customThemes = loadCustomThemes();
  const activeLanguage = info.languages.includes(language)
    ? language
    : (info.languages.find((c) => language.toLowerCase() === c.toLowerCase() || language.toLowerCase().startsWith(`${c.toLowerCase()}-`)) ?? info.languages[0] ?? "en");

  const validTheme =
    theme === "follow" ||
    info.themes.some((item) => item.id === theme) ||
    customThemes.some((item) => `${CUSTOM_PREFIX}${item.id}` === theme)
      ? theme
      : DEFAULT_THEME_ID;

  const notifySaved = () => toast({ title: t("saved"), variant: "success", durationMs: 2200 });

  return (
    <PanelSection title={t("settings")}>
      <div className="divide-y divide-border/70">
        <SettingRow
          label={t("language")}
          htmlFor="settings-language"
          control={
            <Select
              value={activeLanguage}
              onValueChange={(next) => {
                setLanguage(next);
                notifySaved();
              }}
            >
              <SelectTrigger id="settings-language" aria-label={t("language")} className="w-full sm:w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {info.languages.map((code) => (
                  <SelectItem key={code} value={code}>
                    {languageDisplayName(code)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />

        <SettingRow
          label={t("theme")}
          htmlFor="settings-theme"
          control={
            <Select
              value={validTheme}
              onValueChange={(next) => {
                const prevOverrides = loadAppearance();
                const prevSettings = loadThemeSettings();
                const resolved = resolveTheme(info.themes, next, activeWorld);
                const needsTrial = Boolean(next.startsWith(CUSTOM_PREFIX) || (resolved.active && !isBuiltinTheme(resolved.active)));
                if (needsTrial) {
                  startThemeTrial({
                    scope: "global",
                    prevTheme: theme,
                    prevMode: mode,
                    prevOverrides,
                    prevThemeSettings: prevSettings,
                  });
                } else {
                  keepThemeTrial({ scope: "global" });
                }
                saveAppearance(stripColorOverrides(prevOverrides));
                setTheme(next);
                reapplyAppearance();
                notifySaved();
              }}
            >
              <SelectTrigger id="settings-theme" aria-label={t("theme")} className="w-full sm:w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="follow">{t("follow_world")}</SelectItem>
                {info.themes.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.title}
                  </SelectItem>
                ))}
                {customThemes.map((item) => (
                  <SelectItem key={item.id} value={`${CUSTOM_PREFIX}${item.id}`}>
                    {item.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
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
                    setMode(checked ? "dark" : "light");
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
            <Select
              value={readingWidth}
              onValueChange={(next) => {
                setReadingWidth(next as ReadingWidth);
                notifySaved();
              }}
            >
              <SelectTrigger id="settings-width" aria-label={t("reading_width")} className="w-full sm:w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="narrow">{t("width_narrow")}</SelectItem>
                <SelectItem value="normal">{t("width_normal")}</SelectItem>
                <SelectItem value="wide">{t("width_wide")}</SelectItem>
              </SelectContent>
            </Select>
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
