import { spawnSync } from "node:child_process";
import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { STUDIO_GUIDE_PATHS } from "../../cli/studio-guides.ts";
import { assertBuiltUi } from "../../web/server.ts";

const DESKTOP_DIR = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(DESKTOP_DIR, "..");
const STAGING_DIR = join(DESKTOP_DIR, "staging", "app-server");
const UI_DIST_DIR = join(REPO_ROOT, "web-ui", "dist");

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
console.log(`Staged V3 server runtime into ${STAGING_DIR}`);
