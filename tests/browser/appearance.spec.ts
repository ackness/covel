import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import type { Browser, Locator } from "playwright";
import {
  VIEWPORTS,
  assertNoCspViolations,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGlobalSettings,
  selectRadixOption,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function setRadixSlider(slider: Locator, target: number, step: number): Promise<void> {
  await slider.focus();
  for (let i = 0; i < 60; i++) {
    const cur = Number(await slider.getAttribute("aria-valuenow"));
    if (Math.abs(cur - target) < step / 4) return;
    await slider.press(cur < target ? "ArrowRight" : "ArrowLeft");
  }
  const finalVal = Number(await slider.getAttribute("aria-valuenow"));
  assert.ok(Math.abs(finalVal - target) < step / 4, `expected slider ${target}, got ${finalVal}`);
}

async function keepThemeTrial(dialog: Locator, label = "Keep theme"): Promise<void> {
  const banner = dialog.locator('[data-slot="theme-trial-banner"]');
  await banner.waitFor({ state: "visible" });
  await banner.getByRole("button", { name: label }).click();
  await banner.waitFor({ state: "hidden" });
}

test("desktop: switch 5 built-in theme packs, declarative theme settings, live-preview edits, save/export/import/delete custom themes, reject external URL import, and persist across reload", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  const externalRequests: string[] = [];
  page.on("request", (req) => {
    if (!req.url().startsWith("http://127.0.0.1:") && !req.url().startsWith("blob:") && !req.url().startsWith("data:")) {
      externalRequests.push(req.url());
    }
  });

  let dialog = await openGlobalSettings(page, "Appearance");
  await dialog.locator('[data-slot="appearance-tab"]').waitFor({ state: "visible" });

  // 1. Switch through all 4 non-default built-in structural theme packs and verify declarative theme settings + dual-mode toggle.
  const builtInPacks = [
    ["breeze-stage", "Breeze Stage"],
    ["lantern-chronicle", "Lantern Chronicle"],
    ["midnight-dossier", "Midnight Dossier"],
    ["ink-mist", "Ink & Mist"],
  ] as const;
  for (const [id, title] of builtInPacks) {
    const btn = dialog.getByRole("button", { name: title, exact: true });
    await btn.click();
    await page.waitForFunction((expected: string) => document.documentElement.dataset.theme === expected, id);
    assert.equal(await btn.getAttribute("aria-pressed"), "true");
  }

  // Declarative theme settings on Ink & Mist apply & reset cleanly.
  const themeSettings = dialog.locator('[data-slot="theme-settings-section"]');
  await themeSettings.waitFor({ state: "visible" });
  await selectRadixOption(page, themeSettings.getByRole("combobox", { name: "Paper & ink tone" }), "Warm sepia");
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-ink") === "sepia");
  await dialog.getByRole("button", { name: "Reset theme settings" }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-ink") === "teal");

  // Toggle dark/light mode in Settings tab and return to Appearance.
  await dialog.getByRole("tab", { name: "Settings" }).click();
  const initialMode = await page.evaluate(() => document.documentElement.dataset.mode);
  await dialog.getByRole("switch", { name: /Dark mode|Light mode/ }).click();
  const toggledMode = await page.evaluate(() => document.documentElement.dataset.mode);
  assert.notEqual(toggledMode, initialMode);
  await dialog.getByRole("tab", { name: "Appearance" }).click();
  await assertNoOverflow(page, "desktop settings after theme switches");

  // 2. Live preview updates immediately without saving.
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Font family" }), "Monospace");
  await setRadixSlider(dialog.getByRole("slider", { name: "Text size" }), 20, 1);
  await setRadixSlider(dialog.getByRole("slider", { name: "Line height" }), 1.6, 0.05);
  await setRadixSlider(dialog.getByRole("slider", { name: "Spacing" }), 1.25, 0.05);
  await dialog.locator('input[type="color"][aria-label="Accent"]').fill("#ff7a59");

  const previewStyle = await dialog.locator('[data-slot="appearance-preview"]').evaluate((node: HTMLElement) => ({
    size: node.style.getPropertyValue("--story-size"),
    leading: node.style.getPropertyValue("--story-leading"),
    gap: node.style.getPropertyValue("--story-gap"),
    accent: node.style.getPropertyValue("--accent"),
    font: node.style.getPropertyValue("--story-font"),
  }));
  assert.equal(previewStyle.size, "20px");
  assert.equal(previewStyle.leading, "1.6");
  assert.equal(previewStyle.gap, "1.25");
  assert.equal(previewStyle.accent, "#ff7a59");
  assert.match(previewStyle.font, /monospace/);

  // 3. Save custom theme, confirm trial banner, verify export JSON + persistence across reload.
  await dialog.getByRole("textbox", { name: "Theme name" }).fill("Seaside Slate");
  await dialog.getByRole("button", { name: "Add theme" }).click();
  await keepThemeTrial(dialog);
  const slateCard = dialog.locator('[data-slot="surface-card"]', { hasText: "Seaside Slate" });
  await slateCard.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => localStorage.getItem("theme")), "custom:seaside-slate");

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    slateCard.getByRole("button", { name: "Export" }).click(),
  ]);
  const downloadedPath = await download.path();
  assert.ok(downloadedPath);
  const exported = JSON.parse(await readFile(downloadedPath, "utf8")) as {
    covelTheme: number;
    name: string;
    overrides: { fontSize: number; accent: string };
  };
  assert.equal(exported.covelTheme, 1);
  assert.equal(exported.name, "Seaside Slate");
  assert.equal(exported.overrides.fontSize, 20);
  assert.equal(exported.overrides.accent, "#ff7a59");

  // Reload page and confirm custom theme persists on documentElement.
  await page.reload();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  const persisted = await page.evaluate(() => ({
    size: document.documentElement.style.getPropertyValue("--story-size"),
    accent: document.documentElement.style.getPropertyValue("--accent"),
  }));
  assert.equal(persisted.size, "20px");
  assert.equal(persisted.accent, "#ff7a59");

  // 4. Switching a custom theme's font back to "Theme default" clears --story-font and survives saving + reload.
  dialog = await openGlobalSettings(page, "Appearance");
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Font family" }), "Theme default");
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--story-font")), "");
  await dialog.getByRole("textbox", { name: "Theme name" }).fill("Seaside Default");
  await dialog.getByRole("button", { name: "Add theme" }).click();
  await keepThemeTrial(dialog);
  await dialog.locator('[data-slot="surface-card"]', { hasText: "Seaside Default" }).waitFor({ state: "visible" });
  await page.reload();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--story-font")), "");
  dialog = await openGlobalSettings(page, "Appearance");
  assert.equal((await dialog.getByRole("combobox", { name: "Font family" }).textContent())?.trim(), "Theme default");

  // Switching built-in themes preserves typography overrides while clearing custom color overrides.
  await dialog.getByRole("button", { name: "Lantern Chronicle", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");
  await setRadixSlider(dialog.getByRole("slider", { name: "Text size" }), 19, 1);
  await dialog.locator('input[type="color"][aria-label="Accent"]').fill("#ff7a59");
  await dialog.getByRole("button", { name: "Midnight Dossier", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "midnight-dossier");
  const afterSwitch = await page.evaluate(() => ({
    size: document.documentElement.style.getPropertyValue("--story-size"),
    accent: document.documentElement.style.getPropertyValue("--accent"),
  }));
  assert.equal(afterSwitch.size, "19px", "switching built-in theme must preserve typography overrides");
  assert.equal(afterSwitch.accent, "", "switching built-in theme must clear color overrides");

  // 5. Reject malicious theme import containing external URL; accept valid theme JSON; then delete via ConfirmDialog.
  const fileInput = dialog.locator('input[type="file"][aria-label="Import JSON"]');
  await fileInput.setInputFiles({
    name: "malicious.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ covelTheme: 1, name: "Evil", base: "default", overrides: { ground: "url(https://evil.example/x.png)" } })),
  });
  await dialog.getByRole("alert").waitFor({ state: "visible" });
  assert.equal(await dialog.locator('[data-slot="surface-card"]', { hasText: "Evil" }).count(), 0);
  assert.deepEqual(externalRequests, [], "malicious theme must never trigger external requests");

  await fileInput.setInputFiles({
    name: "imported-dawn.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        covelTheme: 1,
        name: "Imported Dawn",
        base: "breeze-stage",
        mode: "light",
        overrides: { font: "classic", fontSize: 19, accent: "#2a8a7e" },
      }),
    ),
  });
  await keepThemeTrial(dialog);
  const dawnCard = dialog.locator('[data-slot="surface-card"]', { hasText: "Imported Dawn" });
  await dawnCard.waitFor({ state: "visible" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "breeze-stage");
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--accent")), "#2a8a7e");

  // Delete imported custom theme via Tier-3 ConfirmDialog -> falls back cleanly to base theme.
  await dawnCard.getByRole("button", { name: "Delete" }).click();
  const confirmDialog = page.locator('[data-slot="confirm-dialog"]');
  await confirmDialog.waitFor({ state: "visible" });
  await confirmDialog.getByRole("button", { name: "Delete" }).click();
  await confirmDialog.waitFor({ state: "detached" });
  assert.equal(await dialog.locator('[data-slot="surface-card"]', { hasText: "Imported Dawn" }).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--accent")), "");
  await assertNoOverflow(page, "desktop settings after delete");
  await assertNoCspViolations(page);
  assertNoErrors();
});

test("phone & zh-CN: localized Appearance customizer, 5 built-in themes and custom theme save fit without overflow", async (t) => {
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
  });

  const dialog = await openGlobalSettings(page, "\u5916\u89c2");
  await dialog.locator('[data-slot="appearance-tab"]').waitFor({ state: "visible" });

  for (const label of [
    "\u9ed8\u8ba4",
    "\u6c34\u58a8\u96fe\u6e2f",
    "\u63d0\u706f\u7eaa\u4e8b",
    "\u5b50\u591c\u6863\u6848",
    "\u6d77\u98ce\u821e\u53f0",
  ]) {
    await dialog.getByRole("button", { name: label, exact: true }).waitFor({ state: "visible" });
  }
  await dialog.getByRole("button", { name: "\u6d77\u98ce\u821e\u53f0", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "breeze-stage");

  await setRadixSlider(dialog.getByRole("slider", { name: "\u5b57\u53f7" }), 18, 1);
  await dialog.locator('input[type="color"][aria-label="\u5f3a\u8c03\u8272"]').fill("#e07a9a");
  await dialog.getByRole("textbox", { name: "\u4e3b\u9898\u540d\u79f0" }).fill("\u6d77\u98ce\u7b14\u8bb0");
  await dialog.getByRole("button", { name: "\u6dfb\u52a0\u4e3b\u9898" }).click();
  await keepThemeTrial(dialog, "\u4fdd\u7559\u4e3b\u9898");
  await dialog.locator('[data-slot="surface-card"]', { hasText: "\u6d77\u98ce\u7b14\u8bb0" }).waitFor({ state: "visible" });

  await assertNoOverflow(page, "phone zh-CN appearance customizer");
  await assertNoCspViolations(page);
  assertNoErrors();
});
