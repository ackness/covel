import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGameSettings,
  openGlobalSettings,
  selectRadixOption,
  sendAnswer,
  startDemoGame,
  toggleColorMode,
  undo,
  waitForState,
} from "./harness.ts";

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
  const settingsDialog = await openGlobalSettings(page, "Plugins");
  const defaultsCard = settingsDialog.locator('[data-slot="surface-card"]:has([data-slot="schema-form"])', { hasText: "Narrator" });
  await defaultsCard.waitFor({ state: "visible" });
  assert.equal(await defaultsCard.locator("textarea").count(), 0);
  await selectRadixOption(page, defaultsCard.getByRole("combobox", { name: "Perspective" }), "First person (I)");
  await selectRadixOption(page, defaultsCard.getByRole("combobox", { name: "Passage length" }), "Short");
  await selectRadixOption(page, defaultsCard.getByRole("combobox", { name: "Share of dialogue" }), "Mostly dialogue");
  await settingsDialog.getByRole("button", { name: "Close" }).click();
  await settingsDialog.waitFor({ state: "hidden" });

  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  await assertNoOverflow(page, "desktop narrator style");

  // Per-game Adjust drawer inherits defaults and saves live updates via kernel@1/change { set }.
  const drawer = await openGameSettings(page);
  const card = drawer.locator('[data-slot="surface-card"]:has([data-slot="schema-form"])', { hasText: "Narrator" });
  assert.equal(((await card.getByRole("combobox", { name: "Perspective" }).textContent()) ?? "").trim(), "First person (I)");
  assert.equal(((await card.getByRole("combobox", { name: "Passage length" }).textContent()) ?? "").trim(), "Short");
  assert.equal(((await card.getByRole("combobox", { name: "Share of dialogue" }).textContent()) ?? "").trim(), "Mostly dialogue");

  await selectRadixOption(page, card.getByRole("combobox", { name: "Perspective" }), "Third person (he / she / they)");
  await selectRadixOption(page, card.getByRole("combobox", { name: "Passage length" }), "Long");
  await selectRadixOption(page, card.getByRole("combobox", { name: "Share of dialogue" }), "Mostly narration");
  await drawer.locator("section", { hasText: "Plugin settings" }).getByRole("button", { name: "Save" }).click();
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
  await undo(page);
  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/call") && r.request().method() === "POST"),
    page.getByRole("menuitem", { name: "Undo" }).click(),
  ]);
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await waitForState(page, "idle");
  const reopenedDrawer = await openGameSettings(page);
  const reopenedCard = reopenedDrawer.locator('[data-slot="surface-card"]:has([data-slot="schema-form"])', { hasText: "Narrator" });
  assert.equal(((await reopenedCard.getByRole("combobox", { name: "Perspective" }).textContent()) ?? "").trim(), "First person (I)");
  await reopenedDrawer.getByRole("button", { name: "Close" }).click();
  await reopenedDrawer.waitFor({ state: "hidden" });

  // Light mode check.
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertNoOverflow(page, "desktop narrator style light");
  assertNoErrors();
});

test("phone & zh-CN: localized Narrator style dropdowns render cleanly without overflow", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await startDemoGame(page, { world: "\u96fe\u6e2f\uff1a\u96fe\u9759\u4e4b\u65f6", intro: "\u6211\u662f\u963f\u7070" });
  await assertNoOverflow(page, "phone zh-CN narrator");

  const drawer = await openGameSettings(page);
  const card = drawer.locator('[data-slot="surface-card"]:has([data-slot="schema-form"])', { hasText: "\u53d9\u8ff0\u8005" });
  await card.waitFor({ state: "visible" });
  await selectRadixOption(page, card.getByRole("combobox", { name: "\u53d9\u4e8b\u89c6\u89d2" }), "\u5168\u77e5\u89c6\u89d2");
  await selectRadixOption(page, card.getByRole("combobox", { name: "\u7bc7\u5e45\u957f\u5ea6" }), "\u7b80\u77ed");
  await selectRadixOption(page, card.getByRole("combobox", { name: "\u5bf9\u8bdd\u6bd4\u4f8b" }), "\u504f\u91cd\u5bf9\u8bdd");
  await assertNoOverflow(page, "phone zh-CN narrator drawer");
  await drawer.locator("section", { hasText: "\u63d2\u4ef6\u8bbe\u7f6e" }).getByRole("button", { name: "\u4fdd\u5b58" }).click();
  await drawer.waitFor({ state: "hidden" });
  await waitForState(page, "idle");
  assertNoErrors();
});
