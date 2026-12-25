import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGameSettings,
  selectRadixOption,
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

test("getting ready keeps 2-click default start collapsed and supports choosing gameplay pack and plugins before start", async (t) => {
  const server = await startServer(t);

  // 1. Default 2-click start stays collapsed and unchanged.
  const def = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const ready = def.page.locator('[data-slot="getting-ready"]');
  await ready.waitFor({ state: "visible" });
  assert.equal(await ready.locator("button").first().getAttribute("aria-expanded"), "false", "getting-ready starts collapsed");
  await assertNoOverflow(def.page, "desktop home collapsed");

  await startDemoGame(def.page, { world: "Mistport: Quiet Fog" });
  const drawer = await openGameSettings(def.page);
  assert.equal(await drawer.getByRole("switch", { name: /^Encounter\b/ }).isChecked(), false);
  assert.equal(await drawer.getByRole("switch", { name: /^Relations\b/ }).isChecked(), true);
  assert.equal(await drawer.getByRole("switch", { name: /^Time\b/ }).isChecked(), true);
  await drawer.getByRole("button", { name: "Close" }).click();
  await drawer.waitFor({ state: "hidden" });
  def.assertNoErrors();

  // 2. Desktop: open disclosure, pick Tabletop RPG pack, test Reset to world default, re-pick pack & toggle Guide off, verify active plugins in started game.
  const custom = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await custom.page.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  const customReady = custom.page.locator('[data-slot="getting-ready"]');
  await customReady.locator("button").first().click();
  await selectRadixOption(custom.page, customReady.getByRole("combobox", { name: "Gameplay pack" }), "Tabletop RPG");
  await customReady.locator('[data-slot="badge"]').waitFor({ state: "visible" });
  assert.equal(await customReady.getByRole("radio", { name: "Encounter" }).getAttribute("aria-checked"), "true");
  await customReady.getByRole("button", { name: "Reset to world default" }).click();
  assert.equal(await customReady.locator('[data-slot="badge"]').isVisible(), false);
  await selectRadixOption(custom.page, customReady.getByRole("combobox", { name: "Gameplay pack" }), "Tabletop RPG");
  await customReady.locator('[data-slot="badge"]').waitFor({ state: "visible" });
  await customReady.getByRole("switch", { name: "Guide" }).click();
  assert.equal(await customReady.getByRole("switch", { name: "Guide" }).isChecked(), false);
  await assertNoOverflow(custom.page, "desktop home expanded");

  await startDemoGame(custom.page);
  await custom.page.locator('[data-slot="side-panel"] [role="tab"]', { hasText: "Time" }).waitFor({ state: "visible" });
  const drawer2 = await openGameSettings(custom.page);
  assert.equal(await drawer2.getByRole("switch", { name: /^Encounter\b/ }).isChecked(), true);
  assert.equal(await drawer2.getByRole("switch", { name: /^Relations\b/ }).isChecked(), false);
  assert.equal(await drawer2.getByRole("switch", { name: /^Guide\b/ }).isChecked(), false);
  await drawer2.getByRole("button", { name: "Close" }).click();
  await drawer2.waitFor({ state: "hidden" });
  custom.assertNoErrors();

  // 3. Phone zh-CN: localized disclosure & gameplay pack chooser render cleanly with zero overflow.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await phone.page.locator('[data-slot="world-selector"] button', { hasText: "\u96fe\u6e2f\uff1a\u96fe\u9759\u4e4b\u65f6" }).click();
  const phoneReady = phone.page.locator('[data-slot="getting-ready"]');
  await phoneReady.locator("button").first().click();
  await selectRadixOption(phone.page, phoneReady.getByRole("combobox").first(), "\u821e\u53f0\u4e0e\u5267\u60c5");
  await phoneReady.locator('[data-slot="badge"]').waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN getting-ready expanded");
  phone.assertNoErrors();
});
