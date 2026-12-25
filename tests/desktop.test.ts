import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { basicAuthHeader, isAllowedExternalUrl, isAppUrl } from "../desktop/src/security.ts";
import { startCovelServer } from "../desktop/src/server.ts";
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
