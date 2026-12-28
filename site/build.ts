import { existsSync, globSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import labels from "./labels.json" with { type: "json" };
import { escapeHtml, renderMarkdown, type RenderedDoc } from "./markdown.ts";

const REPO_URL = "https://github.com/ackness/covel";
const REPO_BRANCH = process.env.SITE_REPO_BRANCH?.trim() || "main";
const SITE_DIR = import.meta.dirname;
const DEFAULT_REPO_ROOT = resolve(SITE_DIR, "..");
const SITE_MARKER = ".covel-site";
const SITE_MARKER_CONTENT = "covel-docs-site\n";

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

type Locale = "en" | "zh";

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

function discoverPages(repoRoot: string): SourcePage[] {
  const pages: SourcePage[] = [];
  if (existsSync(join(repoRoot, "README.md"))) {
    pages.push({ repoPath: "README.md", outPath: "index.html", urlPath: "", locale: "en", isHome: true, slug: "home" });
  }
  if (existsSync(join(repoRoot, "README.zh-CN.md"))) {
    pages.push({
      repoPath: "README.zh-CN.md",
      outPath: "zh/index.html",
      urlPath: "zh/",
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
        const outPath = `zh/docs/${sub}.html`;
        pages.push({ repoPath, outPath, urlPath: toUrlPath(outPath), locale: "zh", isHome: false, slug: sub });
      } else if (rel.endsWith(".zh-CN.md")) {
        const sub = rel.slice(0, -".zh-CN.md".length);
        const outPath = `zh/docs/${sub}.html`;
        pages.push({ repoPath, outPath, urlPath: toUrlPath(outPath), locale: "zh", isHome: false, slug: sub });
      } else {
        const sub = rel.replace(/\.md$/, "");
        const outPath = `docs/${sub}.html`;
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
}): string {
  const { base, page, doc, navHtml, switchHref } = options;
  const ui = labels[page.locale];
  const langAttr = page.locale === "zh" ? "zh-CN" : "en";
  const pageTitle = page.isHome ? ui.siteTitle : `${doc.title} - ${ui.siteTitle}`;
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
<html lang="${langAttr}" data-mode="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(pageTitle)}</title>
    <link rel="icon" href="${escapeHtml(base)}icon.png" />
    <link rel="stylesheet" href="${escapeHtml(base)}style.css" />
    <script src="${escapeHtml(base)}theme.js" defer></script>
  </head>
  <body>
    <header class="topbar">
      <button type="button" class="menu-toggle" aria-expanded="false" aria-controls="docs-nav">${escapeHtml(ui.menu)}</button>
      <a class="brand" href="${escapeHtml(base)}${page.locale === "zh" ? "zh/" : ""}">
        <img src="${escapeHtml(base)}icon.png" alt="" width="24" height="24" />
        <span>${escapeHtml(ui.siteTitle)}</span>
      </a>
      <div class="topbar-actions">
        <a class="action-link" href="${escapeHtml(switchHref)}">${escapeHtml(ui.switchLanguage)}</a>
        <button type="button" class="mode-toggle" data-light="${escapeHtml(ui.lightMode)}" data-dark="${escapeHtml(ui.darkMode)}">${escapeHtml(ui.lightMode)}</button>
        <a class="action-link github-link" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(ui.github)}</a>
      </div>
    </header>
    <div class="layout">
      <nav id="docs-nav" class="sidebar" aria-label="${escapeHtml(ui.docsGroup)}">
        ${navHtml}
      </nav>
      <main class="content">
        <article class="prose">
          ${doc.html}
        </article>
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

          const linkedPage = byRepoPath.get(normalized);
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
    await copyFile(join(SITE_DIR, "theme.js"), join(outDir, "theme.js"));
    const iconPath = join(repoRoot, "web/icon.png");
    if (existsSync(iconPath)) await copyFile(iconPath, join(outDir, "icon.png"));

    const docsRoot = join(repoRoot, "docs");
    if (existsSync(docsRoot)) {
      for (const asset of globSync("**/*.{png,jpg,jpeg,webp,svg,gif}", { cwd: docsRoot })) {
        const dest = join(outDir, "docs", asset);
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(join(docsRoot, asset), dest);
      }
    }

    const enPages = pages.filter((p) => p.locale === "en");
    const zhPages = pages.filter((p) => p.locale === "zh");
    const zhBySlug = new Map(zhPages.map((p) => [p.slug, p]));
    const enBySlug = new Map(enPages.map((p) => [p.slug, p]));

    for (const page of pages) {
      const ui = labels[page.locale];
      const home = page.locale === "zh" ? (zhBySlug.get("home") ?? enBySlug.get("home")) : enBySlug.get("home");
      const docEntries: { target: SourcePage; fallbackEn: boolean }[] = [];
      if (page.locale === "en") {
        for (const p of enPages.filter((x) => !x.isHome)) docEntries.push({ target: p, fallbackEn: false });
      } else {
        const seenSlugs = new Set<string>();
        for (const p of zhPages.filter((x) => !x.isHome)) {
          seenSlugs.add(p.slug);
          docEntries.push({ target: p, fallbackEn: false });
        }
        for (const p of enPages.filter((x) => !x.isHome && !seenSlugs.has(x.slug))) {
          docEntries.push({ target: p, fallbackEn: true });
        }
      }

      const linkItem = (target: SourcePage, label: string, badge = false) => {
        const current = target === page ? ' aria-current="page"' : "";
        const tag = badge ? ` <span class="lang-badge">${escapeHtml(ui.englishOnly)}</span>` : "";
        return `<li><a href="${escapeHtml(base + target.urlPath)}"${current}>${escapeHtml(label)}${tag}</a></li>`;
      };

      const navSections: string[] = [];
      if (home) navSections.push(`<ul>${linkItem(home, ui.home)}</ul>`);
      if (docEntries.length > 0) {
        navSections.push(
          `<p class="nav-group">${escapeHtml(ui.docsGroup)}</p><ul>${docEntries
            .map(({ target, fallbackEn }) => linkItem(target, rendered.get(target)!.title, fallbackEn))
            .join("")}</ul>`,
        );
      }

      const otherLocale = page.locale === "en" ? zhBySlug.get(page.slug) ?? zhBySlug.get("home") : enBySlug.get(page.slug) ?? enBySlug.get("home");
      const switchHref = `${base}${otherLocale?.urlPath ?? ""}`;
      const html = renderShell({
        base,
        page,
        doc: rendered.get(page)!,
        navHtml: navSections.join("\n"),
        switchHref,
      });

      const targetFile = join(outDir, page.outPath);
      await mkdir(dirname(targetFile), { recursive: true });
      await writeFile(targetFile, html, "utf8");
    }

    return { pages: pages.map((p) => p.outPath), outDir };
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
