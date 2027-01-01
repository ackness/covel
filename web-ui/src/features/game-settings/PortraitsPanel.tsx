import type { Json } from "#kernel";
import { Trash2, Upload, UserPlus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AssetImage } from "@/components/AssetImage.tsx";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { PanelSection, SurfaceCard } from "@/components/patterns.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import type { AssetMeta } from "@/lib/assets.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

export function PortraitsPanel({
  gameId,
  scenePluginId,
  seen,
  onCall,
}: {
  gameId: string;
  scenePluginId?: string;
  seen: number;
  onCall: (name: string, input: Json, at?: number, signal?: AbortSignal) => Promise<{ ok: true; value: Json } | { ok: false; code: string; message: string }>;
}) {
  const { info, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const addingRef = useRef(false);
  const [name, setName] = useState("");
  const [uploading, setUploading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [items, setItems] = useState<AssetMeta[]>([]);
  const [addingId, setAddingId] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!info || info.publicMode) return;
    const res = await fetch(`/assets?game=${encodeURIComponent(gameId)}&kind=image`, { signal }).catch(() => undefined);
    if (signal?.aborted || !res?.ok) return;
    const data = (await res.json().catch(() => undefined)) as { items: AssetMeta[] } | undefined;
    if (!signal?.aborted && data) setItems(data.items.filter((i) => i.status === "ready"));
  }, [gameId, info]);

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);

  if (!info || info.publicMode) return null;

  const handleUpload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setErrorMsg("");
    const label = name.trim() || file.name.replace(/\.[^.]+$/, "").slice(0, 60);
    const params = new URLSearchParams({ game: gameId, ...(label ? { label } : {}) });
    const res = await fetch(`/assets/upload?${params.toString()}`, {
      method: "POST",
      headers: { "content-type": file.type || "application/octet-stream" },
      body: file,
    }).catch(() => undefined);
    setUploading(false);
    if (!res?.ok) {
      setErrorMsg(t("portrait_invalid"));
      return;
    }
    setName("");
    await load();
    toast({ title: t("saved"), variant: "success", durationMs: 2200 });
  };

  const handleAddToCast = async (item: AssetMeta) => {
    if (!scenePluginId || addingRef.current) return;
    addingRef.current = true;
    setAddingId(item.id);
    setErrorMsg("");
    const label = item.label || item.id;
    const res = await onCall(
      "kernel@1/change",
      { add: { [scenePluginId]: { cast: [{ id: item.id, name: label, image: item.id }] } } },
      seen,
    );
    addingRef.current = false;
    setAddingId(null);
    if (res.ok) {
      toast({ title: t("saved"), variant: "success" });
    } else {
      setErrorMsg(res.message || t(res.code));
    }
  };

  const handleDelete = async (item: AssetMeta) => {
    const label = item.label || item.id;
    const ok = await confirm({
      title: `${t("delete")}: ${label}`,
      confirmLabel: t("delete"),
      cancelLabel: t("cancel"),
      variant: "destructive",
      onConfirm: async () => {
        const res = await fetch(`/assets/${encodeURIComponent(item.id)}`, { method: "DELETE" }).catch(() => undefined);
        if (!res?.ok) return t("unavailable");
        return undefined;
      },
    });
    if (ok) await load();
  };

  return (
    <PanelSection title={t("portraits")}>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={name}
          maxLength={60}
          placeholder={t("portrait_name")}
          aria-label={t("portrait_name")}
          onChange={(e) => setName(e.target.value)}
          className="min-w-[8rem] flex-1"
        />
        <Button variant="secondary" size="sm" loading={uploading} onClick={() => fileInputRef.current?.click()}>
          <Upload aria-hidden="true" />
          {t("upload_portrait")}
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          hidden
          aria-label={t("upload_portrait")}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            void handleUpload(file);
          }}
        />
      </div>

      {errorMsg ? <Alert variant="destructive">{errorMsg}</Alert> : null}

      {items.length > 0 ? (
        <div className="space-y-2">
          {items.map((item) => {
            const label = item.label || item.id;
            return (
              <SurfaceCard key={item.id} className="flex items-center justify-between gap-2.5 py-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <AssetImage
                    assetRef={item.id}
                    alt={label}
                    loadingLabel={t("asset_loading")}
                    failedLabel={t("asset_failed")}
                    className="size-9 shrink-0 rounded-sm border border-border object-cover object-[50%_18%]"
                  />
                  <span className="truncate text-sm font-medium text-foreground">{label}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {scenePluginId ? (
                    <Button
                      variant="secondary"
                      size="xs"
                      loading={addingId === item.id}
                      onClick={() => void handleAddToCast(item)}
                    >
                      <UserPlus aria-hidden="true" />
                      {t("add_to_cast")}
                    </Button>
                  ) : null}
                  <Button variant="destructive" size="xs" onClick={() => void handleDelete(item)}>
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
  );
}
