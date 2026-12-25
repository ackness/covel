import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildSite } from "../site/build.ts";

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

test("documentation site rejects broken links and missing anchors", async (t) => {
  const fakeRepo = await mkdtemp(join(tmpdir(), "covel-site-bad-"));
  t.after(() => rm(fakeRepo, { recursive: true, force: true }));
  await mkdir(join(fakeRepo, "docs"), { recursive: true });
  await writeFile(join(fakeRepo, "README.md"), "# Test\n\nSee [missing](docs/nope.md) and [bad anchor](docs/guide.md#missing).\n");
  await writeFile(join(fakeRepo, "docs/guide.md"), "# Guide\n\n## Intro\n");

  await assert.rejects(
    buildSite({ repoRoot: fakeRepo, checkOnly: true }),
    /broken link "docs\/nope\.md"[\s\S]*missing anchor "#missing"/,
  );
});

test("documentation site package type-checks cleanly", () => {
  const tsc = spawnSync(process.execPath, [resolve(REPO_ROOT, "node_modules/typescript/bin/tsc"), "-p", resolve(REPO_ROOT, "site")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(tsc.status, 0, tsc.stderr || tsc.stdout);
});
