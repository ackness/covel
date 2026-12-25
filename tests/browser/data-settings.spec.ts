import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp } from "./harness.ts";

// Minimal valid 1x1 PNG (67 bytes) for testing stored media upload/list/delete.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop: Data settings exports without keys, backs up, resets, restores, rejects malicious import, imports valid JSON, and lists/deletes stored media", async (t) => {
  const { page, server, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  // Seed a stored PNG asset via existing D5 upload endpoint so Stored media displays a real thumbnail & quota.
  const uploadRes = await fetch(`${server.url}/assets/upload?label=Harbor+Sketch`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: TINY_PNG,
  });
  assert.equal(uploadRes.status, 200);

  // Also inject a secret-looking key into localStorage to verify Export never leaks it.
  await page.evaluate(() => {
    localStorage.setItem("apiKey", "sk-never-export-this");
    localStorage.setItem("password", "never-export-password");
  });

  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  const dataSection = dialog.locator(".data-section");

  // Configure theme = paper + wide width + accent color, then Back up & Export.
  await dialog.getByRole("combobox", { name: "Theme" }).selectOption("paper");
  await page.waitForFunction(() => document.documentElement.dataset.theme === "paper");
  await dialog.getByRole("combobox", { name: "Reading width" }).selectOption("wide");
  await dialog.locator('input[type="color"][aria-label="Accent"]').fill("#2a8a7e");

  await dataSection.getByRole("button", { name: "Back up now" }).click();
  await dataSection.getByText("Local backup updated.").waitFor({ state: "visible" });

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    dataSection.getByRole("button", { name: "Export settings" }).click(),
  ]);
  const downloadedPath = await download.path();
  assert.ok(downloadedPath);
  const exportedText = await readFile(downloadedPath, "utf8");
  assert.doesNotMatch(exportedText, /sk-never-export-this|never-export-password|apiKey|password/);
  const exported = JSON.parse(exportedText) as { covelSettings: number; settings: { theme: string; readingWidth: string } };
  assert.equal(exported.covelSettings, 1);
  assert.equal(exported.settings.theme, "paper");
  assert.equal(exported.settings.readingWidth, "wide");

  // Reset settings with 2-click inline confirmation -> reverts theme & accent back to defaults.
  await dataSection.getByRole("button", { name: "Reset settings" }).click();
  await dataSection.getByRole("button", { name: "Confirm reset" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "panel");
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--accent")), "");

  // Restore backup -> brings paper + wide + #2a8a7e back cleanly!
  await dataSection.getByRole("button", { name: "Restore backup" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "paper");
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--accent")), "#2a8a7e");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.width), "wide");

  // Reject malicious settings import containing url(https://...) without changing active settings.
  const fileInput = dataSection.locator('input[type="file"]');
  await fileInput.setInputFiles({
    name: "malicious-settings.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({ covelSettings: 1, settings: { theme: "abyss", appearance: { ground: "url(https://evil.example/bg.png)" } } }),
    ),
  });
  await dataSection.locator('[role="status"].problem').waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "paper");

  // Import valid settings JSON -> applies abyss + narrow + pluginDefaults + developerMode cleanly and rebinds open forms synchronously even while abyss CSS is delayed!
  const narratorCard = dialog.locator(".schema-card", { hasText: "Narrator" });
  await narratorCard.getByRole("combobox", { name: "Passage length" }).selectOption({ label: "Long" });
  let releaseCss!: () => void;
  let cssRequested!: () => void;
  const cssWait = new Promise<void>((r) => { cssRequested = r; });
  const cssGate = new Promise<void>((r) => { releaseCss = r; });
  await page.route("**/themes/abyss/theme.css", async (route) => {
    cssRequested();
    await cssGate;
    await route.continue();
  }, { times: 1 });
  await fileInput.setInputFiles({
    name: "valid-settings.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      covelSettings: 1,
      settings: {
        theme: "abyss", mode: "dark", readingWidth: "narrow", developerMode: true,
        pluginDefaults: { "official.narrator": { length: "short" } },
      },
    })),
  });
  await cssWait;
  // BEFORE abyss CSS finishes loading, the form MUST already be rebound to "Short", and editing Perspective must keep length="short"!
  const reboundNarrator = dialog.locator(".schema-card", { hasText: "Narrator" });
  assert.equal(await reboundNarrator.getByRole("combobox", { name: "Passage length" }).locator("option:checked").textContent(), "Short");
  await reboundNarrator.getByRole("combobox", { name: "Perspective" }).selectOption({ label: "First person (I)" });
  releaseCss();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "abyss");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.width), "narrow");
  assert.equal(await dialog.getByRole("combobox", { name: "Reading width" }).inputValue(), "narrow");
  assert.equal(await dialog.locator(".settings-row", { hasText: "Developer mode" }).getByRole("button").getAttribute("aria-pressed"), "true");
  const storedDefaults = await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}"));
  assert.equal(storedDefaults["official.narrator"]?.length, "short");
  assert.equal(storedDefaults["official.narrator"]?.perspective, "first");

  // Stored media displays uploaded Harbor Sketch with loaded thumbnail, quota, and deletes on 2-click confirm.
  const mediaItem = dataSection.locator(".portrait-item", { hasText: "Harbor Sketch" });
  await mediaItem.waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>(".data-section .portrait-item img");
    return Boolean(img && img.complete && img.naturalWidth > 0);
  });
  await dataSection.getByText(/Storage used: .* \//).waitFor({ state: "visible" });
  await mediaItem.getByRole("button", { name: "Delete" }).click();
  await mediaItem.getByRole("button", { name: "Confirm" }).click();
  await dataSection.getByText("No stored media files.").waitFor({ state: "visible" });

  // Light mode check & zero overflow.
  await dialog.getByRole("button", { name: /Light mode|Dark mode/ }).click();
  await assertNoOverflow(page, "desktop data settings");
  assertNoErrors();
});

test("phone & zh-CN: localized Data settings and public-mode media notice render cleanly without overflow", async (t) => {
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--public"] },
  });

  await page.getByRole("button", { name: "\u8bbe\u7f6e" }).click();
  const dialog = page.getByRole("dialog", { name: "\u8bbe\u7f6e" });
  await dialog.waitFor({ state: "visible" });

  const dataSection = dialog.locator(".data-section");
  await dataSection.getByRole("heading", { name: "\u6570\u636e\u7ba1\u7406" }).waitFor({ state: "visible" });
  await dataSection.getByRole("button", { name: "\u7acb\u5373\u5907\u4efd" }).click();
  await dataSection.getByText("\u5df2\u66f4\u65b0\u672c\u5730\u5907\u4efd\u3002").waitFor({ state: "visible" });
  await dataSection.getByText("\u516c\u5171\u670d\u52a1\u6a21\u5f0f\u4e0d\u542f\u7528\u670d\u52a1\u5668\u5a92\u4f53\u5b58\u50a8\u3002").waitFor({ state: "visible" });

  await assertNoOverflow(page, "phone zh-CN data settings");
  assertNoErrors();
});
