import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { STUDIO_GUIDE_PATHS } from "../../cli/studio-guides.ts";
import { basicAuthHeader } from "../src/security.ts";
import { startCovelServer } from "../src/server.ts";

const DESKTOP_DIR = resolve(import.meta.dirname, "..");
const RELEASE_DIR = join(DESKTOP_DIR, "release");
const args = process.argv.slice(2);
const bundleIdx = args.indexOf("--bundle");
const bundleOverride = bundleIdx >= 0 ? args[bundleIdx + 1] : undefined;
if (bundleIdx >= 0 && (!bundleOverride || bundleOverride.startsWith("-"))) {
  console.error("Usage: node desktop/scripts/verify-packaged.ts <mac|win|linux> [--bundle <path>]");
  process.exit(1);
}
const positional = bundleIdx < 0 ? args : args.filter((_, i) => i !== bundleIdx && i !== bundleIdx + 1);
const target = positional[0] ?? (process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux");

const resolveMacSpec = (): { bin: string; resources: string; bundle: string } => {
  const candidates = [
    ...(bundleOverride ? [resolve(bundleOverride)] : []),
    join(RELEASE_DIR, "mac-packaged", "bundle-arm64", "Covel.app"),
    join(RELEASE_DIR, "mac-arm64", "Covel.app"),
    join(RELEASE_DIR, "mac-arm64", "covel.app"),
  ];
  const bundle = candidates.find((p) => existsSync(p)) ?? candidates[0]!;
  const binCandidates = [join(bundle, "Contents", "MacOS", "covel"), join(bundle, "Contents", "MacOS", "Covel")];
  const bin = binCandidates.find((p) => existsSync(p)) ?? binCandidates[0]!;
  return { bin, resources: join(bundle, "Contents", "Resources"), bundle };
};

const targets: Record<string, { bin: string; resources: string; bundle?: string }> = {
  mac: resolveMacSpec(),
  win: {
    bin: join(RELEASE_DIR, "win-unpacked", "covel.exe"),
    resources: join(RELEASE_DIR, "win-unpacked", "resources"),
  },
  linux: {
    bin: join(RELEASE_DIR, "linux-unpacked", "covel"),
    resources: join(RELEASE_DIR, "linux-unpacked", "resources"),
  },
};

const spec = targets[target];
if (!spec) {
  console.error(`Usage: node desktop/scripts/verify-packaged.ts <mac|win|linux> (got: ${target})`);
  process.exit(1);
}

const appServer = join(spec.resources, "app-server");
for (const rel of [
  "app.asar",
  "icon.png",
  "app-server/web/serve.ts",
  "app-server/build-info.json",
  "app-server/web-ui/dist/index.html",
  "app-server/plugins/model-demo/texts/zh/texts.json",
  ...STUDIO_GUIDE_PATHS.map((p) => `app-server/${p}`),
]) {
  assert.equal(existsSync(join(spec.resources, rel)), true, `Missing packaged resource: ${rel}`);
}
assert.equal(existsSync(spec.bin), true, `Missing packaged Electron binary: ${spec.bin}`);

if (target === "mac" && process.platform !== "darwin") {
  // Cross-packaged on Linux: verify Mach-O arm64 header, bundle signature resources, and staged build metadata.
  const header = readFileSync(spec.bin).subarray(0, 8);
  assert.equal(header.readUInt32LE(0), 0xfeedfacf, "Expected 64-bit little-endian Mach-O header");
  assert.equal(header.readUInt32LE(4), 0x0100000c, "Expected arm64 Mach-O cputype");
  assert.equal(existsSync(join(spec.bundle!, "Contents", "Info.plist")), true, "Missing Contents/Info.plist");
  assert.equal(existsSync(join(spec.bundle!, "Contents", "_CodeSignature", "CodeResources")), true, "Missing _CodeSignature/CodeResources");
  const pkgVer = (JSON.parse(readFileSync(join(DESKTOP_DIR, "package.json"), "utf8")) as { version: string }).version;
  const buildInfo = JSON.parse(readFileSync(join(appServer, "build-info.json"), "utf8")) as { version?: string };
  assert.equal(buildInfo.version, pkgVer, "build-info.json version mismatch");
  console.log(`Packaged mac layout + Mach-O arm64 verification passed on ${process.platform} (native Darwin boot check skipped).`);
  process.exit(0);
}

// 1. Verify trimmed production dependencies import cleanly inside the packaged Electron Node runtime.
const deps = ["ai", "@ai-sdk/openai", "@ai-sdk/anthropic", "@ai-sdk/google", "@ai-sdk/openai-compatible", "zod", "intl-messageformat", "pg", "quickjs-wasi"];
const importCheck = spawn(
  spec.bin,
  ["-e", `await Promise.all(${JSON.stringify(deps)}.map((m) => import(m))); console.log(JSON.stringify({ node: process.versions.node, electron: process.versions.electron }));`, "--input-type=module"],
  { cwd: appServer, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe"] },
);
let impOut = "", impErr = "";
importCheck.stdout.on("data", (d) => { impOut += d; });
importCheck.stderr.on("data", (d) => { impErr += d; });
await new Promise<void>((res, rej) => importCheck.once("exit", (code) => (code === 0 ? res() : rej(new Error(`Import check failed (${code}): ${impErr}`)))));
console.log(`Packaged ${target} runtime:`, impOut.trim());

// 2. Boot the staged Covel server via the packaged binary and verify auth, CSP, 404 HTML, worlds, SQLite game, Studio, and clean shutdown.
const dataDir = mkdtempSync(join(tmpdir(), `covel-packaged-${target}-`));
const rawGet = (baseUrl: string, path: string, headers: Record<string, string>) =>
  new Promise<{ status: number; contentType: string }>((res, rej) => {
    const u = new URL(path, baseUrl);
    const req = request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: "GET", headers }, (resp) => {
      resp.resume();
      resp.once("end", () => res({ status: resp.statusCode ?? 0, contentType: String(resp.headers["content-type"] ?? "") }));
    });
    req.once("error", rej);
    req.end();
  });

const srv = await startCovelServer({
  serverRoot: appServer,
  dataDir,
  execPath: spec.bin,
  env: { ELECTRON_RUN_AS_NODE: "1" },
});
try {
  const auth = basicAuthHeader(srv.token);
  const authHeaders = { authorization: auth, "content-type": "application/json" };
  assert.deepEqual(await (await fetch(`${srv.url}/healthz`)).json(), { ok: true, mode: "private" });
  assert.equal((await fetch(`${srv.url}/start`)).status, 401);

  const rootRes = await fetch(`${srv.url}/`, { headers: { authorization: auth } });
  assert.equal(rootRes.status, 200);
  assert.match(rootRes.headers.get("content-security-policy") ?? "", /nonce-/);

  const nfRes = await rawGet(srv.url, "/does-not-exist", { authorization: auth, accept: "text/html" });
  assert.equal(nfRes.status, 404);
  assert.match(nfRes.contentType, /text\/html/i);

  const startRes = (await (await fetch(`${srv.url}/start?language=zh`, { headers: { authorization: auth } })).json()) as {
    worlds: { id: string }[];
    canAuthorWorlds?: boolean;
    canEditModels?: boolean;
  };
  assert.equal(startRes.worlds.length, 4);
  assert.equal(startRes.canAuthorWorlds, true);
  assert.equal(startRes.canEditModels, true);

  const created = (await (await fetch(`${srv.url}/games`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ world: "mistport", language: "zh", gameplay: "story" }),
  })).json()) as { id: string };
  assert.ok(created.id && existsSync(join(dataDir, "games.db")));

  const turn = (await (await fetch(`${srv.url}/games/${encodeURIComponent(created.id)}/call`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ name: "main@1/respond", input: { text: "hello" }, request: "verify-r1" }),
  })).json()) as { ok?: boolean };
  assert.equal(turn.ok, true);

  const studioRes = await fetch(`${srv.url}/studio`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ kind: "world", mode: "blank", language: "zh" }),
  });
  assert.equal(studioRes.status, 201);
  console.log(`Packaged ${target} verification passed.`);
} finally {
  await srv.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
