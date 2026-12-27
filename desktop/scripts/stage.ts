import { execFileSync, spawnSync } from "node:child_process";
import { cp, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { STUDIO_GUIDE_PATHS } from "../../cli/studio-guides.ts";
import { assertBuiltUi } from "../../web/server.ts";
import { collectRuntimeLayers } from "../src/runtime.ts";

const DESKTOP_DIR = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(DESKTOP_DIR, "..");
const STAGING_DIR = join(DESKTOP_DIR, "staging", "app-server");
const UI_DIST_DIR = join(REPO_ROOT, "web-ui", "dist");
const DEFAULT_REPO = "https://github.com/ackness/covel";
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;

const RUNTIME_ENTRIES = [
  "package.json",
  "kernel",
  "contracts",
  "plugins",
  "cli",
  "web",
  "worlds",
  "themes",
];

// Mirrors desktop/electron-builder.yml's node_modules exclusions so staged and packaged deps match byte-for-byte.
const PRUNE_NODE_MODULES_EXT = /\.(?:map|ts|tsx|mts|cts|tsbuildinfo|md|mdx|mkd|mp3)$/i;
const PRUNE_NODE_MODULES_DIR = new Set([".cache", "docs"]);

async function pruneNodeModules(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const stat = await lstat(full);
    if (stat.isDirectory()) {
      if (PRUNE_NODE_MODULES_DIR.has(entry.name)) {
        await rm(full, { recursive: true, force: true });
      } else {
        await pruneNodeModules(full);
      }
    } else if (stat.isFile() && PRUNE_NODE_MODULES_EXT.test(entry.name)) {
      await rm(full, { force: true });
    }
  }
}

function resolveCommit(): string | undefined {
  const fromEnv = [process.env.COVEL_BUILD_COMMIT, process.env.GITHUB_SHA, process.env.GIT_SHA, process.env.SOURCE_COMMIT]
    .map((v) => v?.trim())
    .find(Boolean);
  if (fromEnv && COMMIT_RE.test(fromEnv)) return fromEnv.toLowerCase();
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (COMMIT_RE.test(sha)) return sha.toLowerCase();
  } catch {}
  return undefined;
}

try {
  assertBuiltUi(UI_DIST_DIR);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

await rm(STAGING_DIR, { recursive: true, force: true });
await mkdir(STAGING_DIR, { recursive: true });

for (const entry of [...RUNTIME_ENTRIES, ...STUDIO_GUIDE_PATHS]) {
  const dest = join(STAGING_DIR, entry);
  await mkdir(dirname(dest), { recursive: true });
  await cp(join(REPO_ROOT, entry), dest, {
    recursive: true,
    filter: (src) => !src.endsWith(".test.ts") && !src.endsWith(".spec.ts"),
  });
}

await mkdir(join(STAGING_DIR, "web-ui"), { recursive: true });
await cp(UI_DIST_DIR, join(STAGING_DIR, "web-ui", "dist"), { recursive: true });

// Install production-only dependencies into staging using the root lockfile.
await cp(join(REPO_ROOT, "pnpm-lock.yaml"), join(STAGING_DIR, "pnpm-lock.yaml"));
await cp(join(REPO_ROOT, "pnpm-workspace.yaml"), join(STAGING_DIR, "pnpm-workspace.yaml"));

const installArgs = ["install", "--prod", "--frozen-lockfile", "--prefer-offline", "--config.node-linker=hoisted"];
const npmExec = process.env.npm_execpath;
const install =
  npmExec && /\.[cm]?js$/i.test(npmExec)
    ? spawnSync(process.execPath, [npmExec, ...installArgs], { cwd: STAGING_DIR, stdio: "inherit" })
    : spawnSync(npmExec || "pnpm", installArgs, {
        cwd: STAGING_DIR,
        stdio: "inherit",
        shell: process.platform === "win32" && (!npmExec || /\.(cmd|bat)$/i.test(npmExec)),
      });
if (install.status !== 0) {
  process.exit(install.status ?? 1);
}

await rm(join(STAGING_DIR, "pnpm-lock.yaml"), { force: true });
await rm(join(STAGING_DIR, "pnpm-workspace.yaml"), { force: true });
await pruneNodeModules(join(STAGING_DIR, "node_modules"));

const rootPkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
const desktopPkg = JSON.parse(await readFile(join(DESKTOP_DIR, "package.json"), "utf8")) as { version?: string };
const version = rootPkg.version ?? desktopPkg.version ?? "0.0.0";
const commit = resolveCommit();
const layers = await collectRuntimeLayers(STAGING_DIR);
const buildInfo = {
  version,
  ...(commit ? { commit } : {}),
  repository: DEFAULT_REPO,
  layers: { code: layers.code.id, deps: layers.deps.id, worlds: layers.worlds.id },
};
await writeFile(join(STAGING_DIR, "build-info.json"), JSON.stringify(buildInfo, null, 2) + "\n", "utf8");

// If CI supplies COVEL_UPDATE_PUBLIC_KEY at desktop build time, embed it into dist/update-key.js.
const ciPubKey = process.env.COVEL_UPDATE_PUBLIC_KEY?.trim();
if (ciPubKey) {
  const distKeyFile = join(DESKTOP_DIR, "dist", "update-key.js");
  await mkdir(dirname(distKeyFile), { recursive: true });
  await writeFile(distKeyFile, `export const EMBEDDED_UPDATE_PUBLIC_KEY = ${JSON.stringify(ciPubKey)};\n`, "utf8");
}

console.log(`Staged Covel server runtime into ${STAGING_DIR} (v${version}${commit ? ` @ ${commit.slice(0, 7)}` : ""}, layers: code=${layers.code.id} deps=${layers.deps.id} worlds=${layers.worlds.id})`);
