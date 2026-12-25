import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { findPacks } from "../cli/packs.ts";
import {
  appearanceCssVars,
  applyAppearanceToElement,
  colorToHex,
  contrastRatio,
  exportCustomThemeJson,
  importCustomThemeJson,
  loadAppearance,
  loadCustomThemes,
  sanitizeColor,
  validateOverrides,
} from "../web/shared/appearance.ts";

test("Abyss, Aurora, Modern and Paper themes load cleanly via findPacks with dual modes and zero external URLs", async () => {
  const packs = findPacks();
  assert.equal(packs.errors.size, 0);
  for (const id of ["abyss", "aurora", "modern", "paper"]) {
    const theme = packs.themes.get(id);
    assert.ok(theme, `missing theme ${id}`);
    assert.ok(theme.title.en && theme.title.zh && theme.title.ja, `${id} should have en/zh/ja titles`);
    assert.deepEqual([...theme.modes].sort(), ["dark", "light"], `${id} should support light and dark modes`);
    const css = await readFile(join(theme.folder, "theme.css"), "utf8");
    assert.doesNotMatch(css, /url\s*\(|@import|https?:\/\//i, `${id} theme.css must not load external resources`);
  }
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
