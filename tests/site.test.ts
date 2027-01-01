import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { buildSite } from "../site/build.ts";
import { RELEASES_URL, renderHomePage } from "../site/home.ts";
import { createPreviewServer } from "../site/serve.ts";
import { cleanup } from "./cleanup.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

test("site builds bilingual showcase homepage and /docs/ (zh) + /docs/en/ (en), rewrites links, validates anchors, and shows the current plugin template", async (t) => {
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

  const template = (await readFile(join(REPO_ROOT, "templates/plugin/index.ts"), "utf8")).trim();
  for (const file of ["README.md", "README.zh-CN.md", "docs/plugins.md", "docs/zh/plugins.md"]) {
    const source = await readFile(join(REPO_ROOT, file), "utf8");
    assert.ok(source.includes(template), `${file} must match the plugin template`);
  }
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

test("site/home.js resolves all 5 real release artifacts (excluding portable from win-installer) and preserves clickable fallback links", async () => {
  type FakeEl = {
    tagName: string; className: string; href: string; rel: string; target: string; textContent: string;
    dataset: Record<string, string>; attrs: Record<string, string>; children: FakeEl[];
    getAttribute(name: string): string | null; setAttribute(name: string, value: string): void;
    querySelector(selector: string): FakeEl | null; replaceChildren(...nodes: FakeEl[]): void;
  };
  const makeEl = (tag: string): FakeEl => {
    const el: FakeEl = {
      tagName: tag.toUpperCase(), className: "", href: "", rel: "", target: "", textContent: "",
      dataset: {}, attrs: {}, children: [],
      getAttribute: (name) => (name === "href" ? (el.href || el.attrs.href || null) : (el.attrs[name] ?? null)),
      setAttribute: (name, value) => { el.attrs[name] = value; if (name === "href") el.href = value; },
      querySelector: (sel) => (sel === "a[href]" ? (el.children.find((c) => c.tagName === "A" && Boolean(c.getAttribute("href"))) ?? null) : null),
      replaceChildren: (...nodes) => { el.children = nodes; },
    };
    return el;
  };

  const homeHtml = renderHomePage({ base: "/", locale: "en", version: "0.1.0-rc1", worlds: [] });
  const dlJson = /<script type="application\/json" id="downloads-data">([\s\S]*?)<\/script>/.exec(homeHtml)?.[1];
  assert.ok(dlJson);
  const cfg = JSON.parse(dlJson) as { downloadAction: string; notPublished: string; pre01Notice: string; errorStatus: string };
  const slotKeys = ["mac-installer", "mac-archive", "win-installer", "win-archive", "win-portable"] as const;
  for (const key of slotKeys) assert.match(homeHtml, new RegExp(`data-dl-slot="${key}"[^>]*>\\s*<a class="dl-action"[^>]*href="${RELEASES_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.doesNotMatch(readFileSync(join(REPO_ROOT, "site/home.css"), "utf8"), /\.dl-pending\b/);

  const homeJs = readFileSync(join(REPO_ROOT, "site/home.js"), "utf8");
  const runDownloads = async (fetchImpl: () => Promise<{ ok: boolean; status?: number; json: () => Promise<unknown> }>) => {
    const statusEl = makeEl("p"), dataEl = makeEl("script");
    dataEl.textContent = dlJson;
    const slots = new Map<string, FakeEl>(slotKeys.map((key) => {
      const slot = makeEl("div"), link = makeEl("a");
      slot.setAttribute("data-dl-slot", key);
      Object.assign(link, { className: "dl-action", href: RELEASES_URL, target: "_blank", rel: "noopener noreferrer", textContent: cfg.notPublished });
      if (key === "mac-installer" || key === "win-installer") link.dataset.primary = "true";
      slot.replaceChildren(link);
      return [key, slot] as const;
    }));
    let finish!: () => void;
    const done = new Promise<void>((r) => { finish = r; });
    const doc = {
      documentElement: { dataset: { page: "home" } },
      getElementById: (id: string) => (id === "downloads-data" ? dataEl : null),
      querySelector: (sel: string) => (sel === "[data-dl-status]" ? statusEl : slots.get(/^\[data-dl-slot="([^"]+)"\]$/.exec(sel)?.[1] ?? "") ?? null),
      querySelectorAll: (sel: string) => (sel === "[data-dl-slot]" ? [...slots.values()] : []),
      createElement: makeEl,
    };
    runInNewContext(homeJs, {
      document: doc,
      window: { matchMedia: () => ({ matches: true }), addEventListener: () => {}, setTimeout: () => 1, clearTimeout: () => { finish(); } },
      fetch: fetchImpl, AbortController, URL,
    });
    await done;
    return { statusText: statusEl.textContent, slots };
  };
  const assertReleaseLinks = (slots: Map<string, FakeEl>, keys: readonly string[]) => {
    for (const key of keys) {
      const child = slots.get(key)!.children[0]!;
      assert.equal(child.tagName, "A", `${key} keeps clickable <a>`);
      assert.equal(child.href, RELEASES_URL);
    }
  };

  // 1. All 5 real release artifacts with portable listed BEFORE installer (matching GitHub's lexicographic order).
  const dlBase = "https://github.com/ackness/covel/releases/download/v0.1.0-rc1";
  const allAssets = [
    "Covel-electron-0.1.0-rc1-mac-arm64.dmg",
    "Covel-electron-0.1.0-rc1-mac-arm64.zip",
    "Covel-electron-0.1.0-rc1-win-x64-portable.exe",
    "Covel-electron-0.1.0-rc1-win-x64.exe",
    "Covel-electron-0.1.0-rc1-win-x64.zip",
  ].map((name) => ({ name, browser_download_url: `${dlBase}/${name}` }));
  const full = await runDownloads(async () => ({
    ok: true, json: async () => [{ tag_name: "v0.1.0-rc1", draft: false, published_at: "2026-12-28T10:00:00Z", assets: allAssets }],
  }));
  assert.match(full.statusText, /v0\.1\.0-rc1.*2026-12-28/);
  const expected: Record<(typeof slotKeys)[number], string> = {
    "mac-installer": `${dlBase}/Covel-electron-0.1.0-rc1-mac-arm64.dmg`,
    "mac-archive": `${dlBase}/Covel-electron-0.1.0-rc1-mac-arm64.zip`,
    "win-installer": `${dlBase}/Covel-electron-0.1.0-rc1-win-x64.exe`,
    "win-archive": `${dlBase}/Covel-electron-0.1.0-rc1-win-x64.zip`,
    "win-portable": `${dlBase}/Covel-electron-0.1.0-rc1-win-x64-portable.exe`,
  };
  for (const key of slotKeys) {
    const child = full.slots.get(key)!.children[0]!;
    assert.deepEqual([child.tagName, child.href, child.textContent, child.dataset.primary], [
      "A", expected[key], cfg.downloadAction, key === "mac-installer" || key === "win-installer" ? "true" : undefined,
    ]);
  }
  const setupRes = await runDownloads(async () => ({
    ok: true, json: async () => [{
      tag_name: "v0.1.0", draft: false, published_at: "2026-12-29T00:00:00Z",
      assets: [
        { name: "Covel-Setup-0.1.0-portable.exe", browser_download_url: `${dlBase}/Covel-Setup-0.1.0-portable.exe` },
        { name: "Covel-Setup-0.1.0.exe", browser_download_url: `${dlBase}/Covel-Setup-0.1.0.exe` },
      ],
    }],
  }));
  assert.equal(setupRes.slots.get("win-installer")!.children[0]!.href, `${dlBase}/Covel-Setup-0.1.0.exe`);
  assert.equal(setupRes.slots.get("win-portable")!.children[0]!.href, `${dlBase}/Covel-Setup-0.1.0-portable.exe`);

  // 2. Missing assets, pre-0.1 release, and API errors keep clickable <a> links (no dead <span>).
  const partial = await runDownloads(async () => ({
    ok: true, json: async () => [{ tag_name: "v0.1.0-rc1", draft: false, published_at: "2026-12-28T10:00:00Z", assets: [allAssets[0]!, allAssets[2]!] }],
  }));
  assert.equal(partial.slots.get("mac-installer")!.children[0]!.href, expected["mac-installer"]);
  assert.equal(partial.slots.get("win-portable")!.children[0]!.href, expected["win-portable"]);
  assertReleaseLinks(partial.slots, ["mac-archive", "win-installer", "win-archive"]);

  const pre01 = await runDownloads(async () => ({
    ok: true, json: async () => [{ tag_name: "v0.0.59", draft: false, published_at: "2026-10-01T00:00:00Z", assets: allAssets }],
  }));
  assert.equal(pre01.statusText, cfg.pre01Notice);
  assertReleaseLinks(pre01.slots, slotKeys);

  for (const failFetch of [
    async () => ({ ok: false, status: 403, json: async () => ({ message: "rate limit" }) }),
    async () => { throw new Error("network down"); },
  ]) {
    const errRes = await runDownloads(failFetch);
    assert.equal(errRes.statusText, cfg.errorStatus);
    assertReleaseLinks(errRes.slots, slotKeys);
  }

  // 3. Rotating hero headings/descriptions sync aria-hidden and pause auto-rotation while focus is inside .showcase-wrap.
  assert.match(homeHtml, /class="mode-word" data-visual="stage" data-active="true" aria-hidden="false"/);
  assert.match(homeHtml, /class="mode-word" data-visual="tabletop" data-active="false" aria-hidden="true"/);
  assert.match(homeHtml, /class="hero-desc" data-visual="stage" data-active="true" aria-hidden="false"/);
  assert.match(homeHtml, /class="hero-desc" data-visual="tabletop" data-active="false" aria-hidden="true"/);

  type EvEl = FakeEl & {
    tabIndex: number;
    listeners: Map<string, ((ev?: unknown) => void)[]>;
    addEventListener(type: string, fn: (ev?: unknown) => void): void;
    emit(type: string, ev?: unknown): void;
    focus(): void;
    contains(other: unknown): boolean;
  };
  const makeEvEl = (tag: string, dataset: Record<string, string> = {}): EvEl => {
    const base = makeEl(tag);
    base.dataset = { ...dataset };
    const listeners = new Map<string, ((ev?: unknown) => void)[]>();
    return Object.assign(base, {
      tabIndex: 0, listeners,
      addEventListener(type: string, fn: (ev?: unknown) => void) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
      emit(type: string, ev?: unknown) { for (const fn of listeners.get(type) ?? []) fn(ev); },
      focus() {},
      contains(other: unknown) { return base.children.includes(other as FakeEl); },
    });
  };
  const heroEl = makeEvEl("section");
  const showcaseWrap = makeEvEl("div");
  const showcaseFrame = makeEvEl("figure");
  const modes = ["stage", "tabletop", "story", "survival"];
  const tabs = modes.map((v) => makeEvEl("button", { modeTab: v, plugins: "", title: v, pack: v }));
  const words = modes.map((v) => makeEvEl("span", { visual: v }));
  const descs = modes.map((v) => makeEvEl("p", { visual: v }));
  const scenes = modes.map((v) => makeEvEl("article", { visual: v }));
  showcaseWrap.children = [...tabs, showcaseFrame];
  let activeIntervals = 0;
  let nextTimerId = 1;
  const activeTimers = new Set<number>();
  runInNewContext(homeJs, {
    document: {
      documentElement: { dataset: { page: "home" } },
      getElementById: (id: string) => (id === "top" ? heroEl : null),
      querySelector: (sel: string) => (sel === ".showcase-wrap" ? showcaseWrap : sel === ".showcase-frame" ? showcaseFrame : null),
      querySelectorAll: (sel: string) => {
        if (sel === "[data-mode-tab]") return tabs;
        if (sel === ".mode-word[data-visual]") return words;
        if (sel === ".hero-desc[data-visual]") return descs;
        if (sel === ".preview-scene[data-visual]") return scenes;
        return [];
      },
      createElement: makeEl,
    },
    window: {
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      setInterval: () => { const id = nextTimerId++; activeTimers.add(id); activeIntervals = activeTimers.size; return id; },
      clearInterval: (id: number) => { activeTimers.delete(id); activeIntervals = activeTimers.size; },
      setTimeout: () => 1,
      clearTimeout: () => {},
    },
    AbortController, URL,
  });

  assert.equal(activeIntervals, 1, "autoplay starts when motion is allowed");
  assert.deepEqual(words.map((w) => w.getAttribute("aria-hidden")), ["false", "true", "true", "true"]);
  assert.deepEqual(descs.map((d) => d.getAttribute("aria-hidden")), ["false", "true", "true", "true"]);

  showcaseWrap.emit("focusin");
  assert.equal(activeIntervals, 0, "focusin pauses auto-rotation");
  showcaseWrap.emit("focusout", { relatedTarget: tabs[1] });
  assert.equal(activeIntervals, 0, "moving focus within showcase keeps auto-rotation paused");
  showcaseWrap.emit("focusout", { relatedTarget: makeEvEl("a") });
  assert.equal(activeIntervals, 1, "focusout outside showcase resumes auto-rotation");

  tabs[1]!.emit("click");
  assert.equal(activeIntervals, 0, "selecting a tab pauses autoplay");
  assert.deepEqual(words.map((w) => w.getAttribute("aria-hidden")), ["true", "false", "true", "true"]);
  assert.deepEqual(descs.map((d) => d.getAttribute("aria-hidden")), ["true", "false", "true", "true"]);
  assert.deepEqual(scenes.map((s) => s.getAttribute("aria-hidden")), ["true", "false", "true", "true"]);
});
