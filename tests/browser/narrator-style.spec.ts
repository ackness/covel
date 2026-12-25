import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, sendAnswer, startDemoGame, waitForState } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop: Narrator perspective, length and dialogue render in A1 schema form, apply via change.set and revert on undo", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  // Global defaults automatically expose Narrator's three player: true settings, without exposing world text.
  await page.getByRole("button", { name: "Settings" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Settings" });
  await settingsDialog.waitFor({ state: "visible" });
  const defaultsCard = settingsDialog.locator(".schema-card", { hasText: "Narrator" });
  await defaultsCard.waitFor({ state: "visible" });
  assert.equal(await defaultsCard.locator("textarea").count(), 0);
  await defaultsCard.getByRole("combobox", { name: "Perspective" }).selectOption({ label: "First person (I)" });
  await defaultsCard.getByRole("combobox", { name: "Passage length" }).selectOption({ label: "Short" });
  await defaultsCard.getByRole("combobox", { name: "Share of dialogue" }).selectOption({ label: "Mostly dialogue" });
  await settingsDialog.getByRole("button", { name: "Close" }).click();

  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  await assertNoOverflow(page, "desktop narrator style");

  // Per-game Adjust drawer inherits defaults and saves live updates via kernel@1/change { set }.
  await page.getByRole("button", { name: "Adjust this game" }).click();
  const drawer = page.getByRole("dialog", { name: "Adjust this game" });
  await drawer.waitFor({ state: "visible" });
  const card = drawer.locator(".schema-card", { hasText: "Narrator" });
  assert.equal(await card.getByRole("combobox", { name: "Perspective" }).locator("option:checked").textContent(), "First person (I)");
  assert.equal(await card.getByRole("combobox", { name: "Passage length" }).locator("option:checked").textContent(), "Short");
  assert.equal(await card.getByRole("combobox", { name: "Share of dialogue" }).locator("option:checked").textContent(), "Mostly dialogue");

  await card.getByRole("combobox", { name: "Perspective" }).selectOption({ label: "Third person (he / she / they)" });
  await card.getByRole("combobox", { name: "Passage length" }).selectOption({ label: "Long" });
  await card.getByRole("combobox", { name: "Share of dialogue" }).selectOption({ label: "Mostly narration" });
  await drawer.locator(".drawer-section", { hasText: "Plugin settings" }).getByRole("button", { name: "Save" }).click();
  await drawer.waitFor({ state: "hidden" });
  await waitForState(page, "idle");

  // Next turn runs cleanly; verify downloaded save holds updated third-person style without mutating message 0.
  await sendAnswer(page, "I walk toward Old Ge's lamp.");
  const gameId = await page.evaluate(() => location.hash.slice(2));
  const saved = await page.evaluate(async (id) => (await fetch(`/games/${id}/save`)).json(), gameId);
  const talk = saved.steps.flatMap((s: any) => s.changes).filter((c: any) => c.plugin === "official.narrator" && c.key === "talk").map((c: any) => c.value);
  assert.equal(talk[0].role, "system");
  assert.doesNotMatch(talk[0].text, /Narrative perspective:|Passage length:|Share of dialogue:/);
  assert.match(talk[1].text, /first person/i);
  assert.match(talk.at(-2).text, /third person/i);
  assert.match(talk.at(-2).text, /longer passages/i);
  assert.match(talk.at(-2).text, /favor narration/i);

  // Two undos (turn + change.set) revert Narrator settings back to inherited defaults.
  for (let i = 0; i < 2; i++) {
    await page.locator("details.menu > summary").click();
    await page.getByRole("button", { name: "Undo" }).click();
    await waitForState(page, "idle");
  }
  await page.getByRole("button", { name: "Adjust this game" }).click();
  await drawer.waitFor({ state: "visible" });
  assert.equal(await card.getByRole("combobox", { name: "Perspective" }).locator("option:checked").textContent(), "First person (I)");
  await drawer.getByRole("button", { name: "Close" }).click();

  // Light mode check.
  await page.locator(".rail-foot button").first().click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertNoOverflow(page, "desktop narrator style light");
  assertNoErrors();
});

test("phone & zh-CN: localized Narrator style dropdowns render cleanly without overflow", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await startDemoGame(page, { world: "\u96fe\u6e2f\uff1a\u96fe\u9759\u4e4b\u65f6", intro: "\u6211\u662f\u963f\u7070" });
  await assertNoOverflow(page, "phone zh-CN narrator");

  await page.locator('header.topbar button[aria-haspopup="dialog"]').click();
  const drawer = page.locator("dialog.side-drawer[open]");
  await drawer.waitFor({ state: "visible" });
  const card = drawer.locator(".schema-card", { hasText: "\u53d9\u8ff0\u8005" });
  await card.waitFor({ state: "visible" });
  await card.getByRole("combobox", { name: "\u53d9\u4e8b\u89c6\u89d2" }).selectOption({ label: "\u5168\u77e5\u89c6\u89d2" });
  await card.getByRole("combobox", { name: "\u7bc7\u5e45\u957f\u5ea6" }).selectOption({ label: "\u7b80\u77ed" });
  await card.getByRole("combobox", { name: "\u5bf9\u8bdd\u6bd4\u4f8b" }).selectOption({ label: "\u504f\u91cd\u5bf9\u8bdd" });
  await assertNoOverflow(page, "phone zh-CN narrator drawer");
  await drawer.locator(".drawer-section", { hasText: "\u63d2\u4ef6\u8bbe\u7f6e" }).getByRole("button", { name: "\u4fdd\u5b58" }).click();
  await drawer.waitFor({ state: "hidden" });
  await waitForState(page, "idle");
  assertNoErrors();
});
