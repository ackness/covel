import { Download, ExternalLink, FolderOpen, Moon, RefreshCw, RotateCw, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { GITHUB_URL, GitHubMark, sourceUrlOf } from "@/components/ExternalLinks.tsx";
import { PanelSection, SettingRow, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { SelectField } from "@/components/ui/select.tsx";
import { Separator } from "@/components/ui/separator.tsx";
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
    info, language, theme, activeMode, dualMode, readingWidth, activeWorld, themeTrial, updateStatus,
    setLanguage, setTheme, setEffectiveMode, setReadingWidth, reapplyAppearance,
    startThemeTrial, cancelThemeTrial, runUpdateAction, t,
  } = useApp();
  const { toast } = useToast();
  const [restarting, setRestarting] = useState(false);
  const [channelSource, setChannelSource] = useState<"github" | "custom">(() => updateStatus?.channel ?? "github");
  const [customUrl, setCustomUrl] = useState(() => updateStatus?.customUrl ?? "");
  useEffect(() => {
    if (!updateStatus) return;
    setChannelSource(updateStatus.channel);
    if (updateStatus.customUrl !== undefined) setCustomUrl(updateStatus.customUrl);
  }, [updateStatus?.channel, updateStatus?.customUrl]);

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
  const build = info.build;
  const repoHref = sourceUrlOf(build.repository || GITHUB_URL, build.commit);
  const formatBytes = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const busyUpdate = updateStatus?.state === "checking" || updateStatus?.state === "downloading" || restarting;
  const releaseHref = updateStatus?.releaseUrl || `${(build.repository || GITHUB_URL).replace(/\/+$/, "")}/releases/latest`;

  return (
    <div className="space-y-6">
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

    <Separator />

    <PanelSection title={t("about_version")}>
      <SurfaceCard className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="covel-tabular text-sm font-semibold text-foreground">{`v${build.version}`}</span>
            <a
              href={repoHref}
              target="_blank"
              rel="noopener noreferrer"
              className="covel-tabular inline-flex items-center gap-1 rounded-sm border border-border bg-secondary/75 px-1.5 py-0.5 font-mono text-xs text-foreground transition-colors hover:border-primary/50 hover:text-primary"
            >
              <GitHubMark className="size-3" />
              <span>{build.commit ? build.commit.slice(0, 7) : t("github_link")}</span>
            </a>
            {build.runtimeSource === "updated" ? <Badge variant="default">{t("update_runtime_badge")}</Badge> : null}
          </div>

          {info.canCheckUpdates ? (
            <div className="flex flex-wrap items-center gap-2">
              {updateStatus?.state === "ready" ? (
                <Button
                  variant="primary"
                  size="xs"
                  loading={restarting}
                  onClick={() => { setRestarting(true); void runUpdateAction({ action: "restart" }).then((ok) => { if (!ok) setRestarting(false); }); }}
                >
                  <RotateCw aria-hidden="true" />
                  {restarting ? t("update_restarting") : t("update_restart")}
                </Button>
              ) : (
                <>
                  {updateStatus?.state === "available" && updateStatus.canApply ? (
                    <Button variant="primary" size="xs" disabled={busyUpdate} onClick={() => void runUpdateAction({ action: "apply", mode: "incremental" })}>
                      <Download aria-hidden="true" />
                      {t("update_download")}
                    </Button>
                  ) : null}
                  {updateStatus?.canApplyFull && updateStatus.fullBytes ? (
                    <Button variant="outline" size="xs" disabled={busyUpdate} onClick={() => void runUpdateAction({ action: "apply", mode: "full" })}>
                      {t("update_full_download", { names: formatBytes(updateStatus.fullBytes) })}
                    </Button>
                  ) : null}
                </>
              )}
              <Button variant="secondary" size="xs" loading={updateStatus?.state === "checking" || updateStatus?.state === "downloading"} disabled={busyUpdate} onClick={() => void runUpdateAction({ action: "check" })}>
                <RefreshCw aria-hidden="true" />
                {updateStatus?.state === "downloading" ? t("update_downloading") : updateStatus?.state === "checking" ? t("checking_updates") : t("check_updates")}
              </Button>
            </div>
          ) : null}
        </div>

        {info.canCheckUpdates && updateStatus ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {updateStatus.state === "ready" && updateStatus.latestVersion
                ? t("update_ready", { names: updateStatus.latestVersion })
                : updateStatus.state === "available" && updateStatus.latestVersion
                  ? `${t("update_available", { names: updateStatus.latestVersion })}${updateStatus.downloadBytes ? ` \u00b7 ${t("update_incremental_size", { names: formatBytes(updateStatus.downloadBytes) })}` : ""}`
                  : updateStatus.state === "up_to_date"
                    ? t("up_to_date")
                    : updateStatus.state === "downloading"
                      ? t("update_downloading")
                      : ""}
            </span>
            {updateStatus.state === "available" || updateStatus.state === "ready" ? (
              <a href={releaseHref} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
                <span>{t("update_open_release")}</span>
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            ) : null}
          </div>
        ) : null}

        {info.canCheckUpdates && updateStatus?.requiresShellUpgrade ? <Alert variant="info">{t("update_shell_required")}</Alert> : null}
        {info.canCheckUpdates && updateStatus?.error ? <Alert variant="warning">{updateStatus.error}</Alert> : null}

        {info.canCheckUpdates && updateStatus?.canConfigureChannel ? (
          <div className="space-y-2 border-t border-border/70 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="settings-update-channel" className="text-xs font-medium text-muted-foreground">{t("update_channel")}</label>
              <SelectField
                id="settings-update-channel"
                aria-label={t("update_channel")}
                className="w-full sm:w-48"
                disabled={busyUpdate}
                value={channelSource}
                options={[
                  { value: "github", label: t("update_channel_github") },
                  { value: "custom", label: t("update_channel_custom") },
                ]}
                onValueChange={(next) => {
                  const src = next === "custom" ? "custom" : "github";
                  setChannelSource(src);
                  if (src === "github") void runUpdateAction({ action: "channel", source: "github", ...(updateStatus?.customUrl ? { customUrl: updateStatus.customUrl } : {}) }).then((ok) => { if (ok) notifySaved(); });
                }}
              />
            </div>
            {channelSource === "custom" ? (
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  aria-label={t("update_custom_url")}
                  placeholder={t("update_custom_url_hint")}
                  value={customUrl}
                  disabled={busyUpdate}
                  className="min-w-0 flex-1 font-mono text-xs"
                  onChange={(e) => setCustomUrl(e.target.value)}
                />
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={busyUpdate || !customUrl.trim()}
                  onClick={() => void runUpdateAction({ action: "channel", source: "custom", customUrl: customUrl.trim() }).then((ok) => { if (ok) notifySaved(); })}
                >
                  {t("update_save_channel")}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {build.dataDir || updateStatus?.dataDir ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3 text-xs">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="font-medium text-muted-foreground">{t("data_folder")}</div>
              <div className="truncate font-mono text-foreground/90" title={build.dataDir || updateStatus?.dataDir}>{build.dataDir || updateStatus?.dataDir}</div>
            </div>
            {build.canOpenDataDir ? (
              <Button variant="outline" size="xs" onClick={() => void runUpdateAction({ action: "open_data_dir" })}>
                <FolderOpen aria-hidden="true" />
                {t("open_data_folder")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </SurfaceCard>
    </PanelSection>
    </div>
  );
}
