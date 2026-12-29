import { changelog } from "../../web/changelog.ts";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  generateSigningKeyPair,
  packRuntimeLayers,
  parseRuntimeManifest,
  readBuildInfoFile,
  sha256Hex,
  signManifestBytes,
  verifyManifestSignature,
} from "../src/runtime.ts";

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
    "require-signature": { type: "boolean", default: false },
  },
});

async function loadCheckedChangelog(expectedVersion: string, path = join(REPO_ROOT, "web/covel-changelog.json")): Promise<string> {
  const notes = changelog.parse(JSON.parse(await readFile(path, "utf8")));
  const asset = JSON.stringify(notes) + "\n";
  if (notes.releases[0]?.version !== expectedVersion || Buffer.byteLength(asset) > 256 * 1024) {
    throw new Error(`Expected changelog for ${expectedVersion} within 256 KiB`);
  }
  return asset;
}

async function signAndVerifyManifest(manifestPath: string, manifestBytes: Buffer, requireSignature: boolean): Promise<boolean> {
  const privateKey = process.env.COVEL_UPDATE_PRIVATE_KEY?.trim() ?? "";
  const publicKey = process.env.COVEL_UPDATE_PUBLIC_KEY?.trim() ?? "";
  if (!privateKey) {
    if (requireSignature) throw new Error("Missing COVEL_UPDATE_PRIVATE_KEY for required manifest signature");
    return false;
  }
  if (requireSignature && !publicKey) {
    throw new Error("Missing COVEL_UPDATE_PUBLIC_KEY for required manifest signature verification");
  }
  const sig = signManifestBytes(manifestBytes, privateKey);
  if (publicKey && !verifyManifestSignature(manifestBytes, sig, publicKey)) {
    throw new Error("Generated manifest signature failed verification against COVEL_UPDATE_PUBLIC_KEY");
  }
  await writeFile(`${manifestPath}.sig`, sig + "\n", "utf8");
  return true;
}

async function verifyBundle(outDir: string, expectedVersion: string | undefined, requireSignature: boolean): Promise<void> {
  const manifestPath = join(outDir, "covel-runtime-manifest.json");
  const manifestBytes = await readFile(manifestPath);
  const manifest = parseRuntimeManifest(JSON.parse(manifestBytes.toString("utf8")));
  if (!manifest) throw new Error("Invalid covel-runtime-manifest.json");
  if (expectedVersion && manifest.version !== expectedVersion) {
    throw new Error(`Manifest version (${manifest.version}) does not match expected version (${expectedVersion})`);
  }
  if (!manifest.full) throw new Error("Manifest missing required full runtime archive entry");

  // Validate every declared layer (code, deps, worlds) and full archive against actual files on disk.
  const entries = [
    ...Object.entries(manifest.layers).map(([name, spec]) => ({ label: `layer:${name}`, ...spec })),
    { label: "full", ...manifest.full },
  ];
  for (const entry of entries) {
    const fileBytes = await readFile(join(outDir, entry.asset));
    if (fileBytes.byteLength !== entry.size) {
      throw new Error(`Size mismatch for ${entry.label} (${entry.asset}): actual ${fileBytes.byteLength} != manifest ${entry.size}`);
    }
    const actualSha = sha256Hex(fileBytes);
    if (actualSha !== entry.sha256) {
      throw new Error(`SHA-256 mismatch for ${entry.label} (${entry.asset}): actual ${actualSha} != manifest ${entry.sha256}`);
    }
  }

  await loadCheckedChangelog(manifest.version, join(outDir, "covel-changelog.json"));

  if (requireSignature) {
    const publicKey = process.env.COVEL_UPDATE_PUBLIC_KEY?.trim() ?? "";
    if (!publicKey) throw new Error("Missing COVEL_UPDATE_PUBLIC_KEY for bundle signature verification");
    const sig = (await readFile(`${manifestPath}.sig`, "utf8")).trim();
    if (!verifyManifestSignature(manifestBytes, sig, publicKey)) {
      throw new Error("covel-runtime-manifest.json.sig failed verification against COVEL_UPDATE_PUBLIC_KEY");
    }
  }
  console.log(`Verified bundle v${manifest.version} (${entries.length} runtime archives, signature=${requireSignature})`);
}

if (positionals[0] === "keygen") {
  const { publicKey, privateKey } = generateSigningKeyPair();
  console.log("=== Ed25519 Incremental Update Signing Keypair ===");
  console.log("1. Store the PRIVATE key ONLY in GitHub Actions Secret `COVEL_UPDATE_PRIVATE_KEY`:\n");
  console.log(privateKey);
  console.log("2. Store the PUBLIC key in GitHub Actions Variable `COVEL_UPDATE_PUBLIC_KEY` (or desktop/src/update-key.ts):\n");
  console.log(publicKey);
  process.exit(0);
}

if (positionals[0] === "check-changelog") {
  const rootPkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
  const desktopPkg = JSON.parse(await readFile(join(DESKTOP_DIR, "package.json"), "utf8")) as { version?: string };
  if (!rootPkg.version || rootPkg.version !== desktopPkg.version) {
    throw new Error(`Version mismatch: package.json (${rootPkg.version ?? "missing"}) != desktop/package.json (${desktopPkg.version ?? "missing"})`);
  }
  const expectedVersion = args.version ?? rootPkg.version;
  const asset = await loadCheckedChangelog(expectedVersion);
  console.log(`Changelog OK for v${expectedVersion} (${Buffer.byteLength(asset)} bytes)`);
  process.exit(0);
}

if (positionals[0] === "sign") {
  const outDir = resolve(args.out);
  const manifestPath = join(outDir, "covel-runtime-manifest.json");
  const manifestBytes = await readFile(manifestPath);
  await signAndVerifyManifest(manifestPath, manifestBytes, true);
  console.log(`Signed and verified ${manifestPath}.sig`);
  process.exit(0);
}

if (positionals[0] === "verify-bundle") {
  await verifyBundle(resolve(args.out), args.version, Boolean(args["require-signature"]));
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

const asset = await loadCheckedChangelog(version);

const { manifest, manifestBytes } = await packRuntimeLayers({
  stageDir,
  outDir,
  version,
  commit,
  minShellVersion,
  releaseUrl: `https://github.com/ackness/covel/releases/tag/v${version}`,
});

await writeFile(join(outDir, "covel-changelog.json"), asset);

const signed = await signAndVerifyManifest(
  join(outDir, "covel-runtime-manifest.json"),
  manifestBytes,
  Boolean(args["require-signature"]),
);

console.log(
  `Packed runtime v${manifest.version} (${manifest.commit.slice(0, 7)}, minShell=${manifest.minShellVersion}, signed=${signed}):`,
);
for (const [name, spec] of Object.entries(manifest.layers)) {
  console.log(`  - ${name}: ${spec.asset} (${(spec.size / 1024).toFixed(1)} KB, id=${spec.id})`);
}
if (manifest.full) {
  console.log(`  - full: ${manifest.full.asset} (${(manifest.full.size / 1024).toFixed(1)} KB)`);
}
