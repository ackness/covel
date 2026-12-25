import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, openGlobalSettings, sendAnswer, startDemoGame, waitForState, type DemoServer } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function startPublicKeyFixture(t: TestContext) {
  const auths: (string | undefined)[] = [];
  const mock = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const parsed = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string; stream?: boolean }) : {};
    auths.push(req.headers.authorization);
    if (parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: { role: "assistant", content: `Mock prose from ${parsed.model}.` }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({ id: "c0", object: "chat.completion", created: 1, model: parsed.model ?? "m", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }),
    );
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}/v1`;

  let clock = 1_000_000;
  let visitors = await createPublicVisitors({ allowedModels: [mockUrl], allowLoopback: true, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5 });
  let web = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(web, "listening");
  t.after(() => { web.closeAllConnections(); web.close(); });
  const port = (web.address() as AddressInfo).port;
  const server: DemoServer = { url: `http://127.0.0.1:${port}`, port, dir: "", gamesPath: "", modelsPath: "", packsDir: "", stop: async () => {} };
  const advanceAndSweep = (ms: number) => { clock += ms; return visitors.sweep(); };
  const restart = async () => {
    await new Promise<void>((res, rej) => {
      web.close((err) => (err ? rej(err) : res()));
      web.closeAllConnections();
    });
    visitors = await createPublicVisitors({ allowedModels: [mockUrl], allowLoopback: true, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5 });
    web = createWeb({ public: visitors }).listen(port, "127.0.0.1");
    await once(web, "listening");
  };
  const dropConnections = () => { web.closeAllConnections(); };
  return { server, mockUrl, auths, stats: () => visitors.stats(), advanceAndSweep, restart, dropConnections };
}

test("public demo session key UI: test, apply, play turn, reload without leaking key, isolate Visitor B, and clear", async (t: TestContext) => {
  const { server, mockUrl, auths } = await startPublicKeyFixture(t);
  const secret = "browser-visitor-token-555555";

  const a = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });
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

  // Start mist-harbour, complete setup, and play a turn served by Visitor A's key.
  await startDemoGame(a.page, { world: "Mistport: Quiet Fog" });
  await sendAnswer(a.page, "Listen at the quay");
  await a.page.locator(".story").getByText("Mock prose from demo-live.").first().waitFor({ state: "visible" });
  assert.ok(auths.includes(`Bearer ${secret}`));

  // Reload: key is never returned in DOM or browser storage, while session remains active and demo banner stays hidden.
  await a.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await a.page.locator('[data-slot="no-model-banner"]').isVisible(), false);
  const storedText = await a.page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  assert.equal(storedText.includes(secret), false, "API key must never be stored in localStorage/sessionStorage");
  const reloadedDialog = await openGlobalSettings(a.page, "Models");
  assert.equal(await reloadedDialog.getByLabel("API key").inputValue(), "");
  assert.match((await reloadedDialog.getByLabel("API key").getAttribute("placeholder")) ?? "", /Key active in session/i);
  await reloadedDialog.getByRole("button", { name: "Close" }).click();
  await reloadedDialog.waitFor({ state: "hidden" });

  // Active allowlisted subpath URL saved via API appears in dropdown with active-key hint and updates with blank key.
  const subpathUrl = `${mockUrl}/team`;
  const subStatus = await a.page.evaluate(async ({ url, key }) => {
    const r = await fetch("/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "openai-compatible", url, model: "demo-sub", apiKey: key }),
    });
    return r.status;
  }, { url: subpathUrl, key: secret });
  assert.equal(subStatus, 200);
  await a.page.reload({ waitUntil: "domcontentloaded" });
  await a.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await a.page.locator('[data-slot="no-model-banner"]').isVisible(), false);
  const subDialog = await openGlobalSettings(a.page, "Models");
  assert.equal(((await subDialog.getByRole("combobox", { name: "API address" }).textContent()) ?? "").trim(), subpathUrl);
  assert.match((await subDialog.getByLabel("API key").getAttribute("placeholder")) ?? "", /Key active in session/i);
  await subDialog.getByRole("textbox", { name: "Model" }).fill("demo-sub-2");
  await subDialog.getByRole("button", { name: "Use for session" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Session model active/i }).last().waitFor({ state: "visible" });

  // Separate Visitor B sees zero active key from Visitor A.
  const b = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });
  const dialogB = await openGlobalSettings(b.page, "Models");
  await dialogB.getByText(/Held in server memory only/i).waitFor({ state: "visible" });
  assert.equal(await dialogB.getByRole("button", { name: "Clear key" }).isVisible(), false);

  // Visitor A clears session key cleanly and closing Settings restores the Home demo banner immediately.
  await subDialog.getByRole("button", { name: "Clear key" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Session key cleared/i }).last().waitFor({ state: "visible" });
  assert.equal(await subDialog.getByRole("button", { name: "Clear key" }).isVisible(), false);
  await subDialog.getByRole("button", { name: "Close" }).click();
  await subDialog.waitFor({ state: "hidden" });
  await a.page.locator('[data-slot="no-model-banner"]').waitFor({ state: "visible" });

  a.assertNoErrors();
  b.assertNoErrors();
});

test("phone width + zh-CN: public session model key panel works without overflow", async (t: TestContext) => {
  const { server } = await startPublicKeyFixture(t);
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  const dialog = await openGlobalSettings(page, "\u6a21\u578b");
  await dialog.getByText(/\u4ec5\u6682\u5b58\u5728\u4f1a\u8bdd\u5185\u5b58\u4e2d/).waitFor({ state: "visible" });
  await dialog.getByRole("textbox", { name: "\u6a21\u578b" }).fill("demo-zh");
  await dialog.getByLabel("\u5bc6\u94a5").fill("zh-ephemeral-token-123456");
  await dialog.getByRole("button", { name: "\u7528\u4e8e\u5f53\u524d\u4f1a\u8bdd" }).click();
  await page.locator('[data-slot="toast"]', { hasText: /\u4f1a\u8bdd\u6a21\u578b\u5df2\u542f\u7528/ }).last().waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN public session model key");
  await dialog.getByRole("button", { name: "\u6e05\u9664\u5bc6\u94a5" }).click();
  await page.locator('[data-slot="toast"]', { hasText: /\u5df2\u6e05\u9664\u4f1a\u8bdd\u5bc6\u94a5/ }).last().waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "\u5173\u95ed" }).click();
  await dialog.waitFor({ state: "hidden" });
  assertNoErrors();
});

test("session model loss after idle eviction or server restart warns without silent fallback to demo and preserves draft", async (t: TestContext) => {
  const { server, auths, stats, advanceAndSweep, restart, dropConnections } = await startPublicKeyFixture(t);
  const secret = "ephemeral-reset-guard-777777";

  const a = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  const aPageErrors: string[] = [];
  a.page.on("pageerror", (e) => aPageErrors.push(e.message));
  const dialog = await openGlobalSettings(a.page, "Models");
  await dialog.getByRole("textbox", { name: "Model" }).fill("demo-live");
  await dialog.getByLabel("API key").fill(secret);
  await dialog.getByRole("button", { name: "Use for session" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Session model active/i }).last().waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  await startDemoGame(a.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await sendAnswer(a.page, "Check the signal lamp");
  await a.page.locator(".story").getByText("Mock prose from demo-live.").first().waitFor({ state: "visible" });
  const idBeforeIdle = a.page.url().split("#/")[1]!;
  // Wait for browser auto-save to store the latest step before evicting.
  await a.page.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open("covel-browser-saves", 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const list = await new Promise<any[]>((res, rej) => {
      const q = db.transaction("saves", "readonly").objectStore("saves").getAll();
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
    return list.some((r) => !r.deleted && r.stepCount >= 3);
  });

  const alertNotice = a.page.locator('.composer-dock [data-slot="alert"]');
  // 1. Idle eviction while session model is active: pauses reconnects and warns immediately.
  await a.page.locator(".game form").getByRole("textbox").fill("Keep this for real model");
  assert.equal(advanceAndSweep(31 * 60_000), 1);
  assert.equal(stats().visitors, 0);
  await alertNotice.getByText(/session model key was cleared/i).waitFor({ state: "visible" });

  // Submitting before re-entering the key restores the save, refreshes hasModel=false, keeps the draft, and MUST NOT commit a (demo) reply!
  await a.page.locator('.game form button[type="submit"]').click();
  await a.page.waitForFunction(
    (oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle",
    idBeforeIdle,
  );
  await alertNotice.getByText(/session model key was cleared/i).waitFor({ state: "visible" });
  assert.equal(await a.page.locator(".game form").getByRole("textbox").inputValue(), "Keep this for real model");
  const storyAfterEvict = (await a.page.locator(".story").textContent()) ?? "";
  assert.equal(storyAfterEvict.includes("(demo)"), false, "must not silently fall back to (demo) when model key was lost");
  assert.equal(storyAfterEvict.includes("Keep this for real model"), false, "unsent draft must not be committed before player chooses");

  // Re-entering key from the notice's Settings button clears the warning and lets the preserved draft run against the real model.
  await alertNotice.getByRole("button", { name: "Settings" }).click();
  const rekeyDlg = a.page.locator('[data-slot="dialog-content"]').last();
  await rekeyDlg.waitFor({ state: "visible" });
  await rekeyDlg.getByRole("textbox", { name: "Model" }).fill("demo-live");
  await rekeyDlg.getByLabel("API key").fill(secret);
  await Promise.all([
    a.page.waitForResponse((r) => r.url().endsWith("/models") && r.request().method() === "POST" && r.status() === 200),
    rekeyDlg.getByRole("button", { name: "Use for session" }).click(),
  ]);
  await rekeyDlg.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });
  await rekeyDlg.getByRole("button", { name: "Close" }).click();
  await rekeyDlg.waitFor({ state: "hidden" });
  await alertNotice.waitFor({ state: "detached" });
  await a.page.locator('.game form button[type="submit"]').click();
  await a.page.waitForFunction(
    () => document.documentElement.dataset.state === "idle" &&
      [...document.querySelectorAll(".story .said-text")].some((n) => n.textContent === "Keep this for real model"),
  );
  assert.equal(((await a.page.locator(".story").textContent()) ?? "").includes("(demo)"), false);
  assert.ok(auths.filter((h) => h === `Bearer ${secret}`).length >= 2);
  await a.page.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("covel-browser-saves", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const list = await new Promise<any[]>((res, rej) => { const q = db.transaction("saves", "readonly").objectStore("saves").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    return list.some((r) => !r.deleted && r.stepCount >= 4);
  });

  // 2. Same-port server restart while session model is active: auto-restores and displays session_model_lost warning!
  const idBeforeRestart = a.page.url().split("#/")[1]!;
  await restart();
  await a.page.waitForFunction(
    (oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle",
    idBeforeRestart,
  );
  await alertNotice.getByText(/session model key was cleared/i).waitFor({ state: "visible" });
  await a.page.setViewportSize(VIEWPORTS.phone);
  await assertNoOverflow(a.page, "phone session_model_lost notice");
  await a.page.setViewportSize(VIEWPORTS.desktop);

  // 3. A second transient SSE disconnect/reconnect BEFORE confirmation MUST re-display session_model_lost (not erase it)!
  dropConnections();
  await alertNotice.getByText(/Connection lost/i).waitFor({ state: "visible" });
  await alertNotice.getByText(/session model key was cleared/i).waitFor({ state: "visible" });

  // Sending again intentionally (after seeing the warning and without re-entering a key) proceeds in demo mode.
  await sendAnswer(a.page, "Continue in demo mode");
  await waitForState(a.page, "idle");
  assert.match((await a.page.locator(".story").textContent()) ?? "", /\(demo\)/);
  assert.deepEqual(aPageErrors, []);
});

test("rewrite (editing) across model loss preserves and verifies edit target instead of appending at tip, and reports conflict on mismatched route", async (t: TestContext) => {
  const { server, advanceAndSweep } = await startPublicKeyFixture(t);
  const secret = "rewrite-model-loss-guard-888888";

  const a = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  const aPageErrors: string[] = [];
  a.page.on("pageerror", (e) => aPageErrors.push(e.message));

  // Enable session model, start game, send "Old line", wait for IDB auto-save.
  const dialog = await openGlobalSettings(a.page, "Models");
  await dialog.getByRole("textbox", { name: "Model" }).fill("demo-live");
  await dialog.getByLabel("API key").fill(secret);
  await dialog.getByRole("button", { name: "Use for session" }).click();
  await a.page.locator('[data-slot="toast"]', { hasText: /Session model active/i }).last().waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  await startDemoGame(a.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await sendAnswer(a.page, "Old line");
  await a.page.locator(".story").getByText("Mock prose from demo-live.").first().waitFor({ state: "visible" });
  const idBeforeIdle = a.page.url().split("#/")[1]!;
  await a.page.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("covel-browser-saves", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const list = await new Promise<any[]>((res, rej) => { const q = db.transaction("saves", "readonly").objectStore("saves").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    return list.some((r) => !r.deleted && r.stepCount >= 3);
  });

  // Start editing "Old line" -> change draft to "Replaced line" -> evict -> click Send!
  const alertNotice = a.page.locator('.composer-dock [data-slot="alert"]');
  await a.page.locator(".said-edit").last().click();
  await a.page.locator(".editing").waitFor({ state: "visible" });
  await a.page.locator(".game form").getByRole("textbox").fill("Replaced line");
  assert.equal(advanceAndSweep(31 * 60_000), 1);
  await alertNotice.getByText(/session model key was cleared/i).waitFor({ state: "visible" });

  await a.page.locator('.game form button[type="submit"]').click();
  await a.page.waitForFunction(
    (oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle",
    idBeforeIdle,
  );

  // Must preserve edit banner, draft text, AND model-loss warning, without committing (demo) or losing edit target!
  await alertNotice.getByText(/session model key was cleared/i).waitFor({ state: "visible" });
  await a.page.locator(".editing").waitFor({ state: "visible" });
  assert.equal(await a.page.locator(".game form").getByRole("textbox").inputValue(), "Replaced line");
  assert.deepEqual(await a.page.locator(".story .said-text").allTextContents(), ["I am Ash", "Old line"]);
  assert.equal(((await a.page.locator(".story").textContent()) ?? "").includes("(demo)"), false);

  // Re-configure key via notice's Settings button -> warning clears while edit banner stays active -> Send replaces "Old line"!
  await alertNotice.getByRole("button", { name: "Settings" }).click();
  const rekeyDlg2 = a.page.locator('[data-slot="dialog-content"]').last();
  await rekeyDlg2.waitFor({ state: "visible" });
  await rekeyDlg2.getByRole("textbox", { name: "Model" }).fill("demo-live");
  await rekeyDlg2.getByLabel("API key").fill(secret);
  await Promise.all([
    a.page.waitForResponse((r) => r.url().endsWith("/models") && r.request().method() === "POST" && r.status() === 200),
    rekeyDlg2.getByRole("button", { name: "Use for session" }).click(),
  ]);
  await rekeyDlg2.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });
  await rekeyDlg2.getByRole("button", { name: "Close" }).click();
  await rekeyDlg2.waitFor({ state: "hidden" });
  await alertNotice.waitFor({ state: "detached" });
  await a.page.locator(".editing").waitFor({ state: "visible" });
  await a.page.locator('.game form button[type="submit"]').click();
  await a.page.waitForFunction(
    () => document.documentElement.dataset.state === "idle" &&
      [...document.querySelectorAll(".story .said-text")].some((n) => n.textContent === "Replaced line"),
  );
  assert.deepEqual(await a.page.locator(".story .said-text").allTextContents(), ["I am Ash", "Replaced line"]);
  assert.equal(((await a.page.locator(".story").textContent()) ?? "").includes("(demo)"), false);
  await a.page.waitForFunction(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("covel-browser-saves", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const list = await new Promise<any[]>((res, rej) => { const q = db.transaction("saves", "readonly").objectStore("saves").getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    return list.some((r) => !r.deleted && r.stepCount >= 5);
  });

  // Mismatched route conflict guard: edit "Replaced line", evict, and before reopened page connects another request rewinds away from "Replaced line"!
  const idBeforeMismatch = a.page.url().split("#/")[1]!;
  await a.page.locator(".said-edit").last().click();
  await a.page.locator(".editing").waitFor({ state: "visible" });
  await a.page.locator(".game form").getByRole("textbox").fill("Should conflict");
  let injectedRewind = false;
  await a.page.route("**/start*", async (route) => {
    if (!injectedRewind && route.request().url().includes("/start")) {
      const resp = await route.fetch();
      const body = (await resp.json()) as { games: { id: string }[] };
      const restored = body.games.find((g) => g.id !== idBeforeMismatch);
      if (restored) {
        injectedRewind = true;
        // Undo the restored game so "Replaced line" is no longer on the active route!
        await a.page.evaluate(async (gid) => {
          await fetch(`/games/${encodeURIComponent(gid)}/call`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "kernel@1/undo", input: null, request: "rival-undo" }),
          });
        }, restored.id);
      }
      return route.fulfill({ response: resp });
    }
    return route.continue();
  });
  assert.equal(advanceAndSweep(31 * 60_000), 1);
  await a.page.locator('.game form button[type="submit"]').click();
  await alertNotice.getByText("Something else changed it at the same time").waitFor({ state: "visible" });
  assert.equal(await a.page.locator(".editing").isHidden(), true, "conflicted edit must exit editing mode instead of targeting wrong step");
  assert.equal(await a.page.locator(".game form").getByRole("textbox").inputValue(), "Should conflict");
  assert.equal((await a.page.locator(".story .said-text").allTextContents()).includes("Should conflict"), false);
  await a.page.unroute("**/start*");
  assert.deepEqual(aPageErrors, []);
});
