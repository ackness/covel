// Mechanical docs/ authoring invariants replacing prose in docs/AGENTS.md:
// Chinese/English 1:1 mirror parity, GitHub alerts instead of VitePress `:::`
// containers, and VitePress sidebar registration for published pages.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const docsRoot = path.join(root, "docs");

const NON_MIRRORED_DOCS = new Set([
  "CHANGELOG.md",
  "README.md",
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  "CONTRIBUTING.en.md",
  "DOCS_STRATEGY.md",
]);

function collectDocsMarkdown(directory) {
  const found = [];
  for (const name of readdirSync(directory).sort()) {
    const full = path.join(directory, name);
    const rel = path.relative(docsRoot, full).split(path.sep).join("/");
    if (rel === "changelog.d" || rel === "public") continue;
    if (statSync(full).isDirectory()) {
      found.push(...collectDocsMarkdown(full));
    } else if (name.endsWith(".md")) {
      found.push({ full, rel });
    }
  }
  return found;
}

function findVitePressContainers(markdown) {
  const hits = [];
  const lines = markdown.split(/\r?\n/);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.replace(/^\s{0,3}(?:>\s*)*/, "");
    if (!fence) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fence = { char: open[1][0], length: open[1].length };
        continue;
      }
      if (
        /^\s*:::\s*(?:tip|info|warning|danger|details|note|caution)\b/i.test(
          line,
        )
      ) {
        hits.push(`line ${i + 1}: ${line.trim()}`);
      }
    } else if (
      new RegExp(`^${fence.char}{${fence.length},}\\s*$`).test(trimmed)
    ) {
      fence = null;
    }
  }
  return hits;
}

test("Chinese docs/ pages and docs/en/ mirrors stay in 1:1 parity", () => {
  const zhPages = new Set();
  const enPages = new Set();
  for (const { rel } of collectDocsMarkdown(docsRoot)) {
    if (NON_MIRRORED_DOCS.has(rel)) continue;
    if (rel.startsWith("en/")) {
      enPages.add(rel.slice(3));
    } else {
      zhPages.add(rel);
    }
  }
  const missingEn = [...zhPages].filter((p) => !enPages.has(p)).sort();
  const orphanEn = [...enPages].filter((p) => !zhPages.has(p)).sort();
  assert.deepEqual({ missingEn, orphanEn }, { missingEn: [], orphanEn: [] });
});

test("docs/ uses GitHub alerts instead of VitePress ::: containers", () => {
  assert.deepEqual(
    findVitePressContainers("::: tip\nUse alerts\n:::\n```md\n::: tip\n```\n"),
    ["line 1: ::: tip"],
  );
  const problems = [];
  for (const { full, rel } of collectDocsMarkdown(docsRoot)) {
    if (rel === "CHANGELOG.md") continue;
    for (const hit of findVitePressContainers(readFileSync(full, "utf8"))) {
      problems.push(`docs/${rel}:${hit}`);
    }
  }
  assert.deepEqual(problems, []);
});

function extractRegisteredLinks(configText) {
  return new Set(
    [...configText.matchAll(/\blink\s*:\s*["']([^"']+)["']/g)].map(
      (match) => match[1],
    ),
  );
}

test("every publishable Chinese doc page is registered in apps/docs/.vitepress/config.ts", () => {
  const configPath = path.join(root, "apps/docs/.vitepress/config.ts");
  assert.ok(
    existsSync(configPath),
    "expected apps/docs/.vitepress/config.ts to exist",
  );
  const sampleLinks = extractRegisteredLinks(
    '{ link: "/start/install-extra" }',
  );
  assert.equal(sampleLinks.has("/start/install-extra"), true);
  assert.equal(sampleLinks.has("/start/install"), false);

  const registeredLinks = extractRegisteredLinks(
    readFileSync(configPath, "utf8"),
  );
  const missing = [];
  for (const { rel } of collectDocsMarkdown(docsRoot)) {
    if (
      NON_MIRRORED_DOCS.has(rel) ||
      rel.startsWith("en/") ||
      rel === "index.md" ||
      rel === "releases.md"
    ) {
      continue;
    }
    const slug = `/${rel.slice(0, -3)}`;
    const dirSlug = slug.endsWith("/index") ? slug.slice(0, -5) : null;
    if (
      !registeredLinks.has(slug) &&
      !(dirSlug && registeredLinks.has(dirSlug))
    ) {
      missing.push(`docs/${rel}`);
    }
  }
  assert.deepEqual(missing, []);
});
