import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser, Page } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  startDemoGame,
  toggleColorMode,
} from "./harness.ts";

async function sendComposer(page: Page, text: string): Promise<void> {
  const beforeProse = await page.locator(".story .prose").count();
  const form = page.locator('form[data-slot="composer"]');
  await form.getByRole("textbox").fill(text);
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction(
    ({ expectedProse, expectedText }: { expectedProse: number; expectedText: string }) => {
      if (document.documentElement.dataset.state !== "idle") return false;
      if (document.querySelectorAll(".story .prose").length <= expectedProse) return false;
      const said = [...document.querySelectorAll(".story .said-text")].map((node) => node.textContent ?? "");
      return said.at(-1) === expectedText;
    },
    { expectedProse: beforeProse, expectedText: text },
  );
}

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function assertAllImagesLoaded(page: Page, label: string): Promise<void> {
  await page.waitForFunction(() =>
    [...document.querySelectorAll("img")].every((img) => img.offsetParent === null || img.complete),
  );
  const broken = await page.evaluate(() =>
    [...document.querySelectorAll("img")]
      .filter((img) => img.offsetParent !== null && (!img.complete || img.naturalWidth === 0))
      .map((img) => img.src),
  );
  assert.deepEqual(broken, [], `${label}: broken images ${broken.join(", ")}`);
}

test("desktop: Haruka Academy renders cover, Read dialogue portraits, Stage view day/night transition, History, and light mode", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  // Home page cover and world selection.
  await page.locator('[data-slot="world-selector"] button', { hasText: "Haruka Academy" }).click();
  await page.getByRole("heading", { name: "Haruka Academy: Sea Breeze Festival" }).waitFor({ state: "visible" });
  await assertAllImagesLoaded(page, "home cover");
  await assertNoOverflow(page, "desktop home");

  // Start demo game directly in Class 2-B.
  await startDemoGame(page, { world: "Haruka Academy" });
  await assertNoOverflow(page, "desktop haruka start");
  await page.locator(".view-toggle").waitFor({ state: "visible" });

  // Send multi-line dialogue turn so Read mode renders circular portrait avatars & nameplates.
  await sendComposer(
    page,
    [
      "Check the Class 2-B notice with Mio and Rin.",
      'Mio Kamishiro: "The council review gives us until mid-month to save the clubroom."',
      'Rin Asakura: "Then let us check the Fact-or-Rumor Wall right after homeroom."',
    ].join("\n"),
  );
  assert.ok((await page.locator(".dialogue-line").count()) >= 2, "Read mode should render dialogue lines");
  assert.ok((await page.locator(".dialogue-avatar").count()) >= 2, "Read mode should render circular character avatars");
  await page.locator(".dialogue-name", { hasText: "Mio Kamishiro" }).first().waitFor({ state: "visible" });
  await page.locator(".dialogue-name", { hasText: "Rin Asakura" }).first().waitFor({ state: "visible" });

  // Verify Haruka Academy side panels (Time, State: Affinity + World rules/values, Relations, Tasks, Codex).
  await page.getByRole("tab", { name: "Time" }).click();
  await page.locator(".side-body").getByText("Campus Year 1, April").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "State" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "Affinity" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("Mio Kamishiro").first().waitFor({ state: "visible" });
  await page.locator(".side-body").getByRole("heading", { name: "World rules" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByRole("heading", { name: "World values" }).waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Relations" }).click();
  await page.locator(".side-body svg.rel-graph").waitFor({ state: "visible" });
  await page.locator('[data-slot="relations-graph"] [data-slot="badge"]', { hasText: "Merger review" }).waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Tasks" }).click();
  await page.locator(".side-body").getByText("First Week: Opening Notice").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Codex" }).click();
  await page.locator(".side-body").getByText("Mio Kamishiro").first().waitFor({ state: "visible" });

  // Light mode check in Read view.
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertAllImagesLoaded(page, "desktop read light");
  await assertNoOverflow(page, "desktop read light");
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "dark");

  // Switch to Stage view: verify daytime Class 2-B backdrop, cast sprites, speaker highlighting, and History.
  await page.locator(".view-toggle button").nth(1).click();
  await page.locator(".game.in-stage").waitFor({ state: "visible" });
  const backdrop = page.locator('[data-slot="stage-backdrop"]');
  await backdrop.waitFor({ state: "visible" });
  const daySrc = (await backdrop.getAttribute("src")) ?? "";
  assert.ok(daySrc.includes("classroom-2b-day.webp"), `expected daytime backdrop, got ${daySrc}`);
  assert.equal(await page.locator(".stage-actor").count(), 2, "Mio and Rin should stand on stage");
  await assertAllImagesLoaded(page, "desktop stage dark");

  // Advance line-by-line until Mio speaks (active) then Rin speaks (active).
  const nextBtn = page.locator('button[data-action="next"]');
  await nextBtn.click();
  await page.locator('.stage-actor[data-speaker="active"]', { hasText: "Mio Kamishiro" }).waitFor({ state: "visible" });
  await page.locator('.stage-actor[data-speaker="dim"]', { hasText: "Rin Asakura" }).waitFor({ state: "visible" });
  await nextBtn.click();
  await page.locator('.stage-actor[data-speaker="active"]', { hasText: "Rin Asakura" }).waitFor({ state: "visible" });
  await page.locator('.stage-actor[data-speaker="dim"]', { hasText: "Mio Kamishiro" }).waitFor({ state: "visible" });

  // Open History modal from Stage view.
  await page.locator('button[data-action="history"]').click();
  const historyDialog = page.locator('[data-slot="dialog-content"].stage-history');
  await historyDialog.waitFor({ state: "visible" });
  await historyDialog.getByText("Mio Kamishiro").first().waitFor({ state: "visible" });
  await historyDialog.getByRole("button", { name: "Close" }).click();
  await historyDialog.waitFor({ state: "hidden" });

  // Advance 3 more turns to Dusk -> Stage backdrop switches automatically to classroom-2b-night.webp.
  for (let i = 0; i < 3; i++) await sendComposer(page, `Continue class prep ${i + 1}`);
  await page.waitForFunction(() =>
    (document.querySelector<HTMLImageElement>('[data-slot="stage-backdrop"]')?.getAttribute("src") ?? "").includes("classroom-2b-night.webp"),
  );
  await assertAllImagesLoaded(page, "desktop stage night");
  await assertNoOverflow(page, "desktop stage night");
  assertNoErrors();
});

test("phone & zh-CN: Haruka Academy renders localized dialogue, Stage view, and drawer tabs with zero overflow; mist-harbour stays plain", async (t) => {
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
  });

  await startDemoGame(page, { world: "\u9065\u98ce\u5b66\u56ed" });
  await assertNoOverflow(page, "phone zh-CN haruka start");

  await sendComposer(
    page,
    [
      "\u548c\u795e\u4ee3\u6faa\u3001\u671d\u4ed3\u51db\u5546\u91cf\u6587\u5b66\u90e8\u5ba1\u67e5\u3002",
      "\u795e\u4ee3\u6faa\uff1a\u201c\u300a\u6625\u98ce\u8584\u8377\u300b\u7684\u7a3f\u5b50\u8fd8\u5dee\u6700\u540e\u4e24\u7bc7\u6821\u5bf9\u3002\u201d",
      "\u671d\u4ed3\u51db\uff1a\u201c\u653e\u5b66\u540e\u6211\u4eec\u5148\u53bb\u770b\u6d41\u8a00\u677f\uff01\u201d",
    ].join("\n"),
  );
  await page.locator(".dialogue-name", { hasText: "\u795e\u4ee3\u6faa" }).first().waitFor({ state: "visible" });
  await assertAllImagesLoaded(page, "phone zh-CN read");

  // Open mobile side panel drawer and verify localized tabs.
  await page.locator("button.panel-toggle").click();
  const drawer = page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  for (const tabName of ["\u65f6\u95f4", "\u72b6\u6001", "\u4efb\u52a1", "\u5173\u7cfb"]) {
    await drawer.getByRole("tab", { name: tabName }).waitFor({ state: "visible" });
  }
  await drawer.getByRole("tab", { name: "\u72b6\u6001" }).click();
  await drawer.getByRole("heading", { name: "\u597d\u611f" }).waitFor({ state: "visible" });
  await drawer.getByText("\u795e\u4ee3\u6faa").first().waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN drawer");
  await drawer.getByRole("button", { name: "\u5173\u95ed" }).click();
  await drawer.waitFor({ state: "hidden" });

  // Switch to Stage view on phone and verify zero overflow + loaded images.
  await page.locator(".view-toggle button").nth(1).click();
  await page.locator(".game.in-stage").waitFor({ state: "visible" });
  await page.locator('[data-slot="stage-backdrop"]').waitFor({ state: "visible" });
  await assertAllImagesLoaded(page, "phone zh-CN stage");
  await assertNoOverflow(page, "phone zh-CN stage");
  assertNoErrors();

  // Simple world mist-harbour stays plain (no Stage toggle, no dialogue cards, no Haruka panels).
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.locator(".view-toggle").isVisible(), false);
  assert.equal(await simple.page.locator(".dialogue-line").count(), 0);
  assert.equal(await simple.page.getByRole("tab", { name: "Time" }).count(), 0);
  assert.equal(await simple.page.getByRole("tab", { name: "Relations" }).count(), 0);
  simple.assertNoErrors();
});
