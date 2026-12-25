import { ChevronDown, Download, FileUp, Package, Plus, RefreshCw, Trash2, Upload, X } from "lucide-react";
import { useRef, useState } from "react";
import {
  postApi, withLanguage,
  type CatalogPackView, type ExternalPluginPermission, type InstalledPackView, type Start, type TrustedSourcesView,
} from "@/api/client.ts";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { EmptyState, PanelSection, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

type PackMutation = {
  ok: true;
  installed: InstalledPackView[];
  sources: TrustedSourcesView;
  permissions: ExternalPluginPermission[];
  plugins: Start["plugins"];
  worlds: Start["worlds"];
  themes?: Start["themes"];
  pack?: InstalledPackView;
};

type StImportResult = { id: string; title: string; loreCount?: number; hasCover?: boolean; unsupported?: string[] };
const MAX_ST_BYTES = 10 * 1024 * 1024;

const fileToBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = typeof r.result === "string" ? r.result : ""; resolve(s.slice(s.indexOf(",") + 1)); };
    r.onerror = () => reject(r.error ?? new Error("read_failed"));
    r.readAsDataURL(file);
  });

export function PacksTab() {
  const { info, language, refreshStart, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const [spec, setSpec] = useState("");
  const [sourceInput, setSourceInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [statusError, setStatusError] = useState("");
  const [statusOk, setStatusOk] = useState("");
  const [catalogUrl, setCatalogUrl] = useState("");
  const [catalogItems, setCatalogItems] = useState<CatalogPackView[]>([]);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [stCardFile, setStCardFile] = useState<File | null>(null);
  const [stLoreFile, setStLoreFile] = useState<File | null>(null);
  const [stBusy, setStBusy] = useState(false);
  const [stError, setStError] = useState("");
  const [stSuccess, setStSuccess] = useState("");
  const [stWarnings, setStWarnings] = useState<string[]>([]);

  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const stCardInputRef = useRef<HTMLInputElement | null>(null);
  const stLoreInputRef = useRef<HTMLInputElement | null>(null);
  const replaceSlugRef = useRef<string | undefined>(undefined);

  if (!info || !info.canInstallPacks) return null;

  const installMsg = (pack: InstalledPackView | undefined, fallback: string, replace = false) =>
    t(replace ? "pack_updated" : pack?.pluginId ? "pack_installed_consent" : "pack_installed", {
      names: pack?.title ?? fallback,
    });

  const runBusy = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setStatusError("");
    setStatusOk("");
    try {
      await fn();
    } catch {
      setStatusError(t("unavailable"));
    } finally {
      setBusy(false);
    }
  };

  const uploadZip = (file: File, replaceSlug?: string) =>
    runBusy(async () => {
      const qs = new URLSearchParams({ name: file.name, ...(replaceSlug ? { slug: replaceSlug, replace: "1" } : {}) });
      const raw = await fetch(`${withLanguage("/packs/install/zip", language)}&${qs.toString()}`, {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: file,
      });
      const data = (await raw.json()) as PackMutation | { ok: false; error: { code: string } };
      if ("error" in data) {
        setStatusError(t(data.error.code));
        return;
      }
      await refreshStart();
      const msg = installMsg(data.pack, file.name, Boolean(replaceSlug));
      setStatusOk(msg);
      toast({ title: msg, variant: "success" });
    });

  const installSpec = () => {
    const text = spec.trim();
    if (!text) return;
    void runBusy(async () => {
      if (/^https?:\/\//i.test(text) && !/^https:\/\/github\.com\//i.test(text)) {
        const res = await postApi<{ entries: CatalogPackView[] }>("/packs/catalog", { url: text });
        if ("error" in res) {
          setStatusError(t(res.error.code));
          return;
        }
        setCatalogUrl(text);
        setCatalogItems(res.entries);
        return;
      }
      const res = await postApi<PackMutation>(withLanguage("/packs/install", language), { kind: "github", spec: text });
      if ("error" in res) {
        setStatusError(t(res.error.code));
        return;
      }
      setSpec("");
      await refreshStart();
      const msg = installMsg(res.pack, text);
      setStatusOk(msg);
      toast({ title: msg, variant: "success" });
    });
  };

  const installCatalogItem = (entry: CatalogPackView) => {
    if (!catalogUrl || !entry.installable) return;
    setInstallingId(entry.id);
    void runBusy(async () => {
      try {
        const res = await postApi<PackMutation>(withLanguage("/packs/install", language), {
          kind: "catalog",
          catalogUrl,
          entryId: entry.id,
        });
        if ("error" in res) {
          setStatusError(t(res.error.code));
          return;
        }
        await refreshStart();
        const msg = installMsg(res.pack, entry.title);
        setStatusOk(msg);
        toast({ title: msg, variant: "success" });
      } finally {
        setInstallingId(null);
      }
    });
  };

  const updatePack = (pack: InstalledPackView) =>
    runBusy(async () => {
      const res = await postApi<PackMutation>(withLanguage("/packs/update", language), { slug: pack.slug });
      if ("error" in res) {
        setStatusError(t(res.error.code));
        return;
      }
      await refreshStart();
      const msg = t("pack_updated", { names: res.pack?.title ?? pack.title });
      setStatusOk(msg);
      toast({ title: msg, variant: "success" });
    });

  const removePack = async (pack: InstalledPackView) => {
    const ok = await confirm({
      title: `${t("remove")}: ${pack.title}`,
      description: `${pack.slug} / ${pack.kinds.join(", ")}`,
      confirmLabel: t("remove"),
      cancelLabel: t("cancel"),
      variant: "destructive",
    });
    if (!ok) return;
    await runBusy(async () => {
      const res = await postApi<PackMutation>(withLanguage("/packs/remove", language), { slug: pack.slug });
      if ("error" in res) {
        setStatusError(t(res.error.code));
        return;
      }
      await refreshStart();
      const msg = t("pack_removed", { names: pack.title });
      setStatusOk(msg);
      toast({ title: msg, variant: "success" });
    });
  };

  const editSource = (action: "add" | "remove", source: string) => {
    const trimmed = source.trim();
    if (!trimmed) return;
    void runBusy(async () => {
      const res = await postApi<{ ok: true; sources: TrustedSourcesView }>("/packs/sources", { action, source: trimmed });
      if ("error" in res) {
        setStatusError(t(res.error.code));
        return;
      }
      if (action === "add") setSourceInput("");
      await refreshStart();
      toast({ title: t("saved"), variant: "success" });
    });
  };

  const handleImportSt = async () => {
    if (!stCardFile || stBusy || busy) return;
    setStError("");
    setStSuccess("");
    setStWarnings([]);
    if (stCardFile.size > MAX_ST_BYTES || (stLoreFile && stLoreFile.size > MAX_ST_BYTES)) {
      setStError(t("pack_too_large"));
      return;
    }
    setStBusy(true);
    try {
      const contentBase64 = await fileToBase64(stCardFile);
      const lorebookBase64 = stLoreFile ? await fileToBase64(stLoreFile) : undefined;
      const res = await postApi<StImportResult>("/packs/import-sillytavern", {
        filename: stCardFile.name,
        contentBase64,
        ...(stLoreFile && lorebookBase64 ? { lorebookFilename: stLoreFile.name, lorebookBase64 } : {}),
        language,
      });
      if ("error" in res) {
        setStError(res.error.message || t(res.error.code));
        return;
      }
      setStCardFile(null);
      setStLoreFile(null);
      await refreshStart();
      const title = res.title || res.id;
      const msg = t("st_import_success", { names: title });
      setStSuccess(res.loreCount ? t("imported_pack", { names: title, count: res.loreCount }) : msg);
      setStWarnings(res.unsupported ?? []);
      toast({ title: msg, variant: "success" });
    } catch {
      setStError(t("unavailable"));
    } finally {
      setStBusy(false);
    }
  };

  const sources = info.trustedSources;

  return (
    <div className="space-y-6">
      <PanelSection title={t("install_packs")}>
        <SurfaceCard className="space-y-3">
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              installSpec();
            }}
          >
            <Input
              value={spec}
              disabled={busy}
              placeholder={t("pack_source_placeholder")}
              aria-label={t("pack_source_placeholder")}
              onChange={(e) => setSpec(e.target.value)}
              className="min-w-[12rem] flex-1"
            />
            <Button type="submit" variant="primary" size="sm" loading={busy && installingId === null} disabled={busy}>
              <Download aria-hidden="true" />
              {t("install")}
            </Button>
          </form>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => {
                replaceSlugRef.current = undefined;
                zipInputRef.current?.click();
              }}
            >
              <Upload aria-hidden="true" />
              {t("install_zip")}
            </Button>
            <input
              ref={zipInputRef}
              type="file"
              accept=".zip,application/zip"
              hidden
              aria-label={t("install_zip")}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                const replaceSlug = replaceSlugRef.current;
                replaceSlugRef.current = undefined;
                if (file) void uploadZip(file, replaceSlug);
              }}
            />
          </div>

          {catalogItems.length > 0 ? (
            <div className="space-y-2 border-t border-border pt-3">
              {catalogItems.map((entry) => (
                <div key={entry.id} className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border bg-secondary/40 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">{entry.title}</div>
                    {entry.summary ? <p className="text-xs text-muted-foreground">{entry.summary}</p> : null}
                  </div>
                  {entry.installable ? (
                    <Button variant="primary" size="xs" loading={installingId === entry.id} disabled={busy} onClick={() => installCatalogItem(entry)}>
                      {t("install")}
                    </Button>
                  ) : (
                    <Badge variant="warning">{t("pack_catalog_unsupported")}</Badge>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          {statusError ? <Alert variant="destructive">{statusError}</Alert> : null}
          {statusOk ? <Alert variant="success">{statusOk}</Alert> : null}

          <Collapsible open={sourcesOpen} onOpenChange={setSourcesOpen}>
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="xs" className="w-full justify-between px-1.5 text-muted-foreground">
                <span>{t("trusted_sources")}</span>
                <ChevronDown className={sourcesOpen ? "size-3.5 rotate-180 transition-transform" : "size-3.5 transition-transform"} aria-hidden="true" />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-2.5 pt-2">
              <div className="flex flex-wrap gap-1.5">
                {sources.defaults.map((s) => (
                  <Badge key={s} variant="secondary" className="covel-tabular">
                    {s}
                  </Badge>
                ))}
              </div>
              {sources.custom.map((s) => (
                <div key={s} className="flex items-center justify-between gap-2 rounded-sm border border-border px-2.5 py-1.5">
                  <span className="covel-tabular truncate text-xs text-foreground">{s}</span>
                  <Button variant="destructive" size="xs" disabled={busy} onClick={() => editSource("remove", s)}>
                    {t("remove")}
                  </Button>
                </div>
              ))}
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  editSource("add", sourceInput);
                }}
              >
                <Input
                  value={sourceInput}
                  disabled={busy}
                  placeholder={t("source_placeholder")}
                  aria-label={t("source_placeholder")}
                  onChange={(e) => setSourceInput(e.target.value)}
                />
                <Button type="submit" variant="secondary" size="sm" disabled={busy}>
                  <Plus aria-hidden="true" />
                  {t("add")}
                </Button>
              </form>
            </CollapsibleContent>
          </Collapsible>
        </SurfaceCard>
      </PanelSection>

      {!info.publicMode ? (
        <>
          <Separator />
          <PanelSection title={t("st_import_title")}>
            <SurfaceCard data-slot="st-import" className="space-y-3">
              <p className="text-xs text-muted-foreground">{t("st_import_desc")}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" size="sm" disabled={busy || stBusy} onClick={() => stCardInputRef.current?.click()}>
                  <FileUp aria-hidden="true" />
                  {t("st_import_pick")}
                </Button>
                <Button variant="outline" size="sm" disabled={busy || stBusy} onClick={() => stLoreInputRef.current?.click()}>
                  <Plus aria-hidden="true" />
                  JSON
                </Button>
                <Button variant="primary" size="sm" loading={stBusy} disabled={busy || !stCardFile} onClick={() => void handleImportSt()}>
                  {t("st_import_button")}
                </Button>
                <input ref={stCardInputRef} type="file" accept=".png,.json,image/png,application/json" hidden aria-label={t("st_import_pick")} onChange={(e) => { setStCardFile(e.target.files?.[0] ?? null); e.target.value = ""; setStError(""); }} />
                <input ref={stLoreInputRef} type="file" accept=".json,application/json" hidden aria-label={`${t("st_import_pick")} (JSON)`} onChange={(e) => { setStLoreFile(e.target.files?.[0] ?? null); e.target.value = ""; }} />
              </div>
              {stCardFile || stLoreFile ? (
                <div className="flex flex-wrap items-center gap-2">
                  {([
                    [stCardFile, () => setStCardFile(null), "secondary"],
                    [stLoreFile, () => setStLoreFile(null), "outline"],
                  ] as const).map(([file, clear, variant], i) =>
                    file ? (
                      <Badge key={i} variant={variant} className="gap-1">
                        <span className="max-w-[14rem] truncate">{file.name}</span>
                        <IconButton variant="ghost" size="icon-sm" className="size-4" aria-label={t("clear")} onClick={clear}>
                          <X className="size-3" aria-hidden="true" />
                        </IconButton>
                      </Badge>
                    ) : null,
                  )}
                </div>
              ) : null}
              {stError ? <Alert variant="destructive">{stError}</Alert> : null}
              {stSuccess ? <Alert variant="success">{stSuccess}</Alert> : null}
              {stWarnings.length > 0 ? (
                <Alert variant="warning" data-slot="st-import-warnings" title={t("st_import_warnings")}>
                  <ul className="list-disc space-y-0.5 ps-4 text-xs">{stWarnings.map((note, i) => <li key={`${i}-${note}`}>{note}</li>)}</ul>
                </Alert>
              ) : null}
            </SurfaceCard>
          </PanelSection>
        </>
      ) : null}

      <Separator />

      <PanelSection title={t("installed_packs")}>
        {info.installedPacks.length === 0 ? (
          <EmptyState icon={<Package aria-hidden="true" />} title={t("installed_packs")} />
        ) : (
          <div className="space-y-2.5">
            {info.installedPacks.map((pack) => (
              <SurfaceCard key={pack.slug} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-foreground">{pack.title}</div>
                  <div className="covel-tabular text-xs text-muted-foreground">{`${pack.slug} / ${pack.kinds.join(", ")}`}</div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {pack.source.kind === "zip" ? (
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={busy}
                      onClick={() => {
                        replaceSlugRef.current = pack.slug;
                        zipInputRef.current?.click();
                      }}
                    >
                      <Upload aria-hidden="true" />
                      {t("replace_zip")}
                    </Button>
                  ) : (
                    <Button variant="secondary" size="xs" disabled={busy} onClick={() => void updatePack(pack)}>
                      <RefreshCw aria-hidden="true" />
                      {t("update")}
                    </Button>
                  )}
                  <Button variant="destructive" size="xs" disabled={busy} onClick={() => void removePack(pack)}>
                    <Trash2 aria-hidden="true" />
                    {t("remove")}
                  </Button>
                </div>
              </SurfaceCard>
            ))}
          </div>
        )}
      </PanelSection>
    </div>
  );
}
