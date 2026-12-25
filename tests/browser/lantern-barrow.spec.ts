import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser, Page } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  startDemoGame,
  waitForState,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function assertAllImagesLoaded(page: Page, label: string): Promise<void> {
  const broken = await page.evaluate(() =>
    [...document.querySelectorAll("img")]
      .filter((img) => img.offsetParent !== null && (!img.complete || img.naturalWidth === 0))
      .map((img) => img.src),
  );
  assert.deepEqual(broken, [], `${label}: broken images ${broken.join(", ")}`);
}

test("desktop: Lantern Barrow starts through point buy, renders panels, fights in combat-dnd, and toggles light mode", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  // World appears on Home with cover image loaded.
  const worldBtn = page.locator("nav.worlds button", { hasText: "Lantern Barrow" });
  await worldBtn.click();
  await assertAllImagesLoaded(page, "home cover");

  // Start demo game (auto-answers Calling, Why Greyreed, and 27-point buy).
  await startDemoGame(page, { world: "Lantern Barrow", intro: "I warm my hands by the hearth." });
  await assertNoOverflow(page, "desktop lantern-barrow start");

  // Side panels show State (HP, Barrow Alarm, clocks), Tasks (Main Line + quests), and Bag.
  await page.locator(".side-status").getByText("Barrow Alarm").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Tasks" }).click();
  await page.locator(".side-body").getByText("Greyreed Entry").waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("Find the Lampkeeper").waitFor({ state: "visible" });

  // Trigger a combat-dnd encounter via demo "fight" keyword.
  const form = page.locator("main.game form");
  await form.getByRole("textbox").fill("fight");
  await form.getByRole("button").click();
  await waitForState(page, "choice");
  await page.locator(".focus .card h2", { hasText: "Encounter (Round 1)" }).waitFor({ state: "visible" });
  await page.locator(".focus .choices button", { hasText: "Defend" }).click();
  await page.locator(".focus .card h2", { hasText: "Encounter (Round 2)" }).waitFor({ state: "visible" });

  // Light mode check & zero broken images.
  await page.locator(".rail-foot button").first().click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertAllImagesLoaded(page, "desktop lantern-barrow light");
  await assertNoOverflow(page, "desktop lantern-barrow light");
  assertNoErrors();
});

test("phone & zh-CN: Lantern Barrow renders localized panels without overflow and mist-harbour stays plain", async (t) => {
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
  });

  await startDemoGame(page, { world: "\u63d0\u706f\u51a2", intro: "\u6211\u5750\u5728\u58c1\u7089\u8fb9\u3002" });
  await assertNoOverflow(page, "phone zh-CN lantern-barrow");

  await page.locator("button.panel-toggle").click();
  const drawer = page.locator("dialog.drawer");
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u4efb\u52a1" }).click();
  await drawer.getByText("\u7070\u82c7\u6751\u5165\u53e3").waitFor({ state: "visible" });
  await drawer.getByText("\u5bfb\u627e\u5b88\u706f\u4eba").waitFor({ state: "visible" });
  await assertAllImagesLoaded(page, "phone zh-CN lantern-barrow drawer");
  await assertNoOverflow(page, "phone zh-CN lantern-barrow drawer");
  assertNoErrors();

  // Simple world mist-harbour remains untouched.
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.getByRole("tab", { name: "Encounter" }).count(), 0);
  simple.assertNoErrors();
});
