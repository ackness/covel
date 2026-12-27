import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { STUDIO_GUIDE_PATHS } from "../cli/studio-guides.ts";
import { basicAuthHeader, isAllowedExternalUrl, isAppUrl } from "../desktop/src/security.ts";
import { MAX_STARTUP_LOG_BYTES, appendBoundedLog, startCovelServer, type ServerExitInfo } from "../desktop/src/server.ts";
import { RELEASES_PAGE_URL, checkForUpdate, compareVersions, readIgnoredVersion, shouldNotifyUpdate, writeIgnoredVersion } from "../desktop/src/update.ts";
import { cleanup } from "./cleanup.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

test("desktop security, semver, update check, and packaging config enforce origin/URL/publish invariants", async (t) => {
  // Security helpers
  for (const [u, ok] of [
    ["http://127.0.0.1:4123/", true], ["http://127.0.0.1:4123/games/abc", true],
    ["http://127.0.0.1:9999/", false], ["https://127.0.0.1:4123/", false],
    ["http://example.com/", false], ["file:///etc/passwd", false],
  ] as const) assert.equal(isAppUrl(u, "http://127.0.0.1:4123"), ok);
  for (const [u, ok] of [
    ["https://github.com/ackness/covel/releases", true], ["http://example.com", true],
    ["file:///etc/passwd", false], ["javascript:alert(1)", false], ["data:text/html,hi", false], ["not a url", false],
  ] as const) assert.equal(isAllowedExternalUrl(u), ok);
  assert.equal(basicAuthHeader("secret-token"), `Basic ${Buffer.from(":secret-token").toString("base64")}`);

  // Semver & update check
  assert.equal(compareVersions("0.2.0", "0.1.9"), 1);
  assert.equal(compareVersions("0.10.0", "0.2.0"), 1);
  assert.equal(compareVersions("v1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("1.0.0", "1.0.0-rc.1"), 1);
  assert.equal(compareVersions("1.0.0-beta.2", "1.0.0-beta.1"), 1);
  assert.equal(compareVersions("1.0.0-alpha.1", "1.0.0-beta.1"), -1);
  assert.equal(compareVersions("1.0.0-01", "1.0.0"), null);
  assert.equal(compareVersions("not-semver", "1.0.0"), null);
  assert.equal(shouldNotifyUpdate("0.1.0", "v0.2.0", null), true);
  assert.equal(shouldNotifyUpdate("0.2.0", "0.2.0", null), false);
  assert.equal(shouldNotifyUpdate("0.3.0", "0.2.0", null), false);
  assert.equal(shouldNotifyUpdate("0.1.0", "v0.2.0", "0.2.0"), false);

  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-desktop-upd-"));
  clean.dir(dir);
  const stateFile = join(dir, "update-state.json");
  const jsonFetch = (body: unknown, status = 200): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;

  assert.deepEqual(
    await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({ tag_name: "v0.2.0", html_url: "https://github.com/ackness/covel/releases/tag/v0.2.0" }) }),
    { version: "0.2.0", url: "https://github.com/ackness/covel/releases/tag/v0.2.0" },
  );
  assert.deepEqual(
    await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({ tag_name: "v0.2.0", html_url: "https://evil.example/payload.exe" }) }),
    { version: "0.2.0", url: RELEASES_PAGE_URL },
  );
  writeIgnoredVersion(stateFile, "v0.2.0");
  assert.equal(readIgnoredVersion(stateFile), "0.2.0");
  assert.equal(await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({ tag_name: "v0.2.0" }) }), null);
  assert.deepEqual(await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({ tag_name: "v0.3.0" }) }), { version: "0.3.0", url: RELEASES_PAGE_URL });
  assert.equal(await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({ tag_name: "v0.4.0", draft: true }) }), null);
  assert.equal(await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({ tag_name: "v0.4.0-rc.1", prerelease: true }) }), null);
  let called = false;
  assert.equal(await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: { COVEL_NO_UPDATE_CHECK: "1" }, fetchImpl: (async () => { called = true; throw new Error("nope"); }) as typeof fetch }), null);
  assert.equal(called, false);
  assert.equal(await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: (async () => { throw new Error("offline"); }) as typeof fetch }), null);
  assert.equal(await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({}, 503) }), null);

  // Packaging & staging invariants
  const builderCfg = readFileSync(resolve(REPO_ROOT, "desktop/electron-builder.yml"), "utf8");
  for (const pat of [/^publish:\s*null$/m, /runAsNode:\s*true/, /^win:/m, /^mac:/m, /^linux:/m]) assert.match(builderCfg, pat);
  assert.equal(readFileSync(resolve(REPO_ROOT, "pnpm-workspace.yaml"), "utf8").includes("desktop"), false);
  const stageScript = readFileSync(resolve(REPO_ROOT, "desktop/scripts/stage.ts"), "utf8");
  assert.match(stageScript, /"web-ui",\s*"dist"/);
  assert.match(stageScript, /assertBuiltUi\(UI_DIST_DIR\)/);
  assert.match(stageScript, /STUDIO_GUIDE_PATHS/);
  const dockerfile = readFileSync(resolve(REPO_ROOT, "Dockerfile"), "utf8");
  const dockerignore = readFileSync(resolve(REPO_ROOT, ".dockerignore"), "utf8");
  assert.match(builderCfg, /"\.claude\/\*\*\/\*"/);
  assert.match(dockerfile, /mkdir -p \/data && chown node:node \/data/);
  for (const rel of STUDIO_GUIDE_PATHS) {
    assert.equal(existsSync(resolve(REPO_ROOT, rel)), true, `missing Studio guide source ${rel}`);
    assert.equal(dockerfile.includes(rel), true, `Dockerfile missing Studio guide source ${rel}`);
    assert.equal(dockerignore.includes(`!${rel}`), true, `.dockerignore must un-ignore Studio guide source !${rel}`);
  }
});

test("desktop server bounds logs, handles unexpected exits, boots with loopback auth/CSP/UI, and cancels pending image jobs on stop", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-desktop-srv-"));
  clean.dir(dir);

  // 1. Bounded log helper + fake server unexpected exit with 30k post-ready stdout and 8k stderr tail.
  const huge = appendBoundedLog("a".repeat(MAX_STARTUP_LOG_BYTES), "TAIL", MAX_STARTUP_LOG_BYTES);
  assert.ok(huge.length === MAX_STARTUP_LOG_BYTES && huge.endsWith("TAIL"));

  const fakeEntry = join(dir, "fake-server.mjs");
  await writeFile(
    fakeEntry,
    `import { createServer } from "node:http";
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const fb = setTimeout(() => process.exit(42), 2000);
createServer((_req, res) => { clearTimeout(fb); res.end("ok"); process.stderr.write("y".repeat(8192) + "CRASH_TAIL\\n", () => process.exit(42)); })
  .listen(port, "127.0.0.1", () => process.stdout.write("http://localhost:" + port + "\\n" + "x".repeat(30000) + "\\n"));
`,
  );
  let exitInfo: ServerExitInfo | undefined;
  let resolveExit!: () => void;
  const exitedP = new Promise<void>((r) => { resolveExit = r; });
  const fake = await startCovelServer({ serverRoot: REPO_ROOT, dataDir: join(dir, "fake-data"), serverEntry: fakeEntry, onExit: (info) => { exitInfo = info; resolveExit(); } });
  clean.add(() => fake.stop());
  await fetch(fake.url).catch(() => {});
  await exitedP;
  assert.ok(exitInfo?.code === 42 && exitInfo.stderr.endsWith("CRASH_TAIL\n") && exitInfo.stderr.length <= 4096);

  // 2. Real server boot: overrides inherited COVEL_HOST=127.0.0.2, enforces Basic auth, serves nonce CSP + built /ui/*, writes isolated games.db, and aborts pending /image + image@1/generate on stop.
  let upstreamReqCount = 0, upstreamAborts = 0;
  let onNextUpstream: (() => void) | undefined;
  const waitNext = () => new Promise<void>((r) => { onNextUpstream = r; });
  const mockUp = createServer((req) => {
    upstreamReqCount++;
    const cb = onNextUpstream;
    onNextUpstream = undefined;
    cb?.();
    req.on("close", () => { upstreamAborts++; });
  });
  mockUp.listen(0, "127.0.0.1");
  await once(mockUp, "listening");
  clean.add(() => { mockUp.closeAllConnections(); mockUp.close(); });
  const mockPort = (mockUp.address() as AddressInfo).port;

  const dataDir = join(dir, "real-data");
  const srv = await startCovelServer({ serverRoot: REPO_ROOT, dataDir, env: { COVEL_HOST: "127.0.0.2" } });
  clean.add(() => srv.stop());

  assert.equal((await fetch(`${srv.url}/healthz`)).status, 200);
  assert.equal((await fetch(`${srv.url}/start`)).status, 401);

  const authHeaders = { authorization: basicAuthHeader(srv.token), "content-type": "application/json" };
  const rootRes = await fetch(`${srv.url}/`, { headers: authHeaders });
  assert.equal(rootRes.status, 200);
  assert.match(rootRes.headers.get("content-security-policy") ?? "", /style-src 'self' 'nonce-/);
  const uiAsset = (await rootRes.text()).match(/\/ui\/[\w-]+(?:\.[\w-]+)*\.js/)?.[0];
  assert.ok(uiAsset);
  assert.equal((await fetch(`${srv.url}${uiAsset}`, { headers: authHeaders })).status, 200);

  const startRes = await fetch(`${srv.url}/start?language=en`, { headers: authHeaders });
  assert.equal(startRes.status, 200);
  assert.deepEqual(((await startRes.json()) as { worlds: { id: string }[] }).worlds.map((w) => w.id).sort(), ["haruka-academy", "lantern-barrow", "last-train", "mistport"]);

  const createRes = await fetch(`${srv.url}/games`, { method: "POST", headers: authHeaders, body: JSON.stringify({ world: "mistport", language: "en" }) });
  assert.equal(createRes.status, 200);
  const { id: gameId } = (await createRes.json()) as { id: string };
  assert.ok(existsSync(join(dataDir, "games.db")));

  await writeFile(join(dataDir, "models.json"), JSON.stringify({
    providers: { oai: { type: "openai-compatible", url: `http://127.0.0.1:${mockPort}/v1` } },
    text: { default: "oai/chat", image: "oai/img" },
  }));

  const up1 = waitNext();
  const img202 = await fetch(`${srv.url}/image`, { method: "POST", headers: authHeaders, body: JSON.stringify({ prompt: "Direct route", async: true }) });
  assert.equal(img202.status, 202);
  const { asset: directAsset } = (await img202.json()) as { asset: string };
  await up1;

  const up2 = waitNext();
  const callRes = await fetch(`${srv.url}/games/${gameId}/call`, {
    method: "POST", headers: authHeaders,
    body: JSON.stringify({ name: "image@1/generate", input: { prompt: "Contract route", async: true }, request: "img-call-1" }),
  });
  assert.equal(callRes.status, 200);
  const callBody = (await callRes.json()) as { ok: true; value: { asset: string; pending: boolean } };
  assert.ok(callBody.ok && callBody.value.pending);
  await up2;
  assert.equal(upstreamReqCount, 2);

  await srv.stop();
  await assert.rejects(fetch(`${srv.url}/start`, { headers: authHeaders }));
  const index = JSON.parse(readFileSync(join(dataDir, "assets", "index.json"), "utf8")) as { id: string; status: string }[];
  assert.equal(index.find((r) => r.id === directAsset)?.status, "failed");
  assert.equal(index.find((r) => r.id === callBody.value.asset)?.status, "failed");
  assert.equal(upstreamAborts, 2);
});
