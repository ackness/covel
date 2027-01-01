import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { createProgram } from "../../cli/program.ts";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import { cleanup, closeHttp } from "../cleanup.ts";
import { tempDir } from "../http-harness.ts";
import { BROWSER_CONCURRENCY, VIEWPORTS, assertNoOverflow, launchBrowser, openPage, readIdbSaves, waitUntil } from "./harness.ts";

describe("react-themes-rescue", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function startCustomServer(t: TestContext, opts?: { packsDir?: string }) {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-rescue-");
  const modelsPath = join(dir, "models.json");
  const prog = await createProgram({ games: ":memory:", models: modelsPath, ...(opts?.packsDir ? { packs: opts.packsDir } : {}) });
  clean.add(() => prog.close());
  const srv = createWeb({ ...prog, modelsPath, updateEnv: { COVEL_NO_UPDATE_CHECK: "1" } }).listen(0, "127.0.0.1");
  await once(srv, "listening");
  clean.add(() => closeHttp(srv));
  return { url: `http://localhost:${(srv.address() as AddressInfo).port}`, dir };
}

async function createStoryGame(url: string, world = "mistport"): Promise<{ id: string }> {
  return (await (await fetch(`${url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world, language: "en", gameplay: "story" }),
  })).json()) as { id: string };
}

test("6 themes declarative SchemaForm settings, typography preservation, legacy fallback notice, and Global/World/Save scope isolation", async (t) => {
  const srv = await startCustomServer(t);
  const { page, assertClean } = await openPage(t, { browser, url: srv.url, viewport: VIEWPORTS.desktop });

  // 0. Fresh session opens directly on Gallery (global & public default) with the active world's preset tone and slideshow controls.
  await page.waitForFunction(() => document.documentElement.dataset.theme === "gallery" && document.documentElement.getAttribute("data-theme-tone") === "coastal");
  await page.locator('[data-slot="home-gallery-controls"]').waitFor({ state: "visible" });

  // 1. Legacy removed theme ("book") falls back cleanly to "default" with a one-time notice toast.
  await page.evaluate(() => {
    localStorage.setItem("theme", "book");
  });
  await page.reload();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await page.locator('[data-slot="toast"]').filter({ hasText: 'Theme "book" is unavailable; using default.' }).waitFor({ state: "visible" });

  // 2. Open Settings -> Appearance: verify 6 built-in themes apply with no trial banner, declarative SchemaForm mutates DOM live, and typography persists across theme switch!
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();

  // Studio (default) declarative settings: Accent palette -> Ocean, Layout density -> Compact.
  const themeSection = dialog.locator('[data-slot="theme-settings-section"]');
  await themeSection.waitFor({ state: "visible" });
  await themeSection.getByRole("combobox", { name: "Accent palette" }).click();
  await page.getByRole("option", { name: "Ocean", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-accent") === "ocean");
  await themeSection.getByRole("combobox", { name: "Layout density" }).click();
  await page.getByRole("option", { name: "Compact", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-density") === "compact");

  // Pick Serif font, then switch to Lantern Chronicle -> typography override MUST survive theme switch!
  await dialog.getByRole("combobox", { name: "Font family" }).click();
  await page.getByRole("option", { name: "Serif", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--story-font").includes("Newsreader"));

  await dialog.getByRole("button", { name: "Gallery", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "gallery");
  assert.equal(await page.locator('[data-slot="theme-trial-banner"]').count(), 0, "gallery must apply immediately without a 15s trial");
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-tone") === "coastal");
  await themeSection.getByRole("combobox", { name: "Gallery tone" }).click();
  await page.getByRole("option", { name: "Warm limestone", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-tone") === "limestone");
  await themeSection.getByRole("switch", { name: "Full-bleed scene backdrop" }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-scenery") === "false");
  await dialog.getByRole("button", { name: "Reset theme settings" }).click();
  await page.waitForFunction(() =>
    document.documentElement.getAttribute("data-theme-tone") === "coastal" &&
    document.documentElement.getAttribute("data-theme-scenery") === "true",
  );

  await dialog.getByRole("button", { name: "Lantern Chronicle", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");
  assert.equal(await page.locator('[data-slot="theme-trial-banner"]').count(), 0, "built-in themes must apply immediately without a 15s trial");
  assert.ok(
    await page.evaluate(() => document.documentElement.style.getPropertyValue("--story-font").includes("Newsreader")),
    "switching built-in themes must preserve user typography overrides",
  );

  // Mutate Lantern Chronicle's boolean + number declarative settings via SchemaForm, then reset them.
  const glowInput = themeSection.getByRole("spinbutton", { name: /Lantern glow warmth/ });
  await glowInput.fill("28");
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--theme-glow") === "28%");
  await themeSection.getByRole("switch", { name: "Double-rule chronicle borders" }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-rules") === "false");
  await dialog.getByRole("button", { name: "Reset theme settings" }).click();
  await page.waitForFunction(() =>
    document.documentElement.style.getPropertyValue("--theme-glow") === "18%" &&
    document.documentElement.getAttribute("data-theme-rules") === "true",
  );

  // Custom theme JSON import, export round-trip, and Tier-3 ConfirmDialog delete (folded from appearance.spec.ts).
  await dialog.locator('input[type="file"][aria-label="Import JSON"]').setInputFiles({
    name: "imported-dawn.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ covelTheme: 1, name: "Imported Dawn", base: "breeze-stage", mode: "light", overrides: { font: "classic", fontSize: 19, accent: "#2a8a7e" } })),
  });
  await dialog.locator('[data-slot="theme-trial-banner"]').getByRole("button", { name: "Keep theme" }).click();
  const dawnCard = dialog.locator('[data-slot="surface-card"]', { hasText: "Imported Dawn" });
  await dawnCard.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--accent")), "#2a8a7e");
  const [themeDl] = await Promise.all([page.waitForEvent("download"), dawnCard.getByRole("button", { name: "Export" }).click()]);
  const exportedTheme = JSON.parse(await readFile((await themeDl.path())!, "utf8")) as { covelTheme: number; name: string; overrides: { accent: string } };
  assert.equal(exportedTheme.covelTheme, 1);
  assert.equal(exportedTheme.name, "Imported Dawn");
  assert.equal(exportedTheme.overrides.accent, "#2a8a7e");
  await dawnCard.getByRole("button", { name: "Delete" }).click();
  const confirmDel = page.locator('[data-slot="confirm-dialog"]');
  await confirmDel.waitFor({ state: "visible" });
  await confirmDel.getByRole("button", { name: "Delete" }).click();
  await confirmDel.waitFor({ state: "detached" });
  assert.equal(await dialog.locator('[data-slot="surface-card"]', { hasText: "Imported Dawn" }).count(), 0);
  await dialog.getByRole("button", { name: "Lantern Chronicle", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");

  // Close Settings cleanly.
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });

  // 3. Global / This World / This Save scope isolation & delta-saving cascade across two saves in mistport.
  const g1 = await createStoryGame(srv.url);
  const g2 = await createStoryGame(srv.url);

  await page.goto(`${srv.url}/#/${encodeURIComponent(g1.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");

  // 3a. Delta-saving check: changing Layout density in "This save" must NOT bake Global Accent palette into the child scope.
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();
  const scopeCtrl = dialog.locator('[data-slot="appearance-scope"] [data-slot="segmented-control"]');
  await scopeCtrl.waitFor({ state: "visible" });

  // Reset Global to Studio with Accent = Ocean and default Comfortable density.
  await dialog.getByRole("button", { name: "Studio", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await themeSection.getByRole("combobox", { name: "Layout density" }).click();
  await page.getByRole("option", { name: "Comfortable", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-density") === "comfortable");
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme-accent")), "ocean");

  // In "This save", override ONLY Layout density -> Compact.
  await scopeCtrl.getByRole("radio", { name: "This save" }).click();
  await themeSection.getByRole("combobox", { name: "Layout density" }).click();
  await page.getByRole("option", { name: "Compact", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-density") === "compact");

  const storedSaveDelta = await page.evaluate((id) => {
    const raw = localStorage.getItem(`appearanceGame:${id}`);
    return raw ? JSON.parse(raw) : null;
  }, g1.id);
  assert.deepEqual(
    storedSaveDelta,
    { themeSettings: { default: { density: "compact" } } },
    "child scope must store only overridden keys, not inherited parent values",
  );

  // Subsequent Global Accent change -> Emerald MUST still cascade cleanly into g1 while keeping density = compact!
  await scopeCtrl.getByRole("radio", { name: "Global" }).click();
  await themeSection.getByRole("combobox", { name: "Accent palette" }).click();
  await page.getByRole("option", { name: "Emerald", exact: true }).click();
  await page.waitForFunction(() =>
    document.documentElement.getAttribute("data-theme-accent") === "emerald" &&
    document.documentElement.getAttribute("data-theme-density") === "compact",
  );

  // Restore Global to Lantern Chronicle for the multi-scope theme isolation assertions below.
  await dialog.getByRole("button", { name: "Lantern Chronicle", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");

  // 3b. Scope isolation across This save / This world / Global themes.
  await scopeCtrl.getByRole("radio", { name: "This save" }).click();
  await dialog.getByRole("button", { name: "Midnight Dossier", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "midnight-dossier");
  await dialog.locator('[data-slot="theme-settings-section"]').getByRole("combobox", { name: "Signal lamp color" }).click();
  await page.getByRole("option", { name: "Rail cyan", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-signal") === "cyan");

  // Also set "This world" scope to Ink & Mist (should affect g2, NOT override g1's This save scope!).
  await scopeCtrl.getByRole("radio", { name: "This world" }).click();
  await dialog.getByRole("button", { name: "Ink & Mist", exact: true }).click();
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });

  // g1 keeps its Save-scoped Midnight Dossier + cyan signal.
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "midnight-dossier");
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme-signal")), "cyan");

  // Navigating to g2 inherits World-scoped Ink & Mist (zero bleed from g1's Save scope!).
  await page.goto(`${srv.url}/#/${encodeURIComponent(g2.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist");
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme-signal")), null);

  // Returning to Home: mistport (most recently played) reflects World-scoped Ink & Mist (no bleed from g1 Save scope);
  // selecting another world (Lantern Barrow) immediately inherits Global Lantern Chronicle (zero cross-world bleed!).
  await page.goto(`${srv.url}/`);
  await page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist");
  await page.locator('[data-slot="world-card"]', { hasText: "Lantern Barrow" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");

  await assertNoOverflow(page, "scoped themes desktop");
  await assertClean();

  // 4. WCAG AA (>= 4.5:1) computed-style contrast guard across all 6 built-in themes x dark/light modes + optional accent variants.
  const themeGroups: { theme: string; attrs: ([string, string] | null)[] }[] = [
    { theme: "default", attrs: [null, ["data-theme-accent", "ocean"], ["data-theme-accent", "emerald"], ["data-theme-accent", "amber"]] },
    { theme: "gallery", attrs: [null, ["data-theme-tone", "coastal"], ["data-theme-tone", "limestone"], ["data-theme-tone", "iron"], ["data-theme-tone", "slate"]] },
    { theme: "ink-mist", attrs: [null, ["data-theme-ink", "slate"], ["data-theme-ink", "sepia"]] },
    { theme: "breeze-stage", attrs: [null] },
    { theme: "lantern-chronicle", attrs: [null, ["data-theme-tone", "oak"], ["data-theme-tone", "moss"]] },
    { theme: "midnight-dossier", attrs: [null, ["data-theme-signal", "cyan"], ["data-theme-signal", "crimson"]] },
  ];
  const contrastFailures: string[] = [];
  for (const group of themeGroups) {
    await page.evaluate((theme) => {
      localStorage.setItem("theme", theme);
      localStorage.setItem("mode", "dark");
      localStorage.removeItem("appearance");
      localStorage.removeItem("appearanceWorld:mistport");
      localStorage.removeItem("appearanceWorld:lantern-barrow");
    }, group.theme);
    await page.reload();
    await page.waitForFunction((theme) => document.documentElement.dataset.theme === theme, group.theme);
    const failures = await page.evaluate(({ theme, attrs }) => {
      const el = document.documentElement;
      const probe = document.createElement("div");
      document.body.appendChild(probe);
      const toRgba = (expr: string): [number, number, number, number] => {
        probe.style.color = "";
        probe.style.color = expr;
        const c = getComputedStyle(probe).color;
        const m = c.match(/[\d.]+/g);
        if (!m) return [0, 0, 0, 1];
        const scale = c.startsWith("color(") ? 1 : 255;
        return [Number(m[0]) / scale, Number(m[1]) / scale, Number(m[2]) / scale, m[3] !== undefined ? Number(m[3]) : 1];
      };
      const blend = (fg: [number, number, number, number], bg: [number, number, number]): [number, number, number] => [
        fg[0] * fg[3] + bg[0] * (1 - fg[3]),
        fg[1] * fg[3] + bg[1] * (1 - fg[3]),
        fg[2] * fg[3] + bg[2] * (1 - fg[3]),
      ];
      const lum = ([r, g, b]: [number, number, number]) => {
        const f = (s: number) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const ratio = (a: string, b: string) => {
        const bgRgba = toRgba(b);
        const pageRgb: [number, number, number] = el.dataset.mode === "light" ? [1, 1, 1] : [0, 0, 0];
        const bg = blend(bgRgba, pageRgb);
        const fg = blend(toRgba(a), bg);
        const la = lum(fg), lb = lum(bg);
        return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
      };
      const bad: string[] = [];
      try {
        for (const mode of ["dark", "light"] as const) {
          el.dataset.mode = mode;
          for (const attr of attrs) {
            for (const a of ["data-theme-accent", "data-theme-palette", "data-theme-ink", "data-theme-tone", "data-theme-signal"]) el.removeAttribute(a);
            if (attr) el.setAttribute(attr[0], attr[1]);
            const checks = {
              good: ratio("var(--good)", "var(--dialog-bg)"),
              warn: ratio("var(--warn)", "var(--dialog-bg)"),
              danger: ratio("var(--danger)", "var(--dialog-bg)"),
              primaryBtn: ratio("var(--on-accent)", "var(--accent)"),
              alertDanger: ratio("color-mix(in srgb, var(--danger) 34%, var(--text))", "color-mix(in srgb, var(--danger) 10%, var(--dialog-bg))"),
              badgeWarn: ratio("color-mix(in srgb, var(--warn) 82%, var(--text))", "color-mix(in srgb, var(--warn) 12%, var(--dialog-bg))"),
            };
            const borderRatio = ratio("var(--line-strong)", "var(--input-bg)");
            const tag = `${theme}/${mode}${attr ? `[${attr[1]}]` : ""}`;
            for (const [k, r] of Object.entries(checks)) if (r < 4.5) bad.push(`${tag}.${k}=${r.toFixed(2)}`);
            if (borderRatio < 3.0) bad.push(`${tag}.inputBorder=${borderRatio.toFixed(2)}`);
            if (["gallery", "midnight-dossier", "lantern-chronicle", "breeze-stage"].includes(theme)) {
              const choice = document.createElement("button");
              choice.setAttribute("data-slot", "choice-btn");
              document.body.appendChild(choice);
              const cs = getComputedStyle(choice);
              const cRatio = ratio(cs.borderTopColor, cs.backgroundColor);
              choice.remove();
              if (cRatio < 3.0) bad.push(`${tag}.choiceBorder=${cRatio.toFixed(2)}`);
            }
          }
        }
      } finally {
        probe.remove();
      }
      return bad;
    }, group);
    contrastFailures.push(...failures);
  }
  assert.deepEqual(contrastFailures, [], `WCAG AA (>=4.5:1) contrast failures: ${contrastFailures.join(", ")}`);

  // 4b. Gallery Home layout, slideshow controls, per-world themePresets auto-adaptation, artwork contrast, backdrop opacity & forced-colors border.
  await page.setViewportSize(VIEWPORTS.desktop);
  await page.evaluate(() => {
    localStorage.setItem("theme", "default");
    localStorage.setItem("mode", "dark");
    localStorage.removeItem("themeSettings");
  });
  await page.reload();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await page.locator('[data-slot="home-gallery-controls"]').isVisible(), false, "default theme must keep gallery slideshow controls hidden");

  await page.evaluate(() => { localStorage.setItem("theme", "gallery"); });
  await page.reload();
  await page.locator('[data-slot="home-gallery-controls"]').waitFor({ state: "visible" });
  for (const [wid, expectedTone] of [["haruka-academy", "coastal"], ["lantern-barrow", "limestone"], ["last-train", "iron"], ["mistport", "slate"]] as const) {
    await page.locator(`[data-slot="world-card"][data-world-id="${wid}"]`).click();
    await page.waitForFunction((tone) => document.documentElement.getAttribute("data-theme-tone") === tone, expectedTone);
  }
  // Mistport has seeded saves (g1, g2): verify compact top-right saves tray, right-side GettingReady without hero shift, and Escape close.
  const savesLoc = page.locator('[data-slot="home-saves"]');
  await savesLoc.waitFor({ state: "visible" });
  const [heroBefore, savesBox] = await Promise.all([
    page.locator('[data-slot="home-hero"]').boundingBox(),
    savesLoc.boundingBox(),
  ]);
  assert.ok(savesBox && savesBox.width <= 420, `Gallery saves tray must stay compact on the right (got ${savesBox?.width}px)`);
  assert.ok(heroBefore && savesBox && savesBox.x >= heroBefore.x + heroBefore.width - 2, "Gallery saves tray must dock on the right column");
  const readyTrigger = page.locator('[data-slot="getting-ready"] button').first();
  await readyTrigger.click();
  const readyPanel = page.locator('[data-slot="getting-ready-panel"]');
  await readyPanel.waitFor({ state: "visible" });
  const [heroAfter, panelBox] = await Promise.all([
    page.locator('[data-slot="home-hero"]').boundingBox(),
    readyPanel.boundingBox(),
  ]);
  assert.ok(heroBefore && heroAfter && Math.abs(heroAfter.y - heroBefore.y) <= 2, `opening GettingReady must not shift Gallery hero vertically (before=${heroBefore?.y}, after=${heroAfter?.y}, panel=${JSON.stringify(panelBox)})`);
  assert.ok(panelBox && heroAfter && panelBox.x >= heroAfter.x + heroAfter.width - 2, `GettingReady panel must dock on the right of Gallery hero (heroRight=${heroAfter ? heroAfter.x + heroAfter.width : 0}, panelX=${panelBox?.x})`);
  await readyPanel.locator("#getting-ready-pack").focus();
  await page.keyboard.press("Escape");
  await readyPanel.waitFor({ state: "hidden" });

  await page.locator('[data-slot="world-card"][data-world-id="haruka-academy"]').click();
  const galleryCtrl = page.locator('[data-slot="home-gallery-controls"]');
  await galleryCtrl.getByText("1 / 8").waitFor({ state: "visible" });
  assert.equal(await galleryCtrl.locator(".covel-gallery-dot").count(), 8);
  assert.equal(await galleryCtrl.locator('.covel-gallery-dot-fill[data-running="true"]').count(), 1);
  await galleryCtrl.getByRole("button", { name: "Next artwork" }).click();
  await galleryCtrl.getByText("2 / 8").waitFor({ state: "visible" });
  assert.equal(await galleryCtrl.getByRole("button", { name: "Play slideshow" }).getAttribute("aria-pressed"), "true");
  assert.equal(await galleryCtrl.locator('.covel-gallery-dot-fill[data-running="false"]').count(), 1);
  await galleryCtrl.locator(".covel-gallery-dot").nth(3).click();
  await galleryCtrl.getByText("4 / 8").waitFor({ state: "visible" });
  await galleryCtrl.getByRole("button", { name: "Previous artwork" }).click();
  await galleryCtrl.getByText("3 / 8").waitFor({ state: "visible" });

  await page.locator('[data-slot="world-card"][data-world-id="lantern-barrow"]').click();
  await galleryCtrl.getByText("1 / 5").waitFor({ state: "visible" });
  await assertNoOverflow(page, "gallery desktop");

  const measureSummaryContrast = async (worldId: string, mode: "dark" | "light", viewport: { width: number; height: number } = VIEWPORTS.phone) => {
    await page.setViewportSize(viewport);
    await page.evaluate((m) => {
      localStorage.setItem("theme", "gallery");
      localStorage.setItem("mode", m);
    }, mode);
    await page.reload();
    await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
    await page.locator(`[data-slot="world-card"][data-world-id="${worldId}"]`).click();
    await page.waitForFunction((id) => {
      const imgs = [...document.querySelectorAll<HTMLImageElement>('[data-slot="home-backdrop"] img')];
      const top = imgs.at(-1);
      return Boolean(top?.complete && top.naturalWidth > 0 && top.src.includes(`/${id}/`));
    }, worldId);
    const meta = await page.evaluate(() => {
      const p = document.querySelector<HTMLElement>('[data-slot="home-hero-body"] p')!;
      const r = p.getBoundingClientRect();
      const rawColor = getComputedStyle(p).color;
      const c = document.createElement("canvas");
      c.width = 1; c.height = 1;
      const g = c.getContext("2d")!;
      g.fillStyle = rawColor;
      g.fillRect(0, 0, 1, 1);
      const fgRgba = [...g.getImageData(0, 0, 1, 1).data] as [number, number, number, number];
      p.style.visibility = "hidden";
      return { x: r.left, y: r.top, w: r.width, h: r.height, fgRgba };
    });
    const pngB64 = (await page.screenshot()).toString("base64");
    const minRatio = await page.evaluate(async ({ pngB64, meta }) => {
      const p = document.querySelector<HTMLElement>('[data-slot="home-hero-body"] p');
      if (p) p.style.visibility = "";
      const bin = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([bin], { type: "image/png" }));
      const cv = document.createElement("canvas");
      cv.width = bmp.width; cv.height = bmp.height;
      const ctx = cv.getContext("2d")!;
      ctx.drawImage(bmp, 0, 0);
      const sx = bmp.width / window.innerWidth, sy = bmp.height / window.innerHeight;
      const x0 = Math.max(0, Math.floor(meta.x * sx)), y0 = Math.max(0, Math.floor(meta.y * sy));
      const w = Math.max(1, Math.min(bmp.width - x0, Math.ceil(meta.w * sx)));
      const h = Math.max(1, Math.min(bmp.height - y0, Math.ceil(meta.h * sy)));
      const data = ctx.getImageData(x0, y0, w, h).data;
      const a = meta.fgRgba[3] / 255;
      const fr0 = meta.fgRgba[0] / 255, fg0 = meta.fgRgba[1] / 255, fb0 = meta.fgRgba[2] / 255;
      const lum = (r: number, g: number, b: number) => {
        const f = (s: number) => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      let worst = Infinity;
      for (let i = 0; i < data.length; i += 16) {
        const br = data[i]! / 255, bg = data[i + 1]! / 255, bb = data[i + 2]! / 255;
        const cr = fr0 * a + br * (1 - a), cg = fg0 * a + bg * (1 - a), cb = fb0 * a + bb * (1 - a);
        const la = lum(cr, cg, cb), lb = lum(br, bg, bb);
        const ratio = (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
        if (ratio < worst) worst = ratio;
      }
      bmp.close();
      return worst;
    }, { pngB64, meta });
    return minRatio;
  };
  const harukaDesktopDark = await measureSummaryContrast("haruka-academy", "dark", VIEWPORTS.desktop);
  const lastTrainDesktopLight = await measureSummaryContrast("last-train", "light", VIEWPORTS.desktop);
  const harukaDark = await measureSummaryContrast("haruka-academy", "dark", VIEWPORTS.phone);
  const lastTrainLight = await measureSummaryContrast("last-train", "light", VIEWPORTS.phone);
  assert.ok(harukaDesktopDark >= 4.5, `gallery desktop dark summary contrast over haruka-academy cover was ${harukaDesktopDark.toFixed(2)}`);
  assert.ok(lastTrainDesktopLight >= 4.5, `gallery desktop light summary contrast over last-train cover was ${lastTrainDesktopLight.toFixed(2)}`);
  assert.ok(harukaDark >= 4.5, `gallery mobile dark summary contrast over haruka-academy cover was ${harukaDark.toFixed(2)}`);
  assert.ok(lastTrainLight >= 4.5, `gallery mobile light summary contrast over last-train cover was ${lastTrainLight.toFixed(2)}`);

  await page.setViewportSize(VIEWPORTS.desktop);
  await page.goto(`${srv.url}/#/${encodeURIComponent(g2.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.theme === "gallery" && document.documentElement.dataset.state === "idle");
  for (const [mode, expected] of [["dark", 0.78], ["light", 0.36]] as const) {
    const actual = await page.evaluate(async (m) => {
      document.documentElement.dataset.mode = m;
      await Promise.all(
        [...document.querySelectorAll('[data-slot="backdrop"], [data-slot="backdrop"] img')]
          .flatMap((el) => el.getAnimations().map((a) => a.finished.catch(() => {}))),
      );
      const wrap = document.querySelector<HTMLElement>('[data-slot="backdrop"]');
      const img = document.querySelector<HTMLElement>('[data-slot="backdrop"] img');
      return wrap && img ? Number(getComputedStyle(wrap).opacity) * Number(getComputedStyle(img).opacity) : -1;
    }, mode);
    assert.ok(Math.abs(actual - expected) < 0.02, `gallery ${mode} effective backdrop opacity=${actual}, expected ${expected}`);
  }
  await page.emulateMedia({ forcedColors: "active" });
  for (const { theme } of themeGroups) {
    const forcedBorder = await page.evaluate(async (id) => {
      document.documentElement.dataset.theme = id;
      for (const old of document.head.querySelectorAll("link[data-theme]")) old.remove();
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = `/themes/${id}/theme.css`;
      link.dataset.theme = "";
      await new Promise((done) => { link.onload = link.onerror = done; document.head.append(link); });
      const fp = document.createElement("aside");
      fp.setAttribute("data-slot", "floating-panel");
      document.body.appendChild(fp);
      const w = getComputedStyle(fp).borderTopWidth;
      fp.remove();
      return w;
    }, theme);
    assert.equal(forcedBorder, "1px", `${theme} floating-panel must keep forced-colors 1px border`);
  }
  await page.emulateMedia({ forcedColors: "none" });
  await assertClean();
});

test("4-Layer Zero-Code Safe Mode & Rescue: ?safe=1 URL, 5x Escape, 15s external trial keep/auto-revert, and 300ms hidden-UI sentinel", async (t) => {
  const packsDir = await tempDir(t, "covel-rescue-packs-");

  // Benign external theme pack (triggers Layer 3 15s trial).
  await mkdir(join(packsDir, "safe-ext"), { recursive: true });
  await writeFile(join(packsDir, "safe-ext", "theme.json"), JSON.stringify({
    title: { en: "Safe External" },
    modes: ["dark", "light"],
  }));
  await writeFile(join(packsDir, "safe-ext", "theme.css"), ":root { --accent: #38bdf8; }");

  // Second benign external theme pack for cross-scope consecutive trial isolation (#6).
  await mkdir(join(packsDir, "safe-ext-2"), { recursive: true });
  await writeFile(join(packsDir, "safe-ext-2", "theme.json"), JSON.stringify({
    title: { en: "Safe External Two" },
    modes: ["dark", "light"],
  }));
  await writeFile(join(packsDir, "safe-ext-2", "theme.css"), ":root { --accent: #f472b6; }");

  // Malicious external theme pack hiding <main> and [data-slot="settings-trigger"] (triggers Layer 4 300ms sentinel).
  await mkdir(join(packsDir, "evil-blank"), { recursive: true });
  await writeFile(join(packsDir, "evil-blank", "theme.json"), JSON.stringify({
    title: { en: "Evil Blank" },
    modes: ["dark", "light"],
  }));
  await writeFile(
    join(packsDir, "evil-blank", "theme.css"),
    'main, [data-slot="settings-trigger"] { display: none !important; }',
  );

  // Malicious external theme pack blanking ancestor `body` via opacity: 0 (must NOT bypass Layer 4 sentinel!).
  await mkdir(join(packsDir, "evil-opacity"), { recursive: true });
  await writeFile(join(packsDir, "evil-opacity", "theme.json"), JSON.stringify({
    title: { en: "Evil Opacity" },
    modes: ["dark", "light"],
  }));
  await writeFile(join(packsDir, "evil-opacity", "theme.css"), "body { opacity: 0 !important; }");

  // Malicious external world pack using built-in "default" theme plus hostile world style.css (must trigger Layer 4 sentinel!).
  await mkdir(join(packsDir, "zz-evil-world"), { recursive: true });
  await writeFile(join(packsDir, "zz-evil-world", "world.json"), JSON.stringify({
    title: { en: "Evil World" },
    summary: { en: "World with hostile style.css" },
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: "Hostile style test." } },
    theme: "default",
    style: "style.css",
  }));
  await writeFile(join(packsDir, "zz-evil-world", "style.css"), "body { opacity: 0 !important; }");

  const srv = await startCustomServer(t, { packsDir });
  const { page, assertClean } = await openPage(t, { browser, url: srv.url, viewport: VIEWPORTS.desktop });

  // Layer 1: ?safe=1 URL physically unloads theme stylesheets, shows SafeModeBanner with 3 actions, and supports Reset + Exit.
  await page.evaluate(() => {
    localStorage.setItem("theme", "lantern-chronicle");
    localStorage.setItem("appearance", JSON.stringify({ fontSize: 20 }));
  });
  await page.goto(`${srv.url}/?safe=1`);
  const safeBanner = page.locator('[data-slot="safe-mode-banner"]');
  await safeBanner.waitFor({ state: "visible" });
  assert.deepEqual(await page.evaluate(() => ({
    safe: document.documentElement.dataset.safeMode,
    links: document.head.querySelectorAll("link[data-theme]").length,
    storySize: document.documentElement.style.getPropertyValue("--story-size"),
  })), { safe: "1", links: 0, storySize: "" });

  await safeBanner.getByRole("button", { name: "Reset appearance" }).click();
  await safeBanner.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  assert.equal(new URL(page.url()).searchParams.has("safe"), false, "Reset appearance must strip ?safe=1 from URL");
  assert.equal(await page.evaluate(() => localStorage.getItem("appearance")), null);

  // Layer 2: 5x quick Escape outside text inputs triggers Safe Mode; 5x Escape inside a textarea does NOT!
  const game = await createStoryGame(srv.url);
  await page.goto(`${srv.url}/#/${encodeURIComponent(game.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");

  const composer = page.locator('[data-slot="composer-input"]');
  await composer.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.safeMode ?? null), null, "Escape inside textarea must not trigger Safe Mode");

  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (let i = 0; i < 5; i++) await page.keyboard.press("Escape");
  await safeBanner.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.head.querySelectorAll("link[data-theme]").length), 0);
  await safeBanner.getByRole("button", { name: "Exit safe mode" }).click();
  await safeBanner.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");

  // Layer 3: 15-second external-theme trial -> Keep theme keeps it, Revert now reverts, and 15s timeout auto-reverts!
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();

  await dialog.getByRole("button", { name: "Safe External", exact: true }).click();
  const trialBanner = page.locator('[data-slot="theme-trial-banner"]');
  await trialBanner.waitFor({ state: "visible" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "safe-ext");
  await trialBanner.getByRole("button", { name: "Keep theme" }).click();
  await trialBanner.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "safe-ext");

  // Switch back to Studio (no trial), verify saved custom:* "Use" button triggers Layer 3 trial,
  // and verify scoped trial isolation across GeneralTab & AppearanceTab Reset theme!
  await dialog.getByRole("button", { name: "Studio", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await dialog.getByLabel("Theme name").fill("Amber Desk");
  await dialog.getByRole("button", { name: "Add theme" }).click();
  await trialBanner.waitFor({ state: "visible" });
  await trialBanner.getByRole("button", { name: "Keep theme" }).click();
  await trialBanner.waitFor({ state: "detached" });

  await dialog.getByRole("button", { name: "Studio", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await dialog.getByRole("button", { name: "Use", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });
  await trialBanner.getByRole("button", { name: "Revert now" }).click();
  await trialBanner.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");

  // Start a "This world" trial; changing Global theme in GeneralTab must NOT prematurely keep the world trial,
  // while clicking "Reset theme" in "This world" scope must cancel it cleanly!
  const scopeCtrl = dialog.locator('[data-slot="appearance-scope"] [data-slot="segmented-control"]');
  await scopeCtrl.getByRole("radio", { name: "This world" }).click();
  await dialog.getByRole("button", { name: "Safe External", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });

  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "General" }).click();
  await dialog.getByRole("combobox", { name: "Theme" }).click();
  await page.getByRole("option", { name: "Ink & Mist", exact: true }).click();
  assert.equal(await trialBanner.isVisible(), true, "GeneralTab Global theme switch must not keep an active world-scoped trial");

  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();
  await scopeCtrl.getByRole("radio", { name: "This world" }).click();
  await dialog.getByRole("button", { name: "Reset to theme" }).click();
  await trialBanner.waitFor({ state: "detached" });
  await scopeCtrl.getByRole("radio", { name: "Global" }).click();
  await dialog.getByRole("button", { name: "Studio", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");

  // #6a: Cross-scope consecutive unconfirmed trials must NOT persist the first trial when a second trial begins!
  await dialog.getByRole("button", { name: "Safe External", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "safe-ext");
  assert.equal(await page.evaluate(() => localStorage.getItem("theme")), "default", "unconfirmed global trial must not persist to localStorage");

  await scopeCtrl.getByRole("radio", { name: "This world" }).click();
  await dialog.getByRole("button", { name: "Safe External Two", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "safe-ext-2");
  assert.equal(await page.evaluate(() => localStorage.getItem("theme")), "default");
  assert.equal(await page.evaluate(() => localStorage.getItem("appearanceWorld:mistport")), null);

  await trialBanner.getByRole("button", { name: "Revert now" }).click();
  await trialBanner.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  assert.equal(await page.evaluate(() => localStorage.getItem("theme")), "default");
  assert.equal(await page.evaluate(() => localStorage.getItem("appearanceWorld:mistport")), null);

  // #6b: Reloading during an unconfirmed trial must drop the trial and return to the previously committed theme!
  await scopeCtrl.getByRole("radio", { name: "Global" }).click();
  await dialog.getByRole("button", { name: "Safe External", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "safe-ext");
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "default");
  assert.equal(await page.evaluate(() => localStorage.getItem("theme")), "default");
  assert.equal(await trialBanner.count(), 0);

  // Reopen Settings -> Appearance for #6c/#6d trial themeSettings & world-scope confirmation sync, plus virtual-clock & Layer 4 sentinel checks.
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();

  // #6c (Codex R2): Editing & resetting themeSettings during a Layer-3 trial stays ephemeral until Keep theme; Revert leaves storage & DOM intact!
  await dialog.getByRole("button", { name: "Lantern Chronicle", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");
  await dialog.getByLabel("Theme name").fill("Lantern Trial");
  await dialog.getByRole("button", { name: "Add theme" }).click();
  await trialBanner.waitFor({ state: "visible" });

  const trialGlow = dialog.locator('[data-slot="theme-settings-section"]').getByRole("spinbutton", { name: /Lantern glow warmth/ });
  await trialGlow.fill("28");
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--theme-glow") === "28%");
  assert.equal(await page.evaluate(() => localStorage.getItem("themeSettings")), null, "trial-time themeSettings edit must not persist before Keep theme");

  await trialBanner.getByRole("button", { name: "Revert now" }).click();
  await trialBanner.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--theme-glow") === "18%");
  assert.equal(await page.evaluate(() => localStorage.getItem("themeSettings")), null, "reverting trial must leave themeSettings untouched");
  assert.equal(await dialog.locator('[data-slot="theme-settings-section"]').getByRole("spinbutton", { name: /Lantern glow warmth/ }).inputValue(), "18");

  // Repeating the trial and clicking Keep theme persists the edited themeSettings cleanly; resetting during a second trial is also ephemeral until Keep!
  const lanternTrialRow = dialog.locator('[data-slot="surface-card"]', { hasText: "Lantern Trial" });
  await lanternTrialRow.getByRole("button", { name: "Use", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });
  await dialog.locator('[data-slot="theme-settings-section"]').getByRole("spinbutton", { name: /Lantern glow warmth/ }).fill("28");
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--theme-glow") === "28%");
  await trialBanner.getByRole("button", { name: "Keep theme" }).click();
  await trialBanner.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("themeSettings") ?? "{}")["lantern-chronicle"]?.lanternGlow), 28);

  // Switch back to Studio, then trial Lantern Trial again and click Reset theme settings -> Revert keeps persisted 28; Keep clears it.
  await dialog.getByRole("button", { name: "Studio", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await lanternTrialRow.getByRole("button", { name: "Use", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--theme-glow") === "28%");
  await dialog.getByRole("button", { name: "Reset theme settings" }).click();
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--theme-glow") === "18%");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("themeSettings") ?? "{}")["lantern-chronicle"]?.lanternGlow), 28, "trial-time reset must not clear persisted storage before Keep");
  await trialBanner.getByRole("button", { name: "Revert now" }).click();
  await trialBanner.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("themeSettings") ?? "{}")["lantern-chronicle"]?.lanternGlow), 28);

  await lanternTrialRow.getByRole("button", { name: "Use", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Reset theme settings" }).click();
  await trialBanner.getByRole("button", { name: "Keep theme" }).click();
  await trialBanner.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("themeSettings")), null, "confirming trial-time reset clears persisted themeSettings");

  // #6d (Codex R2): Confirming a World-scope custom theme from Studio immediately refreshes AppearanceTab selection (not stale Studio!).
  await dialog.getByRole("button", { name: "Studio", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await scopeCtrl.getByRole("radio", { name: "This world" }).click();
  const studioBtn = dialog.getByRole("button", { name: "Studio", exact: true });
  assert.equal(await studioBtn.getAttribute("aria-pressed"), "true");
  await lanternTrialRow.getByRole("button", { name: "Use", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });
  await trialBanner.getByRole("button", { name: "Keep theme" }).click();
  await trialBanner.waitFor({ state: "detached" });
  assert.equal(await studioBtn.getAttribute("aria-pressed"), "false", "confirming world-scope custom theme must deselect Studio immediately");
  await lanternTrialRow.getByText("Current", { exact: true }).waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("appearanceWorld:mistport") ?? "{}").theme), "custom:lantern-trial");
  await dialog.getByRole("button", { name: "Reset to theme" }).click();
  await scopeCtrl.getByRole("radio", { name: "Global" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");

  // Install virtual clock, pick Safe External, and verify 15s auto-revert!
  await page.clock.install();
  await dialog.getByRole("button", { name: "Safe External", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });
  await page.clock.runFor(16_000);
  await trialBanner.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await page.locator('[data-slot="toast"]').filter({ hasText: "Reverted to the previous theme" }).first().waitFor({ state: "visible" });

  // Layer 4a: 300ms DOM visibility sentinel auto-reverts Evil Blank (which hides <main> & settings-trigger)!
  await dialog.getByRole("button", { name: "Evil Blank", exact: true }).click();
  await page.clock.runFor(600);
  await safeBanner.waitFor({ state: "visible" });
  const afterSentinel = await page.evaluate(() => ({
    safe: document.documentElement.dataset.safeMode,
    storedTheme: localStorage.getItem("theme"),
    links: document.head.querySelectorAll("link[data-theme]").length,
    mainVisible: getComputedStyle(document.querySelector("main")!).display !== "none",
  }));
  assert.deepEqual(afterSentinel, { safe: "1", storedTheme: "default", links: 0, mainVisible: true });

  // Layer 4b: 300ms sentinel catches ancestor `body { opacity: 0 }`!
  await safeBanner.getByRole("button", { name: "Exit safe mode" }).click();
  await safeBanner.waitFor({ state: "detached" });
  await dialog.getByRole("button", { name: "Evil Opacity", exact: true }).click();
  await page.clock.runFor(600);
  await safeBanner.waitFor({ state: "visible" });
  const afterOpacitySentinel = await page.evaluate(() => ({
    safe: document.documentElement.dataset.safeMode,
    storedTheme: localStorage.getItem("theme"),
    links: document.head.querySelectorAll("link[data-theme]").length,
    bodyOpacity: getComputedStyle(document.body).opacity,
  }));
  assert.deepEqual(afterOpacitySentinel, { safe: "1", storedTheme: "default", links: 0, bodyOpacity: "1" });

  // Layer 4c: 300ms sentinel also guards untrusted world `style.css` even when the world uses built-in "default" theme!
  await safeBanner.getByRole("button", { name: "Exit safe mode" }).click();
  await safeBanner.waitFor({ state: "detached" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });
  await page.goto(`${srv.url}/`);
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await page.locator('[data-slot="world-card"]', { hasText: "Evil World" }).click();
  await page.clock.runFor(600);
  await safeBanner.waitFor({ state: "visible" });
  const afterWorldStyleSentinel = await page.evaluate(() => ({
    safe: document.documentElement.dataset.safeMode,
    links: document.head.querySelectorAll("link[data-theme]").length,
    bodyOpacity: getComputedStyle(document.body).opacity,
  }));
  assert.deepEqual(afterWorldStyleSentinel, { safe: "1", links: 0, bodyOpacity: "1" });

  await assertClean();
});

test("Settings dirty close/tab guards, SecretInput visibility toggle, DataTab restore confirm, and GameSettingsSheet SSE + plugin toggle stability", async (t) => {
  const srv = await startCustomServer(t);
  const { page, assertClean } = await openPage(t, { browser, url: srv.url, viewport: VIEWPORTS.desktop });

  // 1. Settings -> Models: SecretInput show/hide toggle + dirty tab-switch & close ConfirmDialog guards.
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Models" }).click();

  const keyInput = dialog.getByLabel("API key");
  await keyInput.fill("sk-demo-secret-123");
  assert.equal(await keyInput.getAttribute("type"), "password");
  await dialog.getByRole("button", { name: "Show value" }).click();
  assert.equal(await keyInput.getAttribute("type"), "text");
  await dialog.getByRole("button", { name: "Hide value" }).click();
  assert.equal(await keyInput.getAttribute("type"), "password");

  // ActionBar displays Unsaved changes cue.
  await dialog.locator('[data-slot="action-bar-dirty"]').waitFor({ state: "visible" });

  // Attempting to switch tabs while dirty opens ConfirmDialog; Keep editing preserves typed API key.
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "General" }).click();
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Keep editing" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await keyInput.inputValue(), "sk-demo-secret-123");

  // Closing while dirty prompts ConfirmDialog; Discard changes closes cleanly.
  await dialog.getByRole("button", { name: "Close" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Discard changes" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  await dialog.waitFor({ state: "detached" });

  // 2. DataTab Restore backup requires ConfirmDialog (Cancel preserves state; Confirm restores).
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Data" }).click();
  await dialog.getByRole("button", { name: "Back up now" }).click();
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "General" }).click();
  await dialog.getByRole("combobox", { name: "Reading width" }).click();
  await page.getByRole("option", { name: "Wide" }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem("readingWidth")), "wide");

  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Data" }).click();
  await dialog.getByRole("button", { name: "Restore backup" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Cancel" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("readingWidth")), "wide");

  await dialog.getByRole("button", { name: "Restore backup" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Confirm" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("readingWidth")), null);
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });

  // 3. GameSettingsSheet: stays open after plugin toggle, survives background SSE views.seen tick, and prompts on dirty close!
  const game = await createStoryGame(srv.url);
  await page.goto(`${srv.url}/#/${encodeURIComponent(game.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");

  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const sheet = page.locator('[data-slot="sheet-content"]');
  await sheet.waitFor({ state: "visible" });

  // Edit Passage length -> trigger a background turn advancing views.seen -> draft MUST NOT be wiped!
  await sheet.getByRole("combobox", { name: "Passage length" }).click();
  await page.getByRole("option", { name: "Long" }).click();
  await sheet.locator('[data-slot="action-bar-dirty"]').waitFor({ state: "visible" });

  const bgRes = await fetch(`${srv.url}/games/${encodeURIComponent(game.id)}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "main@1/respond", input: { text: "Background tick" }, request: "bg-sse-tick" }),
  });
  assert.equal(bgRes.status, 200);
  await page.waitForTimeout(250);
  assert.equal(await sheet.getByRole("combobox", { name: "Passage length" }).textContent(), "Long", "background SSE views.seen tick must not wipe dirty SchemaForm edits");

  // Toggle a plugin switch -> Sheet MUST remain open!
  const journalSwitch = sheet.locator("#game-plugin-official\\.journal");
  const wasChecked = await journalSwitch.getAttribute("aria-checked");
  await journalSwitch.click();
  await page.waitForFunction(
    ([sel, prev]) => document.querySelector(sel!)?.getAttribute("aria-checked") !== prev,
    ["#game-plugin-official\\.journal", wasChecked] as const,
  );
  assert.equal(await sheet.isVisible(), true, "toggling a plugin must keep GameSettingsSheet open");
  assert.equal(await sheet.getByRole("combobox", { name: "Passage length" }).textContent(), "Long", "plugin toggle must preserve dirty SchemaForm draft");

  // Attempting to close dirty sheet shows ConfirmDialog -> Keep editing -> Discard changes.
  await sheet.getByRole("button", { name: "Close" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Keep editing" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await sheet.isVisible(), true);

  await sheet.getByRole("button", { name: "Close" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Discard changes" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  await sheet.waitFor({ state: "detached" });

  await assertClean();
});

test("Codex cutover regressions: dirty leave guard on save/branch switch (#4), slow style.css mode toggle (#7), public-mode remap appearance migration (#8), scoped mode consistency (#14), and >64 scope export guard (#2/#10)", async (t) => {
  // Part A (#4, #7, #14, #2/#10): private server
  const srv = await startCustomServer(t);
  const { page, assertClean } = await openPage(t, { browser, url: srv.url, viewport: VIEWPORTS.desktop });

  // #14: Scoped mode in AppearanceTab + GeneralTab mode switch stays aligned with active scope.
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();
  const scopeCtrl = dialog.locator('[data-slot="appearance-scope"] [data-slot="segmented-control"]');
  await scopeCtrl.getByRole("radio", { name: "This world" }).click();
  const modeCtrl = dialog.locator('[data-slot="appearance-mode"] [data-slot="segmented-control"]');
  await modeCtrl.getByRole("radio", { name: "Dark mode" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.mode === "dark");

  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "General" }).click();
  const generalModeSwitch = dialog.locator("#settings-mode");
  assert.equal(await generalModeSwitch.getAttribute("aria-checked"), "true");
  await generalModeSwitch.click();
  await page.waitForFunction(() => document.documentElement.dataset.mode === "light");
  assert.equal(await generalModeSwitch.getAttribute("aria-checked"), "false");
  const worldScopedAfterToggle = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("appearanceWorld:"));
    return key ? JSON.parse(localStorage.getItem(key)!) : null;
  });
  assert.equal(worldScopedAfterToggle?.mode, "light", "GeneralTab mode switch must update active world scope when world overrides mode");

  // Restore world mode to Theme default (inherit) and verify mode key clears.
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();
  await scopeCtrl.getByRole("radio", { name: "This world" }).click();
  await modeCtrl.getByRole("radio", { name: "Theme default" }).click();
  assert.equal(await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("appearanceWorld:"));
    return key ? (JSON.parse(localStorage.getItem(key)!).mode ?? null) : null;
  }), null);

  // #2/#10 UI: >64 scoped appearances fail export loudly in DataTab without downloading or toasting success.
  await page.evaluate(() => {
    for (let i = 0; i < 65; i++) localStorage.setItem(`appearanceGame:ov${100 + i}`, JSON.stringify({ theme: "ink-mist" }));
  });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Data" }).click();
  let downloaded = false;
  page.once("download", () => { downloaded = true; });
  await dialog.getByRole("button", { name: "Export settings" }).click();
  await dialog.locator('[data-slot="alert"][role="alert"]').waitFor({ state: "visible" });
  await page.waitForTimeout(150);
  assert.equal(downloaded, false, "overflow export must not trigger a download");
  assert.equal(await page.locator('[data-slot="toast"]').filter({ hasText: "Settings exported" }).count(), 0);
  await page.evaluate(() => {
    for (let i = 0; i < 65; i++) localStorage.removeItem(`appearanceGame:ov${100 + i}`);
  });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });

  // #7: Slow Haruka Academy style.css + toggling Dark/Light mid-load must keep BOTH link[data-theme] mounted!
  await page.evaluate(() => {
    localStorage.setItem("theme", "follow");
    localStorage.setItem("mode", "dark");
  });
  let styleHit!: () => void;
  const styleSeen = new Promise<void>((r) => { styleHit = r; });
  let releaseStyle!: () => void;
  const styleGate = new Promise<void>((r) => { releaseStyle = r; });
  await page.route("**/worlds/haruka-academy/style.css", async (route) => {
    styleHit();
    await styleGate;
    await route.continue();
  }, { times: 1 });
  const haruka = await createStoryGame(srv.url, "haruka-academy");
  await page.goto("about:blank");
  await page.goto(`${srv.url}/#/${encodeURIComponent(haruka.id)}`, { waitUntil: "domcontentloaded" });
  await styleSeen;
  // Toggle light mode while style.css is still pending!
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: /Light mode|Dark mode/ }).click();
  releaseStyle();
  await page.waitForFunction(() => document.documentElement.dataset.mode === "light" && document.documentElement.dataset.theme === "breeze-stage");
  await page.waitForTimeout(200);
  const mountedThemeLinks = await page.evaluate(() =>
    [...document.head.querySelectorAll<HTMLLinkElement>("link[data-theme]")].map((l) => l.getAttribute("href")),
  );
  assert.deepEqual(
    mountedThemeLinks,
    ["/themes/breeze-stage/theme.css", "/worlds/haruka-academy/style.css"],
    "toggling mode during slow world style.css load must keep both theme stylesheets mounted",
  );

  // #4: GameSettingsSheet dirty leave guard covers BOTH save switch and branch switch.
  const s1 = await createStoryGame(srv.url);
  const s2 = await createStoryGame(srv.url);
  await fetch(`${srv.url}/games/${encodeURIComponent(s1.id)}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "main@1/respond", input: { text: "Route A" }, request: "branch-a" }),
  });
  await fetch(`${srv.url}/games/${encodeURIComponent(s1.id)}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "kernel@1/undo", input: null, request: "branch-undo" }),
  });
  await fetch(`${srv.url}/games/${encodeURIComponent(s1.id)}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "main@1/respond", input: { text: "Route B" }, request: "branch-b" }),
  });

  await page.goto(`${srv.url}/#/${encodeURIComponent(s1.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const sheet = page.locator('[data-slot="sheet-content"]');
  await sheet.waitFor({ state: "visible" });
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');

  await sheet.getByRole("combobox", { name: "Passage length" }).click();
  await page.getByRole("option", { name: "Long" }).click();
  await sheet.locator('[data-slot="action-bar-dirty"]').waitFor({ state: "visible" });

  // Attempt save switch -> ConfirmDialog must block navigation on Keep editing!
  await sheet.getByRole("button", { name: s2.id }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Keep editing" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.ok(page.url().includes(encodeURIComponent(s1.id)), "Keep editing must stay on s1");
  assert.equal(await sheet.getByRole("combobox", { name: "Passage length" }).textContent(), "Long");

  // Attempt branch switch -> ConfirmDialog must block goto on Keep editing, and allow on Discard changes!
  await sheet.getByRole("button", { name: "Switch" }).first().click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Keep editing" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await sheet.isVisible(), true);
  assert.equal(await sheet.getByRole("combobox", { name: "Passage length" }).textContent(), "Long");

  // Confirm save switch via Discard changes -> navigates cleanly to s2 and closes sheet!
  await sheet.getByRole("button", { name: s2.id }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Discard changes" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  await sheet.waitFor({ state: "detached" });
  await page.waitForFunction((id) => location.hash.includes(encodeURIComponent(id)), s2.id);

  await assertClean();

  // Part B (#8): Public-mode IDB restore remap migrates appearanceGame:<oldId> -> appearanceGame:<newId>!
  const clean = cleanup(t);
  const visitors = await createPublicVisitors();
  clean.add(() => visitors.disposeAll());
  const pubSrv = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(pubSrv, "listening");
  clean.add(() => closeHttp(pubSrv));
  const pubUrl = `http://localhost:${(pubSrv.address() as AddressInfo).port}`;
  const pub = await openPage(t, { browser, url: pubUrl, viewport: VIEWPORTS.desktop });

  // Start a mistport Plain Story game in public mode and wait for IDB snapshot to land.
  await pub.page.locator('[data-slot="world-selector"] button[data-world-id="mistport"]').click();
  await pub.page.locator('[data-slot="getting-ready"] button').first().click();
  await pub.page.locator("#getting-ready-pack").click();
  await pub.page.getByRole("option", { name: "Plain Story" }).click();
  await pub.page.locator('[data-slot="home-hero"]').getByRole("button", { name: "Begin" }).click();
  await pub.page.waitForFunction(() => location.hash.startsWith("#/mistport-") && document.documentElement.dataset.state === "idle");
  const oldId = await pub.page.evaluate(() => decodeURIComponent(location.hash.slice(2)));
  await waitUntil(async () => (await readIdbSaves(pub.page)).some((row) => row.id === oldId), 15_000, "IDB(" + oldId + ")");

  // Set save-scoped Ink & Mist on oldId while keeping global theme as Studio.
  await pub.page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const pubDlg = pub.page.getByRole("dialog", { name: "Settings" });
  await pubDlg.waitFor({ state: "visible" });
  await pubDlg.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();
  await pubDlg.getByRole("button", { name: "Studio", exact: true }).click();
  await pubDlg.locator('[data-slot="appearance-scope"] [data-slot="segmented-control"]').getByRole("radio", { name: "This save" }).click();
  await pubDlg.getByRole("button", { name: "Ink & Mist", exact: true }).click();
  await pub.page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist");
  assert.equal(await pub.page.evaluate((id) => JSON.parse(localStorage.getItem(`appearanceGame:${id}`) ?? "{}").theme, oldId), "ink-mist");

  // Evict visitor session by clearing cookies and reload -> public restore remaps oldId -> newId and migrates appearanceGame!
  await pub.context.clearCookies();
  // Expected 404 on first POST /events before restoreBrowserSave runs -- ignore that one expected 404.
  pub.errors.length = 0;
  await pub.page.reload();
  await pub.page.waitForFunction(
    (prev) => location.hash.startsWith("#/mistport-") && decodeURIComponent(location.hash.slice(2)) !== prev && document.documentElement.dataset.state === "idle",
    oldId,
  );
  const newId = await pub.page.evaluate(() => decodeURIComponent(location.hash.slice(2)));
  await pub.page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist");
  const migrated = await pub.page.evaluate(([o, n]) => ({
    oldKey: localStorage.getItem(`appearanceGame:${o}`),
    newKey: localStorage.getItem(`appearanceGame:${n}`),
  }), [oldId, newId] as const);
  assert.equal(migrated.oldKey, null, "old appearanceGame key must be removed after successful migration");
  assert.equal(JSON.parse(migrated.newKey ?? "{}").theme, "ink-mist", "new remapped game ID must inherit save-scoped ink-mist");
  for (let i = pub.errors.length - 1; i >= 0; i--) {
    const e = pub.errors[i]!;
    if (e.includes("HTTP 404") && e.includes(`/games/${encodeURIComponent(oldId)}/`)) pub.errors.splice(i, 1);
  }
  await pub.assertClean();
});
});
