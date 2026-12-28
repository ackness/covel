import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, describe, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGlobalSettings,
  sendAnswer,
  startDemoGame,
  startMockAiServer,
  waitUntil,
  type DemoServer,
} from "./harness.ts";

describe("public-models", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

const defer = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
const RESTART_NET_ERROR = /Failed to load resource: net::ERR_(?:INCOMPLETE_CHUNKED_ENCODING|CONNECTION_RESET|CONNECTION_REFUSED|CONNECTION_CLOSED|EMPTY_RESPONSE)/;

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
  let buildCommit = "c1e2867d9abcdef1234567890abcdef123456789";
  let visitors = await createPublicVisitors({ allowedModels: [mock.baseUrl], allowLoopback: true, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5, publicBuild: { commit: buildCommit } });
  let web = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(web, "listening");
  t.after(() => new Promise<void>((done) => { web.closeAllConnections(); web.close(() => done()); }));
  const port = (web.address() as AddressInfo).port;
  const server: DemoServer = { url: `http://127.0.0.1:${port}`, port, dir: "", gamesPath: "", modelsPath: "", packsDir: "", stop: async () => {} };
  const advanceAndSweep = (ms: number) => { clock += ms; return visitors.sweep(); };
  const restart = async (nextAllowed: string[] = [mock.baseUrl], nextCommit = buildCommit) => {
    buildCommit = nextCommit;
    const nextVisitors = await createPublicVisitors({ allowedModels: nextAllowed, allowLoopback: true, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5, publicBuild: { commit: buildCommit } });
    const nextWeb = createWeb({ public: nextVisitors });
    await new Promise<void>((res, rej) => { web.close((err) => (err ? rej(err) : res())); web.closeAllConnections(); });
    visitors = nextVisitors;
    web = nextWeb.listen(port, "127.0.0.1");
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
          const list = await new Promise<Array<{ id?: string; deleted?: boolean; save?: unknown }>>((res, rej) => {
            const q = db.transaction("saves", "readonly").objectStore("saves").getAll();
            q.onsuccess = () => res(q.result as Array<{ id?: string; deleted?: boolean; save?: unknown }>); q.onerror = () => rej(q.error);
          });
          return list.some((r) => !r.deleted && (r.id === text || JSON.stringify(r.save ?? "").includes(text)));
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

test("public mode visitor A/B isolation, browser-local key UI (test/apply/subpath/no-export-leak/clear), and phone zh-CN", async (t) => {
  const { server, mockUrl, auths } = await startPublicKeyFixture(t);
  const secret = "browser-visitor-token-555555";

  const a = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  assert.equal(await a.page.locator('[data-slot="model-guide"]').count(), 0);
  // Global dismissible public deployment notice shows exact commit link on GitHub, persists dismissal, and reappears on new deploy.
  const pubNotice = a.page.locator('[data-slot="public-notice"]');
  await pubNotice.waitFor({ state: "visible" });
  const commitLink = pubNotice.locator('[data-slot="public-notice-commit"]');
  assert.equal(await commitLink.getAttribute("href"), "https://github.com/ackness/covel/tree/c1e2867d9abcdef1234567890abcdef123456789");
  assert.match((await commitLink.textContent()) ?? "", /c1e2867/);
  await pubNotice.locator('[data-slot="public-notice-dismiss"]').click();
  await pubNotice.waitFor({ state: "detached" });
  await a.page.reload({ waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await pubNotice.count(), 0, "Dismissed public notice stays hidden on same commit");

  const dialog = await openGlobalSettings(a.page, "Models");
  await dialog.getByText(/Saved in this browser only, held strictly in server memory/i).waitFor({ state: "visible" });
  assert.equal(await dialog.getByRole("button", { name: "Save", exact: true }).count(), 0);
  assert.equal(((await dialog.getByRole("combobox", { name: "API address" }).textContent()) ?? "").trim(), mockUrl);

  await dialog.getByRole("textbox", { name: "Model" }).fill("demo-live");
  await dialog.getByLabel("API key").fill(secret);
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await dialog.getByText("Connected", { exact: true }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Save in browser" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /saved locally in this browser/i }).last().waitFor({ state: "visible" });
  assert.equal(await dialog.getByLabel("API key").inputValue(), "");
  await dialog.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });
  await assertNoOverflow(a.page, "public desktop browser-local key settings");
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
  const storageCheck = await a.page.evaluate(() => ({
    stored: localStorage.getItem("covel:publicModel"),
    session: JSON.stringify({ ...sessionStorage }),
  }));
  assert.equal(JSON.parse(storageCheck.stored ?? "{}").apiKey, secret);
  assert.equal(storageCheck.session.includes(secret), false);

  // Active allowlisted subpath URL saved via API (not in browser localStorage) shows session-only hint and warns honestly on blank-key save.
  const subpathUrl = `${mockUrl}/team`;
  await applyVisitorModelApi(a.page, subpathUrl, secret);
  await a.page.reload({ waitUntil: "domcontentloaded" });
  const subDialog = await openGlobalSettings(a.page, "Models");
  assert.equal(((await subDialog.getByRole("combobox", { name: "API address" }).textContent()) ?? "").trim(), subpathUrl);
  assert.match((await subDialog.getByLabel("API key").getAttribute("placeholder")) ?? "", /this session only/i);
  await subDialog.getByRole("textbox", { name: "Model" }).fill("demo-sub-2");
  await subDialog.getByRole("button", { name: "Save in browser" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /not saved in browser storage/i }).last().waitFor({ state: "visible" });
  // Re-entering key persists it locally in browser storage; simulated quota error warns honestly and evicts stale key.
  await subDialog.getByLabel("API key").fill(secret);
  await subDialog.getByRole("button", { name: "Save in browser" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /saved locally in this browser/i }).last().waitFor({ state: "visible" });
  // Dual storage failure (both setItem & removeItem throw): warns stale key, switches hint to session-only, never reuses stale key on blank-key save, keeps Clear key visible.
  await subDialog.getByLabel("API key").fill(secret);
  await Promise.all([
    a.page.waitForResponse((r) => r.url().endsWith("/models") && r.request().method() === "POST"),
    subDialog.getByRole("button", { name: "Save in browser" }).click(),
  ]);
  await a.page.waitForFunction((k) => JSON.parse(localStorage.getItem("covel:publicModel") ?? "{}").apiKey === k, secret);
  await a.page.evaluate(() => {
    const w = window as unknown as { __origSet?: typeof Storage.prototype.setItem; __origRm?: typeof Storage.prototype.removeItem };
    w.__origSet = Storage.prototype.setItem;
    w.__origRm = Storage.prototype.removeItem;
    Storage.prototype.setItem = function (k: string, v: string) { if (k === "covel:publicModel") throw new DOMException("quota", "QuotaExceededError"); return w.__origSet!.call(this, k, v); };
    Storage.prototype.removeItem = function (k: string) { if (k === "covel:publicModel") throw new DOMException("blocked", "SecurityError"); return w.__origRm!.call(this, k); };
  });
  await subDialog.getByRole("textbox", { name: "Model" }).fill("demo-sub-dual");
  await subDialog.getByLabel("API key").fill("sk-dual-live-key-888");
  await Promise.all([
    a.page.waitForResponse((r) => r.url().endsWith("/models") && r.request().method() === "POST"),
    subDialog.getByRole("button", { name: "Save in browser" }).click(),
  ]);
  await a.page.locator('[data-slot="toast"]', { hasText: /could not remove the previous browser key/i }).last().waitFor({ state: "visible" });
  assert.match((await subDialog.getByLabel("API key").getAttribute("placeholder")) ?? "", /this session only/i);
  await subDialog.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });
  const blankBodyPromise = a.page.waitForRequest((r) => r.url().endsWith("/models") && r.method() === "POST").then((r) => r.postData() ?? "");
  await subDialog.getByRole("textbox", { name: "Model" }).fill("demo-sub-dual-2");
  await subDialog.getByRole("button", { name: "Save in browser" }).click();
  assert.equal((await blankBodyPromise).includes(secret), false, "blank-key save after dual storage failure must never reuse stale local key");
  await a.page.evaluate(() => {
    const w = window as unknown as { __origSet?: typeof Storage.prototype.setItem; __origRm?: typeof Storage.prototype.removeItem };
    if (w.__origSet) Storage.prototype.setItem = w.__origSet;
    if (w.__origRm) Storage.prototype.removeItem = w.__origRm;
  });

  // Visitor B (phone zh-CN): zero games & zero key from Visitor A; global public notice + world-tailored ZH demo prose work with 0 overflow.
  const b = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await b.page.locator('[data-slot="public-notice"]').waitFor({ state: "visible" });
  assert.equal(await b.page.locator('[data-slot="saves-list"] [data-game-id]').count(), 0);
  assert.equal(await b.page.evaluate(() => localStorage.getItem("covel:publicModel")), null);
  await b.page.getByRole("button", { name: "\u5f00\u59cb" }).click();
  await b.page.locator(".game").waitFor({ state: "visible" });
  await b.page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  assert.match((await b.page.locator(".story").textContent()) ?? "", /\u5f00\u6e90/);
  assert.equal(((await b.page.locator(".story").textContent()) ?? "").includes("(demo)"), false);
  await assertNoOverflow(b.page, "phone zh-CN public notice + tailored demo prose");
  assert.notEqual(b.page.url().split("#/")[1], gameA);
  await b.page.goto(server.url, { waitUntil: "domcontentloaded" });
  const dialogB = await openGlobalSettings(b.page, "\u6a21\u578b");
  await dialogB.getByText(/\u4fdd\u5b58\u5728\u5f53\u524d\u6d4f\u89c8\u5668/).waitFor({ state: "visible" });
  assert.equal(await dialogB.getByRole("button", { name: "\u4fdd\u5b58", exact: true }).count(), 0);
  assert.equal(await dialogB.getByRole("button", { name: "\u6e05\u9664\u5bc6\u94a5" }).isVisible(), false);
  await dialogB.getByRole("textbox", { name: "\u6a21\u578b" }).fill("demo-zh");
  await dialogB.getByLabel("\u5bc6\u94a5").fill("zh-ephemeral-token-123456");
  await dialogB.getByRole("button", { name: "\u4fdd\u5b58\u5230\u6d4f\u89c8\u5668" }).click();
  await b.page.locator('[data-slot="toast"]', { hasText: /\u6a21\u578b\u5df2\u542f\u7528/ }).last().waitFor({ state: "visible" });
  await assertNoOverflow(b.page, "phone zh-CN public browser-local model key");
  // Simulate removeItem failure on clear: server key clears, warning toast appears, and clearFailed blocks auto-restore.
  await b.page.evaluate(() => {
    const w = window as unknown as { __origRemoveItem?: typeof Storage.prototype.removeItem };
    w.__origRemoveItem = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (k: string) {
      if (k === "covel:publicModel") throw new DOMException("blocked", "SecurityError");
      return w.__origRemoveItem!.call(this, k);
    };
  });
  await dialogB.getByRole("button", { name: "\u6e05\u9664\u5bc6\u94a5" }).click();
  await b.page.locator('[data-slot="toast"]', { hasText: /\u65e0\u6cd5\u6e05\u7406\u6d4f\u89c8\u5668\u672c\u5730\u5b58\u50a8/ }).last().waitFor({ state: "visible" });
  await b.page.evaluate(() => {
    const w = window as unknown as { __origRemoveItem?: typeof Storage.prototype.removeItem };
    if (w.__origRemoveItem) Storage.prototype.removeItem = w.__origRemoveItem;
  });
  await dialogB.getByRole("button", { name: "\u6e05\u9664\u5bc6\u94a5" }).click();
  await dialogB.getByRole("button", { name: "\u6e05\u9664\u5bc6\u94a5" }).waitFor({ state: "detached" });
  assert.equal(await b.page.evaluate(() => localStorage.getItem("covel:publicModel")), null);
  await dialogB.getByRole("button", { name: "\u5173\u95ed" }).click();

  await subDialog.getByRole("button", { name: "Clear key" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Browser model key cleared/i }).last().waitFor({ state: "visible" });
  assert.equal(await a.page.evaluate(() => localStorage.getItem("covel:publicModel")), null);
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
  const lostAlert = page.locator('.composer-dock [data-slot="alert"]', { hasText: /Could not restore your model configuration/i });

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
    rekeyDlg.getByRole("button", { name: "Save in browser" }).click(),
  ]);
  await rekeyDlg.getByRole("button", { name: "Close" }).click();
  // Remove browser-local key so sub-tests 2-5 below keep exercising the fail-closed model_lost path.
  await page.evaluate(() => localStorage.removeItem("covel:publicModel"));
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
  await adjustSheet.locator('[id^="game-plugin-"]').first().click();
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
  assert.match((await page.locator(".story").textContent()) ?? "", /preview mode.*open source/is);
  // Filter intentional socket-teardown/rebind errors caused by restart()/dropConnections() before assertClean.
  for (let i = errors.length - 1; i >= 0; i--) if (RESTART_NET_ERROR.test(errors[i]!)) errors.splice(i, 1);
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
  const lostAlert = page.locator('[data-slot="alert"]', { hasText: /Could not restore your model configuration/i });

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
  assert.equal(await page.locator(".story .said-text", { hasText: "Replacement after completed start" }).count(), 0);
  assert.equal(await page.locator(".story", { hasText: /Public preview mode/i }).count(), 0);

  // Explicit Clear key while in-game model_lost warning is visible clears both the alert and needsModelConfirm immediately.
  await page.evaluate((url) => localStorage.setItem("covel:publicModel", JSON.stringify({ type: "openai-compatible", url, model: "demo-live", apiKey: "stale-key-123" })), mockUrl);
  const clearInGameDlg = await openGlobalSettings(page, "Models");
  await clearInGameDlg.getByRole("button", { name: "Clear key" }).click();
  await clearInGameDlg.getByRole("button", { name: "Clear key" }).waitFor({ state: "detached" });
  await lostAlert.waitFor({ state: "hidden" });
  // Re-save a key via UI, clear it explicitly while idle, and confirm subsequent demo turn triggers 0 model_lost warning.
  await clearInGameDlg.getByRole("textbox", { name: "Model" }).fill("demo-live");
  await clearInGameDlg.getByLabel("API key").fill("visitor-secret-early");
  await clearInGameDlg.getByRole("button", { name: "Save in browser" }).click();
  await clearInGameDlg.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });
  await clearInGameDlg.getByRole("button", { name: "Clear key" }).click();
  await clearInGameDlg.getByRole("button", { name: "Clear key" }).waitFor({ state: "detached" });
  await clearInGameDlg.getByRole("button", { name: "Close" }).click();
  await page.locator(".editing").getByRole("button", { name: "Cancel" }).click();
  assert.equal(await lostAlert.count(), 0);
  await sendAnswer(page, "Explicit demo turn");
  assert.equal(await lostAlert.count(), 0);
  await assertClean();
});

test("public server restarts preserve browser-local API key, saves (rename/fork/delete/theme), settings, multi-tab sync, visitor isolation, and fail closed on allowlist change", async (t) => {
  const { readFileSync } = await import("node:fs");
  const { server, auths, stats, restart } = await startPublicKeyFixture(t);
  const secretA = "visitor-a-local-browser-key-999111";
  const secretB = "visitor-b-local-browser-key-888222";

  const a = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  const lostAlert = a.page.locator('.composer-dock [data-slot="alert"]', { hasText: /Could not restore your model configuration/i });

  // 1. Visitor A saves API key, preferences, settings backup & export (verify zero key leakage into export/backup).
  const dlgA = await openGlobalSettings(a.page, "Models");
  await dlgA.getByRole("textbox", { name: "Model" }).fill("demo-a");
  await dlgA.getByLabel("API key").fill(secretA);
  await dlgA.getByRole("button", { name: "Save in browser" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /saved locally in this browser/i }).last().waitFor({ state: "visible" });
  await dlgA.getByRole("button", { name: "Close" }).click();
  await dlgA.waitFor({ state: "hidden" });

  await a.page.evaluate(() => {
    localStorage.setItem("theme", "lantern-chronicle");
    localStorage.setItem("mode", "light");
    localStorage.setItem("readingWidth", "wide");
    localStorage.setItem("pluginDefaults", JSON.stringify({ "official.narrator": { length: "short" } }));
  });
  await a.page.reload({ waitUntil: "domcontentloaded" });
  await a.page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle" && document.documentElement.dataset.mode === "light");

  const dataDlg = await openGlobalSettings(a.page, "Data");
  const [exportDl] = await Promise.all([a.page.waitForEvent("download"), dataDlg.getByRole("button", { name: "Export" }).click()]);
  const exportedJson = readFileSync((await exportDl.path())!, "utf8");
  assert.equal(exportedJson.includes(secretA), false, "Settings export must never contain browser-local API key");
  await dataDlg.getByRole("button", { name: "Back up now" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: "Local backup updated" }).waitFor({ state: "visible" });
  assert.equal((await a.page.evaluate(() => localStorage.getItem("settingsBackup") ?? "")).includes(secretA), false, "Settings backup must never contain API key");
  await dataDlg.getByRole("button", { name: "Close" }).click();

  // 2. Visitor A creates Game 1 (rename + game-scoped theme), forks Game 2, creates & deletes Game 3.
  await startDemoGame(a.page, { world: "Mistport: Quiet Fog", intro: "I am Rowan" });
  await sendAnswer(a.page, "Survey the misty pier");
  await a.page.locator(".story").getByText("Mock prose from demo-a.").first().waitFor({ state: "visible" });
  await waitForIdbText(a.page, "Survey the misty pier");
  const game1Id = decodeURIComponent(a.page.url().split("#/")[1]!);
  await a.page.evaluate((gid) => { localStorage.setItem(`appearanceGame:${gid}`, JSON.stringify({ theme: "ink-mist" })); }, game1Id);

  // Rename Game 1 via Game Settings (SavesPanel), download its .json (must never leak secretA), fork Game 2, and create+delete Game 3.
  await a.page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const adjSheet = a.page.getByRole("dialog", { name: "Adjust this game" });
  await adjSheet.waitFor({ state: "visible" });
  await adjSheet.getByRole("button", { name: "Rename" }).click();
  await adjSheet.getByLabel("Save name").fill("Harbor Mystery");
  await adjSheet.locator('form button[type="submit"]', { hasText: "Save" }).click();
  await adjSheet.getByText("Harbor Mystery").waitFor({ state: "visible" });
  const [saveDl] = await Promise.all([a.page.waitForEvent("download"), adjSheet.getByRole("link", { name: "Download" }).click()]);
  assert.equal(readFileSync((await saveDl.path())!, "utf8").includes(secretA), false, "Downloaded save must never contain API key");
  await adjSheet.getByRole("button", { name: "Close" }).click();
  await adjSheet.waitFor({ state: "detached" });

  await a.page.reload({ waitUntil: "domcontentloaded" });
  await a.page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist" && document.documentElement.dataset.state === "idle");
  await a.page.locator('.game header [data-slot="dropdown-menu-trigger"]').last().click();
  await a.page.locator('[data-slot="fork-save-item"]').click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Forked/i }).last().waitFor({ state: "visible" });
  await a.page.waitForFunction(
    (prev: string) => location.hash.startsWith("#/") && decodeURIComponent(location.hash.slice(2)) !== prev && document.documentElement.dataset.state === "idle",
    game1Id,
  );
  const game2Id = decodeURIComponent(a.page.url().split("#/")[1]!);
  assert.notEqual(game2Id, game1Id);
  await waitForIdbText(a.page, game2Id);

  await a.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Haruka Academy" }).click();
  await a.page.getByRole("button", { name: "Begin" }).click();
  await a.page.waitForFunction(() => location.hash.startsWith("#/haruka-academy-") && document.documentElement.dataset.state === "idle");
  await waitForIdbText(a.page, "Mock prose from demo-a.");
  await a.page.locator('.game header [data-slot="dropdown-menu-trigger"]').last().click();
  await a.page.getByRole("menuitem", { name: "Delete" }).click();
  await a.page.locator('[data-slot="confirm-dialog"]').getByRole("button", { name: "Delete" }).click();
  await a.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });

  // Visitor B (separate browser context): isolated saves & own browser-local API key.
  const b = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  assert.equal(await b.page.locator('[data-slot="saves-list"] [data-game-id]').count(), 0);
  const dlgB = await openGlobalSettings(b.page, "Models");
  await dlgB.getByRole("textbox", { name: "Model" }).fill("demo-b");
  await dlgB.getByLabel("API key").fill(secretB);
  await dlgB.getByRole("button", { name: "Save in browser" }).click();
  await b.page.locator('[data-slot="toast"]', { hasText: /saved locally in this browser/i }).last().waitFor({ state: "visible" });
  await dlgB.getByRole("button", { name: "Close" }).click();
  await startDemoGame(b.page, { world: "Mistport: Quiet Fog", intro: "I am Visitor B" });
  await sendAnswer(b.page, "Visitor B turn 1");
  await b.page.locator(".story").getByText("Mock prose from demo-b.").first().waitFor({ state: "visible" });
  await waitForIdbText(b.page, "Visitor B turn 1");

  // Reopen Game 1 for Visitor A so it is live when Restart #1 happens.
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await a.page.locator(`[data-slot="save-row"][data-game-id="${game1Id}"]`).getByRole("button", { name: "Continue" }).click();
  await a.page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist" && document.documentElement.dataset.state === "idle");

  // 3. RESTART #1 (mid-game): Game 1, title, game-scoped theme, AND API key auto-restore silently with 0 demo fallback!
  const beforeR1Auths = auths.filter((h) => h === `Bearer ${secretA}`).length;
  const idBeforeR1 = a.page.url().split("#/")[1]!;
  await restart();
  await a.page.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle", idBeforeR1);
  assert.equal(await lostAlert.count(), 0, "Browser-saved API key must auto-restore with zero model_lost warning");
  assert.equal(await a.page.evaluate(() => document.documentElement.dataset.theme), "ink-mist", "Game-scoped theme must migrate to remapped ID");
  assert.equal((await a.page.locator(".game header h1").textContent())?.trim(), "Mistport: Quiet Fog");
  await sendAnswer(a.page, "After restart 1");
  await a.page.waitForFunction(() => document.documentElement.dataset.state === "idle" && [...document.querySelectorAll(".story .said-text")].some((n) => n.textContent === "After restart 1"));
  assert.match((await a.page.locator(".story .prose").last().textContent()) ?? "", /Mock prose from demo-a\./);
  assert.ok(auths.filter((h) => h === `Bearer ${secretA}`).length > beforeR1Auths, "Turn after restart must use Visitor A's real API key");
  await waitForIdbText(a.page, "After restart 1");

  // 4. Reload Home after Restart #1: verify preferences, active model test with blank key, surviving saves, & deleted tombstone.
  await a.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await a.page.locator('[data-slot="no-model-banner"]').isVisible(), false);
  assert.equal(await a.page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    mode: document.documentElement.dataset.mode,
    width: document.documentElement.dataset.width,
  })).then((v) => JSON.stringify(v)), JSON.stringify({ theme: "lantern-chronicle", mode: "light", width: "wide" }));
  await a.page.locator('[data-slot="saves-list"] [data-slot="fork-lineage"]').waitFor({ state: "visible" });
  assert.equal(await a.page.locator('[data-slot="saves-list"] [data-game-id]').count(), 2, "Game 1 + forked Game 2 survive restart");
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Haruka Academy" }).click();
  assert.equal(await a.page.locator('[data-slot="saves-list"] [data-game-id]').count(), 0, "Deleted Game 3 stays deleted after restart");

  const checkModelDlg = await openGlobalSettings(a.page, "Models");
  assert.equal(await checkModelDlg.getByRole("textbox", { name: "Model" }).inputValue(), "demo-a");
  await checkModelDlg.getByRole("button", { name: "Test connection" }).click();
  await checkModelDlg.getByText("Connected", { exact: true }).waitFor({ state: "visible" });
  await checkModelDlg.getByRole("button", { name: "Close" }).click();

  // 5. RESTART #2 while sitting on Home -> immediately click Begin without reloading -> Turn 0 uses real model!
  const beforeR2Auths = auths.filter((h) => h === `Bearer ${secretA}`).length;
  await restart();
  await a.page.getByRole("button", { name: "Begin" }).click();
  await a.page.waitForFunction(() => location.hash.startsWith("#/haruka-academy-") && document.documentElement.dataset.state === "idle");
  assert.match((await a.page.locator(".story .prose").last().textContent()) ?? "", /Mock prose from demo-a\./);
  assert.ok(auths.filter((h) => h === `Bearer ${secretA}`).length > beforeR2Auths);
  await waitForIdbText(a.page, "Mock prose from demo-a.");

  // 6. RESTART #3 with two concurrent tabs in Visitor A's context + live Visitor B tab -> 2 sessions total (never 3).
  const tabA2 = await a.context.newPage();
  await tabA2.goto(a.page.url(), { waitUntil: "domcontentloaded" });
  await tabA2.waitForFunction(() => document.documentElement.dataset.state === "idle");
  const idBeforeR3 = a.page.url().split("#/")[1]!;
  const bIdBeforeR3 = b.page.url().split("#/")[1]!;
  await restart();
  await Promise.all([
    a.page.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle", idBeforeR3),
    tabA2.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle", idBeforeR3),
    b.page.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle", bIdBeforeR3),
  ]);
  assert.equal(tabA2.url(), a.page.url(), "Both concurrent tabs must converge on the same remapped save ID");
  assert.equal(stats().visitors, 2, "Visitor A's 2 concurrent tabs share 1 session + Visitor B has 1 isolated session (never 3)");
  await tabA2.close();

  // 7. Visitor B recovers after all 3 restarts with ONLY Visitor B's save and Visitor B's API key!
  const beforeBAuths = auths.filter((h) => h === `Bearer ${secretB}`).length;
  await b.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await b.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await b.page.locator('[data-slot="no-model-banner"]').isVisible(), false);
  assert.equal(await b.page.locator('[data-slot="saves-list"] [data-game-id]').count(), 1, "Visitor B sees only their own save");
  await b.page.getByRole("button", { name: "Continue latest" }).click();
  await b.page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  await sendAnswer(b.page, "Visitor B turn 2 after restarts");
  await b.page.waitForFunction(() => document.documentElement.dataset.state === "idle" && [...document.querySelectorAll(".story .said-text")].some((n) => n.textContent === "Visitor B turn 2 after restarts"));
  assert.match((await b.page.locator(".story .prose").last().textContent()) ?? "", /Mock prose from demo-b\./);
  assert.ok(auths.filter((h) => h === `Bearer ${secretB}`).length > beforeBAuths, "Visitor B must use Visitor B's own key");

  // 8. Fail-closed when allowlist excludes stored URL or is emptied -> Home Clear key recovers & multi-tab clear syncs cleanly (even without Web Locks).
  await restart([]);
  await a.page.goto(server.url, { waitUntil: "domcontentloaded" });
  const aBanner = a.page.locator('[data-slot="no-model-banner"]');
  await aBanner.getByText(/Could not restore your model configuration/i).waitFor({ state: "visible" });
  assert.equal(await aBanner.getByRole("button", { name: "Set up models" }).count(), 0, "empty allowlist hides Set up models");
  await aBanner.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await a.page.locator('[data-slot="saves-list"]').getByText("Harbor Mystery").first().waitFor({ state: "visible" });
  // Clicking New game while modelLost is already displayed proceeds cleanly into demo-only mode without looping.
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Haruka Academy" }).click();
  await a.page.getByRole("button", { name: "New game" }).click();
  await a.page.waitForFunction(() => location.hash.startsWith("#/haruka-academy-") && document.documentElement.dataset.state === "idle");
  assert.match((await a.page.locator(".story").textContent()) ?? "", /Custom model keys are disabled/i);

  // Restore allowlist, verify auto-recovery, then verify two-tab Clear key sync (with Web Locks disabled on Tab A) + commit notice reappearing on new deploy.
  await restart();
  await a.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await a.page.locator('[data-slot="no-model-banner"]').isVisible(), false, "Stored key auto-recovers once allowlist permits it again");
  // Public Studio route must show NotFound/Not allowed without booting GameSession.
  await a.page.evaluate(() => { location.hash = "#/studio/blocked-demo"; });
  await a.page.locator('[data-slot="not-found-view"]').waitFor({ state: "visible" });
  await a.page.locator('[data-slot="not-found-home"]').click();
  await a.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });

  const tabClear = await a.context.newPage();
  await tabClear.goto(server.url, { waitUntil: "domcontentloaded" });
  await tabClear.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await tabClear.locator('[data-slot="no-model-banner"]').isVisible(), false);

  // Delayed cross-tab rehydrate vs Clear (Web Locks disabled on both tabs) + failed removeItem broadcast suppressing auto-restore on Tab B.
  await restart();
  let releaseDelayedRehydrate!: () => void;
  let rehydrateHit!: () => void;
  const rehydrateSeen = new Promise<void>((r) => { rehydrateHit = r; });
  const rehydrateGate = new Promise<void>((r) => { releaseDelayedRehydrate = r; });
  await tabClear.addInitScript(() => { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); });
  await tabClear.route("**/models", async (route) => {
    if (route.request().method() === "POST" && !(route.request().postData() ?? "").includes('"clear":true')) {
      rehydrateHit();
      await rehydrateGate;
    }
    await route.continue();
  });
  const tabReload = tabClear.reload({ waitUntil: "domcontentloaded" });
  await rehydrateSeen;
  await a.page.evaluate(() => { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); });
  const clearDlg = await openGlobalSettings(a.page, "Models");
  await clearDlg.getByRole("button", { name: "Clear key" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Browser model key cleared/i }).last().waitFor({ state: "visible" });
  await clearDlg.getByRole("button", { name: "Close" }).click();
  releaseDelayedRehydrate();
  await tabReload;
  await tabClear.unroute("**/models");
  await tabClear.locator('[data-slot="no-model-banner"]').waitFor({ state: "visible" });
  assert.equal(await a.page.evaluate(() => fetch("/start").then((r) => r.json()).then((d) => d.hasModel)), false, "delayed rehydrate must never resurrect cleared key");
  await tabClear.close();
  await a.page.locator('[data-slot="public-notice-dismiss"]').click();
  await a.page.locator('[data-slot="public-notice"]').waitFor({ state: "detached" });
  await restart(undefined, "9999999d9abcdef1234567890abcdef123456789");
  await a.page.reload({ waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="no-model-banner"]').waitFor({ state: "visible" });
  await a.page.locator('[data-slot="public-notice-commit"]', { hasText: "9999999" }).waitFor({ state: "visible" });
  assert.equal(await a.page.evaluate(() => localStorage.getItem("covel:publicModel")), null);

  for (const s of [a, b]) {
    for (let i = s.errors.length - 1; i >= 0; i--) if (RESTART_NET_ERROR.test(s.errors[i]!)) s.errors.splice(i, 1);
    await s.assertClean();
  }
});
});
