import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import { stripTypeScriptTypes } from "node:module";
import type { Browser, BrowserContext, Page } from "playwright";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertNoOverflow,
  assertParkedEdit,
  createAndOpenGame,
  finishSetupChoices,
  launchBrowser,
  openApp,
  openGameSettings,
  prepareBagEdit,
  readIdbSaves,
  reloadGame,
  sendAnswer,
  startDemoGame,
  startServer,
  switchBranch,
  undo,
  waitForState,
  waitForRestore,
  waitUntil,
  type DemoServer,
} from "./harness.ts";

const BROWSER_SAVES_JS = stripTypeScriptTypes(readFileSync(resolve(import.meta.dirname, "../../web/shared/browser-saves.ts"), "utf8"));
const APPEARANCE_JS = stripTypeScriptTypes(readFileSync(resolve(import.meta.dirname, "../../web/shared/appearance.ts"), "utf8"));
const CLI_SHARED_JS = stripTypeScriptTypes(readFileSync(resolve(import.meta.dirname, "../../cli/shared.ts"), "utf8"));


async function mountSavesMod(context: BrowserContext): Promise<void> {
  await context.route("**/__test/browser-saves.js", (r) => r.fulfill({ status: 200, contentType: "text/javascript; charset=utf-8", body: BROWSER_SAVES_JS }));
  await context.route("**/__test/appearance.ts", (r) => r.fulfill({ status: 200, contentType: "text/javascript; charset=utf-8", body: APPEARANCE_JS }));
  await context.route("**/cli/shared.ts", (r) => r.fulfill({ status: 200, contentType: "text/javascript; charset=utf-8", body: CLI_SHARED_JS }));
}

describe("browser-saves", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

async function clearIdbSaves(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const req = indexedDB.open("covel-browser-saves", 1);
    req.onsuccess = () => {
      const tx = req.result.transaction("saves", "readwrite");
      tx.objectStore("saves").clear();
      tx.oncomplete = () => { req.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  }));
}

async function waitForIdb(page: Page, minSteps: number, matchId?: string, needle?: string) {
  let count = 0;
  await waitUntil(async () => {
    const rows = await readIdbSaves(page);
    const row = rows[0];
    if (rows.length !== 1 || !row || (matchId && row.id !== matchId)) return false;
    count = row.stepCount;
    return count >= minSteps && (!needle || JSON.stringify(row.save).includes(needle));
  }, 15_000, `IDB(${matchId ?? "any"},>=${minSteps},${needle ?? "*"})`);
  return count;
}

const serverGames = (page: Page) => page.evaluate(async () => ((await (await fetch("/start")).json()) as { games: { id: string; title?: string }[] }).games);

const removeViaMod = (page: Page, id: string) => page.evaluate(async (gid) => {
  const mod = await import("/__test/browser-saves.js" as string);
  return mod.removeBrowserSave(gid, async (tid: string) => {
    const r = await fetch(`/games/${encodeURIComponent(tid)}/remove`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
    return r.ok ? { ok: true } : { ok: false, code: "not_found", status: r.status };
  });
}, id);

test("public mode auto-saves, downloads, restores on Home/mid-session/rewrite (incl. wrong-branch guard), HTTP status guards, and replay+quota separation", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  const { page, context, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });

  await startDemoGame(page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const firstId = page.url().split("#/")[1]!;
  const startSteps = await waitForIdb(page, 2);

  await sendAnswer(page, "Look at the harbor fog");
  const beforeUndoSteps = await waitForIdb(page, startSteps + 1);
  await undo(page);
  const afterUndoSteps = await waitForIdb(page, beforeUndoSteps + 1);

  const drawer = await openGameSettings(page);
  await drawer.getByRole("button", { name: "Rename" }).click();
  await drawer.getByRole("textbox", { name: "Save name" }).fill("Harbour Run");
  await drawer.locator("form").getByRole("button", { name: "Save" }).click();
  await drawer.getByText("Harbour Run").waitFor({ state: "visible" });
  await drawer.getByRole("button", { name: "Close" }).click();
  await page.waitForTimeout(100);
  assert.equal((await readIdbSaves(page))[0]!.title, "Harbour Run");

  // Evict visitor -> Home lists evicted save, offline Blob download works, opening restores title + story & 0 HTTP errors.
  await context.clearCookies();
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await page.locator('[data-slot="saves-list"]').getByText("Harbour Run").waitFor({ state: "visible" });
  await assertNoOverflow(page, "public home with evicted browser save");

  const [dl] = await Promise.all([page.waitForEvent("download"), page.locator('[data-slot="saves-list"]').getByRole("link", { name: "Download" }).click()]);
  const exported = JSON.parse(await readFile((await dl.path())!, "utf8")) as { covel: number; steps: unknown[] };
  assert.equal(exported.covel === 1 && exported.steps.length === afterUndoSteps, true);
  const homeBackupToast = page.locator('[data-slot="toast"]', { hasText: "Last backup" });
  await homeBackupToast.waitFor({ state: "visible" });
  assert.match((await homeBackupToast.textContent()) ?? "", /\d{4}/);

  await page.locator('[data-slot="saves-list"] [data-game-id]', { hasText: "Harbour Run" }).locator("button").first().click();
  await waitForState(page, "idle");
  const restoredId = page.url().split("#/")[1]!;
  assert.notEqual(restoredId, firstId);
  assert.match((await page.locator(".game").textContent()) ?? "", /I am Ash/);
  assert.equal((await readIdbSaves(page))[0]!.title, "Harbour Run");

  // HTTP 200 domain not_found on /call AND HTTP 503 not_found on /events must NOT trigger auto-restore.
  let restoreCalls = 0;
  await page.route("**/restore", (r) => { restoreCalls++; return r.continue(); });
  await page.route(`**/games/${restoredId}/call`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "not_found", message: "choice closed", retryable: false } }) }), { times: 1 });
  const form = page.locator('form[data-slot="composer"]');
  await form.getByRole("textbox").fill("Domain 200 check");
  await form.locator('button[type="submit"]').click();
  await page.getByText("Not found").waitFor({ state: "visible" });
  assert.equal(restoreCalls, 0);
  await page.unroute("**/restore");
  await assertClean();

  const sse503 = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  await startDemoGame(sse503.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const sseId = sse503.page.url().split("#/")[1]!;
  await waitForIdb(sse503.page, 2);
  let sseRestoreCount = 0;
  await sse503.page.route("**/restore", (r) => { sseRestoreCount++; return r.continue(); });
  await sse503.page.route(`**/games/${sseId}/events*`, (r) => r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "not_found", message: "proxy 503", retryable: true } }) }), { times: 1 });
  await sse503.page.reload({ waitUntil: "domcontentloaded" });
  await sse503.page.getByText("Not found").waitFor({ state: "visible" });
  assert.equal(sseRestoreCount, 0);
  await sse503.page.unroute("**/restore");

  // Mid-rewrite eviction carries goto request/parent -> sends replacement on matching head, refuses wrong branch, separates replay 409 & quota!
  const mid = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  await startDemoGame(mid.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await sendAnswer(mid.page, "Original line to edit");
  await waitForIdb(mid.page, 3, undefined, "Original line to edit");
  const midForm = mid.page.locator('form[data-slot="composer"]');
  const idBeforeRewrite = mid.page.url().split("#/")[1]!;
  await mid.page.locator(".said-edit").last().click();
  await midForm.getByRole("textbox").fill("Rewritten after eviction");
  await mid.context.clearCookies();
  await midForm.locator('button[type="submit"]').click();
  await mid.page.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle" && [...document.querySelectorAll(".story .said-text")].some((n) => n.textContent === "Rewritten after eviction"), idBeforeRewrite);
  assert.ok(!(await mid.page.locator(".story .said-text").allTextContents()).includes("Original line to edit"));

  const idBeforeBranchGuard = mid.page.url().split("#/")[1]!;
  await mid.page.locator(".said-edit").last().click();
  await midForm.getByRole("textbox").fill("Do not send to wrong branch");
  let injectedAdvance = false;
  await mid.page.route("**/games/*/events*", async (route) => {
    const tid = decodeURIComponent(/\/games\/([^/]+)\/events/.exec(route.request().url())?.[1] ?? "");
    if (!injectedAdvance && tid && tid !== idBeforeBranchGuard) {
      injectedAdvance = true;
      await mid.page.evaluate(async (gid) => {
        await fetch(`/games/${encodeURIComponent(gid)}/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "main@1/respond", input: { text: "Competing branch turn" }, request: "rival-branch-req" }) });
      }, tid);
    }
    return route.continue();
  });
  await mid.context.clearCookies();
  await midForm.locator('button[type="submit"]').click();
  await mid.page.getByText("Something else changed it at the same time").waitFor({ state: "visible" });
  assert.equal(await midForm.getByRole("textbox").inputValue(), "Do not send to wrong branch");
  await mid.page.unroute("**/games/*/events*");

  const conflictId = mid.page.url().split("#/")[1]!;
  await waitForIdb(mid.page, 5, conflictId);
  let blockedReplay = false;
  await mid.page.route("**/games/*/call", (route) => {
    if (!route.request().url().includes(conflictId) && !blockedReplay) {
      blockedReplay = true;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "conflict", message: "conflict", retryable: false } }) });
    }
    return route.continue();
  });
  await mid.page.evaluate(() => {
    const orig = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: unknown[]) {
      const rec = args[0] as { save?: { steps?: { call?: { request?: string } }[] } } | undefined;
      if (this.name === "saves" && rec?.save?.steps?.at(-1)?.call?.request === "extra-step") throw new DOMException("full", "QuotaExceededError");
      return orig.apply(this, args as [unknown, IDBValidKey?]);
    };
  });
  let extraOnce = true;
  await mid.page.route("**/games/*/save", async (route) => {
    const resp = await route.fetch();
    if (!extraOnce || route.request().url().includes(conflictId)) return route.fulfill({ response: resp });
    extraOnce = false;
    const body = (await resp.json()) as { covel: 1; steps: Array<{ seq: number; parent: number; call: Record<string, unknown> }> };
    const tail = body.steps.at(-1)!;
    body.steps.push({ ...tail, seq: tail.seq + 1, parent: tail.seq, call: { ...tail.call, request: "extra-step" } });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await mid.context.clearCookies();
  await midForm.getByRole("textbox").fill("Draft preserved on conflict");
  await midForm.locator('button[type="submit"]').click();
  await mid.page.waitForFunction((oldId: string) => location.hash.startsWith("#/") && location.hash.slice(2) !== oldId, conflictId);
  await mid.page.getByText("Something else changed it at the same time").waitFor({ state: "visible" });
  await mid.page.getByText("Browser storage is full, so this step could not be saved locally. Download a copy to keep it.").waitFor({ state: "visible" });
  assert.equal(await mid.page.evaluate(() => document.documentElement.dataset.state), "failed");
  assert.equal(await midForm.getByRole("textbox").inputValue(), "Draft preserved on conflict");
  await mid.page.unroute("**/games/*/save");
  await mid.page.unroute("**/games/*/call");
});

async function openPublicSave(t: TestContext, world = "haruka-academy", server?: DemoServer) {
  const app = await openApp(t, { browser, ...(server ? { server } : { serverOptions: { args: ["--public"] } }), allowHttpErrors: true });
  const id = await createAndOpenGame(app.page, world);
  await finishSetupChoices(app.page);
  return { ...app, id, input: app.page.locator("[data-slot=composer-input]") };
}

test("public restore handles stop during restore/replay and preserves bag edits and drafts", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  for (const phase of ["restore", "replay"] as const) {
    const { page, context, assertClean, id, input } = await openPublicSave(t, "haruka-academy", server);
    await waitForIdb(page, 2, id);
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), delivered = Promise.withResolvers<void>();
    const calls: string[] = [];
    page.on("request", (req) => { if (/\/(call|stop)$/.test(req.url())) calls.push(new URL(req.url()).pathname); });
    await page.route(phase === "restore" ? "**/restore" : "**/games/*/call", async (r) => {
      if (r.request().url().endsWith("/" + id + "/call")) return r.continue();
      held.resolve();
      await release.promise;
      if (phase === "restore") return r.continue();
      await r.fulfill({ response: await r.fetch() });
      delivered.resolve();
    });
    await context.clearCookies();
    await input.fill("Stopped action");
    await input.press("Enter");
    await held.promise;
    await input.fill("Next draft");
    try {
      const stopped = phase === "replay" && page.waitForResponse("**/games/*/stop");
      await page.locator(".composer-form .stop").click();
      if (stopped) assert.equal((await stopped).status(), 200);
    } finally { release.resolve(); }
    if (phase === "replay") await delivered.promise;
    await waitForRestore(page, id);
    const current = page.url().split("#/")[1]!;
    assert.deepEqual(calls, phase === "replay" ? [`/games/${id}/call`, `/games/${current}/call`, `/games/${current}/stop`] : [`/games/${id}/call`]);
    await reloadGame(page);
    assert.equal(await page.locator(".story .said-text").count(), 0);
    assert.equal(await input.inputValue(), "Stopped action\nNext draft");
    await sendAnswer(page, "Stopped action");
    assert.deepEqual(await page.locator(".story .said-text").allTextContents(), ["Stopped action"]);
    await assertClean();
  }

  // Keep bag replay on a fresh public server so per-IP rate limits stay comfortably below 120 req/min.
  const bag = await openPublicSave(t, "lantern-barrow");
  const aside = await prepareBagEdit(bag.page);
  await waitForIdb(bag.page, 3, bag.id, "Inspect the barrow");
  await bag.context.clearCookies();
  await aside.getByRole("button", { name: /^Unequip / }).first().click();
  await waitForRestore(bag.page, bag.id);
  assert.equal(await bag.input.inputValue(), "Edited action");
  await bag.input.press("Escape");
  assert.equal(await bag.input.inputValue(), "Next action");
  await reloadGame(bag.page);
  assert.equal(await bag.input.inputValue(), "Next action");
  await bag.assertClean();
});

test("public restore preserves interrupted rewrites across 503 and ordinary drafts across settings replay & old URLs", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  const { page, context, assertClean, id, input } = await openPublicSave(t, "haruka-academy", server);
  await sendAnswer(page, "Original");
  const steps = await waitForIdb(page, 3, id, "Original");
  await undo(page);
  await input.fill("Parent draft");
  await switchBranch(page);
  await waitForIdb(page, steps + 2, id);
  await page.locator(".story .said-edit").last().click();
  await input.fill("Unsent revision");
  await context.clearCookies();
  const next = Promise.withResolvers<void>();
  await page.route("**/games/*/events*", async (route) => { next.resolve(); return route.fulfill({ status: 503, body: "" }); }, { times: 1 });
  await input.press("Enter");
  await next.promise;
  assert.notEqual(page.url().split("#/")[1], id);
  const retry = page.getByRole("button", { name: "Try again" });
  await retry.waitFor();
  assert.equal(await page.locator("[data-slot=composer-send]").isDisabled(), true);
  assert.equal(await page.locator(".editing-rewind").isDisabled(), true);
  await input.press("Enter");
  await retry.click();
  await waitForState(page, ["idle", "failed"]);
  assert.equal(await page.locator(".story .said-text").count(), 0);
  await assertParkedEdit(page, "Unsent revision", "Parent draft");
  await assertClean();

  const set = await openPublicSave(t, "haruka-academy", server);
  await sendAnswer(set.page, "First turn");
  const sSteps = await waitForIdb(set.page, 3, set.id, "First turn");
  const draft = "Before adjusting.\n\nStill here.";
  const oldUrl = set.page.url();
  await set.input.fill(draft);
  const sheet = await openGameSettings(set.page);
  await set.context.clearCookies();
  await sheet.locator('[id^="game-plugin-"]').first().click();
  await waitForRestore(set.page, set.id);
  await waitForIdb(set.page, sSteps + 1, set.page.url().split("#/")[1]);
  assert.equal(await set.input.inputValue(), draft);
  await reloadGame(set.page);
  assert.equal(await set.input.inputValue(), draft);
  const currentUrl = set.page.url();
  await set.input.fill("Draft on the restored save");
  await set.page.goto(oldUrl);
  await set.page.waitForFunction((url) => location.href === url && document.documentElement.dataset.state === "idle", currentUrl);
  assert.equal(await set.input.inputValue(), "Draft on the restored save");
  await set.assertClean();
});

test("public restore selects the target branch draft and retries a failed replay identically even when storage is blocked", async (t) => {
  const { page, context, assertClean, id, input } = await openPublicSave(t);
  await sendAnswer(page, "First route");
  await input.fill("First draft");
  await undo(page);
  await sendAnswer(page, "Second route");
  const steps = await waitForIdb(page, 3, id, "Second route");
  const pattern = "**/games/*/call";
  const offline = { ok: false, error: { code: "unavailable", retryable: true, message: "offline" } };
  const retry = page.locator('[data-slot="alert"]').getByRole("button", { name: "Try again" });
  const retryAfterRestore = async (send: () => Promise<void>, draft: string) => {
    await context.clearCookies();
    const calls: unknown[] = [];
    await page.route(pattern, (route) => {
      calls.push(route.request().postDataJSON());
      return calls.length === 2 ? route.fulfill({ json: offline }) : route.continue();
    });
    await send();
    await retry.waitFor();
    assert.equal(await input.inputValue(), draft);
    await retry.click();
    await waitForState(page, "idle");
    assert.deepEqual(calls, Array(3).fill(calls[0]), "retry must match the failed operation, payload, request and head");
    await page.unroute(pattern);
  };
  await page.route(pattern, (route) => route.fulfill({ json: offline }), { times: 1 });
  await input.fill("Second draft");
  await input.press("Enter");
  await retry.waitFor();
  await retryAfterRestore(() => page.locator(".reply-versions").last().getByRole("button", { name: "Previous version" }).click(), "Second draft");
  await page.locator(".story .said-text", { hasText: "First route" }).waitFor();
  assert.equal(await input.inputValue(), "First draft");
  const restored = page.url().split("#/")[1]!;
  assert.notEqual(restored, id);
  await waitForIdb(page, steps + 1, restored);

  await retryAfterRestore(() => input.press("Enter"), "First draft");
  await page.locator(".story .said-text", { hasText: "First draft" }).waitFor();
  await waitForIdb(page, steps + 2, undefined, "First draft");
  await page.evaluate(() => {
    Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("Blocked", "SecurityError"); } });
  });
  await input.fill("Memory only");
  await retryAfterRestore(() => input.press("Enter"), "Memory only");
  assert.deepEqual(await page.locator(".story .said-text").allTextContents(), ["First route", "First draft", "Memory only"]);
  await assertClean();
});

test("multi-tab concurrency: Web Locks restore, Home delete broadcast, remapped-before-404 exact request+draft, Home/drawer sync, save-conflict Retry, clear-title race, >8 aliases", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  const { page: tabA, context, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await mountSavesMod(context);

  await startDemoGame(tabA, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const gameId = tabA.url().split("#/")[1]!;
  await waitForIdb(tabA, 2, undefined, "I am Ash");
  const snapshotOld = await tabA.evaluate(async (id) => (await fetch(`/games/${encodeURIComponent(id)}/save`)).json(), gameId);

  const tabB = await context.newPage();
  await tabB.goto(`${server.url}/#/${encodeURIComponent(gameId)}`, { waitUntil: "domcontentloaded" });
  await waitForState(tabB, "idle");
  await sendAnswer(tabB, "Tab B newer turn");
  const newerSteps = await waitForIdb(tabB, snapshotOld.steps.length + 1, undefined, "Tab B newer turn");

  // Stale write & divergent fork conflict guard.
  await tabA.route(`**/games/${gameId}/save`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotOld) }));
  assert.equal((await tabA.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).persistLiveSave(id, "mistport"), gameId)).saved, true);
  await tabA.unroute(`**/games/${gameId}/save`);
  assert.equal((await readIdbSaves(tabB))[0]!.stepCount, newerSteps);

  const diverged = structuredClone(snapshotOld);
  while (diverged.steps.length < newerSteps) { const prev = diverged.steps.at(-1)!; diverged.steps.push({ ...prev, seq: prev.seq + 1, parent: prev.seq, call: { ...prev.call, request: `fork-${prev.seq + 1}` } }); }
  await tabA.route(`**/games/${gameId}/save`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(diverged) }));
  assert.deepEqual(await tabA.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).persistLiveSave(id, "mistport"), gameId), { saved: false, issue: "conflict" });
  await tabA.unroute(`**/games/${gameId}/save`);

  // Save conflict UI Retry cancels prior SSE, preserves diverged IDB record, and never doubles subsequent turns.
  const divergedMarker = "1999-01-01T00:00:00.000Z";
  await tabB.evaluate(async (marker: string) => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("covel-browser-saves", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise<void>((res, rej) => {
      const tx = db.transaction("saves", "readwrite");
      const store = tx.objectStore("saves");
      store.getAll().onsuccess = (e) => { const rec = ((e.target as IDBRequest).result as { save: { steps: { time: string }[] } }[])[0]!; rec.save.steps[0]!.time = marker; store.put(rec); };
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
    db.close();
  }, divergedMarker);
  await sendAnswer(tabB, "Trigger save conflict");
  const conflictAlert = tabB.locator('[data-slot="alert"]', { hasText: /Another tab saved a newer or different version/i });
  await conflictAlert.waitFor({ state: "visible" });
  await conflictAlert.getByRole("button", { name: "Try again" }).click();
  await waitForState(tabB, "idle");
  await conflictAlert.waitFor({ state: "visible" });
  assert.equal((await readIdbSaves(tabB, true))[0]!.save.steps[0]!.time, divergedMarker);
  await Promise.all([
    tabA.waitForResponse((r) => r.url().endsWith("/save")),
    tabB.waitForResponse((r) => r.url().endsWith("/save")),
    sendAnswer(tabB, "Single SSE turn check"),
  ]);
  assert.equal(await tabB.locator(".story .said-text", { hasText: "Single SSE turn check" }).count(), 1);

  // Web Locks concurrent two-tab restore converges on ONE ID, ONE IDB record, ONE server game; Home delete broadcasts both IDs.
  await context.clearCookies();
  const [wlA, wlB] = await Promise.all([
    tabA.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), gameId),
    tabB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), gameId),
  ]);
  assert.equal(wlA.ok && wlB.ok && wlA.id === wlB.id, true);
  assert.equal((await readIdbSaves(tabB)).length === 1 && (await serverGames(tabB)).length === 1, true);

  await tabA.goto(`${server.url}/#/${encodeURIComponent(wlA.id!)}`, { waitUntil: "domcontentloaded" });
  await waitForState(tabA, "idle");
  const deletedBroadcast = tabA.evaluate(() => new Promise<string[]>((resolve) => {
    const ch = new BroadcastChannel("covel-saves");
    ch.onmessage = ({ data }: MessageEvent<{ type: string; ids?: string[] }>) => { if (data?.type === "deleted" && data.ids) { ch.close(); resolve(data.ids); } };
  }));
  await tabB.goto(server.url, { waitUntil: "domcontentloaded" });
  await tabB.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await tabB.locator('[data-slot="saves-list"]').getByRole("button", { name: "Delete" }).click();
  await tabB.locator('[data-slot="confirm-dialog"]').getByRole("button", { name: "Delete" }).click();
  const delIds = await deletedBroadcast;
  assert.ok(delIds.includes(wlA.id!) && delIds.includes(gameId));
  await tabA.getByText("This game has been deleted.").waitFor({ state: "visible" });

  // Clearing title to "" before first persistLiveSave does NOT fall back to initialTitle.
  const clearId = "clear-title-before-first";
  await tabB.route(`**/games/${clearId}/save`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotOld) }));
  await tabB.evaluate(async (id) => { const m = await import("/__test/browser-saves.js" as string); await m.renameBrowserSave(id, ""); await m.persistLiveSave(id, "mistport", "StaleInitialTitle"); }, clearId);
  await tabB.unroute(`**/games/${clearId}/save`);
  assert.equal((await readIdbSaves(tabB)).find((r) => r.id === clearId)?.title, undefined);

  // Concurrent remapped broadcast before 404 keeps exact request ID, locks sending during slow /start, preserves async draft, syncs Home/Adjust, & >8 aliases!
  const raceApp = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  await mountSavesMod(raceApp.context);
  await startDemoGame(raceApp.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const rOldId = raceApp.page.url().split("#/")[1]!;
  await waitForIdb(raceApp.page, 2, rOldId, "I am Ash");
  const raceTabB = await raceApp.context.newPage();
  await raceTabB.goto(server.url, { waitUntil: "domcontentloaded" });
  await raceApp.context.clearCookies();

  const paused404 = Promise.withResolvers<void>(), hit404 = Promise.withResolvers<void>();
  const startGate = Promise.withResolvers<void>(), startSeen = Promise.withResolvers<void>();
  let oldRequestId = ""; const replayedRequests: string[] = []; let interceptStartOnce = true;
  await raceApp.page.route("**/games/*/call", async (route) => {
    const payload = JSON.parse(route.request().postData() ?? "{}") as { request?: string };
    if (route.request().url().includes(rOldId)) { oldRequestId = payload.request ?? ""; hit404.resolve(); await paused404.promise; return route.continue(); }
    replayedRequests.push(payload.request ?? "");
    return route.continue();
  });
  await raceApp.page.route("**/start*", async (route) => {
    if (interceptStartOnce) { interceptStartOnce = false; startSeen.resolve(); await startGate.promise; }
    return route.continue();
  });
  const rForm = raceApp.page.locator('form[data-slot="composer"]');
  await rForm.getByRole("textbox").fill("Turn during remap race");
  await rForm.locator('button[type="submit"]').click();
  await hit404.promise;
  await rForm.getByRole("textbox").fill("Draft before start");
  const restoredByB = (await raceTabB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), rOldId)) as { ok: true; id: string };
  await raceApp.page.waitForTimeout(80);
  paused404.resolve();
  await startSeen.promise;
  assert.equal(await rForm.locator('button[type="submit"]').isHidden(), true);
  await rForm.getByRole("textbox").fill("Draft typed during async /start!");
  startGate.resolve();
  await raceApp.page.waitForFunction((newId) => location.hash.slice(2) === newId && document.documentElement.dataset.state === "idle", restoredByB.id);
  assert.deepEqual(replayedRequests, [oldRequestId]);
  assert.equal(await rForm.getByRole("textbox").inputValue(), "Draft typed during async /start!");
  await raceApp.page.unroute("**/start*");
  await raceApp.page.unroute("**/games/*/call");

  // Home dialog-open broadcast refreshes on Cancel + Adjust drawer close/reopen keeps state.info.games synced!
  await raceTabB.goto(server.url, { waitUntil: "domcontentloaded" });
  await raceTabB.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await raceTabB.locator('[data-slot="saves-list"]').getByRole("button", { name: "Delete" }).first().click();
  const homeDelDlg = raceTabB.locator('[data-slot="confirm-dialog"]');
  await homeDelDlg.waitFor({ state: "visible" });
  const raceDrawer = await openGameSettings(raceApp.page);
  await raceDrawer.getByRole("button", { name: "Rename" }).click();
  await raceDrawer.getByRole("textbox", { name: "Save name" }).fill("Deferred Home Title");
  await raceDrawer.locator("form").getByRole("button", { name: "Save" }).click();
  await raceDrawer.getByText("Deferred Home Title").waitFor({ state: "visible" });
  await raceDrawer.getByRole("button", { name: "Close" }).click();
  await raceTabB.waitForTimeout(80);
  await homeDelDlg.getByRole("button", { name: "Cancel" }).click();
  await raceTabB.locator('[data-slot="saves-list"]').getByText("Deferred Home Title").waitFor({ state: "visible" });

  const secondId = await raceTabB.evaluate(async () => ((await (await fetch("/games", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "mistport", language: "en" }) })).json()) as { id: string }).id);
  await raceApp.page.reload({ waitUntil: "domcontentloaded" });
  await waitForState(raceApp.page, "idle");
  const syncDrawer = await openGameSettings(raceApp.page);
  assert.equal(await syncDrawer.locator("section", { hasText: "Saves" }).locator('[data-slot="surface-card"]').count(), 2);
  await removeViaMod(raceTabB, secondId);
  await raceApp.page.waitForFunction(() => [...document.querySelectorAll('[data-slot="sheet-content"] section')].find((s) => s.textContent?.includes("Saves"))?.querySelectorAll('[data-slot="surface-card"]').length === 1);
  await syncDrawer.getByRole("button", { name: "Close" }).click();
  const [syncDrawer2] = await Promise.all([openGameSettings(raceApp.page), raceApp.page.waitForResponse((r) => r.url().includes("/start") && r.status() === 200)]);
  assert.equal(await syncDrawer2.locator("section", { hasText: "Saves" }).locator('[data-slot="surface-card"]').count(), 1);
  await syncDrawer2.getByRole("button", { name: "Close" }).click();

  // Stale-Home delete on old alias X deletes Y on BOTH server & IDB, and >8 aliases stay durably tombstoned.
  assert.equal(await removeViaMod(raceTabB, rOldId), undefined);
  assert.deepEqual(await serverGames(raceTabB), []);

  await tabB.evaluate(async (baseId) => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("covel-browser-saves", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const tx = db.transaction("saves", "readwrite");
    const store = tx.objectStore("saves");
    const cur = await new Promise<Record<string, unknown>>((res) => { store.get(baseId).onsuccess = (e) => res((e.target as IDBRequest).result as Record<string, unknown>); });
    store.delete(baseId);
    store.put({ ...cur, id: "latest-10", aliases: [baseId, ...Array.from({ length: 10 }, (_, i) => `old-alias-${i}`)] });
    await new Promise<void>((res) => { tx.oncomplete = () => res(); });
    db.close();
  }, clearId);
  await tabB.evaluate(async () => (await import("/__test/browser-saves.js" as string)).removeBrowserSave("latest-10"));
  const tomb10 = (await readIdbSaves(tabB, true)).find((r) => r.id === "latest-10");
  assert.ok(tomb10?.deleted && tomb10.aliases?.includes("old-alias-0"));
  await assertClean();
});

test("Hardening: no-Web-Locks IDB lease & rev/rename/delete races, quota live/offline/empty download + delete dialog, stale step-N-1 guard, cleanup retry, throwing getters, phone zh-CN eviction, private API spies", async (t) => {
  const pubServer = await startServer(t, { args: ["--public"] });

  // 1. No Web Locks IDB lease (only 1 /restore) + rev advance conflict + stale rename/delete racing with migration.
  const nlCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => nlCtx.close());
  await mountSavesMod(nlCtx);
  await nlCtx.addInitScript(() => { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); });
  const nlA = await nlCtx.newPage();
  const nlB = await nlCtx.newPage();
  await nlA.goto(pubServer.url, { waitUntil: "domcontentloaded" });
  await startDemoGame(nlA, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const nlId = nlA.url().split("#/")[1]!;
  await waitForIdb(nlA, 2);
  await nlB.goto(pubServer.url, { waitUntil: "domcontentloaded" });
  await nlCtx.clearCookies();

  let serverRestoreHits = 0;
  await nlCtx.route("**/restore", (r) => { serverRestoreHits++; return r.continue(); });
  const [resA, resB] = await Promise.all([
    nlA.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), nlId),
    nlB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), nlId),
  ]);
  await nlCtx.unroute("**/restore");
  assert.equal(resA.ok && resB.ok && resA.id === resB.id && serverRestoreHits === 1, true);
  assert.equal(await nlB.evaluate(async (id) => (await fetch(`/games/${encodeURIComponent(id)}/save`)).status, resA.id!), 200);

  await nlCtx.clearCookies();
  const revGate = Promise.withResolvers<void>(), waitRev = Promise.withResolvers<void>();
  await nlA.route("**/restore", async (r) => { waitRev.resolve(); await revGate.promise; return r.continue(); });
  const pRev = nlA.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), resA.id!);
  await waitRev.promise;
  await nlB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).renameBrowserSave(id, "Advanced Rev"), resA.id!);
  revGate.resolve();
  assert.deepEqual(await pRev, { ok: false, code: "conflict" });
  await nlA.unroute("**/restore");
  assert.deepEqual(await serverGames(nlB), []);

  const renGate = Promise.withResolvers<void>(), waitRen = Promise.withResolvers<void>();
  await nlA.route(`**/games/${resA.id!}/rename`, async (r) => { waitRen.resolve(); await renGate.promise; return r.continue(); });
  const pStaleRen = nlA.evaluate(async (oldId) => {
    const mod = await import("/__test/browser-saves.js" as string);
    return mod.renameBrowserSave(oldId, "Retried On Y", async (tid: string, title: string) => {
      const r = await fetch(`/games/${encodeURIComponent(tid)}/rename`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
      return r.ok ? { ok: true } : { ok: false, code: "not_found", status: r.status };
    });
  }, resA.id!);
  await waitRen.promise;
  const migY = (await nlB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), resA.id!)) as { ok: true; id: string };
  renGate.resolve();
  assert.deepEqual(await pStaleRen, { ok: true, id: migY.id });
  await nlA.unroute(`**/games/${resA.id!}/rename`);
  assert.equal((await serverGames(nlB)).find((g) => g.id === migY.id)?.title, "Retried On Y");

  await nlCtx.clearCookies();
  const delGate = Promise.withResolvers<void>(), waitDel = Promise.withResolvers<void>();
  await nlA.route(`**/games/${migY.id}/remove`, async (r) => { waitDel.resolve(); await delGate.promise; return r.continue(); });
  const pStaleDel = removeViaMod(nlA, migY.id);
  await waitDel.promise;
  await nlB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), migY.id);
  delGate.resolve();
  assert.equal(await pStaleDel, undefined);
  await nlA.unroute(`**/games/${migY.id}/remove`);
  assert.deepEqual(await serverGames(nlB), []);

  // 2. Quota failure: live /save download -> offline 503 IDB fallback ("Last backup") -> cleanup 500 retry -> in-game quota Delete -> empty IDB download failure toast!
  const qCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US", acceptDownloads: true });
  t.after(() => qCtx.close());
  await mountSavesMod(qCtx);
  await qCtx.addInitScript(() => {
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: unknown[]) {
      if (this.name === "saves" && (window as unknown as { __forceQuota?: boolean }).__forceQuota) throw new DOMException("full", "QuotaExceededError");
      return origPut.apply(this, args as [unknown, IDBValidKey?]);
    };
  });
  const qPage = await qCtx.newPage();
  const qErrors: string[] = [];
  qPage.on("pageerror", (e) => qErrors.push(e.message));
  await qPage.goto(pubServer.url, { waitUntil: "domcontentloaded" });
  await startDemoGame(qPage, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await sendAnswer(qPage, "Turn saved in IDB");
  const qId = qPage.url().split("#/")[1]!;
  await waitForIdb(qPage, 3, qId, "Turn saved in IDB");

  await qPage.evaluate(() => { (window as unknown as { __forceQuota?: boolean }).__forceQuota = true; });
  await sendAnswer(qPage, "Latest turn after quota");
  const quotaAlert = qPage.locator('[data-slot="alert"]', { hasText: /Browser storage is full/i });
  await quotaAlert.waitFor({ state: "visible" });
  const [liveDl] = await Promise.all([qPage.waitForEvent("download"), quotaAlert.getByRole("button", { name: "Download" }).click()]);
  assert.ok((await readFile((await liveDl.path())!, "utf8")).includes("Latest turn after quota"));

  await qPage.route("**/games/*/save", (r) => r.fulfill({ status: 503, body: "offline" }));
  const [fbDl] = await Promise.all([qPage.waitForEvent("download"), quotaAlert.getByRole("button", { name: "Download" }).click()]);
  const fbJson = await readFile((await fbDl.path())!, "utf8");
  assert.ok(
    fbJson.includes("Turn saved in IDB") && !fbJson.includes("Latest turn after quota"),
    `fallback save mismatch: len=${fbJson.length} hasTurn=${fbJson.includes("Turn saved in IDB")} hasQuota=${fbJson.includes("Latest turn after quota")}`,
  );
  await qPage.getByText("Last backup", { exact: true }).waitFor({ state: "visible" });
  await qPage.unroute("**/games/*/save");

  await qCtx.clearCookies();
  await qPage.route("**/games/*/remove", (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "internal", message: "boom", retryable: false } }) }));
  assert.deepEqual(await qPage.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), qId), { ok: false, code: "unavailable" });
  await qPage.unroute("**/games/*/remove");
  assert.deepEqual(await qPage.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), qId), { ok: false, code: "browser_save_quota" });
  assert.deepEqual(await serverGames(qPage), []);

  await qPage.evaluate(() => { (window as unknown as { __forceQuota?: boolean }).__forceQuota = false; });
  await qPage.goto(`${pubServer.url}/#/${encodeURIComponent(qId)}`, { waitUntil: "domcontentloaded" });
  await waitForState(qPage, "idle");
  await qPage.evaluate(() => { (window as unknown as { __forceQuota?: boolean }).__forceQuota = true; });
  await qPage.locator('.game header [data-slot="dropdown-menu-trigger"]').last().click();
  await qPage.getByRole("menuitem", { name: "Delete" }).click();
  const delDlg = qPage.locator('[data-slot="confirm-dialog"]');
  await delDlg.getByRole("button", { name: "Delete" }).click();
  await delDlg.getByText("Browser storage is full, so this step could not be saved locally. Download a copy to keep it.").waitFor({ state: "visible" });
  assert.equal((await readIdbSaves(qPage)).length, 1);
  await qPage.evaluate(() => { (window as unknown as { __forceQuota?: boolean }).__forceQuota = false; });
  await delDlg.getByRole("button", { name: "Delete" }).click();
  await qPage.getByText("This game has been deleted.").waitFor({ state: "visible" });
  assert.equal((await readIdbSaves(qPage)).length, 0);

  // Trigger quota alert with IDB record present, THEN clear IDB + 503 /save -> Download shows failure toast instead of no-op!
  await qPage.goto(pubServer.url, { waitUntil: "domcontentloaded" });
  await startDemoGame(qPage, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await waitForIdb(qPage, 2);
  await qPage.evaluate(() => { (window as unknown as { __forceQuota?: boolean }).__forceQuota = true; });
  await sendAnswer(qPage, "Quota turn before clear");
  await quotaAlert.waitFor({ state: "visible" });
  await clearIdbSaves(qPage);
  await qPage.route("**/games/*/save", (r) => r.fulfill({ status: 503, body: "offline" }));
  await quotaAlert.getByRole("button", { name: "Download" }).click();
  await qPage.getByText(/Could not write the file/i).waitFor({ state: "visible" });
  await qPage.unroute("**/games/*/save");
  assert.deepEqual(qErrors, []);

  // 3. Stale step N-1 delayed 200 GET /save MUST NOT clear step N's exhausted-retry warning.
  const retryApp = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  await startDemoGame(retryApp.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await waitForIdb(retryApp.page, 2);
  const oldSaveGate = Promise.withResolvers<void>();
  let oldSaveHeld = false, stepNSaveCount = 0;
  await retryApp.page.route("**/games/*/save", async (route) => {
    if (!oldSaveHeld) { oldSaveHeld = true; const resp = await route.fetch(); await oldSaveGate.promise; return route.fulfill({ response: resp }); }
    stepNSaveCount++;
    return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "unavailable", message: "down", retryable: true } }) });
  });
  await sendAnswer(retryApp.page, "Step N-1 delayed save");
  await sendAnswer(retryApp.page, "Step N failing save");
  await retryApp.page.getByText("Browser storage is unavailable here. Download your game to keep it.").waitFor({ state: "visible" });
  assert.equal(stepNSaveCount, 4);
  oldSaveGate.resolve();
  await retryApp.page.waitForTimeout(150);
  assert.equal(await retryApp.page.getByText("Browser storage is unavailable here. Download your game to keep it.").isVisible(), true);
  await retryApp.page.unroute("**/games/*/save");

  // 4. Throwing indexedDB/navigator.locks degrade cleanly; phone zh-CN mid-game cookie eviction restores & completes turn!
  const throwCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => throwCtx.close());
  await throwCtx.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { get() { throw new DOMException("denied", "SecurityError"); } });
    Object.defineProperty(navigator, "locks", { get() { throw new DOMException("denied", "SecurityError"); } });
  });
  const throwPage = await throwCtx.newPage();
  const throwErrors: string[] = [];
  throwPage.on("pageerror", (e) => throwErrors.push(e.message));
  await throwPage.goto(pubServer.url, { waitUntil: "domcontentloaded" });
  await startDemoGame(throwPage, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await throwPage.getByText("Browser storage is unavailable here. Download your game to keep it.").waitFor({ state: "visible" });
  assert.deepEqual(throwErrors, []);

  const phone = await openApp(t, { browser, serverOptions: { args: ["--public"] }, viewport: VIEWPORTS.phone, locale: "zh-CN", allowHttpErrors: true });
  await createAndOpenGame(phone.page, "mistport", { language: "zh" });
  await finishSetupChoices(phone.page);
  await sendAnswer(phone.page, "\u67e5\u770b\u6808\u6865\u4e0a\u7684\u98ce\u706f");
  const origPhoneUrl = phone.page.url();
  await waitForIdb(phone.page, 2, undefined, "\u67e5\u770b\u6808\u6865\u4e0a\u7684\u98ce\u706f");
  await phone.context.clearCookies();
  await sendAnswer(phone.page, "\u6cbf\u7740\u7801\u5934\u5411\u949f\u5854\u8d70\u53bb");
  assert.notEqual(phone.page.url(), origPhoneUrl);
  await assertNoOverflow(phone.page, "phone zh-CN restored public game");
  await phone.assertClean();

  // 5. Private mode asserts ZERO accesses to indexedDB, BroadcastChannel, and navigator.locks BEFORE and AFTER Home navigation!
  const privServer = await startServer(t);
  const privCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => privCtx.close());
  await privCtx.addInitScript(() => {
    const counts = { idb: 0, channel: 0, locks: 0 };
    (window as unknown as { __privApiCounts: typeof counts }).__privApiCounts = counts;
    const origIdb = Object.getOwnPropertyDescriptor(window, "indexedDB")?.get ?? Object.getOwnPropertyDescriptor(Window.prototype, "indexedDB")?.get;
    if (origIdb) Object.defineProperty(window, "indexedDB", { get() { counts.idb++; return origIdb.call(this); } });
    const OrigBC = window.BroadcastChannel;
    if (OrigBC) Object.defineProperty(window, "BroadcastChannel", { get() { counts.channel++; return OrigBC; } });
    const origLocks = Object.getOwnPropertyDescriptor(Navigator.prototype, "locks")?.get;
    if (origLocks) Object.defineProperty(navigator, "locks", { get() { counts.locks++; return origLocks.call(this); } });
  });
  const privPage = await privCtx.newPage();
  const privErrors: string[] = [];
  privPage.on("pageerror", (e) => privErrors.push(e.message));
  await privPage.goto(privServer.url, { waitUntil: "domcontentloaded" });
  await startDemoGame(privPage, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await sendAnswer(privPage, "Walk to the pier");
  await undo(privPage);
  const privDrawer = await openGameSettings(privPage);
  await privDrawer.getByRole("button", { name: "Rename" }).click();
  await privDrawer.getByRole("textbox", { name: "Save name" }).fill("Private Run");
  await privDrawer.locator("form").getByRole("button", { name: "Save" }).click();
  await privDrawer.getByText("Private Run").waitFor({ state: "visible" });
  await privDrawer.getByRole("button", { name: "Close" }).click();
  assert.deepEqual(await privPage.evaluate(() => (window as unknown as { __privApiCounts: unknown }).__privApiCounts), { idb: 0, channel: 0, locks: 0 });
  await privPage.goto(privServer.url, { waitUntil: "domcontentloaded" });
  await privPage.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await privPage.locator('[data-slot="saves-list"]').getByRole("button", { name: "Delete" }).click();
  await privPage.locator('[data-slot="confirm-dialog"]').getByRole("button", { name: "Delete" }).click();
  await privPage.waitForTimeout(120);
  assert.deepEqual(await privPage.evaluate(() => (window as unknown as { __privApiCounts: unknown }).__privApiCounts), { idb: 0, channel: 0, locks: 0 });
  assert.deepEqual(privErrors, []);
});

test("public idle eviction (maxVisitors: 1), server restart auto-restore, missed idle event offline, and cleared-IDB warning + Continue stop", async (t) => {
  let clock = 1_000_000;
  let visitors = await createPublicVisitors({ maxVisitors: 1, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5 });
  let web = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(web, "listening");
  const port = (web.address() as AddressInfo).port;
  t.after(() => new Promise<void>((done) => { web.closeAllConnections(); web.close(() => done()); }));
  const server: DemoServer = { url: `http://127.0.0.1:${port}`, port, dir: "", gamesPath: "", modelsPath: "", packsDir: "", stop: async () => {} };

  const a = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  await startDemoGame(a.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const firstId = a.page.url().split("#/")[1]!;
  await waitForIdb(a.page, 2);
  assert.equal(visitors.stats().visitors, 1);

  const form = a.page.locator('form[data-slot="composer"]');
  await form.getByRole("textbox").fill("Unsent note before idle");
  clock += 31 * 60_000;
  assert.equal(visitors.sweep(), 1);
  assert.equal(visitors.stats().visitors, 0);
  await a.page.getByText(/Session paused after inactivity/i).waitFor({ state: "visible" });
  assert.equal(await form.getByRole("textbox").inputValue(), "Unsent note before idle");

  // Wait past reconnect interval -> idle Tab A does NOT reclaim visitor slot; Visitor B plays with maxVisitors: 1!
  await a.page.waitForTimeout(2600);
  clock += 31 * 60_000;
  visitors.sweep();
  assert.equal(visitors.stats().visitors, 0);
  const b = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await startDemoGame(b.page, { world: "Mistport: Quiet Fog", intro: "I am Visitor B" });
  assert.equal(visitors.stats().visitors, 1);
  await b.assertClean();

  clock += 31 * 60_000;
  assert.equal(visitors.sweep(), 1);
  await form.locator('button[type="submit"]').click();
  await a.page.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle" && [...document.querySelectorAll(".story .said-text")].some((n) => n.textContent === "Unsent note before idle"), firstId);
  const resumedId = a.page.url().split("#/")[1]!;
  await waitForIdb(a.page, 3, resumedId, "Unsent note before idle");

  // Ordinary server restart on same port auto-restores without player action.
  await new Promise<void>((res, rej) => { web.close((err) => (err ? rej(err) : res())); web.closeAllConnections(); });
  visitors = await createPublicVisitors({ maxVisitors: 1, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5 });
  web = createWeb({ public: visitors }).listen(port, "127.0.0.1");
  await once(web, "listening");
  await a.page.waitForFunction((prevId) => location.hash.slice(2) !== prevId && document.documentElement.dataset.state === "idle", resumedId);
  assert.match((await a.page.locator(".game").textContent()) ?? "", /Unsent note before idle/);

  // Missed idle event while offline pauses cleanly with 0 auto /restore and keeps visitor slot free.
  let restoreHitsWhileOffline = 0;
  await a.page.route("**/restore", (r) => { restoreHitsWhileOffline += 1; return r.continue(); });
  web.closeAllConnections();
  await a.page.getByText(/Connection lost/i).waitFor({ state: "visible" });
  clock += 31 * 60_000;
  assert.equal(visitors.sweep(), 1);
  await a.page.getByText(/Session paused after inactivity/i).waitFor({ state: "visible" });
  await a.page.waitForTimeout(2600);
  assert.equal(restoreHitsWhileOffline === 0 && visitors.stats().visitors === 0, true);
  await a.page.unroute("**/restore");

  // Real stale session without reload: SavesPanel, Delete dialog, and Home fall back to IDB with explicit backup timestamp (404 -> backup).
  await a.page.locator('[data-slot="alert"]', { hasText: /Session paused after inactivity/i }).getByRole("button", { name: "Continue" }).click();
  await waitForState(a.page, "idle");
  const expectStaleFallback = async (trigger: () => Promise<void>) => {
    const [resp, dl] = await Promise.all([
      a.page.waitForResponse((r) => r.url().endsWith("/save") && r.status() === 404),
      a.page.waitForEvent("download"),
      trigger(),
    ]);
    assert.equal(resp.status(), 404);
    const saved = await readFile((await dl.path())!, "utf8");
    assert.ok(saved.includes("Unsent note before idle"), "stale fallback must download the local IDB backup");
    const toast = a.page.locator('[data-slot="toast"]', { hasText: "Last backup" }).last();
    await toast.waitFor({ state: "visible" });
    assert.match((await toast.textContent()) ?? "", /\d{4}/);
  };
  const sheet = await openGameSettings(a.page);
  clock += 31 * 60_000;
  assert.equal(visitors.sweep(), 1);
  await expectStaleFallback(() => sheet.getByRole("link", { name: "Download" }).first().click());
  await sheet.locator("section", { hasText: "Saves" }).getByRole("button", { name: "Delete" }).first().click();
  const delDlg = a.page.locator('[data-slot="confirm-dialog"]');
  await delDlg.waitFor({ state: "visible" });
  await expectStaleFallback(() => delDlg.getByRole("link", { name: "Download" }).click());
  await delDlg.getByRole("button", { name: "Cancel" }).click();
  await delDlg.waitFor({ state: "detached" });
  await sheet.getByRole("button", { name: "Close" }).click();
  await sheet.waitFor({ state: "detached" });

  await a.page.locator('[data-slot="alert"]', { hasText: /Session paused after inactivity/i }).getByRole("button", { name: "Continue" }).click();
  await waitForState(a.page, "idle");
  const beforeHomeId = a.page.url().split("#/")[1]!;
  await a.page.locator(".game header .back-link").click();
  const homeSaves = a.page.locator('[data-slot="saves-list"]');
  await homeSaves.waitFor({ state: "visible" });
  clock += 31 * 60_000;
  assert.equal(visitors.sweep(), 1);
  await expectStaleFallback(() => homeSaves.getByRole("link", { name: "Download" }).first().click());
  await homeSaves.locator("[data-game-id] button").first().click();
  await a.page.locator('[data-slot="alert"]', { hasText: /Session paused after inactivity/i }).getByRole("button", { name: "Continue" }).click();
  await waitForRestore(a.page, beforeHomeId);

  // Cleared IndexedDB while live page open -> next turn warns + offers live /save download -> idle Continue stops looping with "Not found"!
  await clearIdbSaves(a.page);
  await sendAnswer(a.page, "Turn after IDB wipe");
  const saveAlert = a.page.locator('[data-slot="alert"]', { hasText: /Browser storage is unavailable here/i });
  await saveAlert.waitFor({ state: "visible" });
  assert.equal((await readIdbSaves(a.page, true)).length, 0);
  const [liveDl] = await Promise.all([a.page.waitForEvent("download"), saveAlert.getByRole("button", { name: "Download" }).click()]);
  assert.ok((await readFile((await liveDl.path())!, "utf8")).includes("Turn after IDB wipe"));

  clock += 31 * 60_000;
  assert.equal(visitors.sweep(), 1);
  const idleAlert = a.page.locator('[data-slot="alert"]', { hasText: /Session paused after inactivity/i });
  await idleAlert.waitFor({ state: "visible" });
  await idleAlert.getByRole("button", { name: "Continue" }).click();
  const fatalAlert = a.page.locator('[data-slot="alert"][role="alert"]', { hasText: /Not found/i });
  await fatalAlert.waitFor({ state: "visible" });
  assert.equal(await idleAlert.count(), 0);
  assert.equal(await fatalAlert.getByRole("button", { name: "Continue" }).count(), 0);

  // Stale session + missing local backup in Delete dialog surfaces explicit error toast without downloading.
  let missingDownloaded = false;
  a.page.once("download", () => { missingDownloaded = true; });
  await a.page.getByRole("button", { name: "More" }).click();
  await a.page.getByRole("menuitem", { name: "Delete" }).click();
  await delDlg.waitFor({ state: "visible" });
  const [missResp] = await Promise.all([
    a.page.waitForResponse((r) => r.url().endsWith("/save") && r.status() === 404),
    delDlg.getByRole("link", { name: "Download" }).click(),
  ]);
  assert.equal(missResp.status(), 404);
  const errToast = a.page.locator('[data-slot="toast"]', { hasText: /Could not write the file/i }).last();
  await errToast.waitFor({ state: "visible" });
  assert.match((await errToast.textContent()) ?? "", /Not available right now/);
  assert.equal(missingDownloaded, false);
  await delDlg.getByRole("button", { name: "Cancel" }).click();
  await delDlg.waitFor({ state: "detached" });
  // Filter intentional socket-abort error caused by web.closeAllConnections() before assertClean.
  for (let i = a.errors.length - 1; i >= 0; i--) if (a.errors[i]!.includes("ERR_INCOMPLETE_CHUNKED_ENCODING")) a.errors.splice(i, 1);
  await a.assertClean();
});
});
