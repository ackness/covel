import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Browser } from "playwright";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertAllImagesLoaded,
  assertNoOverflow,
  finishSetupChoices,
  launchBrowser,
  openApp,
  sendAnswer,
  startDemoGame,
  startServer,
  toggleColorMode,
  waitForState,
} from "./harness.ts";

describe("official-worlds", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop dark & light: all 4 official worlds play end-to-end with loaded artwork, distinctive panels, Stage, and combat-dnd", async (t) => {
  const server = await startServer(t);
  const { page, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });

  // 1. Haruka Academy: Read dialogue avatars, Time/State/Relations/Tasks/Codex panels, light mode, Stage day -> night transition, History.
  await startDemoGame(page, { world: "Haruka Academy" });
  await page.locator(".view-toggle").waitFor({ state: "visible" });
  await sendAnswer(
    page,
    [
      "Check the Class 2-B notice with Mio and Rin.",
      'Mio Kamishiro: "The council review gives us until mid-month to save the clubroom."',
      'Rin Asakura: "Then let us check the Fact-or-Rumor Wall right after homeroom."',
    ].join("\n"),
  );
  assert.ok((await page.locator(".dialogue-line").count()) >= 2);
  assert.ok((await page.locator(".dialogue-avatar").count()) >= 2);
  assert.equal(await page.getByRole("tab", { name: "Time" }).count(), 0);
  await page.locator(".side-status").getByText("Campus Year 1, April").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Values & Rules" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "Affinity" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByRole("heading", { name: "World rules" }).waitFor({ state: "visible" });
  assert.equal(await page.locator('.side-body [data-slot="form-block"][data-plugin="official.sheet"]').count(), 0);
  await page.getByRole("tab", { name: "Relations" }).click();
  await page.locator(".side-body svg.rel-graph").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Tasks" }).click();
  await page.locator(".side-body").getByText("First Week: Opening Notice").waitFor({ state: "visible" });

  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertAllImagesLoaded(page, "haruka read light");
  await assertNoOverflow(page, "haruka read light");
  await toggleColorMode(page);

  await page.locator(".view-toggle button").nth(1).click();
  await page.locator(".game.in-stage").waitFor({ state: "visible" });
  const backdrop = page.locator('[data-slot="stage-backdrop"]');
  await backdrop.waitFor({ state: "visible" });
  assert.ok(((await backdrop.getAttribute("src")) ?? "").includes("classroom-2b-day.webp"));
  assert.equal(await page.locator(".stage-actor").count(), 2);
  await assertAllImagesLoaded(page, "haruka stage day");
  await page.locator('button[data-action="next"]').click();
  await page.locator('.stage-actor[data-speaker="active"]', { hasText: "Mio Kamishiro" }).waitFor({ state: "visible" });
  await page.locator('button[data-action="history"]').click();
  const historyDlg = page.locator('[data-slot="dialog-content"].stage-history');
  await historyDlg.waitFor({ state: "visible" });
  await historyDlg.getByRole("button", { name: "Close" }).click();
  await historyDlg.waitFor({ state: "hidden" });
  for (let i = 0; i < 7; i++) await sendAnswer(page, `Continue class prep ${i + 1}`);
  await page.waitForFunction(() =>
    (document.querySelector<HTMLImageElement>('[data-slot="stage-backdrop"]')?.getAttribute("src") ?? "").includes("classroom-2b-night.webp"),
  );
  await assertAllImagesLoaded(page, "haruka stage night");

  // 2. Lantern Barrow: point-buy allocator, Barrow Alarm, Tasks, and live combat-dnd encounter (Round 1 -> Defend -> Round 2).
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="world-selector"] button', { hasText: "Lantern Barrow" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await finishSetupChoices(page);
  await sendAnswer(page, "I warm my hands by the hearth.");
  await page.locator(".side-status").getByText("Barrow Alarm").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Tasks" }).click();
  await page.locator(".side-body").getByText("Find the Lampkeeper").waitFor({ state: "visible" });
  const form = page.locator('form[data-slot="composer"]');
  await form.getByRole("textbox").fill("fight");
  await form.locator('button[type="submit"]').click();
  await waitForState(page, "choice");
  await page.locator(".focus .card h2", { hasText: "Encounter (Round 1)" }).waitFor({ state: "visible" });
  await page.locator(".focus .choices button", { hasText: "Defend" }).click();
  await page.locator(".focus .card h2", { hasText: "Encounter (Round 2)" }).waitFor({ state: "visible" });
  await assertAllImagesLoaded(page, "lantern-barrow combat");

  // 3. Last Train: clocks/battery, Time 00:06, Tasks, Relations SVG, and Stage carriage backdrop.
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="world-selector"] button', { hasText: "Last Train Under Calder" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await finishSetupChoices(page);
  await sendAnswer(page, "I pull my staff jacket tighter.");
  await page.locator(".side-status").getByText("Train battery").waitFor({ state: "visible" });
  await page.locator(".side-status").getByText("Panic in the car").waitFor({ state: "visible" });
  assert.equal(await page.getByRole("tab", { name: "Time" }).count(), 0);
  await page.locator(".side-status").getByText("00:06").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Tasks" }).click();
  await page.locator(".side-body").getByText("Choose Which Message to Trust").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Relations" }).click();
  await page.locator(".side-body svg.rel-graph").waitFor({ state: "visible" });
  await page.locator(".view-toggle").getByRole("button", { name: "Stage" }).click();
  await page.locator(".stage-view").waitFor({ state: "visible" });
  await assertAllImagesLoaded(page, "last-train stage");
  await assertNoOverflow(page, "last-train stage");

  // 4. Mistport: Tide Clock in status, Relations, read-only Checks tab & Stage toggle.
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  assert.equal(await page.getByRole("tab", { name: "Time" }).count(), 0);
  await page.getByRole("tab", { name: "Relations" }).click();
  await page.locator(".side-body svg.rel-graph").waitFor({ state: "visible" });
  await page.getByRole("tab", { name: "Checks" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "Check rules" }).waitFor({ state: "visible" });
  assert.equal(await page.locator('.side-body [data-slot="form-block"][data-plugin="official.checks"]').count(), 0);
  assert.equal(await page.locator(".side-body button").count(), 0);
  await assertAllImagesLoaded(page, "mistport desktop");
  await assertClean();
});

test("phone 390px zh-CN: localized worlds & drawers fit with 0px overflow; plain mist-harbour stays quiet", async (t) => {
  const server = await startServer(t, { withMistHarbour: true });
  const { page, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });

  // Haruka Academy zh-CN: dialogue avatars, mobile drawer tabs, Stage view.
  await startDemoGame(page, { world: "\u9065\u98ce\u5b66\u56ed" });
  await sendAnswer(
    page,
    "\u548c\u795e\u4ee3\u6faa\u3001\u671d\u4ed3\u51db\u5546\u91cf\u6587\u5b66\u90e8\u5ba1\u67e5\u3002\n\u795e\u4ee3\u6faa\uff1a\u201c\u300a\u6625\u98ce\u8584\u8377\u300b\u7684\u7a3f\u5b50\u8fd8\u5dee\u6700\u540e\u4e24\u7bc7\u6821\u5bf9\u3002\u201d\n\u671d\u4ed3\u51db\uff1a\u201c\u653e\u5b66\u540e\u6211\u4eec\u5148\u53bb\u770b\u6d41\u8a00\u677f\uff01\u201d",
  );
  await page.locator(".dialogue-name", { hasText: "\u795e\u4ee3\u6faa" }).first().waitFor({ state: "visible" });
  await page.locator("button.panel-toggle").click();
  const drawer = page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u6570\u503c\u4e0e\u89c4\u5219" }).click();
  await drawer.getByRole("heading", { name: "\u597d\u611f" }).waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN haruka drawer");
  await drawer.getByRole("button", { name: "\u5173\u95ed" }).click();
  await drawer.waitFor({ state: "hidden" });
  await page.locator(".view-toggle button").nth(1).click();
  await page.locator('[data-slot="stage-backdrop"]').waitFor({ state: "visible" });
  await assertAllImagesLoaded(page, "phone zh-CN haruka stage");
  await assertNoOverflow(page, "phone zh-CN haruka stage");

  // Last Train zh-CN: localized clocks + Time tab in mobile drawer.
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="world-selector"] button', { hasText: "\u5341\u4e00\u6708\u7684\u672b\u73ed\u8f66" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await finishSetupChoices(page);
  await sendAnswer(page, "\u6211\u6309\u4f4f\u80f8\u524d\u7684\u53cd\u5149\u5916\u5957\u3002");
  await page.locator("button.panel-toggle").click();
  await drawer.waitFor({ state: "visible" });
  await drawer.getByText("\u8f66\u53a2\u6050\u614c").waitFor({ state: "visible" });
  assert.equal(await drawer.getByRole("tab", { name: "\u65f6\u95f4" }).count(), 0);
  await drawer.getByText("00:06").waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN last-train drawer");
  await assertClean();

  // Plain fixture world mist-harbour stays quiet (no Stage toggle, no dialogue lines, no extra tabs).
  const simple = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.locator(".view-toggle").isVisible(), false);
  assert.equal(await simple.page.locator(".dialogue-line").count(), 0);
  assert.equal(await simple.page.getByRole("tab", { name: "Time" }).count(), 0);
  assert.equal(await simple.page.getByRole("tab", { name: "Relations" }).count(), 0);
  assert.equal(await simple.page.getByRole("tab", { name: "Encounter" }).count(), 0);
  await simple.assertClean();
});
});
