import { Volume2, VolumeX } from "lucide-react";
import { PanelSection, SettingRow } from "@/components/patterns.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Slider } from "@/components/ui/slider.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { useReadingPrefs } from "@/hooks/use-reading-prefs.ts";
import { useSoundPrefs } from "@/hooks/use-sound-prefs.ts";
import { VISIBLE_LIMITS, parseVisibleMessages } from "@/lib/headless.ts";
import { useApp } from "@/state/app.tsx";

export function ReadingTab() {
  const { t } = useApp();
  const { prefs, setReadingPref } = useReadingPrefs();

  return (
    <PanelSection title={t("reading_settings")}>
      <div className="divide-y divide-border/70">
        <SettingRow
          label={t("reading_stream")}
          htmlFor="reading-stream"
          control={
            <Switch
              id="reading-stream"
              checked={prefs.streamText}
              aria-label={t("reading_stream")}
              onCheckedChange={(checked) => setReadingPref("streamText", checked)}
            />
          }
        />
        <SettingRow
          label={t("reading_updates_open")}
          htmlFor="reading-updates"
          control={
            <Switch
              id="reading-updates"
              checked={prefs.updatesOpen}
              aria-label={t("reading_updates_open")}
              onCheckedChange={(checked) => setReadingPref("updatesOpen", checked)}
            />
          }
        />
        <SettingRow
          label={t("reading_visible")}
          htmlFor="reading-visible"
          control={
            <Select
              value={String(prefs.visibleMessages)}
              onValueChange={(val) => {
                const parsed = parseVisibleMessages(val);
                if (parsed !== undefined) setReadingPref("visibleMessages", parsed);
              }}
            >
              <SelectTrigger id="reading-visible" aria-label={t("reading_visible")} className="w-full sm:w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {VISIBLE_LIMITS.map((limit) => (
                  <SelectItem key={String(limit)} value={String(limit)}>
                    {limit === "all" ? t("reading_visible_all") : String(limit)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      </div>
    </PanelSection>
  );
}

export function SoundTab() {
  const { t } = useApp();
  const { enabled, volume, setSoundEnabled, setSoundVolume } = useSoundPrefs();
  const pct = Math.round(volume * 100);

  return (
    <PanelSection title={t("sound")}>
      <div className="divide-y divide-border/70">
        <SettingRow
          label={t("sound_music")}
          htmlFor="sound-enabled"
          control={
            <Switch
              id="sound-enabled"
              checked={enabled}
              aria-label={t("sound_music")}
              onCheckedChange={(checked) => setSoundEnabled(checked)}
            />
          }
        />
        <SettingRow
          label={t("sound_volume")}
          control={
            <div className="flex w-full items-center gap-3 sm:w-52">
              {enabled && pct > 0 ? (
                <Volume2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              ) : (
                <VolumeX className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
              <Slider
                min={0}
                max={100}
                step={5}
                value={[pct]}
                aria-label={t("sound_volume")}
                onValueChange={(vals) => {
                  if (vals[0] !== undefined) setSoundVolume(vals[0] / 100);
                }}
                className={enabled ? "flex-1" : "flex-1 opacity-45"}
              />
              <span className="covel-tabular w-10 text-end text-xs text-muted-foreground">{`${enabled ? pct : 0}%`}</span>
            </div>
          }
        />
      </div>
    </PanelSection>
  );
}
