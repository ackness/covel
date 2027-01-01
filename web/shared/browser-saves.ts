import type { ForkedFrom, Start } from "../messages.ts";
import { migrateScopedAppearance } from "./appearance.ts";

export type SavedStep = { seq: number; parent: number | null; time: string; call: { name?: string; request?: string; input?: unknown } };
export type SavedFile = { covel: 1; steps: SavedStep[] };
export type BrowserSaveRecord = { id: string; aliases?: string[]; world: string | null; title?: string; time: string; save: SavedFile; stepCount: number; rev: number; updatedAt: number; deleted?: boolean; lease?: { token: string; until: number } };
export type SaveCandidate = { id: string; world: string | null; title?: string; time: string; save: SavedFile; expectedRev?: number };
export type SaveDecision = { status: "write" | "unchanged"; record: BrowserSaveRecord } | { status: "stale"; existing?: BrowserSaveRecord } | { status: "conflict"; existing: BrowserSaveRecord };
export type SaveBroadcast = ({ type: "saved"; id: string; rev: number; stepCount: number } | { type: "renamed"; id: string; title: string; rev: number } | { type: "deleted"; ids: string[] } | { type: "remapped"; oldId: string; newId: string; rev: number } | { type: "public_model"; suppressAuto?: boolean; cleared?: boolean }) & { tabId: string };
export type SaveIssue = "conflict" | "quota" | "unavailable";
export type ServerOpResult = { ok: true } | { ok: false; code: string; status?: number };

const DB = "covel-browser-saves", CHANNEL = "covel-saves", STORE = "saves", LOCK = "covel-browser-saves", LEASE_MS = 8000, TAB = Math.random().toString(36).slice(2);
const revs = new Map<string, number>(), titles = new Map<string, string>(), live = new Set<string>(), deleted = new Set<string>(), orphans = new Set<string>(), listeners = new Set<(msg: SaveBroadcast) => void>();
let localQueue: Promise<unknown> = Promise.resolve(), dbPromise: Promise<IDBDatabase | null> | undefined, channel: BroadcastChannel | undefined;
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b || Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  const ao = a as Record<string, unknown>, bo = b as Record<string, unknown>;
  const keysA = Object.keys(ao).filter((k) => ao[k] !== undefined);
  const keysB = Object.keys(bo).filter((k) => bo[k] !== undefined);
  return keysA.length === keysB.length && keysA.every((k) => Object.hasOwn(bo, k) && jsonEqual(ao[k], bo[k]));
}
const matchId = (r: BrowserSaveRecord, id: string) => r.id === id || Boolean(r.aliases?.includes(id));
const postJson = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
const idbReq = <T>(req: IDBRequest<T>) => new Promise<T>((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
const getIdb = (): IDBFactory | undefined => { try { return globalThis.indexedDB; } catch { return undefined; } };
const getLocks = (): LockManager | undefined => { try { return globalThis.navigator?.locks; } catch { return undefined; } };
const stripLease = ({ lease: _l, ...rest }: BrowserSaveRecord): BrowserSaveRecord => rest;
function forkedFromOf(save: SavedFile): ForkedFrom | undefined {
  const raw = (save.steps[0]?.call?.input as { forkedFrom?: unknown } | null)?.forkedFrom as { game?: unknown; step?: unknown } | undefined;
  return raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.game === "string" && raw.game.length > 0 && Number.isInteger(raw.step) && (raw.step as number) >= 0 ? { game: raw.game, step: raw.step as number } : undefined;
}
export const isLiveOnServer = (id: string) => live.has(id);
export const saveIssueKey = (issue: SaveIssue) => `browser_save_${issue}`;

/** Pure monotonic merge/conflict rule for IndexedDB writes across tabs. */
export function decideSaveWrite(existing: BrowserSaveRecord | undefined, incoming: SaveCandidate, now = Date.now()): SaveDecision {
  if (existing?.deleted) return { status: "stale", existing };
  const stepCount = incoming.save.steps.length;
  if (!existing) {
    if (incoming.expectedRev !== undefined) return { status: "stale" };
    return { status: "write", record: { id: incoming.id, world: incoming.world, ...(incoming.title ? { title: incoming.title } : {}), time: incoming.time, save: incoming.save, stepCount, rev: 1, updatedAt: now } };
  }
  const shared = Math.min(existing.save.steps.length, stepCount);
  for (let i = 0; i < shared; i++) {
    if (!jsonEqual(existing.save.steps[i], incoming.save.steps[i])) return { status: "conflict", existing };
  }
  if (stepCount < existing.stepCount) return { status: "stale", existing };
  const title = incoming.title !== undefined ? incoming.title || undefined : existing.title;
  if (stepCount === existing.stepCount && title === existing.title) return { status: "unchanged", record: existing };
  if (stepCount === existing.stepCount && incoming.expectedRev !== undefined && incoming.expectedRev < existing.rev) return { status: "stale", existing };
  return { status: "write", record: { id: incoming.id, world: incoming.world ?? existing.world, time: incoming.time, save: incoming.save, stepCount, rev: existing.rev + 1, updatedAt: now, ...(title ? { title } : {}), ...(existing.aliases?.length ? { aliases: existing.aliases } : {}), ...(existing.lease ? { lease: existing.lease } : {}) } };
}

export function withSaveLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = async () => {
    const lm = getLocks();
    if (!lm) return fn();
    let entered = false;
    try { return await lm.request(LOCK, () => { entered = true; return fn(); }); }
    catch (error) { if (!entered) return fn(); throw error; }
  };
  const next = localQueue.then(run, run);
  localQueue = next.catch(() => {});
  return next;
}
function ensureChannel(): BroadcastChannel | undefined {
  if (channel) return channel;
  try {
    if (typeof globalThis.BroadcastChannel === "undefined") return undefined;
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = ({ data: m }: MessageEvent<SaveBroadcast>) => {
      if (!m || m.tabId === TAB) return;
      if ("rev" in m) revs.set(m.type === "remapped" ? m.newId : m.id, m.rev);
      if (m.type === "saved") live.add(m.id);
      else if (m.type === "deleted") for (const k of m.ids) { deleted.add(k); revs.delete(k); titles.delete(k); live.delete(k); }
      else if (m.type === "renamed") titles.set(m.id, m.title);
      else if (m.type === "remapped") { revs.delete(m.oldId); titles.delete(m.oldId); live.delete(m.oldId); live.add(m.newId); }
      for (const fn of listeners) fn(m);
    };
  } catch {}
  return channel;
}
const broadcast = (msg: SaveBroadcast) => { try { ensureChannel()?.postMessage(msg); } catch {} };
export const broadcastPublicModel = (opts?: { suppressAuto?: boolean; cleared?: boolean }) => broadcast({ type: "public_model", ...opts, tabId: TAB });
export const subscribeBrowserSaves = (fn: (msg: SaveBroadcast) => void, signal?: AbortSignal) => { ensureChannel(); listeners.add(fn); signal?.addEventListener("abort", () => listeners.delete(fn), { once: true }); };
function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  const idb = getIdb();
  if (!idb) return Promise.resolve(null);
  return (dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = idb.open(DB, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" }); };
      req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); dbPromise = undefined; }; db.onclose = () => { dbPromise = undefined; }; resolve(db); };
      req.onerror = req.onblocked = () => { dbPromise = undefined; resolve(null); };
    } catch { dbPromise = undefined; resolve(null); }
  }));
}
async function idbTx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; issue: SaveIssue }> {
  const db = await openDb();
  if (!db) return { ok: false, issue: "unavailable" };
  let tx: IDBTransaction | undefined;
  try {
    tx = db.transaction(STORE, mode);
    const done = new Promise<void>((res, rej) => { tx!.oncomplete = () => res(); tx!.onerror = tx!.onabort = () => rej(tx!.error ?? new Error("aborted")); });
    done.catch(() => {});
    const value = await fn(tx.objectStore(STORE));
    return (await done, { ok: true, value });
  } catch (error) {
    try { tx?.abort(); } catch {}
    return { ok: false, issue: (error instanceof DOMException || error instanceof Error) && error.name === "QuotaExceededError" ? "quota" : "unavailable" };
  }
}
async function findRecord(store: IDBObjectStore, id: string): Promise<{ record: BrowserSaveRecord; remapped: boolean } | undefined> {
  const direct = await idbReq<BrowserSaveRecord | undefined>(store.get(id));
  if (direct) return { record: direct, remapped: false };
  const moved = (await idbReq<BrowserSaveRecord[]>(store.getAll())).find((r) => r.aliases?.includes(id));
  return moved && { record: moved, remapped: true };
}
async function removeServerCopy(id: string): Promise<boolean> {
  const r = await postJson(`/games/${encodeURIComponent(id)}/remove`, null);
  if (r?.ok || r?.status === 404) { orphans.delete(id); return true; }
  orphans.add(id);
  return false;
}
async function drainOrphans(): Promise<void> {
  for (const oid of [...orphans]) await removeServerCopy(oid);
}
async function releaseLease(origId: string, token: string): Promise<void> {
  await idbTx("readwrite", async (store) => {
    const hit = await findRecord(store, origId);
    if (hit && hit.record.lease?.token === token) await idbReq(store.put(stripLease(hit.record)));
  });
}
export async function syncBrowserGames(info: Start): Promise<SaveIssue | undefined> {
  if (!info.publicMode) return undefined;
  ensureChannel(); live.clear();
  if (orphans.size > 0) await drainOrphans();
  const res = await idbTx("readonly", (s) => idbReq<BrowserSaveRecord[]>(s.getAll()));
  const dead = new Set<string>([...deleted, ...orphans]);
  if (res.ok) for (const r of res.value) if (r.deleted) for (const k of [r.id, ...(r.aliases ?? [])]) { deleted.add(k); dead.add(k); }
  const visibleServer = info.games.filter((g) => !dead.has(g.id));
  for (const g of visibleServer) live.add(g.id);
  if (!res.ok) return (info.games = visibleServer, res.issue);
  const byId = new Map(visibleServer.map((g) => [g.id, g]));
  for (const r of res.value) {
    if (r.deleted) continue;
    revs.set(r.id, r.rev);
    if (!byId.has(r.id)) {
      const forkedFrom = forkedFromOf(r.save);
      byId.set(r.id, { id: r.id, world: r.world, time: r.time, ...(r.title && { title: r.title }), ...(forkedFrom && { forkedFrom }) });
    }
  }
  return (info.games = [...byId.values()].sort((a, b) => (b.time < a.time ? -1 : b.time > a.time ? 1 : 0)), undefined);
}
export async function persistLiveSave(id: string, world: string | null, initialTitle?: string): Promise<{ saved: boolean; issue?: SaveIssue }> {
  if (deleted.has(id)) return { saved: true };
  live.add(id);
  const res = await fetch(`/games/${encodeURIComponent(id)}/save`).catch(() => undefined);
  const save = res?.ok ? ((await res.json().catch(() => undefined)) as SavedFile | undefined) : undefined;
  if (!save?.steps) return { saved: false };
  const time = save.steps.at(-1)?.time ?? new Date().toISOString();
  return withSaveLock(async () => {
    if (deleted.has(id)) return { saved: true };
    const tx = await idbTx("readwrite", async (store) => {
      const hit = await findRecord(store, id);
      if (hit?.remapped || hit?.record.deleted) return undefined;
      const title = !hit ? (titles.has(id) ? titles.get(id) : initialTitle) : undefined;
      const d = decideSaveWrite(hit?.record, { id, world, ...(title ? { title } : {}), time, save, expectedRev: revs.get(id) });
      return (d.status === "write" && (await idbReq(store.put(d.record))), d);
    });
    if (!tx.ok) return { saved: false, issue: tx.issue };
    if (!tx.value) return { saved: true };
    if (tx.value.status === "conflict") return { saved: false, issue: "conflict" };
    if (tx.value.status === "stale" && !tx.value.existing) return { saved: false, issue: "unavailable" };
    const rec = "record" in tx.value ? tx.value.record : tx.value.existing;
    if (rec) revs.set(id, rec.rev);
    if (tx.value.status === "write") broadcast({ type: "saved", id, rev: tx.value.record.rev, stepCount: tx.value.record.stepCount, tabId: TAB });
    return { saved: true };
  });
}
export const restoreBrowserSave = (id: string): Promise<{ ok: true; id: string } | { ok: false; code: string }> => withSaveLock(async () => {
  await drainOrphans();
  const leaseToken = `${TAB}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const useLease = !getLocks();
  let rec: BrowserSaveRecord | undefined;
  for (let wait = 0; wait < 40; wait++) {
    const claim = await idbTx(useLease ? "readwrite" : "readonly", async (store) => {
      const hit = await findRecord(store, id);
      if (!hit || hit.record.deleted) return { kind: "not_found" as const };
      if (hit.remapped) return { kind: "done" as const, id: hit.record.id, rev: hit.record.rev };
      if (useLease) {
        const cur = hit.record;
        if (cur.lease && cur.lease.until > Date.now() && cur.lease.token !== leaseToken) return { kind: "wait" as const };
        const leased: BrowserSaveRecord = { ...cur, lease: { token: leaseToken, until: Date.now() + LEASE_MS } };
        await idbReq(store.put(leased));
        return { kind: "claimed" as const, rec: cur };
      }
      return { kind: "claimed" as const, rec: hit.record };
    });
    if (!claim.ok) return { ok: false, code: saveIssueKey(claim.issue) };
    if (claim.value.kind === "not_found") return { ok: false, code: "not_found" };
    if (claim.value.kind === "done") { revs.set(claim.value.id, claim.value.rev); live.add(claim.value.id); return { ok: true, id: claim.value.id }; }
    if (claim.value.kind === "claimed") { rec = claim.value.rec; break; }
    await new Promise<void>((resolve) => {
      const ac = new AbortController();
      const timer = setTimeout(() => { ac.abort(); resolve(); }, 60);
      subscribeBrowserSaves((m) => { if (m.type === "remapped" || m.type === "deleted") { clearTimeout(timer); ac.abort(); resolve(); } }, ac.signal);
    });
  }
  if (!rec) return { ok: false, code: "unavailable" };
  const origId = rec.id, origRev = rec.rev;
  const finishErr = async (code: string, newId?: string) => {
    if (useLease) await releaseLease(origId, leaseToken);
    if (newId && !(await removeServerCopy(newId))) return { ok: false as const, code: "unavailable" };
    return { ok: false as const, code };
  };
  const res = await postJson("/restore", rec.save);
  const data = res ? ((await res.json().catch(() => undefined)) as { id: string } | { ok: false; error: { code: string } } | undefined) : undefined;
  if (!data || !("id" in data)) return finishErr(data ? data.error.code : "unavailable");
  const newId = data.id;
  if (rec.title) {
    const ren = await postJson(`/games/${encodeURIComponent(newId)}/rename`, { title: rec.title });
    if (!ren?.ok) {
      const err = ren ? ((await ren.json().catch(() => undefined)) as { ok?: false; error?: { code: string } } | undefined) : undefined;
      return finishErr(err?.error?.code ?? "unavailable", newId);
    }
  }
  const remap = await idbTx("readwrite", async (store) => {
    const all = await idbReq<BrowserSaveRecord[]>(store.getAll());
    const cur = all.find((r) => matchId(r, origId) || matchId(r, id));
    if (!cur || cur.deleted) return { kind: "deleted" as const };
    if (cur.id !== origId) return { kind: "winner" as const, id: cur.id, rev: cur.rev };
    if (cur.rev !== origRev || (useLease && cur.lease && cur.lease.token !== leaseToken)) return { kind: "changed" as const };
    if (all.some((r) => r.id !== cur.id && matchId(r, newId))) return { kind: "collision" as const };
    const aliases = [...new Set([...(cur.aliases ?? []), cur.id, id])].filter((a) => a !== newId);
    const next: BrowserSaveRecord = { ...stripLease(cur), id: newId, ...(aliases.length ? { aliases } : {}), rev: cur.rev + 1, updatedAt: Date.now() };
    await idbReq(store.put(next));
    if (newId !== cur.id) await idbReq(store.delete(cur.id));
    return { kind: "ok" as const, record: next };
  });
  if (!remap.ok) return finishErr(saveIssueKey(remap.issue), newId);
  if (remap.value.kind === "winner") {
    if (!(await removeServerCopy(newId))) return { ok: false, code: "unavailable" };
    if (origId !== remap.value.id) migrateScopedAppearance("game", origId, remap.value.id);
    revs.set(remap.value.id, remap.value.rev); live.add(remap.value.id);
    return { ok: true, id: remap.value.id };
  }
  if (remap.value.kind === "deleted") { deleted.add(origId); deleted.add(id); return finishErr("not_found", newId); }
  if (remap.value.kind !== "ok") return finishErr("conflict", newId);
  if (origId !== newId) migrateScopedAppearance("game", origId, newId);
  if (id !== origId && id !== newId) migrateScopedAppearance("game", id, newId);
  revs.delete(origId); revs.set(newId, remap.value.record.rev); titles.delete(origId); live.delete(origId); live.add(newId);
  broadcast({ type: "remapped", oldId: origId, newId, rev: remap.value.record.rev, tabId: TAB });
  return { ok: true, id: newId };
});
export const renameBrowserSave = (id: string, title: string, renameServer?: (targetId: string, nextTitle: string) => Promise<ServerOpResult>): Promise<{ ok: true; id: string } | { ok: false; code: string }> =>
  withSaveLock(async () => {
    let curKey = id;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (deleted.has(curKey)) return { ok: false, code: "removed" };
      const read = await idbTx("readonly", (s) => findRecord(s, curKey));
      if (!read.ok) {
        if (renameServer) { const srv = await renameServer(curKey, title); if (!srv.ok && !(srv.status === 404 && srv.code === "not_found")) return { ok: false, code: srv.code }; }
        return { ok: false, code: saveIssueKey(read.issue) };
      }
      const cur = read.value?.record;
      if (cur?.deleted) { for (const k of [curKey, cur.id, ...(cur.aliases ?? [])]) deleted.add(k); return { ok: false, code: "removed" }; }
      const targetId = cur?.id ?? curKey;
      if (renameServer && (live.has(targetId) || read.value?.remapped || !cur || Boolean(cur.aliases?.length))) {
        const srv = await renameServer(targetId, title);
        if (!srv.ok && !(srv.status === 404 && srv.code === "not_found")) return { ok: false, code: srv.code };
      }
      const tx = await idbTx("readwrite", async (store) => {
        const hit = (await findRecord(store, targetId)) ?? (await findRecord(store, curKey));
        if (!hit) return { kind: "pending" as const, id: targetId };
        if (hit.record.deleted) return { kind: "deleted" as const };
        if (hit.record.id !== targetId) return { kind: "remapped" as const, nextId: hit.record.id };
        const next: BrowserSaveRecord = { ...hit.record, rev: hit.record.rev + 1, updatedAt: Date.now() };
        if (title) next.title = title; else delete next.title;
        return (await idbReq(store.put(next)), { kind: "ok" as const, id: next.id, rev: next.rev });
      });
      if (!tx.ok) return { ok: false, code: saveIssueKey(tx.issue) };
      if (tx.value.kind === "remapped") { curKey = tx.value.nextId; continue; }
      if (tx.value.kind === "deleted") return { ok: false, code: "removed" };
      titles.set(tx.value.id, title);
      if (tx.value.kind === "ok") { revs.set(tx.value.id, tx.value.rev); broadcast({ type: "renamed", id: tx.value.id, title, rev: tx.value.rev, tabId: TAB }); }
      return { ok: true, id: tx.value.id };
    }
    return { ok: false, code: "conflict" };
  });
export const removeBrowserSave = (id: string, removeServer?: (targetId: string) => Promise<ServerOpResult>): Promise<string | undefined> =>
  withSaveLock(async () => {
    let curKey = id;
    for (let attempt = 0; attempt < 2; attempt++) {
      const read = await idbTx("readonly", (s) => findRecord(s, curKey));
      if (!read.ok) {
        if (removeServer) { const srv = await removeServer(curKey); if (!srv.ok && !(srv.status === 404 && srv.code === "not_found")) return srv.code; }
        return saveIssueKey(read.issue);
      }
      const cur = read.value?.record, targetId = cur?.id ?? curKey;
      if (removeServer && (live.has(targetId) || read.value?.remapped || !cur || Boolean(cur.aliases?.length))) {
        const srv = await removeServer(targetId);
        if (!srv.ok && !(srv.status === 404 && srv.code === "not_found")) return srv.code;
      }
      const tx = await idbTx("readwrite", async (store) => {
        const hit = (await findRecord(store, targetId)) ?? (await findRecord(store, curKey));
        if (hit && !hit.record.deleted && hit.record.id !== targetId) return { kind: "remapped" as const, nextId: hit.record.id };
        const rec = hit?.record, keepId = rec?.id ?? targetId;
        const aliases = [...new Set([...(rec?.aliases ?? []), id, curKey, targetId])].filter((a) => a !== keepId);
        await idbReq(store.put({ id: keepId, ...(aliases.length ? { aliases } : {}), world: null, time: "", save: { covel: 1, steps: [] }, stepCount: 0, rev: (rec?.rev ?? 0) + 1, updatedAt: Date.now(), deleted: true } satisfies BrowserSaveRecord));
        return { kind: "ok" as const, ids: [...new Set([id, curKey, targetId, keepId, ...aliases])] };
      });
      if (!tx.ok) return saveIssueKey(tx.issue);
      if (tx.value.kind === "remapped") { curKey = tx.value.nextId; continue; }
      for (const k of tx.value.ids) { deleted.add(k); revs.delete(k); titles.delete(k); live.delete(k); }
      broadcast({ type: "deleted", ids: tx.value.ids, tabId: TAB });
      return undefined;
    }
    return "conflict";
  });
/** Reads a non-deleted browser save snapshot (including remapped aliases) through the shared IDB handle. */
export async function readBrowserSave(id: string): Promise<BrowserSaveRecord | null> {
  const res = await idbTx("readonly", (s) => findRecord(s, id));
  return res.ok && res.value && !res.value.record.deleted ? res.value.record : null;
}
