import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGlobalSettings,
  selectRadixOption,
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
  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  await sendAnswer(page, "Check the harbour lantern");

  // Open Global Settings: Developer tab is hidden by default with zero /debug fetches.
  const dialog = await openGlobalSettings(page);
  assert.equal(await dialog.getByRole("tab", { name: "Developer" }).count(), 0, "Developer tab must be hidden by default");
  assert.equal(debugRequests.length, 0, "hidden Developer tab must not fetch /debug");

  // Toggle Developer mode ON -> reveals Developer tab with recorded model calls.
  const devToggle = dialog.getByRole("switch", { name: "Developer mode" });
  assert.equal(await devToggle.isChecked(), false);
  await devToggle.click();
  assert.equal(await devToggle.isChecked(), true);
  await dialog.getByRole("tab", { name: "Developer" }).click();
  const devPanel = dialog.getByRole("tabpanel");
  await devPanel.getByText("demo").first().waitFor({ state: "visible" });
  assert.ok(debugRequests.includes("/debug"));
  const devText = (await devPanel.textContent()) ?? "";
  assert.match(devText, /calls/);
  assert.match(devText, /cache/);
  assert.match(devText, /ms/);
  assert.match(devText, /unpriced/);

  // Update retention settings -> saved & survives page reload.
  await selectRadixOption(page, devPanel.getByRole("combobox", { name: "Keep records" }), "30 days");
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).last().waitFor({ state: "visible" });
  await selectRadixOption(page, devPanel.getByRole("combobox", { name: /500 calls/ }), "2000 calls");
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).last().waitFor({ state: "visible" });
  await assertNoOverflow(page, "desktop developer dark");

  // Switch to Light mode in Settings and verify zero overflow.
  await dialog.getByRole("tab", { name: "Settings" }).click();
  await dialog.getByRole("switch", { name: "Light mode" }).click();
  await dialog.getByRole("tab", { name: "Developer" }).click();
  await assertNoOverflow(page, "desktop developer light");
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  // Reloading keeps Developer mode ON and retention at 30 days / 2000 calls.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".game").waitFor({ state: "visible" });
  const reloadedDialog = await openGlobalSettings(page, "Developer");
  const reloadedPanel = reloadedDialog.getByRole("tabpanel");
  await reloadedPanel.getByText("demo").first().waitFor({ state: "visible" });
  assert.match((await reloadedPanel.getByRole("combobox", { name: "Keep records" }).textContent()) ?? "", /30 days/);
  assert.match((await reloadedPanel.getByRole("combobox", { name: /2000 calls/ }).textContent()) ?? "", /2000 calls/);

  // Clear records via ConfirmDialog -> empties call list cleanly; toggling OFF hides tab again.
  await reloadedPanel.getByRole("button", { name: "Clear" }).click();
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Clear" }).click();
  await reloadedPanel.getByText("No model calls recorded yet.").waitFor({ state: "visible" });
  await reloadedDialog.getByRole("tab", { name: "Settings" }).click();
  await reloadedDialog.getByRole("switch", { name: "Developer mode" }).click();
  assert.equal(await reloadedDialog.getByRole("tab", { name: "Developer" }).count(), 0);
  await reloadedDialog.getByRole("button", { name: "Close" }).click();
  await reloadedDialog.waitFor({ state: "hidden" });
  assertNoErrors();

  // Phone 390x844 zh-CN: localized Developer tab fits with zero overflow.
  const mobile = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await mobile.page.evaluate(() => localStorage.setItem("developerMode", "1"));
  const mobileDialog = await openGlobalSettings(mobile.page, "\u5f00\u53d1\u8005");
  const mobilePanel = mobileDialog.getByRole("tabpanel");
  await mobilePanel.getByText(/\u7f13\u5b58/).first().waitFor({ state: "visible" });
  assert.match((await mobilePanel.textContent()) ?? "", /\u5f00\u53d1\u8005/);
  assert.match((await mobilePanel.textContent()) ?? "", /\u4fdd\u7559\u8bb0\u5f55/);
  await assertNoOverflow(mobile.page, "phone developer zh-CN");
  mobile.assertNoErrors();

  // Public mode hides Developer mode toggle/tab and returns 403 on /debug.
  const pubServer = await startServer(t, { args: ["--public"] });
  const pub = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.desktop });
  const pubDialog = await openGlobalSettings(pub.page);
  assert.equal(await pubDialog.getByRole("tab", { name: "Developer" }).count(), 0);
  assert.equal(await pubDialog.getByRole("switch", { name: "Developer mode" }).count(), 0);
  assert.equal((await fetch(`${pubServer.url}/debug`)).status, 403);
  pub.assertNoErrors();

  // Corrupt models.json surfaces explicit error banner on Home + Models tab while keeping Developer /debug accessible!
  writeFileSync(server.modelsPath, "{corrupt json");
  const broken = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await broken.page.locator('[data-slot="model-config-error"]', { hasText: "Models config file is invalid" }).waitFor({ state: "visible" });
  const bDlg = await openGlobalSettings(broken.page, "Models");
  await bDlg.getByRole("alert").filter({ hasText: "Models config file is invalid" }).waitFor({ state: "visible" });
  await bDlg.getByRole("tab", { name: "Settings" }).click();
  await bDlg.getByRole("switch", { name: "Developer mode" }).click();
  await bDlg.getByRole("tab", { name: "Developer" }).click();
  await bDlg.getByRole("tabpanel").getByText("No model calls recorded yet.").waitFor({ state: "visible" });
  assert.equal(readFileSync(server.modelsPath, "utf8"), "{corrupt json");
  broken.assertNoErrors();
});
