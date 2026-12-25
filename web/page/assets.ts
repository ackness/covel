import type { Json, Result } from "#kernel";
import { el } from "./dom.ts";
import { t } from "./start.ts";

const ASSET_ID = /^asset-[a-z0-9]{4,32}$/;
const readyAssets = new Set<string>();
export const isAssetId = (ref: string) => ASSET_ID.test(ref);
export const isAssetReady = (ref: string) => readyAssets.has(ref);
export const imageSrc = (ref: string) => (isAssetId(ref) ? `/assets/${encodeURIComponent(ref)}` : `/worlds/${ref}`);

export type AssetMeta = { id: string; status: "pending" | "ready" | "failed"; label?: string };

type PollConsumer = { resolve: (meta: AssetMeta | null) => void; alive: () => boolean; detach: () => void };
type PollEntry = { consumers: Set<PollConsumer>; abort: AbortController };
const activePolls = new Map<string, PollEntry>();

function runSharedPoll(ref: string, entry: PollEntry): void {
  const prune = () => {
    for (const c of [...entry.consumers]) if (!c.alive()) c.detach();
    return entry.consumers.size > 0;
  };
  const finish = (meta: AssetMeta) => {
    if (activePolls.get(ref) === entry) activePolls.delete(ref);
    const list = [...entry.consumers];
    entry.consumers.clear();
    for (const c of list) { c.resolve(c.alive() ? meta : null); c.detach(); }
  };
  void (async () => {
    let delay = 300;
    while (!entry.abort.signal.aborted && prune()) {
      const res = await fetch(`/assets/${encodeURIComponent(ref)}/info`, { signal: entry.abort.signal }).catch(() => undefined);
      if (entry.abort.signal.aborted) return;
      if (!res || !res.ok) return finish({ id: ref, status: "failed" });
      const info = (await res.json().catch(() => undefined)) as AssetMeta | undefined;
      if (entry.abort.signal.aborted) return;
      if (!info) return finish({ id: ref, status: "failed" });
      if (info.status === "ready") { readyAssets.add(ref); return finish(info); }
      if (info.status === "failed") return finish(info);
      if (!prune()) return;
      await new Promise<void>((resolve) => {
        const stop = () => (clearTimeout(timer), resolve());
        const timer = setTimeout(() => (entry.abort.signal.removeEventListener("abort", stop), resolve()), delay);
        entry.abort.signal.addEventListener("abort", stop, { once: true });
      });
      delay = Math.min(delay * 2, 1200);
    }
    if (activePolls.get(ref) === entry) activePolls.delete(ref);
  })();
}

/** Shares one in-flight `/assets/:id/info` poll per asset id, cancelling when the last consumer disconnects or aborts. */
export function waitForAsset(ref: string, signal?: AbortSignal, alive?: () => boolean): Promise<AssetMeta | null> {
  const ok = () => !signal?.aborted && (!alive || alive());
  if (!isAssetId(ref) || !ok()) return Promise.resolve(null);
  if (readyAssets.has(ref)) return Promise.resolve({ id: ref, status: "ready" });
  return new Promise<AssetMeta | null>((resolve) => {
    let entry = activePolls.get(ref);
    const started = !entry;
    if (!entry) {
      entry = { consumers: new Set(), abort: new AbortController() };
      activePolls.set(ref, entry);
    }
    let settled = false;
    const settle = (value: AssetMeta | null) => { if (!settled) (settled = true, resolve(value)); };
    const onAbort = () => consumer.detach();
    const consumer: PollConsumer = {
      alive: ok,
      resolve: settle,
      detach: () => {
        signal?.removeEventListener("abort", onAbort);
        if (entry!.consumers.delete(consumer) && entry!.consumers.size === 0) {
          if (activePolls.get(ref) === entry) activePolls.delete(ref);
          entry!.abort.abort();
        }
        settle(null);
      },
    };
    entry.consumers.add(consumer);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (started) runSharedPoll(ref, entry);
  });
}

/** Attaches a world image immediately or waits on a pending `asset-...` id and swaps in once ready. */
export function attachAssetImage(
  img: HTMLImageElement,
  ref: string,
  options: { signal?: AbortSignal; fallback?: HTMLElement } = {},
): void {
  if (!isAssetId(ref)) {
    img.src = `/worlds/${ref}`;
    return;
  }
  img.dataset.assetId = ref;
  if (readyAssets.has(ref)) {
    img.dataset.state = "ready";
    img.src = imageSrc(ref);
    if (options.fallback) options.fallback.hidden = true;
    return;
  }
  img.dataset.state = "pending";
  img.hidden = true;
  void (async () => {
    await Promise.resolve();
    const alive = () => (!options.signal || !options.signal.aborted) && img.isConnected !== false;
    if (!alive()) return;
    const info = await waitForAsset(ref, options.signal, alive);
    if (!info || !alive()) return;
    img.dataset.state = info.status;
    if (info.status === "ready") {
      img.src = imageSrc(ref);
      if (!img.alt && info.label) img.alt = info.label;
      img.hidden = false;
      if (options.fallback) options.fallback.hidden = true;
    }
  })();
}

/** Draws a world image or a stored/pending asset with a live placeholder until bytes arrive. */
export function drawImage(ref: string): HTMLElement {
  if (!isAssetId(ref)) return el("img", { src: `/worlds/${ref}`, alt: "" });
  const slot = el("div", { className: "asset-slot", ariaBusy: "true" }, el("span", { textContent: t("asset_loading") }));
  slot.dataset.assetId = ref;
  slot.dataset.state = "pending";
  void (async () => {
    await Promise.resolve();
    const info = slot.isConnected ? await waitForAsset(ref, undefined, () => slot.isConnected) : null;
    if (!info || !slot.isConnected) return;
    slot.dataset.state = info.status;
    slot.ariaBusy = "false";
    slot.replaceChildren(
      info.status === "ready" ? el("img", { src: imageSrc(ref), alt: info.label ?? "" }) : el("span", { textContent: t("asset_failed") }),
    );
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
