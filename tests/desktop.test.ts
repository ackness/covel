import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { basicAuthHeader, isAllowedExternalUrl, isAppUrl } from "../desktop/src/security.ts";
import { MAX_STARTUP_LOG_BYTES, appendBoundedLog, startCovelServer, type ServerExitInfo } from "../desktop/src/server.ts";
import {
  RELEASES_PAGE_URL,
  checkForUpdate,
  compareVersions,
  readIgnoredVersion,
  shouldNotifyUpdate,
  writeIgnoredVersion,
} from "../desktop/src/update.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

test("desktop security helpers restrict app origins and external URL schemes", () => {
  assert.equal(isAppUrl("http://127.0.0.1:4123/", "http://127.0.0.1:4123"), true);
  assert.equal(isAppUrl("http://127.0.0.1:4123/games/abc", "http://127.0.0.1:4123"), true);
  assert.equal(isAppUrl("http://127.0.0.1:9999/", "http://127.0.0.1:4123"), false);
  assert.equal(isAppUrl("https://127.0.0.1:4123/", "http://127.0.0.1:4123"), false);
  assert.equal(isAppUrl("http://example.com/", "http://127.0.0.1:4123"), false);
  assert.equal(isAppUrl("file:///etc/passwd", "http://127.0.0.1:4123"), false);

  assert.equal(isAllowedExternalUrl("https://github.com/ackness/covel/releases"), true);
  assert.equal(isAllowedExternalUrl("http://example.com"), true);
  assert.equal(isAllowedExternalUrl("file:///etc/passwd"), false);
  assert.equal(isAllowedExternalUrl("javascript:alert(1)"), false);
  assert.equal(isAllowedExternalUrl("data:text/html,hi"), false);
  assert.equal(isAllowedExternalUrl("not a url"), false);

  assert.equal(basicAuthHeader("secret-token"), `Basic ${Buffer.from(":secret-token").toString("base64")}`);
});

test("desktop version comparison handles semver, prereleases, and invalid values", () => {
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
});

test("desktop update check handles newer releases, opt-out, ignore state, and offline failures", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-desktop-upd-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, "update-state.json");

  const jsonFetch = (body: unknown, status = 200): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;

  const found = await checkForUpdate({
    currentVersion: "0.1.0",
    stateFile,
    env: {},
    fetchImpl: jsonFetch({ tag_name: "v0.2.0", html_url: "https://github.com/ackness/covel/releases/tag/v0.2.0" }),
  });
  assert.deepEqual(found, { version: "0.2.0", url: "https://github.com/ackness/covel/releases/tag/v0.2.0" });

  // Untrusted release URL falls back to canonical releases page.
  const sanitized = await checkForUpdate({
    currentVersion: "0.1.0",
    stateFile,
    env: {},
    fetchImpl: jsonFetch({ tag_name: "v0.2.0", html_url: "https://evil.example/payload.exe" }),
  });
  assert.deepEqual(sanitized, { version: "0.2.0", url: RELEASES_PAGE_URL });

  // Persisted ignored version suppresses repeat prompts, while a newer version still prompts.
  writeIgnoredVersion(stateFile, "v0.2.0");
  assert.equal(readIgnoredVersion(stateFile), "0.2.0");
  assert.equal(
    await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({ tag_name: "v0.2.0" }) }),
    null,
  );
  assert.deepEqual(
    await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({ tag_name: "v0.3.0" }) }),
    { version: "0.3.0", url: RELEASES_PAGE_URL },
  );

  // Draft and prerelease payloads are skipped.
  assert.equal(
    await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({ tag_name: "v0.4.0", draft: true }) }),
    null,
  );
  assert.equal(
    await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({ tag_name: "v0.4.0-rc.1", prerelease: true }) }),
    null,
  );

  // Opt-out skips network completely.
  let called = false;
  assert.equal(
    await checkForUpdate({
      currentVersion: "0.1.0",
      stateFile,
      env: { COVEL_NO_UPDATE_CHECK: "1" },
      fetchImpl: (async () => {
        called = true;
        throw new Error("should not call fetch");
      }) as typeof fetch,
    }),
    null,
  );
  assert.equal(called, false);

  // Offline / HTTP errors fail gracefully without throwing.
  assert.equal(
    await checkForUpdate({
      currentVersion: "0.1.0",
      stateFile,
      env: {},
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as typeof fetch,
    }),
    null,
  );
  assert.equal(
    await checkForUpdate({ currentVersion: "0.1.0", stateFile, env: {}, fetchImpl: jsonFetch({}, 503) }),
    null,
  );
});

test("desktop server bridge boots V3 on loopback with per-run auth and isolated dataDir", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "covel-desktop-srv-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const server = await startCovelServer({ serverRoot: REPO_ROOT, dataDir });
  t.after(() => server.stop());

  // Unauthenticated access is refused even on loopback.
  const unauth = await fetch(`${server.url}/start`);
  assert.equal(unauth.status, 401);

  // Authenticated access succeeds and writes saves only into dataDir.
  const authHeaders = { authorization: basicAuthHeader(server.token) };
  const startRes = await fetch(`${server.url}/start?language=en`, { headers: authHeaders });
  assert.equal(startRes.status, 200);
  const start = (await startRes.json()) as { worlds: { id: string }[] };
  assert.ok(start.worlds.some((w) => w.id === "mist-harbour"));

  const createRes = await fetch(`${server.url}/games`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({ world: "mist-harbour", language: "en" }),
  });
  assert.equal(createRes.status, 200);
  assert.ok(existsSync(join(dataDir, "games.db")), "games.db created inside isolated dataDir");

  await server.stop();
  await assert.rejects(fetch(`${server.url}/start`, { headers: authHeaders }));
});

test("desktop packaging config keeps publishing disabled and configures win/mac targets", () => {
  const builderCfg = readFileSync(resolve(REPO_ROOT, "desktop/electron-builder.yml"), "utf8");
  assert.match(builderCfg, /^publish:\s*null$/m);
  assert.match(builderCfg, /runAsNode:\s*true/);
  assert.match(builderCfg, /^win:/m);
  assert.match(builderCfg, /^mac:/m);
  assert.match(builderCfg, /^linux:/m);

  const rootWorkspace = readFileSync(resolve(REPO_ROOT, "pnpm-workspace.yaml"), "utf8");
  assert.equal(rootWorkspace.includes("desktop"), false, "root pnpm-workspace must not auto-install desktop");
});

test("desktop server bounds startup logs, drains post-ready stdio, reports unexpected exit, and gracefully cancels pending image jobs on stop", async (t) => {
  // 1. Bounded log helper trims oldest bytes beyond limit.
  const huge = appendBoundedLog("a".repeat(MAX_STARTUP_LOG_BYTES), "TAIL", MAX_STARTUP_LOG_BYTES);
  assert.equal(huge.length, MAX_STARTUP_LOG_BYTES);
  assert.ok(huge.endsWith("TAIL"));

  // 2. Post-ready stdout flood drains cleanly without blocking and unexpected exit invokes onExit with bounded stderr!
  const dir = await mkdtemp(join(tmpdir(), "covel-desktop-life-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakeEntry = join(dir, "fake-server.mjs");
  await writeFile(
    fakeEntry,
    `const idx = process.argv.indexOf("--port");
const port = process.argv[idx + 1];
process.stdout.write("http://localhost:" + port + "\\n");
for (let i = 0; i < 64; i++) process.stdout.write("x".repeat(4096) + "\\n");
process.stderr.write("y".repeat(8192) + "CRASH_TAIL\\n");
setTimeout(() => process.exit(42), 30);
`,
  );
  let exitInfo: ServerExitInfo | undefined;
  let resolveExit!: () => void;
  const exitedP = new Promise<void>((r) => { resolveExit = r; });
  const fake = await startCovelServer({
    serverRoot: REPO_ROOT,
    dataDir: join(dir, "fake-data"),
    serverEntry: fakeEntry,
    onExit: (info) => { exitInfo = info; resolveExit(); },
  });
  t.after(() => fake.stop());
  await exitedP;
  assert.equal(exitInfo?.code, 42);
  assert.ok(exitInfo && exitInfo.stderr.endsWith("CRASH_TAIL\n"));
  assert.ok(exitInfo && exitInfo.stderr.length <= 4096);

  // 3. Real web/serve.ts graceful stop aborts pending 202 /image and records failed (never left pending on disk)!
  let upstreamReqCount = 0;
  let upstreamAborted = false;
  let resolveUp!: () => void;
  const upStarted = new Promise<void>((r) => { resolveUp = r; });
  const mockUp = createServer((req) => {
    upstreamReqCount++;
    resolveUp();
    req.on("close", () => { upstreamAborted = true; });
  });
  mockUp.listen(0, "127.0.0.1");
  await once(mockUp, "listening");
  t.after(() => { mockUp.closeAllConnections(); mockUp.close(); });
  const mockPort = (mockUp.address() as AddressInfo).port;

  const realData = join(dir, "real-data");
  const srv = await startCovelServer({ serverRoot: REPO_ROOT, dataDir: realData });
  t.after(() => srv.stop());
  await writeFile(
    join(realData, "models.json"),
    JSON.stringify({
      providers: { oai: { type: "openai-compatible", url: `http://127.0.0.1:${mockPort}/v1` } },
      text: { default: "oai/chat", image: "oai/img" },
    }),
  );

  const authHeaders = { authorization: basicAuthHeader(srv.token), "content-type": "application/json" };
  const img202 = await fetch(`${srv.url}/image`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ prompt: "Graceful desktop shutdown test", async: true }),
  });
  assert.equal(img202.status, 202);
  const { asset } = (await img202.json()) as { asset: string };
  await upStarted;
  assert.equal(upstreamReqCount, 1);

  await srv.stop();
  const index = JSON.parse(readFileSync(join(realData, "assets", "index.json"), "utf8")) as { id: string; status: string }[];
  const rec = index.find((r) => r.id === asset);
  assert.equal(rec?.status, "failed", "graceful desktop server stop must mark pending image asset failed");
  assert.equal(upstreamAborted, true);
});
