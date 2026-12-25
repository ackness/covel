import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import {
  VIEWPORTS,
  assertNoCspViolations,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGlobalSettings,
  selectRadixOption,
} from "./harness.ts";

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

  // Seed a stored PNG asset via D5 upload endpoint so Stored media displays a real thumbnail & quota.
  const uploadRes = await fetch(`${server.url}/assets/upload?label=Harbor+Sketch`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: TINY_PNG,
  });
  assert.equal(uploadRes.status, 200);

  // Inject secret-looking keys into localStorage to verify Export never leaks them.
  await page.evaluate(() => {
    localStorage.setItem("apiKey", "sk-never-export-this");
    localStorage.setItem("password", "never-export-password");
  });

  const dialog = await openGlobalSettings(page, "Settings");

  // Configure theme = lantern-chronicle + wide width + declarative theme setting + accent color, then Back up & Export.
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Theme" }), "Lantern Chronicle");
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Reading width" }), "Wide");

  await dialog.getByRole("tab", { name: "Appearance" }).click();
  await selectRadixOption(
    page,
    dialog.locator('[data-slot="theme-settings-section"]').getByRole("combobox", { name: "Chronicle palette" }),
    "Marsh moss",
  );
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-tone") === "moss");
  await dialog.locator('input[type="color"][aria-label="Accent"]').fill("#2a8a7e");

  await dialog.getByRole("tab", { name: "Data" }).click();
  await dialog.getByRole("button", { name: "Back up now" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Local backup updated." }).waitFor({ state: "visible" });
  await dialog.getByText(/Last backup:/).waitFor({ state: "visible" });

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    dialog.getByRole("button", { name: "Export settings" }).click(),
  ]);
  const downloadedPath = await download.path();
  assert.ok(downloadedPath);
  const exportedText = await readFile(downloadedPath, "utf8");
  assert.doesNotMatch(exportedText, /sk-never-export-this|never-export-password|apiKey|password/);
  const exported = JSON.parse(exportedText) as {
    covelSettings: number;
    settings: {
      theme: string;
      readingWidth: string;
      themeSettings?: Record<string, Record<string, unknown>>;
    };
  };
  assert.equal(exported.covelSettings, 1);
  assert.equal(exported.settings.theme, "lantern-chronicle");
  assert.equal(exported.settings.readingWidth, "wide");
  assert.equal(exported.settings.themeSettings?.["lantern-chronicle"]?.parchmentTone, "moss");

  // Reset settings via Tier-3 ConfirmDialog -> reverts theme, accent & themeSettings back to defaults.
  const confirmDialog = page.locator('[data-slot="confirm-dialog"]');
  await dialog.getByRole("button", { name: "Reset settings" }).click();
  await confirmDialog.waitFor({ state: "visible" });
  await confirmDialog.getByRole("button", { name: "Confirm reset" }).click();
  await confirmDialog.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--accent")), "");
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme-tone")), null);

  // Restore backup via Tier-3 ConfirmDialog -> brings lantern-chronicle + wide + #2a8a7e + moss back cleanly!
  await dialog.getByRole("button", { name: "Restore backup" }).click();
  await confirmDialog.waitFor({ state: "visible" });
  await confirmDialog.getByRole("button", { name: "Confirm" }).click();
  await confirmDialog.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--accent")), "#2a8a7e");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.width), "wide");
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme-tone")), "moss");

  // Reject malicious settings import containing url(https://...) without opening ConfirmDialog or changing active settings.
  const fileInput = dialog.locator('input[type="file"][aria-label="Import settings"]');
  await fileInput.setInputFiles({
    name: "malicious-settings.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({ covelSettings: 1, settings: { theme: "midnight-dossier", appearance: { ground: "url(https://evil.example/bg.png)" } } }),
    ),
  });
  await dialog.locator('[role="alert"]', { hasText: /Rejected:/ }).waitFor({ state: "visible" });
  assert.equal(await confirmDialog.count(), 0, "invalid import must reject immediately before confirmation");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "lantern-chronicle");

  // Import valid settings JSON -> applies midnight-dossier + narrow + pluginDefaults + developerMode + themeSettings and rebinds open forms synchronously even while CSS is delayed!
  await dialog.getByRole("tab", { name: "Plugins" }).click();
  const narratorCard = dialog.locator('[data-slot="surface-card"]', { hasText: "Narrator" }).first();
  await selectRadixOption(page, narratorCard.getByRole("combobox", { name: "Passage length" }), "Long");
  await dialog.getByRole("tab", { name: "Data" }).click();

  let releaseCss!: () => void;
  let cssRequested!: () => void;
  const cssWait = new Promise<void>((r) => {
    cssRequested = r;
  });
  const cssGate = new Promise<void>((r) => {
    releaseCss = r;
  });
  await page.route(
    "**/themes/midnight-dossier/theme.css",
    async (route) => {
      cssRequested();
      await cssGate;
      await route.continue();
    },
    { times: 1 },
  );
  await dialog.locator('input[type="file"][aria-label="Import settings"]').setInputFiles({
    name: "valid-settings.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        covelSettings: 1,
        settings: {
          theme: "midnight-dossier",
          mode: "dark",
          readingWidth: "narrow",
          developerMode: true,
          pluginDefaults: { "official.narrator": { length: "short" } },
          themeSettings: { "midnight-dossier": { signalAccent: "cyan" } },
        },
      }),
    ),
  });
  await confirmDialog.waitFor({ state: "visible" });
  await confirmDialog.getByRole("button", { name: "Confirm" }).click();
  await confirmDialog.waitFor({ state: "detached" });
  await cssWait;

  // BEFORE midnight-dossier CSS finishes loading, switching to Plugins MUST already show "Short", and editing Perspective must keep length="short"!
  await dialog.getByRole("tab", { name: "Plugins" }).click();
  const reboundNarrator = dialog.locator('[data-slot="surface-card"]', { hasText: "Narrator" }).first();
  assert.equal((await reboundNarrator.getByRole("combobox", { name: "Passage length" }).textContent())?.trim(), "Short");
  await selectRadixOption(page, reboundNarrator.getByRole("combobox", { name: "Perspective" }), "First person (I)");
  releaseCss();

  await page.waitForFunction(() => document.documentElement.dataset.theme === "midnight-dossier");
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme-signal")), "cyan");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.width), "narrow");

  await dialog.getByRole("tab", { name: "Settings" }).click();
  assert.equal((await dialog.getByRole("combobox", { name: "Reading width" }).textContent())?.trim(), "Narrow");
  assert.equal(await dialog.getByRole("switch", { name: "Developer mode" }).getAttribute("aria-checked"), "true");
  const storedDefaults = await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}"));
  assert.equal(storedDefaults["official.narrator"]?.length, "short");
  assert.equal(storedDefaults["official.narrator"]?.perspective, "first");

  // Stored media displays uploaded Harbor Sketch with loaded thumbnail, quota, and deletes via ConfirmDialog.
  await dialog.getByRole("tab", { name: "Data" }).click();
  const mediaItem = dialog.locator('[data-slot="surface-card"]', { hasText: "Harbor Sketch" });
  await mediaItem.waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('[data-slot="dialog-content"] [data-slot="surface-card"] img[data-state="ready"]');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  });
  await dialog.getByText("Storage used").waitFor({ state: "visible" });
  await mediaItem.getByRole("button", { name: "Delete" }).click();
  await confirmDialog.waitFor({ state: "visible" });
  await confirmDialog.getByRole("button", { name: "Confirm" }).click();
  await confirmDialog.waitFor({ state: "detached" });
  await dialog.getByText("No stored media files.").waitFor({ state: "visible" });

  // Light mode check & zero overflow.
  await dialog.getByRole("tab", { name: "Settings" }).click();
  await dialog.getByRole("switch", { name: /Light mode|Dark mode/ }).click();
  await assertNoOverflow(page, "desktop data settings");
  await assertNoCspViolations(page);
  assertNoErrors();
});

test("phone & zh-CN: localized Data settings and public-mode media notice render cleanly without overflow", async (t) => {
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--public"] },
  });

  const dialog = await openGlobalSettings(page, "\u6570\u636e\u7ba1\u7406");
  await dialog.getByRole("heading", { name: "\u6570\u636e\u7ba1\u7406" }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "\u7acb\u5373\u5907\u4efd" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "\u5df2\u66f4\u65b0\u672c\u5730\u5907\u4efd\u3002" }).waitFor({ state: "visible" });
  await dialog.getByText("\u516c\u5171\u670d\u52a1\u6a21\u5f0f\u4e0d\u542f\u7528\u670d\u52a1\u5668\u5a92\u4f53\u5b58\u50a8\u3002").waitFor({ state: "visible" });

  await assertNoOverflow(page, "phone zh-CN data settings");
  await assertNoCspViolations(page);
  assertNoErrors();
});
