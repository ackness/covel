import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { findPacks } from "../cli/packs.ts";
import {
  DEFAULT_THEME_ID,
  THEME_ID_RE,
  appearanceCssVars,
  applyAppearanceToElement,
  applyThemeSettingsToElement,
  clearThemeSettingsFromElement,
  colorToHex,
  contrastRatio,
  enforceSafeModeOnDocument,
  exportCustomThemeJson,
  importCustomThemeJson,
  isAlignedStep,
  isSafeMode,
  isSafeModeUrl,
  isValidThemeId,
  listScopedAppearances,
  loadAppearance,
  loadCustomThemes,
  loadScopedAppearance,
  loadThemeSettings,
  migrateScopedAppearance,
  resolveEffectiveAppearance,
  resolveThemeSelection,
  resolveThemeSettings,
  sanitizeColor,
  sanitizeThemeSettingValues,
  saveScopedAppearance,
  saveThemeSettings,
  setSafeMode,
  slugThemeId,
  stripColorOverrides,
  validateOverrides,
  validateScopedAppearance,
  validateThemeSettingsByTheme,
  type KnownThemeInfo,
  type StorageLike,
  type ThemeSettingTargetElement,
} from "../web/shared/appearance.ts";
import {
  applyTrialOverlay,
  createThemeLinkSwapper,
  planImportedThemeTrial,
  type ThemeLinkLike,
  type ThemeSwapDocLike,
} from "../web-ui/src/lib/theme-rescue.ts";
import { memStore } from "./plugin-harness.ts";

function fakeElement(): ThemeSettingTargetElement & { attrs: Map<string, string>; vars: Map<string, string>; dataset: Record<string, string | undefined> } {
  const attrs = new Map<string, string>();
  const vars = new Map<string, string>();
  return {
    attrs, vars, dataset: {},
    setAttribute: (k, v) => void attrs.set(k, v),
    removeAttribute: (k) => void attrs.delete(k),
    getAttributeNames: () => [...attrs.keys()],
    style: {
      get length() { return vars.size; },
      item: (i) => [...vars.keys()][i] ?? "",
      setProperty: (k, v) => void vars.set(k, v),
      removeProperty: (k) => (vars.delete(k), ""),
    },
  };
}

test("all 6 handcrafted themes load via findPacks with 4 langs, dual modes, settings, and zero external URLs or !important", async () => {
  const packs = findPacks();
  assert.equal(packs.errors.size, 0);
  const expected = ["breeze-stage", "default", "gallery", "ink-mist", "lantern-chronicle", "midnight-dossier"];
  assert.deepEqual([...packs.themes.keys()].sort(), expected);
  for (const id of expected) {
    const theme = packs.themes.get(id)!;
    assert.ok(theme.title.en && theme.title.zh && theme.title.ja && theme.title.ru);
    assert.deepEqual([...theme.modes].sort(), ["dark", "light"]);
    assert.ok(theme.settings && Object.keys(theme.settings).length >= 2);
    const css = await readFile(join(theme.folder, "theme.css"), "utf8");
    assert.doesNotMatch(css, /url\s*\(|@import|https?:\/\/|!important/i);
    if (id === "default" || id === "breeze-stage") {
      assert.doesNotMatch(css, /\[data-slot="floating-panel"\][^}]*border\s*:\s*0/i);
    }
    if (id === "midnight-dossier") {
      assert.match(css, /\[data-slot="choice-btn"\][^}]*border\s*:\s*1px solid var\(--line-strong\)/);
    }
  }
  assert.equal(packs.worlds.get("mistport")?.theme, "ink-mist");
  assert.equal(packs.worlds.get("lantern-barrow")?.theme, "lantern-chronicle");
  assert.equal(packs.worlds.get("last-train")?.theme, "midnight-dossier");
  assert.equal(packs.worlds.get("haruka-academy")?.theme, "breeze-stage");
  assert.deepEqual(packs.worlds.get("haruka-academy")?.themePresets?.gallery, { tone: "coastal" });
  assert.deepEqual(packs.worlds.get("lantern-barrow")?.themePresets?.gallery, { tone: "limestone" });
  assert.deepEqual(packs.worlds.get("last-train")?.themePresets?.gallery, { tone: "iron" });
  assert.deepEqual(packs.worlds.get("mistport")?.themePresets?.gallery, { tone: "slate" });
  for (const wid of ["haruka-academy", "lantern-barrow", "last-train", "mistport"]) {
    assert.ok((packs.worlds.get(wid)?.gallery?.length ?? 0) >= 5, wid);
  }
});

test("color sanitization, override validation, custom theme import/export, WCAG contrast, and localStorage caps work safely", (t) => {
  assert.equal(sanitizeColor("#AbC"), "#aabbcc");
  assert.equal(sanitizeColor("#1f2e3d"), "#1f2e3d");
  assert.equal(sanitizeColor("rgb(12, 34, 56)"), "rgb(12, 34, 56)");
  assert.equal(sanitizeColor("hsl(210 40% 50% / 0.8)"), "hsl(210 40% 50% / 0.8)");
  assert.equal(colorToHex("rgb(255, 16, 0)", "#000000"), "#ff1000");
  for (const bad of [
    "url(https://evil.example/a.png)", 'url("http://127.0.0.1/x")', "url(data:image/svg+xml,<svg/>)",
    "@import 'https://evil.example/x.css'", "javascript:alert(1)", "expression(alert(1))",
    "#fff; background: url(https://evil.example/x)", "#112233} body { background: red }",
    "#12345", "red", "rgb(1,,2,3)", "rgb(1, 2 3)", "rgb(300, 0, 0)", "hsl(400, 50%, 50%)", "hsl(210, 40, 50)", "rgb(12, 34, 56 / 0.5)",
  ]) assert.equal(sanitizeColor(bad), undefined, bad);

  assert.equal(validateOverrides({ font: "serif", fontSize: 18, lineHeight: 1.75, spacing: 1.2, ground: "#10141c", accent: "#e8b054" }, true).ok, true);
  for (const bad of [{ fontSize: 99 }, { fontSize: 8 }, { lineHeight: 3.5 }, { spacing: 0.2 }, { font: "Comic Sans" }, { backgroundImage: "url(https://evil.example)" }]) {
    assert.equal(validateOverrides(bad, true).ok, false);
  }

  for (const payload of [
    JSON.stringify({ name: "Evil", base: "panel", overrides: { ground: "url(https://evil.example/bg.png)" } }),
    JSON.stringify({ name: "Evil", base: "panel", overrides: { accent: "url(http://127.0.0.1:8080/leak)" } }),
    JSON.stringify({ name: "Evil", base: "panel", overrides: { text: "data:text/css,body{color:red}" } }),
    JSON.stringify({ name: "@import https://evil.example/x.css", base: "panel", overrides: {} }),
    JSON.stringify({ name: "Evil", base: "panel", css: "body { background: url(https://evil.example/x); }" }),
    JSON.stringify({ name: "Evil", base: "panel", overrides: { ground: "#000; } body { background: red }" } }),
    JSON.stringify({ name: "Evil", base: "../stage", overrides: {} }),
    JSON.stringify({ name: "Evil", base: "panel", overrides: { accent: "javascript:alert(1)" } }),
    '{"name":"Proto","base":"panel","__proto__":{"polluted":true},"overrides":{}}',
    JSON.stringify({ name: "Huge", base: "panel", overrides: { ground: "#111111" }, pad: "x".repeat(20_000) }),
    "not json at all",
  ]) assert.equal(importCustomThemeJson(payload).ok, false);

  const imported = importCustomThemeJson(
    JSON.stringify({
      covelTheme: 1, name: "Harbor Dusk", base: "paper", mode: "dark",
      overrides: { font: "classic", fontSize: 19, lineHeight: 1.8, spacing: 1.15, ground: "#151822", surface: "#1f2433", text: "#f0ece4", accent: "#f5d76e" },
    }),
    ["harbor-dusk"],
  );
  assert.ok(imported.ok && imported.theme.id === "harbor-dusk-2" && imported.theme.base === "paper" && imported.theme.mode === "dark");
  const again = importCustomThemeJson(exportCustomThemeJson(imported.theme));
  assert.ok(again.ok);
  assert.deepEqual(again.theme.overrides, imported.theme.overrides);
  const cjk = importCustomThemeJson(JSON.stringify({ covelTheme: 1, name: "\u6d77\u98ce\u4e3b\u9898", base: "aurora", overrides: { accent: "#f095b4" } }));
  assert.ok(cjk.ok && cjk.theme.id === "theme");

  // WCAG --on-accent, alpha compositing, colorToHex, contrastRatio, applyAppearanceToElement, and explicit default font reset.
  const brightVars = appearanceCssVars(imported.theme.overrides);
  assert.equal(brightVars["--on-accent"], "#111318");
  assert.equal(brightVars["--story-size"], "19px");
  assert.equal(brightVars["--story-leading"], "1.8");
  assert.equal(brightVars["--story-gap"], "1.15");
  for (const [ov, expectedOn] of [
    [{ accent: "#223366" }, "#ffffff"], [{ accent: "rgb(13, 14, 18)" }, "#ffffff"], [{ accent: "rgb(95% 92% 70%)" }, "#111318"],
    [{ accent: "hsl(220, 25%, 12%)" }, "#ffffff"], [{ accent: "hsl(50 90% 75%)" }, "#111318"], [{ accent: "#808080" }, "#111318"],
    [{ accent: "#777" }, "#000000"], [{ accent: "#757575" }, "#ffffff"],
    [{ ground: "#0d0e12", accent: "rgb(255 255 255 / 0.2)" }, "#ffffff"], [{ ground: "#ffffff", accent: "rgb(0 0 0 / 0.2)" }, "#111318"],
  ] as const) assert.equal(appearanceCssVars(ov)["--on-accent"], expectedOn);
  assert.ok(contrastRatio("#777777", "#000000") > 4.6 && contrastRatio("#757575", "#ffffff") > 4.6);
  for (const c of ["hsl(0 0% 50%)", "hsl(0, 0%, 50%)", "rgb(50% 50% 50%)"]) assert.equal(colorToHex(c, "#0d0e12"), "#808080");
  for (const c of ["rgb(255 255 255 / 0.5)", "hsl(0 0% 100% / 50%)", "rgba(255, 255, 255, 0.5)"]) assert.equal(colorToHex(c, "#0d0e12", "#000000"), "#808080");
  assert.equal(contrastRatio("hsl(0 0% 50%)", "hsl(0 0% 50%)"), 1);
  assert.ok(contrastRatio("#000000", "rgb(255 255 255 / 0.5)") > 5.2 && contrastRatio("#000000", "rgb(255 255 255 / 0.5)") < 5.4);
  assert.ok(contrastRatio("#000000", "hsl(0 0% 100% / 50%)") > 5.2 && contrastRatio("hsl(0 0% 100% / 50%)", "#000000", "#000000") > 5.2);
  assert.ok(contrastRatio("#000000", "#ffffff") > 20.9 && contrastRatio("rgb(13, 14, 18)", "#ffffff") > 18);
  assert.equal(contrastRatio("not-a-color", "#ffffff"), 1);

  const el = fakeElement();
  applyAppearanceToElement(el, imported.theme.overrides);
  assert.equal(el.vars.get("--ground"), "#151822");
  assert.equal(el.vars.get("--accent"), "#f5d76e");
  applyAppearanceToElement(el, {});
  assert.equal(el.vars.size, 0);
  const withDefault = validateOverrides({ font: "default" }, true);
  assert.deepEqual(withDefault, { ok: true, value: { font: "default" } });
  assert.equal(appearanceCssVars({ ...imported.theme.overrides, ...(withDefault.ok ? withDefault.value : {}) })["--story-font"], undefined);

  // Strict localStorage reads drop unknown fields & oversized payloads.
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const ls = memStore();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: ls });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else delete (globalThis as Record<string, unknown>).localStorage;
  });
  ls.setItem("appearance", JSON.stringify({ fontSize: 18, css: "body{color:red}", pad: "x".repeat(500) }));
  assert.deepEqual(loadAppearance(), {});
  ls.setItem("customThemes", JSON.stringify([
    { id: "bad", name: "Bad", base: "panel", css: "body{}", overrides: { fontSize: 18 }, extra: "x".repeat(2000) },
    { id: "bad-url", name: "BadUrl", base: "panel", overrides: { accent: "url(foo)" } },
    { id: "good", name: "Good", base: "panel", overrides: { fontSize: 19 } },
  ]));
  assert.deepEqual(loadCustomThemes().map((x) => x.id), ["good"]);
  ls.setItem("customThemes", JSON.stringify([{ id: "huge", name: "Huge", base: "panel", overrides: {}, pad: "x".repeat(70_000) }]));
  assert.deepEqual(loadCustomThemes(), []);
});

test("theme selection fallback, 5-layer settings, scopes, Safe Mode, step alignment, reserved IDs, write caps, and migration", () => {
  const themes: KnownThemeInfo[] = [
    { id: "default", modes: ["dark", "light"], settings: { accent: { type: "enum", label: "Accent", options: ["violet", "ocean"], default: "violet", attr: "data-theme-accent" } } },
    {
      id: "lantern-chronicle", modes: ["dark", "light"],
      settings: {
        chronicleRules: { type: "boolean", label: "Rules", default: true, attr: "data-theme-rules" },
        lanternGlow: { type: "number", label: "Glow", default: 18, min: 0, max: 35, unit: "%", cssVar: "--theme-glow" },
        tint: { type: "color", label: "Tint", default: "#e2ae57", cssVar: "--theme-tint" },
      },
    },
  ];

  assert.deepEqual({ a: resolveThemeSelection(themes, "book", "lantern-chronicle", []).active, f: resolveThemeSelection(themes, "book", "lantern-chronicle", []).fellBackFrom }, { a: DEFAULT_THEME_ID, f: "book" });
  assert.equal(resolveThemeSelection(themes, "custom:gone", "lantern-chronicle", []).fellBackFrom, "custom:gone");
  const oldBase = resolveThemeSelection(themes, "custom:dusk", "lantern-chronicle", [{ id: "dusk", name: "Dusk", base: "paper", overrides: { accent: "#e2ae57" } }]);
  assert.ok(oldBase.active === DEFAULT_THEME_ID && oldBase.custom?.id === "dusk" && oldBase.fellBackFrom === "paper");
  assert.equal(resolveThemeSelection(themes, "follow", "uninstalled-pack", []).fellBackFrom, "uninstalled-pack");
  assert.deepEqual(stripColorOverrides({ font: "serif", fontSize: 19, lineHeight: 1.8, spacing: 1.2, ground: "#111", surface: "#222", text: "#eee", accent: "#fa0" }), { font: "serif", fontSize: 19, lineHeight: 1.8, spacing: 1.2 });

  const specs = themes[1]!.settings!;
  const resolved = resolveThemeSettings(specs, {
    worldDefaults: { lanternGlow: 20, chronicleRules: true }, global: { lanternGlow: 24, tint: "#336699" },
    world: { chronicleRules: false }, game: { lanternGlow: 30, tint: "url(https://evil.example/a)" },
  });
  assert.deepEqual(resolved, { chronicleRules: false, lanternGlow: 30, tint: "#336699" });

  const el = fakeElement();
  el.attrs.set("data-user-keep", "yes");
  el.vars.set("--story-size", "18px");
  applyThemeSettingsToElement(el, specs, resolved);
  assert.equal(el.attrs.get("data-theme-rules"), "false");
  assert.equal(el.vars.get("--theme-glow"), "30%");
  assert.equal(el.vars.get("--theme-tint"), "#336699");
  applyThemeSettingsToElement(el, themes[0]!.settings, { accent: "ocean" });
  assert.equal(el.attrs.get("data-theme-rules"), undefined);
  assert.equal(el.vars.get("--theme-glow"), undefined);
  assert.equal(el.attrs.get("data-theme-accent"), "ocean");
  assert.equal(el.attrs.get("data-user-keep"), "yes");
  assert.equal(el.vars.get("--story-size"), "18px");
  clearThemeSettingsFromElement(el);
  assert.equal(el.attrs.get("data-theme-accent"), undefined);

  const store = memStore();
  saveThemeSettings({ "lantern-chronicle": { lanternGlow: 22 } }, store);
  saveScopedAppearance("world", "lantern-barrow", { mode: "light", overrides: { fontSize: 18 }, themeSettings: { "lantern-chronicle": { chronicleRules: false } } }, store);
  saveScopedAppearance("game", "save-1", { overrides: { lineHeight: 1.9 }, themeSettings: { "lantern-chronicle": { lanternGlow: 32 } } }, store);
  saveScopedAppearance("world", "../evil", { mode: "dark" }, store);
  assert.equal(loadScopedAppearance("world", "../evil", store), undefined);
  assert.deepEqual(Object.keys(listScopedAppearances("world", store)), ["lantern-barrow"]);

  const eff = resolveEffectiveAppearance({
    themes, globalTheme: "follow", globalMode: "dark", globalOverrides: { font: "serif", fontSize: 16 },
    globalThemeSettings: loadThemeSettings(store), worldTheme: "lantern-chronicle", worldThemeSettings: { lanternGlow: 20 },
    worldScope: loadScopedAppearance("world", "lantern-barrow", store), gameScope: loadScopedAppearance("game", "save-1", store), customThemes: [],
  });
  assert.equal(eff.resolution.active, "lantern-chronicle");
  assert.equal(eff.mode, "light");
  assert.deepEqual(eff.overrides, { font: "serif", fontSize: 18, lineHeight: 1.9 });
  assert.deepEqual(eff.themeSettings, { chronicleRules: false, lanternGlow: 32, tint: "#e2ae57" });
  assert.equal(eff.useWorldStyle, true);

  // Per-world themePresets apply when a non-bound theme (like gallery) is active, while Global/World/Save overrides still win.
  const galleryThemes = [
    ...themes,
    { id: "gallery", modes: ["dark", "light"] as ("dark" | "light")[], settings: { tone: { type: "enum" as const, label: "Tone", options: ["monochrome", "coastal", "limestone"], default: "monochrome", attr: "data-theme-tone" } } },
  ];
  const presetEff = resolveEffectiveAppearance({
    themes: galleryThemes, globalTheme: "gallery", globalMode: "dark",
    worldTheme: "lantern-chronicle", worldThemePresets: { gallery: { tone: "limestone" } }, customThemes: [],
  });
  assert.equal(presetEff.resolution.active, "gallery");
  assert.equal(presetEff.useWorldStyle, false);
  assert.deepEqual(presetEff.themeSettings, { tone: "limestone" });
  const presetGlobalOverride = resolveEffectiveAppearance({
    themes: galleryThemes, globalTheme: "gallery", globalMode: "dark", globalThemeSettings: { gallery: { tone: "coastal" } },
    worldTheme: "lantern-chronicle", worldThemePresets: { gallery: { tone: "limestone" } }, customThemes: [],
  });
  assert.deepEqual(presetGlobalOverride.themeSettings, { tone: "coastal" });

  // Safe Mode helpers & DOM stylesheet unload.
  assert.equal(isSafeModeUrl("?safe=1"), true);
  assert.equal(isSafeModeUrl("?foo=bar&safe=true"), true);
  assert.equal(isSafeModeUrl("?safe=0"), false);
  const session = memStore();
  assert.equal(isSafeMode({ search: "", store: session }), false);
  setSafeMode(true, session);
  assert.equal(isSafeMode({ search: "", store: session }), true);
  setSafeMode(false, session);
  assert.equal(isSafeMode({ search: "?safe=1", store: session }), true);
  // In-memory rescue stays authoritative even when sessionStorage throws SecurityError.
  const prevSessionDesc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get() { throw new Error("SecurityError: storage denied"); },
  });
  try {
    setSafeMode(true);
    assert.equal(isSafeMode({ search: "" }), true);
    setSafeMode(false);
    assert.equal(isSafeMode({ search: "" }), false);
  } finally {
    setSafeMode(false);
    if (prevSessionDesc) Object.defineProperty(globalThis, "sessionStorage", prevSessionDesc);
    else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  }
  const safeEl = fakeElement();
  safeEl.dataset.theme = "lantern-chronicle";
  safeEl.dataset.mode = "light";
  safeEl.attrs.set("data-theme-rules", "true");
  safeEl.vars.set("--theme-glow", "20%");
  safeEl.vars.set("--ground", "#000000");
  let removed = 0;
  enforceSafeModeOnDocument({ documentElement: safeEl, head: { querySelectorAll: () => [{ remove: () => void removed++ }, { remove: () => void removed++ }] } });
  assert.ok(removed === 2 && safeEl.dataset.theme === undefined && safeEl.dataset.safeMode === "1" && safeEl.dataset.mode === "light" && safeEl.attrs.size === 0 && safeEl.vars.size === 0);

  // Step alignment, unified theme IDs, reserved ID skipping, 16,384 write caps, and atomic scoped migration.
  assert.ok(isAlignedStep(18, 2) && !isAlignedStep(17, 2) && isAlignedStep(0.15, 0.05) && !isAlignedStep(0.17, 0.05));
  const blurSpecs = { glassBlur: { type: "number" as const, label: "Blur", default: 18, min: 8, max: 28, step: 2, unit: "px" as const, cssVar: "--theme-blur" } };
  assert.deepEqual(sanitizeThemeSettingValues(blurSpecs, { glassBlur: 17 }), {});
  assert.deepEqual(sanitizeThemeSettingValues(blurSpecs, { glassBlur: 20 }), { glassBlur: 20 });
  assert.deepEqual(resolveThemeSettings(blurSpecs, { worldDefaults: { glassBlur: 16 }, global: { glassBlur: 17 }, game: { glassBlur: 19 } }), { glassBlur: 16 });
  const blurEl = fakeElement();
  applyThemeSettingsToElement(blurEl, blurSpecs, { glassBlur: 17 });
  assert.equal(blurEl.vars.get("--theme-blur"), "18px");

  assert.ok(THEME_ID_RE.test("breeze-stage") && !THEME_ID_RE.test("Extra_Theme"));
  assert.equal(validateScopedAppearance({ theme: "Extra_Theme" }, true).ok, false);
  assert.equal(validateScopedAppearance({ theme: "custom:follow" }, true).ok, false);
  assert.equal(validateScopedAppearance({ theme: "follow" }, true).ok, true);
  for (const badTs of [{ Extra_Theme: { accent: "ocean" } }, { follow: { accent: "ocean" } }, { prototype: { accent: "ocean" } }]) {
    assert.equal(validateThemeSettingsByTheme(badTs, true).ok, false);
  }
  assert.deepEqual(sanitizeThemeSettingValues(blurSpecs, { prototype: 10 }), {});
  for (const name of ["Follow", "Prototype", "constructor"]) {
    const id = slugThemeId(name);
    assert.ok(isValidThemeId(id) && id !== name.toLowerCase());
  }
  assert.equal(slugThemeId("Follow", ["theme"]), "theme-2");
  const followImport = importCustomThemeJson(JSON.stringify({ covelTheme: 1, name: "Follow", base: "default", overrides: {} }));
  assert.ok(followImport.ok && isValidThemeId(followImport.theme.id) && validateScopedAppearance({ theme: `custom:${followImport.theme.id}` }, true).ok);

  const oversizedTs: Record<string, Record<string, string>> = {};
  for (let i = 0; i < 13; i++) oversizedTs[`theme${i}`] = Object.fromEntries(Array.from({ length: 32 }, (_, j) => [`k${j}`, "a".repeat(32)]));
  const oversizedScope = { themeSettings: oversizedTs };
  assert.ok(JSON.stringify(oversizedScope).length > 16_384);
  assert.equal(validateThemeSettingsByTheme(oversizedTs, true).ok, false);
  assert.equal(validateScopedAppearance(oversizedScope, true).ok, false);
  const capStore = memStore();
  assert.equal(saveScopedAppearance("game", "g-cap", { theme: "ink-mist" }, capStore), true);
  assert.equal(saveScopedAppearance("game", "g-cap", oversizedScope, capStore), false);
  assert.deepEqual(loadScopedAppearance("game", "g-cap", capStore), { theme: "ink-mist" });
  assert.equal(saveThemeSettings({ default: { accent: "ocean" } }, capStore), true);
  assert.equal(saveThemeSettings(oversizedTs, capStore), false);
  assert.deepEqual(loadThemeSettings(capStore), { default: { accent: "ocean" } });

  const migStore = memStore();
  saveScopedAppearance("game", "old-save", { theme: "ink-mist", mode: "light" }, migStore);
  assert.equal(migrateScopedAppearance("game", "old-save", "new-save", migStore), true);
  assert.equal(loadScopedAppearance("game", "old-save", migStore), undefined);
  assert.deepEqual(loadScopedAppearance("game", "new-save", migStore), { theme: "ink-mist", mode: "light" });
  saveScopedAppearance("game", "src-2", { theme: "breeze-stage" }, migStore);
  assert.equal(migrateScopedAppearance("game", "src-2", "new-save", migStore), false);
  const flakyStore: StorageLike = { getItem: (k) => migStore.getItem(k), setItem: () => { throw new Error("QuotaExceededError"); }, removeItem: (k) => migStore.removeItem(k) };
  assert.equal(migrateScopedAppearance("game", "src-2", "dst-fail", flakyStore), false);
  assert.deepEqual(loadScopedAppearance("game", "src-2", migStore), { theme: "breeze-stage" });
  for (const dst of ["prototype", "../escape", "src-2"]) assert.equal(migrateScopedAppearance("game", "src-2", dst, migStore), false);
});

test("theme stylesheet swapper preserves working CSS on error and imported external themes stage through Layer-3 trial", async () => {
  const headNodes: ThemeLinkLike[] = [];
  const doc: ThemeSwapDocLike = {
    createElement() {
      const node: ThemeLinkLike = {
        rel: "", href: "", dataset: {}, onload: null, onerror: null,
        getAttribute: (name) => (name === "href" ? node.href : null),
        remove: () => { const i = headNodes.indexOf(node); if (i >= 0) headNodes.splice(i, 1); },
      };
      return node;
    },
    head: {
      append: (n) => void headNodes.push(n),
      querySelectorAll: () => [...headNodes],
    },
  };
  const swapper = createThemeLinkSwapper();
  let applied = 0;

  // 1. Initial load succeeds.
  const first = swapper.swap(doc, ["/themes/default/theme.css"], () => { applied++; });
  assert.equal(headNodes.length, 1);
  headNodes[0]!.onload?.();
  assert.equal(await first, "loaded");
  assert.equal(applied, 1);

  // 2. Broken theme swap fails: removes candidate link, keeps working CSS, skips onReady.
  const broken = swapper.swap(doc, ["/themes/ext-broken/theme.css"], () => { applied++; });
  assert.equal(headNodes.length, 2);
  headNodes[1]!.onerror?.();
  assert.equal(await broken, "failed");
  assert.equal(applied, 1);
  assert.deepEqual(headNodes.map((n) => n.href), ["/themes/default/theme.css"]);

  // 3. Retrying the same theme later creates a fresh <link> and replaces old CSS only on onload.
  const retry = swapper.swap(doc, ["/themes/ext-broken/theme.css"], () => { applied++; });
  assert.equal(headNodes.length, 2);
  headNodes[1]!.onload?.();
  assert.equal(await retry, "loaded");
  assert.equal(applied, 2);
  assert.deepEqual(headNodes.map((n) => n.href), ["/themes/ext-broken/theme.css"]);

  // 4. Imported/restored external or custom theme changes route through Layer-3 trial while preserving prior theme.
  const knownThemes: KnownThemeInfo[] = [
    { id: "default", modes: ["dark", "light"] },
    { id: "ink-mist", modes: ["dark", "light"] },
    { id: "ext-neon", modes: ["dark"] },
  ];
  const baseInput = {
    themes: knownThemes,
    globalTheme: "default",
    storedGlobalTheme: "default",
    globalMode: "dark" as const,
    globalOverrides: { fontSize: 16 },
    globalThemeSettings: {},
    customThemes: [],
  };
  const extPlan = planImportedThemeTrial({ ...baseInput, bundle: { theme: "ext-neon", appearance: { accent: "#ff0055" } } });
  assert.equal(extPlan.trial?.scope, "global");
  assert.equal(extPlan.trial?.theme, "ext-neon");
  assert.equal(extPlan.applyBundle.theme, "default");
  assert.deepEqual(extPlan.applyBundle.appearance, { fontSize: 16 });

  const customPlan = planImportedThemeTrial({
    ...baseInput,
    bundle: { theme: "custom:dusk", customThemes: [{ id: "dusk", name: "Dusk", base: "default", overrides: { accent: "#e8b054" } }] },
  });
  assert.equal(customPlan.trial?.theme, "custom:dusk");
  assert.equal(customPlan.applyBundle.theme, "default");
  assert.equal(customPlan.applyBundle.customThemes, undefined, "unconfirmed customThemes must be held back until Keep");
  assert.equal(customPlan.trial?.customThemes?.[0]?.id, "dusk");
  assert.equal(customPlan.trial?.pendingCommit?.bundle.customThemes?.[0]?.id, "dusk");

  // Replacing an existing custom theme definition with an external base holds back customThemes and previews via trial.
  const existingCustom = { id: "dusk", name: "Dusk", base: "default", overrides: { accent: "#226688" } };
  const replacedCustom = { id: "dusk", name: "Dusk", base: "ext-neon", overrides: { accent: "#ff0055" } };
  const replacePlan = planImportedThemeTrial({
    ...baseInput,
    globalTheme: "custom:dusk",
    storedGlobalTheme: "custom:dusk",
    customThemes: [existingCustom],
    bundle: { theme: "custom:dusk", customThemes: [replacedCustom] },
  });
  assert.equal(replacePlan.trial?.theme, "custom:dusk");
  assert.equal(replacePlan.applyBundle.customThemes?.[0]?.base, "default");
  assert.equal(replacePlan.trial?.customThemes?.[0]?.base, "ext-neon");

  // Multi-scope bundle setting BOTH global and world external themes holds back BOTH scopes together.
  const multiScopePlan = planImportedThemeTrial({
    ...baseInput,
    world: { id: "mistport", theme: "ink-mist", scope: { theme: "ink-mist" } },
    allWorldAppearances: { mistport: { theme: "ink-mist" } },
    bundle: { theme: "ext-neon", worldAppearances: { mistport: { theme: "ext-neon", mode: "light" } } },
  });
  assert.equal(multiScopePlan.trial?.scope, "world");
  assert.equal(multiScopePlan.trial?.mode, "light");
  assert.equal(multiScopePlan.applyBundle.theme, "default");
  assert.deepEqual(multiScopePlan.applyBundle.worldAppearances?.mistport, { theme: "ink-mist" });
  assert.equal(multiScopePlan.trial?.pendingCommit?.bundle.theme, "ext-neon");

  // Scoped world trial carries mode so a dark world importing a light external theme previews in light mode.
  const lightWorldPlan = planImportedThemeTrial({
    ...baseInput,
    themes: [...knownThemes, { id: "ext-dual", modes: ["dark", "light"] }],
    world: { id: "mistport", theme: "ink-mist", scope: { theme: "ink-mist", mode: "dark" } },
    bundle: { worldAppearances: { mistport: { theme: "ext-dual", mode: "light", overrides: { fontSize: 20 } } } },
  });
  assert.equal(lightWorldPlan.trial?.scope, "world");
  assert.equal(lightWorldPlan.trial?.scopeId, "mistport");
  assert.equal(lightWorldPlan.trial?.theme, "ext-dual");
  assert.equal(lightWorldPlan.trial?.mode, "light");
  assert.deepEqual(lightWorldPlan.applyBundle.worldAppearances?.mistport, { theme: "ink-mist", mode: "dark" });
  const overlayedWorld = applyTrialOverlay(
    {
      globalTheme: "default",
      globalMode: "dark",
      globalOverrides: {},
      worldId: "mistport",
      worldScope: { theme: "ink-mist", mode: "dark" },
    },
    lightWorldPlan.trial,
  );
  assert.equal(overlayedWorld.worldScope?.mode, "light");

  assert.equal(planImportedThemeTrial({ ...baseInput, bundle: { theme: "ink-mist" } }).trial, null);
  const safeModePlan = planImportedThemeTrial({ ...baseInput, safeMode: true, bundle: { theme: "ext-neon" } });
  assert.equal(safeModePlan.trial, null);
  assert.equal(safeModePlan.applyBundle.theme, "default", "Safe Mode import must never persist unconfirmed external theme");
});
