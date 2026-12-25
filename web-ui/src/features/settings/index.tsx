import { useState } from "react";
import { SettingRow } from "@/components/patterns.tsx";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.tsx";
import { CUSTOM_PREFIX, loadCustomThemes } from "@/lib/headless.ts";
import { useApp, type ReadingWidth } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

const LANGUAGE_LABELS: Record<string, string> = {
  en: "English",
  zh: "\u4e2d\u6587",
  ja: "\u65e5\u672c\u8a9e",
  ru: "\u0420\u0443\u0441\u0441\u043a\u0438\u0439",
};

/**
 * Slice 1 Global Settings dialog mount.
 * Slice 4 owns `src/features/settings/*` and populates the full Models, Appearance, Reading,
 * Sound, Network, Plugins, Permissions, Data, and Developer sections.
 */
export default function SettingsDialog({ initialTab = "general" }: { initialTab?: string }) {
  const {
    info, language, theme, activeMode, dualMode, readingWidth, settingsOpen,
    setLanguage, setTheme, setMode, setReadingWidth, closeSettings, t,
  } = useApp();
  const { toast } = useToast();
  const [tab, setTab] = useState(initialTab);

  if (!info) return null;

  const customThemes = loadCustomThemes();
  const activeLanguage = info.languages.includes(language)
    ? language
    : (info.languages.find((c) => language.toLowerCase() === c.toLowerCase() || language.toLowerCase().startsWith(`${c.toLowerCase()}-`)) ?? info.languages[0] ?? "en");
  const notifySaved = () => toast({ title: t("saved"), variant: "success", durationMs: 2200 });

  return (
    <Dialog open={settingsOpen} onOpenChange={(next) => { if (!next) closeSettings(); }}>
      <DialogContent closeLabel={t("close")} className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("settings")}</DialogTitle>
          <DialogDescription>{t("appearance")}</DialogDescription>
        </DialogHeader>

        <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
          <div className="border-b border-border px-5 py-2.5">
            <TabsList className="w-full justify-start overflow-x-auto">
              <TabsTrigger value="general">{t("appearance")}</TabsTrigger>
              <TabsTrigger value="models">{t("models")}</TabsTrigger>
              <TabsTrigger value="plugins">{t("plugins")}</TabsTrigger>
            </TabsList>
          </div>

          <ScrollArea className="flex-1 px-5 py-4">
            <TabsContent value="general" className="mt-0 space-y-1">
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
                    <SelectTrigger id="settings-language" className="w-44">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {info.languages.map((code) => (
                        <SelectItem key={code} value={code}>
                          {LANGUAGE_LABELS[code] ?? code}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                }
              />

              <Separator />

              <SettingRow
                label={t("theme")}
                htmlFor="settings-theme"
                control={
                  <Select
                    value={theme}
                    onValueChange={(next) => {
                      setTheme(next);
                      notifySaved();
                    }}
                  >
                    <SelectTrigger id="settings-theme" className="w-44">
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
                <>
                  <Separator />
                  <SettingRow
                    label={activeMode === "dark" ? t("dark_mode") : t("light_mode")}
                    htmlFor="settings-mode"
                    control={
                      <Switch
                        id="settings-mode"
                        checked={activeMode === "dark"}
                        aria-label={activeMode === "dark" ? t("light_mode") : t("dark_mode")}
                        onCheckedChange={(checked) => {
                          setMode(checked ? "dark" : "light");
                          notifySaved();
                        }}
                      />
                    }
                  />
                </>
              ) : null}

              <Separator />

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
                    <SelectTrigger id="settings-width" className="w-44">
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
            </TabsContent>

            <TabsContent value="models" className="mt-0 space-y-2 text-sm text-muted-foreground">
              <p>{info.hasModel ? t("test_ok") : t("model_guide_body")}</p>
            </TabsContent>

            <TabsContent value="plugins" className="mt-0 space-y-2 text-sm text-muted-foreground">
              <p>{t("plugin_defaults")}</p>
            </TabsContent>
          </ScrollArea>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
