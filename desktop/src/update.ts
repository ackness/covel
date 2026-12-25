import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const RELEASES_API_URL = "https://api.github.com/repos/ackness/covel/releases/latest";
export const RELEASES_PAGE_URL = "https://github.com/ackness/covel/releases/latest";
const ALLOWED_RELEASE_PREFIX = "https://github.com/ackness/covel/releases/";

type ParsedVersion = {
  major: string;
  minor: string;
  patch: string;
  prerelease: string[];
};

const SEMVER =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseVersion(raw: string): ParsedVersion | null {
  const match = SEMVER.exec(raw.trim());
  if (!match) return null;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some((part) => /^\d+$/.test(part) && /^0\d+/.test(part))) return null;
  return { major: match[1]!, minor: match[2]!, patch: match[3]!, prerelease };
}

function compareNumeric(left: string, right: string): number {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

function comparePrerelease(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const count = Math.max(left.length, right.length);
  for (let i = 0; i < count; i++) {
    const a = left[i];
    const b = right[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) return compareNumeric(a, b);
    if (aNum !== bNum) return aNum ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

/** Compares two SemVer strings; returns -1, 0, 1, or null when either is invalid. */
export function compareVersions(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (const field of ["major", "minor", "patch"] as const) {
    const diff = compareNumeric(a[field], b[field]);
    if (diff !== 0) return diff;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function normalizeVersion(raw: string): string | null {
  const parsed = parseVersion(raw);
  if (!parsed) return null;
  const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.prerelease.length > 0 ? `${base}-${parsed.prerelease.join(".")}` : base;
}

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
