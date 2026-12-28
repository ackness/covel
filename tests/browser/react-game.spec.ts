import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertInViewport,
  assertNoOverflow,
  createAndOpenGame,
  finishSetupChoices,
  launchBrowser,
  openApp,
  sendAnswer,
  startDemoGame,
  toggleColorMode,
  undo,
  waitForState,
  waitUntil,
} from "./harness.ts";

describe("react-game", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

async function openWorld(page: Page, worldTitle: string): Promise<void> {
  await page.locator('[data-slot="world-selector"] button', { hasText: worldTitle }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
}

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

  await page.getByRole("button", { name: "Toggle side panel" }).click();
  await aside.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => localStorage.getItem("panelClosed")), "1");
  await page.getByRole("button", { name: "Toggle side panel" }).click();
  await aside.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => localStorage.getItem("panelClosed")), "0");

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
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "false");
  await panelToggle.click();
  const sheet = phone.page.locator('[role="dialog"]');
  await sheet.waitFor({ state: "visible" });
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "true");
  assert.ok((await sheet.locator("progress.covel-progress").count()) >= 1);
  await phone.page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  assert.equal(await panelToggle.getAttribute("aria-expanded"), "false");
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

  let intercepted = false;
  await page.route(`**/games/${encodeURIComponent(gameId)}/call`, async (route) => {
    const body = route.request().postDataJSON() as { name?: string };
    if (body?.name !== "kernel@1/goto" || intercepted) return route.continue();
    intercepted = true;
    const gotoResp = await route.fetch();
    const gotoBody = await gotoResp.text();
    const otherRes = await page.request.post(`${page.url().split("#")[0]}games/${encodeURIComponent(gameId)}/call`, {
      data: { name: "main@1/respond", input: { text: "Concurrent client turn" }, request: "other-client-1" },
    });
    assert.equal(otherRes.status(), 200);
    await page.locator(".story .said-text", { hasText: "Concurrent client turn" }).waitFor({ state: "visible" });
    await route.fulfill({ response: gotoResp, body: gotoBody });
  });

  await form.locator('button[type="submit"]').click();
  const conflictAlert = page.locator('[role="alert"]', { hasText: /Something else changed it at the same time/i });
  await conflictAlert.waitFor({ state: "visible" });
  assert.equal(await conflictAlert.locator("span[title]").count(), 0);
  assert.equal(await textarea.inputValue(), "Concurrent rewrite draft");
  assert.equal(await page.locator(".story .said-text", { hasText: "Concurrent rewrite draft" }).count(), 0);
  await page.unroute(`**/games/${encodeURIComponent(gameId)}/call`);

  // Part B: Same-game language switch (en -> ja) while editing preserves edit target & rewrites cleanly.
  await sendAnswer(page, "English harbor line");
  await page.locator(".story .said-edit").last().click();
  await textarea.fill("Rewritten after Japanese switch");
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Settings" }).click();
  const settingsDialog = page.getByRole("dialog");
  await settingsDialog.getByRole("combobox", { name: "Language" }).click();
  await page.getByRole("option", { name: "\u65e5\u672c\u8a9e" }).click();
  await page.getByRole("listbox").waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.lang === "ja");
  await settingsDialog.locator("button").first().focus();
  await page.keyboard.press("Escape");
  await settingsDialog.waitFor({ state: "hidden" });
  await waitForState(page, "idle");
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
  await waitUntil(
    () =>
      pub.page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((res, rej) => {
          const r = indexedDB.open("covel-browser-saves", 1);
          r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains("saves")) r.result.createObjectStore("saves", { keyPath: "id" }); };
          r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
        });
        try {
          if (!db.objectStoreNames.contains("saves")) return false;
          const rows = await new Promise<Array<{ deleted?: boolean; save?: unknown }>>((res, rej) => { const q = db.transaction("saves", "readonly").objectStore("saves").getAll(); q.onsuccess = () => res(q.result as Array<{ deleted?: boolean; save?: unknown }>); q.onerror = () => rej(q.error); });
          return rows.some((r) => !r.deleted && JSON.stringify(r.save ?? "").includes("Before adjust recovery"));
        } finally { db.close(); }
      }),
    15_000,
    "IDB(Before adjust recovery)",
  );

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
  await page.reload();
  await waitForState(page, "idle");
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
  await page.reload();
  await waitForState(page, "idle");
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
  let releaseCall!: () => void;
  const callDone = new Promise<void>((r) => { releaseCall = r; });
  await page.route("**/games/*/call", async (route) => {
    await callDone;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "cancelled", message: "Cancelled", retryable: false } }) });
  });
  await page.route("**/games/*/stop", async (route) => {
    releaseCall();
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
