import assert from "node:assert/strict";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import { cleanup, closeHttp } from "../cleanup.ts";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertAllImagesLoaded,
  assertNoOverflow,
  launchBrowser,
  openApp,
  openGlobalSettings,
  readIdbSaves,
  selectRadixOption,
  sendAnswer,
  startDemoGame,
  startMockAiServer,
  waitForRestore,
  waitUntil,
  type DemoServer,
} from "./harness.ts";

describe("public-models", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

const RESTART_NET_ERROR = /Failed to load resource: net::ERR_(?:INCOMPLETE_CHUNKED_ENCODING|CONNECTION_RESET|CONNECTION_REFUSED|CONNECTION_CLOSED|EMPTY_RESPONSE)/;

async function startPublicKeyFixture(t: TestContext) {
  let listRequests = 0;
  const mock = await startMockAiServer(t, {
    onRequest(req, body, res) {
      if (req.headers.origin) {
        res.setHeader("access-control-allow-origin", req.headers.origin);
        res.setHeader("access-control-allow-headers", "authorization,content-type");
        if (req.method === "OPTIONS") { res.writeHead(204).end(); return true; }
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        listRequests++;
        const data = listRequests === 1 ? [{ id: "previous" }] : [...Array.from({ length: 14 }, (_, i) => ({ id: "model-" + i })), { id: "local-chat" }];
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
        return true;
      }
      const model = typeof body.model === "string" ? body.model : "m";
      if (!body.stream && model === "local-chat") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], padding: "x".repeat(640 * 1024) }));
        return true;
      }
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
  const attachRestartGuard = (srv: ReturnType<typeof createWeb>) => {
    const inFlight = new Set<ServerResponse>();
    const waiters = new Set<() => void>();
    srv.on("request", (req, res) => {
      // Force Connection: close so Chromium never reuses a keep-alive socket attached to a retiring server after same-port restart.
      res.setHeader("connection", "close");
      if (req.url?.includes("/events")) return;
      inFlight.add(res);
      const done = () => {
        if (!inFlight.delete(res) || inFlight.size > 0) return;
        for (const fn of waiters) fn();
        waiters.clear();
      };
      res.once("finish", done);
      res.once("close", done);
    });
    const drainFinite = async () => {
      if (inFlight.size === 0) return;
      await Promise.race([
        new Promise<void>((res) => waiters.add(res)),
        new Promise<void>((res) => setTimeout(res, 2000).unref()),
      ]);
    };
    return { drainFinite };
  };
  let visitors = await createPublicVisitors({ allowedModels: [mock.baseUrl], allowLoopback: true, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5, publicBuild: { commit: buildCommit } });
  let web = createWeb({ public: visitors });
  let guard = attachRestartGuard(web);
  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  cleanup(t).add(async () => {
    await closeHttp(web);
    visitors.disposeAll();
  });
  const port = (web.address() as AddressInfo).port;
  const server: DemoServer = { url: `http://127.0.0.1:${port}`, port, dir: "", gamesPath: "", modelsPath: "", packsDir: "", stop: async () => {} };
  const advanceAndSweep = (ms: number) => { clock += ms; return visitors.sweep(); };
  const restart = async (nextAllowed: string[] = [mock.baseUrl], nextCommit = buildCommit) => {
    buildCommit = nextCommit;
    const nextVisitors = await createPublicVisitors({ allowedModels: nextAllowed, allowLoopback: true, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5, publicBuild: { commit: buildCommit } });
    const nextWeb = createWeb({ public: nextVisitors });
    const nextGuard = attachRestartGuard(nextWeb);
    // Let outstanding finite responses (fonts, assets, JSON) finish, then close all retiring connections before rebinding the port.
    await guard.drainFinite();
    const retiring = web;
    const prevVisitors = visitors;
    let closedDone = false;
    const closed = new Promise<void>((res, rej) => retiring.close((err) => { closedDone = true; err ? rej(err) : res(); }));
    await Promise.race([closed, new Promise<void>((res) => setTimeout(res, 250).unref())]);
    if (!closedDone) retiring.closeAllConnections();
    await closed;
    prevVisitors.disposeAll();
    visitors = nextVisitors;
    web = nextWeb.listen(port, "127.0.0.1");
    guard = nextGuard;
    await once(web, "listening");
  };
  return { server, mockUrl: mock.baseUrl, auths: mock.auths, stats: () => visitors.stats(), advanceAndSweep, restart, dropConnections: () => web.closeAllConnections() };
}

async function restartLive(restart: () => Promise<void>, ...pages: Page[]) {
  const games = pages.map((page) => ({ page, id: page.url().split("#/")[1]! }));
  await Promise.all(pages.map(async (page) => {
    await page.evaluate(async () => {
      await document.fonts?.ready;
    }).catch(() => {});
    await page.waitForFunction(() =>
      [...document.querySelectorAll("img")].filter((img) => img.offsetParent !== null).every((img) => img.complete),
    ).catch(() => {});
  }));
  await restart();
  await Promise.all(games.map(({ page, id }) => waitForRestore(page, id)));
}

async function waitForIdbText(page: Page, needle?: string): Promise<void> {
  const id = decodeURIComponent(page.url().split("#/")[1]!);
  await waitUntil(async () => (await readIdbSaves(page)).some((row) =>
    row.id === id && (!needle || JSON.stringify(row.save ?? "").includes(needle))), 15_000, "IDB(" + id + ")");
}

async function applyVisitorModelApi(page: Page, url: string, apiKey: string): Promise<void> {
  const status = await page.evaluate(async ({ url, apiKey }) =>
    (await fetch("/models", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "openai-compatible", url, model: "demo-live", apiKey }) })).status,
  { url, apiKey });
  assert.equal(status, 200);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("covel:models")));
}

test("custom visitor endpoints and keyless browser relay survive reload and stream a turn", async (t) => {
  const { server, mockUrl, restart, auths } = await startPublicKeyFixture(t);
  await restart(["custom,relay"]);
  const { page, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const dialog = await openGlobalSettings(page, "Models");
  await dialog.getByText(/custom public HTTPS address.*Browser relay is available/i).waitFor();
  const presets = dialog.getByRole("combobox", { name: "Providers" });
  const address = dialog.getByRole("textbox", { name: "API address" });
  const model = dialog.getByRole("textbox", { name: "Model", exact: true });
  await selectRadixOption(page, presets, "Google Gemini");
  assert.equal(await model.inputValue(), "gemini-helium");
  await dialog.getByRole("button", { name: "gemini-4-carbon", exact: true }).click();
  assert.equal(await model.inputValue(), "gemini-4-carbon");
  await selectRadixOption(page, presets, "Qwen Coding Plan");
  const authorized = dialog.getByRole("switch", { name: /permission from the provider/i });
  const fetchButton = dialog.getByRole("button", { name: "Fetch models" });
  const testButton = dialog.getByRole("button", { name: "Test connection" });
  const saveButton = dialog.getByRole("button", { name: "Save in browser" });
  assert.equal(await address.inputValue(), "https://coding.dashscope.aliyuncs.com/v1");
  await dialog.getByText(/Alibaba Cloud restricts/).waitFor();
  assert.ok(await saveButton.isDisabled() && await testButton.isDisabled() && await fetchButton.isDisabled());
  await authorized.click();
  assert.ok(await saveButton.isEnabled() && await testButton.isEnabled());
  await dialog.getByLabel("API key").fill("fixture-plan-key");
  await saveButton.click();
  await dialog.getByRole("button", { name: "Clear key" }).waitFor();
  await restart(["custom,relay"]);
  await page.reload({ waitUntil: "domcontentloaded" });
  await openGlobalSettings(page, "Models");
  assert.equal(await address.inputValue(), "https://coding.dashscope.aliyuncs.com/v1");
  await dialog.getByText("Current", { exact: true }).waitFor();
  await selectRadixOption(page, presets, "GLM Coding Plan");
  await dialog.getByText(/Zhipu restricts/).waitFor();
  assert.ok(await testButton.isDisabled());
  await authorized.click();
  await address.fill("https://open.bigmodel.cn/api/coding/paas/v4/");
  assert.ok(await saveButton.isDisabled());
  await selectRadixOption(page, presets, "MiniMax M Plan");
  await dialog.getByText(/M Plan subscription key/).waitFor();
  assert.equal(await authorized.count(), 0);
  await selectRadixOption(page, presets, "Groq");
  assert.equal(await address.inputValue(), "https://api.groq.com/openai/v1");
  await selectRadixOption(page, presets, "OpenRouter");
  assert.equal(await address.inputValue(), "https://openrouter.ai/api/v1");
  await page.route("**/models/discover", (route) => route.fulfill({ json: { ok: true, models: ["new/model", "openai/gpt-6-luna"] } }));
  await fetchButton.click();
  await dialog.getByRole("button", { name: "new/model" }).waitFor();
  await dialog.getByRole("button", { name: "anthropic/claude-fable-5.2", exact: true }).click();
  assert.equal(await model.inputValue(), "anthropic/claude-fable-5.2");
  await page.unroute("**/models/discover");
  await dialog.getByLabel("API key").fill("draft-only");
  await address.fill("https://gateway.example.test/team/v1");
  assert.equal(await dialog.getByLabel("API key").inputValue(), "");
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "API type" }), "Anthropic");
  assert.equal(await address.inputValue(), "https://gateway.example.test/team/v1");
  await selectRadixOption(page, presets, "Ollama");
  await address.fill(mockUrl + "/");
  await model.fill("");
  await fetchButton.click();
  const previous = dialog.getByRole("button", { name: "previous", exact: true });
  await previous.click();
  await fetchButton.click();
  await dialog.getByRole("searchbox", { name: "Search models" }).fill("CHAT");
  assert.equal(await previous.count(), 0);
  assert.equal(await model.inputValue(), "previous");
  await page.setViewportSize(VIEWPORTS.phone);
  await assertNoOverflow(page, "mobile model search");
  await dialog.getByRole("button", { name: "local-chat", exact: true }).click();
  await page.setViewportSize(VIEWPORTS.desktop);
  assert.equal(await model.inputValue(), "local-chat");
  await dialog.getByText(/CORS/).waitFor();
  await dialog.getByLabel("API key").fill("local-test-only");
  assert.equal(await dialog.getByRole("searchbox").count(), 0);
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await dialog.getByText("Connected", { exact: true }).waitFor();
  assert.deepEqual(auths, ["Bearer local-test-only"]);
  await dialog.getByLabel("API key").fill("");
  await dialog.getByRole("button", { name: "Save in browser" }).click();
  await page.locator('[data-slot="toast"]', { hasText: /saved locally/i }).waitFor();
  assert.equal(await address.inputValue(), mockUrl);
  await assertNoOverflow(page, "public custom endpoints");
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });
  await restart(["custom,relay"]);
  await page.reload({ waitUntil: "domcontentloaded" });
  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  await sendAnswer(page, "Listen at the quay");
  await page.locator(".story").getByText("Mock prose from local-chat.").first().waitFor();
  assert.deepEqual(auths, ["Bearer local-test-only"]);

  // Session-only local credentials survive a model edit even when the browser refuses persistence.
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  const session = await openGlobalSettings(page, "Models");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "covel:publicModel") throw new Error("quota");
      write.call(this, key, value);
    };
  });
  await session.getByLabel("API key").fill("session-only");
  await session.getByRole("button", { name: "Save in browser" }).click();
  await session.getByRole("button", { name: "Clear key" }).waitFor();
  await session.getByRole("textbox", { name: "Model", exact: true }).fill("local-edited");
  await session.getByRole("button", { name: "Test connection" }).click();
  await session.getByText("Connected", { exact: true }).waitFor();
  assert.equal(auths.at(-1), "Bearer session-only");
  await assertClean();
});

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
  await dialog.getByText(/One text model at a time/i).waitFor();
  const restriction = dialog.getByText(/Custom addresses are disabled.*Local model relay is disabled/i);
  assert.ok((await restriction.innerText()).includes(mockUrl));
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
  assert.match(storageCheck.stored ?? "", /^v1:/);
  assert.ok(!storageCheck.stored!.includes(secret) && !storageCheck.stored!.includes(mockUrl));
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
  const previous = await a.page.evaluate(() => localStorage.getItem("covel:publicModel"));
  // Dual storage failure (both setItem & removeItem throw): warns stale key, switches hint to session-only, never reuses stale key on blank-key save, keeps Clear key visible.
  await subDialog.getByLabel("API key").fill(secret);
  await Promise.all([
    a.page.waitForResponse((r) => r.url().endsWith("/models") && r.request().method() === "POST"),
    subDialog.getByRole("button", { name: "Save in browser" }).click(),
  ]);
  await a.page.waitForFunction((prior) => {
    const current = localStorage.getItem("covel:publicModel");
    return current?.startsWith("v1:") && current !== prior;
  }, previous);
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
  await waitForRestore(page, idBeforeIdle);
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
  await waitForRestore(page, idBeforeContinue);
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
  await waitForRestore(page, idBeforeAdjust);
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
  await restartLive(restart, page);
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
  const gate404 = Promise.withResolvers<void>(), waited404 = Promise.withResolvers<void>();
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

async function openVisitor(t: TestContext, server: DemoServer, model: string) {
  const apiKey = crypto.randomUUID();
  const app = await openApp(t, { browser, server, allowHttpErrors: true });
  const { page } = app;
  assert.equal(await page.locator('[data-slot="saves-list"] [data-game-id]').count(), 0);
  const dialog = await openGlobalSettings(page, "Models");
  await dialog.getByRole("textbox", { name: "Model" }).fill(model);
  await dialog.getByLabel("API key").fill(apiKey);
  await dialog.getByRole("button", { name: "Save in browser" }).click();
  await page.locator('[data-slot="toast"]', { hasText: /saved locally in this browser/i }).last().waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });
  return { ...app, apiKey };
}

test("legacy visitor settings migrate on load, corrupt ciphertext cannot restore, and unavailable crypto is session only", async (t) => {
  const { server, mockUrl, restart } = await startPublicKeyFixture(t);
  const { page, assertClean } = await openApp(t, { browser, server });
  const legacy = { type: "openai-compatible", url: mockUrl, model: "demo-live", apiKey: crypto.randomUUID() };
  await page.evaluate((entry) => localStorage.setItem("covel:publicModel", JSON.stringify(entry)), legacy);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"]').waitFor();
  assert.equal(await page.evaluate(() => fetch("/start").then((r) => r.json()).then((d) => d.hasModel)), true);
  const sealed = await page.evaluate(() => localStorage.getItem("covel:publicModel")!);
  assert.ok(sealed.startsWith("v1:") && !sealed.includes(legacy.apiKey));
  await page.evaluate((s) => localStorage.setItem("covel:publicModel", s.slice(0, 3) + (s[3] === "A" ? "B" : "A") + s.slice(4)), sealed);
  await restart();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="no-model-banner"]').waitFor();
  assert.equal(await page.evaluate(() => fetch("/start").then((r) => r.json()).then((d) => d.hasModel)), false);
  await page.evaluate(() => { Object.defineProperty(crypto, "subtle", { value: undefined }); });
  const dialog = await openGlobalSettings(page, "Models");
  await dialog.getByRole("textbox", { name: "Model" }).fill("demo-live");
  await dialog.getByLabel("API key").fill(legacy.apiKey);
  await dialog.getByRole("button", { name: "Save in browser" }).click();
  await page.locator('[data-slot="toast"]', { hasText: /not saved in browser storage/i }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("covel:publicModel")), null);
  await assertClean();
});

test("public server restarts preserve saves, titles, themes, settings and the browser model", async (t) => {
  const { readFileSync } = await import("node:fs");
  const { server, auths, restart } = await startPublicKeyFixture(t);
  const a = await openVisitor(t, server, "demo-a");
  const lostAlert = a.page.locator('.composer-dock [data-slot="alert"]', { hasText: /Could not restore your model configuration/i });

  // A saved model key must stay out of preference exports and backups.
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
  assert.equal(exportedJson.includes(a.apiKey), false, "Settings export must never contain browser-local API key");
  await dataDlg.getByRole("button", { name: "Back up now" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: "Local backup updated" }).waitFor({ state: "visible" });
  assert.equal((await a.page.evaluate(() => localStorage.getItem("settingsBackup") ?? "")).includes(a.apiKey), false, "Settings backup must never contain API key");
  await dataDlg.getByRole("button", { name: "Close" }).click();

  await startDemoGame(a.page, { world: "Mistport: Quiet Fog", intro: "I am Rowan" });
  await sendAnswer(a.page, "Survey the misty pier");
  await a.page.locator(".story").getByText("Mock prose from demo-a.").first().waitFor({ state: "visible" });
  await waitForIdbText(a.page, "Survey the misty pier");
  const game1Id = decodeURIComponent(a.page.url().split("#/")[1]!);
  await a.page.evaluate((gid) => { localStorage.setItem(`appearanceGame:${gid}`, JSON.stringify({ theme: "ink-mist" })); }, game1Id);

  // Rename and export the original, fork it, then create and delete a game in another world.
  await a.page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const adjSheet = a.page.getByRole("dialog", { name: "Adjust this game" });
  await adjSheet.waitFor({ state: "visible" });
  await adjSheet.getByRole("button", { name: "Rename" }).click();
  await adjSheet.getByLabel("Save name").fill("Harbor Mystery");
  await adjSheet.locator('form button[type="submit"]', { hasText: "Save" }).click();
  await adjSheet.getByText("Harbor Mystery").waitFor({ state: "visible" });
  const [saveDl] = await Promise.all([a.page.waitForEvent("download"), adjSheet.getByRole("link", { name: "Download" }).click()]);
  assert.equal(readFileSync((await saveDl.path())!, "utf8").includes(a.apiKey), false, "Downloaded save must never contain API key");
  await adjSheet.getByRole("button", { name: "Close" }).click();
  await adjSheet.waitFor({ state: "detached" });

  await a.page.reload({ waitUntil: "domcontentloaded" });
  await a.page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist" && document.documentElement.dataset.state === "idle");
  await a.page.locator('.game header [data-slot="dropdown-menu-trigger"]').last().click();
  await a.page.locator('[data-slot="fork-save-item"]').click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Forked/i }).last().waitFor({ state: "visible" });
  await waitForRestore(a.page, encodeURIComponent(game1Id));
  const game2Id = decodeURIComponent(a.page.url().split("#/")[1]!);
  assert.notEqual(game2Id, game1Id);
  await waitForIdbText(a.page);

  await a.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Haruka Academy" }).click();
  await a.page.getByRole("button", { name: "Begin" }).click();
  await a.page.waitForFunction(() => location.hash.startsWith("#/haruka-academy-") && document.documentElement.dataset.state === "idle");
  await waitForIdbText(a.page, "Mock prose from demo-a.");
  await a.page.locator('.game header [data-slot="dropdown-menu-trigger"]').last().click();
  await a.page.getByRole("menuitem", { name: "Delete" }).click();
  await a.page.locator('[data-slot="confirm-dialog"]').getByRole("button", { name: "Delete" }).click();
  await a.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });

  // Keep the original open through a restart.
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await a.page.locator(`[data-slot="save-row"][data-game-id="${game1Id}"]`).getByRole("button", { name: "Continue" }).click();
  await a.page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist" && document.documentElement.dataset.state === "idle");

  const beforeR1Auths = auths.filter((h) => h === `Bearer ${a.apiKey}`).length;
  await restartLive(restart, a.page);
  assert.equal(await lostAlert.count(), 0, "Browser-saved API key must auto-restore with zero model_lost warning");
  assert.equal(await a.page.evaluate(() => document.documentElement.dataset.theme), "ink-mist", "Game-scoped theme must migrate to remapped ID");
  assert.equal((await a.page.locator(".game header h1").textContent())?.trim(), "Mistport: Quiet Fog");
  await sendAnswer(a.page, "After restart 1");
  assert.match((await a.page.locator(".story .prose").last().textContent()) ?? "", /Mock prose from demo-a\./);
  assert.ok(auths.filter((h) => h === `Bearer ${a.apiKey}`).length > beforeR1Auths, "Turn after restart must use Visitor A's real API key");
  await waitForIdbText(a.page, "After restart 1");

  // Home retains the fork and preferences, and the deleted game stays gone.
  await a.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await a.page.locator('[data-slot="no-model-banner"]').isVisible(), false);
  assert.deepEqual(await a.page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    mode: document.documentElement.dataset.mode,
    width: document.documentElement.dataset.width,
  })), { theme: "lantern-chronicle", mode: "light", width: "wide" });
  await a.page.locator('[data-slot="saves-list"] [data-slot="fork-lineage"]').waitFor({ state: "visible" });
  assert.equal(await a.page.locator('[data-slot="saves-list"] [data-game-id]').count(), 2, "Game 1 + forked Game 2 survive restart");
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Haruka Academy" }).click();
  assert.equal(await a.page.locator('[data-slot="saves-list"] [data-game-id]').count(), 0, "Deleted Game 3 stays deleted after restart");

  const checkModelDlg = await openGlobalSettings(a.page, "Models");
  assert.equal(await checkModelDlg.getByRole("textbox", { name: "Model" }).inputValue(), "demo-a");
  await checkModelDlg.getByRole("button", { name: "Test connection" }).click();
  await checkModelDlg.getByText("Connected", { exact: true }).waitFor({ state: "visible" });
  await checkModelDlg.getByRole("button", { name: "Close" }).click();

  // A changed allowlist must not hide a renamed save.
  await restart([]);
  await a.page.reload({ waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await a.page.locator('[data-slot="saves-list"]').getByText("Harbor Mystery").first().waitFor({ state: "visible" });
  const demo = await openGlobalSettings(a.page, "Models");
  await demo.getByText(/This public site offers demo mode only/i).waitFor();
  await a.assertClean();
});

test("public restarts isolate visitors, sync tabs and fail closed on model allowlist changes", async (t) => {
  const { server, auths, stats, restart } = await startPublicKeyFixture(t);
  const a = await openVisitor(t, server, "demo-a");
  await startDemoGame(a.page, { world: "Mistport: Quiet Fog" });
  await waitForIdbText(a.page, "Mock prose from demo-a.");
  const b = await openVisitor(t, server, "demo-b");
  await startDemoGame(b.page, { world: "Mistport: Quiet Fog", intro: "I am Visitor B" });
  await sendAnswer(b.page, "Visitor B turn 1");
  await b.page.locator(".story").getByText("Mock prose from demo-b.").first().waitFor({ state: "visible" });
  await waitForIdbText(b.page, "Visitor B turn 1");

  // Both visitors have live games when the first server exits.
  await restartLive(restart, a.page, b.page);
  await a.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Haruka Academy" }).click();
  await assertAllImagesLoaded(a.page, "Home before restart");

  // Restart on Home. Begin must use the saved model without a reload.
  const beforeR2Auths = auths.filter((h) => h === `Bearer ${a.apiKey}`).length;
  const beforeB = b.page.url().split("#/")[1]!;
  await restart();
  await a.page.getByRole("button", { name: "Begin" }).click();
  await a.page.waitForFunction(() => location.hash.startsWith("#/haruka-academy-") && document.documentElement.dataset.state === "idle");
  assert.match((await a.page.locator(".story .prose").last().textContent()) ?? "", /Mock prose from demo-a\./);
  assert.ok(auths.filter((h) => h === `Bearer ${a.apiKey}`).length > beforeR2Auths);
  await waitForIdbText(a.page, "Mock prose from demo-a.");
  await waitForRestore(b.page, beforeB);

  // Restart with two tabs for A and one for B. Only two sessions should exist.
  const tabA2 = await a.context.newPage();
  await tabA2.goto(a.page.url(), { waitUntil: "domcontentloaded" });
  await tabA2.waitForFunction(() => document.documentElement.dataset.state === "idle");
  await restartLive(restart, a.page, tabA2, b.page);
  assert.equal(tabA2.url(), a.page.url(), "Both concurrent tabs must converge on the same remapped save ID");
  assert.equal(stats().visitors, 2, "Visitor A's 2 concurrent tabs share 1 session + Visitor B has 1 isolated session (never 3)");
  await tabA2.close();

  // B keeps just their own game and model through all three restarts.
  const beforeBAuths = auths.filter((h) => h === `Bearer ${b.apiKey}`).length;
  await b.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await b.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await b.page.locator('[data-slot="no-model-banner"]').isVisible(), false);
  assert.equal(await b.page.locator('[data-slot="saves-list"] [data-game-id]').count(), 1, "Visitor B sees only their own save");
  await b.page.getByRole("button", { name: "Continue latest" }).click();
  await b.page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  await sendAnswer(b.page, "Visitor B turn 2 after restarts");
  assert.match((await b.page.locator(".story .prose").last().textContent()) ?? "", /Mock prose from demo-b\./);
  assert.ok(auths.filter((h) => h === `Bearer ${b.apiKey}`).length > beforeBAuths, "Visitor B must use Visitor B's own key");
  await waitForIdbText(b.page, "Visitor B turn 2 after restarts");
  await b.assertClean();
  await b.page.close();

  // An empty allowlist blocks the stored model but still lets the visitor clear it.
  await restart([]);
  await a.page.goto(server.url, { waitUntil: "domcontentloaded" });
  const aBanner = a.page.locator('[data-slot="no-model-banner"]');
  await aBanner.getByText(/Could not restore your model configuration/i).waitFor({ state: "visible" });
  assert.equal(await aBanner.getByRole("button", { name: "Set up models" }).count(), 0, "empty allowlist hides Set up models");
  await aBanner.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });
  // Clicking New game while modelLost is already displayed proceeds cleanly into demo-only mode without looping.
  await a.page.locator('[data-slot="world-selector"] button', { hasText: "Haruka Academy" }).click();
  await a.page.getByRole("button", { name: "New game" }).click();
  await a.page.waitForFunction(() => location.hash.startsWith("#/haruka-academy-") && document.documentElement.dataset.state === "idle");
  assert.match((await a.page.locator(".story").textContent()) ?? "", /Custom model keys are disabled/i);
  await waitForIdbText(a.page);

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
  await assertAllImagesLoaded(tabClear, "Second tab before restart");

  // A delayed restore must not undo Clear on another tab, even without Web Locks.
  await restart();
  const rehydrateSeen = Promise.withResolvers<void>(), rehydrateGate = Promise.withResolvers<void>();
  await tabClear.addInitScript(() => { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); });
  await tabClear.route("**/models", async (route) => {
    if (route.request().method() === "POST" && !(route.request().postData() ?? "").includes('"clear":true')) {
      rehydrateSeen.resolve();
      await rehydrateGate.promise;
    }
    await route.continue();
  });
  const tabReload = tabClear.reload({ waitUntil: "domcontentloaded" });
  await rehydrateSeen.promise;
  await a.page.evaluate(() => { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); });
  const clearDlg = await openGlobalSettings(a.page, "Models");
  await clearDlg.getByRole("button", { name: "Clear key" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Browser model key cleared/i }).last().waitFor({ state: "visible" });
  await clearDlg.getByRole("button", { name: "Close" }).click();
  rehydrateGate.resolve();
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

  await a.assertClean();
});
});
