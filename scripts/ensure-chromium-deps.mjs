import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import crossSpawn from "cross-spawn";

const root = fileURLToPath(new URL("../", import.meta.url));

/** Return shared-library lines that `ldd` reported as missing. */
export function findMissingSharedLibs(lddOutput) {
  return lddOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /\bnot found\b/.test(line));
}

/**
 * Locate the Chromium executable and its matching headless-shell binary under
 * Playwright's cache directory so both browser launch modes are checked.
 */
export function collectChromiumExecutables(executablePath) {
  const candidates = [];
  if (executablePath && existsSync(executablePath)) {
    candidates.push(executablePath);
  }
  const match = executablePath?.match(/^(.*\/)chromium-(\d+)\//);
  if (match) {
    const [, cacheDir, revision] = match;
    const shellDir = path.join(cacheDir, `chromium_headless_shell-${revision}`);
    if (existsSync(shellDir)) {
      for (const entry of readdirSync(shellDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const name of ["chrome-headless-shell", "headless_shell"]) {
          const candidate = path.join(shellDir, entry.name, name);
          if (existsSync(candidate)) candidates.push(candidate);
        }
      }
    }
  }
  return [...new Set(candidates)];
}

/**
 * Check whether Playwright's Chromium binaries have all required Linux shared
 * libraries available; invoke `playwright install-deps chromium` only when
 * something is missing or cannot be inspected.
 */
export function ensureChromiumDeps({
  platform = process.platform,
  executables,
  runLdd = (binary) =>
    execFileSync("ldd", [binary], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  installDeps = () => {
    const result = crossSpawn.sync(
      "pnpm",
      ["exec", "playwright", "install-deps", "chromium"],
      { cwd: root, stdio: "inherit" },
    );
    if (result.error) throw result.error;
    return result.status ?? 1;
  },
} = {}) {
  if (platform !== "linux") return { installed: false, status: 0 };

  let needsInstall = executables.length === 0;
  const missing = [];
  for (const binary of executables) {
    try {
      const libs = findMissingSharedLibs(runLdd(binary));
      if (libs.length > 0) {
        needsInstall = true;
        missing.push(...libs);
      }
    } catch {
      needsInstall = true;
    }
  }

  if (!needsInstall) {
    return { installed: false, status: 0, missing: [] };
  }
  const status = installDeps();
  return { installed: true, status, missing };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { chromium } = await import("@playwright/test");
  const executables = collectChromiumExecutables(chromium.executablePath());
  const outcome = ensureChromiumDeps({ executables });
  if (!outcome.installed) {
    const noun = executables.length === 1 ? "binary" : "binaries";
    console.log(
      `All Chromium shared libraries are present (${executables.length} ${noun} checked); skipping playwright install-deps.`,
    );
  }
  process.exitCode = outcome.status;
}
