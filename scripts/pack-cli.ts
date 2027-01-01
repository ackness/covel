import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { STUDIO_GUIDE_PATHS } from "../cli/studio-guides.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

const CLI_ENTRIES = [
  "bin/covel",
  "package.json",
  "LICENSE",
  "kernel",
  "contracts",
  "plugins",
  "cli",
  "worlds",
];

// Mirrors desktop/electron-builder.yml's node_modules exclusions so staged and packaged deps match byte-for-byte.
const PRUNE_NODE_MODULES_EXT = /\.(?:map|ts|tsx|mts|cts|tsbuildinfo|md|mdx|mkd|mp3)$/i;
const PRUNE_NODE_MODULES_DIR = new Set([".cache", "docs"]);

export async function pruneNodeModules(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const stat = await lstat(full);
    if (stat.isDirectory()) {
      if (PRUNE_NODE_MODULES_DIR.has(entry.name)) await rm(full, { recursive: true, force: true });
      else await pruneNodeModules(full);
    } else if (stat.isFile() && PRUNE_NODE_MODULES_EXT.test(entry.name)) {
      await rm(full, { force: true });
    }
  }
}

async function buildThemesMeta(themesRoot: string): Promise<Record<string, unknown>> {
  const meta: Record<string, unknown> = {};
  for (const entry of (await readdir(themesRoot, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const raw = await readFile(join(themesRoot, entry.name, "theme.json"), "utf8");
    meta[entry.name] = JSON.parse(raw);
  }
  return meta;
}

export async function packCli(argv = process.argv.slice(2)): Promise<void> {
  const { values: args } = parseArgs({
    args: argv,
    options: {
      out: { type: "string", default: join(tmpdir(), "covel-cli-dist") },
      "keep-stage": { type: "boolean", default: false },
    },
  });

  const rootPkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
  const version = rootPkg.version ?? "0.0.0";
  const outDir = resolve(args.out);
  await mkdir(outDir, { recursive: true });

  const workDir = await mkdtemp(join(tmpdir(), "covel-cli-stage-"));
  const stageDir = join(workDir, `covel-cli-${version}`);

  let failed = false;
  try {
    await mkdir(stageDir, { recursive: true });
    for (const entry of [...CLI_ENTRIES, ...STUDIO_GUIDE_PATHS]) {
      const dest = join(stageDir, entry);
      await mkdir(dirname(dest), { recursive: true });
      await cp(join(REPO_ROOT, entry), dest, {
        recursive: true,
        filter: (src) => !src.endsWith(".test.ts") && !src.endsWith(".spec.ts"),
      });
    }
    await chmod(join(stageDir, "bin", "covel"), 0o755);

    // Generate metadata-only builtin theme index (zero CSS/fonts) so pack check validates world theme refs.
    const themesMeta = await buildThemesMeta(join(REPO_ROOT, "themes"));
    await writeFile(join(stageDir, "cli", "themes-meta.json"), JSON.stringify(themesMeta, null, 2) + "\n", "utf8");

    // Install production-only hoisted dependencies using root lockfile.
    await cp(join(REPO_ROOT, "pnpm-lock.yaml"), join(stageDir, "pnpm-lock.yaml"));
    await cp(join(REPO_ROOT, "pnpm-workspace.yaml"), join(stageDir, "pnpm-workspace.yaml"));

    const installArgs = ["install", "--prod", "--frozen-lockfile", "--prefer-offline", "--config.node-linker=hoisted"];
    const npmExec = process.env.npm_execpath;
    const install =
      npmExec && /\.[cm]?js$/i.test(npmExec)
        ? spawnSync(process.execPath, [npmExec, ...installArgs], { cwd: stageDir, stdio: "inherit" })
        : spawnSync(npmExec || "pnpm", installArgs, { cwd: stageDir, stdio: "inherit" });
    if (install.status !== 0) {
      const detail = install.error ? install.error.message : `exit status ${install.status ?? 1}`;
      throw new Error(`Dependency install failed (${detail})`);
    }

    await rm(join(stageDir, "pnpm-lock.yaml"), { force: true });
    await rm(join(stageDir, "pnpm-workspace.yaml"), { force: true });
    await pruneNodeModules(join(stageDir, "node_modules"));

    const archiveName = `covel-cli-${version}.tar.gz`;
    const archivePath = join(outDir, archiveName);
    const tar = spawnSync("tar", ["-czf", archivePath, "-C", workDir, `covel-cli-${version}`], { stdio: "inherit" });
    if (tar.status !== 0) {
      const detail = tar.error ? tar.error.message : `exit status ${tar.status ?? 1}`;
      throw new Error(`Archive creation failed (${detail})`);
    }

    const bytes = await readFile(archivePath);
    const sha = createHash("sha256").update(bytes).digest("hex");
    await writeFile(join(outDir, "SHA256SUMS.txt"), `${sha}  ${archiveName}\n`, "utf8");

    console.log(`Packed headless CLI bundle: ${archivePath} (${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MiB, sha256=${sha.slice(0, 12)})`);
  } catch (error) {
    failed = true;
    console.error(error instanceof Error ? error.message : String(error));
  } finally {
    if (!args["keep-stage"]) await rm(workDir, { recursive: true, force: true });
  }
  if (failed) process.exitCode = 1;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  await packCli();
}
