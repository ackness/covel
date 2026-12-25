import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { stripTypeScriptTypes } from "node:module";
import type { Browser, BrowserContext, Page } from "playwright";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, openGameSettings, sendAnswer, startDemoGame, startServer, undo, waitForState, type DemoServer } from "./harness.ts";

const BROWSER_SAVES_JS = stripTypeScriptTypes(
  readFileSync(resolve(import.meta.dirname, "../../web/shared/browser-saves.ts"), "utf8"),
);
const APPEARANCE_JS = stripTypeScriptTypes(
  readFileSync(resolve(import.meta.dirname, "../../web/shared/appearance.ts"), "utf8"),
);

async function mountBrowserSavesModule(context: BrowserContext): Promise<void> {
  await context.route("**/__test/browser-saves.js", (route) =>
    route.fulfill({ status: 200, contentType: "text/javascript; charset=utf-8", body: BROWSER_SAVES_JS }),
  );
  await context.route("**/__test/appearance.ts", (route) =>
    route.fulfill({ status: 200, contentType: "text/javascript; charset=utf-8", body: APPEARANCE_JS }),
  );
}

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function readIdbSaves(page: Page, includeDeleted = false): Promise<{ id: string; title?: string; stepCount: number; rev: number; aliases?: string[]; deleted?: boolean }[]> {
  return page.evaluate(
    (allFlag: boolean) =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("covel-browser-saves", 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains("saves")) req.result.createObjectStore("saves", { keyPath: "id" });
        };
        req.onsuccess = () => {
          const tx = req.result.transaction("saves", "readonly");
          const all = tx.objectStore("saves").getAll();
          all.onsuccess = () =>
            resolve(
              all.result
                .filter((r: any) => allFlag || !r.deleted)
                .map((r: any) => ({ id: r.id, title: r.title, stepCount: r.stepCount, rev: r.rev, aliases: r.aliases, deleted: r.deleted })),
            );
          all.onerror = () => reject(all.error);
        };
        req.onerror = () => reject(req.error);
      }),
    includeDeleted,
  );
}

async function waitForIdb(page: Page, minSteps: number): Promise<void> {
  await page.waitForFunction(async (target: number) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open("covel-browser-saves", 1);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains("saves")) r.result.createObjectStore("saves", { keyPath: "id" }); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const list = await new Promise<any[]>((res, rej) => {
      const q = db.transaction("saves", "readonly").objectStore("saves").getAll();
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
    const active = list.filter((r) => !r.deleted);
    return active.length === 1 && active[0]!.stepCount >= target;
  }, minSteps);
}

async function serverGames(page: Page): Promise<{ id: string; title?: string }[]> {
  return page.evaluate(async () => ((await (await fetch("/start")).json()) as { games: { id: string; title?: string }[] }).games);
}

test("public mode auto-saves, downloads, restores on Home/mid-session/rewrite (incl. wrong-branch guard), checks HTTP status on call/SSE, and separates replay+quota notices", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  const { page, context, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });

  await startDemoGame(page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const firstId = page.url().split("#/")[1]!;
  await waitForIdb(page, 2);
  const startSteps = (await readIdbSaves(page))[0]!.stepCount;

  // Auto-save records turns & undo steps cleanly.
  await sendAnswer(page, "Look at the harbor fog");
  await waitForIdb(page, startSteps + 1);
  const beforeUndoSteps = (await readIdbSaves(page))[0]!.stepCount;
  await undo(page);
  await waitForIdb(page, beforeUndoSteps + 1);
  const afterUndoSteps = (await readIdbSaves(page))[0]!.stepCount;
  assert.ok(afterUndoSteps > beforeUndoSteps);

  // Rename via Adjust drawer and verify IndexedDB stores the title.
  const drawer = await openGameSettings(page);
  await drawer.getByRole("button", { name: "Rename" }).click();
  await drawer.getByRole("textbox", { name: "Save name" }).fill("Harbour Run");
  await drawer.locator("form").getByRole("button", { name: "Save" }).click();
  await drawer.getByText("Harbour Run").waitFor({ state: "visible" });
  await drawer.getByRole("button", { name: "Close" }).click();
  await drawer.waitFor({ state: "hidden" });
  await page.waitForTimeout(100);
  assert.equal((await readIdbSaves(page))[0]!.title, "Harbour Run");

  // Evict visitor -> Home lists evicted save, offline Blob download works, and opening restores with title + story & 0 HTTP errors.
  await context.clearCookies();
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await page.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await page.locator('[data-slot="saves-list"]').getByText("Harbour Run").waitFor({ state: "visible" });
  await assertNoOverflow(page, "public home with evicted browser save");

  const [dl] = await Promise.all([page.waitForEvent("download"), page.locator('[data-slot="saves-list"]').getByRole("link", { name: "Download" }).click()]);
  const exported = JSON.parse(await readFile((await dl.path())!, "utf8")) as { covel: number; steps: unknown[] };
  assert.equal(exported.covel, 1);
  assert.equal(exported.steps.length, afterUndoSteps);

  await page.locator('[data-slot="saves-list"] [data-game-id]', { hasText: "Harbour Run" }).locator("button").first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  const restoredId = page.url().split("#/")[1]!;
  assert.notEqual(restoredId, firstId);
  assert.match((await page.locator(".game").textContent()) ?? "", /I am Ash/);
  assert.equal((await readIdbSaves(page))[0]!.title, "Harbour Run");

  // #8 / R2 #7: HTTP 200 domain not_found on /call AND HTTP 503 not_found on /events must NOT trigger auto-restore!
  let restoreCalls = 0;
  await page.route("**/restore", (r) => { restoreCalls++; return r.continue(); });
  let fake200 = true;
  await page.route(`**/games/${restoredId}/call`, (r) => {
    if (fake200) { fake200 = false; return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "not_found", message: "choice closed", retryable: false } }) }); }
    return r.continue();
  });
  await page.locator(".game form").getByRole("textbox").fill("Domain 200 check");
  await page.locator('.game form button[type="submit"]').click();
  await page.getByText("Not found").waitFor({ state: "visible" });
  assert.equal(restoreCalls, 0, "HTTP 200 business not_found must not trigger auto-restore");
  assert.equal(page.url().split("#/")[1], restoredId);
  await page.unroute(`**/games/${restoredId}/call`);
  assertNoErrors();

  // HTTP 503 + not_found on SSE /events must NOT trigger auto-restore either!
  const sse503 = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  await startDemoGame(sse503.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const sseId = sse503.page.url().split("#/")[1]!;
  await waitForIdb(sse503.page, 2);
  let sseRestoreCount = 0;
  await sse503.page.route("**/restore", (r) => { sseRestoreCount++; return r.continue(); });
  let fakeSse503 = true;
  await sse503.page.route(`**/games/${sseId}/events*`, (r) => {
    if (fakeSse503) { fakeSse503 = false; return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "not_found", message: "proxy 503", retryable: true } }) }); }
    return r.continue();
  });
  await sse503.page.reload({ waitUntil: "domcontentloaded" });
  await sse503.page.getByText("Not found").waitFor({ state: "visible" });
  assert.equal(sseRestoreCount, 0, "HTTP 503 with not_found on /events must not trigger auto-restore");
  await sse503.page.unroute(`**/games/${sseId}/events*`);
  await sse503.page.unroute("**/restore");
  await page.unroute("**/restore");

  // #7 / R2 #6: Mid-rewrite eviction carries goto request/parent -> sends replacement on matching head, AND refuses wrong branch!
  const mid = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  await startDemoGame(mid.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await sendAnswer(mid.page, "Original line to edit");
  await waitForIdb(mid.page, 3);
  const idBeforeRewrite = mid.page.url().split("#/")[1]!;
  await mid.page.locator(".said-edit").last().click();
  await mid.page.locator(".game form").getByRole("textbox").fill("Rewritten after eviction");
  await mid.context.clearCookies();
  await mid.page.locator('.game form button[type="submit"]').click();
  await mid.page.waitForFunction((oldId) => {
    if (location.hash.slice(2) === oldId || document.documentElement.dataset.state !== "idle") return false;
    return [...document.querySelectorAll(".story .said-text")].some((n) => n.textContent === "Rewritten after eviction");
  }, idBeforeRewrite);
  const saidTexts = await mid.page.locator(".story .said-text").allTextContents();
  assert.ok(saidTexts.includes("Rewritten after eviction"));
  assert.ok(!saidTexts.includes("Original line to edit"));

  // Wrong-branch guard on mid-rewrite handoff: another tab advances the restored game AFTER goto succeeds -> must NOT send replacement to wrong branch!
  const idBeforeBranchGuard = mid.page.url().split("#/")[1]!;
  await mid.page.locator(".said-edit").last().click();
  await mid.page.locator(".game form").getByRole("textbox").fill("Do not send to wrong branch");
  let injectedAdvance = false;
  await mid.page.route("**/games/*/events*", async (route) => {
    const match = /\/games\/([^/]+)\/events/.exec(route.request().url());
    const targetId = match ? decodeURIComponent(match[1]!) : "";
    if (!injectedAdvance && targetId && targetId !== idBeforeBranchGuard) {
      injectedAdvance = true;
      // Advance restored game by 1 turn BEFORE reopened page connects, moving head away from our goto!
      await mid.page.evaluate(async (gid) => {
        await fetch(`/games/${encodeURIComponent(gid)}/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "main@1/respond", input: { text: "Competing branch turn" }, request: "rival-branch-req" }) });
      }, targetId);
    }
    return route.continue();
  });
  await mid.context.clearCookies();
  await mid.page.locator('.game form button[type="submit"]').click();
  await mid.page.getByText("Something else changed it at the same time").waitFor({ state: "visible" });
  assert.equal(await mid.page.locator(".game form").getByRole("textbox").inputValue(), "Do not send to wrong branch");
  assert.ok(!(await mid.page.locator(".story .said-text").allTextContents()).includes("Do not send to wrong branch"));
  await mid.page.unroute("**/games/*/events*");

  // #9: Mid-session replay 409 conflict + concurrent quota storage warning stay separate (data-state stays "failed", both visible!).
  const conflictId = mid.page.url().split("#/")[1]!;
  await mid.page.waitForFunction(async (gid: string) => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open("covel-browser-saves", 1);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    try {
      const list = await new Promise<any[]>((res, rej) => {
        const q = db.transaction("saves", "readonly").objectStore("saves").getAll();
        q.onsuccess = () => res(q.result);
        q.onerror = () => rej(q.error);
      });
      const active = list.filter((r) => !r.deleted);
      return active.length === 1 && active[0]!.id === gid && active[0]!.stepCount >= 5;
    } finally {
      db.close();
    }
  }, conflictId);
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
      if (this.name === "saves" && rec?.save?.steps?.at(-1)?.call?.request === "extra-step") {
        throw new DOMException("full", "QuotaExceededError");
      }
      return orig.apply(this, args as [unknown, IDBValidKey?]);
    };
  });
  let extraOnce = true;
  await mid.page.route("**/games/*/save", async (route) => {
    const resp = await route.fetch();
    if (!extraOnce || route.request().url().includes(conflictId)) return route.fulfill({ response: resp });
    extraOnce = false;
    const body = (await resp.json()) as { covel: 1; steps: any[] };
    const tail = body.steps.at(-1)!;
    body.steps.push({ ...tail, seq: tail.seq + 1, parent: tail.seq, call: { ...tail.call, request: "extra-step" } });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await mid.context.clearCookies();
  await mid.page.locator(".game form").getByRole("textbox").fill("Draft preserved on conflict");
  await mid.page.locator('.game form button[type="submit"]').click();
  await mid.page.waitForFunction((oldId: string) => location.hash.startsWith("#/") && location.hash.slice(2) !== oldId, conflictId);
  await mid.page.getByText("Something else changed it at the same time").waitFor({ state: "visible" });
  await mid.page.getByText("Browser storage is full, so this step could not be saved locally. Download a copy to keep it.").waitFor({ state: "visible" });
  assert.equal(await mid.page.evaluate(() => document.documentElement.dataset.state), "failed");
  assert.equal(await mid.page.locator(".game form").getByRole("textbox").inputValue(), "Draft preserved on conflict");
  await mid.page.unroute("**/games/*/save");
  await mid.page.unroute("**/games/*/call");
});

test("multi-tab concurrency: Web Locks restore, real Home delete broadcast, concurrent remapped-before-404 exact request+async draft, Home/drawer sync, clear-title race, and >8 aliases", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  const { page: tabA, context, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });
  await mountBrowserSavesModule(context);

  await startDemoGame(tabA, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const gameId = tabA.url().split("#/")[1]!;
  await waitForIdb(tabA, 2);
  const snapshotOld = await tabA.evaluate(async (id) => (await fetch(`/games/${encodeURIComponent(id)}/save`)).json(), gameId);

  const tabB = await context.newPage();
  await tabB.goto(`${server.url}/#/${encodeURIComponent(gameId)}`, { waitUntil: "domcontentloaded" });
  await tabB.locator(".game").waitFor({ state: "visible" });
  await waitForState(tabB, "idle");
  await sendAnswer(tabB, "Tab B newer turn");
  await waitForIdb(tabB, snapshotOld.steps.length + 1);
  const newerSteps = (await readIdbSaves(tabB))[0]!.stepCount;

  // Stale write & divergent fork conflict guard.
  await tabA.route(`**/games/${gameId}/save`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotOld) }));
  const staleRes = await tabA.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).persistLiveSave(id, "mistport"), gameId);
  assert.equal(staleRes.saved, true);
  await tabA.unroute(`**/games/${gameId}/save`);
  assert.equal((await readIdbSaves(tabB))[0]!.stepCount, newerSteps);

  const diverged = structuredClone(snapshotOld);
  while (diverged.steps.length < newerSteps) {
    const prev = diverged.steps.at(-1)!;
    diverged.steps.push({ ...prev, seq: prev.seq + 1, parent: prev.seq, call: { ...prev.call, request: `fork-${prev.seq + 1}` } });
  }
  await tabA.route(`**/games/${gameId}/save`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(diverged) }));
  const conflictRes = await tabA.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).persistLiveSave(id, "mistport"), gameId);
  await tabA.unroute(`**/games/${gameId}/save`);
  assert.deepEqual(conflictRes, { saved: false, issue: "conflict" });

  // R2 #10: Web Locks concurrent two-tab restore converges on ONE ID, ONE IDB record, ONE server game!
  await context.clearCookies();
  const [wlA, wlB] = await Promise.all([
    tabA.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), gameId),
    tabB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), gameId),
  ]);
  assert.equal(wlA.ok, true);
  assert.equal(wlB.ok, true);
  assert.equal(wlA.id, wlB.id, "Web Locks concurrent restore must converge on one ID");
  assert.equal((await readIdbSaves(tabB)).length, 1);
  assert.equal((await serverGames(tabB)).length, 1);

  // R2 #10: Real Home UI delete broadcasts BOTH current ID and old alias ID to Tab A!
  await tabA.goto(`${server.url}/#/${encodeURIComponent(wlA.id!)}`, { waitUntil: "domcontentloaded" });
  await tabA.locator(".game").waitFor({ state: "visible" });
  await waitForState(tabA, "idle");
  const deletedBroadcast = tabA.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const ch = new BroadcastChannel("covel-saves");
        ch.onmessage = ({ data }: MessageEvent<{ type: string; ids?: string[] }>) => {
          if (data?.type === "deleted" && data.ids) { ch.close(); resolve(data.ids); }
        };
      }),
  );
  await tabB.goto(server.url, { waitUntil: "domcontentloaded" });
  await tabB.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await tabB.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await tabB.locator('[data-slot="saves-list"]').getByRole("button", { name: "Delete" }).click();
  await tabB.locator('[data-slot="confirm-dialog"]').getByRole("button", { name: "Delete" }).click();
  const delIds = await deletedBroadcast;
  assert.ok(delIds.includes(wlA.id!));
  assert.ok(delIds.includes(gameId));
  await tabA.getByText("This game has been deleted.").waitFor({ state: "visible" });

  // R2 #10: Clearing title to "" before first persistLiveSave does NOT fall back to initialTitle!
  const clearId = "clear-title-before-first";
  await tabB.route(`**/games/${clearId}/save`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotOld) }));
  await tabB.evaluate(async (id) => {
    const mod = await import("/__test/browser-saves.js" as string);
    await mod.renameBrowserSave(id, "");
    await mod.persistLiveSave(id, "mistport", "StaleInitialTitle");
  }, clearId);
  await tabB.unroute(`**/games/${clearId}/save`);
  assert.equal((await readIdbSaves(tabB)).find((r) => r.id === clearId)?.title, undefined);

  // #6 / R2 #5: Concurrent remapped broadcast before 404 keeps exact request ID, locks sending during slow /start, & preserves draft typed DURING /start!
  const raceApp = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  await mountBrowserSavesModule(raceApp.context);
  await startDemoGame(raceApp.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const rOldId = raceApp.page.url().split("#/")[1]!;
  await waitForIdb(raceApp.page, 2);
  const raceTabB = await raceApp.context.newPage();
  await raceTabB.goto(server.url, { waitUntil: "domcontentloaded" });
  await raceTabB.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await raceApp.context.clearCookies();

  let release404!: () => void;
  const paused404 = new Promise<void>((res) => { release404 = res; });
  let entered404!: () => void;
  const hit404 = new Promise<void>((res) => { entered404 = res; });
  let oldRequestId = "";
  const replayedRequests: string[] = [];
  await raceApp.page.route("**/games/*/call", async (route) => {
    const payload = JSON.parse(route.request().postData() ?? "{}") as { request?: string };
    if (route.request().url().includes(rOldId)) {
      oldRequestId = payload.request ?? "";
      entered404();
      await paused404;
      return route.continue();
    }
    replayedRequests.push(payload.request ?? "");
    return route.continue();
  });
  let holdStart!: () => void;
  const startGate = new Promise<void>((res) => { holdStart = res; });
  let startEntered!: () => void;
  const startSeen = new Promise<void>((res) => { startEntered = res; });
  let interceptStartOnce = true;
  await raceApp.page.route("**/start*", async (route) => {
    if (interceptStartOnce) {
      interceptStartOnce = false;
      startEntered();
      await startGate;
    }
    return route.continue();
  });
  await raceApp.page.locator(".game form").getByRole("textbox").fill("Turn during remap race");
  await raceApp.page.locator('.game form button[type="submit"]').click();
  await hit404;
  await raceApp.page.locator(".game form").getByRole("textbox").fill("Draft before start");
  const restoredByB = (await raceTabB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), rOldId)) as { ok: true; id: string };
  assert.equal(restoredByB.ok, true);
  await raceApp.page.waitForTimeout(80);
  release404();
  await startSeen;
  // Send button must still be hidden (sending locked) during async /start, AND typing MORE text right now must survive handoff!
  assert.equal(await raceApp.page.locator('.game form button[type="submit"]').isHidden(), true, "sending must remain locked during handoff");
  await raceApp.page.locator(".game form").getByRole("textbox").fill("Draft typed during async /start!");
  holdStart();
  await raceApp.page.waitForFunction((newId) => location.hash.slice(2) === newId && document.documentElement.dataset.state === "idle", restoredByB.id);
  assert.deepEqual(replayedRequests, [oldRequestId], "must replay once with the EXACT original request ID");
  assert.match((await raceApp.page.locator(".game").textContent()) ?? "", /Turn during remap race/);
  assert.equal(await raceApp.page.locator(".game form").getByRole("textbox").inputValue(), "Draft typed during async /start!");
  await raceApp.page.unroute("**/start*");
  await raceApp.page.unroute("**/games/*/call");

  // R2 #8: Home dialog-open broadcast refreshes on Cancel + Adjust drawer close/reopen keeps shared state.info.games synced!
  await raceTabB.goto(server.url, { waitUntil: "domcontentloaded" });
  await raceTabB.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await raceTabB.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await raceTabB.locator('[data-slot="saves-list"]').getByRole("button", { name: "Delete" }).first().click();
  const homeDelDlg = raceTabB.locator('[data-slot="confirm-dialog"]');
  await homeDelDlg.waitFor({ state: "visible" });
  // Rename from Tab A while Delete dialog is open on Home Tab B -> clicking Cancel refreshes Home with new title!
  const raceDrawer = await openGameSettings(raceApp.page);
  await raceDrawer.getByRole("button", { name: "Rename" }).click();
  await raceDrawer.getByRole("textbox", { name: "Save name" }).fill("Deferred Home Title");
  await raceDrawer.locator("form").getByRole("button", { name: "Save" }).click();
  await raceDrawer.getByText("Deferred Home Title").waitFor({ state: "visible" });
  await raceDrawer.getByRole("button", { name: "Close" }).click();
  await raceDrawer.waitFor({ state: "hidden" });
  await raceTabB.waitForTimeout(80);
  await homeDelDlg.getByRole("button", { name: "Cancel" }).click();
  await raceTabB.locator('[data-slot="saves-list"]').getByText("Deferred Home Title").waitFor({ state: "visible" });

  // Create a 2nd game in raceApp's context, open Adjust drawer on Tab A, delete the 2nd game from Tab B, close & reopen Adjust drawer -> deleted game stays gone from shared state.info.games!
  const secondId = await raceTabB.evaluate(async () => {
    const r = await fetch("/games", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "mistport", language: "en" }) });
    return ((await r.json()) as { id: string }).id;
  });
  await raceApp.page.reload({ waitUntil: "domcontentloaded" });
  await raceApp.page.locator(".game").waitFor({ state: "visible" });
  await waitForState(raceApp.page, "idle");
  const syncDrawer = await openGameSettings(raceApp.page);
  const savesCards = syncDrawer.locator("section", { hasText: "Saves" }).locator('[data-slot="surface-card"]');
  assert.equal(await savesCards.count(), 2);
  await raceTabB.evaluate(async (id) => {
    const mod = await import("/__test/browser-saves.js" as string);
    await mod.removeBrowserSave(id, async (tid: string) => {
      const r = await fetch(`/games/${encodeURIComponent(tid)}/remove`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
      return r.ok ? { ok: true } : { ok: false, code: "not_found", status: r.status };
    });
  }, secondId);
  await raceApp.page.waitForFunction(() => {
    const sheet = document.querySelector('[data-slot="sheet-content"]');
    const sec = sheet ? [...sheet.querySelectorAll("section")].find((s) => s.textContent?.includes("Saves")) : null;
    return sec ? sec.querySelectorAll('[data-slot="surface-card"]').length === 1 : false;
  });
  await syncDrawer.getByRole("button", { name: "Close" }).click();
  await syncDrawer.waitFor({ state: "hidden" });
  const [syncDrawer2] = await Promise.all([
    openGameSettings(raceApp.page),
    raceApp.page.waitForResponse((r) => r.url().includes("/start") && r.status() === 200),
  ]);
  await raceApp.page.waitForFunction(() => {
    const sheet = document.querySelector('[data-slot="sheet-content"]');
    const sec = sheet ? [...sheet.querySelectorAll("section")].find((s) => s.textContent?.includes("Saves")) : null;
    return sec ? sec.querySelectorAll('[data-slot="surface-card"]').length === 1 : false;
  });
  assert.equal(await syncDrawer2.locator("section", { hasText: "Saves" }).locator('[data-slot="surface-card"]').count(), 1, "reopening Adjust drawer must not resurrect deleted game from state.info.games");
  await syncDrawer2.getByRole("button", { name: "Close" }).click();
  await syncDrawer2.waitFor({ state: "hidden" });

  // Stale-Home delete on old alias X deletes Y on BOTH server & IDB, and >8 aliases stay durably tombstoned!
  const delErr = await raceTabB.evaluate(async (oldId) => {
    const mod = await import("/__test/browser-saves.js" as string);
    return await mod.removeBrowserSave(oldId, async (targetId: string) => {
      const r = await fetch(`/games/${encodeURIComponent(targetId)}/remove`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
      return r.ok ? { ok: true } : { ok: false, code: "not_found", status: r.status };
    });
  }, rOldId);
  assert.equal(delErr, undefined);
  assert.deepEqual(await serverGames(raceTabB), []);

  // >8 remaps retain 1st alias durably!
  await tabB.evaluate(async (baseId) => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("covel-browser-saves", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const tx = db.transaction("saves", "readwrite");
    const store = tx.objectStore("saves");
    const cur = await new Promise<any>((res) => { const g = store.get(baseId); g.onsuccess = () => res(g.result); });
    const chain = Array.from({ length: 10 }, (_, i) => `old-alias-${i}`);
    store.delete(baseId);
    store.put({ ...cur, id: "latest-10", aliases: [baseId, ...chain] });
    await new Promise<void>((res) => { tx.oncomplete = () => res(); });
  }, clearId);
  await tabB.evaluate(async () => (await import("/__test/browser-saves.js" as string)).removeBrowserSave("latest-10"));
  const tomb10 = (await readIdbSaves(tabB, true)).find((r) => r.id === "latest-10");
  assert.equal(tomb10?.deleted, true);
  assert.ok(tomb10?.aliases?.includes("old-alias-0"));
  assertNoErrors();
});

test("R2 hardening: no-Web-Locks IDB lease (expired visitor) & rev/delete/rename races, in-game quota delete dialog, stale step-N-1 save warning guard, cleanup retry, throwing getters, phone zh-CN, and private-mode API spies", async (t) => {
  const pubServer = await startServer(t, { args: ["--public"] });

  // R2 #1: No Web Locks on expired visitor -> IDB lease ensures ONLY ONE /restore hits server (no cookie clobber!) and active visitor reads winner!
  const nlCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => nlCtx.close());
  await mountBrowserSavesModule(nlCtx);
  await nlCtx.addInitScript(() => { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); });
  const nlA = await nlCtx.newPage();
  const nlB = await nlCtx.newPage();
  await nlA.goto(pubServer.url, { waitUntil: "domcontentloaded" });
  await nlA.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await startDemoGame(nlA, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const nlId = nlA.url().split("#/")[1]!;
  await waitForIdb(nlA, 2);
  await nlB.goto(pubServer.url, { waitUntil: "domcontentloaded" });
  await nlB.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await nlCtx.clearCookies();

  let serverRestoreHits = 0;
  await nlCtx.route("**/restore", (route) => { serverRestoreHits++; return route.continue(); });
  const [resA, resB] = await Promise.all([
    nlA.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), nlId),
    nlB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), nlId),
  ]);
  await nlCtx.unroute("**/restore");
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(resA.id, resB.id);
  assert.equal(serverRestoreHits, 1, "IDB lease must prevent duplicate /restore clobbering visitor cookie");
  const activeSaveStatus = await nlB.evaluate(async (id) => (await fetch(`/games/${encodeURIComponent(id)}/save`)).status, resA.id!);
  assert.equal(activeSaveStatus, 200, "active visitor session must be able to read the winning restored game");
  assert.equal((await serverGames(nlB)).length, 1);

  // R2 #10: No-Web-Locks restore racing with rev advance (rename) aborts with conflict & cleans up extra server copy!
  await nlCtx.clearCookies();
  let relRev!: () => void;
  const revGate = new Promise<void>((res) => { relRev = res; });
  let seenRev!: () => void;
  const waitRev = new Promise<void>((res) => { seenRev = res; });
  await nlA.route("**/restore", async (r) => { seenRev(); await revGate; return r.continue(); });
  const pRev = nlA.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), resA.id!);
  await waitRev;
  await nlB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).renameBrowserSave(id, "Advanced Rev"), resA.id!);
  relRev();
  const rRev = await pRev;
  await nlA.unroute("**/restore");
  assert.deepEqual(rRev, { ok: false, code: "conflict" });
  assert.deepEqual(await serverGames(nlB), [], "rev-advance abort must clean up extra server copy");
  assert.equal((await readIdbSaves(nlB))[0]!.title, "Advanced Rev");

  // R2 #2: No-Web-Locks stale rename & stale delete on old ID X racing with migration X -> Y retry against Y on server!
  let relRen!: () => void;
  const renGate = new Promise<void>((res) => { relRen = res; });
  let seenRen!: () => void;
  const waitRen = new Promise<void>((res) => { seenRen = res; });
  await nlA.route(`**/games/${resA.id!}/rename`, async (r) => { seenRen(); await renGate; return r.continue(); });
  const pStaleRen = nlA.evaluate(async (oldId) => {
    const mod = await import("/__test/browser-saves.js" as string);
    return await mod.renameBrowserSave(oldId, "Retried On Y", async (tid: string, title: string) => {
      const r = await fetch(`/games/${encodeURIComponent(tid)}/rename`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
      return r.ok ? { ok: true } : { ok: false, code: "not_found", status: r.status };
    });
  }, resA.id!);
  await waitRen;
  const migY = (await nlB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), resA.id!)) as { ok: true; id: string };
  assert.equal(migY.ok, true);
  relRen();
  const staleRenOut = await pStaleRen;
  await nlA.unroute(`**/games/${resA.id!}/rename`);
  assert.deepEqual(staleRenOut, { ok: true, id: migY.id });
  assert.equal((await serverGames(nlB)).find((g) => g.id === migY.id)?.title, "Retried On Y");

  // Same for stale delete racing with migration Y -> Z!
  await nlCtx.clearCookies();
  let relDelRace!: () => void;
  const delRaceGate = new Promise<void>((res) => { relDelRace = res; });
  let seenDelRace!: () => void;
  const waitDelRace = new Promise<void>((res) => { seenDelRace = res; });
  await nlA.route(`**/games/${migY.id}/remove`, async (r) => { seenDelRace(); await delRaceGate; return r.continue(); });
  const pStaleDel = nlA.evaluate(async (oldId) => {
    const mod = await import("/__test/browser-saves.js" as string);
    return await mod.removeBrowserSave(oldId, async (tid: string) => {
      const r = await fetch(`/games/${encodeURIComponent(tid)}/remove`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
      return r.ok ? { ok: true } : { ok: false, code: "not_found", status: r.status };
    });
  }, migY.id);
  await waitDelRace;
  const migZ = (await nlB.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), migY.id)) as { ok: true; id: string };
  assert.equal(migZ.ok, true);
  relDelRace();
  assert.equal(await pStaleDel, undefined);
  await nlA.unroute(`**/games/${migY.id}/remove`);
  assert.deepEqual(await serverGames(nlB), [], "stale delete racing with remap must retry delete on canonical Z");
  assert.equal((await readIdbSaves(nlB)).length, 0);

  // R2 #3 + #9: In-game Delete with quota tombstone failure keeps dialog visibly mounted (NOT wiped by SSE removed!), and cleanup 500 surfaces retryable error that drains orphan on retry!
  const qCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => qCtx.close());
  await mountBrowserSavesModule(qCtx);
  await qCtx.addInitScript(() => {
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: unknown[]) {
      if (this.name === "saves" && (window as any).__forceQuota === true) throw new DOMException("full", "QuotaExceededError");
      return origPut.apply(this, args as [unknown, IDBValidKey?]);
    };
  });
  const qPage = await qCtx.newPage();
  const qErrors: string[] = [];
  qPage.on("pageerror", (e) => qErrors.push(e.message));
  await qPage.goto(pubServer.url, { waitUntil: "domcontentloaded" });
  await qPage.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await startDemoGame(qPage, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const qId = qPage.url().split("#/")[1]!;
  await waitForIdb(qPage, 2);

  // R2 #9: Quota remap with cleanup 500 returns retryable "unavailable", then retry drains orphan so /start has 0 games!
  await qPage.evaluate(() => { (window as any).__forceQuota = true; });
  await qCtx.clearCookies();
  await qPage.route("**/games/*/remove", (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "internal", message: "boom", retryable: false } }) }));
  const cleanFail = await qPage.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), qId);
  await qPage.unroute("**/games/*/remove");
  assert.deepEqual(cleanFail, { ok: false, code: "unavailable" }, "cleanup 500 must surface retryable error");
  // Retrying once server /remove recovers drains the recorded orphan and leaves 0 server games!
  const retryClean = await qPage.evaluate(async (id) => (await import("/__test/browser-saves.js" as string)).restoreBrowserSave(id), qId);
  assert.deepEqual(retryClean, { ok: false, code: "browser_save_quota" });
  assert.deepEqual(await serverGames(qPage), [], "retry must drain failed cleanup orphan so server has 0 games");

  // Restore cleanly (quota off), then test R2 #3: in-game Delete while quota is ON keeps dialog visible with error & retry!
  await qPage.evaluate(() => { (window as any).__forceQuota = false; });
  await qPage.goto(`${pubServer.url}/#/${encodeURIComponent(qId)}`, { waitUntil: "domcontentloaded" });
  await qPage.locator(".game").waitFor({ state: "visible" });
  await waitForState(qPage, "idle");
  await qPage.evaluate(() => { (window as any).__forceQuota = true; });
  await qPage.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await qPage.getByRole("menuitem", { name: "Delete" }).click();
  const delDlg = qPage.locator('[data-slot="confirm-dialog"]');
  await delDlg.waitFor({ state: "visible" });
  await delDlg.getByRole("button", { name: "Delete" }).click();
  // Even though server removed game & sent SSE "removed", dialog MUST stay visibly mounted showing quota error!
  await delDlg.getByText("Browser storage is full, so this step could not be saved locally. Download a copy to keep it.").waitFor({ state: "visible" });
  assert.equal(await delDlg.isVisible(), true);
  assert.equal((await readIdbSaves(qPage)).length, 1);
  // Free quota and click Delete again to complete deletion cleanly!
  await qPage.evaluate(() => { (window as any).__forceQuota = false; });
  await delDlg.getByRole("button", { name: "Delete" }).click();
  await qPage.getByText("This game has been deleted.").waitFor({ state: "visible" });
  assert.equal((await readIdbSaves(qPage)).length, 0);
  assert.deepEqual(qErrors, []);

  // R2 #4 + #5: Stale step N-1 delayed 200 GET /save MUST NOT clear step N's exhausted-retry warning!
  const retryApp = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  await startDemoGame(retryApp.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await waitForIdb(retryApp.page, 2);
  let releaseOldSave!: () => void;
  const oldSaveGate = new Promise<void>((res) => { releaseOldSave = res; });
  let oldSaveHeld = false;
  let stepNSaveCount = 0;
  await retryApp.page.route("**/games/*/save", async (route) => {
    if (!oldSaveHeld) {
      oldSaveHeld = true;
      const resp = await route.fetch();
      await oldSaveGate;
      return route.fulfill({ response: resp });
    }
    stepNSaveCount++;
    return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "unavailable", message: "down", retryable: true } }) });
  });
  await sendAnswer(retryApp.page, "Step N-1 delayed save");
  await sendAnswer(retryApp.page, "Step N failing save");
  await retryApp.page.getByText("Browser storage is unavailable here. Download your game to keep it.").waitFor({ state: "visible" });
  assert.equal(stepNSaveCount, 4, "step N must run 1 initial + 3 bounded backoff retries");
  // Now release step N-1's stale 200 save -> step N's warning MUST stay visible!
  releaseOldSave();
  await retryApp.page.waitForTimeout(150);
  assert.equal(await retryApp.page.getByText("Browser storage is unavailable here. Download your game to keep it.").isVisible(), true, "stale step N-1 success must never clear step N warning");
  await retryApp.page.unroute("**/games/*/save");

  // Throwing indexedDB & navigator.locks getters degrade cleanly!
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
  await throwPage.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await startDemoGame(throwPage, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await throwPage.getByText("Browser storage is unavailable here. Download your game to keep it.").waitFor({ state: "visible" });
  assert.deepEqual(throwErrors, []);

  // Phone 390x844 zh-CN public mode auto-save & restore with zero overflow.
  const phone = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await phone.page.locator('[data-slot="world-selector"] button', { hasText: /\u96fe\u6e2f/ }).click();
  await phone.page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await phone.page.locator(".game").waitFor({ state: "visible" });
  await waitForIdb(phone.page, 1);
  await phone.context.clearCookies();
  await phone.page.goto(pubServer.url, { waitUntil: "domcontentloaded" });
  await phone.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await phone.page.locator('[data-slot="world-selector"] button', { hasText: /\u96fe\u6e2f/ }).click();
  await phone.page.locator('[data-slot="saves-list"] [data-game-id] button').first().click();
  await phone.page.locator(".game").waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN restored public game");
  phone.assertNoErrors();

  // R2 #9: Private mode asserts ZERO property accesses to indexedDB, BroadcastChannel (getter!), and navigator.locks BEFORE and AFTER Home navigation!
  const privServer = await startServer(t);
  const privCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => privCtx.close());
  await privCtx.addInitScript(() => {
    const counts = { idb: 0, channel: 0, locks: 0 };
    (window as any).__privApiCounts = counts;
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
  await privPage.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await startDemoGame(privPage, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  await sendAnswer(privPage, "Walk to the pier");
  await undo(privPage);
  const privDrawer = await openGameSettings(privPage);
  await privDrawer.getByRole("button", { name: "Rename" }).click();
  await privDrawer.getByRole("textbox", { name: "Save name" }).fill("Private Run");
  await privDrawer.locator("form").getByRole("button", { name: "Save" }).click();
  await privDrawer.getByText("Private Run").waitFor({ state: "visible" });
  await privDrawer.getByRole("button", { name: "Close" }).click();
  await privDrawer.waitFor({ state: "hidden" });
  // Assert BEFORE navigating away (page.goto resets window globals)!
  assert.deepEqual(await privPage.evaluate(() => (window as any).__privApiCounts), { idb: 0, channel: 0, locks: 0 });
  await privPage.goto(privServer.url, { waitUntil: "domcontentloaded" });
  await privPage.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await privPage.locator('[data-slot="world-selector"] button', { hasText: "Mistport: Quiet Fog" }).click();
  await privPage.locator('[data-slot="saves-list"]').getByRole("button", { name: "Delete" }).click();
  await privPage.locator('[data-slot="confirm-dialog"]').getByRole("button", { name: "Delete" }).click();
  await privPage.waitForTimeout(150);
  assert.deepEqual(await privPage.evaluate(() => (window as any).__privApiCounts), { idb: 0, channel: 0, locks: 0 });
  assert.deepEqual(privErrors, []);
});

test("public idle eviction pauses SSE without reclaiming visitor slot (maxVisitors: 1), preserves draft, resumes on player action, while server restart still auto-restores", async (t) => {
  let clock = 1_000_000;
  let visitors = await createPublicVisitors({ maxVisitors: 1, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5 });
  let web = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(web, "listening");
  const port = (web.address() as AddressInfo).port;
  t.after(() => { web.closeAllConnections(); web.close(); });
  const server: DemoServer = { url: `http://127.0.0.1:${port}`, port, dir: "", gamesPath: "", modelsPath: "", packsDir: "", stop: async () => {} };

  const a = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  const aPageErrors: string[] = [];
  a.page.on("pageerror", (e) => aPageErrors.push(e.message));
  await startDemoGame(a.page, { world: "Mistport: Quiet Fog", intro: "I am Ash" });
  const firstId = a.page.url().split("#/")[1]!;
  await waitForIdb(a.page, 2);
  assert.equal(visitors.stats().visitors, 1);

  // Type a draft before going idle so we verify it survives idle eviction cleanly.
  await a.page.locator(".game form").getByRole("textbox").fill("Unsent note before idle");

  // Evict idle Tab A -> SSE receives {"type":"idle"}, pauses reconnects, and frees the visitor slot.
  clock += 31 * 60_000;
  assert.equal(visitors.sweep(), 1);
  assert.equal(visitors.stats().visitors, 0);
  await a.page.getByText(/Session paused after inactivity/i).waitFor({ state: "visible" });
  assert.equal(await a.page.locator(".game form").getByRole("textbox").inputValue(), "Unsent note before idle");

  // Wait past the 2s reconnect interval and sweep again -> idle Tab A must NOT reconnect or reclaim the slot!
  await a.page.waitForTimeout(2600);
  clock += 31 * 60_000;
  visitors.sweep();
  assert.equal(visitors.stats().visitors, 0, "idle tab must not auto-reconnect and reclaim visitor slot");

  // With maxVisitors: 1, Visitor B can start and play without being blocked by idle Tab A.
  const b = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });
  await startDemoGame(b.page, { world: "Mistport: Quiet Fog", intro: "I am Visitor B" });
  assert.equal(visitors.stats().visitors, 1);
  b.assertNoErrors();

  // Free Visitor B's slot, then Tab A submits its preserved draft -> restores from IndexedDB and sends the turn!
  clock += 31 * 60_000;
  assert.equal(visitors.sweep(), 1);
  assert.equal(visitors.stats().visitors, 0);
  await a.page.locator('.game form button[type="submit"]').click();
  await a.page.waitForFunction((oldId) => {
    if (location.hash.slice(2) === oldId || document.documentElement.dataset.state !== "idle") return false;
    return [...document.querySelectorAll(".story .said-text")].some((n) => n.textContent === "Unsent note before idle");
  }, firstId);
  const resumedId = a.page.url().split("#/")[1]!;
  assert.notEqual(resumedId, firstId);
  assert.equal(visitors.stats().visitors, 1);
  await waitForIdb(a.page, 3);

  // Ordinary server restart (disposeAll without "idle" event) on the same port STILL auto-restores without player action!
  await new Promise<void>((res, rej) => {
    web.close((err) => (err ? rej(err) : res()));
    web.closeAllConnections();
  });
  visitors = await createPublicVisitors({ maxVisitors: 1, idleTtlMs: 30 * 60_000, now: () => clock, random: () => 0.5 });
  web = createWeb({ public: visitors }).listen(port, "127.0.0.1");
  await once(web, "listening");
  await a.page.waitForFunction(
    (prevId) => location.hash.slice(2) !== prevId && document.documentElement.dataset.state === "idle",
    resumedId,
  );
  assert.match((await a.page.locator(".game").textContent()) ?? "", /Unsent note before idle/);
  assert.equal(visitors.stats().visitors, 1);

  // Missed idle event while offline: disconnect active SSE socket, sweep after 31 min while offline, reconnect -> server sends idle signal, 0 auto /restore, slot stays 0!
  let restoreHitsWhileOffline = 0;
  await a.page.route("**/restore", (r) => { restoreHitsWhileOffline += 1; return r.continue(); });
  // Drop the open SSE connection without restarting the server or disposing sessions.
  web.closeAllConnections();
  await a.page.getByText(/Connection lost/i).waitFor({ state: "visible" });
  // While Tab A is waiting to reconnect (0 active SSE readers!), advance clock 31 min and sweep!
  clock += 31 * 60_000;
  assert.equal(visitors.sweep(), 1);
  assert.equal(visitors.stats().visitors, 0);
  // Wait for Tab A's reconnect attempt -> server recognizes idle-evicted session and returns SSE {"type":"idle"} without allocating a visitor or triggering /restore!
  await a.page.getByText(/Session paused after inactivity/i).waitFor({ state: "visible" });
  await a.page.waitForTimeout(2600);
  assert.equal(restoreHitsWhileOffline, 0, "missed idle event must pause without auto /restore");
  assert.equal(visitors.stats().visitors, 0, "missed idle event must keep visitor slot free");
  await a.page.unroute("**/restore");
  assert.deepEqual(aPageErrors, []);
});
