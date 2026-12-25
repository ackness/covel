import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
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
  const readyDetails = def.page.locator("details.getting-ready");
  await readyDetails.waitFor({ state: "visible" });
  assert.equal(await readyDetails.getAttribute("open"), null, "getting-ready starts collapsed");
  await assertNoOverflow(def.page, "desktop home collapsed");

  await startDemoGame(def.page, { world: "A Letter for the Lighthouse" });
  await def.page.locator("nav.rail button.rail-item", { hasText: "Plugins" }).click();
  const drawer = def.page.locator("dialog.side-drawer[open]");
  await drawer.waitFor({ state: "visible" });
  assert.equal(await drawer.getByRole("switch", { name: /^Time\b/ }).isChecked(), false);
  await drawer.getByRole("button", { name: "Close" }).click();
  def.assertNoErrors();

  // 2. Desktop: open disclosure, pick Tabletop RPG pack, test Reset to world default, re-pick pack & toggle Guide off, verify active plugins in started game.
  const custom = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await custom.page.locator("nav.worlds button", { hasText: "A Letter for the Lighthouse" }).click();
  await custom.page.locator("details.getting-ready > summary").click();
  await custom.page.locator("details.getting-ready select").selectOption("tabletop-rpg");
  await custom.page.locator("details.getting-ready .badge").waitFor({ state: "visible" });
  assert.equal(await custom.page.locator('details.getting-ready input[name="ready-combat"][value="official.combat-dnd"]').isChecked(), true);
  await custom.page.locator("details.getting-ready button", { hasText: "Reset to world default" }).click();
  assert.equal(await custom.page.locator("details.getting-ready .badge").isVisible(), false);
  await custom.page.locator("details.getting-ready select").selectOption("tabletop-rpg");
  await custom.page.locator("details.getting-ready .badge").waitFor({ state: "visible" });
  await custom.page.locator('details.getting-ready input[type="checkbox"][value="official.guide"]').uncheck();
  await assertNoOverflow(custom.page, "desktop home expanded");

  await startDemoGame(custom.page);
  // Time panel appears because tabletop-rpg enabled official.time!
  await custom.page.locator(".side-tabs button", { hasText: "Time" }).waitFor({ state: "visible" });
  await custom.page.locator("nav.rail button.rail-item", { hasText: "Plugins" }).click();
  const drawer2 = custom.page.locator("dialog.side-drawer[open]");
  await drawer2.waitFor({ state: "visible" });
  assert.equal(await drawer2.getByRole("switch", { name: /^Encounter\b/ }).isChecked(), true);
  assert.equal(await drawer2.getByRole("switch", { name: /^Guide\b/ }).isChecked(), false);
  await drawer2.getByRole("button", { name: "Close" }).click();
  custom.assertNoErrors();

  // 3. Phone zh-CN: localized disclosure & gameplay pack chooser render cleanly with zero overflow.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await phone.page.locator("nav.worlds button", { hasText: "\u7ed9\u706f\u5854\u7684\u4fe1" }).click();
  await phone.page.locator("details.getting-ready > summary").click();
  await phone.page.locator("details.getting-ready select").selectOption("visual-novel");
  await phone.page.locator("details.getting-ready .badge").waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN getting-ready expanded");
  phone.assertNoErrors();
});
