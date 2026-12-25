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

test("documentation site builds en/zh pages, rewrites links, validates anchors, and type-checks", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-site-"));
  clean.dir(root);

  const outDir = join(root, "out");
  const result = await buildSite({ repoRoot: REPO_ROOT, outDir, base: "/covel/" });
  for (const p of ["docs/authors.html", "docs/themes.html", "index.html", "zh/index.html"]) assert.ok(result.pages.includes(p));
  for (const f of ["index.html", "zh/index.html", "docs/authors.html", "docs/themes.html", "style.css", "theme.js", "icon.png"]) assert.ok(existsSync(join(outDir, f)));

  const enHome = readFileSync(join(outDir, "index.html"), "utf8");
  for (const pat of [/<html lang="en"/, /href="\/covel\/zh\/"/, /href="\/covel\/docs\/authors\.html"/, /href="\/covel\/docs\/themes\.html"/, /https:\/\/github\.com\/ackness\/covel\/tree\/next\/templates\/world/]) {
    assert.match(enHome, pat);
  }
  const zhHome = readFileSync(join(outDir, "zh/index.html"), "utf8");
  assert.match(zhHome, /<html lang="zh-CN"/);
  assert.match(zhHome, /href="\/covel\/docs\/authors\.html"/);
  const authors = readFileSync(join(outDir, "docs/authors.html"), "utf8");
  assert.match(authors, /<table>/);
  assert.match(authors, /href="\/covel\/docs\/themes\.html"/);
  assert.match(authors, /https:\/\/github\.com\/ackness\/covel\/blob\/next\/templates\/plugin\/index\.ts/);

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
  assert.deepEqual((await buildSite({ repoRoot: encRepo, outDir: encOut })).pages, ["index.html"]);
  assert.ok((await readFile(join(encOut, "index.html"), "utf8")).includes('href="#%E7%AE%80%E4%BB%8B"'));

  await writeFile(join(encRepo, "README.md"), "# Guide\n\nBad [link](#%E0%A4%A).\n");
  await assert.rejects(buildSite({ repoRoot: encRepo, checkOnly: true }), /missing anchor "#%E0%A4%A"/);

  const tsc = spawnSync(process.execPath, [resolve(REPO_ROOT, "node_modules/typescript/bin/tsc"), "-p", resolve(REPO_ROOT, "site")], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(tsc.status, 0, tsc.stderr || tsc.stdout);
});

test("buildSite protects non-site/fake-marker/source directories and preview server handles 400/404/500 cleanly", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-site-safe-"));
  clean.dir(root);

  const userDir = join(root, "user-files");
  await mkdir(userDir, { recursive: true });
  await writeFile(join(userDir, "important.txt"), "DO_NOT_DELETE\n");
  assert.ok((await buildSite({ repoRoot: REPO_ROOT, outDir: userDir, checkOnly: true })).pages.length >= 4);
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

  // Preview server error handling (400 malformed URI, 404 ENOENT, 500 EIO, 200 OK).
  const srvRoot = join(root, "srv");
  await mkdir(srvRoot, { recursive: true });
  await writeFile(join(srvRoot, "index.html"), "<h1>OK</h1>");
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
});
