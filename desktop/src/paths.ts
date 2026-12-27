import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type UpdateSource = "github" | "custom";

export type UpdateChannelConfig = {
  source: UpdateSource;
  customUrl?: string;
};

export type DesktopPaths = {
  dataDir: string;
  dataSource: "isolated" | "env" | "portable" | "home";
  runtimeDir: string;
  compileCacheRoot: string;
  updateConfigFile: string;
  legacyDataDir?: string;
};

function hasExplicitUserDataDirArg(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === "--user-data-dir" || arg.startsWith("--user-data-dir="));
}

function canonicalPath(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  let hops = 0;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      try {
        if (hops < 16 && lstatSync(cur).isSymbolicLink()) {
          hops++;
          cur = resolve(dirname(cur), readlinkSync(cur));
          continue;
        }
      } catch {}
      const parent = dirname(cur);
      if (parent === cur) return tail.length > 0 ? join(cur, ...tail.reverse()) : cur;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

function isNestedRelative(rel: string): boolean {
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function rawOverlap(a: string, b: string): boolean {
  // Compare case-insensitively across all OSes so case-insensitive filesystems (Windows, macOS, WSL/SMB mounts) can never slip past.
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left === right) return true;
  return isNestedRelative(relative(left, right)) || isNestedRelative(relative(right, left));
}

/** True if two paths (or their realpath/symlink/case-folded canonical targets) are identical or nested inside one another. */
export function pathsOverlap(a: string, b: string): boolean {
  const resA = resolve(a);
  const resB = resolve(b);
  return rawOverlap(resA, resB) || rawOverlap(canonicalPath(resA), canonicalPath(resB));
}

/**
 * Resolves unified Covel desktop storage paths:
 * - Player data (`games.db`, `models.json`, `packs/`, `assets/`, `update.json`) defaults to `~/.covel/`
 *   so CLI and Desktop share one human-editable folder (distinct filenames from legacy V1 `covel.db`/`config.toml`).
 * - Passing `--user-data-dir` (tests / isolated profiles) isolates player data under `<userData>/data`.
 * - Setting `COVEL_HOME` or placing a `covel-data/` folder beside a Windows Portable EXE redirects player data cleanly.
 * - App-managed runtime updates & V8 compile caches stay under dedicated folders inside Electron `userData`
 *   and are guaranteed never to overlap player data.
 */
export function resolveDesktopPaths(options: {
  userData: string;
  homeDir?: string;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
}): DesktopPaths {
  const userData = resolve(options.userData);
  const home = resolve(options.homeDir ?? homedir());
  const argv = options.argv ?? process.argv;
  const env = options.env ?? process.env;

  let dataDir: string;
  let dataSource: DesktopPaths["dataSource"];

  if (hasExplicitUserDataDirArg(argv)) {
    dataDir = join(userData, "data");
    dataSource = "isolated";
  } else if (env.COVEL_HOME?.trim()) {
    dataDir = resolve(env.COVEL_HOME.trim());
    dataSource = "env";
  } else {
    const portableDir = env.PORTABLE_EXECUTABLE_DIR?.trim();
    const portableData = portableDir ? join(resolve(portableDir), "covel-data") : undefined;
    if (portableData && existsSync(portableData)) {
      dataDir = portableData;
      dataSource = "portable";
    } else {
      dataDir = join(home, ".covel");
      dataSource = "home";
    }
  }

  const runtimeDir = join(userData, "runtime");
  const compileCacheRoot = join(userData, "compile-cache");
  if (pathsOverlap(dataDir, runtimeDir) || pathsOverlap(dataDir, compileCacheRoot)) {
    throw new Error(`Player data directory (${dataDir}) must not overlap app runtime/cache directories`);
  }

  const legacyCandidate = join(userData, "data");
  const legacyDataDir =
    dataSource === "home" &&
    !pathsOverlap(legacyCandidate, dataDir) &&
    existsSync(join(legacyCandidate, "games.db")) &&
    !existsSync(join(dataDir, "games.db"))
      ? legacyCandidate
      : undefined;

  return {
    dataDir,
    dataSource,
    runtimeDir,
    compileCacheRoot,
    updateConfigFile: join(dataDir, "update.json"),
    ...(legacyDataDir ? { legacyDataDir } : {}),
  };
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const parts = h.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
  }
  if (h.includes(":")) {
    if (h === "::" || h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("::ffff:")) return true;
  }
  return false;
}

/** Validates a custom CDN / Cloudflare R2 update base URL (strict HTTPS, no credentials/query/hash, non-private host). */
export function validateCustomUpdateUrl(raw: string | undefined, allowHttpForTests = false): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const okProto = parsed.protocol === "https:" || (allowHttpForTests && parsed.protocol === "http:");
  if (!okProto) return null;
  if (!allowHttpForTests && isPrivateOrLoopbackHost(parsed.hostname)) return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function readUpdateChannelConfig(
  configFile: string,
  env: NodeJS.ProcessEnv = process.env,
  allowHttpForTests = false,
): UpdateChannelConfig {
  const envSource = env.COVEL_UPDATE_SOURCE?.trim().toLowerCase();
  const envUrl = validateCustomUpdateUrl(env.COVEL_UPDATE_URL, allowHttpForTests);
  if (envSource === "custom" && envUrl) return { source: "custom", customUrl: envUrl };
  if (envSource === "github") return envUrl ? { source: "github", customUrl: envUrl } : { source: "github" };

  if (existsSync(configFile)) {
    try {
      const raw = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
      const customUrl = typeof raw.customUrl === "string" ? validateCustomUpdateUrl(raw.customUrl, allowHttpForTests) ?? undefined : undefined;
      if (raw.source === "custom" && customUrl) return { source: "custom", customUrl };
      return customUrl ? { source: "github", customUrl } : { source: "github" };
    } catch {
      // Fall back cleanly on unreadable hand-edited file.
    }
  }
  return envUrl ? { source: "github", customUrl: envUrl } : { source: "github" };
}

export function normalizeUpdateChannelConfig(
  next: UpdateChannelConfig,
  allowHttpForTests = false,
): UpdateChannelConfig {
  const customUrl = next.customUrl ? validateCustomUpdateUrl(next.customUrl, allowHttpForTests) : null;
  if (next.source === "custom" && !customUrl) {
    throw new Error("Custom update channel requires a valid HTTPS base URL");
  }
  if (next.customUrl?.trim() && !customUrl) {
    throw new Error("Invalid custom update URL (must be a public HTTPS URL without query or credentials)");
  }
  return {
    source: next.source === "custom" ? "custom" : "github",
    ...(customUrl ? { customUrl } : {}),
  };
}

export function writeUpdateChannelConfig(
  configFile: string,
  next: UpdateChannelConfig,
  allowHttpForTests = false,
): UpdateChannelConfig {
  const clean = normalizeUpdateChannelConfig(next, allowHttpForTests);
  const dir = dirname(configFile);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.update-cfg-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", "utf8");
    renameSync(tmp, configFile);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return clean;
}
