import { createUpdateService } from "../web/build-info.ts";
import { changelog, selectNotes } from "../web/changelog.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { STUDIO_GUIDE_PATHS } from "../cli/studio-guides.ts";
import { pathsOverlap, readUpdateChannelConfig, resolveDesktopPaths, validateCustomUpdateUrl, writeUpdateChannelConfig } from "../desktop/src/paths.ts";
import {
  backupDatabaseBestEffort, collectRuntimeLayers, confirmRuntimeHealthy, ensureManagedCompileCache, generateSigningKeyPair,
  launchRuntimeWithRollback, packRuntimeLayers, prepareStartupRuntime, readBuildInfoFile, readRuntimeState,
  rollbackPendingRuntime, signManifestBytes, stageRuntimeUpdate, verifyManifestSignature,
} from "../desktop/src/runtime.ts";
import { basicAuthHeader, isAllowedExternalUrl, isAppUrl } from "../desktop/src/security.ts";
import { MAX_STARTUP_LOG_BYTES, appendBoundedLog, startCovelServer, type ServerExitInfo } from "../desktop/src/server.ts";
import { buildSplashHtml, isPortableLaunch, pickDesktopLocale, splashBackgroundColor, splashDataUrl } from "../desktop/src/splash.ts";
import { extractTarGz, packTarGz } from "../desktop/src/tar.ts";
import { RELEASES_PAGE_URL, compareVersions, createDesktopControlServer, createDesktopUpdater } from "../desktop/src/update.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { runCli, startMockHttp, startProgramWeb, startWeb } from "./http-harness.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

describe("desktop", { concurrency: true }, () => {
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

  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-desktop-upd-"));
  clean.dir(dir);
  const jsonFetch = (body: unknown, status = 200): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;
  const checkGithub = (fetchImpl: typeof fetch, env: NodeJS.ProcessEnv = {}, force = true) =>
    createDesktopUpdater({
      active: { source: "bundled", version: "0.1.0", serverRoot: dir, pending: false },
      bundledRoot: dir,
      runtimeDir: join(dir, "rt"),
      dataDir: dir,
      updateConfigFile: join(dir, "update.json"),
      shellVersion: "0.1.0",
      publicKey: "",
      fetchImpl,
      env,
    }).check(force);

  const okUpd = await checkGithub(jsonFetch({ tag_name: "v0.2.0", html_url: "https://github.com/ackness/covel/releases/tag/v0.2.0" }));
  assert.equal(okUpd.state, "available");
  assert.equal(okUpd.latestVersion, "0.2.0");
  assert.equal(okUpd.releaseUrl, "https://github.com/ackness/covel/releases/tag/v0.2.0");
  const evilUrl = await checkGithub(jsonFetch({ tag_name: "v0.2.0", html_url: "https://evil.example/payload.exe" }));
  assert.equal(evilUrl.state, "available");
  assert.equal(evilUrl.releaseUrl, RELEASES_PAGE_URL);
  assert.equal((await checkGithub(jsonFetch({ tag_name: "v0.1.0" }))).state, "up_to_date");
  assert.equal((await checkGithub(jsonFetch({ tag_name: "v0.4.0", draft: true }))).state, "up_to_date");
  assert.equal((await checkGithub(jsonFetch({ tag_name: "v0.4.0-rc.1", prerelease: true }))).state, "up_to_date");
  let called = false;
  assert.equal((await checkGithub((async () => { called = true; throw new Error("nope"); }) as typeof fetch, { COVEL_NO_UPDATE_CHECK: "1" }, false)).state, "idle");
  assert.equal(called, false);
  assert.equal((await checkGithub((async () => { throw new Error("offline"); }) as typeof fetch)).state, "error");
  assert.equal((await checkGithub(jsonFetch({}, 503))).state, "error");

  // Packaging & staging invariants
  const builderCfg = readFileSync(resolve(REPO_ROOT, "desktop/electron-builder.yml"), "utf8");
  for (const pat of [
    /^publish:\s*null$/m,
    /^artifactName:\s*\$\{productName\}-electron-\$\{version\}-\$\{os\}-\$\{arch\}\.\$\{ext\}$/m,
    /artifactName:\s*\$\{productName\}-electron-\$\{version\}-\$\{os\}-\$\{arch\}-portable\.\$\{ext\}/,
    /splashImage:\s*resources\/portable-splash\.bmp/,
    /^electronLanguages:/m,
    /runAsNode:\s*true/,
    /^win:/m,
    /^mac:/m,
    /^linux:/m,
  ]) assert.match(builderCfg, pat);
  const releaseWf = readFileSync(resolve(REPO_ROOT, ".github/workflows/release.yml"), "utf8").replace(/\r\n/g, "\n");
  for (const pat of [
    /build-electron-mac:/,
    /build-electron-win:/,
    /verify-packaged\.ts mac/,
    /verify-packaged\.ts win/,
    /Covel-electron-\$\{version\}-mac-arm64\.dmg/,
    /Covel-electron-\$\{version\}-mac-arm64\.zip/,
    /Covel-electron-\$\{version\}-win-x64-portable\.exe/,
    /Covel-electron-\$\{version\}-win-x64\.exe/,
    /Covel-electron-\$\{version\}-win-x64\.zip/,
    /covel-runtime-manifest\.json/,
    /covel-runtime-code-\$\{version\}\.tar\.gz/,
    /covel-runtime-full-\$\{version\}\.tar\.gz/,
    /COVEL_UPDATE_PRIVATE_KEY/,
    /COVEL_UPDATE_PUBLIC_KEY/,
    /SHA256SUMS\.txt/,
  ]) assert.match(releaseWf, pat);

  // Release workflow publication predicates: opt-in gating, --require-signature, remote annotated-tag equality, and published/draft refusal.
  const extractSection = (startMarker: string, endMarker?: string) => {
    const start = releaseWf.indexOf(startMarker);
    assert.ok(start >= 0, `release.yml missing section ${startMarker}`);
    const end = endMarker ? releaseWf.indexOf(endMarker, start + startMarker.length) : -1;
    return end >= 0 ? releaseWf.slice(start, end) : releaseWf.slice(start);
  };
  const inputsBlock = extractSection("  workflow_dispatch:", "\npermissions:");
  const preflightBlock = extractSection("  preflight:", "\n  checks:");
  const packageBlock = extractSection("  package:", "\n  publish:");
  const publishBlock = extractSection("  publish:");

  assert.match(inputsBlock, /publish_release:[\s\S]*?type:\s*boolean[\s\S]*?default:\s*false/);
  assert.match(packageBlock, /- name:\s*Sign and verify runtime manifest\n\s+if:\s*\$\{\{\s*inputs\.publish_release\s*==\s*true\s*\}\}/);
  assert.match(packageBlock, /if \[\[ "\$PUBLISH_RELEASE" == "true" \]\]; then\n\s+verify_args\+=\(--require-signature\)\n\s+fi/);
  assert.match(publishBlock, /needs:\s*\[package\]\n\s+if:\s*\$\{\{\s*inputs\.publish_release\s*==\s*true\s*\}\}/);
  assert.match(publishBlock, /test -s release\/electron\/covel-runtime-manifest\.json\.sig/);
  assert.match(publishBlock, /grep -Fq "  covel-runtime-manifest\.json\.sig" release\/electron\/SHA256SUMS\.txt/);
  assert.match(publishBlock, /if \[\[ "\$peeled_oid" != "\$GITHUB_SHA" \]\]; then[\s\S]*?exit 1\n\s+fi\n\s+gh release edit "\$RELEASE_TAG" --repo "\$GITHUB_REPOSITORY" --draft=false/);

  // Execute the verbatim inline Node release-state and draft-asset predicates extracted from release.yml.
  const existingStateScriptMatch = preflightBlock.match(/existing_state="\$\(printf '%s' "\$releases_json" \| node -e '([\s\S]*?)' "\$RELEASE_TAG"\)"/);
  assert.ok(existingStateScriptMatch, "release.yml preflight must contain inline existing_state Node predicate");
  const evalExistingState = (pages: unknown[], tag: string) => {
    const res = spawnSync(process.execPath, ["-e", existingStateScriptMatch[1]!, tag], { input: JSON.stringify(pages), encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  assert.equal(evalExistingState([[{ tag_name: "v0.1.0", draft: false }]], "v0.1.0"), "published");
  assert.equal(evalExistingState([[{ tag_name: "v0.1.0", draft: true }]], "v0.1.0"), "draft");
  assert.equal(evalExistingState([[{ tag_name: "v0.1.0", draft: true }, { tag_name: "v0.1.0", draft: false }]], "v0.1.0"), "published");
  assert.equal(evalExistingState([[{ tag_name: "v0.2.0", draft: false }]], "v0.1.0"), "none");

  const draftVerifyMatch = publishBlock.match(/printf '%s' "\$draft_json" \| node -e '([\s\S]*?)' "\$RELEASE_TAG" "\$expected_sums"/);
  assert.ok(draftVerifyMatch, "release.yml publish must contain inline draft-asset digest verification script");
  const goodSha = "a".repeat(64);
  const runDraftVerify = (draft: unknown, tag: string, sums: string) =>
    spawnSync(process.execPath, ["-e", draftVerifyMatch[1]!, tag, sums], { input: JSON.stringify(draft), encoding: "utf8" });
  assert.equal(runDraftVerify({ isDraft: true, tagName: "v0.1.0", assets: [{ name: "a.zip", digest: `sha256:${goodSha}` }] }, "v0.1.0", `${goodSha}  a.zip`).status, 0);
  assert.notEqual(runDraftVerify({ isDraft: false, tagName: "v0.1.0", assets: [{ name: "a.zip", digest: `sha256:${goodSha}` }] }, "v0.1.0", `${goodSha}  a.zip`).status, 0);
  assert.notEqual(runDraftVerify({ isDraft: true, tagName: "v0.2.0", assets: [{ name: "a.zip", digest: `sha256:${goodSha}` }] }, "v0.1.0", `${goodSha}  a.zip`).status, 0);
  assert.notEqual(runDraftVerify({ isDraft: true, tagName: "v0.1.0", assets: [{ name: "a.zip", digest: `sha256:${"b".repeat(64)}` }] }, "v0.1.0", `${goodSha}  a.zip`).status, 0);

  // Execute the verbatim preflight bash guard, package verify_args block, and pre-edit tag recheck against mocked git/gh/node on POSIX.
  if (process.platform !== "win32") {
    const wfRoot = await mkdtemp(join(tmpdir(), "covel-wf-pred-"));
    clean.dir(wfRoot);
    const binDir = join(wfRoot, "bin");
    const repoDir = join(wfRoot, "repo");
    await mkdir(binDir, { recursive: true });
    await mkdir(join(repoDir, "desktop"), { recursive: true });
    await writeFile(join(repoDir, "package.json"), JSON.stringify({ version: "0.1.0" }));
    await writeFile(join(repoDir, "desktop", "package.json"), JSON.stringify({ version: "0.1.0" }));
    await writeFile(join(binDir, "git"), `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  ls-remote) printf '%s' "\${MOCK_LS_REMOTE:-}" ;;
  fetch) exit 0 ;;
  merge-base) [[ "\${MOCK_IS_ANCESTOR:-1}" == "1" ]] ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
    await writeFile(join(binDir, "gh"), `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "api" ]]; then printf '%s' "\${MOCK_RELEASES_JSON:-[[]]}"; exit 0; fi
if [[ "\${1:-}" == "release" && "\${2:-}" == "edit" ]]; then printf '%s\\n' "$*" >> "\${MOCK_GH_LOG:-/dev/null}"; exit 0; fi
exit 0
`, { mode: 0o755 });

    const preflightScriptMatch = preflightBlock.match(/run: \|\n([\s\S]*?)\n      - uses:/);
    assert.ok(preflightScriptMatch, "could not extract preflight bash block from release.yml");
    const preflightScript = preflightScriptMatch[1]!.replace(/^ {10}/gm, "");
    const sha = "1".repeat(40);
    const runPreflight = (envOverrides: Record<string, string>) =>
      spawnSync("bash", ["-c", preflightScript], {
        cwd: repoDir,
        encoding: "utf8",
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          PUBLISH_RELEASE: "true",
          REF_TYPE: "tag",
          RELEASE_TAG: "v0.1.0",
          GITHUB_SHA: sha,
          GITHUB_REPOSITORY: "ackness/covel",
          HAS_UPDATE_PRIVATE_KEY: "true",
          HAS_UPDATE_PUBLIC_KEY: "true",
          MOCK_LS_REMOTE: `2222222222222222222222222222222222222222\trefs/tags/v0.1.0\n${sha}\trefs/tags/v0.1.0^{}\n`,
          MOCK_IS_ANCESTOR: "1",
          MOCK_RELEASES_JSON: "[[]]",
          ...envOverrides,
        },
      });
    assert.equal(runPreflight({ PUBLISH_RELEASE: "false", REF_TYPE: "branch", RELEASE_TAG: "main", HAS_UPDATE_PRIVATE_KEY: "false" }).status, 0, "opt-in off must allow rehearsal builds");
    assert.equal(runPreflight({}).status, 0, "valid annotated tag + keys + clean releases must pass preflight");
    assert.notEqual(runPreflight({ REF_TYPE: "branch" }).status, 0, "publish_release on non-tag must fail");
    assert.notEqual(runPreflight({ RELEASE_TAG: "v0.9.9" }).status, 0, "mismatched tag version must fail");
    assert.notEqual(runPreflight({ MOCK_LS_REMOTE: `2222222222222222222222222222222222222222\trefs/tags/v0.1.0\n${"9".repeat(40)}\trefs/tags/v0.1.0^{}\n` }).status, 0, "mismatched remote peeled tag SHA must fail");
    assert.notEqual(runPreflight({ MOCK_LS_REMOTE: `${sha}\trefs/tags/v0.1.0\n` }).status, 0, "lightweight tag without peeled OID must fail");
    assert.notEqual(runPreflight({ MOCK_RELEASES_JSON: '[[{"tag_name":"v0.1.0","draft":false}]]' }).status, 0, "existing published release must fail");
    assert.notEqual(runPreflight({ MOCK_RELEASES_JSON: '[[{"tag_name":"v0.1.0","draft":true}]]' }).status, 0, "existing draft release must fail");
    assert.notEqual(runPreflight({ HAS_UPDATE_PRIVATE_KEY: "false" }).status, 0, "missing signing key must fail");

    // Verify extracted package verify_args block passes --require-signature iff PUBLISH_RELEASE=true.
    const verifyBlockMatch = packageBlock.match(/(verify_args=\([\s\S]*?node "\$\{verify_args\[@\]\}")/);
    assert.ok(verifyBlockMatch, "could not extract verify_args block from release.yml");
    const verifyScript = verifyBlockMatch[1]!.replace(/^ {10}/gm, "");
    const runVerifyArgs = (publishFlag: "true" | "false") => {
      const res = spawnSync("bash", ["-euo", "pipefail", "-c", `node() { printf '%s\\n' "$*"; }\nversion="0.1.0"\n${verifyScript}`], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", PUBLISH_RELEASE: publishFlag },
      });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    };
    assert.match(runVerifyArgs("true"), /--require-signature/);
    assert.doesNotMatch(runVerifyArgs("false"), /--require-signature/);

    // Verify extracted pre-edit remote-tag recheck blocks `gh release edit --draft=false` on remote tag drift.
    const recheckMatch = publishBlock.match(/(ref="refs\/tags\/\$\{RELEASE_TAG\}"\n\s+peeled_oid=[\s\S]*?gh release edit "\$RELEASE_TAG" --repo "\$GITHUB_REPOSITORY" --draft=false)/);
    assert.ok(recheckMatch, "could not extract pre-edit tag recheck block from release.yml");
    const recheckScript = recheckMatch[1]!.replace(/^ {10}/gm, "");
    const ghLog = join(wfRoot, "gh-edit.log");
    const runRecheck = (peeled: string) =>
      spawnSync("bash", ["-euo", "pipefail", "-c", recheckScript], {
        encoding: "utf8",
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          RELEASE_TAG: "v0.1.0",
          GITHUB_SHA: sha,
          GITHUB_REPOSITORY: "ackness/covel",
          MOCK_LS_REMOTE: `${peeled}\trefs/tags/v0.1.0^{}\n`,
          MOCK_GH_LOG: ghLog,
        },
      });
    assert.notEqual(runRecheck("9".repeat(40)).status, 0, "mismatched remote tag before publish must fail");
    assert.equal(existsSync(ghLog), false, "gh release edit must not run when remote tag drifted");
    assert.equal(runRecheck(sha).status, 0, "matching remote tag must allow publish");
    assert.match(readFileSync(ghLog, "utf8"), /--draft=false/);
  }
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

  // Portable BMP splash binary invariants (640x300 uncompressed 24-bit Windows BMP for NSIS)
  const bmpPath = resolve(REPO_ROOT, "desktop/resources/portable-splash.bmp");
  assert.equal(existsSync(resolve(REPO_ROOT, "desktop/resources/portable-splash.svg")), true);
  assert.equal(existsSync(bmpPath), true);
  const bmp = readFileSync(bmpPath);
  assert.equal(bmp.toString("ascii", 0, 2), "BM");
  assert.equal(bmp.readUInt32LE(2), bmp.length);
  assert.equal(bmp.readUInt32LE(14), 40);
  assert.equal(bmp.readInt32LE(18), 640);
  assert.equal(bmp.readInt32LE(22), 300);
  assert.equal(bmp.readUInt16LE(26), 1);
  assert.equal(bmp.readUInt16LE(28), 24);
  assert.equal(bmp.readUInt32LE(30), 0);
  assert.equal(bmp.length, 54 + 640 * 3 * 300);

  // Instant startup splash & 4-locale desktop texts
  assert.equal(pickDesktopLocale("zh-CN"), "zh");
  assert.equal(pickDesktopLocale("ja_JP"), "ja");
  assert.equal(pickDesktopLocale("ru-RU"), "ru");
  assert.equal(pickDesktopLocale("fr-FR"), "en");
  assert.equal(pickDesktopLocale(undefined), "en");
  assert.equal(isPortableLaunch({ PORTABLE_EXECUTABLE_FILE: "C:\\Covel-portable.exe" }), true);
  assert.equal(isPortableLaunch({ PORTABLE_EXECUTABLE_FILE: "   " }), false);
  assert.equal(isPortableLaunch({}), false);
  assert.equal(splashBackgroundColor(true), "#0d0f14");
  assert.equal(splashBackgroundColor(false), "#f6f7f9");

  const desktopTexts = JSON.parse(readFileSync(resolve(REPO_ROOT, "desktop/src/texts.json"), "utf8")) as Record<string, Record<string, string>>;
  const enKeys = Object.keys(desktopTexts.en ?? {}).sort();
  for (const loc of ["en", "zh", "ja", "ru"] as const) {
    assert.deepEqual(Object.keys(desktopTexts[loc] ?? {}).sort(), enKeys, `desktop/src/texts.json locale ${loc} key mismatch`);
    const html = buildSplashHtml({
      locale: loc,
      title: desktopTexts[loc]!.startupTitle!,
      hint: desktopTexts[loc]!.startupHint,
      subtitle: desktopTexts[loc]!.startupPortable,
      badge: desktopTexts[loc]!.startupPortableBadge,
    });
    assert.match(html, /default-src 'none'; style-src 'unsafe-inline';/);
    assert.match(html, /prefers-reduced-motion:\s*reduce/);
    assert.equal(html.includes("<script"), false);
    assert.ok(html.includes(`lang="${loc}"`));
  }
  const escapedNormal = buildSplashHtml({
    locale: "en",
    title: "<script>alert(1)</script>",
    hint: `a & b`,
    subtitle: `"quoted" & 'single'`,
    badge: "<svg>",
  });
  assert.equal(escapedNormal.includes("<script>"), false);
  assert.ok(escapedNormal.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(escapedNormal.includes("&quot;quoted&quot; &amp; &#39;single&#39;"));
  assert.ok(escapedNormal.includes("&lt;svg&gt;"));

  const escapedError = buildSplashHtml({
    locale: "en",
    title: "Failed",
    error: { heading: "<b>Err</b>", detail: "<img onerror=x>" },
  });
  assert.equal(escapedError.includes("<img"), false);
  assert.ok(escapedError.includes("&lt;b&gt;Err&lt;/b&gt;"));
  assert.ok(escapedError.includes("&lt;img onerror=x&gt;"));
  assert.ok(splashDataUrl({ locale: "zh", title: "启动中" }).startsWith("data:text/html;charset=utf-8,"));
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
const fb = setTimeout(() => process.exit(42), 15000);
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

  // 3. Startup abort: pre-aborted signal fails immediately, and mid-startup abort stops a hanging child without leaking.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(startCovelServer({ serverRoot: REPO_ROOT, dataDir: join(dir, "aborted-1"), signal: preAborted.signal }), /aborted/);

  const slowEntry = join(dir, "slow-server.mjs");
  const pidMarker = join(dir, "slow.pid");
  await writeFile(slowEntry, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pidMarker)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const midAbort = new AbortController();
  const slowStart = startCovelServer({ serverRoot: REPO_ROOT, dataDir: join(dir, "aborted-2"), serverEntry: slowEntry, signal: midAbort.signal, stopTimeoutMs: 1000 });
  for (let i = 0; i < 40 && !existsSync(pidMarker); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(existsSync(pidMarker), true);
  const slowPid = Number(readFileSync(pidMarker, "utf8"));
  midAbort.abort();
  await assert.rejects(slowStart, /aborted/);
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    try { process.kill(slowPid, 0); await new Promise((r) => setTimeout(r, 25)); } catch { alive = false; }
  }
  assert.equal(alive, false, `expected aborted server child ${slowPid} to exit`);
});

test("deterministic tar.gz, unified desktop paths, signed incremental & full-overwrite updates, channel switch, rollback, and /update API", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-upd-e2e-"));
  clean.dir(root);

  // 1. tar.gz deterministic packing, PAX long paths, and traversal/symlink rejection
  const longPath = `node_modules/@scope/very-long-package-name/${"nested-dir/".repeat(12)}entry-index.mjs`;
  const entries = [
    { name: "b.txt", data: Buffer.from("hello") },
    { name: longPath, data: Buffer.from("export const ok = 1;\n") },
  ];
  const gz1 = packTarGz(entries);
  const gz2 = packTarGz([...entries].reverse());
  assert.deepEqual(gz1, gz2, "packTarGz must be byte-deterministic across input order");
  const extractDir = join(root, "tar-out");
  const extracted = await extractTarGz(gz1, extractDir);
  assert.deepEqual(extracted.sort(), ["b.txt", longPath].sort());
  assert.equal(readFileSync(join(extractDir, longPath), "utf8"), "export const ok = 1;\n");
  assert.throws(() => packTarGz([{ name: "../escape.txt", data: Buffer.from("x") }]), /Unsafe/);
  assert.throws(() => packTarGz([{ name: "/abs.txt", data: Buffer.from("x") }]), /Absolute/);
  // Craft a malicious tar containing a symlink (typeflag '2') and verify extractTarGz rejects it.
  const symHeader = Buffer.alloc(1536);
  symHeader.write("evil-link", 0, "ascii");
  symHeader.write("0000777\0", 100, "ascii");
  symHeader.write("0000000\0", 108, "ascii");
  symHeader.write("0000000\0", 116, "ascii");
  symHeader.write("00000000000\0", 124, "ascii");
  symHeader.write("00000000000\0", 136, "ascii");
  symHeader.fill(0x20, 148, 156);
  symHeader.write("2", 156, "ascii");
  symHeader.write("ustar\0", 257, "ascii");
  symHeader.write("00", 263, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += symHeader[i]!;
  symHeader.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  await assert.rejects(extractTarGz(gzipSync(symHeader), join(root, "tar-bad")), /Unsupported tar entry type/);

  // 2. Unified storage path resolution & custom CDN URL validation
  const fakeHome = join(root, "home");
  const fakeUserData = join(root, "userData");
  const portableDir = join(root, "portable-exe-dir");
  const pDefault = resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: {} });
  assert.equal(pDefault.dataDir, join(fakeHome, ".covel"));
  assert.equal(pDefault.dataSource, "home");
  assert.equal(pDefault.runtimeDir, join(fakeUserData, "runtime"));
  assert.equal(pDefault.compileCacheRoot, join(fakeUserData, "compile-cache"));
  const pIso = resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel", "--user-data-dir=/tmp/x"], env: {} });
  assert.equal(pIso.dataDir, join(fakeUserData, "data"));
  assert.equal(pIso.dataSource, "isolated");
  const pEnv = resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: { COVEL_HOME: join(root, "custom-home") } });
  assert.equal(pEnv.dataDir, join(root, "custom-home"));
  assert.equal(pEnv.dataSource, "env");
  mkdirSync(join(portableDir, "covel-data"), { recursive: true });
  const pPort = resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: { PORTABLE_EXECUTABLE_DIR: portableDir } });
  assert.equal(pPort.dataDir, join(portableDir, "covel-data"));
  assert.equal(pPort.dataSource, "portable");
  // Reject overlapping COVEL_HOME (direct, case-alias, symlink, and broken symlink) inside runtimeDir/compileCacheRoot.
  assert.throws(() => resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: { COVEL_HOME: join(fakeUserData, "runtime", "saves") } }), /must not overlap/);
  assert.throws(() => resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: { COVEL_HOME: join(fakeUserData, "compile-cache") } }), /must not overlap/);
  assert.throws(() => resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: { COVEL_HOME: join(fakeUserData, "RUNTIME", "saves") } }), /must not overlap/);
  assert.throws(() => resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: { COVEL_HOME: join(fakeUserData, "Compile-Cache", "0.1.0") } }), /must not overlap/);
  ensureManagedCompileCache(join(fakeUserData, "compile-cache"), "0.1.0-old");
  const cacheSymlink = join(root, "symlink-to-cache");
  symlinkSync(join(fakeUserData, "compile-cache", "0.1.0-old"), cacheSymlink);
  assert.throws(() => resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: { COVEL_HOME: join(cacheSymlink, "saves") } }), /must not overlap/);
  const brokenRuntimeLink = join(root, "broken-runtime-link");
  symlinkSync(join(fakeUserData, "runtime", "future-slot"), brokenRuntimeLink);
  assert.throws(() => resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: { COVEL_HOME: brokenRuntimeLink } }), /must not overlap/);
  // confirmRuntimeHealthy refuses to delete even a MANAGED cache slot when referenced through a symlinked dataDir.
  confirmRuntimeHealthy(join(fakeUserData, "runtime"), { dataDir: join(cacheSymlink, "saves"), compileCacheRoot: join(fakeUserData, "compile-cache"), activeCacheKey: "0.1.0-new" });
  assert.equal(existsSync(join(fakeUserData, "compile-cache", "0.1.0-old")), true);
  // ensureManagedCompileCache refuses to adopt pre-existing unmarked folders or symlinks.
  const adoptCacheRoot = join(root, "adopt-cache");
  mkdirSync(join(adoptCacheRoot, "1.2.3-1.2.3"), { recursive: true });
  writeFileSync(join(adoptCacheRoot, "1.2.3-1.2.3", "personal.txt"), "keep");
  mkdirSync(join(adoptCacheRoot, "1.2.3-personal"), { recursive: true });
  writeFileSync(join(adoptCacheRoot, "1.2.3-personal", "notes.txt"), "keep2");
  symlinkSync(join(adoptCacheRoot, "1.2.3-personal"), join(adoptCacheRoot, "1.2.3-link"));
  assert.equal(ensureManagedCompileCache(adoptCacheRoot, "1.2.3-1.2.3"), undefined);
  assert.equal(ensureManagedCompileCache(adoptCacheRoot, "1.2.3-link"), undefined);
  confirmRuntimeHealthy(join(fakeUserData, "runtime"), { compileCacheRoot: adoptCacheRoot, activeCacheKey: "9.9.9-active" });
  assert.equal(readFileSync(join(adoptCacheRoot, "1.2.3-1.2.3", "personal.txt"), "utf8"), "keep");
  assert.equal(readFileSync(join(adoptCacheRoot, "1.2.3-personal", "notes.txt"), "utf8"), "keep2");
  if (process.platform !== "win32") {
    assert.equal(pathsOverlap(join(root, "pdir"), join(root, "pdir", "..\\sub")), true);
  }
  mkdirSync(join(fakeUserData, "data"), { recursive: true });
  writeFileSync(join(fakeUserData, "data", "games.db"), "legacy");
  assert.equal(resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: {} }).legacyDataDir, join(fakeUserData, "data"));
  mkdirSync(join(fakeHome, ".covel"), { recursive: true });
  writeFileSync(join(fakeHome, ".covel", "games.db"), "new");
  assert.equal(resolveDesktopPaths({ userData: fakeUserData, homeDir: fakeHome, argv: ["covel"], env: {} }).legacyDataDir, undefined);

  assert.equal(validateCustomUpdateUrl("https://updates.covel.cc/stable/"), "https://updates.covel.cc/stable");
  for (const bad of ["http://updates.covel.cc", "https://user:pass@updates.covel.cc", "https://updates.covel.cc?x=1", "https://localhost/up", "https://127.0.0.1/up", "https://10.0.0.5/up", "https://192.168.1.2/up", "https://169.254.169.254/latest", "https://[::1]/up"]) {
    assert.equal(validateCustomUpdateUrl(bad), null, `should reject ${bad}`);
  }
  const chFile = join(root, "ch-update.json");
  writeUpdateChannelConfig(chFile, { source: "custom", customUrl: "https://dl.covel.cc/r2/" });
  assert.deepEqual(readUpdateChannelConfig(chFile, {}), { source: "custom", customUrl: "https://dl.covel.cc/r2" });
  assert.deepEqual(readUpdateChannelConfig(chFile, { COVEL_UPDATE_SOURCE: "github" }), { source: "github" });

  // 3. Build bundled v0.1.0, packed signed v0.2.0 (code-only diff for GitHub) & v0.2.1 (for custom R2 CDN full-overwrite)
  const makeRuntimeDir = async (dir: string, version: string, codeBody: string) => {
    for (const [rel, content] of [
      ["package.json", JSON.stringify({ name: "covel", version })],
      ["web/serve.ts", codeBody],
      ["web-ui/dist/index.html", `<!doctype html><title>${version}</title>`],
      ["node_modules/pkg/index.js", "export const dep = 1;\n"],
      ["worlds/w1/world.json", JSON.stringify({ title: { en: "W1" }, main: "official.narrator", plugins: ["official.narrator"] })],
    ] as const) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), content, "utf8");
    }
    // Simulate Linux executable bit (0o755) in node_modules; Windows extracts 0o644 and hashes must still match!
    await chmod(join(dir, "node_modules/pkg/index.js"), 0o755);
  };
  const bundledRoot = join(root, "bundled");
  await makeRuntimeDir(bundledRoot, "0.1.0", "console.log('v0.1.0');\n");
  const out = join(root, "pack-notes");
  const checkLog = await runCli(["desktop/scripts/pack-runtime.ts", "check-changelog"], { cwd: REPO_ROOT });
  assert.equal(checkLog.status, 0, checkLog.stderr);
  const packNotes = await runCli(["desktop/scripts/pack-runtime.ts", "--stage", bundledRoot, "--out", out,
    "--commit", "1".repeat(40)], { cwd: REPO_ROOT, env: { ...process.env, COVEL_UPDATE_PRIVATE_KEY: "", COVEL_UPDATE_PUBLIC_KEY: "" } });
  assert.equal(packNotes.status, 0, packNotes.stderr);
  assert.equal(existsSync(join(out, "covel-runtime-manifest.json.sig")), false, "unsigned rehearsal must not emit .sig");
  assert.deepEqual(JSON.parse(readFileSync(join(out, "covel-changelog.json"), "utf8")),
    JSON.parse(readFileSync(join(REPO_ROOT, "web/covel-changelog.json"), "utf8")));
  const signKeys = generateSigningKeyPair();
  const wrongKeys = generateSigningKeyPair();
  const sigPath = join(out, "covel-runtime-manifest.json.sig");
  for (const envPatch of [
    { COVEL_UPDATE_PRIVATE_KEY: "", COVEL_UPDATE_PUBLIC_KEY: signKeys.publicKey },
    { COVEL_UPDATE_PRIVATE_KEY: signKeys.privateKey, COVEL_UPDATE_PUBLIC_KEY: "" },
    { COVEL_UPDATE_PRIVATE_KEY: signKeys.privateKey, COVEL_UPDATE_PUBLIC_KEY: wrongKeys.publicKey },
  ]) {
    const failed = await runCli(["desktop/scripts/pack-runtime.ts", "sign", "--out", out], {
      cwd: REPO_ROOT, env: { ...process.env, ...envPatch },
    });
    assert.notEqual(failed.status, 0, "sign must fail closed on missing or mismatched keys");
    assert.equal(existsSync(sigPath), false, "failed sign must not leave a .sig file");
  }
  const signedOk = await runCli(["desktop/scripts/pack-runtime.ts", "sign", "--out", out], {
    cwd: REPO_ROOT, env: { ...process.env, COVEL_UPDATE_PRIVATE_KEY: signKeys.privateKey, COVEL_UPDATE_PUBLIC_KEY: signKeys.publicKey },
  });
  assert.equal(signedOk.status, 0, signedOk.stderr);
  assert.equal(
    verifyManifestSignature(readFileSync(join(out, "covel-runtime-manifest.json")), readFileSync(sigPath, "utf8").trim(), signKeys.publicKey),
    true,
  );
  // verify-bundle passes for complete signed bundle and fails closed on missing key, wrong key, or tampered layer.
  const verifyOk = await runCli(["desktop/scripts/pack-runtime.ts", "verify-bundle", "--out", out, "--require-signature"], {
    cwd: REPO_ROOT, env: { ...process.env, COVEL_UPDATE_PUBLIC_KEY: signKeys.publicKey },
  });
  assert.equal(verifyOk.status, 0, verifyOk.stderr);
  const verifyWrongKey = await runCli(["desktop/scripts/pack-runtime.ts", "verify-bundle", "--out", out, "--require-signature"], {
    cwd: REPO_ROOT, env: { ...process.env, COVEL_UPDATE_PUBLIC_KEY: wrongKeys.publicKey },
  });
  assert.notEqual(verifyWrongKey.status, 0);
  const packedManifest = JSON.parse(readFileSync(join(out, "covel-runtime-manifest.json"), "utf8")) as { layers: { deps: { asset: string } } };
  const depsFile = join(out, packedManifest.layers.deps.asset);
  const depsBackup = readFileSync(depsFile);
  writeFileSync(depsFile, Buffer.concat([depsBackup, Buffer.from("x")]));
  const verifyTampered = await runCli(["desktop/scripts/pack-runtime.ts", "verify-bundle", "--out", out], { cwd: REPO_ROOT });
  assert.notEqual(verifyTampered.status, 0, "verify-bundle must reject tampered deps layer");
  writeFileSync(depsFile, depsBackup);
  const bundledLayers = await collectRuntimeLayers(bundledRoot);
  await writeFile(join(bundledRoot, "build-info.json"), JSON.stringify({
    version: "0.1.0", commit: "1111111111111111111111111111111111111111", repository: "https://github.com/ackness/covel",
    layers: { code: bundledLayers.code.id, deps: bundledLayers.deps.id, worlds: bundledLayers.worlds.id },
  }));

  const keys = generateSigningKeyPair();
  const buildPackedRelease = async (version: string, commitDigit: string, minShellVersion: string, releaseUrl?: string) => {
    const stageDir = join(root, `stage-${version}`);
    const outDir = join(root, `out-${version}`);
    await makeRuntimeDir(stageDir, version, `console.log('v${version}');\n`);
    const pack = await packRuntimeLayers({ stageDir, outDir, version, commit: commitDigit.repeat(40), minShellVersion, ...(releaseUrl ? { releaseUrl } : {}) });
    return { outDir, pack, sig: signManifestBytes(pack.manifestBytes, keys.privateKey) };
  };
  const { outDir: v020Out, pack: v020Pack, sig: sig020 } = await buildPackedRelease("0.2.0", "2", "0.1.0");
  const { outDir: v021Out, pack: v021Pack, sig: sig021 } = await buildPackedRelease("0.2.1", "3", "0.1.0", "https://github.com/ackness/covel/releases/tag/v0.2.1");
  const { outDir: v030Out, pack: v030Pack, sig: sig030 } = await buildPackedRelease("0.3.0", "4", "0.3.0");

  let tamperSig = false;
  let ghTag: "0.2.0" | "0.3.0" = "0.2.0";
  const requestedAssets: string[] = [];
  const mockOrigin = await startMockHttp(clean, (req, res) => {
    const p = req.url ?? "/";
    if (p === "/gh/latest") {
      const pack = ghTag === "0.3.0" ? v030Pack : v020Pack;
      const ver = pack.manifest.version;
      const assets = [
        "covel-runtime-manifest.json",
        "covel-runtime-manifest.json.sig",
        pack.manifest.layers.code.asset,
        pack.manifest.layers.deps.asset,
        pack.manifest.layers.worlds.asset,
        pack.manifest.full!.asset,
      ].map((name) => ({ name, browser_download_url: `${mockOrigin.url}/gh/dl/${ver}/${name}` }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        tag_name: `v${ver}`, html_url: `https://github.com/ackness/covel/releases/tag/v${ver}`, assets,
      }));
      return;
    }
    const ghMatch = /^\/gh\/dl\/([^/]+)\/([^/]+)$/.exec(p);
    if (ghMatch) {
      const [, ver, name] = ghMatch;
      requestedAssets.push(`gh:${name}`);
      const outDir = ver === "0.3.0" ? v030Out : v020Out;
      if (name === "covel-runtime-manifest.json.sig") {
        const rawSig = ver === "0.3.0" ? sig030 : sig020;
        res.writeHead(200).end(tamperSig ? Buffer.alloc(64, 7).toString("base64") : rawSig);
        return;
      }
      res.writeHead(200).end(readFileSync(join(outDir, name!)));
      return;
    }
    const r2Match = /^\/r2\/stable\/([^/]+)$/.exec(p);
    if (r2Match) {
      const name = r2Match[1]!;
      requestedAssets.push(`r2:${name}`);
      if (name === "covel-runtime-manifest.json.sig") {
        res.writeHead(200).end(sig021);
        return;
      }
      res.writeHead(200).end(readFileSync(join(v021Out, name)));
      return;
    }
    res.writeHead(404).end("not found");
  });

  const dataDir = join(root, "player-data");
  const runtimeDir = join(root, "runtime");
  const compileCacheRoot = join(root, "compile-cache");
  mkdirSync(join(dataDir, "packs", "my-world"), { recursive: true });
  // Use a REAL SQLite WAL database held open by a live writer to verify consistent online VACUUM INTO backups!
  const liveDb = new DatabaseSync(join(dataDir, "games.db"));
  clean.add(() => liveDb.close());
  liveDb.exec("PRAGMA journal_mode=WAL; CREATE TABLE saves(id TEXT PRIMARY KEY, label TEXT);");
  liveDb.prepare("INSERT INTO saves VALUES (?, ?)").run("g1", "mistport-save");
  writeFileSync(join(dataDir, "models.json"), '{"providers":{}}');
  writeFileSync(join(dataDir, "packs", "my-world", "world.json"), '{"title":{"en":"Mine"}}');
  ensureManagedCompileCache(compileCacheRoot, "0.1.0-0.1.0");
  mkdirSync(join(compileCacheRoot, "1.2.3-personal"), { recursive: true });
  mkdirSync(join(compileCacheRoot, "unmanaged-user-folder"), { recursive: true });
  mkdirSync(join(runtimeDir, ".staging-personal"), { recursive: true });
  mkdirSync(join(runtimeDir, "foreign-unmanaged"), { recursive: true });

  const initialActive = prepareStartupRuntime({ bundledRoot, runtimeDir, dataDir, shellVersion: "0.1.0" });
  assert.equal(initialActive.source, "bundled");
  assert.equal(initialActive.version, "0.1.0");

  const makeUpdater = (overrides: Partial<Parameters<typeof createDesktopUpdater>[0]> = {}) =>
    createDesktopUpdater({
      active: initialActive,
      bundledRoot,
      runtimeDir,
      dataDir,
      updateConfigFile: join(dataDir, "update.json"),
      shellVersion: "0.1.0",
      publicKey: keys.publicKey,
      apiUrl: `${mockOrigin.url}/gh/latest`,
      allowedAssetPrefix: `${mockOrigin.url}/gh/dl/`,
      allowedRedirectHosts: new Set(["127.0.0.1"]),
      allowHttpForTests: true,
      env: {},
      ...overrides,
    });
  const updater = makeUpdater();

  // 3a. Tampered Ed25519 signature MUST fail closed (never allow apply).
  tamperSig = true;
  const tampered = await updater.check(true);
  assert.equal(tampered.state, "available");
  assert.equal(tampered.canApply, false);
  assert.equal(tampered.canApplyFull, false);
  assert.match(tampered.error ?? "", /signature/i);

  // 3b. Valid signed GitHub incremental update downloads ONLY code layer (0 requests for deps/worlds),
  //     and NEVER overwrites an existing unmanaged directory with the same base slot name.
  tamperSig = false;
  mkdirSync(join(runtimeDir, "0.2.0-2222222"), { recursive: true });
  writeFileSync(join(runtimeDir, "0.2.0-2222222", "keep.txt"), "do-not-delete");
  requestedAssets.length = 0;
  const avail = await updater.check(true);
  assert.equal(avail.state, "available");
  assert.equal(avail.channel, "github");
  assert.equal(avail.latestVersion, "0.2.0");
  assert.equal(avail.canApply, true);
  assert.equal(avail.canApplyFull, true);
  assert.deepEqual(avail.reusedLayers?.sort(), ["deps", "worlds"]);
  assert.equal(avail.downloadBytes, v020Pack.manifest.layers.code.size);

  requestedAssets.length = 0;
  const appliedInc = await updater.apply("incremental");
  assert.equal(appliedInc.state, "ready");
  assert.equal(appliedInc.appliedMode, "incremental");
  assert.deepEqual(requestedAssets, [`gh:${v020Pack.manifest.layers.code.asset}`]);
  assert.equal(readFileSync(join(runtimeDir, "0.2.0-2222222", "keep.txt"), "utf8"), "do-not-delete");
  assert.ok(readRuntimeState(runtimeDir).staged?.dir.startsWith("0.2.0-2222222-"));
  assert.equal(readRuntimeState(runtimeDir).staged?.channel, "github");

  // 3c. Promote staged v0.2.0 -> backs up games.db, boots pending=true; simulate startup crash -> auto-rollback to bundled!
  const booted020 = prepareStartupRuntime({ bundledRoot, runtimeDir, dataDir, shellVersion: "0.1.0", channel: { source: "github" } });
  assert.equal(booted020.source, "updated");
  assert.equal(booted020.version, "0.2.0");
  assert.equal(booted020.pending, true);
  const backupFiles020 = readdirSync(join(dataDir, "backups")).filter((f) => f.startsWith(`games-before-${booted020.slotDir}-`) && f.endsWith(".db"));
  assert.equal(backupFiles020.length, 1);
  const backupFile = join(dataDir, "backups", backupFiles020[0]!);
  // Verify the online SQLite snapshot is readable & consistent even while liveDb remained open in WAL mode!
  const backupDb = new DatabaseSync(backupFile, { readOnly: true });
  assert.deepEqual(backupDb.prepare("SELECT id, label FROM saves").all().map((r) => ({ ...r })), [{ id: "g1", label: "mistport-save" }]);
  backupDb.close();
  // Repeated backups reusing the exact same slotKey produce fresh snapshots reflecting new WAL commits,
  // prune ONLY auto-generated snapshots to MAX_BACKUPS (5), and NEVER delete manual user backup files.
  const manualBackup = join(dataDir, "backups", "games-before-switching-computers.db");
  writeFileSync(manualBackup, "manual-user-backup");
  for (let i = 2; i <= 6; i++) {
    liveDb.prepare("INSERT INTO saves VALUES (?, ?)").run(`g${i}`, `save-${i}`);
    const snap = backupDatabaseBestEffort(dataDir, "same-slot");
    assert.ok(snap && existsSync(snap));
    const snapDb = new DatabaseSync(snap, { readOnly: true });
    assert.equal(snapDb.prepare("SELECT COUNT(*) as c FROM saves").get()?.c, i);
    snapDb.close();
  }
  assert.equal(readFileSync(manualBackup, "utf8"), "manual-user-backup");
  assert.equal(readdirSync(join(dataDir, "backups")).filter((f) => f !== "games-before-switching-computers.db" && f.endsWith(".db")).length, 5);
  liveDb.exec("DELETE FROM saves WHERE id != 'g1'");
  assert.equal(rollbackPendingRuntime(runtimeDir), true);
  const rolledBack = prepareStartupRuntime({ bundledRoot, runtimeDir, dataDir, shellVersion: "0.1.0" });
  assert.equal(rolledBack.source, "bundled");
  assert.equal(rolledBack.version, "0.1.0");
  assert.ok(readRuntimeState(runtimeDir).failedBuilds.includes("0.2.0-2222222"));

  // 3d. Shell compatibility gate: minShellVersion 0.3.0 on shell 0.1.0 requires full installer.
  ghTag = "0.3.0";
  const shellBlocked = await updater.check(true);
  assert.equal(shellBlocked.state, "available");
  assert.equal(shellBlocked.requiresShellUpgrade, true);
  assert.equal(shellBlocked.canApply, false);
  assert.equal(shellBlocked.canApplyFull, false);

  // 3e. Switch channel to Custom CDN / Cloudflare R2 and apply FULL OVERWRITE update cleanly.
  requestedAssets.length = 0;
  const r2Status = await updater.setChannel({ source: "custom", customUrl: `${mockOrigin.url}/r2/stable` });
  assert.equal(r2Status.channel, "custom");
  assert.equal(r2Status.state, "available");
  assert.equal(r2Status.latestVersion, "0.2.1");
  assert.equal(r2Status.canApply, true);
  assert.equal(r2Status.canApplyFull, true);
  assert.equal(readUpdateChannelConfig(join(dataDir, "update.json"), {}, true).source, "custom");

  requestedAssets.length = 0;
  const appliedFull = await updater.apply("full");
  assert.equal(appliedFull.state, "ready");
  assert.equal(appliedFull.appliedMode, "full");
  assert.deepEqual(requestedAssets, [`r2:${v021Pack.manifest.full!.asset}`]);

  const booted021 = prepareStartupRuntime({ bundledRoot, runtimeDir, dataDir, shellVersion: "0.1.0", channel: { source: "custom", customUrl: `${mockOrigin.url}/r2/stable` } });
  // Full-overwrite staging also preserves any pre-existing unmanaged directory sharing the base slot name.
  const fullUnmanagedRt = join(root, "full-unmanaged-rt");
  mkdirSync(join(fullUnmanagedRt, "0.2.1-3333333"), { recursive: true });
  writeFileSync(join(fullUnmanagedRt, "0.2.1-3333333", "keep-full.txt"), "safe");
  const fullSlot = await stageRuntimeUpdate({ mode: "full", manifest: v021Pack.manifest, fullArchive: readFileSync(v021Pack.fullFile), runtimeDir: fullUnmanagedRt, channel: { source: "custom", customUrl: `${mockOrigin.url}/r2/stable` } });
  assert.notEqual(fullSlot.dir, "0.2.1-3333333");
  assert.equal(readFileSync(join(fullUnmanagedRt, "0.2.1-3333333", "keep-full.txt"), "utf8"), "safe");
  assert.equal(booted021.source, "updated");
  assert.equal(booted021.version, "0.2.1");
  assert.equal(readBuildInfoFile(booted021.serverRoot)?.commit, "3333333333333333333333333333333333333333");
  confirmRuntimeHealthy(runtimeDir, { dataDir, compileCacheRoot, activeCacheKey: "0.1.0-0.2.1-3333333" });
  assert.equal(readRuntimeState(runtimeDir).pending, undefined);
  assert.equal(existsSync(join(compileCacheRoot, "0.1.0-0.1.0")), false);
  // Unmanaged folders (even .staging-personal or 1.2.3-personal) MUST never be deleted!
  assert.equal(existsSync(join(runtimeDir, "foreign-unmanaged")), true);
  assert.equal(existsSync(join(runtimeDir, ".staging-personal")), true);
  assert.equal(existsSync(join(compileCacheRoot, "unmanaged-user-folder")), true);
  assert.equal(existsSync(join(compileCacheRoot, "1.2.3-personal")), true);
  // External update.json edit is picked up immediately by setActiveRuntime() after hot-restart.
  writeUpdateChannelConfig(join(dataDir, "update.json"), { source: "github" }, true);
  updater.setActiveRuntime(booted021);
  assert.equal(updater.status().channel, "github");
  writeUpdateChannelConfig(join(dataDir, "update.json"), { source: "custom", customUrl: `${mockOrigin.url}/r2/stable` }, true);
  updater.setActiveRuntime(booted021);
  assert.equal(updater.status().channel, "custom");
  // Player data (SQLite, models.json, third-party worlds) must remain 100% intact across both updates!
  assert.deepEqual(liveDb.prepare("SELECT id, label FROM saves").all().map((r) => ({ ...r })), [{ id: "g1", label: "mistport-save" }]);
  assert.equal(readFileSync(join(dataDir, "models.json"), "utf8"), '{"providers":{}}');
  assert.equal(readFileSync(join(dataDir, "packs", "my-world", "world.json"), "utf8"), '{"title":{"en":"Mine"}}');

  // 3f. Regression P1 #6, #7, #8 & P1 #4/#5:
  // (a) Downgrade refusal: active v0.2.1 checking v0.2.0 must NOT allow full overwrite, and stageRuntimeUpdate rejects downgrades.
  updater.setActiveRuntime(booted021);
  ghTag = "0.2.0";
  const downgradeChk = await updater.setChannel({ source: "github" });
  assert.equal(downgradeChk.state, "up_to_date");
  assert.equal(downgradeChk.canApply, false);
  assert.equal(downgradeChk.canApplyFull, false);
  await assert.rejects(
    stageRuntimeUpdate({ mode: "full", manifest: v020Pack.manifest, fullArchive: readFileSync(v020Pack.fullFile), runtimeDir }),
    /Refusing to downgrade/,
  );

  // (b) Same-version full reinstall crash preserves healthy previous v0.2.1 slot (never falls back to bundled v0.1.0)
  //     AND launchRuntimeWithRollback stops failed candidate handle on navigation/confirm error (zero duplicate servers)!
  await updater.setChannel({ source: "custom", customUrl: `${mockOrigin.url}/r2/stable` });
  const reinstallStaged = await updater.apply("full");
  assert.equal(reinstallStaged.state, "ready");
  assert.ok(readRuntimeState(runtimeDir).staged?.dir.startsWith("0.2.1-3333333-"));
  let starts = 0, stops = 0;
  const recovered = await launchRuntimeWithRollback({
    bundledRoot,
    runtimeDir,
    dataDir,
    shellVersion: "0.1.0",
    compileCacheRoot,
    start: async (act) => {
      starts++;
      return { id: `${starts}:${act.slotDir ?? act.version}`, stop: async () => { stops++; } };
    },
    verifyAndLoad: async (_h, act) => {
      if (act.pending) throw new Error("Simulated renderer navigation failure");
    },
  });
  assert.ok(recovered);
  assert.equal(starts, 2);
  assert.equal(stops, 1, "Failed pending candidate server must be stopped before rollback retry");
  assert.equal(recovered.active.source, "updated");
  assert.equal(recovered.active.version, "0.2.1");
  assert.equal(recovered.active.slotDir, "0.2.1-3333333", "Must roll back to healthy previous v0.2.1 slot, not bundled v0.1.0");

  // (c) confirmRuntimeHealthy write error also stops candidate before rollback retry (zero duplicate servers).
  await updater.check(true);
  await updater.apply("full");
  let cStarts = 0, cStops = 0, confirmCalls = 0;
  const confirmRecovered = await launchRuntimeWithRollback({
    bundledRoot,
    runtimeDir,
    dataDir,
    shellVersion: "0.1.0",
    start: async () => { cStarts++; return { stop: async () => { cStops++; } }; },
    verifyAndLoad: async () => {},
    confirm: (rDir, opts) => {
      confirmCalls++;
      if (confirmCalls === 1) throw new Error("Simulated state.json write failure");
      confirmRuntimeHealthy(rDir, opts);
    },
  });
  assert.ok(confirmRecovered);
  assert.equal(cStarts, 2);
  assert.equal(cStops, 1, "Candidate server must be stopped when confirmRuntimeHealthy throws");

  // (d) Channel switch clears staged update on disk, AND external update.json/env channel change refuses to promote mismatched staged build!
  await updater.check(true);
  assert.equal((await updater.apply("full")).state, "ready");
  assert.equal(readRuntimeState(runtimeDir).staged?.channel, "custom");
  assert.equal(readRuntimeState(runtimeDir).staged?.customUrl, `${mockOrigin.url}/r2/stable`);
  // Simulate external channel switch to github (without calling setChannel): prepareStartupRuntime must NOT promote custom-staged build!
  const skippedExt = prepareStartupRuntime({ bundledRoot, runtimeDir, dataDir, shellVersion: "0.1.0", channel: { source: "github" } });
  assert.equal(skippedExt.slotDir, "0.2.1-3333333");
  assert.equal(skippedExt.pending, false);
  assert.equal(readRuntimeState(runtimeDir).staged, undefined);
  await updater.check(true);
  assert.equal((await updater.apply("full")).state, "ready");
  assert.ok(readRuntimeState(runtimeDir).staged);
  await updater.setChannel({ source: "github" });
  assert.equal(readRuntimeState(runtimeDir).staged, undefined);
  await updater.setChannel({ source: "custom", customUrl: `${mockOrigin.url}/r2/stable` });

  // (e) Regression P1 #3 & P2 #5:
  //     - Deferred load (macOS window closed before loadURL) keeps pending=true without confirming.
  //     - Candidate exiting mid-verification (isAlive=false) rolls back instead of confirming.
  //     - updater.beginTransition() serves "checking" during startup/hot-restart so renderer never stalls on stale "ready".
  await updater.check(true);
  assert.equal((await updater.apply("full")).state, "ready");
  updater.beginTransition();
  assert.equal(updater.status().state, "checking");
  let deferredConfirms = 0;
  const deferredBoot = await launchRuntimeWithRollback({
    bundledRoot,
    runtimeDir,
    dataDir,
    shellVersion: "0.1.0",
    channel: { source: "custom", customUrl: `${mockOrigin.url}/r2/stable` },
    start: async () => ({ alive: true, stop: async () => {} }),
    isAlive: (h) => h.alive,
    verifyAndLoad: async () => false,
    confirm: () => { deferredConfirms++; },
  });
  assert.ok(deferredBoot);
  assert.equal(deferredBoot.confirmed, false);
  assert.equal(deferredBoot.active.pending, true);
  assert.equal(deferredConfirms, 0);
  assert.equal(readRuntimeState(runtimeDir).pending, true);
  // Confirm with mismatched expectedActiveDir must NOT prune a running slot or mutate rolled-back state.
  const staleSlotDir = deferredBoot.active.slotDir!;
  assert.equal(rollbackPendingRuntime(runtimeDir), true);
  assert.equal(existsSync(join(runtimeDir, staleSlotDir)), true);
  confirmRuntimeHealthy(runtimeDir, { dataDir, expectedActiveDir: staleSlotDir });
  assert.equal(existsSync(join(runtimeDir, staleSlotDir)), true, "Mismatched expectedActiveDir must never prune candidate directory");

  // Failed update.json persistence after clearing staged must still clear in-memory "ready" state (no stale restart target).
  const badCfgDir = join(root, "unwritable-cfg-dir");
  mkdirSync(badCfgDir, { recursive: true });
  const badCfgUpdater = makeUpdater({ runtimeDir: join(root, "rt-bad-cfg"), updateConfigFile: badCfgDir });
  await badCfgUpdater.check(true);
  assert.equal((await badCfgUpdater.apply("incremental")).state, "ready");
  await assert.rejects(badCfgUpdater.setChannel({ source: "custom", customUrl: `${mockOrigin.url}/r2/stable` }));
  assert.notEqual(badCfgUpdater.status().state, "ready");
  assert.equal(readRuntimeState(join(root, "rt-bad-cfg")).staged, undefined);

  await updater.check(true);
  assert.equal((await updater.apply("full")).state, "ready");
  let exitStarts = 0, exitStops = 0;
  const exitRecovered = await launchRuntimeWithRollback({
    bundledRoot,
    runtimeDir,
    dataDir,
    shellVersion: "0.1.0",
    channel: { source: "custom", customUrl: `${mockOrigin.url}/r2/stable` },
    start: async (act) => {
      exitStarts++;
      return { alive: true, pending: act.pending, stop: async () => { exitStops++; } };
    },
    isAlive: (h) => h.alive,
    verifyAndLoad: async (h) => {
      if (h.pending) h.alive = false;
      return true;
    },
  });
  assert.ok(exitRecovered);
  assert.equal(exitStarts, 2);
  assert.equal(exitStops, 1);
  assert.equal(exitRecovered.confirmed, true);
  assert.equal(exitRecovered.active.slotDir, "0.2.1-3333333");

  // 4. Desktop Control Server + Web /start & /update integration (Desktop proxy, standalone private, and public mode deny).
  updater.setActiveRuntime(booted021);
  let openedDataDir = 0;
  let restartedCount = 0;
  const ctrl = await createDesktopControlServer(updater, {
    onRestart: () => { restartedCount++; },
    onOpenDataDir: () => { openedDataDir++; },
  });
  clean.add(() => ctrl.close());
  assert.equal((await fetch(`${ctrl.url}/status`)).status, 401);

  const desktopWeb = await startProgramWeb(t, {}, {
    updateEnv: {
      COVEL_SHELL_VERSION: "0.1.0",
      COVEL_RUNTIME_SOURCE: "updated",
      COVEL_DATA_DIR: dataDir,
      COVEL_DESKTOP_CONTROL_URL: ctrl.url,
      COVEL_DESKTOP_CONTROL_TOKEN: ctrl.token,
    },
  });
  const dStart = await desktopWeb.get("/start?language=en");
  assert.equal(dStart.status, 200);
  assert.equal(dStart.body.canCheckUpdates, true);
  assert.equal(dStart.body.build.runtimeSource, "updated");
  assert.equal(dStart.body.build.canOpenDataDir, true);
  assert.equal(dStart.body.build.dataDir, dataDir);
  const dUpd = await desktopWeb.get("/update");
  assert.equal(dUpd.status, 200);
  assert.equal(dUpd.body.channel, "custom");
  assert.equal(dUpd.body.canConfigureChannel, true);
  assert.equal((await desktopWeb.post("/update", { action: "dismiss", version: "0.2.0" })).status, 200);
  assert.equal((await desktopWeb.get("/update")).body.ignoredVersion, "0.2.0");
  assert.equal((await desktopWeb.post("/update", { action: "dismiss", version: "0.2.0@abcdef1" })).status, 200);
  assert.equal((await desktopWeb.get("/update")).body.ignoredVersion, "0.2.0@abcdef1");
  // Malformed dismiss tokens must not overwrite a valid persisted dismissal.
  for (const bad of ["0.2.0@", "0.2.0@abcdef1@extra", "not-semver"]) {
    assert.equal((await desktopWeb.post("/update", { action: "dismiss", version: bad })).status, 200);
    assert.equal((await desktopWeb.get("/update")).body.ignoredVersion, "0.2.0@abcdef1");
  }
  const dOpen = await desktopWeb.post("/update", { action: "open_data_dir" });
  assert.equal(dOpen.status, 200);
  assert.equal(openedDataDir, 1);
  assert.equal((await desktopWeb.post("/update", { action: "restart" })).status, 409);
  assert.equal(restartedCount, 0);

  // Standalone private web mode: GitHub + custom CDN check + slow-vs-fast race isolation + SSRF block + disallow apply/open_data_dir.
  ghTag = "0.3.0";
  let releaseSlowGh!: () => void;
  let holdSlowGh = false;
  const slowGhGate = new Promise<void>((r) => { releaseSlowGh = r; });
  const raceFetch: typeof fetch = async (input, init) => {
    if (holdSlowGh && String(input).includes("/gh/latest")) {
      holdSlowGh = false;
      await slowGhGate;
    }
    return fetch(input, init);
  };
  const standaloneWeb = await startProgramWeb(t, {}, {
    buildInfo: { version: "0.1.0", commit: "abcdef1234567890", repository: "https://github.com/ackness/covel" },
    updateApiUrl: `${mockOrigin.url}/gh/latest`,
    updateFetch: raceFetch,
    updateEnv: {},
    allowHttpCustomUpdate: true,
  });
  holdSlowGh = true;
  const slowGhPromise = standaloneWeb.get("/update");
  await new Promise((r) => setTimeout(r, 25));
  const fastCustom = await standaloneWeb.post("/update", { action: "channel", source: "custom", customUrl: `${mockOrigin.url}/r2/stable` });
  assert.equal(fastCustom.status, 200);
  assert.equal(fastCustom.body.channel, "custom");
  assert.equal(fastCustom.body.latestVersion, "0.2.1");
  releaseSlowGh();
  const slowSettled = await slowGhPromise;
  assert.equal(slowSettled.status, 200);
  assert.equal(slowSettled.body.channel, "custom", "Stale GitHub response must not return mixed channel/version");
  assert.equal(slowSettled.body.latestVersion, "0.2.1");
  assert.equal(slowSettled.body.dataDir, undefined);
  assert.equal((await standaloneWeb.get("/start?language=en")).body.build.dataDir, undefined);
  const backGh = await standaloneWeb.post("/update", { action: "channel", source: "github" });
  assert.equal(backGh.status, 200);
  assert.equal(backGh.body.state, "available");
  assert.equal(backGh.body.latestVersion, "0.3.0");
  assert.equal(backGh.body.canApply, false);
  assert.equal((await standaloneWeb.post("/update", { action: "apply", mode: "incremental" })).status, 403);
  assert.equal((await standaloneWeb.post("/update", { action: "open_data_dir" })).status, 403);

  // Standalone strict SSRF check (allowHttpCustomUpdate omitted) rejects loopback/private custom URLs.
  const strictWeb = await startProgramWeb(t, {}, { updateEnv: { COVEL_NO_UPDATE_CHECK: "1" } });
  assert.equal((await strictWeb.post("/update", { action: "channel", source: "custom", customUrl: "https://127.0.0.1/r2" })).status, 400);
  assert.equal((await strictWeb.post("/update", { action: "channel", source: "custom", customUrl: "http://updates.covel.cc/r2" })).status, 400);

  // Public mode hides dataDir/canCheckUpdates and forbids /update.
  const pubVisitors = await createPublicVisitors({ publicBuild: { commit: "deadbeef1234567" } });
  const pubWeb = await startWeb(clean, { public: pubVisitors });
  const pStart = await pubWeb.get("/start?language=en");
  assert.equal(pStart.status, 200);
  assert.equal(pStart.body.build.commit, "deadbeef1234567");
  assert.equal(pStart.body.build.dataDir, undefined);
  assert.equal(pStart.body.canCheckUpdates, undefined);
  assert.equal((await pubWeb.get("/update?notes")).status, 403);
  assert.equal((await pubWeb.get("/update")).status, 403);
  assert.equal((await pubWeb.post("/update", { action: "check" })).status, 403);
});

test("Release notes validate translations, bound history and isolate channel failures", async () => {
  const item = { category: "features", area: { en: "Studio" }, summary: { en: "Create", zh: "创建" }, details: [{ en: "Themes" }] };
  const releases = Array.from({ length: 45 }, (_, i) => ({ version: "0.1." + i, items: [item] }));
  const data = changelog.parse({ schema: 1, releases });
  assert.throws(() => changelog.parse({ ...data, releases: [releases[0], releases[0]] }));
  const view = selectNotes(data.releases, "0.1.1", "0.1.43", "zh-CN");
  assert.equal(view.total, 42);
  assert.equal(view.versions.length, 40);
  assert.equal(view.versions.at(-1), "0.1.4");
  assert.equal(view.items[0]?.summary, "创建");
  assert.deepEqual(view.items[0]?.details, ["Themes"]);
  assert.equal(selectNotes(data.releases, "0.1.1", "0.1.1", "ja").items[0]?.summary, "Create");

  const pkgVersion = (JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as { version: string }).version;
  const offlineSvc = createUpdateService({
    build: { version: pkgVersion, repository: "https://github.com/ackness/covel" }, env: {},
    getFetch: () => (() => { throw new Error("unexpected fetch"); }) as unknown as typeof fetch,
  });
  const bundledNotes = await offlineSvc.notes("ru");
  assert.equal(bundledNotes.versions[0], pkgVersion);
  assert.ok(bundledNotes.items.length >= 1);

  const urls: string[] = [];
  let asset: () => Response | Promise<Response> = () => Response.json(data);
  const service = createUpdateService({
    build: { version: "0.1.0", repository: "https://github.com/ackness/covel" }, env: {},
    getFetch: () => (async (input, init) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/latest")) return Response.json({ tag_name: "v0.1.3" });
      assert.equal(init?.redirect, "manual");
      assert.ok(init?.signal);
      if (url.endsWith("manifest.json")) return Response.json({ version: "0.1.3" });
      if (url.endsWith("?per_page=40")) return Response.json([
        { tag_name: "v0.1.3", body: "## fixes\n### Studio\n- Save offline (#42)" },
        { tag_name: "v0.1.2", draft: true, body: "## features\n- Hidden" },
      ]);
      return asset();
    }) as typeof fetch,
  });
  assert.equal(urls.length, 0);
  await service.getStatus();
  assert.equal((await service.notes("ru")).total, 3);
  assert.equal(urls.at(-1), "https://github.com/ackness/covel/releases/latest/download/covel-changelog.json");
  asset = () => new Response(null, { status: 404 });
  assert.deepEqual((await service.notes("ja")).items, [
    { category: "fixes", area: "Studio", summary: "Save offline", version: "0.1.3", details: [], pr: 42 },
  ]);
  assert.equal(urls.at(-1), "https://api.github.com/repos/ackness/covel/releases?per_page=40");
  await service.runAction({ action: "channel", source: "custom", customUrl: "https://cdn.example.org/stable" });
  asset = () => Response.json(data);
  assert.equal((await service.notes("zh")).total, 3);
  assert.equal(urls.at(-1), "https://cdn.example.org/stable/covel-changelog.json");
  for (const bad of [Response.redirect("https://127.0.0.1"), Response.redirect("http://cdn.example.org"),
    Response.json(data, { headers: { "content-length": "300000" } }), new Response(" ".repeat(300000) + JSON.stringify(data))]) {
    const before: number = urls.length;
    asset = () => bad;
    assert.equal((await service.notes("en")).total, 0);
    assert.equal(urls.length, before + 1);
    assert.equal((await service.getStatus()).state, "available");
  }
  const pending = Promise.withResolvers<Response>();
  asset = () => pending.promise;
  const old = service.notes("en");
  await service.runAction({ action: "channel", source: "github" });
  pending.resolve(Response.json(data));
  assert.equal((await old).total, 0);
  asset = () => Response.redirect("https://cdn.example.org/untrusted");
  assert.equal((await service.notes("en")).total, 0);

  // Same SemVer with a different commit must return empty notes rather than mislabeling old bundled notes as the new build.
  const sameVerSvc = createUpdateService({
    build: { version: "0.1.0", commit: "1111111", repository: "https://github.com/ackness/covel" },
    env: { COVEL_UPDATE_SOURCE: "custom", COVEL_UPDATE_URL: "https://cdn.example.org/stable" },
    getFetch: () => (async () => Response.json({ version: "0.1.0", commit: "2222222" })) as typeof fetch,
  });
  assert.equal((await sameVerSvc.getStatus()).state, "available");
  assert.deepEqual(await sameVerSvc.notes("en"), { total: 0, versions: [], items: [] });
});
});
