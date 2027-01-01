import type { DirectProviderType, ModelParamsView, PublicModelsView } from "../../../web/messages.ts";
import { localModelBase } from "../../../web/shared/model-relay.ts";
import { activeRelayKey, approveRelay } from "@/lib/model-relay.ts";
import { fetchStart, postApi, syncPublicModelFlag } from "@/api/client.ts";
import { broadcastPublicModel, subscribeBrowserSaves, withSaveLock } from "@/lib/headless.ts";
import { openModel, sealModel } from "@/lib/public-model-crypto.ts";
import { emitModelsUpdated } from "@/lib/model-presets.ts";

const STORAGE_KEY = "covel:publicModel";
const VALID_TYPES = new Set<DirectProviderType>(["openai-compatible", "openai", "anthropic", "google", "vercel"]);

export type StoredPublicModel = { type: DirectProviderType; url: string; model: string; apiKey: string; planAuthorized?: boolean; params?: ModelParamsView };
type PublicModelOk = { ok: true; publicModels: PublicModelsView; hasModel: boolean };
export type PublicModelResponse =
  | (PublicModelOk & { persisted?: boolean; staleLeft?: boolean; localCleared?: boolean })
  | { ok: false; error: { code: string; message: string; retryable?: boolean } };

let cached: { raw: string; entry: StoredPublicModel } | undefined;
let clearFailed = false;
let mutationGen = 0;
let lastRehydrateRev: string | null = null;
let syncBound = false;
let inFlight: Promise<"restored" | "none" | "failed"> | null = null;
const listeners = new Set<(cleared?: boolean) => void>();
const notifyListeners = (cleared?: boolean) => { for (const fn of listeners) fn(cleared); };

let pendingClearWarning = false;

const warnLegacyRemovalFailed = () => {
  clearFailed = true;
  pendingClearWarning = true;
  broadcastPublicModel({ suppressAuto: true });
  if (typeof dispatchEvent === "function" && typeof CustomEvent === "function") {
    dispatchEvent(new CustomEvent("covel:toast", { detail: { titleKey: "public_model_clear_local_failed", variant: "warning" } }));
  }
  notifyListeners(false);
};

const purgeLegacy = (raw: string): null => {
  try {
    if (localStorage.getItem(STORAGE_KEY) !== raw) return null;
  } catch {
    warnLegacyRemovalFailed();
    return null;
  }
  if (!clearStoredPublicModel() && hasRawStoredPublicModel()) warnLegacyRemovalFailed();
  return null;
};

/** True when a prior attempt to clear browser-stored credentials failed and auto-restore is suppressed. */
export function hasPublicModelClearFailure(): boolean {
  return clearFailed;
}

/** Consumes any pre-boot clear-failure warning once the toast listener mounts. */
export function consumePublicModelClearWarning(): boolean {
  if (!pendingClearWarning) return false;
  pendingClearWarning = false;
  return true;
}

type PublicModelInput = Omit<StoredPublicModel, "apiKey"> & { apiKey?: string };
const normalizeBody = (input: PublicModelInput) => ({
  type: input.type, url: input.url.trim(), model: input.model.trim(),
  ...(input.apiKey?.trim() ? { apiKey: input.apiKey.trim() } : {}),
  ...(input.planAuthorized === true ? { planAuthorized: true } : {}),
  ...(input.params ? { params: input.params } : {}),
});

function ensureSync(): void {
  if (syncBound) return;
  syncBound = true;
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (ev: StorageEvent) => {
      if (ev.key !== null && ev.key !== STORAGE_KEY) return;
      mutationGen += 1;
      cached = undefined;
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

/** Render synchronously only from the exact entry we authenticated. */
export function readStoredPublicModel(): StoredPublicModel | null {
  try {
    return !clearFailed && cached && cached.raw === localStorage.getItem(STORAGE_KEY) ? cached.entry : null;
  } catch { return null; }
}

export async function loadStoredPublicModel(): Promise<StoredPublicModel | null> {
  ensureSync();
  if (clearFailed) return null;
  let legacyRaw: string | null = null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    if (cached?.raw === raw) return cached.entry;
    const legacy = raw.startsWith("{");
    if (legacy) legacyRaw = raw;
    if (!legacy && !raw.startsWith("v1:")) return null;
    const p = JSON.parse(legacy ? raw : await openModel(raw)) as StoredPublicModel;
    if (!p || !VALID_TYPES.has(p.type) || typeof p.url !== "string" || !p.url.trim() || typeof p.model !== "string" || !p.model.trim()) {
      return legacy ? purgeLegacy(raw) : null;
    }
    if (typeof p.apiKey !== "string" || (!p.apiKey.trim() && !localModelBase(p.url))) return legacy ? purgeLegacy(raw) : null;
    if (p.params !== undefined && (!p.params || typeof p.params !== "object" || Array.isArray(p.params))) return legacy ? purgeLegacy(raw) : null;
    const entry = { ...normalizeBody(p), apiKey: p.apiKey.trim() };
    const sealed = legacy ? await sealModel(JSON.stringify(entry)) : raw;
    // A clear or a newer save in another tab must win over a slow decrypt or migration.
    if (clearFailed || localStorage.getItem(STORAGE_KEY) !== raw) return null;
    if (legacy) localStorage.setItem(STORAGE_KEY, sealed);
    cached = { raw: sealed, entry };
    return entry;
  } catch {
    return legacyRaw !== null ? purgeLegacy(legacyRaw) : null;
  }
}

async function writeStoredPublicModel(entry: StoredPublicModel, generation: number) {
  try {
    const raw = await sealModel(JSON.stringify(entry));
    if (generation !== mutationGen) return { persisted: false, staleLeft: false };
    localStorage.setItem(STORAGE_KEY, raw);
    cached = { raw, entry };
    clearFailed = false;
    return { persisted: true, staleLeft: false };
  } catch {
    if (generation !== mutationGen) return { persisted: false, staleLeft: false };
    // Never fall back to plaintext or reuse an older key after a failed write.
    return { persisted: false, staleLeft: !clearStoredPublicModel() && hasRawStoredPublicModel() };
  }
}

function clearStoredPublicModel(): boolean {
  cached = undefined;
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
    const generation = ++mutationGen;
    lastRehydrateRev = null;
    const cleanUrl = input.url.trim();
    const effectiveKey = input.apiKey?.trim() || publicKeyFor(cleanUrl, input.type);
    const res = await postApi<PublicModelOk>("/models", normalizeBody({ ...input, apiKey: effectiveKey || undefined }));
    if (!("ok" in res && res.ok)) return res;
    const url = new URL(cleanUrl).href.replace(/\/+$/, "");
    const local = res.publicModels.relay && localModelBase(cleanUrl);
    approveRelay(local ? { url, type: input.type, apiKey: effectiveKey } : undefined);
    const write = effectiveKey || (local && !res.publicModels.active?.hasKey)
      ? await writeStoredPublicModel({ ...normalizeBody(input), url, apiKey: effectiveKey }, generation)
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
  if (!hasRawStoredPublicModel() || clearFailed) return Promise.resolve("none");
  if (inFlight) return inFlight;
  const run = withSaveLock(async (): Promise<"restored" | "none" | "failed"> => {
    const startGen = mutationGen;
    if (!(await loadStoredPublicModel())) return "none";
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
        const cur = await loadStoredPublicModel();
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
