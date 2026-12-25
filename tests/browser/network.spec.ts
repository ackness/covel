import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { networkKeysPathOf, networkPathOf } from "../../cli/proxy.ts";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, openGlobalSettings, toggleColorMode } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop & phone: Network proxy settings save, scrub credentials, reload, validate errors, and clear cleanly", async (t) => {
  const desktop = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  const dialog = await openGlobalSettings(desktop.page, "Network");

  // Configure proxy URL, bypass list, and optional authentication.
  await dialog.getByRole("textbox", { name: "Proxy URL" }).fill("http://127.0.0.1:7890");
  await dialog.getByRole("textbox", { name: "Bypass list" }).fill("localhost, .internal");
  await dialog.getByRole("button", { name: "Proxy authentication" }).click();
  await dialog.getByRole("textbox", { name: "Proxy username" }).fill("alice");
  await dialog.getByRole("textbox", { name: "Proxy password" }).fill("BrowserSecret123");
  await dialog.getByRole("button", { name: "Apply proxy" }).click();

  await dialog.getByText("Credentials saved (leave blank to keep)").waitFor({ state: "visible" });
  assert.equal(await dialog.getByRole("textbox", { name: "Proxy password" }).inputValue(), "");
  await assertNoOverflow(desktop.page, "desktop network settings dark");

  // Disk check: credentials stored only in 0600 keys file, never in network.json.
  const netJson = readFileSync(networkPathOf(desktop.server.modelsPath), "utf8");
  assert.doesNotMatch(netJson, /alice|BrowserSecret123/);
  assert.match(netJson, /http:\/\/127\.0\.0\.1:7890/);
  if (process.platform !== "win32") {
    assert.equal(statSync(networkKeysPathOf(desktop.server.modelsPath)).mode & 0o777, 0o600);
  }

  // Reload and verify persisted proxy state without exposing credentials.
  await desktop.page.reload({ waitUntil: "domcontentloaded" });
  await desktop.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  const reloaded = await openGlobalSettings(desktop.page, "Network");
  assert.equal(await reloaded.getByRole("textbox", { name: "Proxy URL" }).inputValue(), "http://127.0.0.1:7890");
  assert.equal(await reloaded.getByRole("textbox", { name: "Bypass list" }).inputValue(), "localhost, .internal");
  await reloaded.getByRole("button", { name: "Proxy authentication" }).click();
  await reloaded.getByText("Credentials saved (leave blank to keep)").waitFor({ state: "visible" });

  // Light mode parity check.
  await reloaded.getByRole("button", { name: "Close" }).click();
  await reloaded.waitFor({ state: "hidden" });
  await toggleColorMode(desktop.page);
  assert.equal(await desktop.page.evaluate(() => document.documentElement.dataset.mode), "light");
  const lightDialog = await openGlobalSettings(desktop.page, "Network");
  await assertNoOverflow(desktop.page, "desktop network settings light");

  // Clear proxy removes saved config & keys cleanly.
  await lightDialog.getByRole("button", { name: "Clear proxy" }).click();
  await desktop.page.waitForFunction(() => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Proxy URL"]');
    return input !== null && input.value === "";
  });
  assert.equal(existsSync(networkPathOf(desktop.server.modelsPath)), false);
  assert.equal(existsSync(networkKeysPathOf(desktop.server.modelsPath)), false);
  desktop.assertNoErrors();

  // Phone + zh-CN: localized Network section saves cleanly without horizontal overflow.
  const phone = await openApp(t, { browser, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  const zhDialog = await openGlobalSettings(phone.page, "\u7f51\u7edc");
  await zhDialog.getByRole("textbox", { name: "\u4ee3\u7406\u5730\u5740" }).fill("http://127.0.0.1:7890");
  await zhDialog.getByRole("button", { name: "\u5e94\u7528\u4ee3\u7406" }).click();
  await phone.page.locator('[data-slot="toast"]', { hasText: "\u5df2\u4fdd\u5b58" }).waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh network settings");
  phone.assertNoErrors();
});
