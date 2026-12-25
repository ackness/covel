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

test("all 5 handcrafted themes load cleanly via findPacks with 4 languages, dual modes, declarative settings, and zero external URLs", async () => {
  const packs = findPacks();
  assert.equal(packs.errors.size, 0);
  const expected = ["breeze-stage", "default", "ink-mist", "lantern-chronicle", "midnight-dossier"];
  assert.deepEqual([...packs.themes.keys()].sort(), expected);
  for (const id of expected) {
    const theme = packs.themes.get(id);
    assert.ok(theme, `missing theme ${id}`);
    assert.ok(theme.title.en && theme.title.zh && theme.title.ja && theme.title.ru, `${id} should have en/zh/ja/ru titles`);
    assert.deepEqual([...theme.modes].sort(), ["dark", "light"], `${id} should support light and dark modes`);
    assert.ok(theme.settings && Object.keys(theme.settings).length >= 2, `${id} should declare >= 2 theme settings`);
    const css = await readFile(join(theme.folder, "theme.css"), "utf8");
    assert.doesNotMatch(css, /url\s*\(|@import|https?:\/\//i, `${id} theme.css must not load external resources`);
    assert.doesNotMatch(css, /!important/i, `${id} theme.css must not use !important`);
  }
  assert.equal(packs.worlds.get("mistport")?.theme, "ink-mist");
  assert.equal(packs.worlds.get("lantern-barrow")?.theme, "lantern-chronicle");
  assert.equal(packs.worlds.get("last-train")?.theme, "midnight-dossier");
  assert.equal(packs.worlds.get("haruka-academy")?.theme, "breeze-stage");
});

test("sanitizeColor and validateOverrides allow only safe tokens and bounded numeric values", () => {
  assert.equal(sanitizeColor("#AbC"), "#aabbcc");
  assert.equal(sanitizeColor("#1f2e3d"), "#1f2e3d");
  assert.equal(sanitizeColor("rgb(12, 34, 56)"), "rgb(12, 34, 56)");
  assert.equal(sanitizeColor("hsl(210 40% 50% / 0.8)"), "hsl(210 40% 50% / 0.8)");
  assert.equal(colorToHex("rgb(255, 16, 0)", "#000000"), "#ff1000");

  for (const bad of [
    "url(https://evil.example/a.png)",
    'url("http://127.0.0.1/x")',
    "url(data:image/svg+xml,<svg/>)",
    "@import 'https://evil.example/x.css'",
    "javascript:alert(1)",
    "expression(alert(1))",
    "#fff; background: url(https://evil.example/x)",
    "#112233} body { background: red }",
    "#12345",
    "red",
    "rgb(1,,2,3)",
    "rgb(1, 2 3)",
    "rgb(300, 0, 0)",
    "hsl(400, 50%, 50%)",
    "hsl(210, 40, 50)",
    "rgb(12, 34, 56 / 0.5)",
  ]) {
    assert.equal(sanitizeColor(bad), undefined, `should reject ${bad}`);
  }

  const good = validateOverrides({ font: "serif", fontSize: 18, lineHeight: 1.75, spacing: 1.2, ground: "#10141c", accent: "#e8b054" }, true);
  assert.equal(good.ok, true);

  assert.equal(validateOverrides({ fontSize: 99 }, true).ok, false);
  assert.equal(validateOverrides({ fontSize: 8 }, true).ok, false);
  assert.equal(validateOverrides({ lineHeight: 3.5 }, true).ok, false);
  assert.equal(validateOverrides({ spacing: 0.2 }, true).ok, false);
  assert.equal(validateOverrides({ font: "Comic Sans" }, true).ok, false);
  assert.equal(validateOverrides({ backgroundImage: "url(https://evil.example)" }, true).ok, false);
});

test("importCustomThemeJson rejects external URLs, @import, data URIs, CSS breakouts, unknown keys and oversized payloads", () => {
  const maliciousPayloads = [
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
  ];
  for (const payload of maliciousPayloads) {
    const result = importCustomThemeJson(payload);
    assert.equal(result.ok, false, `must reject payload: ${payload.slice(0, 80)}`);
  }
});

test("exportCustomThemeJson round-trips cleanly, deduplicates IDs, computes contrast and cleans up removed CSS vars", () => {
  const imported = importCustomThemeJson(
    JSON.stringify({
      covelTheme: 1,
      name: "Harbor Dusk",
      base: "paper",
      mode: "dark",
      overrides: { font: "classic", fontSize: 19, lineHeight: 1.8, spacing: 1.15, ground: "#151822", surface: "#1f2433", text: "#f0ece4", accent: "#f5d76e" },
    }),
    ["harbor-dusk"],
  );
  assert.equal(imported.ok, true);
  if (!imported.ok) return;
  assert.equal(imported.theme.id, "harbor-dusk-2");
  assert.equal(imported.theme.base, "paper");
  assert.equal(imported.theme.mode, "dark");

  const exported = exportCustomThemeJson(imported.theme);
  const again = importCustomThemeJson(exported);
  assert.equal(again.ok, true);
  if (again.ok) assert.deepEqual(again.theme.overrides, imported.theme.overrides);

  // Non-ASCII (CJK) custom theme names validate cleanly and fall back to safe ASCII slug IDs.
  const cjk = importCustomThemeJson(JSON.stringify({ covelTheme: 1, name: "\u6d77\u98ce\u4e3b\u9898", base: "aurora", overrides: { accent: "#f095b4" } }));
  assert.equal(cjk.ok, true);
  if (cjk.ok) assert.equal(cjk.theme.id, "theme");

  // Bright yellow accent yields dark --on-accent; dark accent yields white --on-accent.
  const brightVars = appearanceCssVars(imported.theme.overrides);
  assert.equal(brightVars["--on-accent"], "#111318");
  assert.equal(brightVars["--story-size"], "19px");
  assert.equal(brightVars["--story-leading"], "1.8");
  assert.equal(brightVars["--story-gap"], "1.15");
  const darkVars = appearanceCssVars({ accent: "#223366" });
  assert.equal(darkVars["--on-accent"], "#ffffff");
  assert.equal(appearanceCssVars({ accent: "rgb(13, 14, 18)" })["--on-accent"], "#ffffff");
  assert.equal(appearanceCssVars({ accent: "rgb(95% 92% 70%)" })["--on-accent"], "#111318");
  assert.equal(appearanceCssVars({ accent: "hsl(220, 25%, 12%)" })["--on-accent"], "#ffffff");
  assert.equal(appearanceCssVars({ accent: "hsl(50 90% 75%)" })["--on-accent"], "#111318");
  assert.equal(appearanceCssVars({ accent: "#808080" })["--on-accent"], "#111318");
  // Mid-gray #777 sits in the band where #111318 is only 4.16:1 and #ffffff is 4.48:1, while #000000 achieves 4.69:1 AA.
  assert.equal(appearanceCssVars({ accent: "#777" })["--on-accent"], "#000000");
  assert.ok(contrastRatio("#777777", "#000000") > 4.6);
  assert.equal(appearanceCssVars({ accent: "#757575" })["--on-accent"], "#ffffff");
  assert.ok(contrastRatio("#757575", "#ffffff") > 4.6);
  // Translucent accents composite over actual background before choosing --on-accent.
  assert.equal(appearanceCssVars({ ground: "#0d0e12", accent: "rgb(255 255 255 / 0.2)" })["--on-accent"], "#ffffff");
  assert.equal(appearanceCssVars({ ground: "#ffffff", accent: "rgb(0 0 0 / 0.2)" })["--on-accent"], "#111318");
  // Unified parser converts HSL, percentage RGB, and alpha colors into accurate hex & composited WCAG contrast ratios.
  assert.equal(colorToHex("hsl(0 0% 50%)", "#0d0e12"), "#808080");
  assert.equal(colorToHex("hsl(0, 0%, 50%)", "#0d0e12"), "#808080");
  assert.equal(colorToHex("rgb(50% 50% 50%)", "#0d0e12"), "#808080");
  assert.equal(colorToHex("rgb(255 255 255 / 0.5)", "#0d0e12", "#000000"), "#808080");
  assert.equal(colorToHex("hsl(0 0% 100% / 50%)", "#0d0e12", "#000000"), "#808080");
  assert.equal(colorToHex("rgba(255, 255, 255, 0.5)", "#0d0e12", "#000000"), "#808080");
  assert.equal(contrastRatio("hsl(0 0% 50%)", "hsl(0 0% 50%)"), 1);
  const halfWhiteOnBlack = contrastRatio("#000000", "rgb(255 255 255 / 0.5)");
  assert.ok(halfWhiteOnBlack > 5.2 && halfWhiteOnBlack < 5.4, `expected ~5.32:1, got ${halfWhiteOnBlack}`);
  const halfHslOnBlack = contrastRatio("#000000", "hsl(0 0% 100% / 50%)");
  assert.ok(halfHslOnBlack > 5.2 && halfHslOnBlack < 5.4, `expected ~5.32:1, got ${halfHslOnBlack}`);
  const translucentBg = contrastRatio("hsl(0 0% 100% / 0.5)", "#000000", "#000000");
  assert.ok(translucentBg > 5.2 && translucentBg < 5.4, `expected ~5.32:1, got ${translucentBg}`);
  assert.ok(contrastRatio("#000000", "#ffffff") > 20.9);
  assert.ok(contrastRatio("rgb(13, 14, 18)", "#ffffff") > 18);
  assert.equal(contrastRatio("not-a-color", "#ffffff"), 1);

  // applyAppearanceToElement sets active vars and removes cleared vars.
  const map = new Map<string, string>();
  const target = {
    style: {
      setProperty: (k: string, v: string) => void map.set(k, v),
      removeProperty: (k: string) => (map.delete(k), ""),
    },
  };
  applyAppearanceToElement(target, imported.theme.overrides);
  assert.equal(map.get("--ground"), "#151822");
  assert.equal(map.get("--accent"), "#f5d76e");
  applyAppearanceToElement(target, {});
  assert.equal(map.size, 0);

  // #16: explicit "default" font override persists and clears --story-font when merged over a custom theme font.
  const withDefault = validateOverrides({ font: "default" }, true);
  assert.deepEqual(withDefault, { ok: true, value: { font: "default" } });
  const merged = { ...imported.theme.overrides, ...(withDefault.ok ? withDefault.value : {}) };
  assert.equal(appearanceCssVars(merged)["--story-font"], undefined);
});

test("localStorage theme and appearance reads enforce strict schema and size caps", (t) => {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
  t.after(() => {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else delete (globalThis as Record<string, unknown>).localStorage;
  });

  // Unknown fields or css drop the entire stored object/theme rather than partially loading fontSize.
  data.set("appearance", JSON.stringify({ fontSize: 18, css: "body{color:red}", pad: "x".repeat(500) }));
  assert.deepEqual(loadAppearance(), {});

  data.set("customThemes", JSON.stringify([
    { id: "bad", name: "Bad", base: "panel", css: "body{}", overrides: { fontSize: 18 }, extra: "x".repeat(2000) },
    { id: "bad-url", name: "BadUrl", base: "panel", overrides: { accent: "url(foo)" } },
    { id: "good", name: "Good", base: "panel", overrides: { fontSize: 19 } },
  ]));
  const themes = loadCustomThemes();
  assert.deepEqual(themes.map((item) => item.id), ["good"]);

  // Oversized localStorage customThemes payload is ignored cleanly.
  data.set("customThemes", JSON.stringify([{ id: "huge", name: "Huge", base: "panel", overrides: {}, pad: "x".repeat(70_000) }]));
  assert.deepEqual(loadCustomThemes(), []);
});

function makeMemStore(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get length() { return data.size; },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function makeFakeElement(): ThemeSettingTargetElement & {
  attrs: Map<string, string>;
  vars: Map<string, string>;
  dataset: Record<string, string | undefined>;
} {
  const attrs = new Map<string, string>();
  const vars = new Map<string, string>();
  return {
    attrs,
    vars,
    dataset: {},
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

test("resolveThemeSelection gracefully falls back to default, preserves typography via stripColorOverrides, and layers declarative settings + scopes", () => {
  const themes: KnownThemeInfo[] = [
    {
      id: "default",
      modes: ["dark", "light"],
      settings: { accent: { type: "enum", label: "Accent", options: ["violet", "ocean"], default: "violet", attr: "data-theme-accent" } },
    },
    {
      id: "lantern-chronicle",
      modes: ["dark", "light"],
      settings: {
        chronicleRules: { type: "boolean", label: "Rules", default: true, attr: "data-theme-rules" },
        lanternGlow: { type: "number", label: "Glow", default: 18, min: 0, max: 35, unit: "%", cssVar: "--theme-glow" },
        tint: { type: "color", label: "Tint", default: "#e2ae57", cssVar: "--theme-tint" },
      },
    },
  ];

  // Legacy removed theme falls back cleanly to `default` and reports fellBackFrom.
  const legacy = resolveThemeSelection(themes, "book", "lantern-chronicle", []);
  assert.equal(legacy.active, DEFAULT_THEME_ID);
  assert.equal(legacy.fellBackFrom, "book");

  // Missing custom theme and custom theme with removed base both fall back cleanly.
  const missingCustom = resolveThemeSelection(themes, "custom:gone", "lantern-chronicle", []);
  assert.equal(missingCustom.active, DEFAULT_THEME_ID);
  assert.equal(missingCustom.fellBackFrom, "custom:gone");

  const customOldBase = resolveThemeSelection(themes, "custom:dusk", "lantern-chronicle", [
    { id: "dusk", name: "Dusk", base: "paper", overrides: { accent: "#e2ae57" } },
  ]);
  assert.equal(customOldBase.active, DEFAULT_THEME_ID);
  assert.equal(customOldBase.custom?.id, "dusk");
  assert.equal(customOldBase.fellBackFrom, "paper");

  // Follow mode with unknown world theme falls back to `default` and reports fellBackFrom.
  const missingWorldTheme = resolveThemeSelection(themes, "follow", "uninstalled-pack", []);
  assert.equal(missingWorldTheme.active, DEFAULT_THEME_ID);
  assert.equal(missingWorldTheme.fellBackFrom, "uninstalled-pack");

  // stripColorOverrides preserves typography while clearing colors.
  assert.deepEqual(
    stripColorOverrides({ font: "serif", fontSize: 19, lineHeight: 1.8, spacing: 1.2, ground: "#111", surface: "#222", text: "#eee", accent: "#fa0" }),
    { font: "serif", fontSize: 19, lineHeight: 1.8, spacing: 1.2 },
  );

  // 5-layer declarative themeSettings precedence: spec default <- world.themeSettings <- global <- world scope <- game scope.
  const specs = themes[1]!.settings!;
  const resolved = resolveThemeSettings(specs, {
    worldDefaults: { lanternGlow: 20, chronicleRules: true },
    global: { lanternGlow: 24, tint: "#336699" },
    world: { chronicleRules: false },
    game: { lanternGlow: 30, tint: "url(https://evil.example/a)" },
  });
  assert.deepEqual(resolved, { chronicleRules: false, lanternGlow: 30, tint: "#336699" });

  // DOM apply writes only whitelisted --theme-* / data-theme-* and cleans stale theme attrs/vars on theme switch.
  const el = makeFakeElement();
  el.attrs.set("data-user-keep", "yes");
  el.vars.set("--story-size", "18px");
  applyThemeSettingsToElement(el, specs, resolved);
  assert.equal(el.attrs.get("data-theme-rules"), "false");
  assert.equal(el.vars.get("--theme-glow"), "30%");
  assert.equal(el.vars.get("--theme-tint"), "#336699");

  // Switching to `default` removes lantern-chronicle's stale attrs/vars while preserving non-theme attrs/vars.
  applyThemeSettingsToElement(el, themes[0]!.settings, { accent: "ocean" });
  assert.equal(el.attrs.get("data-theme-rules"), undefined);
  assert.equal(el.vars.get("--theme-glow"), undefined);
  assert.equal(el.attrs.get("data-theme-accent"), "ocean");
  assert.equal(el.attrs.get("data-user-keep"), "yes");
  assert.equal(el.vars.get("--story-size"), "18px");

  clearThemeSettingsFromElement(el);
  assert.equal(el.attrs.get("data-theme-accent"), undefined);
  assert.equal(el.attrs.get("data-user-keep"), "yes");

  // Scoped storage persistence & resolveEffectiveAppearance across Global / World / Game.
  const store = makeMemStore();
  saveThemeSettings({ "lantern-chronicle": { lanternGlow: 22 } }, store);
  saveScopedAppearance("world", "lantern-barrow", { mode: "light", overrides: { fontSize: 18 }, themeSettings: { "lantern-chronicle": { chronicleRules: false } } }, store);
  saveScopedAppearance("game", "save-1", { overrides: { lineHeight: 1.9 }, themeSettings: { "lantern-chronicle": { lanternGlow: 32 } } }, store);
  saveScopedAppearance("world", "../evil", { mode: "dark" }, store);
  assert.equal(loadScopedAppearance("world", "../evil", store), undefined);
  assert.deepEqual(Object.keys(listScopedAppearances("world", store)), ["lantern-barrow"]);

  const eff = resolveEffectiveAppearance({
    themes,
    globalTheme: "follow",
    globalMode: "dark",
    globalOverrides: { font: "serif", fontSize: 16 },
    globalThemeSettings: loadThemeSettings(store),
    worldTheme: "lantern-chronicle",
    worldThemeSettings: { lanternGlow: 20 },
    worldScope: loadScopedAppearance("world", "lantern-barrow", store),
    gameScope: loadScopedAppearance("game", "save-1", store),
    customThemes: [],
  });
  assert.equal(eff.resolution.active, "lantern-chronicle");
  assert.equal(eff.mode, "light");
  assert.deepEqual(eff.overrides, { font: "serif", fontSize: 18, lineHeight: 1.9 });
  assert.deepEqual(eff.themeSettings, { chronicleRules: false, lanternGlow: 32, tint: "#e2ae57" });
  assert.equal(eff.useWorldStyle, true);
});

test("Safe Mode helpers detect ?safe=1 or session flag and physically unload theme stylesheets and overrides", () => {
  assert.equal(isSafeModeUrl("?safe=1"), true);
  assert.equal(isSafeModeUrl("?foo=bar&safe=true"), true);
  assert.equal(isSafeModeUrl("?safe=0"), false);
  assert.equal(isSafeModeUrl(""), false);

  const session = makeMemStore();
  assert.equal(isSafeMode({ search: "", store: session }), false);
  setSafeMode(true, session);
  assert.equal(isSafeMode({ search: "", store: session }), true);
  setSafeMode(false, session);
  assert.equal(isSafeMode({ search: "", store: session }), false);
  assert.equal(isSafeMode({ search: "?safe=1", store: session }), true);

  const el = makeFakeElement();
  el.dataset.theme = "lantern-chronicle";
  el.dataset.mode = "light";
  el.attrs.set("data-theme-rules", "true");
  el.vars.set("--theme-glow", "20%");
  el.vars.set("--ground", "#000000");
  let removed = 0;
  const links = [{ remove: () => void removed++ }, { remove: () => void removed++ }];
  enforceSafeModeOnDocument({ documentElement: el, head: { querySelectorAll: () => links } });
  assert.equal(removed, 2);
  assert.equal(el.dataset.theme, undefined);
  assert.equal(el.dataset.safeMode, "1");
  assert.equal(el.dataset.mode, "light");
  assert.equal(el.attrs.size, 0);
  assert.equal(el.vars.size, 0);
});

test("numeric step alignment (origin 0), unified theme ID validation, prototype rejection, and safe scoped appearance migration", () => {
  // #12: step-misaligned numeric values are dropped cleanly so parent values inherit instead of writing misaligned CSS vars.
  assert.equal(isAlignedStep(18, 2), true);
  assert.equal(isAlignedStep(17, 2), false);
  assert.equal(isAlignedStep(0.15, 0.05), true);
  assert.equal(isAlignedStep(0.17, 0.05), false);

  const blurSpecs = {
    glassBlur: { type: "number" as const, label: "Blur", default: 18, min: 8, max: 28, step: 2, unit: "px" as const, cssVar: "--theme-blur" },
  };
  assert.deepEqual(sanitizeThemeSettingValues(blurSpecs, { glassBlur: 17 }), {});
  assert.deepEqual(sanitizeThemeSettingValues(blurSpecs, { glassBlur: 20 }), { glassBlur: 20 });
  assert.deepEqual(
    resolveThemeSettings(blurSpecs, { worldDefaults: { glassBlur: 16 }, global: { glassBlur: 17 }, game: { glassBlur: 19 } }),
    { glassBlur: 16 },
  );
  const el = makeFakeElement();
  applyThemeSettingsToElement(el, blurSpecs, { glassBlur: 17 });
  assert.equal(el.vars.get("--theme-blur"), "18px");

  // #13 & prototype/follow rejection: uppercase/underscore theme IDs, "follow" as theme ID, and "prototype" keys are rejected consistently.
  assert.equal(THEME_ID_RE.test("breeze-stage"), true);
  assert.equal(THEME_ID_RE.test("Extra_Theme"), false);
  assert.equal(validateScopedAppearance({ theme: "Extra_Theme" }, true).ok, false);
  assert.equal(validateScopedAppearance({ theme: "custom:follow" }, true).ok, false);
  assert.equal(validateScopedAppearance({ theme: "follow" }, true).ok, true);
  assert.equal(validateThemeSettingsByTheme({ Extra_Theme: { accent: "ocean" } }, true).ok, false);
  assert.equal(validateThemeSettingsByTheme({ follow: { accent: "ocean" } }, true).ok, false);
  assert.equal(validateThemeSettingsByTheme({ prototype: { accent: "ocean" } }, true).ok, false);
  assert.deepEqual(sanitizeThemeSettingValues(blurSpecs, { prototype: 10 }), {});

  // #13: slugThemeId & importCustomThemeJson skip reserved theme IDs ("follow", "prototype", "constructor").
  for (const name of ["Follow", "Prototype", "constructor"]) {
    const id = slugThemeId(name);
    assert.equal(isValidThemeId(id), true, `slugThemeId(${name}) must be a valid theme id, got ${id}`);
    assert.notEqual(id, name.toLowerCase());
  }
  assert.equal(slugThemeId("Follow", ["theme"]), "theme-2");
  const followImport = importCustomThemeJson(JSON.stringify({ covelTheme: 1, name: "Follow", base: "default", overrides: {} }));
  assert.equal(followImport.ok, true);
  if (followImport.ok) {
    assert.equal(isValidThemeId(followImport.theme.id), true);
    assert.equal(validateScopedAppearance({ theme: `custom:${followImport.theme.id}` }, true).ok, true);
  }

  // #2: write cap matches 16,384-char read cap so oversized scoped/global themeSettings never write an unreadable key.
  const oversizedThemeSettings: Record<string, Record<string, string>> = {};
  for (let i = 0; i < 13; i++) {
    oversizedThemeSettings[`theme${i}`] = Object.fromEntries(Array.from({ length: 32 }, (_, j) => [`k${j}`, "a".repeat(32)]));
  }
  const oversizedScope = { themeSettings: oversizedThemeSettings };
  assert.ok(JSON.stringify(oversizedScope).length > 16_384);
  assert.equal(validateThemeSettingsByTheme(oversizedThemeSettings, true).ok, false);
  assert.equal(validateScopedAppearance(oversizedScope, true).ok, false);
  const capStore = makeMemStore();
  assert.equal(saveScopedAppearance("game", "g-cap", { theme: "ink-mist" }, capStore), true);
  assert.equal(saveScopedAppearance("game", "g-cap", oversizedScope, capStore), false);
  assert.deepEqual(loadScopedAppearance("game", "g-cap", capStore), { theme: "ink-mist" });
  assert.equal(saveThemeSettings({ default: { accent: "ocean" } }, capStore), true);
  assert.equal(saveThemeSettings(oversizedThemeSettings, capStore), false);
  assert.deepEqual(loadThemeSettings(capStore), { default: { accent: "ocean" } });

  // #8: migrateScopedAppearance writes new key first, deletes old key on success, and keeps old key if setItem fails.
  const store = makeMemStore();
  saveScopedAppearance("game", "old-save", { theme: "ink-mist", mode: "light" }, store);
  assert.equal(migrateScopedAppearance("game", "old-save", "new-save", store), true);
  assert.equal(loadScopedAppearance("game", "old-save", store), undefined);
  assert.deepEqual(loadScopedAppearance("game", "new-save", store), { theme: "ink-mist", mode: "light" });

  // Does not clobber existing target appearance.
  saveScopedAppearance("game", "src-2", { theme: "breeze-stage" }, store);
  assert.equal(migrateScopedAppearance("game", "src-2", "new-save", store), false);
  assert.deepEqual(loadScopedAppearance("game", "src-2", store), { theme: "breeze-stage" });
  assert.deepEqual(loadScopedAppearance("game", "new-save", store), { theme: "ink-mist", mode: "light" });

  // Write failure preserves old key untouched.
  const flakyStore: StorageLike = {
    getItem: (k) => store.getItem(k),
    setItem: () => { throw new Error("QuotaExceededError"); },
    removeItem: (k) => store.removeItem(k),
  };
  assert.equal(migrateScopedAppearance("game", "src-2", "dst-fail", flakyStore), false);
  assert.deepEqual(loadScopedAppearance("game", "src-2", store), { theme: "breeze-stage" });

  // Invalid IDs / prototype rejected cleanly.
  assert.equal(migrateScopedAppearance("game", "src-2", "prototype", store), false);
  assert.equal(migrateScopedAppearance("game", "src-2", "../escape", store), false);
  assert.equal(migrateScopedAppearance("game", "src-2", "src-2", store), false);
});
