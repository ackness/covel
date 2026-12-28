import { readBodyBuffer } from "../cli/host-io.ts";
import { changelog, cmpSemver, markdownNotes, parseSemver, selectNotes } from "./changelog.ts";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fail } from "#kernel";
import type { BuildInfo, UpdateStatusView } from "./messages.ts";

const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const DEFAULT_REPO = "https://github.com/ackness/covel";
const CACHE_TTL_MS = 15 * 60 * 1000;

let cachedGitCommit: string | null | undefined;

function cleanHttpsRepo(raw: string | undefined): string {
  const parsed = raw ? URL.parse(raw.trim()) : null;
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) return DEFAULT_REPO;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127);
  }
  return h.includes(":") && (h === "::" || h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("::ffff:"));
}

function cleanCustomUrl(raw: string | undefined, allowHttp = false): string | null {
  const parsed = raw?.trim() ? URL.parse(raw.trim()) : null;
  if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) return null;
  if (!allowHttp && isPrivateHost(parsed.hostname)) return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function readJsonObj(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
  } catch { return undefined; }
}

/** Resolves version, commit hash, repository, and desktop runtime metadata from build-info.json, env, package.json, or git. */
export function resolveBuildInfo(override?: {
  repository?: string; commit?: string; version?: string; rootDir?: string; dataDir?: string; env?: NodeJS.ProcessEnv;
}): BuildInfo {
  const env = override?.env ?? process.env;
  const rootDir = override?.rootDir ?? resolve(import.meta.dirname, "..");
  const fileInfo = readJsonObj(join(rootDir, "build-info.json")), pkgInfo = readJsonObj(join(rootDir, "package.json"));
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const repository = cleanHttpsRepo(override?.repository ?? env.COVEL_PUBLIC_REPO ?? str(fileInfo?.repository));
  const version = override?.version?.trim() || env.COVEL_BUILD_VERSION?.trim() || str(fileInfo?.version) || str(pkgInfo?.version) || "0.0.0";
  const rawCommit = [override?.commit, env.COVEL_BUILD_COMMIT, env.RENDER_GIT_COMMIT, env.GIT_SHA, env.SOURCE_COMMIT, env.GITHUB_SHA, str(fileInfo?.commit)]
    .map((v) => v?.trim()).find(Boolean) ?? (() => {
    if (override?.rootDir) return undefined;
    if (cachedGitCommit === undefined) {
      try { cachedGitCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }).trim(); }
      catch { cachedGitCommit = null; }
    }
    return cachedGitCommit ?? undefined;
  })();
  const commit = rawCommit && COMMIT_RE.test(rawCommit) ? rawCommit.toLowerCase() : undefined;
  const shellVersion = env.COVEL_SHELL_VERSION?.trim() || undefined;
  const rawSource = env.COVEL_RUNTIME_SOURCE?.trim();
  const runtimeSource = rawSource === "bundled" || rawSource === "updated" ? rawSource : undefined;
  const canOpenDataDir = Boolean(loopbackControlOrigin(env.COVEL_DESKTOP_CONTROL_URL) && env.COVEL_DESKTOP_CONTROL_TOKEN?.trim());
  const dataDir = canOpenDataDir ? (env.COVEL_DATA_DIR?.trim() || override?.dataDir || undefined) : undefined;
  return { version, repository, ...(commit ? { commit } : {}), ...(shellVersion ? { shellVersion } : {}), ...(runtimeSource ? { runtimeSource } : {}), ...(dataDir ? { dataDir } : {}), ...(canOpenDataDir ? { canOpenDataDir: true } : {}) };
}

function loopbackControlOrigin(rawUrl: string | undefined): string | undefined {
  const parsed = rawUrl ? URL.parse(rawUrl.trim()) : null;
  if (!parsed || parsed.protocol !== "http:" || !parsed.port || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
  return parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" ? parsed.origin : undefined;
}

function githubApiLatestUrl(repository: string): string {
  const parsed = URL.parse(repository);
  const parts = parsed?.hostname === "github.com" ? parsed.pathname.split("/").filter(Boolean) : [];
  return parts.length >= 2 ? `https://api.github.com/repos/${parts[0]}/${parts[1]}/releases/latest` : "https://api.github.com/repos/ackness/covel/releases/latest";
}

export type UpdateAction =
  | { action: "dismiss"; version: string }
  | { action: "check" }
  | { action: "apply"; mode?: "incremental" | "full" }
  | { action: "restart" }
  | { action: "open_data_dir" }
  | { action: "channel"; source: "github" | "custom"; customUrl?: string };

/** Handles GET/POST /update via Desktop loopback control (when embedded) or GitHub / Custom CDN (standalone web). */
export function createUpdateService(options: {
  build: BuildInfo; getFetch: () => typeof fetch; dataDir?: string; apiUrl?: string; env?: NodeJS.ProcessEnv; allowHttpCustom?: boolean;
}) {
  const env = options.env ?? process.env;
  const controlOrigin = loopbackControlOrigin(env.COVEL_DESKTOP_CONTROL_URL);
  const controlToken = env.COVEL_DESKTOP_CONTROL_TOKEN?.trim();
  const hasDesktopControl = Boolean(controlOrigin && controlToken);
  const apiUrl = options.apiUrl ?? githubApiLatestUrl(options.build.repository);
  const releasePrefix = `${options.build.repository.replace(/\/+$/, "")}/releases/`;
  const fallbackReleaseUrl = `${options.build.repository.replace(/\/+$/, "")}/releases/latest`;
  const configFile = options.dataDir ? join(options.dataDir, "update.json") : undefined;
  // Desktop restarts on a new loopback port, so browser storage alone cannot remember dismissal.
  const ignoredFile = hasDesktopControl && options.dataDir ? join(options.dataDir, "ignored-update.json") : undefined;
  const allowHttp = Boolean(options.allowHttpCustom);

  const readChannel = (): { source: "github" | "custom"; customUrl?: string } => {
    const envSrc = env.COVEL_UPDATE_SOURCE?.trim().toLowerCase(), envUrl = cleanCustomUrl(env.COVEL_UPDATE_URL, allowHttp) ?? undefined;
    if (envSrc === "custom" && envUrl) return { source: "custom", customUrl: envUrl };
    if (envSrc === "github") return envUrl ? { source: "github", customUrl: envUrl } : { source: "github" };
    const saved = configFile ? readJsonObj(configFile) : undefined;
    const savedUrl = typeof saved?.customUrl === "string" ? cleanCustomUrl(saved.customUrl, allowHttp) ?? undefined : undefined;
    if (saved?.source === "custom" && savedUrl) return { source: "custom", customUrl: savedUrl };
    return savedUrl ? { source: "github", customUrl: savedUrl } : envUrl ? { source: "github", customUrl: envUrl } : { source: "github" };
  };

  let channel = readChannel();
  let epoch = 0;
  let cached: { status: UpdateStatusView; at: number } | undefined;
  let inFlight: { epoch: number; promise: Promise<UpdateStatusView> } | undefined;

  const baseStatus = (ch = channel): UpdateStatusView => ({
    channel: ch.source, ...(ch.customUrl ? { customUrl: ch.customUrl } : {}), state: "idle",
    currentVersion: options.build.version, ...(options.build.commit ? { currentCommit: options.build.commit } : {}),
    ...(options.build.shellVersion ? { shellVersion: options.build.shellVersion } : {}),
    canConfigureChannel: Boolean(hasDesktopControl || configFile),
  });

  async function proxyDesktop(method: "GET" | "POST", path: string, payload?: unknown): Promise<{ status: number; body: unknown }> {
    try {
      const res = await fetch(`${controlOrigin}${path}`, {
        method,
        headers: { authorization: `Bearer ${controlToken}`, ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(20_000),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `Desktop control returned HTTP ${res.status}` }));
      if (data && typeof data === "object" && "channel" in data) {
        const ignored = ignoredFile && readJsonObj(ignoredFile)?.version;
        Object.assign(data, { canConfigureChannel: true }, typeof ignored === "string" && { ignoredVersion: ignored });
      }
      return { status: res.status, body: data };
    } catch (error) {
      throw fail("unavailable", error instanceof Error ? error.message : "Desktop updater unavailable", { retryable: true });
    }
  }

  async function fetchUpdateJson(startUrl: string, githubAsset = false): Promise<Record<string, unknown>> {
    const origin = new URL(startUrl).origin;
    const signal = AbortSignal.timeout(8000);
    let cur = startUrl;
    for (let hop = 0; hop <= 5; hop++) {
      const res = await options.getFetch()(cur, { headers: { accept: "application/json", "user-agent": `Covel/${options.build.version}` }, redirect: "manual", signal });
      if (res.status >= 300 && res.status < 400) {
        try { await res.body?.cancel(); } catch {}
        const loc = res.headers.get("location");
        if (!loc || hop === 5) throw new Error("Too many redirects");
        const next = new URL(loc, cur);
        const trusted = githubAsset && ["https://objects.githubusercontent.com", "https://release-assets.githubusercontent.com"].includes(next.origin);
        if (next.username || next.password || (next.origin !== origin && !trusted)) throw new Error("Blocked cross-origin redirect on custom update source");
        cur = next.toString();
        continue;
      }
      if (githubAsset && res.status === 404) {
        await res.body?.cancel();
        return { schema: 1, releases: markdownNotes(await fetchUpdateJson(apiUrl.replace(/\/latest$/, "?per_page=40"))) };
      }
      const len = res.headers.get("content-length");
      if (!res.ok || (len && Number(len) > 256 * 1024)) {
        await res.body?.cancel();
        throw new Error(res.ok ? "Manifest too large" : `Update server returned HTTP ${res.status}`);
      }
      const buf = (await readBodyBuffer(res.body, 256 * 1024, { onLimit: () => new Error("Manifest too large"), signal })) ?? Buffer.alloc(0);
      return JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
    }
    throw new Error("Too many redirects");
  }

  async function checkStandalone(force: boolean): Promise<UpdateStatusView> {
    if (!force && env.COVEL_NO_UPDATE_CHECK === "1") return cached?.status ?? baseStatus();
    if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.status;
    if (inFlight && inFlight.epoch === epoch) return inFlight.promise;
    const myEpoch = epoch, myChannel = { ...channel };
    let promise!: Promise<UpdateStatusView>;
    promise = (async (): Promise<UpdateStatusView> => {
      const checkedAt = new Date().toISOString();
      try {
        let latestVersion: string | null = null, latestCommit: string | undefined, releaseUrl = fallbackReleaseUrl;
        if (myChannel.source === "custom") {
          if (!myChannel.customUrl) throw new Error("Custom update URL is not configured");
          const manifest = await fetchUpdateJson(`${myChannel.customUrl}/covel-runtime-manifest.json`);
          latestVersion = typeof manifest.version === "string" ? parseSemver(manifest.version)?.text ?? null : null;
          latestCommit = typeof manifest.commit === "string" && COMMIT_RE.test(manifest.commit) ? manifest.commit.toLowerCase() : undefined;
          const rawUrl = typeof manifest.releaseUrl === "string" ? manifest.releaseUrl.trim() : "";
          if (rawUrl && URL.parse(rawUrl)?.protocol === "https:") releaseUrl = rawUrl;
        } else {
          const res = await options.getFetch()(apiUrl, { headers: { accept: "application/vnd.github+json", "user-agent": `Covel/${options.build.version}` }, signal: AbortSignal.timeout(8000) });
          if (!res.ok) throw new Error(`GitHub API returned HTTP ${res.status}`);
          const payload = (await res.json()) as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown };
          if (payload.draft === true || payload.prerelease === true || typeof payload.tag_name !== "string") {
            if (myEpoch !== epoch) return cached?.status ?? baseStatus();
            const st: UpdateStatusView = { ...baseStatus(myChannel), state: "up_to_date", checkedAt };
            cached = { status: st, at: Date.now() };
            return st;
          }
          latestVersion = parseSemver(payload.tag_name)?.text ?? null;
          const rawUrl = typeof payload.html_url === "string" ? payload.html_url : "";
          if (rawUrl.startsWith(releasePrefix)) releaseUrl = rawUrl;
        }
        if (myEpoch !== epoch) return cached?.status ?? baseStatus();
        const cmp = latestVersion ? cmpSemver(latestVersion, options.build.version) : null;
        const newer = cmp === 1 || (cmp === 0 && Boolean(latestCommit && options.build.commit && latestCommit !== options.build.commit));
        const st: UpdateStatusView = newer
          ? { ...baseStatus(myChannel), state: "available", latestVersion: latestVersion!, ...(latestCommit ? { latestCommit } : {}), releaseUrl, canApply: false, checkedAt }
          : { ...baseStatus(myChannel), state: "up_to_date", ...(latestVersion ? { latestVersion } : {}), ...(latestCommit ? { latestCommit } : {}), releaseUrl, checkedAt };
        cached = { status: st, at: Date.now() };
        return st;
      } catch (error) {
        if (myEpoch !== epoch) return cached?.status ?? baseStatus();
        return { ...baseStatus(myChannel), state: "error", error: error instanceof Error ? error.message : String(error), checkedAt };
      } finally { if (inFlight?.promise === promise) inFlight = undefined; }
    })();
    inFlight = { epoch: myEpoch, promise };
    return promise;
  }

  return {
    async notes(language: string) {
      const requestedEpoch = epoch;
      const status = hasDesktopControl ? await this.getStatus().catch(() => baseStatus()) : cached?.status ?? baseStatus();
      const { currentVersion, latestVersion = currentVersion } = status;
      const cmp = cmpSemver(latestVersion, currentVersion);
      if (cmp === 0 && status.latestCommit && status.currentCommit && status.latestCommit !== status.currentCommit) return { total: 0, versions: [], items: [] };
      const local = changelog.safeParse(readJsonObj(join(import.meta.dirname, "covel-changelog.json")));
      const bundled = selectNotes(local.data?.releases ?? [], currentVersion, latestVersion, language);
      if (cmp !== 1 || requestedEpoch !== epoch) return bundled;
      try {
        const github = status.channel === "github";
        const base = github ? fallbackReleaseUrl + "/download" : cleanCustomUrl(status.customUrl, allowHttp);
        if (!base || (github && new URL(base).origin !== "https://github.com")) return bundled;
        const data = await fetchUpdateJson(`${base}/covel-changelog.json`, github);
        if (requestedEpoch === epoch) return selectNotes(changelog.parse(data).releases, currentVersion, latestVersion, language);
      } catch { /* Missing or malformed release notes must never block updates. */ }
      return bundled;
    },
    async getStatus(): Promise<UpdateStatusView> {
      if (hasDesktopControl) {
        const res = await proxyDesktop("GET", "/status");
        if (res.status >= 400) throw fail("unavailable", "Desktop updater unavailable", { retryable: true });
        return res.body as UpdateStatusView;
      }
      return checkStandalone(false);
    },
    async runAction(input: UpdateAction): Promise<{ status: number; body: unknown }> {
      if (hasDesktopControl) {
        if (input.action === "dismiss") {
          const parts = input.version.split("@");
          const valid = parts.length <= 2 && Boolean(parseSemver(parts[0] ?? "")) && (parts.length === 1 || COMMIT_RE.test(parts[1] ?? ""));
          if (ignoredFile && valid) try { mkdirSync(dirname(ignoredFile), { recursive: true }); writeFileSync(ignoredFile, JSON.stringify({ version: input.version })); } catch {}
          return { status: 200, body: { ok: true } };
        }
        if (input.action === "channel") epoch++;
        if (input.action === "check") return proxyDesktop("POST", "/check");
        if (input.action === "apply") return proxyDesktop("POST", "/apply", { mode: input.mode ?? "incremental" });
        if (input.action === "restart") return proxyDesktop("POST", "/restart");
        if (input.action === "open_data_dir") return proxyDesktop("POST", "/open-data-dir");
        return proxyDesktop("POST", "/channel", { source: input.source, ...(input.customUrl !== undefined ? { customUrl: input.customUrl } : {}) });
      }
      if (input.action === "check") return { status: 200, body: await checkStandalone(true) };
      if (input.action === "channel") {
        const url = input.customUrl ? cleanCustomUrl(input.customUrl, allowHttp) : null;
        if (input.source === "custom" && !url) throw fail("invalid_input", "Custom update channel requires a valid public HTTPS base URL");
        if (input.customUrl?.trim() && !url) throw fail("invalid_input", "Invalid custom update URL");
        const nextChannel: { source: "github" | "custom"; customUrl?: string } = { source: input.source, ...(url ? { customUrl: url } : {}) };
        if (configFile) {
          mkdirSync(dirname(configFile), { recursive: true });
          const tmp = join(dirname(configFile), `.update-${randomBytes(6).toString("hex")}.tmp`);
          try { writeFileSync(tmp, JSON.stringify(nextChannel, null, 2) + "\n", "utf8"); renameSync(tmp, configFile); }
          catch (err) { rmSync(tmp, { force: true }); throw err; }
        }
        channel = nextChannel;
        epoch++;
        inFlight = undefined;
        cached = undefined;
        return { status: 200, body: await checkStandalone(true) };
      }
      throw fail("not_allowed", "This action is only available inside the Covel desktop app");
    },
  };
}
