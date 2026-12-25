import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  sendAnswer,
  startDemoGame,
  startServer,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop & phone: Developer section stays hidden until switched on, shows model calls, updates retention, clears, and stays off in public mode", async (t) => {
  const server = await startServer(t);
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const debugRequests: string[] = [];
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith("/debug")) debugRequests.push(path);
  });

  // Start a demo game and take one turn so model calls are recorded.
  await startDemoGame(page, { world: "A Letter for the Lighthouse" });
  await sendAnswer(page, "Check the harbour lantern");

  // Open Global Settings: Developer section is hidden by default with zero /debug fetches.
  await page.locator("button[aria-label='Settings']").click();
  const dialog = page.locator("dialog.settings-dialog");
  await dialog.waitFor({ state: "visible" });
  const devSection = dialog.locator(".dev-section");
  assert.equal(await devSection.isVisible(), false, "Developer section must be hidden by default");
  assert.equal(debugRequests.length, 0, "hidden Developer section must not fetch /debug");

  // Toggle Developer mode ON -> reveals Developer section with recorded model calls.
  const devToggle = dialog.locator(".settings-grid .settings-row", { hasText: "Developer mode" }).locator("button");
  assert.equal(await devToggle.getAttribute("aria-pressed"), "false");
  await devToggle.click();
  assert.equal(await devToggle.getAttribute("aria-pressed"), "true");
  await devSection.waitFor({ state: "visible" });
  await page.waitForFunction(() => (document.querySelector(".dev-section")?.textContent ?? "").includes("demo"));
  assert.ok(debugRequests.includes("/debug"));
  const devText = (await devSection.textContent()) ?? "";
  assert.match(devText, /calls/);
  assert.match(devText, /cache/);
  assert.match(devText, /ms/);
  assert.match(devText, /unpriced/);

  // Update retention settings -> saved & survives page reload.
  const retSelects = devSection.locator("select[aria-label='Keep records']");
  await retSelects.nth(0).selectOption("30");
  await page.waitForFunction(() => (document.querySelector(".dev-section .models-status")?.textContent ?? "").includes("Saved"));
  await retSelects.nth(1).selectOption("2000");
  await page.waitForFunction(() => (document.querySelector(".dev-section .models-status")?.textContent ?? "").includes("Saved"));
  await assertNoOverflow(page, "desktop developer dark");

  // Switch to Light mode in Settings and verify zero overflow.
  await dialog.locator(".settings-grid .settings-row", { hasText: "Appearance" }).locator("button").click();
  await assertNoOverflow(page, "desktop developer light");
  await dialog.locator(".drawer-head button").click();

  // Reloading keeps Developer mode ON and retention at 30 days / 2000 calls.
  await page.reload();
  await page.locator("main.game").waitFor({ state: "visible" });
  await page.locator("button[aria-label='Settings']").click();
  await devSection.waitFor({ state: "visible" });
  await page.waitForFunction(() => (document.querySelector(".dev-section")?.textContent ?? "").includes("demo"));
  assert.equal(await devSection.locator("select[aria-label='Keep records']").nth(0).inputValue(), "30");
  assert.equal(await devSection.locator("select[aria-label='Keep records']").nth(1).inputValue(), "2000");

  // Clear records -> empties call list cleanly; toggling OFF hides section again.
  await devSection.locator("button.problem", { hasText: "Clear" }).click();
  await page.waitForFunction(() => (document.querySelector(".dev-section")?.textContent ?? "").includes("No model calls recorded yet."));
  await devToggle.click();
  assert.equal(await devSection.isVisible(), false);
  await dialog.locator(".drawer-head button").click();
  assertNoErrors();

  // Phone 390x844 zh-CN: localized Developer section fits with zero overflow.
  const mobile = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await mobile.page.evaluate(() => localStorage.setItem("developerMode", "1"));
  await mobile.page.locator("button[aria-label='\u8bbe\u7f6e']").click();
  const mobileDev = mobile.page.locator("dialog.settings-dialog .dev-section");
  await mobileDev.waitFor({ state: "visible" });
  await mobile.page.waitForFunction(() => (document.querySelector(".dev-section")?.textContent ?? "").includes("\u7f13\u5b58"));
  assert.match((await mobileDev.textContent()) ?? "", /\u5f00\u53d1\u8005/);
  assert.match((await mobileDev.textContent()) ?? "", /\u4fdd\u7559\u8bb0\u5f55/);
  await assertNoOverflow(mobile.page, "phone developer zh-CN");
  mobile.assertNoErrors();

  // Public mode hides Developer mode toggle/section and returns 403 on /debug.
  const pubServer = await startServer(t, { args: ["--public"] });
  const pub = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.desktop });
  await pub.page.locator("button[aria-label='Settings']").click();
  await pub.page.locator("dialog.settings-dialog").waitFor({ state: "visible" });
  assert.equal(await pub.page.locator("dialog.settings-dialog .dev-section").count(), 0);
  assert.equal(await pub.page.locator("dialog.settings-dialog .settings-row", { hasText: "Developer mode" }).count(), 0);
  assert.equal((await fetch(`${pubServer.url}/debug`)).status, 403);
  pub.assertNoErrors();

  // #14: Corrupt models.json surfaces explicit error banner on Home + Settings while keeping Developer /debug accessible!
  writeFileSync(server.modelsPath, "{corrupt json");
  const broken = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await broken.page.locator('.no-model-bar[role="alert"]', { hasText: "Models config file is invalid" }).waitFor({ state: "visible" });
  await broken.page.locator("button[aria-label='Settings']").click();
  const bDlg = broken.page.locator("dialog.settings-dialog");
  await bDlg.waitFor({ state: "visible" });
  await bDlg.locator('[role="alert"].problem', { hasText: "Models config file is invalid" }).waitFor({ state: "visible" });
  await bDlg.locator(".settings-grid .settings-row", { hasText: "Developer mode" }).locator("button").click();
  await bDlg.locator(".dev-section").waitFor({ state: "visible" });
  await broken.page.waitForFunction(() => (document.querySelector(".dev-section")?.textContent ?? "").includes("No model calls recorded yet."));
  assert.equal(readFileSync(server.modelsPath, "utf8"), "{corrupt json");
  broken.assertNoErrors();
});
