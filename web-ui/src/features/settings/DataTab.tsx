import { Archive, Download, HardDrive, RotateCcw, Trash2, Upload } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AssetImage } from "@/components/AssetImage.tsx";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { EmptyState, MeterBar, PanelSection, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import {
  CUSTOM_PREFIX, MAX_SETTINGS_CHARS, applySettings, backupSettings, collectSettings, formatBytes,
  parseSettingsJson, pluginSchemasOf, prepareSettingsExport, readSettingsBackup, resetSettings, restoreSettingsBackup,
  type SettingsBundle,
} from "@/lib/headless.ts";
import { downloadBlob } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

type ImportCategoryId = "general" | "appearance" | "scoped" | "reading" | "customThemes" | "pluginDefaults";
const IMPORT_CATEGORIES: readonly { id: ImportCategoryId; labelKey: string; keys: readonly (keyof SettingsBundle)[] }[] = [
  { id: "general", labelKey: "import_cat_general", keys: ["language", "soundEnabled", "soundVolume", "viewMode", "panelClosed", "developerMode"] },
  { id: "appearance", labelKey: "import_cat_appearance", keys: ["theme", "mode", "appearance", "themeSettings"] },
  { id: "scoped", labelKey: "import_cat_scoped", keys: ["worldAppearances", "gameAppearances"] },
  { id: "reading", labelKey: "import_cat_reading", keys: ["readingWidth", "streamText", "updatesOpen", "visibleMessages"] },
  { id: "customThemes", labelKey: "import_cat_custom_themes", keys: ["customThemes"] },
  { id: "pluginDefaults", labelKey: "import_cat_plugin_defaults", keys: ["pluginDefaults"] },
];

function mergeSelectedSettings(current: SettingsBundle, imported: SettingsBundle, selected: ReadonlySet<ImportCategoryId>): SettingsBundle {
  const merged: SettingsBundle = { ...current };
  for (const cat of IMPORT_CATEGORIES) {
    if (!selected.has(cat.id)) continue;
    for (const k of cat.keys) {
      if (imported[k] !== undefined) (merged as Record<string, unknown>)[k] = imported[k];
      else delete merged[k];
    }
  }
  const hasCustom = (id: string) => (merged.customThemes ?? []).some((item) => `${CUSTOM_PREFIX}${item.id}` === id);
  if (merged.theme?.startsWith(CUSTOM_PREFIX) && !hasCustom(merged.theme)) delete merged.theme;
  for (const field of ["worldAppearances", "gameAppearances"] as const) {
    const map = merged[field];
    if (!map) continue;
    const clean = Object.fromEntries(
      Object.entries(map)
        .map(([id, e]) => [id, e.theme?.startsWith(CUSTOM_PREFIX) && !hasCustom(e.theme) ? (({ theme: _, ...rest }) => rest)(e) : e] as const)
        .filter(([, e]) => Object.keys(e).length > 0),
    );
    if (Object.keys(clean).length > 0) merged[field] = clean;
    else delete merged[field];
  }
  return merged;
}

function ImportCategoryPicker({
  categories, desc, selectedRef, t,
}: { categories: readonly (typeof IMPORT_CATEGORIES)[number][]; desc: string; selectedRef: { current: Set<ImportCategoryId> }; t: (key: string) => string }) {
  const [checked, setChecked] = useState<Set<ImportCategoryId>>(() => new Set(selectedRef.current));
  const toggle = (id: ImportCategoryId) => setChecked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    selectedRef.current = next;
    return next;
  });
  return (
    <span data-slot="import-category-picker" className="block space-y-2">
      <span className="block">{desc}</span>
      <span className="flex flex-col gap-1.5 pt-1">
        {categories.map((cat) => (
          <label key={cat.id} className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
            <input type="checkbox" checked={checked.has(cat.id)} onChange={() => toggle(cat.id)} className="size-3.5 accent-primary" />
            <span>{t(cat.labelKey)}</span>
          </label>
        ))}
      </span>
    </span>
  );
}

type AssetItem = { id: string; kind: "image" | "audio"; status: "pending" | "ready" | "failed"; mime?: string; bytes?: number; label?: string };
type AssetList = { items: AssetItem[]; totalBytes: number; maxTotalBytes: number };

export function DataTab({ onSettingsSynced }: { onSettingsSynced: () => void }) {
  const { info, language, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [backupTick, setBackupTick] = useState(0);
  const [errorMsg, setErrorMsg] = useState("");
  const [media, setMedia] = useState<AssetList | null>(null);
  const [mediaError, setMediaError] = useState(false);

  const loadMedia = useCallback(async (signal?: AbortSignal) => {
    if (!info || info.publicMode) return;
    setMediaError(false);
    const res = await fetch("/assets", { signal }).catch(() => undefined);
    if (signal?.aborted) return;
    if (!res?.ok) {
      setMediaError(true);
      return;
    }
    setMedia((await res.json()) as AssetList);
  }, [info]);

  useEffect(() => {
    const ac = new AbortController();
    void loadMedia(ac.signal);
    return () => ac.abort();
  }, [loadMedia]);

  if (!info) return null;

  const schemas = pluginSchemasOf(info.plugins);
  void backupTick;
  const snap = readSettingsBackup(undefined, schemas);

  const handleExport = () => {
    setErrorMsg("");
    const res = prepareSettingsExport(undefined, schemas);
    if (!res.ok) {
      setErrorMsg(t("unavailable"));
      return;
    }
    downloadBlob(new Blob([res.json], { type: "application/json" }), "covel-settings.json");
    toast({ title: t("data_exported"), variant: "success" });
  };

  const handleImport = async (file: File | undefined) => {
    if (!file) return;
    setErrorMsg("");
    if (file.size > MAX_SETTINGS_CHARS) {
      setErrorMsg(t("data_import_rejected"));
      return;
    }
    const res = parseSettingsJson(await file.text(), schemas);
    if (!res.ok) {
      setErrorMsg(t("data_import_rejected"));
      return;
    }
    const present = IMPORT_CATEGORIES.filter((cat) => cat.keys.some((k) => res.settings[k] !== undefined));
    const selectedRef = { current: new Set<ImportCategoryId>(present.map((c) => c.id)) };
    const ok = await confirm({
      title: present.length > 0 ? t("import_select_title") : t("confirm_import_title"),
      description:
        present.length > 0 ? (
          <ImportCategoryPicker categories={present} desc={t("import_select_desc")} selectedRef={selectedRef} t={t} />
        ) : (
          t("confirm_import_body")
        ),
      confirmLabel: t("confirm"),
      cancelLabel: t("cancel"),
      variant: "destructive",
      onConfirm: () => {
        if (present.length > 0 && selectedRef.current.size === 0) return t("no_changes");
        return undefined;
      },
    });
    if (!ok) return;
    const toApply =
      present.length > 0 && selectedRef.current.size < present.length
        ? mergeSelectedSettings(collectSettings(undefined, schemas), res.settings, selectedRef.current)
        : res.settings;
    const applied = applySettings(toApply);
    if (!applied.ok) {
      setErrorMsg(t("unavailable"));
      return;
    }
    // Synchronously rebind React forms and state before any async theme CSS finishes loading.
    onSettingsSynced();
    setBackupTick((n) => n + 1);
    toast({ title: t("data_imported"), variant: "success" });
  };

  const handleBackup = () => {
    setErrorMsg("");
    const res = backupSettings(undefined, new Date(), schemas);
    setBackupTick((n) => n + 1);
    if (res.ok) toast({ title: t("data_backed_up"), variant: "success" });
    else setErrorMsg(t("unavailable"));
  };

  const handleRestore = async () => {
    setErrorMsg("");
    const ok = await confirm({
      title: t("confirm_restore_title"),
      description: t("confirm_restore_body"),
      confirmLabel: t("confirm"),
      cancelLabel: t("cancel"),
      variant: "destructive",
    });
    if (!ok) return;
    const res = restoreSettingsBackup(undefined, schemas);
    if (!res.ok) {
      setErrorMsg(t(res.reason === "storage_failed" ? "unavailable" : "data_no_backup"));
      return;
    }
    onSettingsSynced();
    setBackupTick((n) => n + 1);
    toast({ title: t("data_restored"), variant: "success" });
  };

  const handleReset = async () => {
    const ok = await confirm({
      title: t("data_reset"),
      description: t("data_no_keys_note"),
      confirmLabel: t("data_reset_confirm"),
      cancelLabel: t("cancel"),
      variant: "destructive",
    });
    if (!ok) return;
    setErrorMsg("");
    const res = resetSettings();
    if (!res.ok) {
      setErrorMsg(t("unavailable"));
      return;
    }
    onSettingsSynced();
    toast({ title: t("data_reset_done"), variant: "success" });
  };

  const handleDeleteAsset = async (item: AssetItem) => {
    const label = item.label || item.id;
    const ok = await confirm({
      title: `${t("delete")}: ${label}`,
      confirmLabel: t("confirm"),
      cancelLabel: t("cancel"),
      variant: "destructive",
      onConfirm: async () => {
        const res = await fetch(`/assets/${encodeURIComponent(item.id)}`, { method: "DELETE" }).catch(() => undefined);
        if (!res?.ok) return t("unavailable");
        return undefined;
      },
    });
    if (ok) {
      await loadMedia();
      toast({ title: t("delete"), variant: "success", durationMs: 2200 });
    }
  };

  return (
    <div className="space-y-6">
      <PanelSection title={t("data_settings")}>
        <Alert variant="info">{t("data_no_keys_note")}</Alert>

        <SurfaceCard className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={handleExport}>
              <Download aria-hidden="true" />
              {t("data_export")}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => fileInputRef.current?.click()}>
              <Upload aria-hidden="true" />
              {t("data_import")}
            </Button>
            <Button variant="secondary" size="sm" onClick={handleBackup}>
              <Archive aria-hidden="true" />
              {t("data_backup")}
            </Button>
            <Button variant="secondary" size="sm" disabled={!snap} onClick={() => void handleRestore()}>
              <RotateCcw aria-hidden="true" />
              {t("data_restore_backup")}
            </Button>
            <Button variant="destructive" size="sm" onClick={() => void handleReset()}>
              <Trash2 aria-hidden="true" />
              {t("data_reset")}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              hidden
              aria-label={t("data_import")}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                void handleImport(file);
              }}
            />
          </div>

          <p className="text-xs text-muted-foreground">
            {snap ? `${t("data_backup_at")}: ${new Date(snap.savedAt).toLocaleString(language)}` : t("data_no_backup")}
          </p>
        </SurfaceCard>

        {errorMsg ? <Alert variant="destructive">{errorMsg}</Alert> : null}
      </PanelSection>

      <Separator />

      <PanelSection title={t("stored_media")}>
        {info.publicMode ? (
          <EmptyState icon={<HardDrive aria-hidden="true" />} title={t("media_public_unavailable")} />
        ) : mediaError ? (
          <Alert
            variant="destructive"
            action={
              <Button variant="outline" size="xs" onClick={() => void loadMedia()}>
                {t("retry")}
              </Button>
            }
          >
            {t("unavailable")}
          </Alert>
        ) : !media ? (
          <p className="text-xs text-muted-foreground">{t("loading")}</p>
        ) : (
          <div className="space-y-3">
            <MeterBar
              label={t("media_usage")}
              valueText={
                media.maxTotalBytes > 0
                  ? `${formatBytes(media.totalBytes)} / ${formatBytes(media.maxTotalBytes)}`
                  : formatBytes(media.totalBytes)
              }
              share={media.maxTotalBytes > 0 ? Math.min(1, media.totalBytes / media.maxTotalBytes) : undefined}
            />

            {media.items.length === 0 ? (
              <EmptyState icon={<HardDrive aria-hidden="true" />} title={t("media_empty")} />
            ) : (
              <div className="space-y-2">
                {media.items.map((item) => {
                  const label = item.label || item.id;
                  const meta = [item.mime ?? item.kind, item.bytes !== undefined ? formatBytes(item.bytes) : item.status].join(" / ");
                  return (
                    <SurfaceCard key={item.id} className="flex items-center justify-between gap-3 py-2.5">
                      <div className="flex min-w-0 items-center gap-3">
                        {item.kind === "image" && item.status === "ready" ? (
                          <AssetImage
                            assetRef={item.id}
                            alt={label}
                            loadingLabel={t("asset_loading")}
                            failedLabel={t("asset_failed")}
                            className="size-10 shrink-0 rounded-sm border border-border object-cover"
                          />
                        ) : (
                          <Badge variant="secondary" className="shrink-0">
                            {item.kind === "audio" ? t("media_audio") : item.status}
                          </Badge>
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium text-foreground">{label}</div>
                          <div className="covel-tabular truncate text-xs text-muted-foreground">{meta}</div>
                        </div>
                      </div>
                      <Button variant="destructive" size="xs" onClick={() => void handleDeleteAsset(item)}>
                        <Trash2 aria-hidden="true" />
                        {t("delete")}
                      </Button>
                    </SurfaceCard>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </PanelSection>
    </div>
  );
}
