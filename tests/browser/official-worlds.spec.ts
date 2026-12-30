import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Browser, Page } from "playwright";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertAllImagesLoaded,
  assertExposed,
  assertNoOverflow,
  createAndOpenGame,
  finishSetupChoices,
  launchBrowser,
  openApp,
  reloadGame,
  sendAnswer,
  startDemoGame,
  startServer,
  toggleColorMode,
  undo,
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

async function assertStageCast(page: Page, expected: number) {
  const actors = page.locator('[data-slot="stage-actor"]');
  assert.equal(await actors.count(), expected);
  await actors.evaluateAll(async (items) => {
    await Promise.all(items.map((actor) => actor.querySelector("img")!.decode()));
    await document.fonts.ready;
    await Promise.all(items.flatMap((actor) => actor.getAnimations().map((a) => a.finished.catch(() => {}))));
  });
  const dialogue = (await page.locator('[data-slot="stage-dialogue"]').boundingBox())!;
  for (const actor of await actors.all()) {
    await assertExposed(actor.locator("img"));
    await assertExposed(actor.locator("figcaption"));
    const portrait = (await actor.locator("img").boundingBox())!;
    const label = (await actor.locator("figcaption").boundingBox())!;
    assert.ok(portrait.height > 0 && portrait.y + portrait.height <= label.y + 1, "name below the portrait");
    assert.ok(label.y + label.height <= dialogue.y + 1 || label.x + label.width <= dialogue.x + 1, "name clear of the dialogue");
    assert.ok(await actor.locator(".stage-actor-name").evaluate((el) => el.scrollWidth <= el.clientWidth));
  }
}

test("public short landscape keeps restored drafts, Stage suggestions, and full lines readable (zh & ru)", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  for (const language of ["zh", "ru"] as const) {
    const { page, assertClean } = await openApp(t, { browser, server, locale: language, hasTouch: true, viewport: { width: 568, height: 320 } });
    await createAndOpenGame(page, "haruka-academy", { language, gameplay: "spectator" });
    await waitForState(page, "idle");
    const input = page.locator("[data-slot=composer-input]");
    const send = page.locator("[data-slot=composer-send]");
    const draft = Array.from({ length: 8 }, (_, i) => "Line " + i).join("\n");
    await input.fill(draft);
    await reloadGame(page);
    assert.equal(await input.inputValue(), draft);
    await assertExposed(input);
    await assertExposed(send);
    await page.locator(".view-toggle button").nth(1).tap();
    const ideas = page.locator('.composer-form [aria-haspopup="dialog"]');
    await assertExposed(ideas);
    await ideas.tap();
    await page.locator("[data-slot=ideas-bar] button").first().tap();
    await page.locator("[data-slot=ideas-bar]").waitFor({ state: "hidden" });
    await assertExposed(page.locator("[data-slot=draft-undo-bar] button").first());
    await assertExposed(input);
    await assertExposed(send);
    const chosen = await input.inputValue();
    assert.notEqual(chosen, draft);
    await send.tap();
    await page.locator(".story .said-text", { hasText: chosen }).waitFor({ state: "attached" });
    await waitForState(page, "idle");
    assert.deepEqual(await page.locator(".story .said-text").allTextContents(), [chosen]);
    await assertNoOverflow(page);
    await assertClean();
  }

  for (const language of ["zh", "ru"] as const) {
    const { page, assertClean } = await openApp(t, { browser, server, locale: language, hasTouch: true, viewport: { width: 375, height: 667 } });
    await createAndOpenGame(page, "haruka-academy", { language });
    await waitForState(page, "idle");
    await page.locator(".view-toggle button").nth(1).click();
    await sendAnswer(page, "Look closer");
    const line = page.locator(".stage-line-text");
    const stage = page.locator(".stage-view");
    if (language === "ru") {
      await page.locator('[data-slot="stage-immersive-toggle"]').focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      assert.ok(await line.evaluate((el) => el === document.activeElement && el.scrollHeight > el.clientHeight));
      await line.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.keyboard.press("ArrowRight");
      await page.locator(".stage-progress", { hasText: "2 /" }).waitFor();
      assert.ok(await line.evaluate((el) => el === document.activeElement && el.scrollTop === 0));
    } else {
      await page.locator('[data-action="next"]').click();
      await page.locator('[data-slot="public-notice-dismiss"]').click();
    }
    await page.locator('[data-slot="stage-speaker"]').waitFor();
    const assertReadable = async (width: number, height: number) => {
      const [visible, leading] = await line.evaluate((el) => {
        const box = el.getBoundingClientRect(), clip = el.closest(".stage-view")!.getBoundingClientRect();
        return [Math.min(box.bottom, clip.bottom - 1) - Math.max(box.top, clip.top + 1), parseFloat(getComputedStyle(el).lineHeight)] as const;
      });
      assert.ok(visible + 1 >= leading, `${width}x${height} shows ${visible}px of a ${leading}px line`);
    };
    const sizes: [number, number][] = language === "zh" ? [[568, 320]] : [[640, 360], [740, 360], [568, 320]];
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await stage.evaluate((el) => { el.scrollTop = 0; });
      await assertReadable(width, height);
      await assertExposed(page.locator('[data-slot="composer-input"]'));
      await stage.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      for (const action of ["prev", "next"]) await assertExposed(stage.locator(`[data-action="${action}"]`));
      await stage.locator('[data-action="next"]').tap();
      await page.locator(".stage-progress", { hasText: "3 /" }).waitFor();
      await assertReadable(width, height);
      await stage.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await assertExposed(stage.locator('[data-action="prev"]'));
      await stage.locator('[data-action="prev"]').tap();
      await page.locator(".stage-progress", { hasText: "2 /" }).waitFor();
      await assertNoOverflow(page);
    }
    await assertClean();
  }
});

test("Last Train: local demo separates guidance, keeps the cast visible and shows the deadline in Stage", async (t) => {
  const { page, assertClean } = await openApp(t, { browser, locale: "zh-CN", viewport: VIEWPORTS.phone, hasTouch: true });
  await createAndOpenGame(page, "last-train", { language: "zh" });
  await finishSetupChoices(page);
  await page.locator('[data-slot="ideas-bar"] [data-slot="form-submit"]').click();
  await waitForState(page, "idle");
  const story = page.locator(".story");
  assert.match(await story.innerText(), /\u56db\u53f7\u7ebf/);
  assert.doesNotMatch(await story.innerText(), /\[event\]|\[player\]|You are heard|"reason":/);
  const guide = page.locator('[data-slot="composer-dock"] [role="status"]');
  assert.match(await guide.innerText(), /\u6f14\u793a.*\u6a21\u578b/);
  await page.locator(".view-toggle button").nth(1).click();
  const line = page.locator(".stage-line-text");
  assert.match(await line.innerText(), /\u56db\u53f7\u7ebf/);
  await assertStageCast(page, 4);
  await sendAnswer(page, "[event] Check the door.");
  assert.match(await guide.innerText(), /\u9884\u8bbe/);
  assert.doesNotMatch(await line.innerText(), /\[event\]|\[player\]|You are heard|\u6f14\u793a|\u6a21\u578b/);
  await page.locator('.stage-head [data-action="history"]').click();
  const history = page.locator(".stage-history");
  assert.equal(await history.locator(".stage-history-said").last().locator("span").first().innerText(), "[event] Check the door.");
  assert.doesNotMatch((await history.locator(".stage-history-line").allTextContents()).join(" "), /\[event\]|\[player\]|You are heard|"reason":/);
  await page.keyboard.press("Escape");
  const result = /\u5df2\u8fc7\u65f6\u9650.*00:51.*\u897f\u5965/;
  const reading = story.locator(".turn-updates-body").filter({ hasText: result });
  const update = page.locator('[data-slot="stage"] .turn-updates');
  for (let i = 0; i < 10 && !(await reading.count()); i++) {
    if (await update.count()) assert.doesNotMatch(await update.innerText(), result);
    await sendAnswer(page, "Watch the water level.");
  }
  assert.equal(await reading.count(), 1);
  assert.match(await update.innerText(), result);
  assert.deepEqual((await update.innerText()).split("\n"), await reading.locator("p").allTextContents());
  for (const viewport of [{ width: 844, height: 390 }, { width: 375, height: 667 }]) {
    await page.setViewportSize(viewport);
    await assertStageCast(page, 4);
    await assertExposed(line);
    await assertExposed(update.getByRole("button"));
    await assertExposed(page.locator('[data-slot="composer-input"]'));
  }
  await update.getByRole("button").tap();
  await history.waitFor();
  assert.equal(await history.locator(".stage-history-note").filter({ hasText: result }).count(), 1);
  await page.keyboard.press("Escape");
  await reloadGame(page);
  assert.equal(await update.count(), 1);
  await undo(page, "\u64a4\u9500");
  assert.equal(await update.count(), 0);
  await assertClean();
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
  await page.locator(".side-status").getByText("Year 1, April").waitFor({ state: "visible" });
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
  await assertStageCast(page, 2);
  await page.locator('button[data-action="history"]').click();
  const historyDlg = page.locator('[data-slot="dialog-content"].stage-history');
  await historyDlg.waitFor({ state: "visible" });
  await historyDlg.getByRole("button", { name: "Close" }).click();
  await historyDlg.waitFor({ state: "hidden" });
  for (let i = 0; i < 11; i++) await sendAnswer(page, `Continue class prep ${i + 1}`);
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
