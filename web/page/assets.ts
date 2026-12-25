import type { Json, Result } from "#kernel";
import { el } from "./dom.ts";
import { t } from "./start.ts";

const ASSET_ID = /^asset-[a-z0-9]{4,32}$/;
export const isAssetId = (ref: string) => ASSET_ID.test(ref);
export const imageSrc = (ref: string) => (isAssetId(ref) ? `/assets/${encodeURIComponent(ref)}` : `/worlds/${ref}`);

type AssetMeta = { id: string; status: "pending" | "ready" | "failed"; label?: string };

/** Draws a world image or a stored/pending asset with a live placeholder until bytes arrive. */
export function drawImage(ref: string): HTMLElement {
  if (!isAssetId(ref)) return el("img", { src: `/worlds/${ref}`, alt: "" });
  const slot = el("div", { className: "asset-slot", ariaBusy: "true" }, el("span", { textContent: t("asset_loading") }));
  slot.dataset.assetId = ref;
  slot.dataset.state = "pending";
  void (async () => {
    await Promise.resolve();
    let delay = 300;
    while (slot.isConnected) {
      const res = await fetch(`/assets/${encodeURIComponent(ref)}/info`).catch(() => undefined);
      if (!slot.isConnected) return;
      if (!res || !res.ok) {
        slot.dataset.state = "failed";
        slot.ariaBusy = "false";
        slot.replaceChildren(el("span", { textContent: t("asset_failed") }));
        return;
      }
      const info = (await res.json()) as AssetMeta;
      if (!slot.isConnected) return;
      if (info.status === "ready") {
        slot.dataset.state = "ready";
        slot.ariaBusy = "false";
        slot.replaceChildren(el("img", { src: imageSrc(ref), alt: info.label ?? "" }));
        return;
      }
      if (info.status === "failed") {
        slot.dataset.state = "failed";
        slot.ariaBusy = "false";
        slot.replaceChildren(el("span", { textContent: t("asset_failed") }));
        return;
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 1200);
    }
  })();
  return slot;
}

/** Portrait upload and per-game asset list inside the Game Settings drawer. */
export function portraitsSection(options: {
  gameId: string;
  hasScene: boolean;
  seen: number;
  call: (name: string, value: Json, retry?: () => void, at?: number) => Promise<false | Extract<Result, { ok: true }>>;
  onDone: () => void;
}): HTMLElement {
  const { gameId, hasScene, seen, call, onDone } = options;
  const nameInput = el("input", { type: "text", placeholder: t("portrait_name"), ariaLabel: t("portrait_name"), maxLength: 60 });
  const fileInput = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", hidden: true });
  const uploadBtn = el("button", { type: "button", textContent: t("upload_portrait"), onclick: () => fileInput.click() });
  const status = el("small", { className: "models-status", ariaLive: "polite" });
  const list = el("div", { className: "portrait-list" });
  const section = el("section", { className: "drawer-section" }, el("h3", { textContent: t("portraits") }), el("div", { className: "portrait-upload" }, nameInput, uploadBtn, fileInput), status, list);

  const render = (items: AssetMeta[]) => {
    list.replaceChildren(...items.filter((i) => i.status === "ready").map((item) => {
      const label = item.label || item.id;
      const castBtn = hasScene && el("button", {
        type: "button",
        textContent: t("add_to_cast"),
        onclick: async () => {
          castBtn && (castBtn.disabled = true);
          const res = await call("kernel@1/change", { add: { "official.scene": { cast: [{ id: item.id, name: label, image: item.id }] } } }, undefined, seen);
          if (res) onDone();
          else if (castBtn) castBtn.disabled = false;
        },
      });
      const delBtn = el("button", {
        type: "button",
        className: "problem",
        textContent: t("delete"),
        onclick: async () => {
          delBtn.disabled = true;
          const res = await fetch(`/assets/${encodeURIComponent(item.id)}`, { method: "DELETE" }).catch(() => undefined);
          if (res?.ok) void refresh();
          else delBtn.disabled = false;
        },
      });
      return el("div", { className: "portrait-item" }, el("img", { src: imageSrc(item.id), alt: label }), el("span", { textContent: label }), el("div", { className: "save-actions" }, castBtn, delBtn));
    }));
  };

  const refresh = async () => {
    const res = await fetch(`/assets?game=${encodeURIComponent(gameId)}&kind=image`).catch(() => undefined);
    if (res?.ok && section.isConnected) render(((await res.json()) as { items: AssetMeta[] }).items);
  };

  fileInput.onchange = async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    uploadBtn.disabled = true;
    status.className = "models-status";
    status.textContent = "";
    const label = nameInput.value.trim() || file.name.replace(/\.[^.]+$/, "").slice(0, 60);
    const params = new URLSearchParams({ game: gameId, ...(label ? { label } : {}) });
    const res = await fetch(`/assets/upload?${params}`, { method: "POST", headers: { "content-type": file.type || "application/octet-stream" }, body: file }).catch(() => undefined);
    uploadBtn.disabled = false;
    if (!res?.ok) {
      status.className = "models-status problem";
      status.textContent = t("portrait_invalid");
      return;
    }
    nameInput.value = "";
    status.textContent = t("saved");
    await refresh();
  };

  queueMicrotask(() => void refresh());
  return section;
}
