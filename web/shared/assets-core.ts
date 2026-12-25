const ASSET_ID = /^asset-[a-z0-9]{4,32}$/;
const WORLD_IMAGE = /^[\w-]+\/[\w-]+(?:\.[\w-]+)*\.(?:png|jpe?g|webp|gif|avif)$/;
const readyAssets = new Set<string>();

export const isAssetId = (ref: string): boolean => ASSET_ID.test(ref);
export const isAssetReady = (ref: string): boolean => readyAssets.has(ref);
export const imageSrc = (ref: string): string =>
  isAssetId(ref) ? `/assets/${encodeURIComponent(ref)}` : WORLD_IMAGE.test(ref) ? `/worlds/${ref}` : "";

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
