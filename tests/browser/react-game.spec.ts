import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import type { Browser, Page, Route } from "playwright";
import { createKernel, definePlugin, main } from "#kernel";
import { findPacks } from "../../cli/packs.ts";
import { storageMemory } from "../../plugins/storage-memory/index.ts";
import { startWeb } from "../http-harness.ts";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertInViewport,
  assertNoOverflow,
  assertParkedEdit,
  createAndOpenGame,
  finishSetupChoices,
  launchBrowser,
  mockGameEvents,
  openApp,
  openGameSettings,
  openGlobalSettings,
  openPage,
  openWorld,
  prepareBagEdit,
  readIdbSaves,
  reloadGame,
  selectRadixOption,
  sendAnswer,
  startDemoGame,
  startServer,
  switchBranch,
  toggleColorMode,
  undo,
  viewsEv,
  waitForState,
  waitUntil,
  type DemoServer,
} from "./harness.ts";

describe("react-game", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;
let gameServer: DemoServer;
before(async () => {
  browser = await launchBrowser();
  gameServer = await startServer();
});
after(() => gameServer?.stop());
after(() => browser?.close());

async function makePlayModesPack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-play-modes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const specDir = join(dir, "spectator-harbor");
  const castDir = join(dir, "voices-harbor");
  await mkdir(specDir, { recursive: true });
  await mkdir(castDir, { recursive: true });
  await writeFile(join(specDir, "world.json"), JSON.stringify({
    title: { en: "Spectator Harbor", zh: "\u65c1\u89c2\u6e2f\u53e3" },
    summary: { en: "Watch events unfold on the quay." },
    main: "official.narrator-spectator",
    plugins: ["official.narrator-spectator", "official.time"],
    settings: { "official.narrator-spectator": { world: "Iron lanterns sway above the timber quay." } },
  }));
  await writeFile(join(castDir, "world.json"), JSON.stringify({
    title: { en: "Voices of Harbor" }, summary: { en: "Two distinct character voices." },
    main: "official.narrator-cast", plugins: ["official.narrator-cast", "official.scene"],
    settings: {
      "official.narrator-cast": {
        world: "Mist gathers along Lantern Pier.", maxSpeakers: 2,
        cast: [{ id: "su", name: "Su Yao", voice: "Measured harbor clerk." }, { id: "lin", name: "Captain Lin", voice: "Blunt smuggler." }],
      },
      "official.scene": { places: [{ id: "pier", name: "Lantern Pier" }], cast: [{ id: "su", name: "Su Yao" }, { id: "lin", name: "Captain Lin" }], start: { place: "pier", present: ["su", "lin"] } },
    },
  }));
  return dir;
}

test("Story, Undo, Edit-Rewrite, Version Compare (desktop dark/light + phone zh-CN), Side Panel meters/collapse, and mobile Side Sheet", async (t) => {
  const { page, server, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  // Scene-less gameplay ("story") hides Read/Stage toggle; default Mistport exposes it.
  await createAndOpenGame(page, "mistport", { gameplay: "story" });
  await waitForState(page, "idle");
  assert.equal(await page.locator(".view-toggle").count(), 0);

  await createAndOpenGame(page, "mistport");
  await finishSetupChoices(page, { useKeyboardFirst: true });
  assert.equal(await page.locator(".view-toggle").count(), 1);
  const charForm = page.locator('[data-slot="ideas-bar"] [data-slot="form-block"]');
  await charForm.waitFor({ state: "visible" });
  assert.ok((await page.locator('[data-slot="ideas-bar"] .choices button').count()) >= 3, "expected Mistport presets + skip button");
  const nameInput = charForm.locator('[data-field="name"] input');
  await nameInput.click();
  await page.keyboard.type("Xu Yan of the Northern Lantern Watch");
  assert.equal(await nameInput.evaluate((el) => document.activeElement === el), true, "input must keep focus past 28 chars");
  await nameInput.fill("Xu Yan");
  await charForm.locator('[data-field="look"] textarea').fill("Salt-stained coat");
  await charForm.locator('[data-slot="form-submit"]').click();
  await page.locator(".story .prose").first().waitFor({ state: "visible" });
  await waitForState(page, "idle");
  assert.match((await page.locator(".game aside").textContent()) ?? "", /Xu Yan/);
  assert.doesNotMatch((await page.locator(".game aside").textContent()) ?? "", /Nothing special/i);
  await sendAnswer(page, "Inspect the foggy pier");
  assert.equal(await page.locator(".reply-versions").count(), 0);
  await assertNoOverflow(page, "desktop mistport game");

  // Side panel keeps native <progress> and [data-plugin], shows World tab cover, and persists desktop collapse.
  const aside = page.locator(".game aside");
  assert.ok((await aside.locator("progress.covel-progress").count()) >= 1);
  assert.ok((await aside.locator("[data-plugin]").count()) >= 1);
  await aside.getByRole("tab", { name: "World" }).click();
  await aside.locator(".world-tab-cover").waitFor({ state: "visible" });
  await aside.getByRole("tab").first().click();

  const statusSummary = page.locator('[data-slot="status-summary"]');
  assert.equal(await statusSummary.count(), 0);
  await page.getByRole("button", { name: "Toggle side panel" }).click();
  await aside.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => localStorage.getItem("panelClosed")), "1");
  await statusSummary.waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Toggle side panel" }).click();
  await aside.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => localStorage.getItem("panelClosed")), "0");
  assert.equal(await statusSummary.count(), 0);

  // Narrowing from desktop (with panel expanded) to phone hides aside and shows compact status summary, while Stage mode stays intact.
  await page.setViewportSize(VIEWPORTS.phone);
  await aside.waitFor({ state: "hidden" });
  await statusSummary.waitFor({ state: "visible" });
  await page.locator(".view-toggle button").nth(1).click();
  await page.locator('[data-slot="stage-dialogue"]').waitFor({ state: "visible" });
  assert.equal(await statusSummary.isVisible(), false);
  await page.locator(".view-toggle button").nth(0).click();
  await statusSummary.waitFor({ state: "visible" });
  await page.setViewportSize(VIEWPORTS.desktop);
  await aside.waitFor({ state: "visible" });
  assert.equal(await statusSummary.count(), 0);

  // Undo via More menu.
  const proseBefore = await page.locator(".story .prose").count();
  await sendAnswer(page, "Check the harbor ledger");
  await undo(page);
  assert.equal(await page.locator(".story .prose").count(), proseBefore);

  // Edit latest player bubble -> 2/2 versions, edge arrows, Compare hides primary prose while open & restores on close.
  const form = page.locator('form[data-slot="composer"]');
  await page.locator(".story .said-edit").last().click();
  await page.locator(".game .editing").waitFor({ state: "visible" });
  await form.getByRole("textbox").fill("Listen for the fourth bell");
  await form.locator('button[type="submit"]').click();
  const bar = page.locator(".reply-versions");
  await bar.waitFor({ state: "visible" });
  assert.equal(await bar.locator(".version-count").textContent(), "2 / 2");
  assert.equal(await bar.getByRole("button", { name: "Next version" }).isDisabled(), true);

  const compareBtn = bar.locator(".version-compare-toggle");
  await compareBtn.click();
  const cards = page.locator(".version-compare .version-card");
  await cards.first().waitFor({ state: "visible" });
  assert.equal(await cards.count(), 2);
  assert.equal(await cards.nth(1).locator('[data-slot="badge"]').textContent(), "Current");
  assert.equal(await page.locator(".story article:has(.version-compare) > div > div > .prose").count(), 0);

  await cards.nth(0).getByRole("button", { name: "Use this version" }).click();
  await bar.locator(".version-count", { hasText: "1 / 2" }).waitFor({ state: "visible" });
  await waitForState(page, "idle");
  assert.equal(await bar.locator(".version-count").textContent(), "1 / 2");
  assert.equal(await bar.getByRole("button", { name: "Previous version" }).isDisabled(), true);
  await bar.getByRole("button", { name: "Next version" }).click();
  await bar.locator(".version-count", { hasText: "2 / 2" }).waitFor({ state: "visible" });
  await waitForState(page, "idle");
  assert.equal(await bar.locator(".version-count").textContent(), "2 / 2");

  await toggleColorMode(page);
  await compareBtn.click();
  await assertNoOverflow(page, "desktop light compare");
  await compareBtn.click();
  await page.locator(".version-compare").waitFor({ state: "hidden" });
  assert.ok((await page.locator(".story article:has(.reply-versions) .prose").count()) >= 1);
  const gameHash = new URL(page.url()).hash;
  await assertClean();

  // Phone 390px zh-CN: localized Compare, Back button, mobile Side Sheet aria-expanded & <progress>, 0px overflow.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN", path: `/${gameHash}` });
  await waitForState(phone.page, "idle");
  await assertInViewport(phone.page, phone.page.locator(".game header.topbar"), "phone topbar");
  await assertInViewport(phone.page, phone.page.locator('form[data-slot="composer"] textarea'), "phone composer");
  await phone.page.locator(".game header.topbar").getByRole("button", { name: "\u4e16\u754c" }).waitFor({ state: "visible" });
  const panelToggle = phone.page.locator(".panel-toggle");
  const phoneSummary = phone.page.locator('[data-slot="status-summary"]');
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await phone.page.locator(".game aside").count(), 0);
  await phoneSummary.waitFor({ state: "visible" });
  await panelToggle.click();
  const sheet = phone.page.locator('[role="dialog"]');
  await sheet.waitFor({ state: "visible" });
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "true");
  assert.equal(await phoneSummary.count(), 0);
  assert.ok((await sheet.locator("progress.covel-progress").count()) >= 1);
  await phone.page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "false");
  await phoneSummary.waitFor({ state: "visible" });
  await phone.page.locator(".reply-versions").getByRole("button", { name: "\u5e76\u6392\u5bf9\u6bd4" }).click();
  assert.equal(await phone.page.locator(".version-compare .version-card").count(), 2);
  await assertNoOverflow(phone.page, "phone zh-CN compare & sheet");
  await phone.assertClean();

  // Edit mode hides current-turn choices and offers 1-click Rewind; bubble Rewind also returns cleanly to step.parent.
  const proseBase = await page.locator(".story .prose").count();
  await sendAnswer(page, "Study the tide bell");
  const proseBell = await page.locator(".story .prose").count();
  await form.getByRole("textbox").fill("fight");
  await form.locator('button[type="submit"]').click();
  await waitForState(page, "choice");
  await page.locator('[data-slot="focus-area"]').waitFor({ state: "visible" });
  await page.locator(".story .said-edit").last().click();
  await page.locator('[data-slot="editing-banner"]').waitFor({ state: "visible" });
  assert.equal(await page.locator('[data-slot="focus-area"]').count(), 0, "edit mode must hide current-turn choices");
  await page.locator('[data-slot="editing-banner"] .editing-rewind').click();
  await waitForState(page, "idle");
  assert.equal(await page.locator('[data-slot="editing-banner"]').count(), 0);
  assert.equal(await page.locator(".story .prose").count(), proseBell);
  await page.locator(".story .said-rewind").last().click();
  await page.waitForFunction((n) => document.documentElement.dataset.state === "idle" && document.querySelectorAll(".story .prose").length === n, proseBase);
  assert.equal(await page.locator(".story .prose").count(), proseBase);
  await assertClean();
});

test("choice layouts keep option numbers and calls across map order, card rows and Safe Mode", async (t) => {
  const { page, assertClean } = await openApp(t, { browser, server: gameServer, locale: "zh-CN" });
  const option = (label: string) => ({ label, call: "main@1/respond", input: { text: label } });
  const cards = ["Cut", "Guard", "Step", "Focus", "Lunge"].map(option);
  const focus = [
    { type: "choices", options: ["Pier", "Gate", "Stay"].map(option), layout: {
      kind: "spatial", nodes: [
        { x: 100, y: 0, label: "Gate", option: 1 }, { x: 50, y: 50, label: "Here", current: true },
        { x: 0, y: 100, label: "Pier", option: 0 },
      ], edges: [[0, 1], [1, 2]],
    } },
    { type: "choices", layout: { kind: "hand" }, options: [{ ...cards[0], description: "Deal 4" }, ...cards.slice(1)] },
    { type: "choices", layout: { kind: "grid", columns: 3 }, options: [
      { ...option("Look"), image: "mistport/cover.webp" }, { ...option("Wait"), image: "data:text/html,blocked" }, option("End"),
    ] },
  ].map((block) => ({ plugin: "test.layout", block }));
  await page.evaluate(mockGameEvents, [{ type: "screen", steps: [] }, viewsEv(1, { focus })]);
  await page.route("**/games/*/call", (r) => r.fulfill({ json: { ok: true, value: null, seen: 1 } }));
  await createAndOpenGame(page, "mistport");
  await waitForState(page, "choice");
  const area = page.locator("[data-slot=focus-area]");
  const map = area.locator("[data-slot=choice-map]");
  const hand = area.locator("[data-slot=choice-hand]");
  const grid = area.locator("[data-slot=choice-grid]");
  assert.equal(await map.locator("svg line").count(), 2);
  assert.equal(await hand.locator("kbd").first().innerText(), "4");
  assert.match(await hand.innerText(), /Deal 4/);
  assert.equal(await grid.locator("img").count(), 1);
  const choose = async (label: string, press: () => Promise<void>) => {
    const request = page.waitForRequest("**/games/*/call");
    await press();
    assert.partialDeepStrictEqual((await request).postDataJSON(), { name: "main@1/respond", input: { text: label } });
    await waitForState(page, "choice");
  };
  await choose("Pier", () => page.keyboard.press("1"));
  await choose("Gate", () => map.getByRole("button", { name: "Gate" }).click());
  await choose("Stay", () => area.getByRole("button", { name: "Stay" }).click());
  await choose("Cut", () => page.keyboard.press("4"));
  for (const [viewport, columns] of [[VIEWPORTS.desktop, 3], [{ width: 768, height: 900 }, 2], [VIEWPORTS.phone, 1]] as const) {
    await page.setViewportSize(viewport);
    assert.equal(await grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length), columns);
    assert.equal(await map.locator("svg").isVisible(), true);
    assert.ok(await area.evaluate((el) => el.scrollWidth === el.clientWidth && [...el.querySelectorAll("button")].every((b) => b.offsetHeight >= 44)));
    await assertNoOverflow(page);
  }
  assert.ok(await hand.evaluate((el) => el.scrollWidth > el.clientWidth));
  for (let i = 0; i < 5; i++) await page.keyboard.press("Escape");
  await map.waitFor({ state: "detached" });
  assert.equal(await area.locator("button").count(), 11);
  await choose("Pier", () => page.keyboard.press("1"));
  await assertClean();
});

async function raceRewind(page: Page, gameId: string) {
  await page.route(`**/games/${encodeURIComponent(gameId)}/call`, async (route) => {
    assert.equal(route.request().postDataJSON().name, "kernel@1/goto");
    const gotoResp = await route.fetch();
    const otherRes = await page.request.post(route.request().url(), {
      data: { name: "main@1/respond", input: { text: "Concurrent client turn" }, request: "other-client-1" },
    });
    assert.equal(otherRes.status(), 200);
    await page.locator(".story .said-text", { hasText: "Concurrent client turn" }).waitFor({ state: "visible" });
    await route.fulfill({ response: gotoResp });
  }, { times: 1 });
}

async function switchToJapanese(page: Page) {
  const dialog = await openGlobalSettings(page);
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Language" }), "\u65e5\u672c\u8a9e");
  await page.getByRole("listbox").waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.lang === "ja");
  await dialog.locator("button").first().focus();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await waitForState(page, "idle");
}

test("Concurrent ordinary rewrite stale-head conflict, same-game language switch edit preservation, and public Adjust callDirect 404 edit preservation", async (t) => {
  // Part A: Concurrent ordinary rewrite detects stale head after another client's turn, preserves draft, no raw title tooltip.
  const { page, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  const gameId = await createAndOpenGame(page, "mistport");
  await finishSetupChoices(page);
  await sendAnswer(page, "I am Ash");
  await sendAnswer(page, "Original harbor turn");

  const form = page.locator('form[data-slot="composer"]');
  const textarea = form.getByRole("textbox");
  await page.locator(".story .said-edit").last().click();
  await textarea.fill("Concurrent rewrite draft");

  await raceRewind(page, gameId);

  await form.locator('button[type="submit"]').click();
  const conflictAlert = page.locator('[role="alert"]', { hasText: /Something else changed it at the same time/i });
  await conflictAlert.waitFor({ state: "visible" });
  assert.equal(await conflictAlert.locator("span[title]").count(), 0);
  assert.equal(await textarea.inputValue(), "Concurrent rewrite draft");
  assert.equal(await page.locator('[data-slot="editing-banner"]').count(), 0);
  assert.equal(await page.locator(".story .said-text", { hasText: "Concurrent rewrite draft" }).count(), 0);

  // Part B: Same-game language switch (en -> ja) while editing preserves edit target & rewrites cleanly.
  await sendAnswer(page, "English harbor line");
  await page.locator(".story .said-edit").last().click();
  await textarea.fill("Rewritten after Japanese switch");
  await switchToJapanese(page);
  await page.locator(".game .editing").waitFor({ state: "visible" });
  assert.equal(await textarea.inputValue(), "Rewritten after Japanese switch");
  await form.locator('button[type="submit"]').click();
  await page.locator(".story .said-text", { hasText: "Rewritten after Japanese switch" }).waitFor({ state: "visible" });
  await page.locator(".reply-versions .version-count", { hasText: "2 / 2" }).last().waitFor({ state: "visible" });
  await assertClean();

  // Part C: Public-mode Adjust Sheet callDirect 404 restore preserves active edit target & draft.
  const pub = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { args: ["--public"] }, allowHttpErrors: true });
  await createAndOpenGame(pub.page, "mistport");
  await finishSetupChoices(pub.page);
  await sendAnswer(pub.page, "I am Ash");
  await sendAnswer(pub.page, "Before adjust recovery");
  await waitUntil(async () => (await readIdbSaves(pub.page)).some((row) =>
    JSON.stringify(row.save).includes("Before adjust recovery")), 15_000, "IDB(Before adjust recovery)");
  await pub.page.locator(".story .said-edit").last().click();
  const pubForm = pub.page.locator('form[data-slot="composer"]');
  await pubForm.getByRole("textbox").fill("Edit preserved across adjust");
  const urlBefore = pub.page.url();
  await pub.page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const adjustSheet = pub.page.getByRole("dialog", { name: "Adjust this game" });
  await adjustSheet.waitFor({ state: "visible" });
  await pub.context.clearCookies();
  await adjustSheet.locator('[id^="game-plugin-"]').first().click();
  await pub.page.waitForFunction((u) => location.href !== u && document.documentElement.dataset.state === "idle", urlBefore);
  await pub.page.locator(".game .editing").waitFor({ state: "visible" });
  assert.equal(await pubForm.getByRole("textbox").inputValue(), "Edit preserved across adjust");
  await pubForm.locator('button[type="submit"]').click();
  await pub.page.locator(".reply-versions .version-count", { hasText: "2 / 2" }).waitFor({ state: "visible" });
  await pub.assertClean();
});

test("Offline Game chunk auto-retry, synchronous onEdit selection [0, 5] preservation, More->Delete->Cancel focus restore, and structural theme layout guards", async (t) => {
  const { page, errors, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  // 1. Offline Game lazy-chunk failure -> Home -> regain network -> return to game auto-retries without clicking Reload view.
  const gameId = await page.evaluate(async () => ((await (await fetch("/games", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "mistport", language: "en", extensions: [] }) })).json()) as { id: string }).id);
  await page.route("**/ui/game-*.js", (route) => route.abort("failed"));
  await page.evaluate((id: string) => { location.hash = `#/${encodeURIComponent(id)}`; }, gameId);
  await page.locator('[role="alert"]').getByRole("button", { name: "Reload view" }).waitFor({ state: "visible" });

  await page.unroute("**/ui/game-*.js");
  await page.evaluate(() => { location.hash = "#"; });
  await page.locator('[data-slot="home-view"][data-ui="react"]').waitFor({ state: "visible" });
  await page.evaluate((id: string) => { location.hash = `#/${encodeURIComponent(id)}`; }, gameId);
  await page.locator(".game").waitFor({ state: "visible" });
  await finishSetupChoices(page);
  errors.length = 0;

  // 2. Synchronous onEdit focus + [0, 5] selection survival across animation frames + More->Delete->Cancel focus restore off BODY.
  await sendAnswer(page, "I am Ash");
  await sendAnswer(page, "Inspect the foggy pier");
  const sel = await page.evaluate(async () => {
    const gameEl = document.querySelector(".game")!;
    const init = new Promise<{ focused: boolean; start: number; len: number }>((resolve) => {
      const obs = new MutationObserver(() => {
        if (!gameEl.querySelector(".editing")) return;
        obs.disconnect();
        const ta = document.querySelector<HTMLTextAreaElement>('form[data-slot="composer"] textarea')!;
        const snap = { focused: document.activeElement === ta, start: ta.selectionStart, len: ta.value.length };
        ta.setSelectionRange(0, 5);
        resolve(snap);
      });
      obs.observe(gameEl, { childList: true, subtree: true });
    });
    [...document.querySelectorAll<HTMLButtonElement>(".story .said-edit")].at(-1)!.click();
    const initial = await init;
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    const ta = document.querySelector<HTMLTextAreaElement>('form[data-slot="composer"] textarea')!;
    return { initial, after: { start: ta.selectionStart, end: ta.selectionEnd } };
  });
  assert.deepEqual({ focused: sel.initial.focused, atEnd: sel.initial.start === sel.initial.len, after: sel.after }, { focused: true, atEnd: true, after: { start: 0, end: 5 } });

  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.getByRole("button", { name: "Cancel" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.notEqual(await page.evaluate(async () => {
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    return (document.activeElement as HTMLElement | null)?.tagName ?? "";
  }), "BODY");

  // 3. Structural theme layout guards: Breeze Stage glass + stacked World Rules 0 overlap + drag/dblclick resize, Ink & Mist prose/0px stage plate, Studio 344px + stale attr clear.
  await page.evaluate(() => { localStorage.setItem("theme", "follow"); localStorage.removeItem("panelWidth"); });
  await page.reload();
  await createAndOpenGame(page, "haruka-academy", { language: "zh" });
  await waitForState(page, "idle");
  await sendAnswer(page, "\u6625\u98ce\u5439\u8fc7\u7a97\u53f0\u3002");

  const breeze = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    blur: getComputedStyle(document.querySelector('[data-slot="reading-column"]')!).backdropFilter,
    asideW: Math.round(document.querySelector('[data-slot="side-panel"]')!.getBoundingClientRect().width),
  }));
  assert.equal(breeze.theme, "breeze-stage");
  assert.ok(breeze.blur.includes("blur") && breeze.asideW === 280);

  const aside = page.locator('[data-slot="side-panel"]');
  await aside.getByRole("tab", { name: "Values & Rules" }).click();
  const stacked = await aside.evaluate((el) => {
    const body = el.querySelector(".side-body")!;
    const rows = [...el.querySelectorAll('[data-row-layout="stacked"]')];
    const overlapped = rows.filter((row) => { const s = row.querySelectorAll("span"); return s.length >= 2 && s[0]!.getBoundingClientRect().bottom > s[1]!.getBoundingClientRect().top + 1; }).length;
    return { scrollW: body.scrollWidth, clientW: body.clientWidth, count: rows.length, overlapped };
  });
  assert.ok(stacked.count >= 1 && stacked.overlapped === 0 && stacked.scrollW <= stacked.clientW + 1);

  const handle = aside.locator('[data-slot="side-resize-handle"]');
  const hb = (await handle.boundingBox())!;
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb.x - 140, hb.y + hb.height / 2, { steps: 6 });
  await page.mouse.up();
  const resizedW = Math.round((await aside.boundingBox())!.width);
  assert.ok(resizedW >= 380 && Number(await page.evaluate(() => localStorage.getItem("panelWidth"))) === resizedW);
  await handle.dblclick();
  assert.equal(await page.evaluate(() => localStorage.getItem("panelWidth")), null);
  assert.equal(Math.round((await aside.boundingBox())!.width), 280);

  await page.evaluate(() => { localStorage.setItem("theme", "ink-mist"); localStorage.setItem("mode", "light"); });
  await reloadGame(page);
  const ink = await page.evaluate(() => ({
    backdrop: getComputedStyle(document.querySelector('[data-slot="backdrop"]')!).display,
    indent: parseFloat(getComputedStyle(document.querySelector(".prose p")!).textIndent),
  }));
  assert.ok(ink.backdrop === "none" && ink.indent >= 20);
  await page.locator(".view-toggle button").nth(1).click();
  await page.locator('[data-slot="stage-dialogue"]').waitFor({ state: "visible" });
  assert.deepEqual(
    await page.locator('[data-slot="stage-dialogue"]').evaluate((el) => ({ radius: getComputedStyle(el).borderRadius, color: getComputedStyle(el.querySelector(".stage-line-text")!).color })),
    { radius: "0px", color: "rgb(27, 33, 38)" },
  );

  await page.evaluate(() => { localStorage.setItem("theme", "default"); localStorage.setItem("mode", "dark"); });
  await reloadGame(page);
  assert.deepEqual(
    await page.evaluate(() => ({ asideW: Math.round(document.querySelector('[data-slot="side-panel"]')!.getBoundingClientRect().width), staleIndent: document.documentElement.getAttribute("data-theme-indent") })),
    { asideW: 344, staleIndent: null },
  );
  await assertClean();
});

test("Play modes: spectator bounded auto-advance, Stop, cross-tab goto cancel, normal-narrator hidden auto-bar, cast nameplates, and phone zh-CN", async (t) => {
  const packsDir = await makePlayModesPack(t);
  const { page, server, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { args: ["--packs", packsDir], withMistHarbour: true } });

  await openWorld(page, "Spectator Harbor");
  const gameId = decodeURIComponent(new URL(page.url()).hash.replace(/^#\/?/, ""));
  const autoBar = page.locator(".auto-bar");
  await autoBar.waitFor({ state: "visible" });
  await autoBar.getByRole("button", { name: "Continue story" }).waitFor({ state: "visible" });
  const startCount = await page.locator(".story .prose").count();
  await autoBar.getByRole("spinbutton").fill("2");
  await autoBar.getByRole("button", { name: "Auto-advance" }).click();
  await page.waitForFunction((n: number) => document.querySelectorAll(".story .prose").length >= n && document.documentElement.dataset.state === "idle", startCount + 2);
  assert.equal(await page.locator(".story .prose").count(), startCount + 2);

  await autoBar.getByRole("spinbutton").fill("10");
  await autoBar.getByRole("button", { name: "Auto-advance" }).click();
  await autoBar.getByRole("button", { name: "Stop" }).click();
  await waitForState(page, "idle");
  const afterStop = await page.locator(".story .prose").count();
  await page.waitForTimeout(350);
  assert.equal(await page.locator(".story .prose").count(), afterStop);

  // Cross-tab kernel@1/goto during auto-advance cancels pending auto-advance cleanly.
  await autoBar.getByRole("spinbutton").fill("6");
  await autoBar.getByRole("button", { name: "Auto-advance" }).click();
  await page.waitForFunction((n: number) => document.querySelectorAll(".story .prose").length > n, afterStop);
  assert.equal((await fetch(`${server.url}/games/${encodeURIComponent(gameId)}/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "kernel@1/goto", input: { step: 1 }, request: "cross-tab-goto" }) })).status, 200);
  await page.waitForFunction((n: number) => document.querySelectorAll(".story .prose").length === n && document.documentElement.dataset.state === "idle", startCount);
  await page.waitForTimeout(550);
  assert.equal(await page.locator(".story .prose").count(), startCount);

  // Character Voices nameplates + hidden auto-bar; enabling spectator on normal narrator keeps auto-bar hidden.
  await page.locator(".game header .back-link").click();
  await openWorld(page, "Voices of Harbor");
  assert.equal(await page.locator(".auto-bar").isVisible(), false);
  await page.locator(".dialogue-name", { hasText: "Su Yao" }).first().waitFor({ state: "visible" });
  await page.locator(".dialogue-name", { hasText: "Captain Lin" }).first().waitFor({ state: "visible" });
  await sendAnswer(page, "Captain Lin, what do you see?");
  assert.ok((await page.locator(".dialogue-name").count()) >= 4);

  await page.locator(".game header .back-link").click();
  await startDemoGame(page, { world: "A Letter for the Lighthouse" });
  const mhId = decodeURIComponent(new URL(page.url()).hash.replace(/^#\/?/, ""));
  assert.equal((await fetch(`${server.url}/games/${encodeURIComponent(mhId)}/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "kernel@1/change", input: { on: ["official.narrator-spectator"] }, request: "enable-spec" }) })).status, 400);
  await waitForState(page, "idle");
  assert.equal(await page.locator(".auto-bar").isVisible(), false);
  await assertClean();

  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await openWorld(phone.page, "\u65c1\u89c2\u6e2f\u53e3");
  await phone.page.locator(".auto-bar").getByRole("button", { name: "\u81ea\u52a8\u63a8\u8fdb" }).waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN spectator");
  await phone.assertClean();
});

// Hold one event stream. A reconnect replays real committed steps.
async function installStreamGate(page: Page, pauseViews = false) {
  await page.evaluate((pauseViews) => {
    const send = window.fetch;
    window.fetch = async (...args) => {
      const response = await send(...args);
      if (!response.url.includes("/events?")) return response;
      window.fetch = send;
      let held = false, holdViews = pauseViews, buffer = "", views = "";
      let gate: PromiseWithResolvers<void> | undefined = pauseViews ? Promise.withResolvers<void>() : undefined;
      const pause = (viewsOnly: boolean) => {
        if (viewsOnly) holdViews = true; else held = true;
        gate ??= Promise.withResolvers<void>();
      };
      const release = () => {
        held = false; holdViews = false;
        delete document.documentElement.dataset.buffered;
        gate?.resolve(); gate = undefined;
      };
      window.addEventListener("hold-views", () => pause(true));
      window.addEventListener("hold-stream", () => pause(false));
      window.addEventListener("release-stream", release);
      const frames = new TransformStream<string, string>({
        start(controller) {
          window.addEventListener("drop-stream", () => { controller.error(); release(); }, { once: true });
          window.addEventListener("repeat-views", () => controller.enqueue(views));
        },
        async transform(chunk, controller) {
          const complete = (buffer + chunk).split("\n\n");
          buffer = complete.pop()!;
          for (const frame of complete) {
            if (held || (holdViews && frame.startsWith('data: {"type":"views"'))) {
              document.documentElement.dataset.buffered = "true";
              await (gate ??= Promise.withResolvers<void>()).promise;
            }
            if (frame.startsWith('data: {"type":"views"')) views = frame + "\n\n";
            controller.enqueue(frame + "\n\n");
          }
        },
      });
      return new Response(response.body!.pipeThrough(new TextDecoderStream()).pipeThrough(frames).pipeThrough(new TextEncoderStream()), response);
    };
  }, pauseViews);
}

const streamEvent = (page: Page, name: string) =>
  page.evaluate((event) => window.dispatchEvent(new Event(event)), name);
const waitBuffered = (page: Page) =>
  page.waitForFunction(() => document.documentElement.dataset.buffered === "true");

async function secondTab(page: Page) {
  const other = await page.context().newPage();
  await other.goto(page.url());
  await waitForState(other, "idle");
  return other;
}

async function delayedEvents(t: TestContext, world = "haruka-academy") {
  const app = await openApp(t, { browser, server: gameServer });
  const { page } = app;
  await installStreamGate(page);
  const id = await createAndOpenGame(page, world);
  await finishSetupChoices(page);
  const input = page.locator('[data-slot="composer-input"]');
  const said = page.locator(".story .said-text");
  const submit = async (text: string) => {
    await input.fill(text);
    await streamEvent(page, "hold-stream");
    const response = page.waitForResponse("**/games/*/call");
    await input.press("Enter");
    assert.equal((await (await response).json()).ok, true);
    await waitBuffered(page);
    await page.evaluate(() => new Promise(requestAnimationFrame));
  };
  return { ...app, id, input, said, submit };
}

test("a successful action without a step leaves the composer ready", async (t) => {
  const release = Promise.withResolvers<void>();
  const quiet = definePlugin({ id: "test.quiet" }).provide(main, {
    takeOver: async () => null,
    async respond({ text }, ctx) {
      if (text === "Preview") {
        await ctx.emit("reasoning", "Temporary.");
        await ctx.preview("Temporary.");
        await release.promise;
      } else if (text !== "Wait") await ctx.show({ type: "text", text: "Done" });
      return null;
    },
  });
  const kernel = createKernel({ plugins: [storageMemory(), quiet] });
  await kernel.create({ id: "quiet", main: quiet.id, plugins: [quiet.id] });
  const { base } = await startWeb(t, { kernel, packs: findPacks(), hasModel: false });
  const { page, assertClean } = await openPage(t, { browser, url: base, path: "/#/quiet" });
  await waitForState(page, "idle");
  const input = page.locator("[data-slot=composer-input]");
  await input.fill("Wait");
  const response = page.waitForResponse("**/games/*/call");
  await input.press("Enter");
  const reply = await response;
  const result = await reply.json();
  assert.equal(result.ok, true);
  assert.equal(result.seen, reply.request().postDataJSON().seen);
  await waitForState(page, "idle");
  await input.fill("Go");
  assert.equal(await page.locator("[data-slot=composer-send]").isEnabled(), true);
  const other = await secondTab(page);
  await input.fill("Preview");
  await input.press("Enter");
  try { await waitForState(other, "working"); } finally { release.resolve(); }
  for (const tab of [page, other]) {
    await tab.waitForFunction(() => document.documentElement.dataset.state === "idle", undefined, { timeout: 5000 });
    assert.doesNotMatch(await tab.locator(".story").innerText(), /Temporary/);
  }
  await sendAnswer(page, "Go");
  assert.deepEqual(await page.locator(".story .said-text").allTextContents(), ["Go"]);
  assert.equal(await page.locator("[data-slot=reasoning-disclosure]").count(), 0);
  await assertClean();
});

test("a same-step reconnect keeps both the character form and unsaved game settings", async (t) => {
  const { page, assertClean } = await delayedEvents(t, "mistport");
  const name = page.locator('[data-slot="ideas-bar"] [data-field="name"] input');
  await name.fill("Rowan");
  const sheet = await openGameSettings(page);
  const length = sheet.getByRole("combobox", { name: "Passage length" });
  await selectRadixOption(page, length, "Long");
  await installStreamGate(page, true);
  await streamEvent(page, "drop-stream");
  await waitBuffered(page);
  const save = sheet.getByRole("button", { name: "Save", exact: true }).first();
  const calls: string[] = [];
  page.on("request", (req) => { if (new URL(req.url()).pathname.endsWith("/call")) calls.push(req.postDataJSON().name); });
  await save.click();
  await sheet.getByRole("alert").waitFor({ timeout: 3000 });
  assert.deepEqual(calls, []);
  await streamEvent(page, "release-stream");
  await waitForState(page, "idle");
  assert.equal(await length.textContent(), "Long");
  assert.equal(await name.inputValue(), "Rowan");
  await assertClean();
});

test("delayed SSE gates follow-ups, undo, branch switching, bag reconnect, and cross-tab edits", async (t) => {
  const { page, input, said, submit, assertClean } = await delayedEvents(t);
  const send = page.locator("[data-slot=composer-send]");
  const seen: number[] = [];
  page.on("request", (req) => { if (req.url().endsWith("/call")) seen.push(req.postDataJSON().seen); });

  await t.test("blocks follow-up submission until buffered stream releases", async () => {
    await submit("First");
    await input.fill("Second");
    assert.equal(await send.isDisabled(), true);
    await input.press("Enter");
    await streamEvent(page, "release-stream");
    await page.locator("[data-slot=composer-send]:enabled").waitFor();
    assert.equal(await input.inputValue(), "Second");
    assert.equal(seen.length, 1);
    await send.click();
    await said.filter({ hasText: "Second" }).waitFor();
    await waitForState(page, "idle");
    assert.ok(seen[1]! > seen[0]!);
  });

  await t.test("undo waits for new version even if stale views arrive and preserves branch drafts", async () => {
    await input.fill("Child draft");
    await streamEvent(page, "hold-stream");
    const undoResp = page.waitForResponse("**/games/*/call");
    await page.locator('.game header [data-slot="dropdown-menu-trigger"]').last().click();
    await page.getByRole("menuitem", { name: "Undo" }).click();
    assert.equal((await (await undoResp).json()).ok, true);
    await waitBuffered(page);
    await streamEvent(page, "repeat-views");
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await send.isDisabled(), true);
    await input.press("Enter");
    await streamEvent(page, "release-stream");
    await said.filter({ hasText: "Second" }).waitFor({ state: "hidden" });
    await waitForState(page, "idle");
    assert.equal(await input.inputValue(), "");
    await input.fill("Parent draft");
    await switchBranch(page);
    assert.equal(await input.inputValue(), "Child draft");
  });

  await t.test("cross-tab undo while editing locks composer and parks rewrite cleanly across language/reload", async () => {
    await page.locator(".story .said-edit").last().click();
    await input.fill("Unfinished rewrite");
    assert.equal(await page.locator("[data-slot=alt-replies-btn]").isDisabled(), true);
    const other = await secondTab(page);
    await streamEvent(page, "hold-views");
    await undo(other);
    await said.filter({ hasText: "Second" }).waitFor({ state: "hidden" });
    await waitBuffered(page);
    assert.equal(await input.isEditable(), false);
    await page.keyboard.type("X");
    await streamEvent(page, "release-stream");
    await waitForState(page, ["idle", "failed"]);
    await assertParkedEdit(page, "Unfinished rewrite", "Parent draft", "Child draft");
    await switchToJapanese(page);
    assert.equal(await input.inputValue(), "Child draft");
    await reloadGame(page);
    assert.equal(await input.inputValue(), "Child draft");
    await assertClean();
  });

  await t.test("bag action across dropped SSE preserves both history edit and next draft", async () => {
    const bag = await delayedEvents(t, "lantern-barrow");
    const aside = await prepareBagEdit(bag.page);
    await streamEvent(bag.page, "hold-stream");
    const bagResp = bag.page.waitForResponse("**/games/*/call");
    const item = aside.getByRole("button", { name: /^Unequip / }).first();
    const nextLabel = (await item.textContent())!.replace("Unequip ", "Equip ");
    await item.click();
    assert.equal((await (await bagResp).json()).ok, true);
    await waitBuffered(bag.page);
    await streamEvent(bag.page, "drop-stream");
    await aside.getByRole("button", { name: nextLabel, exact: true }).waitFor();
    await waitForState(bag.page, "idle");
    assert.equal(await bag.input.inputValue(), "Edited action");
    await bag.input.press("Escape");
    assert.equal(await bag.input.inputValue(), "Next action");
    await bag.assertClean();
  });
});

test("rewrites isolate parent drafts, lock until views arrive, survive stop/reload, and block stale submits on 503", async (t) => {
  const { page, input, said, submit, assertClean } = await delayedEvents(t);
  await sendAnswer(page, "Open the door");
  await undo(page);
  await input.fill("Check the window");
  await switchBranch(page);
  const edit = page.locator(".story .said-edit").last();

  await t.test("queued rewrite locks composer and stop preserves revision and parent draft", async () => {
    await edit.click();
    await submit("Knock first");
    const calls: string[] = [];
    const trackCall = (req: { url: () => string; postDataJSON: () => { name: string } }) => {
      if (req.url().endsWith("/call")) calls.push(req.postDataJSON().name);
    };
    page.on("request", trackCall);
    const cancel = page.locator('[data-slot="editing-banner"]').getByRole("button", { name: "Cancel" });
    assert.equal(await cancel.isDisabled(), true);
    assert.equal(await input.isEditable(), false);
    await input.press("Escape");
    assert.equal(await cancel.isVisible(), true);
    const stopped = page.waitForResponse("**/games/*/stop");
    await page.locator(".composer-form .stop").click();
    await stopped;
    await streamEvent(page, "release-stream");
    await page.locator('.composer-dock [role="alert"]').waitFor();
    page.off("request", trackCall);
    assert.deepEqual(calls, []);
    await assertParkedEdit(page, "Knock first", "Check the window");
  });

  await t.test("failed rewrite survives reload, commits cleanly on retry, and keeps parent draft", async () => {
    await edit.click();
    await input.fill("Knock first");
    const replay = Promise.withResolvers<Route>();
    await page.route("**/games/*/call", (r) => r.request().postDataJSON().name === "main@1/respond" ? replay.resolve(r) : r.continue(), { times: 2 });
    await input.press("Enter");
    await (await replay.promise).fulfill({ json: { ok: false, error: { code: "unavailable", message: "offline", retryable: true } } });
    await waitForState(page, "failed");
    await reloadGame(page);
    assert.equal(await input.inputValue(), "Knock first");
    await input.press("Enter");
    await said.filter({ hasText: "Knock first" }).waitFor();
    await waitForState(page, "idle");
    assert.equal(await input.inputValue(), "");
    await reloadGame(page);
    await undo(page);
    assert.equal(await input.inputValue(), "Check the window");
    await assertClean();
  });

  await t.test("failed 503 reconnect keeps composer editable while blocking stale submits", async () => {
    const recon = await delayedEvents(t);
    await sendAnswer(recon.page, "Original");
    await recon.page.locator(".story .said-edit").last().click();
    await recon.submit("Interrupted");
    await recon.page.evaluate(() => {
      const orig = window.fetch;
      window.fetch = (...args) => {
        if (!String(args[0]).includes("/events?")) return orig(...args);
        window.fetch = orig;
        return Promise.resolve(new Response(null, { status: 503 }));
      };
      window.dispatchEvent(new Event("drop-stream"));
    });
    const retry = recon.page.getByRole("button", { name: "Try again" });
    await retry.waitFor();
    assert.equal(await recon.input.isEditable(), true);
    await recon.input.fill("My newer revision");
    assert.equal(await recon.page.locator("[data-slot=composer-send]").isDisabled(), true);
    await recon.input.press("Enter");
    assert.equal(await retry.isVisible(), true);
    await retry.click();
    await recon.page.locator('[data-slot="editing-banner"]').waitFor({ state: "hidden" });
    await waitForState(recon.page, ["idle", "failed"]);
    assert.deepEqual(await recon.said.allTextContents(), []);
    assert.equal(await recon.input.inputValue(), "My newer revision");
    await reloadGame(recon.page);
    assert.equal(await recon.input.inputValue(), "My newer revision");
    await recon.assertClean();
  });
});

test("delayed voice input belongs to the branch and edit where recording began", async (t) => {
  const { page, assertClean } = await openApp(t, { browser, server: gameServer });
  await page.route("**/start*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), hasTranscribe: true } });
  });
  await page.reload();
  await page.locator('[data-slot="home-view"]').waitFor();
  await installStreamGate(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: async () => ({ getTracks: () => [] }) } });
    Object.defineProperty(window, "MediaRecorder", { value: class {
      static isTypeSupported() { return true; }
      ondataavailable?: (event: { data: Blob }) => void;
      onstop?: () => void;
      start() {}
      stop() { this.ondataavailable?.({ data: new Blob(["fixture"]) }); this.onstop?.(); }
    } });
  });
  await createAndOpenGame(page, "haruka-academy");
  await waitForState(page, "idle");
  const input = page.locator('[data-slot="composer-input"]');
  const mic = page.locator(".voice-input-btn");
  const record = async (during: () => Promise<void>) => {
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/transcribe*", async (route) => {
      pending.resolve();
      await release.promise;
      await route.fulfill({ json: { ok: true, text: "Recorded." } });
    }, { times: 1 });
    await mic.click();
    await page.getByRole("button", { name: "Stop recording" }).click();
    await pending.promise;
    try { await during(); } finally { release.resolve(); }
    await waitUntil(() => mic.isEnabled(), 5000, "transcription complete");
  };
  await sendAnswer(page, "Route A");
  await input.fill("Draft A");
  await undo(page);
  await sendAnswer(page, "Route B");
  await input.fill("Draft B");
  await record(async () => {
    await page.locator(".reply-versions").last().getByRole("button", { name: "Previous version" }).click();
    await waitUntil(async () => (await input.inputValue()) === "Draft A");
  });
  assert.equal(await input.inputValue(), "Draft A");
  await page.locator(".story .said-edit").last().click();
  await record(() => input.press("Escape"));
  assert.equal(await input.inputValue(), "Draft A");
  await page.locator(".story .said-edit").last().click();
  await input.fill("Unfinished edit");
  const other = await secondTab(page);
  const transcription = page.waitForResponse("**/transcribe*");
  const inFlight = record(async () => {
    await streamEvent(page, "hold-views");
    await undo(other);
    await waitBuffered(page);
  });
  await (await transcription).finished();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const locked = await input.inputValue();
  await streamEvent(page, "release-stream");
  await inFlight;
  assert.equal(locked, "Unfinished edit");
  assert.doesNotMatch(await input.inputValue(), /Recorded/);
  await switchBranch(page, "Route A");
  assert.equal(await input.inputValue(), "Draft A");
  await record(() => switchToJapanese(page));
  assert.equal(await input.inputValue(), "Draft A Recorded.");
  await reloadGame(page);
  assert.equal(await input.inputValue(), "Draft A Recorded.");
  await assertClean();
});

test("action retries keep request id only for unchanged draft and reopen restores only unsent text", async (t) => {
  const { page, assertClean } = await openApp(t, { browser, server: gameServer });
  const id = await createAndOpenGame(page, "haruka-academy");
  await waitForState(page, "idle");
  const input = page.locator('[data-slot="composer-input"]');
  const retry = page.locator('[data-slot="alert"]').getByRole("button", { name: "Try again" });
  const calls: { request: string; input: { text: string } }[] = [];
  let offline = true;
  await page.route("**/games/*/call", (route) => {
    calls.push(route.request().postDataJSON());
    return offline ? route.fulfill({ json: { ok: false, error: { code: "unavailable", retryable: true, message: "offline" } } }) : route.continue();
  });
  const fail = async (text: string) => {
    await input.fill(text);
    await input.press("Enter");
    await retry.waitFor();
    assert.equal(await input.inputValue(), text);
  };
  await fail("Wait.");
  offline = false;
  await retry.evaluate((el: HTMLButtonElement) => { el.click(); el.click(); });
  await waitForState(page, "idle");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.request, calls[1]!.request);
  offline = true;
  await fail("Open the door.");
  await input.fill("Check the water first.");
  assert.equal(await retry.count(), 0);
  await fail("Check the water first.");
  offline = false;
  await retry.click();
  await waitForState(page, "idle");
  assert.notEqual(calls[2]!.request, calls[3]!.request);
  assert.deepEqual(await page.locator(".story .said-text").allTextContents(), ["Wait.", "Check the water first."]);
  await page.unroute("**/games/*/call");

  // Reopening after a late commit arrives while away restores only the newer unsent text.
  const gate = Promise.withResolvers<void>();
  await page.route("**/games/*/call", async (route) => {
    await gate.promise;
    return route.fulfill({ json: { ok: false, error: { code: "unavailable", retryable: true, message: "offline" } } });
  }, { times: 1 });
  const sent = page.waitForRequest("**/games/*/call");
  await input.fill("  Pause.  ");
  await input.press("Enter");
  const request = await sent;
  await input.fill("Listen.");
  gate.resolve();
  await waitForState(page, "failed");
  await page.locator(".game .back-link").click();
  await page.locator('[data-slot="home-view"]').waitFor();
  assert.equal((await (await page.request.post(request.url(), { data: request.postDataJSON() })).json()).ok, true);
  await page.locator('[data-slot="world-selector"] button', { hasText: "Haruka Academy" }).click();
  await page.locator(`[data-game-id="${id}"] button`).first().click();
  await waitForState(page, "idle");
  assert.equal(await input.inputValue(), "Listen.");
  assert.deepEqual(await page.locator(".story .said-text").allTextContents(), ["Wait.", "Check the water first.", "Pause."]);
  await assertClean();
});

test("Turn failure recovery: model auth failure opens Models settings + Retry, and stopping restores prompt with newer draft", async (t) => {
  const { page, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  await createAndOpenGame(page, "mistport", { gameplay: "story" });
  await waitForState(page, "idle");

  const composer = page.locator('[data-slot="composer"] textarea');
  const alert = page.locator('[data-slot="alert"]');

  // (a) Mocked model 401 auth failure renders scrubbed cause + Models button (opening Models tab) + Try again.
  const authMsg = "main/story failed: authentication failed";
  await page.route("**/games/*/call", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "unavailable", message: authMsg, retryable: false } }) }),
  );
  await composer.fill("Ask the harbor master");
  await composer.press("Enter");
  await alert.waitFor({ state: "visible" });
  assert.ok((await alert.textContent())?.includes(authMsg));
  await alert.getByRole("button", { name: "Try again" }).waitFor({ state: "visible" });
  await alert.getByRole("button", { name: "Models" }).click();
  await page.locator('[role="tab"][aria-selected="true"]', { hasText: "Models" }).waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await page.unroute("**/games/*/call");

  // (b) Stopping an uncommitted turn restores the unsent prompt while preserving newer text typed in the composer.
  const call = Promise.withResolvers<void>();
  await page.route("**/games/*/call", async (route) => {
    await call.promise;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "cancelled", message: "Cancelled", retryable: false } }) });
  });
  await page.route("**/games/*/stop", async (route) => {
    call.resolve();
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });

  await composer.fill("First unsent prompt");
  await composer.press("Enter");
  const stopBtn = page.locator("button.stop");
  await stopBtn.waitFor({ state: "visible" });
  await composer.fill("Newer follow-up");
  await stopBtn.click();
  await stopBtn.waitFor({ state: "detached" });
  assert.equal(await composer.inputValue(), "First unsent prompt\nNewer follow-up");
  assert.equal(await alert.getByRole("button", { name: "Try again" }).count(), 0);
  await page.unroute("**/games/*/call");
  await page.unroute("**/games/*/stop");

  // (c) Branch-safe history@1 search dialog finds earlier turns, expands original text, and drops undone turns cleanly.
  await sendAnswer(page, "Inspect the sapphire harbor bell");
  await page.locator('[data-slot="history-trigger"]').click();
  const hDlg = page.locator('[data-slot="history-dialog"]');
  await hDlg.waitFor({ state: "visible" });
  await hDlg.getByRole("textbox").fill("sapphire harbor bell");
  await hDlg.getByRole("button", { name: "Search" }).click();
  await hDlg.getByText(/1 matches/i).waitFor({ state: "visible" });
  await hDlg.getByRole("button", { name: "Read original" }).click();
  await hDlg.getByText("Inspect the sapphire harbor bell").first().waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await hDlg.waitFor({ state: "detached" });
  await undo(page);
  await page.locator('[data-slot="history-trigger"]').click();
  await hDlg.waitFor({ state: "visible" });
  await hDlg.getByRole("textbox").fill("sapphire harbor bell");
  await hDlg.getByRole("button", { name: "Search" }).click();
  await hDlg.getByText("No matching turns on this branch.").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await assertClean();
});
});
