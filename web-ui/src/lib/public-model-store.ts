import type { DirectProviderType, ModelParamsView, PublicModelsView } from "../../../web/messages.ts";
import { localModelBase } from "../../../web/shared/model-relay.ts";
import { activeRelayKey, approveRelay } from "@/lib/model-relay.ts";
import { fetchStart, postApi, syncPublicModelFlag } from "@/api/client.ts";
import { broadcastPublicModel, subscribeBrowserSaves, withSaveLock } from "@/lib/headless.ts";
import { emitModelsUpdated } from "@/lib/model-presets.ts";

const STORAGE_KEY = "covel:publicModel";
const VALID_TYPES = new Set<DirectProviderType>(["openai-compatible", "openai", "anthropic", "google", "vercel"]);

export type StoredPublicModel = { type: DirectProviderType; url: string; model: string; apiKey: string; planAuthorized?: boolean; params?: ModelParamsView };
type PublicModelOk = { ok: true; publicModels: PublicModelsView; hasModel: boolean };
export type PublicModelResponse =
  | (PublicModelOk & { persisted?: boolean; staleLeft?: boolean; localCleared?: boolean })
  | { ok: false; error: { code: string; message: string; retryable?: boolean } };

let clearFailed = false;
let mutationGen = 0;
let lastRehydrateRev: string | null = null;
let syncBound = false;
let inFlight: Promise<"restored" | "none" | "failed"> | null = null;
const listeners = new Set<(cleared?: boolean) => void>();
const notifyListeners = (cleared?: boolean) => { for (const fn of listeners) fn(cleared); };

type PublicModelInput = Omit<StoredPublicModel, "apiKey"> & { apiKey?: string };
const normalizeBody = (input: PublicModelInput) => ({
  type: input.type, url: input.url.trim(), model: input.model.trim(),
  ...(input.apiKey?.trim() ? { apiKey: input.apiKey.trim() } : {}),
  ...(input.planAuthorized ? { planAuthorized: true } : {}),
  ...(input.params ? { params: input.params } : {}),
});

function ensureSync(): void {
  if (syncBound) return;
  syncBound = true;
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (ev: StorageEvent) => {
      if (ev.key !== null && ev.key !== STORAGE_KEY) return;
      mutationGen += 1;
      const cleared = !ev.newValue;
      if (cleared) { approveRelay(); clearFailed = false; syncPublicModelFlag(false, true); }
      notifyListeners(cleared);
    });
  }
  subscribeBrowserSaves((msg) => {
    if (msg.type !== "public_model") return;
    mutationGen += 1;
    if (msg.suppressAuto !== undefined) clearFailed = msg.suppressAuto;
    if (msg.cleared) {
      approveRelay();
      syncPublicModelFlag(false, true);
      if (lastRehydrateRev !== null) {
        const rev = lastRehydrateRev;
        lastRehydrateRev = null;
        void withSaveLock(() => postApi<PublicModelOk>("/models", { clear: true, expectedRev: rev })).then((r) => {
          if ("ok" in r && r.ok) { syncPublicModelFlag(false, true); notifyListeners(true); }
        });
      }
    }
    notifyListeners(Boolean(msg.cleared));
  });
}

/** True when raw browser storage still holds an entry (even if marked stale after a failed removal). */
export function hasRawStoredPublicModel(): boolean {
  try { return Boolean(localStorage.getItem(STORAGE_KEY)); } catch { return false; }
}

/** Reads valid browser-local public-mode model credentials (returns null once marked stale by failed write/clear). */
export function readStoredPublicModel(): StoredPublicModel | null {
  ensureSync();
  if (clearFailed) return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const p = raw ? (JSON.parse(raw) as Partial<StoredPublicModel> | null) : null;
    if (!p || typeof p !== "object" || !VALID_TYPES.has(p.type as DirectProviderType)) return null;
    if (typeof p.url !== "string" || !p.url.trim() || typeof p.model !== "string" || !p.model.trim() || typeof p.apiKey !== "string" || (!p.apiKey.trim() && !localModelBase(p.url))) return null;
    return {
      type: p.type as DirectProviderType, url: p.url.trim(), model: p.model.trim(), apiKey: p.apiKey.trim(),
      planAuthorized: p.planAuthorized === true,
      ...(p.params && typeof p.params === "object" && !Array.isArray(p.params) ? { params: p.params } : {}),
    };
  } catch { return null; }
}

export function writeStoredPublicModel(entry: StoredPublicModel): { persisted: boolean; staleLeft: boolean } {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...normalizeBody(entry), apiKey: entry.apiKey.trim() }));
    clearFailed = false;
    return { persisted: true, staleLeft: false };
  } catch {
    // Evict any stale previous config; if removal also fails, mark stale so neither auto-restore nor save/test reuses it.
    try { localStorage.removeItem(STORAGE_KEY); clearFailed = false; return { persisted: false, staleLeft: false }; }
    catch { clearFailed = true; return { persisted: false, staleLeft: hasRawStoredPublicModel() }; }
  }
}

export function clearStoredPublicModel(): boolean {
  try { localStorage.removeItem(STORAGE_KEY); clearFailed = false; return true; }
  catch { clearFailed = true; return false; }
}

export function subscribeStoredPublicModel(fn: (cleared?: boolean) => void, signal?: AbortSignal): void {
  ensureSync();
  listeners.add(fn);
  signal?.addEventListener("abort", () => listeners.delete(fn), { once: true });
}

export function publicKeyFor(url: string, type: DirectProviderType): string {
  const stored = readStoredPublicModel();
  if (stored?.type === type && stored.url === url) return stored.apiKey;
  return activeRelayKey(url, type);
}

/** Applies a visitor model config to server memory and persists credentials locally in the browser when available. */
export function applyPublicModel(input: PublicModelInput): Promise<PublicModelResponse> {
  ensureSync();
  return withSaveLock(async () => {
    mutationGen += 1;
    lastRehydrateRev = null;
    const cleanUrl = input.url.trim();
    const effectiveKey = input.apiKey?.trim() || publicKeyFor(cleanUrl, input.type);
    const res = await postApi<PublicModelOk>("/models", normalizeBody({ ...input, apiKey: effectiveKey || undefined }));
    if (!("ok" in res && res.ok)) return res;
    const url = new URL(cleanUrl).href.replace(/\/+$/, "");
    const local = res.publicModels.relay && localModelBase(cleanUrl);
    approveRelay(local ? { url, type: input.type, apiKey: effectiveKey } : undefined);
    const write = effectiveKey || (local && !res.publicModels.active?.hasKey)
      ? writeStoredPublicModel({ ...input, url, apiKey: effectiveKey })
      : { persisted: false, staleLeft: clearFailed && hasRawStoredPublicModel() };
    syncPublicModelFlag(res.hasModel, !res.hasModel);
    broadcastPublicModel({ suppressAuto: clearFailed });
    return { ...res, persisted: write.persisted, staleLeft: write.staleLeft };
  });
}

/** Clears both browser-local credentials and the server's ephemeral in-memory session key atomically. */
export function clearPublicModel(): Promise<PublicModelResponse> {
  ensureSync();
  return withSaveLock(async () => {
    mutationGen += 1;
    lastRehydrateRev = null;
    approveRelay();
    let localCleared = clearStoredPublicModel();
    const res = await postApi<PublicModelOk>("/models", { clear: true });
    if (("ok" in res && res.ok) || (!res.ok && res.error.code === "not_allowed")) {
      if (!localCleared) localCleared = clearStoredPublicModel();
      syncPublicModelFlag(false, true);
      broadcastPublicModel({ suppressAuto: !localCleared, cleared: true });
      return "ok" in res && res.ok ? { ...res, localCleared } : { ok: true, publicModels: { allowed: [] }, hasModel: false, localCleared };
    }
    return res;
  });
}

/** Shared clear-and-notify flow for public-mode fallback buttons on Home and read-only Models tab. */
export async function clearPublicModelFeedback(deps: {
  clearModelLost: () => void;
  refreshStart: () => Promise<unknown>;
  toast: (opts: { title: string; variant: "success" | "warning" | "destructive" }) => void;
  t: (key: string) => string;
  isMounted?: () => boolean;
}): Promise<void> {
  const res = await clearPublicModel();
  if (deps.isMounted && !deps.isMounted()) return;
  if ("ok" in res && res.ok) {
    deps.clearModelLost();
    await deps.refreshStart();
    if (deps.isMounted && !deps.isMounted()) return;
    await emitModelsUpdated(false, true);
    const localOk = res.localCleared !== false;
    deps.toast({ title: deps.t(localOk ? "public_model_cleared" : "public_model_clear_local_failed"), variant: localOk ? "success" : "warning" });
  } else {
    deps.toast({ title: res.error.message || deps.t(res.error.code), variant: "destructive" });
  }
}

/**
 * Re-applies browser-local public model credentials to a fresh server session after restarts or eviction.
 * Protected by `withSaveLock`, server `expectedRev`, cross-tab `mutationGen`/`clearFailed`, and versioned compensation.
 */
export function rehydratePublicModel(language = "en"): Promise<"restored" | "none" | "failed"> {
  ensureSync();
  if (!readStoredPublicModel()) return Promise.resolve("none");
  if (inFlight) return inFlight;
  const run = withSaveLock(async (): Promise<"restored" | "none" | "failed"> => {
    const startGen = mutationGen;
    if (!readStoredPublicModel()) return "none";
    const probe = await fetchStart(language);
    if (!probe.ok) return "failed";
    if (!probe.data.publicMode || startGen !== mutationGen || clearFailed) return "none";
    if (probe.data.hasModel) {
      if (probe.data.publicModels?.relay) approveRelay(readStoredPublicModel() ?? undefined);
      syncPublicModelFlag(true);
      return "restored";
    }
    const latest = readStoredPublicModel();
    if (!latest) return "none";
    if (!probe.data.publicModels?.allowed.length) return "failed";
    const expectedRev = probe.data.publicModels.rev;
    const res = await postApi<PublicModelOk>("/models", { ...normalizeBody(latest), ...(expectedRev !== undefined ? { expectedRev } : {}) });
    if ("ok" in res && res.ok && res.hasModel) {
      let activeRev: string | null = res.publicModels.rev ?? null;
      if (startGen !== mutationGen || clearFailed || !readStoredPublicModel()) {
        const cur = readStoredPublicModel();
        if (!cur) {
          await postApi<PublicModelOk>("/models", { clear: true, ...(activeRev !== null ? { expectedRev: activeRev } : {}) });
          syncPublicModelFlag(false, true);
          return "none";
        }
        if (cur.apiKey !== latest.apiKey || cur.url !== latest.url || cur.model !== latest.model || cur.type !== latest.type) {
          const r2 = await postApi<PublicModelOk>("/models", { ...normalizeBody(cur), ...(activeRev !== null ? { expectedRev: activeRev } : {}) });
          activeRev = "ok" in r2 && r2.ok ? (r2.publicModels.rev ?? null) : null;
        }
      }
      approveRelay(res.publicModels.relay ? readStoredPublicModel() ?? undefined : undefined);
      lastRehydrateRev = activeRev;
      syncPublicModelFlag(true);
      return "restored";
    }
    return !res.ok && res.error.code === "conflict" ? "none" : "failed";
  });
  inFlight = run;
  void run.finally(() => { if (inFlight === run) inFlight = null; });
  return run;
}
