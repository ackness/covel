import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildSite } from "../site/build.ts";
import { createPreviewServer } from "../site/serve.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

test("documentation site builds en and zh pages with valid rewritten links", async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), "covel-site-test-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));

  const result = await buildSite({ repoRoot: REPO_ROOT, outDir, base: "/covel/" });
  for (const expected of ["docs/authors.html", "docs/themes.html", "index.html", "zh/index.html"]) {
    assert.ok(result.pages.includes(expected), `missing expected page ${expected}`);
  }

  for (const file of ["index.html", "zh/index.html", "docs/authors.html", "docs/themes.html", "style.css", "theme.js", "icon.png"]) {
    assert.ok(existsSync(join(outDir, file)), `missing built file ${file}`);
  }

  const enHome = readFileSync(join(outDir, "index.html"), "utf8");
  assert.match(enHome, /<html lang="en"/);
  assert.match(enHome, /href="\/covel\/zh\/"/);
  assert.match(enHome, /href="\/covel\/docs\/authors\.html"/);
  assert.match(enHome, /href="\/covel\/docs\/themes\.html"/);
  assert.match(enHome, /https:\/\/github\.com\/ackness\/covel\/tree\/next\/templates\/world/);

  const zhHome = readFileSync(join(outDir, "zh/index.html"), "utf8");
  assert.match(zhHome, /<html lang="zh-CN"/);
  assert.match(zhHome, /href="\/covel\/docs\/authors\.html"/);

  const authors = readFileSync(join(outDir, "docs/authors.html"), "utf8");
  assert.match(authors, /<table>/);
  assert.match(authors, /href="\/covel\/docs\/themes\.html"/);
  assert.match(authors, /https:\/\/github\.com\/ackness\/covel\/blob\/next\/templates\/plugin\/index\.ts/);
});

test("documentation site rejects broken links, missing cross-page anchors, and missing same-page anchors", async (t) => {
  const fakeRepo = await mkdtemp(join(tmpdir(), "covel-site-bad-"));
  t.after(() => rm(fakeRepo, { recursive: true, force: true }));
  await mkdir(join(fakeRepo, "docs"), { recursive: true });
  await writeFile(fakeRepo + "/README.md", "# Test\n\nSee [missing](docs/nope.md), [bad anchor](docs/guide.md#missing), and [self](#no-such-heading).\n");
  await writeFile(join(fakeRepo, "docs/guide.md"), "# Guide\n\n## Intro\n\nJump to [intro](#intro) or [empty](#).\n");

  await assert.rejects(
    buildSite({ repoRoot: fakeRepo, checkOnly: true }),
    /broken link "docs\/nope\.md"[\s\S]*missing anchor "#missing"[\s\S]*missing anchor "#no-such-heading"/,
  );
});

test("buildSite checkOnly never touches --out, normal build refuses non-site/source dirs, and rebuilds owned output cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-site-safe-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Existing directory with unrelated user file must stay untouched under both checkOnly --out AND normal build!
  const userDir = join(root, "user-files");
  await mkdir(userDir, { recursive: true });
  await writeFile(join(userDir, "important.txt"), "DO_NOT_DELETE\n");

  const checked = await buildSite({ repoRoot: REPO_ROOT, outDir: userDir, checkOnly: true });
  assert.ok(checked.pages.length >= 4);
  assert.equal(readFileSync(join(userDir, "important.txt"), "utf8"), "DO_NOT_DELETE\n");

  await assert.rejects(buildSite({ repoRoot: REPO_ROOT, outDir: userDir }), /Refusing to delete non-site/);
  assert.equal(readFileSync(join(userDir, "important.txt"), "utf8"), "DO_NOT_DELETE\n");

  // Protected source directories (repoRoot, docs/, site/) are refused even if empty/marked.
  await assert.rejects(buildSite({ repoRoot: REPO_ROOT, outDir: REPO_ROOT }), /protected source directory/);
  await assert.rejects(buildSite({ repoRoot: REPO_ROOT, outDir: join(REPO_ROOT, "docs") }), /protected source directory/);
  await assert.rejects(buildSite({ repoRoot: REPO_ROOT, outDir: join(REPO_ROOT, "site") }), /protected source directory/);

  // Rebuilding into a previously built output dir succeeds cleanly.
  const distDir = join(root, "dist");
  await buildSite({ repoRoot: REPO_ROOT, outDir: distDir });
  assert.ok(existsSync(join(distDir, ".covel-site")));
  await buildSite({ repoRoot: REPO_ROOT, outDir: distDir });
  assert.ok(existsSync(join(distDir, "index.html")));
});

test("preview server handles malformed URIs (400), disappearing files (404), and read errors (500) without crashing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-site-srv-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "index.html"), "<h1>OK</h1>");
  await writeFile(join(root, "vanish.html"), "<p>bye</p>");
  await writeFile(join(root, "boom.html"), "<p>boom</p>");

  const server = createPreviewServer(root, {
    async readFile(path) {
      if (path.endsWith("vanish.html")) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      if (path.endsWith("boom.html")) throw Object.assign(new Error("disk io"), { code: "EIO" });
      return readFile(path);
    },
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400);
  assert.equal((await fetch(`${base}/vanish.html`)).status, 404);
  assert.equal((await fetch(`${base}/boom.html`)).status, 500);
  const ok = await fetch(`${base}/`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /<h1>OK<\/h1>/);
});

test("documentation site package type-checks cleanly", () => {
  const tsc = spawnSync(process.execPath, [resolve(REPO_ROOT, "node_modules/typescript/bin/tsc"), "-p", resolve(REPO_ROOT, "site")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(tsc.status, 0, tsc.stderr || tsc.stdout);
});
