import type { Start } from "../messages.ts";

export type SavedStep = { seq: number; parent: number | null; time: string; call: { name?: string; request?: string; input?: unknown } };
export type SavedFile = { covel: 1; steps: SavedStep[] };
export type BrowserSaveRecord = { id: string; aliases?: string[]; world: string | null; title?: string; time: string; save: SavedFile; stepCount: number; rev: number; updatedAt: number };
export type SaveCandidate = { id: string; world: string | null; title?: string; time: string; save: SavedFile; expectedRev?: number };
export type SaveDecision = { status: "write" | "unchanged"; record: BrowserSaveRecord } | { status: "stale" | "conflict"; existing: BrowserSaveRecord };
export type SaveBroadcast = ({ type: "saved"; id: string; rev: number; stepCount: number } | { type: "renamed"; id: string; title: string; rev: number } | { type: "deleted"; id: string } | { type: "remapped"; oldId: string; newId: string; rev: number }) & { tabId: string };
export type SaveIssue = "conflict" | "quota" | "unavailable";

const DB = "covel-browser-saves", CHANNEL = "covel-saves", STORE = "saves", TAB = Math.random().toString(36).slice(2);
const locks = new Map<string, Promise<unknown>>(), revs = new Map<string, number>(), titles = new Map<string, string>();
const live = new Set<string>(), deleted = new Set<string>(), listeners = new Set<(msg: SaveBroadcast) => void>();
let dbPromise: Promise<IDBDatabase | null> | undefined, channel: BroadcastChannel | undefined;
const sig = (s: SavedStep) => JSON.stringify([s.seq, s.parent, s.time, s.call?.name ?? "", s.call?.request ?? ""]);
const postJson = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
const idbReq = <T>(req: IDBRequest<T>) => new Promise<T>((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
export const isLiveOnServer = (id: string) => live.has(id);
export const saveIssueKey = (issue: SaveIssue) => `browser_save_${issue}`;

/** Pure monotonic merge/conflict rule for IndexedDB writes across tabs. */
export function decideSaveWrite(existing: BrowserSaveRecord | undefined, incoming: SaveCandidate, now = Date.now()): SaveDecision {
  const stepCount = incoming.save.steps.length;
  if (!existing) return { status: "write", record: { id: incoming.id, world: incoming.world, ...(incoming.title ? { title: incoming.title } : {}), time: incoming.time, save: incoming.save, stepCount, rev: 1, updatedAt: now } };
  if (stepCount < existing.stepCount) return { status: "stale", existing };
  if (!existing.save.steps.every((s, i) => sig(s) === sig(incoming.save.steps[i]!))) return { status: "conflict", existing };
  const title = incoming.title !== undefined ? incoming.title || undefined : existing.title;
  if (stepCount === existing.stepCount && title === existing.title) return { status: "unchanged", record: existing };
  if (stepCount === existing.stepCount && incoming.expectedRev !== undefined && incoming.expectedRev < existing.rev) return { status: "stale", existing };
  return { status: "write", record: { id: incoming.id, world: incoming.world ?? existing.world, time: incoming.time, save: incoming.save, stepCount, rev: existing.rev + 1, updatedAt: now, ...(title ? { title } : {}), ...(existing.aliases?.length ? { aliases: existing.aliases } : {}) } };
}

function withSaveLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const name = `covel-save-${id}`, run = () => (typeof navigator !== "undefined" && navigator.locks ? navigator.locks.request(name, fn) : fn());
  const next = (locks.get(name) ?? Promise.resolve()).then(run, run), done = next.catch(() => {});
  locks.set(name, done);
  void done.finally(() => { if (locks.get(name) === done) locks.delete(name); });
  return next;
}
function ensureChannel(): BroadcastChannel | undefined {
  if (channel || typeof BroadcastChannel === "undefined") return channel;
  try {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = ({ data: m }: MessageEvent<SaveBroadcast>) => {
      if (!m || m.tabId === TAB) return;
      if ("rev" in m) revs.set(m.type === "remapped" ? m.newId : m.id, m.rev);
      if (m.type === "deleted") { deleted.add(m.id); revs.delete(m.id); titles.delete(m.id); live.delete(m.id); }
      else if (m.type === "remapped") { revs.delete(m.oldId); titles.delete(m.oldId); live.delete(m.oldId); live.add(m.newId); }
      for (const fn of listeners) fn(m);
    };
  } catch {}
  return channel;
}
const broadcast = (msg: SaveBroadcast) => { try { ensureChannel()?.postMessage(msg); } catch {} };
export const subscribeBrowserSaves = (fn: (msg: SaveBroadcast) => void, signal?: AbortSignal) => { ensureChannel(); listeners.add(fn); signal?.addEventListener("abort", () => listeners.delete(fn), { once: true }); };
function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise || typeof indexedDB === "undefined") return dbPromise ?? Promise.resolve(null);
  return (dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" }); };
      req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); dbPromise = undefined; }; db.onclose = () => { dbPromise = undefined; }; resolve(db); };
      req.onerror = req.onblocked = () => { dbPromise = undefined; resolve(null); };
    } catch { dbPromise = undefined; resolve(null); }
  }));
}
async function idbTx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; issue: SaveIssue }> {
  const db = await openDb();
  if (!db) return { ok: false, issue: "unavailable" };
  try {
    const tx = db.transaction(STORE, mode);
    const done = new Promise<void>((res, rej) => { tx.oncomplete = () => res(); tx.onerror = tx.onabort = () => rej(tx.error ?? new Error("aborted")); });
    done.catch(() => {});
    const value = await fn(tx.objectStore(STORE));
    return (await done, { ok: true, value });
  } catch (error) {
    return { ok: false, issue: (error instanceof DOMException || error instanceof Error) && error.name === "QuotaExceededError" ? "quota" : "unavailable" };
  }
}
async function findRecord(store: IDBObjectStore, id: string): Promise<{ record: BrowserSaveRecord; remapped: boolean } | undefined> {
  const direct = await idbReq<BrowserSaveRecord | undefined>(store.get(id));
  if (direct) return { record: direct, remapped: false };
  const moved = (await idbReq<BrowserSaveRecord[]>(store.getAll())).find((r) => r.aliases?.includes(id));
  return moved && { record: moved, remapped: true };
}
export async function syncBrowserGames(info: Start): Promise<SaveIssue | undefined> {
  if (!info.publicMode) return undefined;
  ensureChannel(); live.clear();
  for (const g of info.games) live.add(g.id);
  const res = await idbTx("readonly", (s) => idbReq<BrowserSaveRecord[]>(s.getAll()));
  if (!res.ok) return res.issue;
  const byId = new Map(info.games.map((g) => [g.id, g]));
  for (const r of res.value) { revs.set(r.id, r.rev); if (!byId.has(r.id)) byId.set(r.id, { id: r.id, world: r.world, time: r.time, ...(r.title ? { title: r.title } : {}) }); }
  return (info.games = [...byId.values()].sort((a, b) => (b.time < a.time ? -1 : b.time > a.time ? 1 : 0)), undefined);
}
export async function persistLiveSave(id: string, world: string | null, initialTitle?: string): Promise<SaveIssue | undefined> {
  if (deleted.has(id)) return undefined;
  live.add(id);
  const res = await fetch(`/games/${encodeURIComponent(id)}/save`).catch(() => undefined);
  const save = res?.ok ? ((await res.json().catch(() => undefined)) as SavedFile | undefined) : undefined;
  if (!save?.steps) return undefined;
  const time = save.steps.at(-1)?.time ?? new Date().toISOString();
  return withSaveLock(id, async () => {
    if (deleted.has(id)) return undefined;
    const tx = await idbTx("readwrite", async (store) => {
      const hit = await findRecord(store, id);
      if (hit?.remapped) return undefined;
      const title = !hit ? (titles.get(id) ?? initialTitle) : undefined;
      const d = decideSaveWrite(hit?.record, { id, world, ...(title ? { title } : {}), time, save, expectedRev: revs.get(id) });
      return (d.status === "write" && (await idbReq(store.put(d.record))), d);
    });
    if (!tx.ok) return tx.issue;
    if (!tx.value) return undefined;
    if (tx.value.status === "conflict") return "conflict";
    const rec = "record" in tx.value ? tx.value.record : tx.value.existing;
    revs.set(id, rec.rev);
    if (tx.value.status === "write") broadcast({ type: "saved", id, rev: rec.rev, stepCount: rec.stepCount, tabId: TAB });
    return undefined;
  });
}
export const restoreBrowserSave = (id: string): Promise<{ ok: true; id: string } | { ok: false; code: string }> => withSaveLock(id, async () => {
  const read = await idbTx("readonly", (s) => findRecord(s, id));
  if (!read.ok) return { ok: false, code: saveIssueKey(read.issue) };
  if (!read.value) return { ok: false, code: "not_found" };
  if (read.value.remapped) return { ok: true, id: read.value.record.id };
  const rec = read.value.record, res = await postJson("/restore", rec.save);
  const data = res ? ((await res.json().catch(() => undefined)) as { id: string } | { ok: false; error: { code: string } } | undefined) : undefined;
  if (!data || !("id" in data)) return { ok: false, code: data ? data.error.code : "unavailable" };
  const newId = data.id, nextRev = rec.rev + 1;
  if (rec.title) await postJson(`/games/${encodeURIComponent(newId)}/rename`, { title: rec.title });
  const aliases = [...new Set([...(rec.aliases ?? []), id])].filter((a) => a !== newId).slice(-8);
  const remap = await idbTx("readwrite", async (store) => { if (newId !== id) await idbReq(store.delete(id)); await idbReq(store.put({ ...rec, id: newId, aliases, rev: nextRev, updatedAt: Date.now() })); });
  revs.delete(id); revs.set(newId, nextRev); titles.delete(id); live.delete(id); live.add(newId);
  if (remap.ok) broadcast({ type: "remapped", oldId: id, newId, rev: nextRev, tabId: TAB });
  return { ok: true, id: newId };
});
export const renameBrowserSave = (id: string, title: string): Promise<SaveIssue | undefined> => {
  if (title) titles.set(id, title); else titles.delete(id);
  return withSaveLock(id, async () => {
    const tx = await idbTx("readwrite", async (store) => {
      const hit = await findRecord(store, id);
      if (!hit) return undefined;
      const next: BrowserSaveRecord = { ...hit.record, rev: hit.record.rev + 1, updatedAt: Date.now() };
      if (title) next.title = title; else delete next.title;
      return (await idbReq(store.put(next)), { id: next.id, rev: next.rev });
    });
    if (!tx.ok) return tx.issue;
    if (tx.value) { revs.set(tx.value.id, tx.value.rev); broadcast({ type: "renamed", id: tx.value.id, title, rev: tx.value.rev, tabId: TAB }); }
    return undefined;
  });
};
export const removeBrowserSave = (id: string): Promise<void> => withSaveLock(id, async () => {
  const tx = await idbTx("readwrite", async (store) => { const hit = await findRecord(store, id); if (hit) await idbReq(store.delete(hit.record.id)); return hit?.record.id ?? id; });
  const removed = tx.ok ? tx.value : id;
  for (const k of [id, removed]) { deleted.add(k); revs.delete(k); titles.delete(k); live.delete(k); }
  broadcast({ type: "deleted", id: removed, tabId: TAB });
});
export async function downloadBrowserSave(id: string): Promise<void> {
  const res = await idbTx("readonly", (s) => findRecord(s, id));
  if (!res.ok || !res.value) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(res.value.record.save)], { type: "application/json" }));
  Object.assign(document.createElement("a"), { href: url, download: `${id}.json` }).click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
