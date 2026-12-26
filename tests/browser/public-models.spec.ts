import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGlobalSettings,
  sendAnswer,
  startDemoGame,
  startMockAiServer,
  waitForState,
  waitUntil,
  type DemoServer,
} from "./harness.ts";

let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

const defer = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };

async function startPublicKeyFixture(t: TestContext) {
  const mock = await startMockAiServer(t, {
    onRequest(_req, body, res) {
      const model = typeof body.model === "string" ? body.model : "m";
      if (!body.stream) return false;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: `Mock prose from ${model}.` }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 } })}\n\n`);
      res.end("data: [DONE]\n\n");
      return true;
    },
  });
  let clock = 1_000_000;
  let visitors = await createPublicVisitors({ allowedModels: [mock.baseUrl], allowLoopback: true, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5 });
  let web = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(web, "listening");
  t.after(() => new Promise<void>((done) => { web.closeAllConnections(); web.close(() => done()); }));
  const port = (web.address() as AddressInfo).port;
  const server: DemoServer = { url: `http://127.0.0.1:${port}`, port, dir: "", gamesPath: "", modelsPath: "", packsDir: "", stop: async () => {} };
  const advanceAndSweep = (ms: number) => { clock += ms; return visitors.sweep(); };
  const restart = async () => {
    await new Promise<void>((res, rej) => { web.close((err) => (err ? rej(err) : res())); web.closeAllConnections(); });
    visitors = await createPublicVisitors({ allowedModels: [mock.baseUrl], allowLoopback: true, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5 });
    web = createWeb({ public: visitors }).listen(port, "127.0.0.1");
    await once(web, "listening");
  };
  return { server, mockUrl: mock.baseUrl, auths: mock.auths, stats: () => visitors.stats(), advanceAndSweep, restart, dropConnections: () => web.closeAllConnections() };
}

async function waitForIdbText(page: Page, needle: string): Promise<void> {
  await waitUntil(
    () =>
      page.evaluate(async (text: string) => {
        const db = await new Promise<IDBDatabase>((res, rej) => {
          const r = indexedDB.open("covel-browser-saves", 1);
          r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains("saves")) r.result.createObjectStore("saves", { keyPath: "id" }); };
          r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
        });
        try {
          const list = await new Promise<Array<{ deleted?: boolean; save?: unknown }>>((res, rej) => {
            const q = db.transaction("saves", "readonly").objectStore("saves").getAll();
            q.onsuccess = () => res(q.result as Array<{ deleted?: boolean; save?: unknown }>); q.onerror = () => rej(q.error);
          });
          return list.some((r) => !r.deleted && JSON.stringify(r.save ?? "").includes(text));
        } finally { db.close(); }
      }, needle),
    15_000,
    `IDB(${needle})`,
  );
}

async function applyVisitorModelApi(page: Page, url: string, apiKey: string): Promise<void> {
  const status = await page.evaluate(async ({ url, apiKey }) =>
    (await fetch("/models", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "openai-compatible", url, model: "demo-live", apiKey }) })).status,
  { url, apiKey });
  assert.equal(status, 200);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:models")));
}

test("public mode visitor A/B isolation, session key UI (test/apply/subpath/no-storage-leak/clear), and phone zh-CN", async (t) => {
  const { server, mockUrl, auths } = await startPublicKeyFixture(t);
  const secret = "browser-visitor-token-555555";

  const a = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  assert.equal(await a.page.locator('[data-slot="model-guide"]').count(), 0);
  const dialog = await openGlobalSettings(a.page, "Models");
  await dialog.getByText(/Held in server memory only/i).waitFor({ state: "visible" });
  assert.equal(await dialog.getByRole("button", { name: "Save" }).count(), 0);
  assert.equal(((await dialog.getByRole("combobox", { name: "API address" }).textContent()) ?? "").trim(), mockUrl);

  await dialog.getByRole("textbox", { name: "Model" }).fill("demo-live");
  await dialog.getByLabel("API key").fill(secret);
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await dialog.getByText("Connected", { exact: true }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Use for session" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Session model active/i }).last().waitFor({ state: "visible" });
  assert.equal(await dialog.getByLabel("API key").inputValue(), "");
  await dialog.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });
  await assertNoOverflow(a.page, "public desktop session key settings");
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  await startDemoGame(a.page, { world: "Mistport: Quiet Fog" });
  const gameA = a.page.url().split("#/")[1]!;
  await sendAnswer(a.page, "Listen at the quay");
  await a.page.locator(".story").getByText("Mock prose from demo-live.").first().waitFor({ state: "visible" });
  assert.ok(auths.includes(`Bearer ${secret}`));

  await a.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await a.page.getByRole("button", { name: "Continue latest" }).waitFor({ state: "visible" });
  assert.equal(await a.page.locator('[data-slot="no-model-banner"]').isVisible(), false);
  assert.equal((await a.page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))).includes(secret), false);

  // Active allowlisted subpath URL saved via API appears in dropdown with active-key hint and updates with blank key.
  const subpathUrl = `${mockUrl}/team`;
  await applyVisitorModelApi(a.page, subpathUrl, secret);
  await a.page.reload({ waitUntil: "domcontentloaded" });
  const subDialog = await openGlobalSettings(a.page, "Models");
  assert.equal(((await subDialog.getByRole("combobox", { name: "API address" }).textContent()) ?? "").trim(), subpathUrl);
  assert.match((await subDialog.getByLabel("API key").getAttribute("placeholder")) ?? "", /Key active in session/i);
  await subDialog.getByRole("textbox", { name: "Model" }).fill("demo-sub-2");
  await subDialog.getByRole("button", { name: "Use for session" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Session model active/i }).last().waitFor({ state: "visible" });

  // Visitor B (phone zh-CN): zero games & zero key from Visitor A; localized session key panel works with 0 overflow.
  const b = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  assert.equal(await b.page.locator('[data-slot="saves-list"] [data-game-id]').count(), 0);
  await b.page.getByRole("button", { name: "\u5f00\u59cb" }).click();
  await b.page.locator(".game").waitFor({ state: "visible" });
  assert.notEqual(b.page.url().split("#/")[1], gameA);
  await b.page.goto(server.url, { waitUntil: "domcontentloaded" });
  const dialogB = await openGlobalSettings(b.page, "\u6a21\u578b");
  await dialogB.getByText(/\u4ec5\u6682\u5b58\u5728\u4f1a\u8bdd\u5185\u5b58\u4e2d/).waitFor({ state: "visible" });
  assert.equal(await dialogB.getByRole("button", { name: "\u4fdd\u5b58" }).count(), 0);
  assert.equal(await dialogB.getByRole("button", { name: "\u6e05\u9664\u5bc6\u94a5" }).isVisible(), false);
  await dialogB.getByRole("textbox", { name: "\u6a21\u578b" }).fill("demo-zh");
  await dialogB.getByLabel("\u5bc6\u94a5").fill("zh-ephemeral-token-123456");
  await dialogB.getByRole("button", { name: "\u7528\u4e8e\u5f53\u524d\u4f1a\u8bdd" }).click();
  await b.page.locator('[data-slot="toast"]', { hasText: /\u4f1a\u8bdd\u6a21\u578b\u5df2\u542f\u7528/ }).last().waitFor({ state: "visible" });
  await assertNoOverflow(b.page, "phone zh-CN public session model key");
  await dialogB.getByRole("button", { name: "\u6e05\u9664\u5bc6\u94a5" }).click();
  await dialogB.getByRole("button", { name: "\u5173\u95ed" }).click();

  await subDialog.getByRole("button", { name: "Clear key" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Session key cleared/i }).last().waitFor({ state: "visible" });
  await subDialog.getByRole("button", { name: "Close" }).click();
  await a.page.locator('[data-slot="no-model-banner"]').waitFor({ state: "visible" });
  await a.assertClean();
  await b.assertClean();
});

test("model loss across idle eviction, server restart, reconnect, rewrite/edit preservation, Continue, cookie clear, Adjust 404, and mismatched-route conflict", async (t) => {
  const { server, mockUrl, auths, stats, advanceAndSweep, restart, dropConnections } = await startPublicKeyFixture(t);
  const secret = "ephemeral-reset-guard-777777";
  const { page, context, errors, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });

  await applyVisitorModelApi(page, mockUrl, secret);
  await page.reload({ waitUntil: "domcontentloaded" });
  await startDemoGame(page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await sendAnswer(page, "Original pier turn");
  await page.locator(".story").getByText("Mock prose from demo-live.").first().waitFor({ state: "visible" });
  await waitForIdbText(page, "Original pier turn");

  const form = page.locator('form[data-slot="composer"]');
  const textarea = form.getByRole("textbox");
  const lostAlert = page.locator('.composer-dock [data-slot="alert"]', { hasText: /session model key was cleared/i });

  // 1. Idle eviction while editing preserves edit banner, draft, & warning without falling back to (demo).
  await page.locator(".said-edit").last().click();
  await page.locator(".editing").waitFor({ state: "visible" });
  await textarea.fill("Replaced after idle");
  const idBeforeIdle = page.url().split("#/")[1]!;
  assert.equal(advanceAndSweep(31 * 60_000), 1);
  assert.equal(stats().visitors, 0);
  await lostAlert.waitFor({ state: "visible" });
  await page.waitForTimeout(120);
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle", idBeforeIdle);
  await lostAlert.waitFor({ state: "visible" });
  await page.locator(".editing").waitFor({ state: "visible" });
  assert.equal(await textarea.inputValue(), "Replaced after idle");
  assert.equal(((await page.locator(".story").textContent()) ?? "").includes("(demo)"), false);
  assert.deepEqual(await page.locator(".story .said-text").allTextContents(), ["I am Ash", "Original pier turn"]);

  // Re-entering key from the notice's Settings button clears warning while keeping edit banner -> submits rewrite with real model.
  await lostAlert.getByRole("button", { name: "Settings" }).click();
  const rekeyDlg = page.locator('[data-slot="dialog-content"]').last();
  await rekeyDlg.getByRole("textbox", { name: "Model" }).fill("demo-live");
  await rekeyDlg.getByLabel("API key").fill(secret);
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/models") && r.request().method() === "POST" && r.status() === 200),
    rekeyDlg.getByRole("button", { name: "Use for session" }).click(),
  ]);
  await rekeyDlg.getByRole("button", { name: "Close" }).click();
  await lostAlert.waitFor({ state: "detached" });
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle" && [...document.querySelectorAll(".story .said-text")].some((n) => n.textContent === "Replaced after idle"));
  assert.equal(((await page.locator(".story").textContent()) ?? "").includes("(demo)"), false);
  assert.ok(auths.filter((h) => h === `Bearer ${secret}`).length >= 2);
  await waitForIdbText(page, "Replaced after idle");

  // 2. Idle sweep keeping cookie -> Continue button restores from IDB without looping back to idle Continue.
  const idBeforeContinue = page.url().split("#/")[1]!;
  assert.equal(advanceAndSweep(31 * 60_000), 1);
  await lostAlert.waitFor({ state: "visible" });
  await lostAlert.getByRole("button", { name: "Continue" }).click();
  await page.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle", idBeforeContinue);
  await lostAlert.waitFor({ state: "visible" });
  assert.equal(await lostAlert.getByRole("button", { name: "Continue" }).count(), 0);

  // 3. Cookie clear + Adjust callDirect 404 preserves edit target & surfaces model_lost.
  await applyVisitorModelApi(page, mockUrl, secret);
  await lostAlert.waitFor({ state: "hidden" });
  await page.locator(".said-edit").last().click();
  await textarea.fill("Kept across adjust 404");
  const idBeforeAdjust = page.url().split("#/")[1]!;
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const adjustSheet = page.getByRole("dialog", { name: "Adjust this game" });
  await adjustSheet.waitFor({ state: "visible" });
  await context.clearCookies();
  await adjustSheet.getByRole("switch").first().click();
  await page.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle", idBeforeAdjust);
  if (await adjustSheet.isVisible()) {
    await adjustSheet.getByRole("button", { name: "Close" }).click();
    await adjustSheet.waitFor({ state: "detached" });
  }
  await lostAlert.waitFor({ state: "visible" });
  await page.locator(".editing").waitFor({ state: "visible" });
  assert.equal(await textarea.inputValue(), "Kept across adjust 404");

  // 4. Mismatched route conflict guard on rewrite across eviction exits editing mode & preserves draft.
  await applyVisitorModelApi(page, mockUrl, secret);
  await lostAlert.waitFor({ state: "hidden" });
  await page.locator(".editing").getByRole("button", { name: "Cancel" }).click();
  await sendAnswer(page, "Target turn for conflict");
  await waitForIdbText(page, "Target turn for conflict");
  await page.locator(".said-edit").last().click();
  await textarea.fill("Should conflict");
  const idBeforeMismatch = page.url().split("#/")[1]!;
  let injectedRewind = false;
  await page.route("**/start*", async (route) => {
    if (!injectedRewind && route.request().url().includes("/start")) {
      const resp = await route.fetch();
      const restored = ((await resp.json()) as { games: { id: string }[] }).games.find((g) => g.id !== idBeforeMismatch);
      if (restored) {
        injectedRewind = true;
        await page.evaluate(async (gid) => {
          await fetch(`/games/${encodeURIComponent(gid)}/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "kernel@1/undo", input: null, request: "rival-undo" }) });
        }, restored.id);
      }
      return route.fulfill({ response: resp });
    }
    return route.continue();
  });
  assert.ok(advanceAndSweep(31 * 60_000) >= 1 && stats().visitors === 0);
  await form.locator('button[type="submit"]').click();
  await page.locator('.composer-dock [data-slot="alert"]', { hasText: "Something else changed it at the same time" }).waitFor({ state: "visible" });
  assert.equal(await page.locator(".editing").isHidden(), true);
  assert.equal(await textarea.inputValue(), "Should conflict");
  await page.unroute("**/start*");

  // 5. Same-port server restart + transient SSE drop re-displays model_lost -> phone 0 overflow -> intentional send proceeds in demo mode.
  await applyVisitorModelApi(page, mockUrl, secret);
  await sendAnswer(page, "Before server restart");
  await waitForIdbText(page, "Before server restart");
  const idBeforeRestart = page.url().split("#/")[1]!;
  await restart();
  await page.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle", idBeforeRestart);
  await lostAlert.waitFor({ state: "visible" });
  await page.setViewportSize(VIEWPORTS.phone);
  await assertNoOverflow(page, "phone session_model_lost notice");
  await page.setViewportSize(VIEWPORTS.desktop);

  dropConnections();
  await page.locator('.composer-dock [data-slot="alert"]', { hasText: /Connection lost/i }).waitFor({ state: "visible" });
  await lostAlert.waitFor({ state: "visible" });
  await sendAnswer(page, "Continue in demo mode");
  assert.match((await page.locator(".story").textContent()) ?? "", /\(demo\)/);
  // Filter intentional socket-abort error caused by restart()/dropConnections() before assertClean.
  for (let i = errors.length - 1; i >= 0; i--) if (errors[i]!.includes("ERR_INCOMPLETE_CHUNKED_ENCODING")) errors.splice(i, 1);
  await assertClean();
});

test("model-loss races: concurrent /start during /call 404, undo keeping needsModelConfirm, completed /start before rewrite, and explicit Clear key exemption", async (t) => {
  const { server, mockUrl } = await startPublicKeyFixture(t);
  const { page, context, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });

  await applyVisitorModelApi(page, mockUrl, "visitor-secret-race");
  await page.reload({ waitUntil: "domcontentloaded" });
  await startDemoGame(page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await sendAnswer(page, "Inspect the harbor lanterns");
  await page.locator(".story").getByText("Mock prose from demo-live.").first().waitFor({ state: "visible" });
  await waitForIdbText(page, "Inspect the harbor lanterns");

  const form = page.locator('form[data-slot="composer"]');
  const textarea = form.getByRole("textbox");
  const lostAlert = page.locator('[data-slot="alert"]', { hasText: /session model key was cleared/i });

  // 1. Concurrent /start during held /call 404 catches model loss and fires 0 second demo /call.
  await context.clearCookies();
  await textarea.fill("Draft during concurrent start");
  const urlBeforeRace = page.url();
  let callCount = 0; let held404 = false;
  const gate404 = defer(); const waited404 = defer();
  await page.route("**/games/*/call", async (route) => {
    callCount++;
    if (!held404) {
      held404 = true;
      const resp = await route.fetch();
      assert.equal(resp.status(), 404);
      const body = await resp.text();
      waited404.resolve();
      await gate404.promise;
      return route.fulfill({ response: resp, body });
    }
    return route.continue();
  });

  const submitPromise = form.locator('button[type="submit"]').click();
  await waited404.promise;
  const startRefresh = page.waitForResponse((res) => res.url().includes("/start") && res.status() === 200);
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const adjustSheet = page.getByRole("dialog", { name: "Adjust this game" });
  await adjustSheet.waitFor({ state: "visible" });
  await startRefresh;
  await page.keyboard.press("Escape");
  await adjustSheet.waitFor({ state: "detached" });
  await page.waitForTimeout(80);

  gate404.resolve();
  await submitPromise;
  await page.waitForFunction((u) => location.href !== u && document.documentElement.dataset.state === "idle", urlBeforeRace);
  await page.unroute("**/games/*/call");
  await lostAlert.waitFor({ state: "visible" });
  assert.equal(callCount, 1);
  assert.equal(await textarea.inputValue(), "Draft during concurrent start");

  // 2. Pure history navigation (kernel@1/undo) keeps needsModelConfirm & warning active across another eviction.
  const proseBeforeUndo = await page.locator(".story .prose").count();
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Undo" }).click();
  await page.waitForFunction((n) => document.documentElement.dataset.state === "idle" && document.querySelectorAll(".story .prose").length < n, proseBeforeUndo);
  await lostAlert.waitFor({ state: "visible" });
  await page.waitForTimeout(200);

  const urlAfterUndo = page.url();
  await context.clearCookies();
  await textarea.fill("Draft after undo eviction");
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction((u) => location.href !== u && document.documentElement.dataset.state === "idle", urlAfterUndo);
  await lostAlert.waitFor({ state: "visible" });
  assert.equal(await textarea.inputValue(), "Draft after undo eviction");
  assert.equal(await page.locator(".story .said-text", { hasText: "Draft after undo eviction" }).count(), 0);

  // 3. Completed /start before rewrite latches modelLost & blocks demo rewrite; explicit Clear key triggers 0 warning.
  await applyVisitorModelApi(page, mockUrl, "visitor-secret-early");
  await lostAlert.waitFor({ state: "hidden" });
  await sendAnswer(page, "Original pier turn 2");
  await waitForIdbText(page, "Original pier turn 2");

  await context.clearCookies();
  const startDone = page.waitForResponse((res) => res.url().includes("/start") && res.status() === 200);
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  await adjustSheet.waitFor({ state: "visible" });
  await startDone;
  await page.keyboard.press("Escape");
  await adjustSheet.waitFor({ state: "detached" });
  await lostAlert.waitFor({ state: "visible" });

  const urlBeforeRewrite = page.url();
  await page.locator(".story .said-edit").last().click();
  await textarea.fill("Replacement after completed start");
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction((u) => location.href !== u && document.documentElement.dataset.state === "idle", urlBeforeRewrite);
  await lostAlert.waitFor({ state: "visible" });
  await page.locator(".editing").waitFor({ state: "visible" });
  assert.equal(await textarea.inputValue(), "Replacement after completed start");
  assert.equal(await page.locator(".story", { hasText: "(demo)" }).count(), 0);

  await applyVisitorModelApi(page, mockUrl, "visitor-secret-early");
  await lostAlert.waitFor({ state: "hidden" });
  await page.locator(".editing").getByRole("button", { name: "Cancel" }).click();
  const settingsDlg = await openGlobalSettings(page, "Models");
  await settingsDlg.getByRole("button", { name: "Clear key" }).click();
  await settingsDlg.getByRole("button", { name: "Clear key" }).waitFor({ state: "detached" });
  await settingsDlg.getByRole("button", { name: "Close" }).click();
  assert.equal(await lostAlert.count(), 0);
  await sendAnswer(page, "Explicit demo turn");
  assert.equal(await lostAlert.count(), 0);
  await assertClean();
});
