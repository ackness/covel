import { changelog } from "../../web/changelog.ts";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { generateSigningKeyPair, packRuntimeLayers, readBuildInfoFile, signManifestBytes } from "../src/runtime.ts";

const DESKTOP_DIR = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(DESKTOP_DIR, "..");

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    stage: { type: "string", default: join(DESKTOP_DIR, "staging", "app-server") },
    out: { type: "string", default: join(DESKTOP_DIR, "release") },
    "min-shell": { type: "string" },
    commit: { type: "string" },
    version: { type: "string" },
  },
});

if (positionals[0] === "keygen") {
  const { publicKey, privateKey } = generateSigningKeyPair();
  console.log("=== Ed25519 Incremental Update Signing Keypair ===");
  console.log("1. Store the PRIVATE key ONLY in GitHub Actions Secret `COVEL_UPDATE_PRIVATE_KEY`:\n");
  console.log(privateKey);
  console.log("2. Store the PUBLIC key in GitHub Actions Variable `COVEL_UPDATE_PUBLIC_KEY` (or desktop/src/update-key.ts):\n");
  console.log(publicKey);
  process.exit(0);
}

const stageDir = resolve(args.stage);
const outDir = resolve(args.out);
const stagedInfo = readBuildInfoFile(stageDir);
const rootPkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
const desktopPkg = JSON.parse(await readFile(join(DESKTOP_DIR, "package.json"), "utf8")) as { version?: string; covelMinShellVersion?: string };

const version = args.version ?? stagedInfo?.version ?? rootPkg.version ?? desktopPkg.version ?? "0.0.0";
const minShellVersion = args["min-shell"] ?? desktopPkg.covelMinShellVersion ?? desktopPkg.version ?? version;
const commit = args.commit ?? stagedInfo?.commit ?? process.env.COVEL_BUILD_COMMIT ?? process.env.GITHUB_SHA ?? "";
if (!commit) {
  console.error("Missing commit hash (stage runtime first or pass --commit <sha>)");
  process.exit(1);
}

const notes = changelog.parse(JSON.parse(await readFile(join(REPO_ROOT, "web/covel-changelog.json"), "utf8")));
const asset = JSON.stringify(notes) + "\n";
if (notes.releases[0]?.version !== version || Buffer.byteLength(asset) > 256 * 1024) {
  throw new Error(`Expected changelog for ${version} within 256 KiB`);
}

const { manifest, manifestBytes } = await packRuntimeLayers({
  stageDir,
  outDir,
  version,
  commit,
  minShellVersion,
  releaseUrl: `https://github.com/ackness/covel/releases/tag/v${version}`,
});

await writeFile(join(outDir, "covel-changelog.json"), asset);

const privateKey = process.env.COVEL_UPDATE_PRIVATE_KEY?.trim();
let signed = false;
if (privateKey) {
  const sig = signManifestBytes(manifestBytes, privateKey);
  await writeFile(join(outDir, "covel-runtime-manifest.json.sig"), sig + "\n", "utf8");
  signed = true;
}

console.log(
  `Packed runtime v${manifest.version} (${manifest.commit.slice(0, 7)}, minShell=${manifest.minShellVersion}, signed=${signed}):`,
);
for (const [name, spec] of Object.entries(manifest.layers)) {
  console.log(`  - ${name}: ${spec.asset} (${(spec.size / 1024).toFixed(1)} KB, id=${spec.id})`);
}
if (manifest.full) {
  console.log(`  - full: ${manifest.full.asset} (${(manifest.full.size / 1024).toFixed(1)} KB)`);
}
