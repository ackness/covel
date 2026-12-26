import { createHash } from "node:crypto";
import { copyFileSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { canonicalLanguage, createKernel, fail, pick, toFailure, translate, type Json, type Plugin, type Texts } from "#kernel";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { MAX_DATA_FILE_BYTES } from "../plugins/world-author/index.ts";
import { dirIdentity, updateManagedPackDirId, withPackLock, type CommitHooks } from "./install.ts";
import { findPacks, parseJson, pluginManifest, themeManifest, themesFolder, validateThemeSettings, type Packs, type ThemeSettingSpec, type ThemeSettingValue } from "./packs.ts";
import { consent } from "./plugins.ts";
import { limit } from "./sandbox/limits.ts";
import { readTexts } from "./texts.ts";
import { SENSITIVE_CONTRACTS } from "./trust.ts";
import { assertRealPacksDir, CODE_FILE, type CommitWrap } from "./world-author.ts";

const REPO_ROOT = join(import.meta.dirname, "..");
const MAX_CSS_BYTES = 256 * 1024;
const MAX_PLUGIN_FILES = 32;
const THEME_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PLUGIN_PACK_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_THEME_ASSET = /^[\w-]+(?:\.[\w-]+)*\.(?:webp|png|jpg|jpeg|gif|woff2|woff|ttf|otf)$/i;
const PLUGIN_CODE_PATH = /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+){0,3}\.[cm]?[tj]s$/;
const PLUGIN_TEXT_PATH = /^texts\/[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*\/(?:texts\.json|[a-zA-Z0-9_-]+\.md)$/;
const REGEX_PREV = new Set(["", "(", "[", "{", ",", ";", ":", "=", "!", "?", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">", "return", "throw", "case", "of", "in", "typeof", "void", "delete", "await", "yield"]);
const KNOWN_CONTRACTS = new Set(globSync("contracts/*.ts", { cwd: REPO_ROOT }).map((p) => `#${p.replaceAll("\\", "/").replace(/\.ts$/, "")}`));

/** Parses TS/JS module specifiers (static imports/exports, dynamic import/require, parenthesized & concatenated literals) without external AST deps. */
export function findModuleSpecifiers(source: string): string[] {
  const tokens: { k: "id" | "str" | "tpl" | "p"; v: string }[] = [];
  const tplStack: number[] = [];
  let i = 0, prev = "", braces = 0;
  const readQuoted = (q: string, tpl = false): { v: string; interp: boolean } => {
    let v = "";
    for (i++; i < source.length; i++) {
      const ch = source[i]!;
      if (ch === "\\") { if (++i < source.length) v += source[i]!; continue; }
      if (tpl && ch === "$" && source[i + 1] === "{") { i += 2; tplStack.push(++braces); return { v, interp: true }; }
      if (ch === q) { i++; return { v, interp: false }; }
      v += ch;
    }
    return { v, interp: false };
  };
  while (i < source.length) {
    const ch = source[i]!, next = source[i + 1] ?? "";
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && next === "/") { i = source.indexOf("\n", i + 2); if (i < 0) break; continue; }
    if (ch === "/" && next === "*") { i = source.indexOf("*/", i + 2); if (i < 0) break; i += 2; continue; }
    if (ch === "/" && REGEX_PREV.has(prev)) {
      for (i++; i < source.length && source[i] !== "\n"; i++) {
        if (source[i] === "\\") i++;
        else if (source[i] === "[") { while (++i < source.length && source[i] !== "]") if (source[i] === "\\") i++; }
        else if (source[i] === "/") { i++; break; }
      }
      prev = ")"; continue;
    }
    if (ch === "}" && tplStack.at(-1) === braces) { tplStack.pop(); braces--; readQuoted("`", true); prev = ")"; continue; }
    if (ch === '"' || ch === "'") { tokens.push({ k: "str", v: readQuoted(ch).v }); prev = ")"; continue; }
    if (ch === "`") { const t = readQuoted("`", true); tokens.push({ k: t.interp ? "tpl" : "str", v: t.v }); prev = ")"; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[\w$]/.test(source[end]!)) end++;
      prev = source.slice(i, end); tokens.push({ k: "id", v: prev }); i = end; continue;
    }
    if (ch === "{") braces++; else if (ch === "}") braces = Math.max(0, braces - 1);
    tokens.push({ k: "p", v: ch }); prev = ch; i++;
  }
  const readArgString = (start: number): string | undefined => {
    let k = start;
    while (tokens[k]?.k === "p" && tokens[k]?.v === "(") k++;
    if (tokens[k]?.k === "tpl") return tokens[k]!.v;
    k = start;
    const atom = (): string | undefined => {
      if (tokens[k]?.k === "p" && tokens[k]?.v === "(") {
        k++;
        const inner = expr();
        return inner !== undefined && tokens[k]?.k === "p" && tokens[k]?.v === ")" ? (k++, inner) : undefined;
      }
      return tokens[k]?.k === "str" ? tokens[k++]!.v : undefined;
    };
    const expr = (): string | undefined => {
      let left = atom();
      if (left === undefined) return undefined;
      while (tokens[k]?.k === "p" && tokens[k]?.v === "+") {
        k++;
        const right = atom();
        if (right === undefined) return undefined;
        left += right;
      }
      if (tokens[k]?.k === "id" && tokens[k]?.v === "as" && tokens[k + 1]?.k === "id") k += 2;
      return left;
    };
    const val = expr();
    return val !== undefined && tokens[k]?.k === "p" && (tokens[k]?.v === ")" || tokens[k]?.v === ",") ? val : undefined;
  };
  const skipParens = (openIdx: number): number => {
    let depth = 0;
    for (let k = openIdx; k < tokens.length; k++) {
      if (tokens[k]?.k === "p" && tokens[k]?.v === "(") depth++;
      else if (tokens[k]?.k === "p" && tokens[k]?.v === ")") if (--depth === 0) return k + 1;
    }
    return -1;
  };
  const out: string[] = [];
  for (let j = 0; j < tokens.length; j++) {
    const cur = tokens[j]!, t1 = tokens[j + 1];
    if (cur.k !== "id") continue;
    if ((cur.v === "import" || cur.v === "from") && t1?.k === "str") out.push(t1.v);
    else if ((cur.v === "import" || cur.v === "require") && t1?.k === "p" && t1.v === "(") {
      const spec = readArgString(j + 2);
      if (spec !== undefined) out.push(spec);
    } else if (cur.v === "createRequire" && t1?.k === "p" && t1.v === "(") {
      const after = skipParens(j + 1);
      if (after > 0 && tokens[after]?.k === "p" && tokens[after]?.v === "(") {
        const spec = readArgString(after + 1);
        if (spec !== undefined) out.push(spec);
      }
    }
  }
  return out;
}

const builtinThemeNames = () => new Set(existsSync(themesFolder) ? readdirSync(themesFolder).map((n) => n.toLowerCase()) : []);

export function ensureThemeSlug(slug: string): string {
  if (!THEME_SLUG_RE.test(slug) || slug === "follow" || slug === "prototype" || slug in {}) {
    throw fail("invalid_input", "Theme id must be 1-32 lowercase letters, digits, or hyphens");
  }
  if (builtinThemeNames().has(slug.toLowerCase())) throw fail("not_allowed", `Cannot modify built-in theme "${slug}"`);
  return slug;
}

export function ensurePluginPackSlug(slug: string): string {
  if (!PLUGIN_PACK_SLUG_RE.test(slug)) throw fail("invalid_input", "Plugin pack id must use only letters, digits, hyphens and underscores");
  return slug;
}

export function slugifyTheme(raw: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return THEME_SLUG_RE.test(s) && s !== "follow" && s !== "prototype" ? s : "custom-theme";
}

export function pickFreePackSlug(packsDir: string, base: string, reserved: ReadonlySet<string> = new Set()): string {
  const taken = new Set([...reserved, ...(existsSync(packsDir) ? readdirSync(packsDir).map((n) => n.toLowerCase()) : [])]);
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) if (!taken.has(`${base}-${i}`.toLowerCase())) return `${base}-${i}`;
  throw fail("conflict", "Could not choose a unique pack id");
}

/** True iff folder is a user-owned standalone theme pack inside packsDir. */
export function isEditableThemePack(folder: string, packsDir?: string): boolean {
  if (!packsDir) return false;
  try {
    const root = resolve(packsDir), full = resolve(folder);
    if (dirname(full) !== root || lstatSync(root).isSymbolicLink() || lstatSync(full).isSymbolicLink() || !lstatSync(full).isDirectory()) return false;
    const entries = readdirSync(full);
    if (!entries.includes("theme.json") || !entries.includes("theme.css") || entries.includes("plugin.json") || entries.includes("world.json")) return false;
    for (const name of entries) {
      if (CODE_FILE.test(name) || (name !== "theme.json" && name !== "theme.css" && !SAFE_THEME_ASSET.test(name))) return false;
      const st = lstatSync(join(full, name));
      if (st.isSymbolicLink() || !st.isFile()) return false;
    }
    return true;
  } catch { return false; }
}

/** True iff folder is a user-owned standalone plugin pack inside packsDir whose every file can round-trip losslessly. */
export function isEditablePluginPack(folder: string, packsDir?: string): boolean {
  if (!packsDir) return false;
  try {
    const root = resolve(packsDir), full = resolve(folder);
    if (dirname(full) !== root || lstatSync(root).isSymbolicLink() || lstatSync(full).isSymbolicLink() || !lstatSync(full).isDirectory()) return false;
    if (!existsSync(join(full, "plugin.json")) || !existsSync(join(full, "index.ts")) || existsSync(join(full, "theme.json"))) return false;
    for (const ent of readdirSync(full, { recursive: true, withFileTypes: true })) {
      if (ent.isSymbolicLink()) return false;
      if (!ent.isFile()) continue;
      const rel = relative(full, join(ent.parentPath, ent.name)).split(sep).join("/");
      if (!isAllowedPluginDraftPath(rel)) return false;
    }
    return true;
  } catch { return false; }
}

/** Computes a deterministic folder identity + content version token for optimistic concurrency. */
export function packFolderVersion(packsDir: string, slug: string): string {
  const root = assertRealPacksDir(packsDir);
  const folder = join(root, slug);
  const id = dirIdentity(folder);
  if (!id) throw fail("not_found", `Pack "${slug}" not found`);
  const hash = createHash("sha256");
  const files: string[] = [];
  for (const ent of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (ent.isSymbolicLink()) throw fail("not_allowed", `Symbolic link in pack "${slug}"`);
    if (!ent.isFile()) continue;
    const abs = join(ent.parentPath, ent.name);
    files.push(relative(folder, abs).split(sep).join("/"));
  }
  for (const rel of files.sort()) {
    const buf = readFileSync(join(folder, rel));
    hash.update(rel); hash.update("\0"); hash.update(buf); hash.update("\0");
  }
  return `${id}:${hash.digest("hex")}`;
}

/** Strict runtime CSS validator defeating comment-splitting, hex escapes, !important, @import, image-set/url exfil, and </style breakout. */
export function validateThemeCss(css: string, staticFiles: ReadonlySet<string> = new Set()): string[] {
  const problems: string[] = [];
  if (css.includes("\0")) return ["Theme CSS contains null bytes"];
  if (Buffer.byteLength(css, "utf8") > MAX_CSS_BYTES) return [`Theme CSS exceeds ${MAX_CSS_BYTES} bytes`];
  if (/<\/style/i.test(css)) problems.push("Theme CSS must not contain </style>");

  const n = css.length;
  let i = 0, braceDepth = 0, parenDepth = 0;
  const imageSetDepths: number[] = [];
  let prevBang = false, prevIdent = "";

  const isHex = (c: string) => /^[0-9a-fA-F]$/.test(c);
  const isIdentChar = (c: string) => /[A-Za-z0-9_-]/.test(c) || c.charCodeAt(0) >= 0x80;
  const readEscape = (): string => {
    i++; // consume backslash
    if (i >= n) return "\uFFFD";
    if (isHex(css[i]!)) {
      let hex = "";
      while (i < n && hex.length < 6 && isHex(css[i]!)) hex += css[i++]!;
      if (i < n && (css[i] === " " || css[i] === "\t" || css[i] === "\n" || css[i] === "\r" || css[i] === "\f")) {
        if (css[i] === "\r" && css[i + 1] === "\n") i += 2; else i++;
      }
      const cp = Number.parseInt(hex, 16);
      return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "\uFFFD" : String.fromCodePoint(cp);
    }
    return css[i++]!;
  };
  const skipWsAndComments = (): boolean => {
    while (i < n) {
      if (/\s/.test(css[i]!)) { i++; continue; }
      if (css[i] === "/" && css[i + 1] === "*") {
        const end = css.indexOf("*/", i + 2);
        if (end < 0) { problems.push("Unclosed CSS comment"); i = n; return false; }
        i = end + 2;
        continue;
      }
      break;
    }
    return true;
  };
  const readString = (quote: string): string => {
    let out = "";
    i++; // opening quote
    while (i < n) {
      const ch = css[i]!;
      if (ch === quote) { i++; return out; }
      if (ch === "\n" || ch === "\r" || ch === "\f") { problems.push("Unclosed CSS string"); return out; }
      if (ch === "\\") {
        const next = css[i + 1];
        if (next === "\n" || next === "\f") { i += 2; continue; }
        if (next === "\r") { i += css[i + 2] === "\n" ? 3 : 2; continue; }
        out += readEscape();
        continue;
      }
      out += ch; i++;
    }
    problems.push("Unclosed CSS string");
    return out;
  };
  const readIdent = (): string => {
    let out = "";
    while (i < n) {
      const ch = css[i]!;
      if (ch === "\\") {
        if (i + 1 < n && css[i + 1] !== "\n" && css[i + 1] !== "\r" && css[i + 1] !== "\f") out += readEscape();
        else break;
      } else if (isIdentChar(ch)) {
        out += ch; i++;
      } else break;
    }
    return out;
  };
  const checkUrl = (rawUrl: string, kind: string) => {
    const val = rawUrl.trim();
    if (!val) { problems.push(`Empty ${kind}() URL is not allowed`); return; }
    if (/[\x00-\x1f\x7f]/.test(val)) { problems.push(`Invalid control characters in ${kind}()`); return; }
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(val)) {
      problems.push(`External, absolute, or data URL in ${kind}() is not allowed`);
      return;
    }
    if (val.includes("..") || val.includes("\\") || val.includes("/") || val.includes("?") || val.includes("#")) {
      problems.push(`${kind}() must reference a flat local asset filename inside the theme pack`);
      return;
    }
    if (!SAFE_THEME_ASSET.test(val)) {
      problems.push(`${kind}("${val}") must reference an image or font file`);
      return;
    }
    if (!staticFiles.has(val)) problems.push(`${kind}("${val}") references missing theme asset "${val}"`);
  };

  while (i < n) {
    if (!skipWsAndComments()) break;
    if (i >= n) break;
    const loopStart = i;
    const ch = css[i]!;
    if (ch === '"' || ch === "'") {
      const val = readString(ch);
      if (imageSetDepths.length > 0 && imageSetDepths.at(-1) === parenDepth) checkUrl(val, "image-set");
      prevBang = false; prevIdent = "";
      continue;
    }
    if (ch === "{") { braceDepth++; i++; prevBang = false; prevIdent = ""; continue; }
    if (ch === "}") { braceDepth--; if (braceDepth < 0) problems.push("Unexpected closing brace }"); i++; prevBang = false; prevIdent = ""; continue; }
    if (ch === "(") { parenDepth++; i++; prevBang = false; prevIdent = ""; continue; }
    if (ch === ")") {
      if (imageSetDepths.at(-1) === parenDepth) imageSetDepths.pop();
      parenDepth--; if (parenDepth < 0) problems.push("Unexpected closing parenthesis )");
      i++; prevBang = false; prevIdent = ""; continue;
    }
    if (ch === "!") { prevBang = true; prevIdent = ""; i++; continue; }
    if (ch === ":") {
      if (prevIdent === "-moz-binding" || prevIdent === "behavior") problems.push(`Forbidden legacy CSS property "${prevIdent}"`);
      prevBang = false; prevIdent = ""; i++; continue;
    }
    if (ch === "@") {
      i++;
      const atName = readIdent().toLowerCase();
      if (atName === "import") problems.push("@import is not allowed in theme CSS");
      prevBang = false; prevIdent = "";
      continue;
    }
    if (ch === "\\" && (i + 1 >= n || css[i + 1] === "\n" || css[i + 1] === "\r" || css[i + 1] === "\f")) {
      problems.push("Incomplete CSS escape sequence");
      prevBang = false; prevIdent = ""; i++;
      continue;
    }
    if (ch === "\\" || isIdentChar(ch)) {
      const ident = readIdent().toLowerCase();
      if (i === loopStart) { problems.push("Invalid CSS token"); i++; continue; }
      if (prevBang && ident === "important") problems.push("!important is not allowed in theme CSS; themes load unlayered");
      prevBang = false;
      if (i < n && css[i] === "(") {
        i++; parenDepth++;
        if (ident === "url" || ident === "src") {
          if (!skipWsAndComments()) break;
          let target = "";
          if (i < n && (css[i] === '"' || css[i] === "'")) {
            target = readString(css[i]!);
            skipWsAndComments();
          } else {
            while (i < n && css[i] !== ")" && !/\s/.test(css[i]!)) {
              if (css[i] === "\\") target += readEscape();
              else if (css[i] === '"' || css[i] === "'" || css[i] === "(") { problems.push(`Malformed ${ident}() token`); i++; break; }
              else target += css[i++]!;
            }
            skipWsAndComments();
          }
          checkUrl(target, ident);
          if (i < n && css[i] === ")") { i++; parenDepth--; }
          else problems.push(`Unclosed ${ident}()`);
        } else if (ident === "expression") {
          problems.push("Legacy CSS expression() is not allowed");
        } else if (ident === "image-set" || ident === "-webkit-image-set") {
          imageSetDepths.push(parenDepth);
        }
        prevIdent = "";
      } else {
        prevIdent = ident;
      }
      continue;
    }
    prevBang = false; prevIdent = ""; i++;
  }
  if (braceDepth > 0) problems.push("Unclosed CSS block {");
  if (parenDepth > 0) problems.push("Unclosed CSS parenthesis (");
  return [...new Set(problems)];
}

export type ThemeDraftCheck = {
  ok: boolean;
  manifest?: z.output<typeof themeManifest>;
  css?: string;
  problems: string[];
};

export function validateThemeDraft(textFiles: ReadonlyMap<string, string>, staticFiles: ReadonlySet<string>): ThemeDraftCheck {
  const rawJson = textFiles.get("theme.json");
  const css = textFiles.get("theme.css");
  const problems: string[] = [];
  let manifest: z.output<typeof themeManifest> | undefined;
  if (!rawJson) problems.push("Missing theme.json");
  else {
    try { manifest = themeManifest.parse(parseJson(rawJson, "theme.json")); }
    catch (err) { problems.push(toFailure(err).message); }
  }
  if (css === undefined) problems.push("Missing theme.css");
  else problems.push(...validateThemeCss(css, staticFiles));
  return { ok: problems.length === 0, manifest, css, problems };
}

export function writeBlankThemeSnapshot(destDir: string, slug: string, lang: string, studioTexts: Texts): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const title = slug.split(/[-_]+/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : "")).join(" ") || "Custom Theme";
  const manifest = {
    title: { [lang]: title, ...(lang !== "en" ? { en: title } : {}) },
    modes: ["dark", "light"],
    settings: {
      accentTone: {
        type: "enum",
        label: { en: "Accent tone", ...(lang !== "en" ? { [lang]: translate(studioTexts, lang, "theme_setting_accent") ?? "Accent tone" } : {}) },
        options: ["violet", "amber", "teal"],
        default: "violet",
        attr: "data-theme-accent",
      },
    },
  };
  const css = [
    `/* ${title} - Pure-data Covel V3 Theme Pack (zero !important, zero @import) */`,
    ":root {",
    "  color-scheme: dark;",
    "  --ground: #10131a; --surface: #171b24; --raised: #1f2533; --header-bg: #11151e;",
    "  --text: #edf0f7; --muted: #9aa3b5; --accent: #9b87f5; --on-accent: #0f1218;",
    "  --line: #272d3d; --line-strong: #434d66; --radius: 0.65rem;",
    "  --stage-box-bg: rgb(23 27 36 / 0.9); --stage-box-border: var(--line-strong);",
    "}",
    'html[data-mode="light"] {',
    "  color-scheme: light;",
    "  --ground: #f5f6f9; --surface: #ffffff; --raised: #eaeef5; --header-bg: #f5f6f9;",
    "  --text: #161922; --muted: #586174; --accent: #5c49cc; --on-accent: #ffffff;",
    "  --line: #dbe0ea; --line-strong: #8c96aa;",
    "  --stage-box-bg: rgb(255 255 255 / 0.92); --stage-box-border: var(--line-strong);",
    "}",
    'html[data-theme-accent="amber"] { --accent: #e5a54b; }',
    'html[data-theme-accent="teal"] { --accent: #4ecdc4; }',
    "",
  ].join("\n");
  writeFileSync(join(destDir, "theme.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(destDir, "theme.css"), css);
}

export function copyThemeSnapshot(sourceDir: string, destDir: string, cloneTexts?: Texts): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(sourceDir)) {
    const src = join(sourceDir, name);
    const st = lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (name !== "theme.json" && name !== "theme.css" && !SAFE_THEME_ASSET.test(name)) continue;
    copyFileSync(src, join(destDir, name));
  }
  if (cloneTexts && existsSync(join(destDir, "theme.json"))) {
    try {
      const mf = parseJson(readFileSync(join(destDir, "theme.json"), "utf8"), "theme.json") as { title?: Record<string, string> };
      if (mf.title) {
        for (const [k, v] of Object.entries(mf.title)) {
          const suffix = translate(cloneTexts, k, "clone_suffix") ?? " (Remix)";
          mf.title[k] = `${v}${suffix}`;
        }
        writeFileSync(join(destDir, "theme.json"), `${JSON.stringify(mf, null, 2)}\n`);
      }
    } catch {}
  }
}

const escHtml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const escStyle = (s: string) => s.replace(/<\/style/gi, "<\\/style");

/** Builds a strictly script-free, nonce-CSP HTML preview page for a sandboxed `<iframe sandbox="">` Theme Studio preview. */
export function renderThemePreviewHtml(opts: {
  nonce: string;
  title: string;
  language?: string;
  texts?: Texts;
  mode: "dark" | "light";
  css: string;
  cssValid: boolean;
  safeMode: boolean;
  specs?: Record<string, ThemeSettingSpec>;
  settings?: Record<string, ThemeSettingValue>;
  problems?: readonly string[];
}): string {
  const lang = canonicalLanguage(opts.language ?? "en");
  const tr = (key: string, fallback: string, values?: Record<string, string | number>) =>
    (opts.texts && translate(opts.texts, lang, key, values)) || fallback;
  const attrs: string[] = [`data-mode="${opts.mode}"`, ...(opts.safeMode ? ['data-safe-mode="1"'] : [])];
  const cssVars: string[] = [];
  if (!opts.safeMode && opts.specs && opts.settings) {
    const { valid } = validateThemeSettings(opts.specs, opts.settings);
    for (const [key, spec] of Object.entries(opts.specs)) {
      const val = Object.hasOwn(valid, key) ? valid[key]! : spec.default;
      const formatted = spec.type === "number" ? `${val}${spec.unit ?? ""}` : String(val);
      if (spec.attr) attrs.push(`${spec.attr}="${escHtml(formatted)}"`);
      else if (spec.cssVar) cssVars.push(`${spec.cssVar}: ${formatted};`);
    }
  }
  const baseCss = `
    @layer base {
      :root { --ground:#0d0f14; --surface:#151820; --raised:#1c202b; --header-bg:#0e1016; --text:#edf0f5; --muted:#949cad; --accent:#9b87f5; --on-accent:#0d0f14; --line:#242834; --line-strong:#3d4354; --said-bg:#211f38; --said-line:#3a3464; --track:#232733; --fill:var(--accent); --radius:0.65rem; --radius-sm:0.4rem; --stage-box-bg:rgba(21,24,32,.9); --stage-box-border:var(--line-strong); --stage-speaker-bg:var(--accent); --stage-speaker-text:var(--on-accent); --sans:system-ui,-apple-system,sans-serif; --serif:Georgia,ui-serif,serif; }
      html[data-mode="light"] { --ground:#f6f7f9; --surface:#ffffff; --raised:#eceff4; --header-bg:#f6f7f9; --text:#151821; --muted:#586070; --accent:#5c49cc; --on-accent:#ffffff; --line:#dde1ea; --line-strong:#8b94a6; --said-bg:#edeafc; --said-line:#d4cdf7; --track:#e1e5ed; --stage-box-bg:rgba(255,255,255,.92); }
      * { box-sizing:border-box; margin:0; padding:0; }
      body { font:13px/1.6 var(--sans); background:var(--page-bg,var(--ground)); color:var(--text); padding:10px; display:flex; flex-direction:column; gap:10px; }
      [data-slot="topbar"] { display:flex; justify-content:space-between; align-items:center; padding:6px 10px; background:var(--header-bg); border:1px solid var(--line); border-radius:var(--radius-sm); font-weight:600; font-size:12px; }
      [data-slot="badge"] { padding:2px 7px; border-radius:999px; background:var(--accent); color:var(--on-accent); font-size:10px; font-weight:600; }
      [data-slot="prose-block"] { padding:10px 12px; background:var(--surface); border:1px solid var(--line); border-radius:var(--radius); font-family:var(--serif); }
      [data-slot="said-block"] { padding:6px 10px; background:var(--said-bg); border:1px solid var(--said-line); border-radius:var(--radius-sm); font-size:12px; }
      [data-slot="side-card"] { padding:10px 12px; background:var(--surface); border:1px solid var(--line); border-radius:var(--radius); display:flex; flex-direction:column; gap:6px; }
      [data-slot="side-card"] h2 { font-size:12px; font-weight:600; }
      [data-slot="meter-bar"] { display:flex; flex-direction:column; gap:3px; font-size:11px; color:var(--muted); }
      [data-slot="meter-bar"] progress { width:100%; height:6px; accent-color:var(--fill,var(--accent)); }
      [data-slot="choice-list"] { display:flex; flex-direction:column; gap:5px; }
      [data-slot="choice-btn"] { text-align:left; padding:6px 10px; background:var(--raised); color:var(--text); border:1px solid var(--line); border-radius:var(--radius-sm); font-size:12px; }
      [data-slot="stage-dialogue"] { padding:8px 10px; background:var(--stage-box-bg); border:1px solid var(--stage-box-border); border-radius:var(--stage-box-radius,var(--radius)); font-size:12px; }
      [data-slot="stage-speaker"] { display:inline-block; padding:1px 7px; margin-bottom:4px; border-radius:3px; background:var(--stage-speaker-bg); color:var(--stage-speaker-text); font-size:10px; font-weight:600; }
      .notice { padding:6px 10px; border-radius:6px; border:1px solid #d97706; background:rgba(217,119,6,.12); font-size:11px; }
    }
  `;
  const draftStyle = !opts.safeMode && opts.cssValid ? `<style nonce="${opts.nonce}">\n${escStyle(opts.css)}\n</style>` : "";
  // Apply declarative cssVar overrides AFTER draft theme.css so they override theme :root defaults just like documentElement.style.
  const overrideStyle = !opts.safeMode && cssVars.length > 0 ? `<style nonce="${opts.nonce}">:root { ${cssVars.join(" ")} }</style>` : "";
  const banner = opts.safeMode
    ? `<div class="notice">${escHtml(tr("preview_safe_notice", "Safe Mode active: draft theme CSS is disabled."))}</div>`
    : !opts.cssValid && opts.problems?.length
      ? `<div class="notice">${escHtml(tr("preview_css_paused", "Draft CSS paused: {reason}", { reason: opts.problems[0]! }))}</div>`
      : "";
  return `<!doctype html>
<html lang="${escHtml(lang)}" ${attrs.join(" ")}>
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${escHtml(opts.title)}</title><style nonce="${opts.nonce}">${baseCss}</style>${draftStyle}${overrideStyle}</head>
<body>
  ${banner}
  <div data-slot="topbar"><span>${escHtml(opts.title)}</span><span data-slot="badge">${opts.mode}</span></div>
  <article data-slot="prose-block"><p>${escHtml(tr("preview_sample_prose", "Salt mist drifts past the lantern glass while footsteps pause along the timber pier."))}</p></article>
  <div data-slot="said-block">${escHtml(tr("preview_sample_said", "I raise the brass lantern and listen for the tide bell."))}</div>
  <section data-slot="side-card"><h2>${escHtml(tr("preview_sample_ledger", "Ledger"))}</h2><div data-slot="meter-bar"><span>${escHtml(tr("preview_sample_meter", "Composure: 7 / 10"))}</span><progress max="10" value="7"></progress></div></section>
  <div data-slot="choice-list"><div data-slot="choice-btn">${escHtml(tr("preview_sample_choice_1", "Step onto the wet planks"))}</div><div data-slot="choice-btn">${escHtml(tr("preview_sample_choice_2", "Check the dispatch seal"))}</div></div>
  <div data-slot="stage-dialogue"><span data-slot="stage-speaker">${escHtml(tr("preview_sample_speaker", "Harbor Clerk"))}</span><p>${escHtml(tr("preview_sample_dialogue", "Keep your flame low until the fog bell rings."))}</p></div>
</body>
</html>`;
}

export function isAllowedPluginDraftPath(path: string): boolean {
  if (!path || path.includes("..") || path.includes("\\") || path.startsWith("/")) return false;
  return path === "plugin.json" || path === "world.json" || PLUGIN_CODE_PATH.test(path) || PLUGIN_TEXT_PATH.test(path);
}

export function computePluginDraftSnapshot(textFiles: ReadonlyMap<string, string>): { files: Map<string, Buffer>; digest: string } {
  const files = new Map<string, Buffer>();
  let size = 0;
  for (const [name, content] of textFiles) {
    if (!/\.[cm]?[jt]s$|^texts\/.*\.(json|md)$/.test(name)) continue;
    const bytes = Buffer.from(content, "utf8");
    if ((size += bytes.length) > limit.bytes) throw new Error("Plugin too large");
    files.set(name, bytes);
  }
  if (!files.has("index.ts")) throw new Error("Missing index.ts");
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    const bytes = files.get(name)!;
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
  }
  return { files, digest: hash.digest("hex") };
}

export type PluginStaticCheck = {
  ok: boolean;
  manifest?: z.output<typeof pluginManifest>;
  digest?: string;
  uses: string[];
  sensitive: string[];
  problems: string[];
};

function hasDefaultExport(source: string): boolean {
  const toks: string[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!, next = source[i + 1] ?? "";
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && next === "/") { i = source.indexOf("\n", i + 2); if (i < 0) break; continue; }
    if (ch === "/" && next === "*") { i = source.indexOf("*/", i + 2); if (i < 0) break; i += 2; continue; }
    if (ch === '"' || ch === "'" || ch === "`") {
      for (i++; i < source.length; i++) { if (source[i] === "\\") i++; else if (source[i] === ch) { i++; break; } }
      toks.push("STR"); continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[\w$]/.test(source[end]!)) end++;
      toks.push(source.slice(i, end)); i = end; continue;
    }
    toks.push(ch); i++;
  }
  for (let j = 0; j < toks.length - 1; j++) {
    if (toks[j] !== "export") continue;
    if (toks[j + 1] === "default") return true;
    if (toks[j + 1] === "{") {
      for (let k = j + 2; k < toks.length && toks[k] !== "}"; k++) {
        if (toks[k] === "as" && toks[k + 1] === "default") return true;
      }
    }
  }
  return false;
}

/** 100% static plugin draft analyzer: validates manifest, TS syntax, sandbox import allowlist, texts, and exact consent digest without executing code. */
export function validatePluginDraftStatic(textFiles: ReadonlyMap<string, string>): PluginStaticCheck {
  const problems: string[] = [];
  if (textFiles.size > MAX_PLUGIN_FILES) problems.push(`Too many plugin files (max ${MAX_PLUGIN_FILES})`);
  let totalBytes = 0;
  for (const [path, content] of textFiles) {
    if (!isAllowedPluginDraftPath(path)) problems.push(`Unsupported plugin path "${path}"`);
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_DATA_FILE_BYTES) problems.push(`${path} exceeds ${MAX_DATA_FILE_BYTES} bytes`);
    totalBytes += bytes;
  }
  if (totalBytes > limit.bytes) problems.push(`Plugin exceeds ${limit.bytes} bytes`);

  const rawManifest = textFiles.get("plugin.json");
  let manifest: z.output<typeof pluginManifest> | undefined;
  if (!rawManifest) problems.push("Missing plugin.json");
  else {
    try {
      manifest = pluginManifest.parse(parseJson(rawManifest, "plugin.json"));
      if (manifest.id.startsWith("official.")) problems.push(`Plugin id "${manifest.id}" cannot use reserved "official." prefix`);
    } catch (err) {
      problems.push(`plugin.json: ${toFailure(err).message}`);
    }
  }

  const indexCode = textFiles.get("index.ts");
  if (!indexCode) problems.push("Missing index.ts");
  else if (!hasDefaultExport(indexCode)) problems.push("index.ts must have a default export (export default definePlugin(...))");

  for (const [path, code] of textFiles) {
    if (!/\.[cm]?[jt]s$/.test(path)) continue;
    try { stripTypeScriptTypes(code); }
    catch (err) { problems.push(`${path}: syntax error (${toFailure(err).message})`); continue; }
    for (const spec of findModuleSpecifiers(code)) {
      if (spec === "#kernel" || spec === "zod") continue;
      if (spec.startsWith("#contracts/")) {
        if (!KNOWN_CONTRACTS.has(spec)) problems.push(`${path}: unknown contract import "${spec}"`);
        continue;
      }
      if (/^\.{1,2}\//.test(spec) && !spec.includes("\\")) {
        const resolved = posix.normalize(posix.join(posix.dirname(path), spec));
        if (resolved.startsWith("..") || !textFiles.has(resolved)) problems.push(`${path}: unresolved relative import "${spec}"`);
        continue;
      }
      problems.push(`${path}: import "${spec}" is not allowed in QuickJS sandbox (only #kernel, #contracts/*, zod, and local files)`);
    }
  }

  if (textFiles.has("world.json")) {
    try { parseJson(textFiles.get("world.json")!, "world.json"); }
    catch (err) { problems.push(`world.json: ${toFailure(err).message}`); }
  }

  const hasTexts = [...textFiles.keys()].some((k) => k.startsWith("texts/"));
  let digest: string | undefined;
  try {
    const snap = computePluginDraftSnapshot(textFiles);
    digest = snap.digest;
    if (hasTexts) readTexts("texts", snap.files);
  } catch (err) {
    if (indexCode) problems.push(toFailure(err).message);
  }

  const uses = (manifest?.uses ?? []).toSorted();
  const sensitive = [...new Set(uses.filter((u) => SENSITIVE_CONTRACTS.has(u)))];
  return { ok: problems.length === 0, manifest, digest, uses, sensitive, problems: [...new Set(problems)] };
}

/** Explicit user-confirmed ephemeral QuickJS dry-run bound to exact source digest; never touches trusted.json, real models, or disk. */
export async function runPluginDryRun(
  textFiles: ReadonlyMap<string, string>,
  confirmDigest: string,
  language: string,
  builtinPlugins: readonly Plugin[],
  builtinTexts: Record<string, Texts>,
): Promise<{ ok: boolean; digest: string; uses: string[]; summary: string; problems: string[] }> {
  const checked = validatePluginDraftStatic(textFiles);
  if (!checked.ok || !checked.manifest || !checked.digest) {
    return { ok: false, digest: checked.digest ?? "", uses: checked.uses, summary: "", problems: checked.problems };
  }
  if (confirmDigest !== checked.digest) {
    throw fail("conflict", "Plugin source changed since inspection; review the updated digest before running dry-run");
  }
  const snap = computePluginDraftSnapshot(textFiles);
  const hasTexts = [...snap.files.keys()].some((k) => k.startsWith("texts/"));
  const messages = hasTexts ? readTexts("texts", snap.files) : {};
  const { sandbox } = await import("./sandbox.ts");
  try {
    const plugin = await sandbox(checked.manifest.id, snap.digest, snap.files, messages);
    if (plugin.id !== checked.manifest.id || plugin.scope !== "game") {
      return { ok: false, digest: snap.digest, uses: checked.uses, summary: "", problems: [`Expected default export of game plugin ${checked.manifest.id}`] };
    }
    const actualUses = [...new Set(Object.values(plugin.uses).map((u) => u.contract.name))].sort();
    if (consent(snap.digest, checked.manifest.uses) !== consent(snap.digest, actualUses)) {
      return {
        ok: false,
        digest: snap.digest,
        uses: actualUses,
        summary: "",
        problems: [`plugin.json uses must list: ${actualUses.join(", ") || "(none)"}`],
      };
    }

    const lang = canonicalLanguage(language);
    const providesMain = plugin.provides.has("main@1");
    const peers = builtinPlugins.filter((p) => p.scope === "game");
    const kernel = createKernel({
      plugins: [storageMemory(), modelDemo(), ...peers, plugin],
      texts: { ...builtinTexts, ...(hasTexts ? { [plugin.id]: messages } : {}) },
    });
    const game = await kernel.create({
      id: "studio-plugin-dry-run",
      main: providesMain ? plugin.id : "official.narrator",
      plugins: providesMain ? [plugin.id] : ["official.narrator", plugin.id],
      language: lang,
      settings: providesMain ? {} : { "official.narrator": { world: "Isolated QuickJS dry-run harness." } },
    });
    const res1 = await game.resume();
    if (res1 && !res1.ok) return { ok: false, digest: snap.digest, uses: actualUses, summary: "", problems: [res1.error.message] };
    const views1 = await game.views();
    for (const v of views1) game.render(v, lang);
    const turn = await game.call("main@1/respond", { text: "I test the scene." });
    if (!turn.ok) return { ok: false, digest: snap.digest, uses: actualUses, summary: "", problems: [turn.error.message] };
    const views2 = await game.views();
    for (const v of views2) game.render(v, lang);
    const undone = await game.call("kernel@1/undo", null);
    if (!undone.ok) return { ok: false, digest: snap.digest, uses: actualUses, summary: "", problems: [undone.error.message] };
    return {
      ok: true,
      digest: snap.digest,
      uses: actualUses,
      summary: `${plugin.id} loaded in QuickJS (${views2.length} view block(s), 1 turn + undo passed).`,
      problems: [],
    };
  } catch (err) {
    return { ok: false, digest: snap.digest, uses: checked.uses, summary: "", problems: [toFailure(err).message] };
  }
}

export function writeBlankPluginSnapshot(destDir: string, slug: string, lang: string): void {
  mkdirSync(join(destDir, "texts", "en"), { recursive: true, mode: 0o700 });
  const idPart = slug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "plugin";
  const pluginId = `custom.${idPart}`;
  const title = slug.split(/[-_]+/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : "")).join(" ") || "Custom Plugin";
  const manifest = {
    id: pluginId,
    uses: ["changes@1"],
    title: { en: title, ...(lang !== "en" ? { [lang]: title } : {}) },
    summary: { en: "Custom game plugin drafted in Pack Studio." },
  };
  const indexTs = [
    'import { z } from "zod";',
    'import { definePlugin, every, view } from "#kernel";',
    'import { changes } from "#contracts/changes";',
    'import { review } from "#contracts/review";',
    'import { values } from "#contracts/values";',
    "",
    "export default definePlugin({",
    `  id: "${pluginId}",`,
    "  state: { turn: z.int().default(1) },",
    "  uses: { listeners: every(changes) },",
    "})",
    "  .provide(values, {",
    '    values: async (_, ctx) => ({ turn: await ctx.state.get("turn") }),',
    "  })",
    "  .provide(review, {",
    "    async review({ news }, ctx) {",
    '      if (!news.startsWith("[player]")) return null;',
    '      const before = await ctx.state.get("turn");',
    "      const now = before + 1;",
    '      await ctx.state.set("turn", now);',
    '      for (const listener of ctx.use.listeners) await listener.changed({ id: "turn", before, now });',
    "      return null;",
    "    },",
    "  })",
    "  .provide(view, {",
    "    async show(_, ctx) {",
    '      const text = { key: "status", values: { turn: await ctx.state.get("turn") } };',
    '      return [{ place: "panel" as const, block: { type: "text" as const, text } }];',
    "    },",
    "  });",
    "",
  ].join("\n");
  writeFileSync(join(destDir, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(destDir, "index.ts"), indexTs);
  writeFileSync(join(destDir, "texts", "en", "texts.json"), `${JSON.stringify({ status: "Turn {turn}" }, null, 2)}\n`);
  if (lang !== "en" && /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(lang)) {
    mkdirSync(join(destDir, "texts", lang), { recursive: true, mode: 0o700 });
    writeFileSync(join(destDir, "texts", lang, "texts.json"), `${JSON.stringify({ status: "Turn {turn}" }, null, 2)}\n`);
  }
}

export function copyPluginSnapshot(sourceDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const ent of readdirSync(sourceDir, { recursive: true, withFileTypes: true })) {
    if (ent.isSymbolicLink() || !ent.isFile()) continue;
    const abs = join(ent.parentPath, ent.name);
    const rel = relative(sourceDir, abs).split(sep).join("/");
    if (!isAllowedPluginDraftPath(rel)) continue;
    const dst = join(destDir, rel);
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    copyFileSync(abs, dst);
  }
}

type SavePackOpts = {
  mode: "create" | "update";
  gamesFile?: string;
  expectedVersion?: string;
  commitWrap?: CommitWrap;
  hooks?: CommitHooks;
  beforeCommit?: () => void;
};

async function commitStagedDir(
  packsDir: string,
  slug: string,
  staged: string,
  tmpRoot: string,
  title: Record<string, string>,
  opts: SavePackOpts,
  editableCheck: (folder: string, root: string) => boolean,
) {
  const root = assertRealPacksDir(packsDir, opts.mode === "create");
  const target = join(root, slug);
  const runCommit = () => {
    let keepBackup = false;
    try {
      return withPackLock(root, opts.gamesFile, () => {
        opts.beforeCommit?.();
        const doRename = opts.hooks?.rename ?? renameSync;
        const backup = join(tmpRoot, ".prev");
        if (opts.mode === "create") {
          if (readdirSync(root).some((n) => n.toLowerCase() === slug.toLowerCase())) throw fail("conflict", `Pack "${slug}" already exists`);
          doRename(staged, target);
        } else {
          const prevDirId = dirIdentity(target);
          if (!prevDirId || !editableCheck(target, root)) throw fail("not_allowed", `Pack "${slug}" is not editable`);
          if (opts.expectedVersion && packFolderVersion(root, slug) !== opts.expectedVersion) {
            throw fail("conflict", `Pack "${slug}" changed while editing; reload and try again`);
          }
          const nextDirId = dirIdentity(staged);
          if (!nextDirId) throw fail("unavailable", `Could not inspect pack "${slug}"`);
          doRename(target, backup);
          try { doRename(staged, target); } catch (err) {
            try { doRename(backup, target); } catch { keepBackup = true; throw fail("unavailable", `Failed to update pack "${slug}" and restore backup; previous copy preserved at ${backup}`); }
            throw err;
          }
          try {
            updateManagedPackDirId({ packsDir: root, slug, gamesPath: opts.gamesFile, prevDirId, nextDirId, title: pick(title, "en") ?? Object.values(title)[0], hooks: opts.hooks });
          } catch (err) {
            try { doRename(target, staged); doRename(backup, target); } catch { keepBackup = true; throw fail("unavailable", `Failed to update install record for "${slug}"; previous copy preserved at ${backup}`); }
            throw err;
          }
        }
        const files: string[] = [];
        for (const ent of readdirSync(target, { recursive: true, withFileTypes: true })) {
          if (ent.isFile()) files.push(relative(target, join(ent.parentPath, ent.name)).split(sep).join("/"));
        }
        return { id: slug, folder: target, files: files.sort(), title };
      });
    } finally {
      if (!keepBackup) rmSync(tmpRoot, { recursive: true, force: true });
    }
  };
  return opts.commitWrap ? await opts.commitWrap(runCommit) : runCommit();
}

export async function saveThemeDraft(
  packsDir: string,
  slug: string,
  baseDir: string,
  textFiles: ReadonlyMap<string, string>,
  staticFiles: ReadonlySet<string>,
  opts: SavePackOpts,
) {
  ensureThemeSlug(slug);
  const checked = validateThemeDraft(textFiles, staticFiles);
  if (!checked.ok || !checked.manifest) throw fail("invalid_input", checked.problems.join("\n"));
  const root = assertRealPacksDir(packsDir, opts.mode === "create");
  const tmpRoot = mkdtempSync(join(dirname(root), ".covel-studio-theme-"));
  const staged = join(tmpRoot, slug);
  let ownsTmp = true;
  try {
    mkdirSync(staged, { mode: 0o700 });
    if (existsSync(baseDir)) {
      for (const name of readdirSync(baseDir)) {
        if (!SAFE_THEME_ASSET.test(name)) continue;
        const src = join(baseDir, name);
        const st = lstatSync(src);
        if (!st.isSymbolicLink() && st.isFile()) copyFileSync(src, join(staged, name));
      }
    }
    writeFileSync(join(staged, "theme.json"), `${JSON.stringify(checked.manifest, null, 2)}\n`, { flag: "wx" });
    writeFileSync(join(staged, "theme.css"), checked.css!, { flag: "wx" });
    const single = findPacks({ packs: tmpRoot });
    if (single.errors.size > 0 || !single.themes.has(slug)) {
      throw fail("invalid_input", [...single.errors.values()].join("\n") || "Invalid theme pack");
    }
    ownsTmp = false;
    return await commitStagedDir(packsDir, slug, staged, tmpRoot, checked.manifest.title, opts, isEditableThemePack);
  } catch (err) {
    if (ownsTmp) rmSync(tmpRoot, { recursive: true, force: true });
    throw err;
  }
}

export async function savePluginDraft(
  packsDir: string,
  slug: string,
  textFiles: ReadonlyMap<string, string>,
  opts: SavePackOpts,
) {
  ensurePluginPackSlug(slug);
  const checked = validatePluginDraftStatic(textFiles);
  if (!checked.ok || !checked.manifest || !checked.digest) throw fail("invalid_input", checked.problems.join("\n"));
  const root = assertRealPacksDir(packsDir, opts.mode === "create");
  const expectedTarget = resolve(root, slug);
  const checkUniquePluginId = () => {
    const existingPacks: Packs = findPacks({ packs: root });
    const existingOwner = existingPacks.plugins.get(checked.manifest!.id);
    if (existingOwner && resolve(existingOwner.folder) !== expectedTarget) {
      throw fail("conflict", `Plugin id "${checked.manifest!.id}" is already provided by another pack`);
    }
  };
  checkUniquePluginId();
  const tmpRoot = mkdtempSync(join(dirname(root), ".covel-studio-plugin-"));
  const staged = join(tmpRoot, slug);
  let ownsTmp = true;
  try {
    mkdirSync(staged, { mode: 0o700 });
    for (const [rel, content] of textFiles) {
      if (!isAllowedPluginDraftPath(rel)) continue;
      const dst = join(staged, rel);
      mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
      writeFileSync(dst, content, { flag: "wx" });
    }
    const single = findPacks({ packs: tmpRoot });
    if (single.errors.size > 0 || !single.plugins.has(checked.manifest.id)) {
      throw fail("invalid_input", [...single.errors.values()].join("\n") || "Invalid plugin pack");
    }
    ownsTmp = false;
    const committed = await commitStagedDir(packsDir, slug, staged, tmpRoot, checked.manifest.title, {
      ...opts,
      beforeCommit: () => {
        opts.beforeCommit?.();
        checkUniquePluginId();
      },
    }, isEditablePluginPack);
    // Explicitly NEVER writes trusted.json: the user must review digest + uses in Settings -> Permissions.
    return { ...committed, pluginId: checked.manifest.id, digest: checked.digest, uses: checked.uses, needsConsent: true as const };
  } catch (err) {
    if (ownsTmp) rmSync(tmpRoot, { recursive: true, force: true });
    throw err;
  }
}
