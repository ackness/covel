import { existsSync, globSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEMO_URL, discoverWorlds, readSiteVersion, renderHomePage, REPO_URL, type Locale } from "./home.ts";
import labels from "./labels.json" with { type: "json" };
import { escapeHtml, renderMarkdown, type RenderedDoc } from "./markdown.ts";

const REPO_BRANCH = process.env.SITE_REPO_BRANCH?.trim() || "main";
const SITE_DIR = import.meta.dirname;
const DEFAULT_REPO_ROOT = resolve(SITE_DIR, "..");
const SITE_MARKER = ".covel-site";
const SITE_MARKER_CONTENT = "covel-docs-site\n";
const BUNDLED_FONTS = [
  "geist-latin-wght-normal.woff2",
  "fraunces-latin-opsz-normal.woff2",
  "fraunces-latin-opsz-italic.woff2",
  "newsreader-latin-wght-normal.woff2",
  "newsreader-latin-wght-italic.woff2",
  "LICENSE-Geist.txt",
  "LICENSE-Fraunces.txt",
  "LICENSE-Newsreader.txt",
];
const PREVIEW_ASSETS = [
  "worlds/haruka-academy/library-day.webp",
  "worlds/haruka-academy/library-night.webp",
  "worlds/haruka-academy/kamishiro-mio.webp",
  "worlds/lantern-barrow/bronze-tomb-doors.webp",
  "worlds/mistport/tide-clocktower.webp",
  "worlds/last-train/stalled-carriage-interior.webp",
];
type NavGroupKey = "navStart" | "navMechanics" | "navAuthoring" | "navReference" | "navOperations" | "docsGroup";
const NAV_GROUPS: readonly { key: NavGroupKey; slugs: readonly string[] }[] = [
  { key: "navStart", slugs: ["start/quickstart", "start/gameplay"] },
  {
    key: "navMechanics",
    slugs: [
      "mechanics/state-and-plot",
      "mechanics/checks-and-combat",
      "mechanics/world-systems",
      "mechanics/stage-and-media",
      "mechanics/agents-and-actors",
    ],
  },
  { key: "navAuthoring", slugs: ["authors", "plugins", "themes", "packs"] },
  { key: "navReference", slugs: ["reference/plugins", "reference/cli-and-models"] },
  { key: "navOperations", slugs: ["deployment", "updates"] },
];
const GUIDE_ORDER = NAV_GROUPS.flatMap((group) => group.slugs);

function isSameOrParent(candidate: string, target: string): boolean {
  const rel = relative(candidate, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function assertSafeOutDir(outDir: string, repoRoot: string): void {
  const target = resolve(outDir);
  if (target === dirname(target)) throw new Error(`Refusing to write site output to filesystem root: ${target}`);
  for (const protectedDir of [repoRoot, SITE_DIR, join(repoRoot, "docs")]) {
    if (isSameOrParent(target, protectedDir)) {
      throw new Error(`Refusing to overwrite protected source directory: ${target}`);
    }
  }
  if (!existsSync(target)) return;
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Site output path is not a regular directory: ${target}`);
  }
  const entries = readdirSync(target);
  if (entries.length > 0) {
    const markerPath = join(target, SITE_MARKER);
    let validMarker = false;
    try {
      const mst = lstatSync(markerPath);
      validMarker = mst.isFile() && !mst.isSymbolicLink() && readFileSync(markerPath, "utf8") === SITE_MARKER_CONTENT;
    } catch {}
    if (!validMarker) {
      throw new Error(`Refusing to delete non-site output directory (missing valid ${SITE_MARKER} marker): ${target}`);
    }
  }
}

type SourcePage = {
  repoPath: string;
  outPath: string;
  urlPath: string;
  locale: Locale;
  isHome: boolean;
  slug: string;
};

export type BuildOptions = {
  repoRoot?: string;
  outDir?: string;
  base?: string;
  checkOnly?: boolean;
};

export type BuildResult = {
  pages: string[];
  outDir: string;
};

function normalizeBase(raw: string): string {
  const trimmed = raw.trim() || "/";
  const withLead = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLead.endsWith("/") ? withLead : `${withLead}/`;
}

function toUrlPath(outPath: string): string {
  if (outPath === "index.html") return "";
  if (outPath.endsWith("/index.html")) return outPath.slice(0, -"index.html".length);
  return outPath;
}

function sortGuides(a: SourcePage, b: SourcePage): number {
  const ia = GUIDE_ORDER.indexOf(a.slug);
  const ib = GUIDE_ORDER.indexOf(b.slug);
  if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
  return a.slug.localeCompare(b.slug);
}

/**
 * URL contract matched by `web-ui/src/components/ExternalLinks.tsx`:
 * - Showcase homepage: `/` (en) and `/zh/` (zh)
 * - Chinese docs: `/docs/` (`README.zh-CN.md`) and `/docs/<slug>.html` (`docs/zh/<slug>.md`)
 * - English docs: `/docs/en/` (`README.md`) and `/docs/en/<slug>.html` (`docs/<slug>.md`)
 */
function discoverPages(repoRoot: string): SourcePage[] {
  const pages: SourcePage[] = [];
  if (existsSync(join(repoRoot, "README.md"))) {
    pages.push({
      repoPath: "README.md",
      outPath: "docs/en/index.html",
      urlPath: "docs/en/",
      locale: "en",
      isHome: true,
      slug: "home",
    });
  }
  if (existsSync(join(repoRoot, "README.zh-CN.md"))) {
    pages.push({
      repoPath: "README.zh-CN.md",
      outPath: "docs/index.html",
      urlPath: "docs/",
      locale: "zh",
      isHome: true,
      slug: "home",
    });
  }

  const docsRoot = join(repoRoot, "docs");
  if (existsSync(docsRoot)) {
    const files = globSync("**/*.md", { cwd: docsRoot })
      .map((file) => file.replaceAll("\\", "/"))
      .sort();
    for (const rel of files) {
      const repoPath = posix.join("docs", rel);
      if (rel.startsWith("zh/")) {
        const sub = rel.slice(3).replace(/\.md$/, "");
        const outPath = `docs/${sub}.html`;
        pages.push({ repoPath, outPath, urlPath: toUrlPath(outPath), locale: "zh", isHome: false, slug: sub });
      } else if (rel.endsWith(".zh-CN.md")) {
        const sub = rel.slice(0, -".zh-CN.md".length);
        const outPath = `docs/${sub}.html`;
        pages.push({ repoPath, outPath, urlPath: toUrlPath(outPath), locale: "zh", isHome: false, slug: sub });
      } else {
        const sub = rel.replace(/\.md$/, "");
        const outPath = `docs/en/${sub}.html`;
        pages.push({ repoPath, outPath, urlPath: toUrlPath(outPath), locale: "en", isHome: false, slug: sub });
      }
    }
  }
  return pages;
}

function renderShell(options: {
  base: string;
  page: SourcePage;
  doc: RenderedDoc;
  navHtml: string;
  switchHref: string;
  prevNextHtml: string;
}): string {
  const { base, page, doc, navHtml, switchHref, prevNextHtml } = options;
  const ui = labels[page.locale];
  const langAttr = page.locale === "zh" ? "zh-CN" : "en";
  const pageTitle = page.isHome ? ui.docsTitle : `${doc.title} - ${ui.docsTitle}`;
  const siteHomeHref = page.locale === "zh" ? `${base}zh/` : base;
  const docsHomeHref = page.locale === "zh" ? `${base}docs/` : `${base}docs/en/`;
  const tocHtml =
    doc.headings.length > 0
      ? `<aside class="toc" aria-label="${escapeHtml(ui.onThisPage)}"><p class="toc-title">${escapeHtml(ui.onThisPage)}</p><ul>${doc.headings
          .map(
            (h) =>
              `<li class="level-${h.level}"><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`,
          )
          .join("")}</ul></aside>`
      : "";

  return `<!doctype html>
<html lang="${langAttr}" data-mode="dark" data-page="docs" data-copy-label="${escapeHtml(ui.copy)}" data-copied-label="${escapeHtml(ui.copied)}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(pageTitle)}</title>
    <link rel="icon" href="${escapeHtml(base)}icon.png" />
    <link rel="stylesheet" href="${escapeHtml(base)}style.css" />
    <script src="${escapeHtml(base)}theme.js"></script>
  </head>
  <body>
    <a class="skip-link" href="#doc-content">${escapeHtml(ui.skipToContent)}</a>
    <header class="topbar">
      <button type="button" class="menu-toggle" aria-expanded="false" aria-controls="docs-nav">${escapeHtml(ui.menu)}</button>
      <a class="brand" href="${escapeHtml(docsHomeHref)}">
        <img src="${escapeHtml(base)}icon.png" alt="" width="24" height="24" />
        <span>${escapeHtml(ui.docsTitle)}</span>
      </a>
      <div class="topbar-actions">
        <a class="action-link home-link" href="${escapeHtml(siteHomeHref)}">${escapeHtml(ui.siteHome)}</a>
        <a class="action-link" href="${escapeHtml(switchHref)}">${escapeHtml(ui.switchLanguage)}</a>
        <button type="button" class="mode-toggle" data-light="${escapeHtml(ui.lightMode)}" data-dark="${escapeHtml(ui.darkMode)}">${escapeHtml(ui.lightMode)}</button>
        <a class="action-link demo-link" href="${DEMO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(ui.tryOnline)}</a>
        <a class="action-link github-link" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(ui.github)}</a>
      </div>
    </header>
    <div class="layout">
      <nav id="docs-nav" class="sidebar" aria-label="${escapeHtml(ui.docsGroup)}">
        ${navHtml}
        <div class="sidebar-mobile-links">
          <p class="nav-group">${escapeHtml(ui.siteTitle)}</p>
          <ul>
            <li><a href="${escapeHtml(siteHomeHref)}">${escapeHtml(ui.siteHome)}</a></li>
            <li><a href="${DEMO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(ui.tryOnline)}</a></li>
            <li><a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(ui.github)}</a></li>
          </ul>
        </div>
      </nav>
      <main id="doc-content" class="content">
        <article class="prose">
          ${doc.html}
        </article>
        ${prevNextHtml}
      </main>
      ${tocHtml}
    </div>
  </body>
</html>
`;
}

export async function buildSite(options: BuildOptions = {}): Promise<BuildResult> {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const base = normalizeBase(options.base ?? process.env.SITE_BASE ?? "/");
  // Check mode always builds into an isolated temp dir so --out is never mutated or deleted.
  const tempDir = options.checkOnly ? await mkdtemp(join(tmpdir(), "covel-site-")) : undefined;
  const outDir = resolve(tempDir ?? options.outDir ?? join(SITE_DIR, "dist"));
  if (!tempDir) assertSafeOutDir(outDir, repoRoot);

  try {
    const pages = discoverPages(repoRoot);
    if (pages.length === 0) throw new Error(`No documentation markdown files found under ${repoRoot}`);

    const byRepoPath = new Map(pages.map((p) => [p.repoPath, p]));
    const zhBySlug = new Map(pages.filter((p) => p.locale === "zh").map((p) => [p.slug, p]));
    const enBySlug = new Map(pages.filter((p) => p.locale === "en").map((p) => [p.slug, p]));
    const rendered = new Map<SourcePage, RenderedDoc>();
    const pendingAnchorChecks: { from: string; target: SourcePage; anchor: string }[] = [];
    const errors: string[] = [];

    for (const page of pages) {
      const source = readFileSync(join(repoRoot, page.repoPath), "utf8");
      const sourceDir = posix.dirname(page.repoPath);
      const doc = renderMarkdown(source, {
        resolveHref: (href) => {
          if (/^(?:https?|mailto):/i.test(href)) return href;
          if (href.startsWith("#")) {
            const fragment = href.slice(1);
            if (fragment) pendingAnchorChecks.push({ from: page.repoPath, target: page, anchor: fragment });
            return href;
          }
          const [rawTarget = "", rawHash = ""] = href.split("#", 2);
          const hash = rawHash ? `#${rawHash}` : "";
          const joined = sourceDir === "." ? rawTarget : posix.join(sourceDir, rawTarget);
          const normalized = posix.normalize(joined).replace(/\/$/, "");
          if (normalized.startsWith("..")) {
            errors.push(`${page.repoPath}: link escapes repository: ${href}`);
            return href;
          }

          let linkedPage = byRepoPath.get(normalized);
          // When a Chinese page (such as README.zh-CN.md) links to an English guide without a fragment,
          // keep Chinese readers in the Chinese docs tree when a localized guide exists.
          if (linkedPage && page.locale === "zh" && linkedPage.locale === "en" && !linkedPage.isHome && !rawHash) {
            linkedPage = zhBySlug.get(linkedPage.slug) ?? linkedPage;
          }
          if (linkedPage) {
            if (rawHash) pendingAnchorChecks.push({ from: page.repoPath, target: linkedPage, anchor: rawHash });
            return `${base}${linkedPage.urlPath}${hash}`;
          }

          const diskPath = join(repoRoot, normalized);
          if (!existsSync(diskPath)) {
            errors.push(`${page.repoPath}: broken link "${href}" (resolved to ${normalized})`);
            return href;
          }

          // Images inside docs/ are copied into the site; other repo files link to GitHub.
          if (normalized.startsWith("docs/") && /\.(png|jpe?g|webp|svg|gif)$/i.test(extname(normalized))) {
            return `${base}${normalized}`;
          }
          const isDir = statSync(diskPath).isDirectory();
          return `${REPO_URL}/${isDir ? "tree" : "blob"}/${REPO_BRANCH}/${normalized}${hash}`;
        },
      });
      rendered.set(page, doc);
    }

    for (const { from, target, anchor } of pendingAnchorChecks) {
      const targetDoc = rendered.get(target)!;
      let decoded = anchor;
      try { decoded = decodeURIComponent(anchor); } catch {}
      if (!targetDoc.anchors.has(anchor) && !targetDoc.anchors.has(decoded)) {
        errors.push(`${from}: missing anchor "#${anchor}" in ${target.repoPath}`);
      }
    }

    if (errors.length > 0) {
      throw new Error(`Documentation site check failed:\n${errors.join("\n")}`);
    }

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, SITE_MARKER), SITE_MARKER_CONTENT, "utf8");

    await copyFile(join(SITE_DIR, "style.css"), join(outDir, "style.css"));
    await copyFile(join(SITE_DIR, "home.css"), join(outDir, "home.css"));
    await copyFile(join(SITE_DIR, "theme.js"), join(outDir, "theme.js"));
    await copyFile(join(SITE_DIR, "home.js"), join(outDir, "home.js"));

    const iconPath = join(repoRoot, "web/icon.png");
    if (existsSync(iconPath)) await copyFile(iconPath, join(outDir, "icon.png"));

    const fontsSrc = join(repoRoot, "themes/default");
    if (existsSync(fontsSrc)) {
      const fontsOut = join(outDir, "fonts");
      for (const file of BUNDLED_FONTS) {
        const src = join(fontsSrc, file);
        if (existsSync(src)) {
          await mkdir(fontsOut, { recursive: true });
          await copyFile(src, join(fontsOut, file));
        }
      }
    }

    const docsRoot = join(repoRoot, "docs");
    if (existsSync(docsRoot)) {
      for (const asset of globSync("**/*.{png,jpg,jpeg,webp,svg,gif}", { cwd: docsRoot })) {
        const dest = join(outDir, "docs", asset);
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(join(docsRoot, asset), dest);
      }
    }

    const worlds = discoverWorlds(repoRoot);
    for (const world of worlds) {
      if (!world.hasCover) continue;
      const dest = join(outDir, world.coverRel);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(join(repoRoot, world.coverRel), dest);
    }
    for (const rel of PREVIEW_ASSETS) {
      const src = join(repoRoot, rel);
      if (!existsSync(src)) continue;
      const dest = join(outDir, rel);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(src, dest);
    }

    const enGuides = pages.filter((p) => p.locale === "en" && !p.isHome).sort(sortGuides);
    const zhGuides = pages.filter((p) => p.locale === "zh" && !p.isHome).sort(sortGuides);

    for (const page of pages) {
      const ui = labels[page.locale];
      const home = page.locale === "zh" ? (zhBySlug.get("home") ?? enBySlug.get("home")) : enBySlug.get("home");
      const docEntries: { target: SourcePage; fallbackEn: boolean }[] = [];
      if (page.locale === "en") {
        for (const p of enGuides) docEntries.push({ target: p, fallbackEn: false });
      } else {
        const seenSlugs = new Set<string>();
        for (const p of zhGuides) {
          seenSlugs.add(p.slug);
          docEntries.push({ target: p, fallbackEn: false });
        }
        for (const p of enGuides) {
          if (!seenSlugs.has(p.slug)) docEntries.push({ target: p, fallbackEn: true });
        }
      }

      const linkItem = (target: SourcePage, label: string, badge = false) => {
        const current = target === page ? ' aria-current="page"' : "";
        const tag = badge ? ` <span class="lang-badge">${escapeHtml(ui.englishOnly)}</span>` : "";
        return `<li><a href="${escapeHtml(base + target.urlPath)}"${current}>${escapeHtml(label)}${tag}</a></li>`;
      };

      const navSections: string[] = [];
      if (home) navSections.push(`<ul>${linkItem(home, ui.home)}</ul>`);
      const groupedSlugs = new Set<string>();
      for (const group of NAV_GROUPS) {
        const items = group.slugs
          .map((slug) => docEntries.find((entry) => entry.target.slug === slug))
          .filter((entry): entry is { target: SourcePage; fallbackEn: boolean } => entry !== undefined);
        if (items.length === 0) continue;
        for (const item of items) groupedSlugs.add(item.target.slug);
        navSections.push(
          `<p class="nav-group">${escapeHtml(ui[group.key])}</p><ul>${items
            .map(({ target, fallbackEn }) => linkItem(target, rendered.get(target)!.title, fallbackEn))
            .join("")}</ul>`,
        );
      }
      const ungrouped = docEntries.filter((entry) => !groupedSlugs.has(entry.target.slug));
      if (ungrouped.length > 0) {
        navSections.push(
          `<p class="nav-group">${escapeHtml(ui.docsGroup)}</p><ul>${ungrouped
            .map(({ target, fallbackEn }) => linkItem(target, rendered.get(target)!.title, fallbackEn))
            .join("")}</ul>`,
        );
      }

      const orderedSequence = [
        ...(home ? [{ target: home, label: ui.home }] : []),
        ...docEntries.map(({ target }) => ({ target, label: rendered.get(target)!.title })),
      ];
      const idx = orderedSequence.findIndex((item) => item.target === page);
      const prev = idx > 0 ? orderedSequence[idx - 1] : undefined;
      const next = idx >= 0 && idx + 1 < orderedSequence.length ? orderedSequence[idx + 1] : undefined;
      const prevNextHtml =
        prev || next
          ? `<nav class="pager" aria-label="Pagination">${
              prev
                ? `<a class="pager-link prev" href="${escapeHtml(base + prev.target.urlPath)}"><span class="pager-dir">${escapeHtml(ui.prevPage)}</span><span class="pager-title">${escapeHtml(prev.label)}</span></a>`
                : "<span></span>"
            }${
              next
                ? `<a class="pager-link next" href="${escapeHtml(base + next.target.urlPath)}"><span class="pager-dir">${escapeHtml(ui.nextPage)}</span><span class="pager-title">${escapeHtml(next.label)}</span></a>`
                : "<span></span>"
            }</nav>`
          : "";

      const otherLocale =
        page.locale === "en"
          ? (zhBySlug.get(page.slug) ?? zhBySlug.get("home"))
          : (enBySlug.get(page.slug) ?? enBySlug.get("home"));
      const switchHref = `${base}${otherLocale?.urlPath ?? (page.locale === "en" ? "docs/" : "docs/en/")}`;
      const html = renderShell({
        base,
        page,
        doc: rendered.get(page)!,
        navHtml: navSections.join("\n"),
        switchHref,
        prevNextHtml,
      });

      const targetFile = join(outDir, page.outPath);
      await mkdir(dirname(targetFile), { recursive: true });
      await writeFile(targetFile, html, "utf8");
    }

    const builtPages = pages.map((p) => p.outPath);
    const hasShowcaseAssets = existsSync(join(repoRoot, "docs/images/home.en.jpg"));
    if (hasShowcaseAssets) {
      const version = readSiteVersion(repoRoot);
      const hasDemoGif = existsSync(join(repoRoot, "docs/images/demo.gif"));
      for (const locale of ["en", "zh"] as const) {
        const outPath = locale === "zh" ? "zh/index.html" : "index.html";
        const html = renderHomePage({ base, locale, version, worlds, hasDemoGif });
        const targetFile = join(outDir, outPath);
        await mkdir(dirname(targetFile), { recursive: true });
        await writeFile(targetFile, html, "utf8");
        builtPages.unshift(outPath);
      }
    } else if (!existsSync(join(outDir, "index.html")) && pages.length > 0) {
      // Minimal synthetic repos (tests without showcase assets) still expose a root entry.
      const fallback = enBySlug.get("home") ?? pages[0]!;
      await copyFile(join(outDir, fallback.outPath), join(outDir, "index.html"));
    }

    return { pages: builtPages, outDir };
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      base: { type: "string" },
      check: { type: "boolean", default: false },
    },
  });
  const result = await buildSite({ outDir: values.out, base: values.base, checkOnly: values.check });
  const action = values.check ? "Checked" : "Built";
  console.log(`${action} ${result.pages.length} pages${values.check ? "" : ` into ${result.outDir}`}`);
}
