import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, sendAnswer, startDemoGame, toggleColorMode, waitForState } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop & phone: reply version switcher and side-by-side compare appear only on branched replies", async (t) => {
  const { page, server, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  await startDemoGame(page, { world: "Mistport: Quiet Fog" });

  // Linear story has zero version switchers.
  assert.equal(await page.locator(".reply-versions").count(), 0);
  await sendAnswer(page, "Check the harbor wall");
  assert.equal(await page.locator(".reply-versions").count(), 0);

  // Rewrite the player's reply to create a second version sharing the same parent turn.
  const said = page.locator(".said").last();
  await said.hover();
  await said.locator(".said-edit").click();
  await page.locator(".editing").waitFor({ state: "visible" });
  await page.locator(".game form textarea").fill("Call out to the watchman");
  await page.locator('.game form button[type="submit"]').click();
  await page.locator(".said-text", { hasText: "Call out to the watchman" }).waitFor({ state: "visible" });
  await waitForState(page, "idle");

  // Version switcher appears right at the reply showing 2 / 2, with next disabled at the right edge.
  const bar = page.locator(".reply-versions");
  await bar.waitFor({ state: "visible" });
  assert.equal(await bar.locator(".version-count").textContent(), "2 / 2");
  assert.equal(await bar.getByRole("button", { name: "Next version" }).isDisabled(), true);
  assert.equal(await bar.getByRole("button", { name: "Previous version" }).isDisabled(), false);

  // Open side-by-side compare view: both versions appear side by side with Version 2 active.
  await bar.getByRole("button", { name: "Compare" }).click();
  const cards = page.locator(".version-compare .version-card");
  await cards.first().waitFor({ state: "visible" });
  assert.equal(await cards.count(), 2);
  assert.match((await cards.nth(0).textContent()) ?? "", /Check the harbor wall/);
  assert.match((await cards.nth(1).textContent()) ?? "", /Call out to the watchman/);
  assert.equal(await cards.nth(1).locator('[data-slot="badge"]').textContent(), "Current");
  await assertNoOverflow(page, "desktop dark compare");

  // Switch to Version 1 directly from side-by-side compare via "Use this version".
  await cards.nth(0).getByRole("button", { name: "Use this version" }).click();
  await waitForState(page, "idle");
  assert.equal(await page.locator(".reply-versions .version-count").textContent(), "1 / 2");
  assert.match((await page.locator(".said-text").last().textContent()) ?? "", /Check the harbor wall/);
  assert.equal(await page.locator(".reply-versions").getByRole("button", { name: "Previous version" }).isDisabled(), true);

  // Switch forward back to Version 2 via the inline Next arrow.
  await page.locator(".reply-versions").getByRole("button", { name: "Next version" }).click();
  await waitForState(page, "idle");
  assert.equal(await page.locator(".reply-versions .version-count").textContent(), "2 / 2");
  assert.match((await page.locator(".said-text").last().textContent()) ?? "", /Call out to the watchman/);

  // Light mode check with compare open.
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await page.locator(".reply-versions").getByRole("button", { name: "Compare" }).click();
  await assertNoOverflow(page, "desktop light compare");
  const gameHash = new URL(page.url()).hash;
  assertNoErrors();

  // Phone 390x844 + zh-CN: open the same branched game and check localized compare without overflow.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await phone.page.goto(`${server.url}/${gameHash}`, { waitUntil: "domcontentloaded" });
  await phone.page.locator(".game").waitFor({ state: "visible" });
  await waitForState(phone.page, "idle");
  const zhBar = phone.page.locator(".reply-versions");
  await zhBar.waitFor({ state: "visible" });
  await zhBar.getByRole("button", { name: "\u5e76\u6392\u5bf9\u6bd4" }).click();
  await phone.page.locator(".version-compare .version-card").first().waitFor({ state: "visible" });
  assert.equal(await phone.page.locator(".version-compare .version-card").count(), 2);
  await assertNoOverflow(phone.page, "phone zh-CN compare");
  phone.assertNoErrors();
});
