import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildSite } from "../site/build.ts";
import { createPreviewServer } from "../site/serve.ts";
import { cleanup } from "./cleanup.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

test("site builds bilingual showcase homepage and /docs/ (zh) + /docs/en/ (en), rewrites links, validates anchors, and type-checks", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-site-"));
  clean.dir(root);

  const outDir = join(root, "out");
  const result = await buildSite({ repoRoot: REPO_ROOT, outDir, base: "/covel/" });
  for (const p of [
    "index.html",
    "zh/index.html",
    "docs/index.html",
    "docs/start/quickstart.html",
    "docs/start/gameplay.html",
    "docs/mechanics/state-and-plot.html",
    "docs/mechanics/checks-and-combat.html",
    "docs/mechanics/world-systems.html",
    "docs/mechanics/stage-and-media.html",
    "docs/mechanics/agents-and-actors.html",
    "docs/authors.html",
    "docs/plugins.html",
    "docs/themes.html",
    "docs/packs.html",
    "docs/reference/plugins.html",
    "docs/reference/cli-and-models.html",
    "docs/deployment.html",
    "docs/updates.html",
    "docs/en/index.html",
    "docs/en/start/quickstart.html",
    "docs/en/start/gameplay.html",
    "docs/en/mechanics/state-and-plot.html",
    "docs/en/mechanics/checks-and-combat.html",
    "docs/en/mechanics/world-systems.html",
    "docs/en/mechanics/stage-and-media.html",
    "docs/en/mechanics/agents-and-actors.html",
    "docs/en/authors.html",
    "docs/en/plugins.html",
    "docs/en/themes.html",
    "docs/en/packs.html",
    "docs/en/reference/plugins.html",
    "docs/en/reference/cli-and-models.html",
    "docs/en/deployment.html",
    "docs/en/updates.html",
  ]) {
    assert.ok(result.pages.includes(p), `expected built page ${p}`);
  }
  for (const f of [
    "index.html",
    "zh/index.html",
    "docs/index.html",
    "docs/en/index.html",
    "docs/authors.html",
    "docs/en/authors.html",
    "style.css",
    "home.css",
    "theme.js",
    "home.js",
    "icon.png",
    "fonts/geist-latin-wght-normal.woff2",
    "fonts/LICENSE-Geist.txt",
    "fonts/LICENSE-Newsreader.txt",
    "worlds/mistport/cover.webp",
    "docs/images/home.jpg",
  ]) {
    assert.ok(existsSync(join(outDir, f)), `expected built asset ${f}`);
  }

  // Showcase homepages (en at /, zh at /zh/)
  const enSiteHome = readFileSync(join(outDir, "index.html"), "utf8");
  for (const pat of [
    /<html lang="en"/,
    /href="\/covel\/zh\/"/,
    /href="\/covel\/docs\/en\/"/,
    /href="\/covel\/docs\/en\/authors\.html"/,
    /src="\/covel\/worlds\/mistport\/cover\.webp"/,
    /Mistport: Quiet Fog/,
    /Haruka Academy: Sea Breeze Festival/,
  ]) {
    assert.match(enSiteHome, pat);
  }
  const zhSiteHome = readFileSync(join(outDir, "zh/index.html"), "utf8");
  for (const pat of [
    /<html lang="zh-CN"/,
    /href="\/covel\/"/,
    /href="\/covel\/docs\/"/,
    /href="\/covel\/docs\/authors\.html"/,
    /雾港：雾静之时/,
    /遥风学园：海风文化祭/,
  ]) {
    assert.match(zhSiteHome, pat);
  }

  // Docs site contract matching ExternalLinks.tsx (/docs/ for zh, /docs/en/ for en)
  const zhDocsHome = readFileSync(join(outDir, "docs/index.html"), "utf8");
  for (const pat of [
    /<html lang="zh-CN"/,
    /href="\/covel\/docs\/en\/"/,
    /href="\/covel\/zh\/"/,
    /<p class="nav-group">快速开始<\/p>/,
    /<p class="nav-group">游戏机制<\/p>/,
    /<p class="nav-group">创作与扩展<\/p>/,
    /<p class="nav-group">参考手册<\/p>/,
    /<p class="nav-group">部署与发布<\/p>/,
    /href="\/covel\/docs\/start\/quickstart\.html"/,
    /href="\/covel\/docs\/mechanics\/state-and-plot\.html"/,
    /href="\/covel\/docs\/authors\.html"/,
    /href="\/covel\/docs\/plugins\.html"/,
    /href="\/covel\/docs\/themes\.html"/,
    /href="\/covel\/docs\/packs\.html"/,
    /href="\/covel\/docs\/reference\/plugins\.html"/,
    /href="\/covel\/docs\/deployment\.html"/,
    /href="\/covel\/docs\/updates\.html"/,
  ]) {
    assert.match(zhDocsHome, pat);
  }
  const enDocsHome = readFileSync(join(outDir, "docs/en/index.html"), "utf8");
  for (const pat of [
    /<html lang="en"/,
    /href="\/covel\/docs\/"/,
    /href="\/covel\/"/,
    /<p class="nav-group">Getting started<\/p>/,
    /<p class="nav-group">Game mechanics<\/p>/,
    /<p class="nav-group">Authoring &amp; packs<\/p>/,
    /<p class="nav-group">Reference<\/p>/,
    /<p class="nav-group">Operations<\/p>/,
    /href="\/covel\/docs\/en\/authors\.html"/,
    /href="\/covel\/docs\/en\/plugins\.html"/,
    /href="\/covel\/docs\/en\/themes\.html"/,
    /https:\/\/github\.com\/ackness\/covel\/tree\/main\/templates\/world/,
  ]) {
    assert.match(enDocsHome, pat);
  }
  const enAuthors = readFileSync(join(outDir, "docs/en/authors.html"), "utf8");
  assert.match(enAuthors, /<table>/);
  assert.match(enAuthors, /href="\/covel\/docs\/en\/themes\.html"/);
  assert.match(enAuthors, /href="\/covel\/docs\/authors\.html"/);
  const enPlugins = readFileSync(join(outDir, "docs/en/plugins.html"), "utf8");
  assert.match(enPlugins, /https:\/\/github\.com\/ackness\/covel\/blob\/main\/templates\/plugin\/index\.ts/);
  assert.match(enPlugins, /href="\/covel\/docs\/plugins\.html"/);
  const zhAuthors = readFileSync(join(outDir, "docs/authors.html"), "utf8");
  assert.match(zhAuthors, /<html lang="zh-CN"/);
  assert.match(zhAuthors, /href="\/covel\/docs\/themes\.html"/);
  assert.match(zhAuthors, /href="\/covel\/docs\/en\/authors\.html"/);

  // Broken links, missing cross/same-page anchors, percent-encoded CJK anchors, and malformed percent escapes.
  const fakeRepo = join(root, "fake-repo");
  await mkdir(join(fakeRepo, "docs"), { recursive: true });
  await writeFile(join(fakeRepo, "README.md"), "# Test\n\nSee [missing](docs/nope.md), [bad anchor](docs/guide.md#missing), and [self](#no-such-heading).\n");
  await writeFile(join(fakeRepo, "docs/guide.md"), "# Guide\n\n## Intro\n\nJump to [intro](#intro) or [empty](#).\n");
  await assert.rejects(buildSite({ repoRoot: fakeRepo, checkOnly: true }), /broken link "docs\/nope\.md"[\s\S]*missing anchor "#missing"[\s\S]*missing anchor "#no-such-heading"/);

  const encRepo = join(root, "enc-repo");
  await mkdir(join(encRepo, "docs"), { recursive: true });
  await writeFile(join(encRepo, "README.md"), "# Guide\n\n## \u7b80\u4ecb\n\nJump to [intro](#%E7%AE%80%E4%BB%8B).\n");
  const encOut = join(root, "enc-out");
  assert.deepEqual((await buildSite({ repoRoot: encRepo, outDir: encOut })).pages, ["docs/en/index.html"]);
  assert.ok((await readFile(join(encOut, "docs/en/index.html"), "utf8")).includes('href="#%E7%AE%80%E4%BB%8B"'));

  await writeFile(join(encRepo, "README.md"), "# Guide\n\nBad [link](#%E0%A4%A).\n");
  await assert.rejects(buildSite({ repoRoot: encRepo, checkOnly: true }), /missing anchor "#%E0%A4%A"/);

  const tsc = spawnSync(process.execPath, [resolve(REPO_ROOT, "node_modules/typescript/bin/tsc"), "-p", resolve(REPO_ROOT, "site")], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(tsc.status, 0, tsc.stderr || tsc.stdout);
});

test("buildSite protects non-site/fake-marker/source directories and preview server handles 400/404/500 and woff2 cleanly", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-site-safe-"));
  clean.dir(root);

  const userDir = join(root, "user-files");
  await mkdir(userDir, { recursive: true });
  await writeFile(join(userDir, "important.txt"), "DO_NOT_DELETE\n");
  assert.ok((await buildSite({ repoRoot: REPO_ROOT, outDir: userDir, checkOnly: true })).pages.length >= 10);
  assert.equal(readFileSync(join(userDir, "important.txt"), "utf8"), "DO_NOT_DELETE\n");
  await assert.rejects(buildSite({ repoRoot: REPO_ROOT, outDir: userDir }), /Refusing to delete non-site/);
  assert.equal(readFileSync(join(userDir, "important.txt"), "utf8"), "DO_NOT_DELETE\n");

  const validSrc = join(root, "real-marker-src");
  await writeFile(validSrc, "covel-docs-site\n");
  for (const kind of ["dir", "symlink", "content"] as const) {
    const dir = join(root, `fake-${kind}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "sentinel.txt"), `KEEP_${kind}\n`);
    if (kind === "dir") await mkdir(join(dir, ".covel-site"), { recursive: true });
    else if (kind === "symlink") await symlink(validSrc, join(dir, ".covel-site"));
    else await writeFile(join(dir, ".covel-site"), "not-covel\n");
    await assert.rejects(buildSite({ repoRoot: REPO_ROOT, outDir: dir }), /Refusing to delete non-site/);
    assert.equal(readFileSync(join(dir, "sentinel.txt"), "utf8"), `KEEP_${kind}\n`);
  }

  for (const dir of [REPO_ROOT, join(REPO_ROOT, "docs"), join(REPO_ROOT, "site")]) {
    await assert.rejects(buildSite({ repoRoot: REPO_ROOT, outDir: dir }), /protected source directory/);
  }

  const distDir = join(root, "dist");
  await buildSite({ repoRoot: REPO_ROOT, outDir: distDir });
  assert.ok(existsSync(join(distDir, ".covel-site")));
  await buildSite({ repoRoot: REPO_ROOT, outDir: distDir });
  assert.ok(existsSync(join(distDir, "index.html")));

  // Preview server error handling (400 malformed URI, 404 ENOENT, 500 EIO, 200 OK, woff2 MIME).
  const srvRoot = join(root, "srv");
  await mkdir(srvRoot, { recursive: true });
  await writeFile(join(srvRoot, "index.html"), "<h1>OK</h1>");
  await writeFile(join(srvRoot, "font.woff2"), "wOF2");
  await writeFile(join(srvRoot, "vanish.html"), "<p>bye</p>");
  await writeFile(join(srvRoot, "boom.html"), "<p>boom</p>");
  const server = createPreviewServer(srvRoot, {
    async readFile(path) {
      if (path.endsWith("vanish.html")) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      if (path.endsWith("boom.html")) throw Object.assign(new Error("disk io"), { code: "EIO" });
      return readFile(path);
    },
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  clean.add(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400);
  assert.equal((await fetch(`${base}/vanish.html`)).status, 404);
  assert.equal((await fetch(`${base}/boom.html`)).status, 500);
  const ok = await fetch(`${base}/`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /<h1>OK<\/h1>/);
  const font = await fetch(`${base}/font.woff2`);
  assert.equal(font.status, 200);
  assert.equal(font.headers.get("content-type"), "font/woff2");
});
