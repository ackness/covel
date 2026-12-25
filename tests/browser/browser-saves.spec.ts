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

test("public mode auto-saves after steps & undo, supports offline download, restores transparently on Home & mid-session, and syncs rename", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  const { page, context, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });

  await startDemoGame(page, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  const firstId = page.url().split("#/")[1]!;
  await waitForIdb(page, 2);
  const afterStart = await readIdbSaves(page);
  assert.equal(afterStart.length, 1);
  assert.equal(afterStart[0]!.id, firstId);
  const startSteps = afterStart[0]!.stepCount;

  // Auto-save also records undo steps cleanly.
  await sendAnswer(page, "Look at the harbor fog");
  await waitForIdb(page, startSteps + 1);
  const beforeUndoSteps = (await readIdbSaves(page))[0]!.stepCount;
  await undo(page);
  await waitForIdb(page, beforeUndoSteps + 1);
  const afterUndoSteps = (await readIdbSaves(page))[0]!.stepCount;
  assert.ok(afterUndoSteps > beforeUndoSteps, "undo appends a step that auto-saves");

  // Rename via Adjust drawer and verify IndexedDB stores the title.
  await page.getByRole("button", { name: "Adjust this game" }).click();
  const drawer = page.getByRole("dialog", { name: "Adjust this game" });
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("button", { name: "Rename" }).click();
  await drawer.getByRole("textbox", { name: "Save name" }).fill("Harbour Run");
  await drawer.getByRole("button", { name: "Save" }).first().click();
  await drawer.getByText("Harbour Run").waitFor({ state: "visible" });
  await drawer.getByRole("button", { name: "Close" }).click();
  await page.waitForTimeout(150);
  assert.equal((await readIdbSaves(page))[0]!.title, "Harbour Run");

  // Simulate server forgetting the visitor (clear session cookie -> fresh server kernel has 0 games!).
  await context.clearCookies();
  await page.goto(server.url);
  await page.locator("main.home").waitFor({ state: "visible" });
  await page.locator("nav.worlds button", { hasText: "A Letter for the Lighthouse" }).click();
  await page.locator("nav.games").getByText("Harbour Run").waitFor({ state: "visible" });
  await assertNoOverflow(page, "public home with evicted browser save");

  // Offline download works on an evicted browser-only save without server 404.
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("nav.games a", { hasText: "Download" }).click(),
  ]);
  const dlPath = await dl.path();
  assert.ok(dlPath, "expected browser Blob download");
  const exported = JSON.parse(await readFile(dlPath, "utf8")) as { covel: number; steps: unknown[] };
  assert.equal(exported.covel, 1);
  assert.equal(exported.steps.length, afterUndoSteps);

  // Clicking the forgotten save transparently restores it to the server and preserves title + story with 0 HTTP errors!
  await page.locator("nav.games a", { hasText: "Harbour Run" }).click();
  await page.locator("main.game").waitFor({ state: "visible" });
  await waitForState(page, "idle");
  const restoredId = page.url().split("#/")[1]!;
  assert.notEqual(restoredId, firstId, "server assigns a fresh id on restore");
  assert.match((await page.locator("main.game").textContent()) ?? "", /I am Ash/);
  const afterHomeRestore = await readIdbSaves(page);
  assert.equal(afterHomeRestore.length, 1);
  assert.equal(afterHomeRestore[0]!.id, restoredId);
  assert.equal(afterHomeRestore[0]!.title, "Harbour Run");
  assertNoErrors();

  // Mid-session eviction: clear cookie while still on the game page and send a new turn -> auto-restores & commits turn!
  const midPage = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  await startDemoGame(midPage.page, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  await waitForIdb(midPage.page, 2);
  const midStartSteps = (await readIdbSaves(midPage.page))[0]!.stepCount;
  const idBeforeEvict = midPage.page.url().split("#/")[1]!;
  await midPage.context.clearCookies();
  await midPage.page.locator("main.game form").getByRole("textbox").fill("Walk toward the lighthouse");
  await midPage.page.locator("main.game form").getByRole("button").click();
  await midPage.page.waitForFunction((oldId) => location.hash.slice(2) !== oldId && document.documentElement.dataset.state === "idle", idBeforeEvict);
  assert.match((await midPage.page.locator("main.game").textContent()) ?? "", /Walk toward the lighthouse/);
  const afterMid = await readIdbSaves(midPage.page);
  assert.equal(afterMid.length, 1);
  assert.ok(afterMid[0]!.stepCount > midStartSteps);

  // Mid-session eviction where replayed call fails (409 conflict): reports the error visibly & restores draft instead of swallowing!
  const conflictId = midPage.page.url().split("#/")[1]!;
  let blockedReplay = false;
  await midPage.page.route("**/games/*/call", (route) => {
    if (!route.request().url().includes(conflictId) && !blockedReplay) {
      blockedReplay = true;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "conflict", message: "conflict", retryable: false } }) });
    }
    return route.continue();
  });
  await midPage.context.clearCookies();
  await midPage.page.locator("main.game form").getByRole("textbox").fill("Draft preserved on conflict");
  await midPage.page.locator("main.game form").getByRole("button").click();
  await midPage.page.getByText("Something else changed it at the same time").waitFor({ state: "visible" });
  assert.equal(await midPage.page.locator("main.game form").getByRole("textbox").inputValue(), "Draft preserved on conflict");
  await midPage.page.unroute("**/games/*/call");
});

test("two tabs never overwrite newer steps, guard conflicts, deduplicate restore, block delete resurrection, and broadcast alias deletion", async (t) => {
  const server = await startServer(t, { args: ["--public"] });
  const { page: tabA, context, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });

  await startDemoGame(tabA, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  const gameId = tabA.url().split("#/")[1]!;
  await waitForIdb(tabA, 2);
  const snapshotOld = await tabA.evaluate(async (id) => (await fetch(`/games/${encodeURIComponent(id)}/save`)).json(), gameId);

  // Open Tab B in the SAME browser context on the SAME game and advance it by 1 more turn.
  const tabB = await context.newPage();
  await tabB.goto(`${server.url}/#/${encodeURIComponent(gameId)}`);
  await tabB.locator("main.game").waitFor({ state: "visible" });
  await waitForState(tabB, "idle");
  await sendAnswer(tabB, "Tab B newer turn");
  await waitForIdb(tabB, snapshotOld.steps.length + 1);
  const newerSteps = (await readIdbSaves(tabB))[0]!.stepCount;

  // 1. Stale older write from Tab A must NOT overwrite Tab B's newer save.
  await tabA.route(`**/games/${gameId}/save`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(snapshotOld) }),
  );
  const staleRes = await tabA.evaluate(async (id) => {
    const path = "/browser-saves.ts";
    const mod = (await import(path)) as { persistLiveSave: (id: string, world: string | null) => Promise<{ saved: boolean; issue?: string }> };
    return await mod.persistLiveSave(id, "mist-harbour");
  }, gameId);
  assert.equal(staleRes.saved, true);
  assert.equal(staleRes.issue, undefined);
  await tabA.unroute(`**/games/${gameId}/save`);
  assert.equal((await readIdbSaves(tabB))[0]!.stepCount, newerSteps, "stale Tab A write must never clobber Tab B's newer save");

  // 2. Divergent fork write returns "conflict" and preserves Tab B's save untouched in IndexedDB.
  const diverged = structuredClone(snapshotOld);
  while (diverged.steps.length < newerSteps) {
    const prev = diverged.steps.at(-1)!;
    diverged.steps.push({ ...prev, seq: prev.seq + 1, parent: prev.seq, call: { ...prev.call, request: `fork-${prev.seq + 1}` } });
  }
  await tabA.route(`**/games/${gameId}/save`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(diverged) }),
  );
  const conflictRes = await tabA.evaluate(async (id) => {
    const path = "/browser-saves.ts";
    const mod = (await import(path)) as { persistLiveSave: (id: string, world: string | null) => Promise<{ saved: boolean; issue?: string }> };
    return await mod.persistLiveSave(id, "mist-harbour");
  }, gameId);
  await tabA.unroute(`**/games/${gameId}/save`);
  assert.equal(conflictRes.saved, false);
  assert.equal(conflictRes.issue, "conflict");
  assert.equal((await readIdbSaves(tabB))[0]!.stepCount, newerSteps);

  // 3. Concurrent two-tab restore of the SAME evicted game deduplicates under Web Locks to ONE single restored ID!
  await context.clearCookies();
  const [rA, rB] = await Promise.all([
    tabA.evaluate(async (id) => {
      const path = "/browser-saves.ts";
      const mod = (await import(path)) as { restoreBrowserSave: (id: string) => Promise<{ ok: boolean; id?: string }> };
      return await mod.restoreBrowserSave(id);
    }, gameId),
    tabB.evaluate(async (id) => {
      const path = "/browser-saves.ts";
      const mod = (await import(path)) as { restoreBrowserSave: (id: string) => Promise<{ ok: boolean; id?: string }> };
      return await mod.restoreBrowserSave(id);
    }, gameId),
  ]);
  assert.equal(rA.ok, true);
  assert.equal(rB.ok, true);
  assert.equal(rA.id, rB.id, "concurrent two-tab restore must converge on the same server id");
  const afterConcurrent = await readIdbSaves(tabB);
  assert.equal(afterConcurrent.length, 1, "must not duplicate IndexedDB save records");
  assert.equal(afterConcurrent[0]!.id, rA.id);

  // 4. Deleting in Tab B writes a tombstone, broadcasts ALL linked IDs (including old alias) to Tab A, and blocks resurrection!
  await tabA.goto(`${server.url}/#/${encodeURIComponent(rA.id!)}`);
  await tabA.locator("main.game").waitFor({ state: "visible" });
  await waitForState(tabA, "idle");
  const restoredSnap = await tabA.evaluate(async (id) => (await fetch(`/games/${encodeURIComponent(id)}/save`)).json(), rA.id!);
  // Listen on Tab A for the exact deleted ids payload (must include BOTH restored ID and original alias!).
  const deletedPromise = tabA.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const ch = new BroadcastChannel("covel-saves");
        ch.onmessage = ({ data }: MessageEvent<{ type: string; ids?: string[] }>) => {
          if (data?.type === "deleted" && data.ids) { ch.close(); resolve(data.ids); }
        };
      }),
  );
  await tabB.goto(server.url);
  await tabB.locator("main.home").waitFor({ state: "visible" });
  await tabB.locator("nav.worlds button", { hasText: "A Letter for the Lighthouse" }).click();
  await tabB.locator("nav.games").getByRole("button", { name: "Delete" }).click();
  await tabB.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  const broadcastDeletedIds = await deletedPromise;
  assert.ok(broadcastDeletedIds.includes(rA.id!), "delete broadcast must include current id");
  assert.ok(broadcastDeletedIds.includes(gameId), "delete broadcast must include old alias id");
  await tabB.waitForFunction(async () => {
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
    return list.filter((r) => !r.deleted).length === 0;
  });
  await tabA.getByText("This game has been deleted.").waitFor({ state: "visible" });

  // Stale racing persistLiveSave from a fresh tab (no in-memory deleted cache!) must NOT resurrect tombstoned ID or alias!
  const tabC = await context.newPage();
  await tabC.goto(server.url);
  await tabC.locator("main.home").waitFor({ state: "visible" });
  await tabC.route("**/games/*/save", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(restoredSnap) }),
  );
  await tabC.evaluate(async ({ curId, oldId }: { curId: string; oldId: string }) => {
    const path = "/browser-saves.ts";
    const mod = (await import(path)) as { persistLiveSave: (id: string, world: string | null) => Promise<unknown> };
    await mod.persistLiveSave(curId, "mist-harbour");
    await mod.persistLiveSave(oldId, "mist-harbour");
  }, { curId: rA.id!, oldId: gameId });
  await tabC.unroute("**/games/*/save");
  assert.equal((await readIdbSaves(tabC)).length, 0, "tombstone must block resurrection of both current ID and old alias");
  assertNoErrors();
});

test("graceful degradation on blocked/quota IndexedDB, failed remap cleanup, transient save retry, private mode untouched, and phone zh-CN", async (t) => {
  const pubServer = await startServer(t, { args: ["--public"] });

  // 1. IndexedDB blocked -> game still plays cleanly, shows localized notice, and rename surfaces local storage error.
  const brokenCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => brokenCtx.close());
  await brokenCtx.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { value: { open() { throw new DOMException("blocked", "SecurityError"); } } });
  });
  const brokenPage = await brokenCtx.newPage();
  const brokenErrors: string[] = [];
  brokenPage.on("pageerror", (e) => brokenErrors.push(e.message));
  await brokenPage.goto(pubServer.url);
  await brokenPage.locator("main.home").waitFor({ state: "visible" });
  await startDemoGame(brokenPage, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  await brokenPage.getByText("Browser storage is unavailable here. Download your game to keep it.").waitFor({ state: "visible" });
  await brokenPage.getByRole("button", { name: "Adjust this game" }).click();
  const brokenDrawer = brokenPage.getByRole("dialog", { name: "Adjust this game" });
  await brokenDrawer.waitFor({ state: "visible" });
  await brokenDrawer.getByRole("button", { name: "Rename" }).click();
  await brokenDrawer.getByRole("textbox", { name: "Save name" }).fill("Blocked Local");
  await brokenDrawer.getByRole("button", { name: "Save" }).first().click();
  await brokenDrawer.getByText("Browser storage is unavailable here. Download your game to keep it.").waitFor({ state: "visible" });
  assert.deepEqual(brokenErrors, []);

  // 2. IndexedDB QuotaExceededError -> game plays cleanly and shows localized quota notice; failed remap does not duplicate records.
  const quotaCtx = await browser.newContext({ viewport: VIEWPORTS.desktop, locale: "en-US" });
  t.after(() => quotaCtx.close());
  await quotaCtx.addInitScript(() => {
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: unknown[]) {
      if (this.name === "saves" && (window as any).__forceQuota !== false) throw new DOMException("full", "QuotaExceededError");
      return origPut.apply(this, args as [unknown, IDBValidKey?]);
    };
  });
  const quotaPage = await quotaCtx.newPage();
  const quotaErrors: string[] = [];
  quotaPage.on("pageerror", (e) => quotaErrors.push(e.message));
  await quotaPage.goto(pubServer.url);
  await quotaPage.locator("main.home").waitFor({ state: "visible" });
  await startDemoGame(quotaPage, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  await quotaPage.getByText("Browser storage is full, so this step could not be saved locally. Download a copy to keep it.").waitFor({ state: "visible" });
  // Allow initial save, then trigger QuotaExceededError during restore remap -> returns error, keeps 1 intact record!
  const qId = quotaPage.url().split("#/")[1]!;
  await quotaPage.evaluate(async (id) => {
    (window as any).__forceQuota = false;
    const path = "/browser-saves.ts";
    const mod = (await import(path)) as { persistLiveSave: (id: string, w: string | null) => Promise<unknown> };
    await mod.persistLiveSave(id, "mist-harbour");
    (window as any).__forceQuota = true;
  }, qId);
  await quotaCtx.clearCookies();
  const remapFail = await quotaPage.evaluate(async (id) => {
    const path = "/browser-saves.ts";
    const mod = (await import(path)) as { restoreBrowserSave: (id: string) => Promise<{ ok: boolean; code?: string }> };
    return await mod.restoreBrowserSave(id);
  }, qId);
  assert.deepEqual(remapFail, { ok: false, code: "browser_save_quota" });
  const intact = await readIdbSaves(quotaPage);
  assert.equal(intact.length, 1);
  assert.equal(intact[0]!.id, qId, "failed remap must leave original record intact without duplicating");
  assert.deepEqual(quotaErrors, []);

  // 3. Transient GET /save failure does not permanently drop save; clearing title before first save does not fall back to initialTitle.
  const retryApp = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.desktop, locale: "en-US", allowHttpErrors: true });
  let failSaveOnce = true;
  await retryApp.page.route("**/games/*/save", (route) => {
    if (failSaveOnce) { failSaveOnce = false; return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "unavailable", message: "busy", retryable: true } }) }); }
    return route.continue();
  });
  await startDemoGame(retryApp.page, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  await waitForIdb(retryApp.page, 2);
  const clearId = "clear-title-race";
  const clearSnap = await retryApp.page.evaluate(async (id) => (await fetch(`/games/${encodeURIComponent(id)}/save`)).json(), retryApp.page.url().split("#/")[1]!);
  await retryApp.page.route(`**/games/${clearId}/save`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(clearSnap) }),
  );
  await retryApp.page.evaluate(async (id) => {
    const path = "/browser-saves.ts";
    const mod = (await import(path)) as { renameBrowserSave: (id: string, title: string) => Promise<unknown>; persistLiveSave: (id: string, w: string | null, t?: string) => Promise<unknown> };
    await mod.renameBrowserSave(id, "");
    await mod.persistLiveSave(id, "mist-harbour", "StaleInitialTitle");
  }, clearId);
  const clearedRec = (await readIdbSaves(retryApp.page)).find((r) => r.id === clearId);
  assert.ok(clearedRec, "expected record to be persisted");
  assert.equal(clearedRec.title, undefined, "clearing title to empty string before first save must not fall back to initialTitle");
  await retryApp.page.unroute("**/games/*/save");

  // 4. Phone 390x844 zh-CN public mode auto-save & restore after cookie clear with zero overflow.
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

  // 5. Private mode (default) never creates the covel-browser-saves IndexedDB database.
  const priv = await openApp(t, { browser, viewport: VIEWPORTS.desktop, locale: "en-US" });
  await startDemoGame(priv.page, { world: "A Letter for the Lighthouse", intro: "I am Ash" });
  await undo(priv.page);
  await priv.page.waitForTimeout(200);
  const dbs = await priv.page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  assert.equal(dbs.includes("covel-browser-saves"), false, "private mode must not touch IndexedDB");
  priv.assertNoErrors();
});
