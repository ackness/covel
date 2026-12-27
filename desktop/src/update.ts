import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import {
  normalizeUpdateChannelConfig,
  readUpdateChannelConfig,
  writeUpdateChannelConfig,
  type UpdateChannelConfig,
  type UpdateSource,
} from "./paths.ts";
import {
  clearStagedRuntime,
  isAllowedRuntimeTarget,
  parseRuntimeManifest,
  planIncrementalDownload,
  readRuntimeState,
  runtimeSlotKey,
  slotMatchesChannel,
  stageRuntimeUpdate,
  verifyManifestSignature,
  RUNTIME_LAYERS,
  type ActiveRuntime,
  type IncrementalPlan,
  type RuntimeLayerName,
  type RuntimeManifest,
  type RuntimeUpdateMode,
} from "./runtime.ts";
import { compareVersions, normalizeVersion } from "./semver.ts";
import { EMBEDDED_UPDATE_PUBLIC_KEY } from "./update-key.ts";

export { compareVersions, normalizeVersion } from "./semver.ts";

export const RELEASES_API_URL = "https://api.github.com/repos/ackness/covel/releases/latest";
export const RELEASES_PAGE_URL = "https://github.com/ackness/covel/releases/latest";
const ALLOWED_RELEASE_PREFIX = "https://github.com/ackness/covel/releases/";
const ALLOWED_ASSET_PREFIX = "https://github.com/ackness/covel/releases/download/";
const ALLOWED_REDIRECT_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const MANIFEST_ASSET_NAME = "covel-runtime-manifest.json";
const MANIFEST_SIG_NAME = "covel-runtime-manifest.json.sig";
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_SIG_BYTES = 4 * 1024;
const MAX_REDIRECTS = 5;

export function shouldNotifyUpdate(currentVersion: string, latestVersion: string, ignoredVersion: unknown): boolean {
  const latest = normalizeVersion(latestVersion);
  const current = normalizeVersion(currentVersion);
  if (!latest || !current) return false;
  if (typeof ignoredVersion === "string" && normalizeVersion(ignoredVersion) === latest) return false;
  return compareVersions(latest, current) === 1;
}

export function readIgnoredVersion(stateFile: string): string | null {
  if (!existsSync(stateFile)) return null;
  try {
    const data = JSON.parse(readFileSync(stateFile, "utf8")) as { ignoredVersion?: unknown };
    return typeof data.ignoredVersion === "string" ? data.ignoredVersion : null;
  } catch {
    return null;
  }
}

export function writeIgnoredVersion(stateFile: string, version: string): void {
  const normalized = normalizeVersion(version);
  if (!normalized) return;
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ ignoredVersion: normalized }, null, 2) + "\n", "utf8");
}

export type UpdateNotice = {
  version: string;
  url: string;
};

export type CheckUpdateOptions = {
  currentVersion: string;
  stateFile: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

/** Best-effort check against GitHub Releases. Never throws and never downloads binaries. */
export async function checkForUpdate(options: CheckUpdateOptions): Promise<UpdateNotice | null> {
  const env = options.env ?? process.env;
  if (env.COVEL_NO_UPDATE_CHECK === "1") return null;

  const fetcher = options.fetchImpl ?? fetch;
  try {
    const response = await fetcher(RELEASES_API_URL, {
      headers: { accept: "application/vnd.github+json", "user-agent": `Covel/${options.currentVersion}` },
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      tag_name?: unknown;
      html_url?: unknown;
      draft?: unknown;
      prerelease?: unknown;
    };
    if (payload.draft === true || payload.prerelease === true) return null;
    if (typeof payload.tag_name !== "string") return null;
    const version = normalizeVersion(payload.tag_name);
    if (!version) return null;

    const ignored = readIgnoredVersion(options.stateFile);
    if (!shouldNotifyUpdate(options.currentVersion, version, ignored)) return null;

    const rawUrl = typeof payload.html_url === "string" ? payload.html_url : "";
    const url = rawUrl.startsWith(ALLOWED_RELEASE_PREFIX) ? rawUrl : RELEASES_PAGE_URL;
    return { version, url };
  } catch {
    return null;
  }
}

export type DesktopUpdateStatus = {
  channel: UpdateSource;
  customUrl?: string;
  state: "idle" | "checking" | "up_to_date" | "available" | "downloading" | "ready" | "error";
  currentVersion: string;
  currentCommit?: string;
  shellVersion: string;
  dataDir?: string;
  latestVersion?: string;
  latestCommit?: string;
  releaseUrl?: string;
  canApply?: boolean;
  canApplyFull?: boolean;
  requiresShellUpgrade?: boolean;
  downloadBytes?: number;
  fullBytes?: number;
  reusedLayers?: RuntimeLayerName[];
  appliedMode?: RuntimeUpdateMode;
  error?: string;
  checkedAt?: string;
};

type VerifiedUpdatePlan = {
  channel: UpdateChannelConfig;
  manifest: RuntimeManifest;
  manifestBytes: Buffer;
  sigText: string;
  plan: IncrementalPlan;
  assetUrls: Partial<Record<RuntimeLayerName, string>>;
  fullAssetUrl?: string;
  allowedAssetPrefix: string;
  allowedRedirectHosts: ReadonlySet<string>;
  pinRedirectOrigin?: string;
};

export type DesktopUpdaterOptions = {
  active: ActiveRuntime;
  bundledRoot: string;
  runtimeDir: string;
  dataDir: string;
  updateConfigFile: string;
  shellVersion: string;
  repository?: string;
  publicKey?: string;
  apiUrl?: string;
  allowedAssetPrefix?: string;
  allowedRedirectHosts?: ReadonlySet<string>;
  allowHttpForTests?: boolean;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader && /^\d+$/.test(lenHeader) && Number(lenHeader) > maxBytes) {
    throw new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) throw new Error(`Download exceeds maximum allowed size (${maxBytes} bytes)`);
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try {
      await reader.cancel();
    } catch {}
  }
  return Buffer.concat(chunks, total);
}

async function fetchVerifiedAsset(
  startUrl: string,
  options: {
    fetcher: typeof fetch;
    userAgent: string;
    maxBytes: number;
    timeoutMs: number;
    allowedAssetPrefix: string;
    allowedRedirectHosts: ReadonlySet<string>;
    pinRedirectOrigin?: string;
    allowHttpForTests: boolean;
  },
): Promise<Buffer> {
  if (!startUrl.startsWith(options.allowedAssetPrefix)) {
    throw new Error("Blocked untrusted release asset URL");
  }
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = URL.parse(current);
    if (!parsed) throw new Error("Invalid release asset URL");
    const validProto = parsed.protocol === "https:" || (options.allowHttpForTests && parsed.protocol === "http:");
    if (!validProto) throw new Error("Release asset must use HTTPS");
    if (hop > 0) {
      if (options.pinRedirectOrigin) {
        if (parsed.origin !== options.pinRedirectOrigin) throw new Error(`Blocked cross-origin redirect: ${parsed.origin}`);
      } else if (!options.allowedRedirectHosts.has(parsed.hostname.toLowerCase()) || (parsed.port && !options.allowHttpForTests && parsed.port !== "443")) {
        throw new Error(`Blocked untrusted redirect host: ${parsed.hostname}`);
      }
    }
    const res = await options.fetcher(current, {
      headers: { "user-agent": options.userAgent, accept: "application/octet-stream" },
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      try { await res.body?.cancel(); } catch {}
      const location = res.headers.get("location");
      if (!location || hop === MAX_REDIRECTS) throw new Error("Too many redirects while downloading release asset");
      current = new URL(location, current).toString();
      continue;
    }
    if (!res.ok) throw new Error(`Release asset download failed (HTTP ${res.status})`);
    return readBoundedBytes(res, options.maxBytes);
  }
  throw new Error("Release asset download exceeded redirect limit");
}

function isNewerBuild(
  latestVersion: string,
  latestCommit: string | undefined,
  currentVersion: string,
  currentCommit: string | undefined,
): boolean {
  const cmp = compareVersions(latestVersion, currentVersion);
  if (cmp === null) return false;
  if (cmp > 0) return true;
  if (cmp < 0) return false;
  return Boolean(latestCommit && currentCommit && latestCommit.toLowerCase() !== currentCommit.toLowerCase());
}

export type DesktopUpdater = {
  status: () => DesktopUpdateStatus;
  check: (force?: boolean) => Promise<DesktopUpdateStatus>;
  apply: (mode?: RuntimeUpdateMode) => Promise<DesktopUpdateStatus>;
  setChannel: (next: UpdateChannelConfig) => Promise<DesktopUpdateStatus>;
  beginTransition: () => void;
  setActiveRuntime: (next: ActiveRuntime) => void;
};

/**
 * Manages switchable update channels (`github` Releases or `custom` static CDN / Cloudflare R2),
 * Ed25519 manifest verification, and both incremental (3-layer reuse) and full-overwrite staging.
 */
export function createDesktopUpdater(options: DesktopUpdaterOptions): DesktopUpdater {
  let active = options.active;
  const fetcher = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const apiUrl = options.apiUrl ?? RELEASES_API_URL;
  const githubAssetPrefix = options.allowedAssetPrefix ?? ALLOWED_ASSET_PREFIX;
  const githubRedirectHosts = options.allowedRedirectHosts ?? ALLOWED_REDIRECT_HOSTS;
  const allowHttpForTests = options.allowHttpForTests ?? false;
  const publicKey = (options.publicKey ?? EMBEDDED_UPDATE_PUBLIC_KEY).trim();
  const timeoutMs = options.timeoutMs ?? 15_000;

  let channelCfg: UpdateChannelConfig = readUpdateChannelConfig(options.updateConfigFile, env, allowHttpForTests);
  let epoch = 0;
  let verifiedPlan: VerifiedUpdatePlan | null = null;
  let inFlightCheck: { epoch: number; promise: Promise<DesktopUpdateStatus> } | null = null;
  let inFlightApply: Promise<DesktopUpdateStatus> | null = null;

  const baseStatus = (): DesktopUpdateStatus => ({
    channel: channelCfg.source,
    ...(channelCfg.customUrl ? { customUrl: channelCfg.customUrl } : {}),
    state: "idle",
    currentVersion: active.version,
    ...(active.commit ? { currentCommit: active.commit } : {}),
    shellVersion: options.shellVersion,
    dataDir: options.dataDir,
  });

  let current: DesktopUpdateStatus = baseStatus();

  const syncStagedIfReady = (): boolean => {
    const st = readRuntimeState(options.runtimeDir);
    if (!st.staged || !slotMatchesChannel(st.staged, channelCfg)) return false;
    const slotKey = runtimeSlotKey(st.staged.version, st.staged.commit);
    if (st.failed.includes(st.staged.dir) || st.failed.includes(slotKey)) return false;
    if (!isNewerBuild(st.staged.version, st.staged.commit, active.version, active.commit) && st.staged.dir === active.slotDir) {
      return false;
    }
    current = {
      ...baseStatus(),
      state: "ready",
      latestVersion: st.staged.version,
      ...(st.staged.commit ? { latestCommit: st.staged.commit } : {}),
      releaseUrl: current.releaseUrl ?? RELEASES_PAGE_URL,
      checkedAt: current.checkedAt,
    };
    return true;
  };
  syncStagedIfReady();

  async function verifyManifestAndBuildPlan(params: {
    channel: UpdateChannelConfig;
    manifestUrl: string;
    sigUrl: string;
    expectedVersion?: string;
    resolveAssetUrl: (assetName: string) => string | undefined;
    allowedPrefix: string;
    allowedHosts: ReadonlySet<string>;
    pinRedirectOrigin?: string;
  }): Promise<{
    manifest?: RuntimeManifest;
    verified?: VerifiedUpdatePlan;
    requiresShellUpgrade?: boolean;
    error?: string;
  }> {
    if (!publicKey) return {};
    try {
      const fetchOpts = {
        fetcher,
        userAgent: `Covel/${active.version}`,
        timeoutMs,
        allowedAssetPrefix: params.allowedPrefix,
        allowedRedirectHosts: params.allowedHosts,
        pinRedirectOrigin: params.pinRedirectOrigin,
        allowHttpForTests,
      };
      const [manifestBytes, sigBytes] = await Promise.all([
        fetchVerifiedAsset(params.manifestUrl, { ...fetchOpts, maxBytes: MAX_MANIFEST_BYTES }),
        fetchVerifiedAsset(params.sigUrl, { ...fetchOpts, maxBytes: MAX_SIG_BYTES }),
      ]);
      const sigText = sigBytes.toString("utf8").trim();
      if (!verifyManifestSignature(manifestBytes, sigText, publicKey)) {
        return { error: "Runtime manifest signature verification failed" };
      }
      const manifest = parseRuntimeManifest(JSON.parse(manifestBytes.toString("utf8")));
      if (!manifest) return { error: "Runtime manifest schema is invalid" };
      if (params.expectedVersion && manifest.version !== params.expectedVersion) {
        return { error: "Runtime manifest version mismatch" };
      }

      const shellCmp = compareVersions(options.shellVersion, manifest.minShellVersion);
      if (shellCmp === null || shellCmp < 0) {
        return { manifest, requiresShellUpgrade: true };
      }

      const rtState = readRuntimeState(options.runtimeDir);
      const slotKey = runtimeSlotKey(manifest.version, manifest.commit);
      if (rtState.failedBuilds.includes(slotKey)) {
        return {
          manifest,
          error: "Previous startup of this build failed; download the full installer or try a newer release.",
        };
      }

      const plan = planIncrementalDownload(manifest, options.bundledRoot, options.runtimeDir, rtState);
      const assetUrls: Partial<Record<RuntimeLayerName, string>> = {};
      for (const layer of RUNTIME_LAYERS) {
        const url = params.resolveAssetUrl(manifest.layers[layer].asset);
        if (url && url.startsWith(params.allowedPrefix)) assetUrls[layer] = url;
      }
      const fullAssetUrl = manifest.full ? params.resolveAssetUrl(manifest.full.asset) : undefined;
      const validFullUrl = fullAssetUrl && fullAssetUrl.startsWith(params.allowedPrefix) ? fullAssetUrl : undefined;

      const missingAllFound = plan.missingLayers.every((layer) => Boolean(assetUrls[layer]));
      const canFull = Boolean(validFullUrl || RUNTIME_LAYERS.every((layer) => Boolean(assetUrls[layer])));
      if (!missingAllFound && !canFull) {
        return { manifest, error: "Release is missing one or more runtime archive files" };
      }

      return {
        manifest,
        verified: {
          channel: params.channel,
          manifest,
          manifestBytes,
          sigText,
          plan,
          assetUrls,
          fullAssetUrl: validFullUrl,
          allowedAssetPrefix: params.allowedPrefix,
          allowedRedirectHosts: params.allowedHosts,
          pinRedirectOrigin: params.pinRedirectOrigin,
        },
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function runCheck(force: boolean): Promise<DesktopUpdateStatus> {
    if (!force && env.COVEL_NO_UPDATE_CHECK === "1") return current;
    if (inFlightApply) return current;
    const myEpoch = epoch;
    const myChannel = { ...channelCfg };
    const commitIfCurrent = (next: DesktopUpdateStatus, nextPlan: VerifiedUpdatePlan | null): DesktopUpdateStatus => {
      if (myEpoch !== epoch) return current;
      verifiedPlan = nextPlan;
      current = next;
      return current;
    };
    const prev = current;
    current = { ...prev, channel: myChannel.source, ...(myChannel.customUrl ? { customUrl: myChannel.customUrl } : {}), state: "checking", error: undefined };
    const checkedAt = new Date().toISOString();

    try {
      if (myChannel.source === "custom") {
        const baseUrl = myChannel.customUrl;
        if (!baseUrl) throw new Error("Custom update channel URL is not configured");
        const parsedBase = new URL(baseUrl);
        const allowedPrefix = `${baseUrl}/`;
        const allowedHosts = new Set([parsedBase.hostname.toLowerCase()]);
        const pinRedirectOrigin = parsedBase.origin;
        const manifestUrl = `${baseUrl}/${MANIFEST_ASSET_NAME}`;
        const sigUrl = `${baseUrl}/${MANIFEST_SIG_NAME}`;

        if (!publicKey) {
          const manifestBytes = await fetchVerifiedAsset(manifestUrl, {
            fetcher,
            userAgent: `Covel/${active.version}`,
            maxBytes: MAX_MANIFEST_BYTES,
            timeoutMs,
            allowedAssetPrefix: allowedPrefix,
            allowedRedirectHosts: allowedHosts,
            pinRedirectOrigin,
            allowHttpForTests,
          });
          const manifest = parseRuntimeManifest(JSON.parse(manifestBytes.toString("utf8")));
          if (!manifest) throw new Error("Custom channel manifest is invalid");
          const releaseUrl = manifest.releaseUrl ?? RELEASES_PAGE_URL;
          const newer = isNewerBuild(manifest.version, manifest.commit, active.version, active.commit);
          return commitIfCurrent({
            ...baseStatus(),
            state: newer ? "available" : "up_to_date",
            latestVersion: manifest.version,
            latestCommit: manifest.commit,
            releaseUrl,
            canApply: false,
            canApplyFull: false,
            checkedAt,
          }, null);
        }

        const checked = await verifyManifestAndBuildPlan({
          channel: myChannel,
          manifestUrl,
          sigUrl,
          resolveAssetUrl: (name) => `${baseUrl}/${name}`,
          allowedPrefix,
          allowedHosts,
          pinRedirectOrigin,
        });
        if (!checked.manifest) {
          throw new Error(checked.error ?? "Failed to verify custom channel manifest");
        }
        const manifest = checked.manifest;
        const releaseUrl = manifest.releaseUrl ?? RELEASES_PAGE_URL;
        const rtState = readRuntimeState(options.runtimeDir);
        const targetSlot = runtimeSlotKey(manifest.version, manifest.commit);
        if (
          rtState.staged &&
          slotMatchesChannel(rtState.staged, myChannel) &&
          runtimeSlotKey(rtState.staged.version, rtState.staged.commit) === targetSlot &&
          !rtState.failed.includes(rtState.staged.dir)
        ) {
          return commitIfCurrent({ ...baseStatus(), state: "ready", latestVersion: manifest.version, latestCommit: manifest.commit, releaseUrl, checkedAt }, null);
        }

        const newer = isNewerBuild(manifest.version, manifest.commit, active.version, active.commit);
        const allowTarget = isAllowedRuntimeTarget(manifest.version, active.version);
        const plan = allowTarget ? (checked.verified ?? null) : null;
        const canInc = Boolean(newer && plan && plan.plan.missingLayers.every((l) => Boolean(plan.assetUrls[l])));
        const canFull = Boolean(allowTarget && plan && (plan.fullAssetUrl || RUNTIME_LAYERS.every((l) => Boolean(plan.assetUrls[l]))));
        return commitIfCurrent({
          ...baseStatus(),
          state: newer ? "available" : "up_to_date",
          latestVersion: manifest.version,
          latestCommit: manifest.commit,
          releaseUrl,
          canApply: canInc,
          canApplyFull: canFull,
          ...(checked.requiresShellUpgrade ? { requiresShellUpgrade: true } : {}),
          ...(plan ? { downloadBytes: plan.plan.downloadBytes, fullBytes: plan.plan.fullBytes, reusedLayers: plan.plan.reusedLayers } : {}),
          ...(checked.error ? { error: checked.error } : {}),
          checkedAt,
        }, plan);
      }

      // GitHub Releases channel
      const res = await fetcher(apiUrl, {
        headers: { accept: "application/vnd.github+json", "user-agent": `Covel/${active.version}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`GitHub API returned HTTP ${res.status}`);
      const payload = (await res.json()) as {
        tag_name?: unknown;
        html_url?: unknown;
        draft?: unknown;
        prerelease?: unknown;
        assets?: unknown;
      };
      if (payload.draft === true || payload.prerelease === true || typeof payload.tag_name !== "string") {
        if (myEpoch !== epoch) return current;
        if (!syncStagedIfReady()) current = { ...baseStatus(), state: "up_to_date", checkedAt };
        verifiedPlan = null;
        return current;
      }

      const latestVersion = normalizeVersion(payload.tag_name);
      const rawUrl = typeof payload.html_url === "string" ? payload.html_url : "";
      const releaseUrl = rawUrl.startsWith(ALLOWED_RELEASE_PREFIX) ? rawUrl : RELEASES_PAGE_URL;
      if (!latestVersion) {
        if (myEpoch !== epoch) return current;
        if (!syncStagedIfReady()) current = { ...baseStatus(), state: "up_to_date", releaseUrl, checkedAt };
        verifiedPlan = null;
        return current;
      }

      const assetMap = new Map<string, string>();
      if (Array.isArray(payload.assets)) {
        for (const item of payload.assets) {
          if (!item || typeof item !== "object") continue;
          const rec = item as { name?: unknown; browser_download_url?: unknown };
          if (typeof rec.name === "string" && typeof rec.browser_download_url === "string") {
            assetMap.set(rec.name, rec.browser_download_url);
          }
        }
      }

      const manifestUrl = assetMap.get(MANIFEST_ASSET_NAME);
      const sigUrl = assetMap.get(MANIFEST_SIG_NAME);
      const checked =
        publicKey && manifestUrl && sigUrl
          ? await verifyManifestAndBuildPlan({
              channel: myChannel,
              manifestUrl,
              sigUrl,
              expectedVersion: latestVersion,
              resolveAssetUrl: (name) => assetMap.get(name),
              allowedPrefix: githubAssetPrefix,
              allowedHosts: githubRedirectHosts,
            })
          : {};

      const latestCommit = checked.manifest?.commit;
      const rtState = readRuntimeState(options.runtimeDir);
      const stagedMatches =
        rtState.staged &&
        slotMatchesChannel(rtState.staged, myChannel) &&
        rtState.staged.version === latestVersion &&
        (!latestCommit || rtState.staged.commit === latestCommit) &&
        !rtState.failed.includes(rtState.staged.dir);
      if (stagedMatches) {
        return commitIfCurrent({ ...baseStatus(), state: "ready", latestVersion, ...(latestCommit ? { latestCommit } : {}), releaseUrl, checkedAt }, null);
      }

      const newer = isNewerBuild(latestVersion, latestCommit, active.version, active.commit);
      const allowTarget = isAllowedRuntimeTarget(latestVersion, active.version);
      const plan = allowTarget ? (checked.verified ?? null) : null;
      const canInc = Boolean(newer && plan && plan.plan.missingLayers.every((l) => Boolean(plan.assetUrls[l])));
      const canFull = Boolean(allowTarget && plan && (plan.fullAssetUrl || RUNTIME_LAYERS.every((l) => Boolean(plan.assetUrls[l]))));

      if (!newer) {
        if (myEpoch !== epoch) return current;
        if (!syncStagedIfReady()) {
          return commitIfCurrent({
            ...baseStatus(),
            state: "up_to_date",
            latestVersion,
            ...(latestCommit ? { latestCommit } : {}),
            releaseUrl,
            canApply: false,
            canApplyFull: canFull,
            ...(plan ? { fullBytes: plan.plan.fullBytes } : {}),
            checkedAt,
          }, plan);
        }
        return current;
      }

      return commitIfCurrent({
        ...baseStatus(),
        state: "available",
        latestVersion,
        ...(latestCommit ? { latestCommit } : {}),
        releaseUrl,
        canApply: canInc,
        canApplyFull: canFull,
        ...(checked.requiresShellUpgrade ? { requiresShellUpgrade: true } : {}),
        ...(plan ? { downloadBytes: plan.plan.downloadBytes, fullBytes: plan.plan.fullBytes, reusedLayers: plan.plan.reusedLayers } : {}),
        ...(checked.error ? { error: checked.error } : {}),
        checkedAt,
      }, plan);
    } catch (error) {
      if (myEpoch !== epoch) return current;
      current = {
        ...baseStatus(),
        state: "error",
        error: error instanceof Error ? error.message : String(error),
        checkedAt,
      };
      return current;
    }
  }

  async function runApply(mode: RuntimeUpdateMode): Promise<DesktopUpdateStatus> {
    if (!verifiedPlan || !publicKey) {
      return { ...current, state: "error", error: "No verified update is available to apply." };
    }
    const planSnapshot = verifiedPlan;
    current = { ...current, state: "downloading", appliedMode: mode, error: undefined };

    try {
      if (!verifyManifestSignature(planSnapshot.manifestBytes, planSnapshot.sigText, publicKey)) {
        throw new Error("Runtime manifest signature verification failed");
      }
      const fetchOpts = {
        fetcher,
        userAgent: `Covel/${active.version}`,
        timeoutMs: Math.max(timeoutMs, 60_000),
        allowedAssetPrefix: planSnapshot.allowedAssetPrefix,
        allowedRedirectHosts: planSnapshot.allowedRedirectHosts,
        pinRedirectOrigin: planSnapshot.pinRedirectOrigin,
        allowHttpForTests,
      };

      if (mode === "full" && planSnapshot.manifest.full && planSnapshot.fullAssetUrl) {
        const fullArchive = await fetchVerifiedAsset(planSnapshot.fullAssetUrl, {
          ...fetchOpts,
          maxBytes: planSnapshot.manifest.full.size,
        });
        await stageRuntimeUpdate({
          mode: "full",
          manifest: planSnapshot.manifest,
          fullArchive,
          runtimeDir: options.runtimeDir,
          currentVersion: active.version,
          channel: planSnapshot.channel,
          repository: options.repository,
        });
      } else {
        const layersToFetch = mode === "full" ? [...RUNTIME_LAYERS] : planSnapshot.plan.missingLayers;
        const layerBuffers: Partial<Record<RuntimeLayerName, Buffer>> = {};
        for (const layer of layersToFetch) {
          const spec = planSnapshot.manifest.layers[layer];
          const url = planSnapshot.assetUrls[layer];
          if (!url) throw new Error(`Missing download URL for layer ${layer}`);
          layerBuffers[layer] = await fetchVerifiedAsset(url, { ...fetchOpts, maxBytes: spec.size });
        }
        await stageRuntimeUpdate({
          mode,
          manifest: planSnapshot.manifest,
          layerBuffers,
          reuseSources: mode === "incremental" ? planSnapshot.plan.reuseSources : {},
          runtimeDir: options.runtimeDir,
          currentVersion: active.version,
          channel: planSnapshot.channel,
          repository: options.repository,
        });
      }

      verifiedPlan = null;
      current = {
        ...baseStatus(),
        state: "ready",
        latestVersion: planSnapshot.manifest.version,
        latestCommit: planSnapshot.manifest.commit,
        releaseUrl: current.releaseUrl ?? planSnapshot.manifest.releaseUrl ?? RELEASES_PAGE_URL,
        downloadBytes: mode === "full" ? planSnapshot.plan.fullBytes : planSnapshot.plan.downloadBytes,
        fullBytes: planSnapshot.plan.fullBytes,
        reusedLayers: mode === "full" ? [] : planSnapshot.plan.reusedLayers,
        appliedMode: mode,
        checkedAt: current.checkedAt,
      };
      return current;
    } catch (error) {
      current = {
        ...current,
        state: "error",
        error: error instanceof Error ? error.message : String(error),
      };
      return current;
    }
  }

  const check = (force = false): Promise<DesktopUpdateStatus> => {
    if (!inFlightCheck || inFlightCheck.epoch !== epoch) {
      const myEpoch = epoch;
      const promise = runCheck(force).finally(() => {
        if (inFlightCheck?.promise === promise) inFlightCheck = null;
      });
      inFlightCheck = { epoch: myEpoch, promise };
    }
    return inFlightCheck.promise;
  };

  return {
    status: () => ({ ...current }),
    check,
    apply: (mode: RuntimeUpdateMode = "incremental") => {
      if (!inFlightApply) {
        inFlightApply = runApply(mode).finally(() => {
          inFlightApply = null;
        });
      }
      return inFlightApply;
    },
    setChannel: async (next: UpdateChannelConfig) => {
      if (inFlightApply) throw new Error("Cannot switch update channel while a download is in progress");
      const clean = normalizeUpdateChannelConfig(next, allowHttpForTests);
      // Invalidate any previously staged build on disk BEFORE writing the new channel config so a crash can never boot an old-channel build.
      clearStagedRuntime(options.runtimeDir, options.dataDir);
      // Sync memory immediately after clearing staged so even if writing update.json throws, status() never stays stale "ready".
      epoch++;
      verifiedPlan = null;
      inFlightCheck = null;
      current = baseStatus();
      syncStagedIfReady();
      channelCfg = writeUpdateChannelConfig(options.updateConfigFile, clean, allowHttpForTests);
      current = baseStatus();
      return check(true);
    },
    beginTransition: () => {
      channelCfg = readUpdateChannelConfig(options.updateConfigFile, env, allowHttpForTests);
      epoch++;
      verifiedPlan = null;
      inFlightCheck = null;
      current = { ...baseStatus(), state: "checking" };
    },
    setActiveRuntime: (next: ActiveRuntime) => {
      active = next;
      channelCfg = readUpdateChannelConfig(options.updateConfigFile, env, allowHttpForTests);
      epoch++;
      verifiedPlan = null;
      inFlightCheck = null;
      current = baseStatus();
      syncStagedIfReady();
    },
  };
}

export type DesktopControlServer = {
  url: string;
  token: string;
  close: () => Promise<void>;
};

async function readJsonBody(req: IncomingMessage, maxBytes = 16 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("Request body too large");
    chunks.push(buf);
  }
  if (total === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected JSON object");
  return parsed as Record<string, unknown>;
}

/** Loopback-only Bearer-authenticated bridge allowing web/server.ts to inspect and trigger desktop updates. */
export async function createDesktopControlServer(
  updater: DesktopUpdater,
  callbacks: { onRestart: () => void; onOpenDataDir?: () => void },
): Promise<DesktopControlServer> {
  const token = randomBytes(24).toString("hex");
  const expectedDigest = createHash("sha256").update(token).digest();
  const authorized = (header: string | undefined): boolean => {
    const match = /^Bearer (.+)$/i.exec(header ?? "");
    if (!match) return false;
    const givenDigest = createHash("sha256").update(match[1]!).digest();
    return timingSafeEqual(givenDigest, expectedDigest);
  };

  const server: Server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    };
    if (!authorized(req.headers.authorization)) {
      send(401, { ok: false, error: "Unauthorized" });
      return;
    }
    const url = URL.parse(req.url ?? "/", "http://127.0.0.1");
    if (!url) {
      send(400, { ok: false, error: "Bad request" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/status") {
      send(200, updater.status());
      return;
    }
    if (req.method === "POST" && url.pathname === "/check") {
      void updater.check(true).then((st) => send(200, st)).catch((e) => send(500, { ok: false, error: String(e) }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/channel") {
      void readJsonBody(req)
        .then((body) => {
          const source = body.source === "custom" ? "custom" : body.source === "github" ? "github" : null;
          if (!source) {
            send(400, { ok: false, error: "Expected source: github or custom" });
            return;
          }
          const customUrl = typeof body.customUrl === "string" ? body.customUrl : undefined;
          return updater.setChannel({ source, ...(customUrl !== undefined ? { customUrl } : {}) }).then((st) => send(200, st));
        })
        .catch((e) => send(400, { ok: false, error: e instanceof Error ? e.message : String(e) }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/apply") {
      void readJsonBody(req)
        .then((body) => {
          const mode: RuntimeUpdateMode = body.mode === "full" ? "full" : "incremental";
          const current = updater.status();
          if (current.state === "downloading" || current.state === "ready") {
            send(200, current);
            return;
          }
          const allowed = mode === "full" ? current.canApplyFull : current.canApply;
          if (!allowed) {
            send(409, { ok: false, error: current.error ?? "No verified update is available for the selected mode" });
            return;
          }
          void updater.apply(mode);
          send(202, updater.status());
        })
        .catch((e) => send(400, { ok: false, error: e instanceof Error ? e.message : String(e) }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/restart") {
      if (updater.status().state !== "ready") {
        send(409, { ok: false, error: "No update is ready to apply" });
        return;
      }
      send(200, { ok: true, restarting: true });
      setImmediate(callbacks.onRestart);
      return;
    }
    if (req.method === "POST" && url.pathname === "/open-data-dir") {
      if (!callbacks.onOpenDataDir) {
        send(404, { ok: false, error: "Unavailable" });
        return;
      }
      callbacks.onOpenDataDir();
      send(200, { ok: true });
      return;
    }
    send(404, { ok: false, error: "Not found" });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      }),
  };
}
