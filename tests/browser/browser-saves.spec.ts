import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import type { Browser, Page } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, sendAnswer, startDemoGame, startServer, undo, waitForState } from "./harness.ts";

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

test("public mode auto-saves, offline downloads, restores on Home/mid-session/rewrite, distinguishes HTTP 200 not_found, and preserves replay errors", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  const { page, context, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });

  await startDemoGame(page, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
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
  await page.getByRole("button", { name: "Adjust this game" }).click();
  const drawer = page.getByRole("dialog", { name: "Adjust this game" });
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("button", { name: "Rename" }).click();
  await drawer.getByRole("textbox", { name: "Save name" }).fill("Harbour Run");
  await drawer.getByRole("button", { name: "Save" }).first().click();
  await drawer.getByText("Harbour Run").waitFor({ state: "visible" });
  await drawer.getByRole("button", { name: "Close" }).click();
  await page.waitForTimeout(100);
  assert.equal((await readIdbSaves(page))[0]!.title, "Harbour Run");

  // Evict visitor -> Home lists evicted save, offline Blob download works, and opening restores with title + story & 0 HTTP errors.
  await context.clearCookies();
  await page.goto(server.url);
  await page.locator("main.home").waitFor({ state: "visible" });
  await page.locator("nav.worlds button", { hasText: "A Letter for the Lighthouse" }).click();
  await page.locator("nav.games").getByText("Harbour Run").waitFor({ state: "visible" });
  await assertNoOverflow(page, "public home with evicted browser save");

  const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("nav.games a", { hasText: "Download" }).click()]);
  const exported = JSON.parse(await readFile((await dl.path())!, "utf8")) as { covel: number; steps: unknown[] };
  assert.equal(exported.covel, 1);
  assert.equal(exported.steps.length, afterUndoSteps);

  await page.locator("nav.games a", { hasText: "Harbour Run" }).click();
  await page.locator("main.game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  const restoredId = page.url().split("#/")[1]!;
  assert.notEqual(restoredId, firstId);
  assert.match((await page.locator("main.game").textContent()) ?? "", /I am Ash/);
  assert.equal((await readIdbSaves(page))[0]!.title, "Harbour Run");

  // #8: HTTP 200 domain not_found must NOT trigger auto-restore or duplicate the live game!
  let restoreCalls = 0;
  await page.route("**/restore", (r) => { restoreCalls++; return r.continue(); });
  let fake200 = true;
  await page.route(`**/games/${restoredId}/call`, (r) => {
    if (fake200) { fake200 = false; return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "not_found", message: "choice closed", retryable: false } }) }); }
    return r.continue();
  });
  await page.locator("main.game form").getByRole("textbox").fill("Domain 200 check");
  await page.locator("main.game form").getByRole("button").click();
  await page.getByText("Not found").waitFor({ state: "visible" });
  assert.equal(restoreCalls, 0, "HTTP 200 business not_found must not trigger auto-restore");
  assert.equal(page.url().split("#/")[1], restoredId);
  await page.unroute(`**/games/${restoredId}/call`);
  await page.unroute("**/restore");
  assertNoErrors();

  // #7: Mid-rewrite eviction carries pending replacement text across goto 404 -> restore -> respond!
  const mid = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  await startDemoGame(mid.page, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  await sendAnswer(mid.page, "Original line to edit");
  await waitForIdb(mid.page, 3);
  const idBeforeRewrite = mid.page.url().split("#/")[1]!;
  await mid.page.locator(".said-edit").last().click();
  await mid.page.locator("main.game form").getByRole("textbox").fill("Rewritten after eviction");
  await mid.context.clearCookies();
  await mid.page.locator("main.game form").getByRole("button").click();
  await mid.page.waitForFunction((oldId) => {
    if (location.hash.slice(2) === oldId || document.documentElement.dataset.state !== "idle") return false;
    return [...document.querySelectorAll(".story .said-text")].some((n) => n.textContent === "Rewritten after eviction");
  }, idBeforeRewrite);
  const saidTexts = await mid.page.locator(".story .said-text").allTextContents();
  assert.ok(saidTexts.includes("Rewritten after eviction"));
  assert.ok(!saidTexts.includes("Original line to edit"));

  // #9 + #3: Mid-session replay 409 conflict + concurrent quota storage warning stay separate (data-state stays "failed", both visible!).
  const conflictId = mid.page.url().split("#/")[1]!;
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
    let firstDone = false;
    IDBObjectStore.prototype.put = function (...args: unknown[]) {
      if (this.name === "saves" && firstDone) throw new DOMException("full", "QuotaExceededError");
      if (this.name === "saves") firstDone = true;
      return orig.apply(this, args as [unknown, IDBValidKey?]);
    };
  });
  // Make the post-restore GET /save include 1 extra step so persistLiveSave attempts a real put() and hits QuotaExceededError!
  let extraOnce = true;
  await mid.page.route("**/games/*/save", async (route) => {
    const resp = await route.fetch();
    if (!extraOnce) return route.fulfill({ response: resp });
    extraOnce = false;
    const body = (await resp.json()) as { covel: 1; steps: any[] };
    const tail = body.steps.at(-1)!;
    body.steps.push({ ...tail, seq: tail.seq + 1, parent: tail.seq, call: { ...tail.call, request: "extra-step" } });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  });
  await mid.context.clearCookies();
  await mid.page.locator("main.game form").getByRole("textbox").fill("Draft preserved on conflict");
  await mid.page.locator("main.game form").getByRole("button").click();
  await mid.page.getByText("Something else changed it at the same time").waitFor({ state: "visible" });
  await mid.page.getByText("Browser storage is full, so this step could not be saved locally. Download a copy to keep it.").waitFor({ state: "visible" });
  assert.equal(await mid.page.evaluate(() => document.documentElement.dataset.state), "failed");
  assert.equal(await mid.page.locator("main.game form").getByRole("textbox").inputValue(), "Draft preserved on conflict");
  await mid.page.unroute("**/games/*/save");
  await mid.page.unroute("**/games/*/call");
});

test("multi-tab concurrency: stale/fork guards, concurrent remapped-before-404 draft+single-replay, stale-Home delete, rename sync, and >8 aliases", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  const { page: tabA, context, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });

  await startDemoGame(tabA, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  const gameId = tabA.url().split("#/")[1]!;
  await waitForIdb(tabA, 2);
  const snapshotOld = await tabA.evaluate(async (id) => (await fetch(`/games/${encodeURIComponent(id)}/save`)).json(), gameId);

  const tabB = await context.newPage();
  await tabB.goto(`${server.url}/#/${encodeURIComponent(gameId)}`);
  await tabB.locator("main.game").waitFor({ state: "visible" });
  await waitForState(tabB, "idle");
  await sendAnswer(tabB, "Tab B newer turn");
  await waitForIdb(tabB, snapshotOld.steps.length + 1);
  const newerSteps = (await readIdbSaves(tabB))[0]!.stepCount;

  // Stale write & divergent fork conflict guard.
  await tabA.route(`**/games/${gameId}/save`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotOld) }));
  const staleRes = await tabA.evaluate(async (id) => (await import("/browser-saves.ts" as string)).persistLiveSave(id, "mist-harbour"), gameId);
  assert.equal(staleRes.saved, true);
  await tabA.unroute(`**/games/${gameId}/save`);
  assert.equal((await readIdbSaves(tabB))[0]!.stepCount, newerSteps);

  const diverged = structuredClone(snapshotOld);
  while (diverged.steps.length < newerSteps) {
    const prev = diverged.steps.at(-1)!;
    diverged.steps.push({ ...prev, seq: prev.seq + 1, parent: prev.seq, call: { ...prev.call, request: `fork-${prev.seq + 1}` } });
  }
  await tabA.route(`**/games/${gameId}/save`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(diverged) }));
  const conflictRes = await tabA.evaluate(async (id) => (await import("/browser-saves.ts" as string)).persistLiveSave(id, "mist-harbour"), gameId);
  await tabA.unroute(`**/games/${gameId}/save`);
  assert.deepEqual(conflictRes, { saved: false, issue: "conflict" });

  // #6: Concurrent remapped broadcast arriving BEFORE 404 keeps live draft & replays in-flight call EXACTLY ONCE!
  const raceApp = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  await startDemoGame(raceApp.page, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  const rOldId = raceApp.page.url().split("#/")[1]!;
  await waitForIdb(raceApp.page, 2);
  const raceTabB = await raceApp.context.newPage();
  await raceTabB.goto(server.url);
  await raceTabB.locator("main.home").waitFor({ state: "visible" });
  await raceApp.context.clearCookies();

  let release404!: () => void;
  const paused404 = new Promise<void>((res) => { release404 = res; });
  let entered404!: () => void;
  const hit404 = new Promise<void>((res) => { entered404 = res; });
  let newCallCount = 0;
  await raceApp.page.route("**/games/*/call", async (route) => {
    if (route.request().url().includes(rOldId)) {
      entered404();
      await paused404;
      return route.continue();
    }
    newCallCount++;
    return route.continue();
  });
  await raceApp.page.locator("main.game form").getByRole("textbox").fill("Turn during remap race");
  await raceApp.page.locator("main.game form").getByRole("button").click();
  await hit404;
  // User types a new live draft while call is in flight AND Tab B restores rOldId -> rNewId (broadcasting "remapped")!
  await raceApp.page.locator("main.game form").getByRole("textbox").fill("Live draft typed while waiting");
  const restoredByB = (await raceTabB.evaluate(async (id) => (await import("/browser-saves.ts" as string)).restoreBrowserSave(id), rOldId)) as { ok: true; id: string };
  assert.equal(restoredByB.ok, true);
  await raceApp.page.waitForTimeout(100);
  release404();
  await raceApp.page.waitForFunction((newId) => location.hash.slice(2) === newId && document.documentElement.dataset.state === "idle", restoredByB.id);
  assert.equal(newCallCount, 1, "in-flight call must replay exactly once on restored ID");
  assert.match((await raceApp.page.locator("main.game").textContent()) ?? "", /Turn during remap race/);
  assert.equal(await raceApp.page.locator("main.game form").getByRole("textbox").inputValue(), "Live draft typed while waiting");
  await raceApp.page.unroute("**/games/*/call");

  // #10: Stale alias rename updates BOTH server & IDB, cross-tab clear updates open Adjust drawer, and deleted rename returns "removed".
  const renamedViaOldAlias = await raceTabB.evaluate(async (oldId) => {
    const mod = await import("/browser-saves.ts" as string);
    return await mod.renameBrowserSave(oldId, "Renamed via alias", async (targetId: string, title: string) => {
      const r = await fetch(`/games/${encodeURIComponent(targetId)}/rename`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
      return r.ok ? { ok: true } : { ok: false, code: "unavailable", status: r.status };
    });
  }, rOldId);
  assert.deepEqual(renamedViaOldAlias, { ok: true, id: restoredByB.id });
  assert.equal((await serverGames(raceApp.page)).find((g) => g.id === restoredByB.id)?.title, "Renamed via alias");

  // Open Adjust drawer on raceApp.page, then clear title to "" from raceTabB -> open drawer re-renders without title!
  await raceApp.page.getByRole("button", { name: "Adjust this game" }).click();
  const raceDrawer = raceApp.page.getByRole("dialog", { name: "Adjust this game" });
  await raceDrawer.getByText("Renamed via alias").waitFor({ state: "visible" });
  await raceTabB.evaluate(async (id) => {
    const mod = await import("/browser-saves.ts" as string);
    await mod.renameBrowserSave(id, "", async (targetId: string, title: string) => {
      const r = await fetch(`/games/${encodeURIComponent(targetId)}/rename`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
      return r.ok ? { ok: true } : { ok: false, code: "unavailable", status: r.status };
    });
  }, restoredByB.id);
  await raceDrawer.locator(".save-title-row", { hasText: restoredByB.id }).waitFor({ state: "visible" });
  await raceDrawer.getByRole("button", { name: "Close" }).click();

  // #3: Stale Home tab pointing at old ID X deleting after migration X -> Y deletes Y on BOTH server AND IDB!
  const staleHome = await raceApp.context.newPage();
  await staleHome.goto(server.url);
  await staleHome.locator("main.home").waitFor({ state: "visible" });
  const delErr = await staleHome.evaluate(async (oldId) => {
    const mod = await import("/browser-saves.ts" as string);
    return await mod.removeBrowserSave(oldId, async (targetId: string) => {
      const r = await fetch(`/games/${encodeURIComponent(targetId)}/remove`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
      return r.ok ? { ok: true } : { ok: false, code: "not_found", status: r.status };
    });
  }, rOldId);
  assert.equal(delErr, undefined);
  assert.deepEqual(await serverGames(staleHome), [], "stale-ID delete must remove migrated server copy Y too");
  assert.equal((await readIdbSaves(staleHome)).length, 0);
  const renDeleted = await staleHome.evaluate(async (id) => (await import("/browser-saves.ts" as string)).renameBrowserSave(id, "Nope"), restoredByB.id);
  assert.deepEqual(renDeleted, { ok: false, code: "removed" });

  // #4: >8 remaps retain ALL historical aliases (including 1st alias!) and tombstoning blocks 1st alias resurrection!
  await tabA.evaluate(async (baseId) => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("covel-browser-saves", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const tx = db.transaction("saves", "readwrite");
    const store = tx.objectStore("saves");
    const cur = await new Promise<any>((res) => { const g = store.get(baseId); g.onsuccess = () => res(g.result); });
    const chain = Array.from({ length: 10 }, (_, i) => `old-alias-${i}`);
    store.delete(baseId);
    store.put({ ...cur, id: "latest-10", aliases: [baseId, ...chain] });
    await new Promise<void>((res) => { tx.oncomplete = () => res(); });
  }, gameId);
  await tabB.evaluate(async () => (await import("/browser-saves.ts" as string)).removeBrowserSave("latest-10"));
  const allAfter10 = await readIdbSaves(tabB, true);
  const tomb10 = allAfter10.find((r) => r.id === "latest-10");
  assert.equal(tomb10?.deleted, true);
  assert.ok(tomb10?.aliases?.includes("old-alias-0"), "must retain first alias even past 8 remaps");
  assert.ok(tomb10?.aliases?.includes(gameId));

  // Fresh tab trying to persist under old-alias-0 must NOT resurrect!
  const tabC = await context.newPage();
  await tabC.goto(server.url);
  await tabC.route("**/games/old-alias-0/save", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotOld) }));
  await tabC.evaluate(async () => (await import("/browser-saves.ts" as string)).persistLiveSave("old-alias-0", "mist-harbour"));
  await tabC.unroute("**/games/old-alias-0/save");
  assert.equal((await readIdbSaves(tabC)).length, 0);
  assertNoErrors();
});

test("no-Web-Locks restore races, target ID collision, restore rename failure, failed tombstone & remap cleanup, final 503 retry, throwing getters, phone zh-CN, and private-mode API isolation", async (t) => {
  const pubServer = await startServer(t, { args: ["--public"] });

  // #1: Without Web Locks, late restore vs delete/winner/changed re-checks in final readwrite tx and cleans up extra server copy!
  const noLockCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => noLockCtx.close());
  await noLockCtx.addInitScript(() => { Object.defineProperty(navigator, "locks", { value: undefined, configurable: true }); });
  const nlA = await noLockCtx.newPage();
  const nlB = await noLockCtx.newPage();
  await nlA.goto(pubServer.url);
  await nlA.locator("main.home").waitFor({ state: "visible" });
  await startDemoGame(nlA, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  const nlId = nlA.url().split("#/")[1]!;
  await waitForIdb(nlA, 2);
  await nlB.goto(pubServer.url);
  await nlB.locator("main.home").waitFor({ state: "visible" });
  await noLockCtx.clearCookies();

  // Case 1a: Concurrent no-lock restores -> winner commits, loser reuses winner & cleans up its duplicate server copy!
  let releaseNlA!: () => void;
  const nlGate = new Promise<void>((res) => { releaseNlA = res; });
  let nlARestoreSeen!: () => void;
  const nlAWaiting = new Promise<void>((res) => { nlARestoreSeen = res; });
  await nlA.route("**/restore", async (route) => { nlARestoreSeen(); await nlGate; return route.continue(); });
  const pA = nlA.evaluate(async (id) => (await import("/browser-saves.ts" as string)).restoreBrowserSave(id), nlId);
  await nlAWaiting;
  const rWinner = (await nlB.evaluate(async (id) => (await import("/browser-saves.ts" as string)).restoreBrowserSave(id), nlId)) as { ok: true; id: string };
  assert.equal(rWinner.ok, true);
  releaseNlA();
  const rLoser = (await pA) as { ok: true; id: string };
  await nlA.unroute("**/restore");
  assert.deepEqual(rLoser, { ok: true, id: rWinner.id }, "no-locks loser must converge on winner");
  assert.equal((await serverGames(nlB)).length, 1, "no-locks loser must clean up its duplicate server game");
  assert.equal((await readIdbSaves(nlB)).length, 1);

  // Case 1b: No-lock restore racing with delete -> late restore sees tombstone, returns not_found, cleans up server copy!
  await noLockCtx.clearCookies();
  let relDel!: () => void;
  const delGate = new Promise<void>((res) => { relDel = res; });
  let seenDel!: () => void;
  const waitDel = new Promise<void>((res) => { seenDel = res; });
  await nlA.route("**/restore", async (route) => { seenDel(); await delGate; return route.continue(); });
  const pLate = nlA.evaluate(async (id) => (await import("/browser-saves.ts" as string)).restoreBrowserSave(id), rWinner.id);
  await waitDel;
  await nlB.evaluate(async (id) => (await import("/browser-saves.ts" as string)).removeBrowserSave(id), rWinner.id);
  relDel();
  const rLate = await pLate;
  await nlA.unroute("**/restore");
  assert.deepEqual(rLate, { ok: false, code: "not_found" });
  assert.deepEqual(await serverGames(nlB), [], "late restore after delete must remove its extra server copy");
  assert.equal((await readIdbSaves(nlB)).length, 0);

  // #2 & #10 (failed restore rename): target newId collision keeps BOTH records intact; failed restore rename cleans up server copy!
  const colApp = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  await startDemoGame(colApp.page, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  const colId1 = colApp.page.url().split("#/")[1]!;
  await waitForIdb(colApp.page, 2);
  await colApp.page.evaluate(async (id1) => {
    const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("covel-browser-saves", 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const tx = db.transaction("saves", "readwrite");
    const s = tx.objectStore("saves");
    const rec = await new Promise<any>((res) => { const g = s.get(id1); g.onsuccess = () => res(g.result); });
    s.put({ ...rec, id: "unrelated-local", title: "Do Not Overwrite" });
    await new Promise<void>((res) => { tx.oncomplete = () => res(); });
  }, colId1);
  await colApp.context.clearCookies();
  let removedColliding = false;
  await colApp.page.route("**/restore", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "unrelated-local" }) }));
  await colApp.page.route("**/games/unrelated-local/remove", (r) => { removedColliding = true; return r.fulfill({ status: 200, contentType: "application/json", body: "null" }); });
  const colRes = await colApp.page.evaluate(async (id) => (await import("/browser-saves.ts" as string)).restoreBrowserSave(id), colId1);
  await colApp.page.unroute("**/restore");
  await colApp.page.unroute("**/games/unrelated-local/remove");
  assert.deepEqual(colRes, { ok: false, code: "conflict" });
  assert.equal(removedColliding, true, "colliding server copy must be cleaned up");
  const afterCol = await readIdbSaves(colApp.page);
  assert.equal(afterCol.length, 2);
  assert.equal(afterCol.find((r) => r.id === "unrelated-local")?.title, "Do Not Overwrite");

  // Restore when server /rename fails with 503 -> returns error, removes orphan server game, leaves IDB record untouched!
  await colApp.page.evaluate(async (id) => (await import("/browser-saves.ts" as string)).renameBrowserSave(id, "Keep Title"), colId1);
  await colApp.page.route("**/games/*/rename", (r) => r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "unavailable", message: "down", retryable: true } }) }));
  const renFailRes = await colApp.page.evaluate(async (id) => (await import("/browser-saves.ts" as string)).restoreBrowserSave(id), colId1);
  await colApp.page.unroute("**/games/*/rename");
  assert.deepEqual(renFailRes, { ok: false, code: "unavailable" });
  assert.deepEqual(await serverGames(colApp.page), [], "failed restore rename must remove orphan server copy");
  assert.equal((await readIdbSaves(colApp.page)).find((r) => r.id === colId1)?.title, "Keep Title");

  // #4 + #11: Failed tombstone write never broadcasts "deleted" & keeps record intact; failed remap cleans up server copy & tolerates cleanup error!
  const quotaCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => quotaCtx.close());
  await quotaCtx.addInitScript(() => {
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: unknown[]) {
      if (this.name === "saves" && (window as any).__forceQuota === true) throw new DOMException("full", "QuotaExceededError");
      return origPut.apply(this, args as [unknown, IDBValidKey?]);
    };
  });
  const qPage = await quotaCtx.newPage();
  const qErrors: string[] = [];
  qPage.on("pageerror", (e) => qErrors.push(e.message));
  await qPage.goto(pubServer.url);
  await startDemoGame(qPage, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  const qId = qPage.url().split("#/")[1]!;
  await waitForIdb(qPage, 2);

  // Force quota on tombstone delete -> returns quota error, 0 delete broadcasts, record stays intact!
  const qTabB = await quotaCtx.newPage();
  await qTabB.goto(pubServer.url);
  await qTabB.evaluate(() => {
    (window as any).__delEvents = 0;
    const ch = new BroadcastChannel("covel-saves");
    ch.onmessage = ({ data }: MessageEvent<{ type: string }>) => { if (data?.type === "deleted") (window as any).__delEvents++; };
  });
  await qPage.evaluate(() => { (window as any).__forceQuota = true; });
  const delFail = await qPage.evaluate(async (id) => (await import("/browser-saves.ts" as string)).removeBrowserSave(id), qId);
  await qTabB.waitForTimeout(80);
  assert.equal(delFail, "browser_save_quota");
  assert.equal(await qTabB.evaluate(() => (window as any).__delEvents), 0, "failed tombstone write must NOT broadcast deleted");
  assert.equal((await readIdbSaves(qPage)).length, 1);

  // Force quota on restore remap -> cleans up orphan server copy (/start has 0 games!) AND tolerates cleanup 500!
  await quotaCtx.clearCookies();
  const remapFail = await qPage.evaluate(async (id) => (await import("/browser-saves.ts" as string)).restoreBrowserSave(id), qId);
  assert.deepEqual(remapFail, { ok: false, code: "browser_save_quota" });
  assert.deepEqual(await serverGames(qPage), [], "failed remap must delete orphan server game");
  assert.equal((await readIdbSaves(qPage))[0]!.id, qId);

  await qPage.route("**/games/*/remove", (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "internal", message: "boom", retryable: false } }) }));
  const remapCleanupFail = await qPage.evaluate(async (id) => (await import("/browser-saves.ts" as string)).restoreBrowserSave(id), qId);
  await qPage.unroute("**/games/*/remove");
  assert.deepEqual(remapCleanupFail, { ok: false, code: "browser_save_quota" });
  assert.equal((await readIdbSaves(qPage))[0]!.id, qId);
  assert.deepEqual(qErrors, []);

  // #5: Failing ONLY the final GET /save with 503 while player stays idle retries automatically via bounded backoff!
  const retryApp = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  await startDemoGame(retryApp.page, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  await waitForIdb(retryApp.page, 2);
  const beforeFinal = (await readIdbSaves(retryApp.page))[0]!.stepCount;
  let failFinalOnce = true;
  await retryApp.page.route("**/games/*/save", (r) => {
    if (failFinalOnce) { failFinalOnce = false; return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "unavailable", message: "busy", retryable: true } }) }); }
    return r.continue();
  });
  await sendAnswer(retryApp.page, "Final idle turn");
  // No further user actions — bounded backoff retry must save the final step automatically!
  await waitForIdb(retryApp.page, beforeFinal + 1);
  await retryApp.page.unroute("**/games/*/save");
  // Persistent 503 exhausts bounded retries (1 + 3 backoff attempts) and surfaces soft storage notice!
  let persist503Count = 0;
  await retryApp.page.route("**/games/*/save", (r) => {
    persist503Count++;
    return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "unavailable", message: "down", retryable: true } }) });
  });
  await sendAnswer(retryApp.page, "Exhaust retries turn");
  await retryApp.page.getByText("Browser storage is unavailable here. Download your game to keep it.").waitFor({ state: "visible" });
  assert.equal(persist503Count, 4, "expected 1 initial + 3 bounded backoff retries");
  await retryApp.page.unroute("**/games/*/save");

  // #9: Throwing indexedDB & navigator.locks getters degrade cleanly without unhandled rejections!
  const throwCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => throwCtx.close());
  await throwCtx.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { get() { throw new DOMException("denied", "SecurityError"); } });
    Object.defineProperty(navigator, "locks", { get() { throw new DOMException("denied", "SecurityError"); } });
  });
  const throwPage = await throwCtx.newPage();
  const throwErrors: string[] = [];
  throwPage.on("pageerror", (e) => throwErrors.push(e.message));
  await throwPage.goto(pubServer.url);
  await throwPage.locator("main.home").waitFor({ state: "visible" });
  await startDemoGame(throwPage, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  await throwPage.getByText("Browser storage is unavailable here. Download your game to keep it.").waitFor({ state: "visible" });
  assert.deepEqual(throwErrors, []);

  // Phone 390x844 zh-CN public mode auto-save & restore with zero overflow.
  const phone = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await phone.page.locator("nav.worlds button", { hasText: /灯塔/ }).click();
  await phone.page.locator(".hero-actions button.action").first().click();
  await phone.page.locator("main.game").waitFor({ state: "visible" });
  await waitForIdb(phone.page, 1);
  await phone.context.clearCookies();
  await phone.page.goto(pubServer.url);
  await phone.page.locator("main.home").waitFor({ state: "visible" });
  await phone.page.locator("nav.worlds button", { hasText: /灯塔/ }).click();
  await phone.page.locator("nav.games a").first().click();
  await phone.page.locator("main.game").waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN restored public game");
  phone.assertNoErrors();

  // #11: Private mode (default) has ZERO accesses to indexedDB, BroadcastChannel, and navigator.locks across full lifecycle!
  const privServer = await startServer(t);
  const privCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => privCtx.close());
  await privCtx.addInitScript(() => {
    const counts = { idb: 0, channel: 0, locks: 0 };
    (window as any).__privApiCounts = counts;
    const origIdb = Object.getOwnPropertyDescriptor(window, "indexedDB")?.get ?? Object.getOwnPropertyDescriptor(Window.prototype, "indexedDB")?.get;
    if (origIdb) Object.defineProperty(window, "indexedDB", { get() { counts.idb++; return origIdb.call(this); } });
    const OrigBC = window.BroadcastChannel;
    if (OrigBC) (window as any).BroadcastChannel = function (...args: [string]) { counts.channel++; return new OrigBC(...args); };
    const origLocks = Object.getOwnPropertyDescriptor(Navigator.prototype, "locks")?.get;
    if (origLocks) Object.defineProperty(navigator, "locks", { get() { counts.locks++; return origLocks.call(this); } });
  });
  const privPage = await privCtx.newPage();
  const privErrors: string[] = [];
  privPage.on("pageerror", (e) => privErrors.push(e.message));
  await privPage.goto(privServer.url);
  await privPage.locator("main.home").waitFor({ state: "visible" });
  await startDemoGame(privPage, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  await sendAnswer(privPage, "Walk to the pier");
  await undo(privPage);
  await privPage.getByRole("button", { name: "Adjust this game" }).click();
  const privDrawer = privPage.getByRole("dialog", { name: "Adjust this game" });
  await privDrawer.getByRole("button", { name: "Rename" }).click();
  await privDrawer.getByRole("textbox", { name: "Save name" }).fill("Private Run");
  await privDrawer.getByRole("button", { name: "Save" }).first().click();
  await privDrawer.getByText("Private Run").waitFor({ state: "visible" });
  await privDrawer.getByRole("button", { name: "Close" }).click();
  await privPage.goto(privServer.url);
  await privPage.locator("main.home").waitFor({ state: "visible" });
  await privPage.locator("nav.worlds button", { hasText: "A Letter for the Lighthouse" }).click();
  await privPage.locator("nav.games").getByRole("button", { name: "Delete" }).click();
  await privPage.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await privPage.waitForTimeout(150);
  assert.deepEqual(await privPage.evaluate(() => (window as any).__privApiCounts), { idb: 0, channel: 0, locks: 0 });
  assert.deepEqual(privErrors, []);
});
