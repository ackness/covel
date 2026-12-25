import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, selectRadixOption, sendAnswer, startServer, waitForState } from "./harness.ts";

let browser: Browser;

before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

test("create, revise, translate and play a world pack by talking on desktop and phone", async (t) => {
  const server = await startServer(t);

  // 1. Desktop: built-in world shows Create world only (not Revise/Translate); create -> revise -> translate -> play!
  const desk = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await desk.page.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  assert.equal(await desk.page.getByRole("button", { name: "Revise world" }).count(), 0);
  await desk.page.getByRole("button", { name: "Create world" }).click();
  const dlg = desk.page.locator('[data-slot="world-author"]');
  await dlg.waitFor({ state: "visible" });
  await dlg.locator("textarea").fill("A brass observatory hanging above a canyon of clouds.");
  await dlg.locator("#author-slug").fill("cloud-lens");
  await dlg.getByRole("button", { name: "Apply" }).click();
  await dlg.waitFor({ state: "detached" });

  // Newly created world is selected on Home and shows Revise & Translate buttons.
  await desk.page.locator('[data-slot="home-hero"] h1', { hasText: "A brass observatory" }).waitFor({ state: "visible" });
  await desk.page.getByRole("button", { name: "Revise world" }).click();
  await dlg.waitFor({ state: "visible" });
  await dlg.locator("textarea").fill("Add a cracked bronze telescope facing north.");
  await dlg.getByRole("button", { name: "Apply" }).click();
  await dlg.waitFor({ state: "detached" });

  await desk.page.getByRole("button", { name: "Translate world" }).click();
  await dlg.waitFor({ state: "visible" });
  await selectRadixOption(desk.page, dlg.getByRole("combobox", { name: "Target language" }), /\(zh\)/);
  await dlg.getByRole("button", { name: "Apply" }).click();
  await dlg.waitFor({ state: "detached" });
  await assertNoOverflow(desk.page, "desktop home after authoring");

  // Start and play a real turn in the newly created world!
  await desk.page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await desk.page.locator(".game").waitFor({ state: "visible" });
  await waitForState(desk.page, "idle");
  await sendAnswer(desk.page, "Look through the bronze telescope");
  desk.assertNoErrors();

  // 2. Phone zh-CN: translated title appears and localized Create/Revise/Translate dialog fits with zero overflow.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await phone.page.locator('[data-slot="world-selector"] button', { hasText: "(zh)" }).click();
  await phone.page.getByRole("button", { name: "\u4fee\u6539\u4e16\u754c" }).click();
  const phoneDlg = phone.page.locator('[data-slot="world-author"]');
  await phoneDlg.waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN world author dialog");
  await phoneDlg.getByRole("button", { name: "\u5173\u95ed" }).click();
  await phoneDlg.waitFor({ state: "detached" });
  phone.assertNoErrors();
});
