import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop: switch Abyss/Aurora/Modern/Paper, live-preview edits, save/export/import/delete custom themes, reject external URL import, and persist across reload", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  const externalRequests: string[] = [];
  page.on("request", (req) => {
    if (!req.url().startsWith("http://127.0.0.1:") && !req.url().startsWith("blob:") && !req.url().startsWith("data:")) {
      externalRequests.push(req.url());
    }
  });

  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });

  // 1. Switch through all 4 new themes and verify dual-mode toggle.
  const themeSelect = dialog.getByRole("combobox", { name: "Theme" });
  for (const id of ["abyss", "aurora", "modern", "paper"]) {
    await themeSelect.selectOption(id);
    await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, id);
  }
  await dialog.getByRole("button", { name: /Dark mode|Light mode/ }).click();
  await assertNoOverflow(page, "desktop settings after theme switches");

  // 2. Live preview updates immediately without saving.
  await dialog.getByRole("combobox", { name: "Font family" }).selectOption("mono");
  await dialog.getByRole("slider", { name: "Text size" }).fill("20");
  await dialog.getByRole("slider", { name: "Line height" }).fill("1.6");
  await dialog.getByRole("slider", { name: "Spacing" }).fill("1.25");
  await dialog.getByRole("textbox", { name: "Accent" }).or(dialog.locator('input[type="color"][aria-label="Accent"]')).fill("#ff7a59");

  const previewStyle = await dialog.locator(".appearance-preview").evaluate((node) => ({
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

  // 3. Save custom theme and verify export JSON + persistence across reload.
  await dialog.getByRole("textbox", { name: "Theme name" }).fill("Seaside Slate");
  await dialog.getByRole("button", { name: "Add theme" }).click();
  await dialog.locator(".save-item", { hasText: "Seaside Slate" }).waitFor({ state: "visible" });
  assert.equal(await themeSelect.inputValue(), "custom:seaside-slate");

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    dialog.locator(".save-item", { hasText: "Seaside Slate" }).getByRole("button", { name: "Export" }).click(),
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
  await page.locator("main.home").waitFor({ state: "visible" });
  const persisted = await page.evaluate(() => ({
    size: document.documentElement.style.getPropertyValue("--story-size"),
    accent: document.documentElement.style.getPropertyValue("--accent"),
  }));
  assert.equal(persisted.size, "20px");
  assert.equal(persisted.accent, "#ff7a59");

  // 4. Switching a custom theme's font back to "default" clears --story-font and survives saving + reload (#16).
  await page.getByRole("button", { name: "Settings" }).click();
  await dialog.waitFor({ state: "visible" });
  await dialog.getByRole("combobox", { name: "Font" }).selectOption("default");
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--story-font")), "");
  await dialog.getByRole("textbox", { name: "Theme name" }).fill("Seaside Default");
  await dialog.getByRole("button", { name: "Add theme" }).click();
  await dialog.locator(".save-item", { hasText: "Seaside Default" }).waitFor({ state: "visible" });
  await page.reload();
  await page.locator("main.home").waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--story-font")), "");
  await page.getByRole("button", { name: "Settings" }).click();
  await dialog.waitFor({ state: "visible" });
  assert.equal(await dialog.getByRole("combobox", { name: "Font" }).inputValue(), "default");

  // 5. Reject malicious theme import containing external URL; accept valid theme JSON; then delete.
  const fileInput = dialog.locator('input[type="file"][accept*=".json"]');
  await fileInput.setInputFiles({
    name: "malicious.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ covelTheme: 1, name: "Evil", base: "panel", overrides: { ground: "url(https://evil.example/x.png)" } })),
  });
  await dialog.locator('.appearance-section [role="status"].problem').waitFor({ state: "visible" });
  assert.equal(await dialog.locator(".save-item", { hasText: "Evil" }).count(), 0);
  assert.deepEqual(externalRequests, [], "malicious theme must never trigger external requests");

  await fileInput.setInputFiles({
    name: "imported-dawn.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        covelTheme: 1,
        name: "Imported Dawn",
        base: "aurora",
        mode: "light",
        overrides: { font: "classic", fontSize: 19, accent: "#2a8a7e" },
      }),
    ),
  });
  await dialog.locator(".save-item", { hasText: "Imported Dawn" }).waitFor({ state: "visible" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "aurora");
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--accent")), "#2a8a7e");

  // Delete imported custom theme -> falls back cleanly to base theme.
  await dialog.locator(".save-item", { hasText: "Imported Dawn" }).getByRole("button", { name: "Delete" }).click();
  assert.equal(await dialog.locator(".save-item", { hasText: "Imported Dawn" }).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--accent")), "");
  await assertNoOverflow(page, "desktop settings after delete");
  assertNoErrors();
});

test("phone & zh-CN: localized Appearance customizer, themes and custom theme save fit without overflow", async (t) => {
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
  });

  await page.getByRole("button", { name: "\u8bbe\u7f6e" }).click();
  const dialog = page.getByRole("dialog", { name: "\u8bbe\u7f6e" });
  await dialog.waitFor({ state: "visible" });

  const themeSelect = dialog.getByRole("combobox", { name: "\u4e3b\u9898" });
  const options = await themeSelect.locator("option").allTextContents();
  for (const label of ["\u6df1\u6e0a", "\u6781\u5149", "\u73b0\u4ee3", "\u7eb8\u7b3a"]) {
    assert.ok(options.includes(label), `missing localized theme option ${label}`);
  }
  await themeSelect.selectOption("aurora");
  await page.waitForFunction(() => document.documentElement.dataset.theme === "aurora");

  await dialog.getByRole("slider", { name: "\u5b57\u53f7" }).fill("18");
  await dialog.locator('input[type="color"][aria-label="\u5f3a\u8c03\u8272"]').fill("#e07a9a");
  await dialog.getByRole("textbox", { name: "\u4e3b\u9898\u540d\u79f0" }).fill("\u6d77\u98ce\u7b14\u8bb0");
  await dialog.getByRole("button", { name: "\u6dfb\u52a0\u4e3b\u9898" }).click();
  await dialog.locator(".save-item", { hasText: "\u6d77\u98ce\u7b14\u8bb0" }).waitFor({ state: "visible" });

  await assertNoOverflow(page, "phone zh-CN appearance customizer");
  assertNoErrors();
});
