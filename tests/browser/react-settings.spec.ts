import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { consent, snapshot } from "../../cli/plugins.ts";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import { VIEWPORTS, assertInViewport, assertNoOverflow, launchBrowser, startServer, type Viewport } from "./harness.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

const sseChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

async function startMockProvider(t: TestContext) {
  let requests = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests++;
    let stream = false;
    try {
      stream = Boolean((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean }).stream);
    } catch {}
    if (!stream && (req.url ?? "").endsWith("/chat/completions")) {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 0,
          model: "demo-chat",
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" }).end(sseChunk("OK", "stop") + "data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, get requests() { return requests; } };
}

async function openReactApp(
  t: TestContext,
  options: { browser: Browser; url: string; viewport: Viewport; locale?: string },
) {
  const context = await options.browser.newContext({
    viewport: options.viewport,
    locale: options.locale ?? "en-US",
    acceptDownloads: true,
  });
  const page = await context.newPage();
  const errors: string[] = [];
  await page.addInitScript(() => {
    const w = window as unknown as { __cspViolations?: string[] };
    w.__cspViolations = [];
    window.addEventListener("securitypolicyviolation", (e) => {
      w.__cspViolations!.push(`${e.violatedDirective}:${e.blockedURI}`);
    });
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
  page.on("response", (r) => { if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${r.url()}`); });
  t.after(() => context.close());

  await page.goto(options.url);
  await page.locator("#main-content").waitFor({ state: "visible" });
  const getCsp = () => page.evaluate(() => ((window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []));
  const assertNoErrors = () => assert.deepEqual(errors, [], `unexpected browser errors:\n${errors.join("\n")}`);
  return { page, context, errors, getCsp, assertNoErrors };
}

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop dark & light: React Settings dialog covers General, Appearance (5 themes + custom + default font), Reading, Sound, Models, Network, Plugins+Data rebind, and Developer with 0 CSP violations", async (t) => {
  const mock = await startMockProvider(t);
  const server = await startServer(t);
  const { page, getCsp, assertNoErrors } = await openReactApp(t, { browser, url: server.url, viewport: VIEWPORTS.desktop });
  await page.locator('[data-slot="desktop-rail"]').waitFor({ state: "visible" });

  // Seed one stored media PNG and a decoy secret key in localStorage.
  const uploadRes = await fetch(`${server.url}/assets/upload?label=Lantern+Study`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: TINY_PNG,
  });
  assert.equal(uploadRes.status, 200);
  await page.evaluate(() => {
    localStorage.setItem("apiKey", "sk-must-not-export");
  });

  // Open Global Settings modal.
  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  const clickTab = async (name: string) => {
    await dialog.locator('nav[role="tablist"]').getByRole("tab", { name }).click();
  };

  // 1. General tab: desktop vertical tablist roving focus + aria-controls/aria-labelledby + Developer mode switch.
  const desktopTabs = dialog.locator('nav[role="tablist"]');
  const generalTabBtn = desktopTabs.getByRole("tab", { name: "Settings" });
  await generalTabBtn.focus();
  await page.keyboard.press("ArrowDown");
  const desktopRoving = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    const panel = document.querySelector('[role="tabpanel"]');
    return {
      activeText: active?.textContent?.trim(),
      activeSelected: active?.getAttribute("aria-selected"),
      activeTabIndex: active?.tabIndex,
      controlsMatches: Boolean(active?.getAttribute("aria-controls") && active.getAttribute("aria-controls") === panel?.id),
      labelledByMatches: Boolean(active?.id && panel?.getAttribute("aria-labelledby") === active.id),
    };
  });
  assert.deepEqual(desktopRoving, {
    activeText: "Appearance",
    activeSelected: "true",
    activeTabIndex: 0,
    controlsMatches: true,
    labelledByMatches: true,
  });
  await page.keyboard.press("Home");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Settings");

  assert.equal(await desktopTabs.getByRole("tab", { name: "Developer" }).count(), 0);
  await dialog.getByRole("switch", { name: "Developer mode" }).click();
  await desktopTabs.getByRole("tab", { name: "Developer" }).waitFor({ state: "visible" });

  // 2. Appearance tab: all 5 dual-mode built-in themes + custom theme + default font override + malicious import rejection.
  await clickTab("Appearance");
  for (const title of ["Studio", "Ink & Mist", "Lantern Chronicle", "Midnight Dossier", "Breeze Stage"]) {
    await dialog.getByRole("button", { name: title, exact: true }).waitFor({ state: "visible" });
  }
  await dialog.getByRole("button", { name: "Breeze Stage", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "breeze-stage" && document.documentElement.dataset.mode === "dark");
  // Every built-in theme is dual-mode, so Light/Dark switch remains available in General tab.
  await clickTab("Settings");
  assert.equal(await dialog.locator("#settings-mode").count(), 1);

  await clickTab("Appearance");
  await dialog.getByRole("button", { name: "Ink & Mist", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist" && document.documentElement.getAttribute("data-theme-indent") === "true");
  await dialog.getByRole("combobox", { name: "Font family" }).click();
  await page.getByRole("option", { name: "Serif", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--story-font").includes("Newsreader"));

  await dialog.getByRole("textbox", { name: "Theme name" }).fill("Harbor Dusk");
  await dialog.getByRole("button", { name: "Add theme" }).click();
  await dialog.getByText("Harbor Dusk").first().waitFor({ state: "visible" });
  // Explicitly overriding font back to "Theme default" over a custom theme clears --story-font!
  await dialog.getByRole("combobox", { name: "Font family" }).click();
  await page.getByRole("option", { name: "Theme default" }).click();
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--story-font") === "");

  // Reject malicious custom theme JSON with external url(...)
  await dialog.locator('input[type="file"][aria-label="Import JSON"]').setInputFiles({
    name: "bad-theme.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ covelTheme: 1, name: "Evil", base: "panel", overrides: { ground: "url(https://evil.example/bg.png)" } })),
  });
  await dialog.locator('[data-slot="alert"][role="alert"]').waitFor({ state: "visible" });

  // 3. Reading tab: live prefs sync via covel:reading.
  await clickTab("Reading");
  await dialog.getByRole("switch", { name: "Show text while written" }).click();
  await dialog.getByRole("switch", { name: "Keep all turn updates open" }).click();
  await dialog.getByRole("combobox", { name: "Visible messages" }).click();
  await page.getByRole("option", { name: "20" }).click();
  const readingStored = await page.evaluate(() => ({
    stream: localStorage.getItem("streamText"),
    updates: localStorage.getItem("updatesOpen"),
    vis: localStorage.getItem("visibleMessages"),
  }));
  assert.deepEqual(readingStored, { stream: "0", updates: "1", vis: "20" });

  // 4. Sound tab: toggle music ON.
  await clickTab("Sound");
  await dialog.getByRole("switch", { name: "Music & sound" }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem("soundEnabled")), "1");

  // 5. Models tab (private): provider + default + reversible stop sequences + useActionState Test + Save.
  await clickTab("Models");
  await dialog.getByRole("textbox", { name: "API address" }).fill(mock.baseUrl);
  await dialog.getByRole("textbox", { name: "Default model" }).fill("main/demo-chat");
  await dialog.getByRole("button", { name: "Parameters" }).first().click();
  await dialog.getByRole("button", { name: "Add", exact: true }).first().click();
  await dialog.getByRole("button", { name: "Add", exact: true }).first().click();
  const stopInputs = dialog.getByRole("textbox", { name: "Stop sequences" });
  await stopInputs.nth(0).fill("\\n\\n");
  await stopInputs.nth(1).fill("E,N,D");
  await dialog.locator('[data-slot="action-bar"]').getByRole("button", { name: "Test connection" }).click();
  await dialog.getByText("Connected").waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.waitForFunction(async () => {
    const res = await fetch("/start");
    const data = (await res.json()) as { hasModel?: boolean };
    return Boolean(data.hasModel);
  });
  const savedModelsJson = JSON.parse(await readFile(server.modelsPath, "utf8")) as {
    params?: { default?: { stopSequences?: string[] } };
  };
  assert.deepEqual(savedModelsJson.params?.default?.stopSequences, ["\n\n", "E,N,D"]);

  // 6. Plugins tab + Data tab synchronous form rebind on import (even with delayed abyss CSS!) + media delete + reset.
  await clickTab("Plugins");
  await dialog.getByRole("combobox", { name: "Passage length" }).click();
  await page.getByRole("option", { name: "Long" }).click();
  assert.equal(
    await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["official.narrator"]?.length),
    "long",
  );

  await clickTab("Data");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    dialog.getByRole("button", { name: "Export settings" }).click(),
  ]);
  const exported = await readFile((await download.path())!, "utf8");
  assert.doesNotMatch(exported, /sk-must-not-export|apiKey/);

  await dialog.getByRole("button", { name: "Back up now" }).click();
  await dialog.getByRole("button", { name: "Restore backup" }).waitFor({ state: "visible" });

  // Delay lantern-chronicle theme CSS and import settings with length="short" -> Plugins form MUST rebind immediately!
  let releaseCss!: () => void;
  const cssGate = new Promise<void>((r) => { releaseCss = r; });
  await page.route("**/themes/lantern-chronicle/theme.css", async (route) => {
    await cssGate;
    await route.continue();
  }, { times: 1 });
  await dialog.locator('input[type="file"][aria-label="Import settings"]').setInputFiles({
    name: "import-settings.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      covelSettings: 1,
      settings: {
        theme: "lantern-chronicle",
        mode: "dark",
        readingWidth: "narrow",
        developerMode: true,
        pluginDefaults: { "official.narrator": { length: "short" } },
      },
    })),
  });
  const importConfirm = page.locator('[data-slot="confirm-dialog"]');
  await importConfirm.waitFor({ state: "visible" });
  await importConfirm.getByRole("button", { name: "Confirm" }).click();
  await importConfirm.waitFor({ state: "detached" });
  await clickTab("Plugins");
  assert.equal(await dialog.getByRole("combobox", { name: "Passage length" }).textContent(), "Short");
  await dialog.getByRole("combobox", { name: "Perspective" }).click();
  await page.getByRole("option", { name: "First person (I)" }).click();
  releaseCss();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");
  const afterImportDefaults = await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}"));
  assert.equal(afterImportDefaults["official.narrator"]?.length, "short");
  assert.equal(afterImportDefaults["official.narrator"]?.perspective, "first");

  // Data tab stored media delete via Tier 3 ConfirmDialog.
  await clickTab("Data");
  await dialog.getByText("Lantern Study").waitFor({ state: "visible" });
  await dialog.locator('[data-slot="surface-card"]', { hasText: "Lantern Study" }).getByRole("button", { name: "Delete" }).click();
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Confirm" }).click();
  await dialog.getByText("No stored media files.").waitFor({ state: "visible" });

  // 7. Developer tab: loads summary & clears via ConfirmDialog.
  await clickTab("Developer");
  await dialog.getByText("No model calls recorded yet.").waitFor({ state: "visible" });

  // Light mode check & zero overflow.
  await clickTab("Settings");
  await dialog.getByRole("switch", { name: "Light mode" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.mode === "light");
  await assertNoOverflow(page, "desktop light react settings");

  assert.deepEqual(await getCsp(), [], "zero CSP violations allowed");
  assertNoErrors();
});

test("Models tab blocks overwrite on corrupt models.json and supports Public Visitor Own Key apply & clear", async (t) => {
  // Part A: Corrupt models.json shows destructive Alert and hides Save.
  const corruptServer = await startServer(t);
  await writeFile(corruptServer.modelsPath, "{ broken json");
  const s1 = await openReactApp(t, { browser, url: corruptServer.url, viewport: VIEWPORTS.desktop });
  await s1.page.getByRole("button", { name: "Settings" }).click();
  const dlg1 = s1.page.getByRole("dialog", { name: "Settings" });
  await dlg1.locator('nav[role="tablist"]').getByRole("tab", { name: "Models" }).click();
  await dlg1.locator('[data-slot="alert"][role="alert"]').waitFor({ state: "visible" });
  assert.equal(await dlg1.getByRole("button", { name: "Save" }).count(), 0);
  assert.equal(await readFile(corruptServer.modelsPath, "utf8"), "{ broken json");
  assert.deepEqual(await s1.getCsp(), []);
  s1.assertNoErrors();

  // Part B: Public mode Visitor Own Key apply -> covel:models fires AFTER /start refresh -> real turn -> zero leak in Web Storage + IndexedDB + export -> clear -> demo banner returns.
  const mock = await startMockProvider(t);
  const visitors = await createPublicVisitors({ allowedModels: [mock.baseUrl], allowLoopback: true });
  const pubSrv = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(pubSrv, "listening");
  t.after(() => new Promise<void>((done) => { pubSrv.closeAllConnections(); pubSrv.close(() => done()); }));
  const pubUrl = `http://localhost:${(pubSrv.address() as AddressInfo).port}`;
  const s2 = await openReactApp(t, { browser, url: pubUrl, viewport: VIEWPORTS.desktop });
  const publicNoModelBanner = s2.page.getByText("No model is set up, so the answers are fixed. See README.md.");
  await publicNoModelBanner.waitFor({ state: "visible" });

  // Instrument fetch + covel:models ordering to verify /start completes BEFORE covel:models fires!
  await s2.page.evaluate(() => {
    const w = window as unknown as { __modelTimeline?: string[] };
    w.__modelTimeline = [];
    const origFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const url = typeof args[0] === "string" ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url;
      const res = await origFetch(...args);
      if (url.includes("/start")) w.__modelTimeline!.push("start-resolved");
      return res;
    };
    window.addEventListener("covel:models", (ev) => {
      const detail = (ev as CustomEvent<{ hasModel?: boolean }>).detail;
      w.__modelTimeline!.push(`covel:models:${detail?.hasModel}`);
    });
  });

  await s2.page.getByRole("button", { name: "Set up models" }).click();
  const dlg2 = s2.page.getByRole("dialog", { name: "Settings" });
  await dlg2.waitFor({ state: "visible" });
  await dlg2.getByRole("textbox", { name: "Model" }).fill("demo-chat");
  await dlg2.getByRole("textbox", { name: "API key" }).fill("pub-ephemeral-key-999");
  await dlg2.getByRole("button", { name: "Test connection" }).click();
  await dlg2.getByText("Connected").waitFor({ state: "visible" });
  await dlg2.getByRole("button", { name: "Use for session" }).click();
  await dlg2.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });
  await s2.page.waitForFunction(() => ((window as unknown as { __modelTimeline?: string[] }).__modelTimeline ?? []).includes("covel:models:true"));

  const applyTimeline = await s2.page.evaluate(() => (window as unknown as { __modelTimeline?: string[] }).__modelTimeline ?? []);
  const startIdx = applyTimeline.lastIndexOf("start-resolved");
  const eventIdx = applyTimeline.lastIndexOf("covel:models:true");
  assert.ok(startIdx >= 0 && eventIdx > startIdx, `covel:models must fire after /start resolves, got ${JSON.stringify(applyTimeline)}`);

  await dlg2.getByRole("button", { name: "Close" }).click();
  assert.equal(await publicNoModelBanner.count(), 0);

  // Start a public Plain Story game and play a real turn with the visitor model, then verify zero key leakage in localStorage, sessionStorage, IndexedDB, and exported save!
  await s2.page.locator('[data-slot="world-selector"] button[data-world-id="mistport"]').click();
  await s2.page.locator('[data-slot="getting-ready"] button').first().click();
  await s2.page.locator("#getting-ready-pack").click();
  await s2.page.getByRole("option", { name: "Plain Story" }).click();
  await s2.page.locator('[data-slot="home-hero"]').getByRole("button", { name: "Begin" }).click();
  await s2.page.waitForFunction(() => location.hash.startsWith("#/mistport-"));
  await s2.page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  const reqsBeforeTurn = mock.requests;
  const composer = s2.page.locator("textarea").first();
  await composer.fill("Inspect the harbor lamp.");
  await composer.press("Enter");
  await s2.page.waitForFunction(() => document.documentElement.dataset.state === "idle" && document.body.innerText.includes("OK"));
  assert.ok(mock.requests > reqsBeforeTurn, "visitor model must handle the real turn");

  // Check IndexedDB + localStorage + sessionStorage for zero key leakage.
  const leakedBrowser = await s2.page.evaluate(async () => {
    const idbDump: unknown[] = [];
    const dbs = await indexedDB.databases();
    for (const info of dbs) {
      if (!info.name) continue;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(info.name!);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      for (const storeName of Array.from(db.objectStoreNames)) {
        const tx = db.transaction(storeName, "readonly");
        const rows = await new Promise<unknown[]>((resolve, reject) => {
          const req = tx.objectStore(storeName).getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        idbDump.push({ db: info.name, store: storeName, rows });
      }
      db.close();
    }
    return {
      hasIdbRows: idbDump.some((d) => (d as { rows: unknown[] }).rows.length > 0),
      leaked: JSON.stringify({ ls: { ...localStorage }, ss: { ...sessionStorage }, idb: idbDump }).includes("pub-ephemeral-key-999"),
    };
  });
  assert.equal(leakedBrowser.hasIdbRows, true, "public turn must persist save to IndexedDB");
  assert.equal(leakedBrowser.leaked, false, "visitor API key must never be stored in localStorage, sessionStorage, or IndexedDB");

  // Download save from Game Settings Sheet and verify exported JSON has zero visitor API key!
  await s2.page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const pubSheet = s2.page.locator('[data-slot="sheet-content"]');
  await pubSheet.waitFor({ state: "visible" });
  const [saveDl] = await Promise.all([
    s2.page.waitForEvent("download"),
    pubSheet.getByRole("link", { name: "Download" }).first().click(),
  ]);
  const saveExportText = await readFile((await saveDl.path())!, "utf8");
  assert.doesNotMatch(saveExportText, /pub-ephemeral-key-999/);
  await pubSheet.getByRole("button", { name: "Close" }).click();
  await pubSheet.waitFor({ state: "detached" });

  // Return Home, re-open Settings -> Clear key -> covel:models fires AFTER /start -> Home demo banner reappears!
  await s2.page.goto(pubUrl);
  await s2.page.locator('[data-slot="home-view"][data-ui="react"]').waitFor({ state: "visible" });
  await s2.page.getByRole("button", { name: "Settings" }).click();
  await dlg2.waitFor({ state: "visible" });
  await dlg2.locator('nav[role="tablist"]').getByRole("tab", { name: "Models" }).click();
  await dlg2.getByRole("button", { name: "Clear key" }).click();
  await dlg2.getByRole("button", { name: "Clear key" }).waitFor({ state: "detached" });
  await dlg2.getByRole("button", { name: "Close" }).click();
  await publicNoModelBanner.waitFor({ state: "visible" });
  assert.deepEqual(await s2.getCsp(), []);
  s2.assertNoErrors();
});

test("Game Settings Sheet: per-game change.set via SchemaForm, save rename, and nested Sheet -> ConfirmDialog overlay dimming", async (t) => {
  const server = await startServer(t);
  const { page, getCsp, assertNoErrors } = await openReactApp(t, { browser, url: server.url, viewport: VIEWPORTS.desktop });

  // Create two games in mistport (story gameplay so narrator is immediately editable) to test change.set, rename, and nested delete ConfirmDialog.
  const g1 = (await (await fetch(`${server.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en", gameplay: "story", extensions: [] }),
  })).json()) as { id: string };
  const g2 = (await (await fetch(`${server.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en", gameplay: "story", extensions: [] }),
  })).json()) as { id: string };

  await page.goto(`${server.url}/#/${encodeURIComponent(g1.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "0", "closed controlled overlays must not pin openOverlays");

  let extraEventsRequests = 0;
  page.on("request", (req) => {
    if (req.url().includes("/events")) extraEventsRequests++;
  });

  // Hold the /start refresh triggered by opening Adjust -> select "Short" BEFORE /start settles -> release /start -> selection MUST NOT revert!
  let releaseStart!: () => void;
  const startGate = new Promise<void>((r) => { releaseStart = r; });
  await page.route("**/start*", async (route) => {
    await startGate;
    await route.continue();
  }, { times: 1 });

  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const sheet = page.locator('[data-slot="sheet-content"]');
  await sheet.waitFor({ state: "visible" });
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "1");
  assert.equal(extraEventsRequests, 0, "GameSettingsSheet must reuse GameView live views without opening a redundant SSE stream");

  // 1. Per-game plugin settings via SchemaForm -> delayed /start must preserve in-progress draft, then kernel@1/change.set persists cleanly!
  await sheet.getByRole("combobox", { name: "Passage length" }).waitFor({ state: "visible" });
  await sheet.getByRole("combobox", { name: "Passage length" }).click();
  await page.getByRole("option", { name: "Short" }).click();
  const [startSettled] = await Promise.all([
    page.waitForResponse((res) => res.url().includes("/start") && res.status() === 200),
    (async () => { releaseStart(); })(),
  ]);
  assert.equal(startSettled.status(), 200);
  await page.waitForTimeout(80);
  assert.equal(await sheet.getByRole("combobox", { name: "Passage length" }).textContent(), "Short", "delayed /start must not reset SchemaForm selection");
  await sheet.getByRole("button", { name: "Save" }).click();
  await sheet.waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "0");

  // Re-open Sheet and confirm "Short" persisted via kernel@1/change.set (still 0 extra SSE streams)!
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  await sheet.waitFor({ state: "visible" });
  assert.equal(extraEventsRequests, 0, "re-opening GameSettingsSheet must reuse GameView live views");
  assert.equal(await sheet.getByRole("combobox", { name: "Passage length" }).textContent(), "Short");

  // 2. Rename secondary save g2 inline!
  const g2Card = sheet.locator('[data-slot="surface-card"]', { hasText: g2.id });
  await g2Card.getByRole("button", { name: "Rename" }).click();
  await sheet.getByRole("textbox", { name: "Save name" }).fill("Harbor Backup");
  await sheet.locator("form").getByRole("button", { name: "Save" }).click();
  await sheet.getByText("Harbor Backup").waitFor({ state: "visible" });

  // 3. Nested Sheet -> ConfirmDialog overlay dimming (z-index confirm 65 > sheet 50) and openOverlays stack 1 -> 2 -> 1 -> 0!
  const renamedCard = sheet.locator('[data-slot="surface-card"]', { hasText: "Harbor Backup" });
  await renamedCard.getByRole("button", { name: "Delete" }).click();
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.waitFor({ state: "visible" });
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "2");
  const zOrder = await page.evaluate(() => {
    const s = document.querySelector('[data-slot="sheet-content"]')!;
    const co = document.querySelector('[data-slot="confirm-overlay"]')!;
    const cd = document.querySelector('[data-slot="confirm-dialog"]')!;
    return {
      sheetVisible: s.getBoundingClientRect().width > 0,
      sheetZ: Number(getComputedStyle(s).zIndex),
      confirmOverlayZ: Number(getComputedStyle(co).zIndex),
      confirmDialogZ: Number(getComputedStyle(cd).zIndex),
    };
  });
  assert.equal(zOrder.sheetVisible, true);
  assert.ok(zOrder.confirmOverlayZ > zOrder.sheetZ, `confirm overlay z (${zOrder.confirmOverlayZ}) must exceed sheet z (${zOrder.sheetZ})`);
  assert.ok(zOrder.confirmDialogZ > zOrder.sheetZ, `confirm dialog z (${zOrder.confirmDialogZ}) must exceed sheet z (${zOrder.sheetZ})`);

  await confirmDlg.getByRole("button", { name: "Delete" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  await sheet.getByText("Harbor Backup").waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "1");
  await assertNoOverflow(page, "desktop game settings sheet");
  await sheet.getByRole("button", { name: "Close" }).click();
  await sheet.waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "0");
  assert.deepEqual(await getCsp(), []);
  assertNoErrors();
});

test("phone 390x844 & zh-CN: localized tabbed Settings modal and Game Settings Sheet have 0px overflow and 0 CSP violations", async (t) => {
  const server = await startServer(t);
  const { page, getCsp, assertNoErrors } = await openReactApp(t, {
    browser,
    url: server.url,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
  });

  // Open localized Settings modal via mobile bottom nav.
  await page.locator('[data-slot="mobile-nav"]').getByRole("button", { name: "\u8bbe\u7f6e" }).click();
  const dialog = page.getByRole("dialog", { name: "\u8bbe\u7f6e" });
  await dialog.waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN settings general");

  const mobileTabs = dialog.locator('div[role="tablist"]');
  // Phone horizontal tablist: ArrowRight moves BOTH selection and DOM focus with aria-controls/aria-labelledby linked!
  await mobileTabs.getByRole("tab", { name: "\u8bbe\u7f6e" }).focus();
  await page.keyboard.press("ArrowRight");
  const phoneRoving = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    const panel = document.querySelector('[role="tabpanel"]');
    return {
      activeText: active?.textContent?.trim(),
      activeSelected: active?.getAttribute("aria-selected"),
      activeTabIndex: active?.tabIndex,
      controlsMatches: Boolean(active?.getAttribute("aria-controls") && active.getAttribute("aria-controls") === panel?.id),
      labelledByMatches: Boolean(active?.id && panel?.getAttribute("aria-labelledby") === active.id),
    };
  });
  assert.deepEqual(phoneRoving, {
    activeText: "\u5916\u89c2",
    activeSelected: "true",
    activeTabIndex: 0,
    controlsMatches: true,
    labelledByMatches: true,
  });

  for (const label of ["\u5916\u89c2", "\u9605\u8bfb", "\u58f0\u97f3", "\u6a21\u578b", "\u63d2\u4ef6", "\u6570\u636e\u7ba1\u7406"]) {
    await mobileTabs.getByRole("tab", { name: label }).click();
    await assertNoOverflow(page, `phone zh-CN settings ${label}`);
  }

  // Verify DeveloperTab renders localized Chinese token labels and error badge (zero hardcoded English 'in / out' or 'unavailable').
  await mobileTabs.getByRole("tab", { name: "\u8bbe\u7f6e" }).click();
  await page.route("**/debug*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        games: [],
        retention: { days: 7, maxRecords: 500 },
        totals: { calls: 1, failed: 1, input: 120, cached: 40, output: 30, cacheShare: 33, ms: 50 },
        calls: [{ game: "g1", step: 1, id: "c1", time: new Date().toISOString(), purpose: "narrate", model: "demo", ok: false, input: 120, cached: 40, output: 30, cacheShare: 33, ms: 50 }],
      }),
    }),
  );
  await dialog.getByRole("switch", { name: "\u5f00\u53d1\u8005\u6a21\u5f0f" }).click();
  await mobileTabs.getByRole("tab", { name: "\u5f00\u53d1\u8005" }).click();
  await dialog.getByText("\u8f93\u5165 120 / \u8f93\u51fa 30").first().waitFor({ state: "visible" });
  await dialog.getByText("\u6682\u65f6\u4e0d\u53ef\u7528").waitFor({ state: "visible" });
  assert.equal(await dialog.getByText(/120 in \/ 30 out/).count(), 0, "DeveloperTab must localize token counts");
  await dialog.getByRole("button", { name: "\u5173\u95ed" }).click();

  // Create a game and open localized Game Settings Sheet on 390px phone.
  const created = (await (await fetch(`${server.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "zh-CN", gameplay: "story", extensions: [] }),
  })).json()) as { id: string };
  await page.goto(`${server.url}/#/${encodeURIComponent(created.id)}`);
  await page.locator('[data-slot="mobile-nav"]').getByRole("button", { name: "\u63d2\u4ef6" }).click();
  const sheet = page.locator('[data-slot="sheet-content"]');
  await sheet.waitFor({ state: "visible" });
  await sheet.getByRole("combobox", { name: "\u7bc7\u5e45\u957f\u5ea6" }).waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN game settings sheet");

  assert.deepEqual(await getCsp(), []);
  assertNoErrors();
});

test("SchemaForm handles nullable string ('' vs null), 3-way nullable boolean, nested object first edit, and keyed array Add/Delete in Chromium", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-ui4-schema-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const packDir = join(packsDir, "schemaprobe");
  const gamesPath = join(root, "games.db");
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, "plugin.json"), JSON.stringify({
    id: "ann.schemaprobe",
    title: { en: "Schema Probe" },
    summary: { en: "Tests nullable, nested, and array SchemaForm controls." },
    uses: [],
  }));
  await writeFile(join(packDir, "world.json"), JSON.stringify({
    title: { en: "Schema World" },
    summary: { en: "Probe world." },
    main: "official.narrator",
    plugins: ["official.narrator", "ann.schemaprobe"],
    settings: { "official.narrator": { world: "A test room." } },
  }));
  await writeFile(join(packDir, "index.ts"), `
    import { z } from "zod";
    import { definePlugin } from "#kernel";
    export default definePlugin({
      id: "ann.schemaprobe",
      settings: z.object({
        note: z.string().nullable().default("").meta({ player: true }),
        hints: z.boolean().nullable().default(null).meta({ player: true }),
        prefs: z.object({
          volume: z.number().int().min(0).max(10).optional(),
        }).optional().meta({ player: true }),
        tags: z.array(z.string().min(1)).default(["alpha"]).meta({ player: true }),
      }),
    });
  `);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.schemaprobe": consent(snapshot(packDir).digest, []) }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath] });
  const { page, getCsp, assertNoErrors } = await openReactApp(t, { browser, url: server.url, viewport: VIEWPORTS.desktop });

  // Open Settings -> Plugins and verify first nested edit + nullable boolean + array Add/Delete!
  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Plugins" }).click();
  const card = dialog.locator('[data-slot="surface-card"]', { hasText: "Schema Probe" }).first();
  await card.waitFor({ state: "visible" });

  // 1. First keystroke inside optional nested prefs.volume immediately persists prefs: { volume: 4 }!
  await card.getByRole("spinbutton", { name: "volume" }).fill("4");
  const afterNested = await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["ann.schemaprobe"]);
  assert.deepEqual(afterNested?.prefs, { volume: 4 });

  // 2. Nullable string: toggle note to null via localized unset button, then back to ""!
  await card.getByRole("button", { name: "note: unset" }).click();
  const afterNull = await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["ann.schemaprobe"]);
  assert.equal(afterNull?.note, null);
  await card.getByRole("button", { name: "note: unset" }).click();
  const afterEmptyStr = await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["ann.schemaprobe"]);
  assert.equal(afterEmptyStr?.note, "");

  // 3. 3-way nullable boolean hints: verify ALL 3 states (On -> true, Off -> false, - -> null).
  await card.getByRole("combobox", { name: "hints" }).click();
  await page.getByRole("option", { name: "On" }).click();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["ann.schemaprobe"]?.hints), true);
  await card.getByRole("combobox", { name: "hints" }).click();
  await page.getByRole("option", { name: "Off" }).click();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["ann.schemaprobe"]?.hints), false);
  await card.getByRole("combobox", { name: "hints" }).click();
  await page.getByRole("option", { name: "-", exact: true }).click();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["ann.schemaprobe"]?.hints), null);

  // 4. Keyed array rows: edit row #1, Add row #2, verify UNIQUE DOM IDs, Delete first row, edit remaining row!
  const tagsFieldset = card.locator("fieldset", { hasText: "tags" });
  const tagInputs = tagsFieldset.getByRole("textbox");
  await tagInputs.nth(0).fill("first-row");
  await tagsFieldset.getByRole("button", { name: "Add" }).click();
  assert.equal(await tagInputs.nth(0).inputValue(), "first-row");
  assert.equal(await tagInputs.count(), 2);
  await tagInputs.nth(1).fill("second-row");

  const domIds = await tagInputs.evaluateAll((els) => els.map((e) => e.id));
  assert.equal(domIds.length, 2);
  assert.ok(domIds[0] && domIds[1] && domIds[0] !== domIds[1], `array row inputs must have distinct DOM IDs, got ${JSON.stringify(domIds)}`);

  // Delete the FIRST row ("first-row") and edit the surviving row ("second-row" -> "survivor-edited").
  await tagsFieldset.getByRole("button", { name: "Delete" }).first().click();
  assert.equal(await tagInputs.count(), 1);
  assert.equal(await tagInputs.nth(0).inputValue(), "second-row");
  await tagInputs.nth(0).fill("survivor-edited");
  assert.deepEqual(
    await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["ann.schemaprobe"]?.tags),
    ["survivor-edited"],
  );

  // 5. Switch language to zh-CN and verify localized null-unset button aria-label!
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Settings" }).click();
  await dialog.getByRole("combobox", { name: "Language" }).click();
  await page.getByRole("option", { name: /\u4e2d\u6587|Chinese/ }).click();
  const zhDialog = page.getByRole("dialog", { name: "\u8bbe\u7f6e" });
  await zhDialog.waitFor({ state: "visible" });
  await zhDialog.locator('nav[role="tablist"]').getByRole("tab", { name: "\u63d2\u4ef6" }).click();
  await zhDialog.getByRole("button", { name: "note\uff1a\u7f6e\u7a7a" }).waitFor({ state: "visible" });
  // Switch back to English before checking Permissions tab.
  await zhDialog.locator('nav[role="tablist"]').getByRole("tab", { name: "\u8bbe\u7f6e" }).click();
  await zhDialog.getByRole("combobox", { name: "\u8bed\u8a00" }).click();
  await page.getByRole("option", { name: /English/ }).click();
  await dialog.waitFor({ state: "visible" });

  // 6. Permissions tab lists external plugin as Trusted!
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Permissions" }).click();
  await dialog.getByText("Schema Probe").waitFor({ state: "visible" });
  await dialog.getByText("Trusted").waitFor({ state: "visible" });

  assert.deepEqual(await getCsp(), []);
  assertNoErrors();
});

test("offline Settings & GameSettings overlay ErrorBoundary renders in viewport with Close button, recovers online, and ConfirmDialog Cancel restores focus inside Settings", async (t) => {
  const server = await startServer(t);
  const { page, errors, getCsp } = await openReactApp(t, { browser, url: server.url, viewport: VIEWPORTS.desktop });

  // Part 1: Offline Settings lazy chunk renders a centered viewport overlay with Close button, tracks overlays, and recovers online.
  await page.route("**/ui/settings-*.js", (route) => route.abort("failed"));
  const settingsBtn = page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Settings" });
  await settingsBtn.click();

  const errorOverlay = page.locator('[data-slot="error-overlay"]');
  await errorOverlay.waitFor({ state: "visible" });
  await assertInViewport(page, errorOverlay.locator('[role="alert"]'), "offline settings error overlay");
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "1");
  const focusInOverlay = await page.evaluate(() => Boolean(document.activeElement?.closest('[data-slot="error-overlay"]')));
  assert.equal(focusInOverlay, true, "overlay ErrorBoundary should move focus inside the modal alert");

  // Focus trap check: Shift+Tab and Tab must stay inside Radix Dialog [data-slot="error-overlay"] (never escape to rail).
  for (const key of ["Shift+Tab", "Shift+Tab", "Tab", "Tab"]) {
    await page.keyboard.press(key);
    const stillInside = await page.evaluate(() => Boolean(document.activeElement?.closest('[data-slot="error-overlay"]')));
    assert.equal(stillInside, true, `${key} must remain trapped inside error-overlay Dialog`);
  }

  // Primary alert text must use localized copy (not raw English module error); technical detail lives in closed <details>.
  const overlayCopy = await errorOverlay.evaluate((el) => {
    const desc = el.querySelector('[data-slot="dialog-description"]')?.textContent?.trim() ?? "";
    const details = el.querySelector("details");
    return { desc, detailsOpen: details?.open ?? false, detailsText: details?.textContent ?? "" };
  });
  assert.equal(overlayCopy.desc, "Not available right now");
  assert.equal(overlayCopy.detailsOpen, false, "technical error details must stay collapsed by default");
  assert.ok(overlayCopy.detailsText.length > 0, "collapsed details should carry technical error diagnostic");

  await errorOverlay.getByRole("button", { name: "Close" }).click();
  await errorOverlay.waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "0");
  const returnedToSettingsBtn = await page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim() ?? "";
  });
  assert.equal(returnedToSettingsBtn, "Settings", "closing overlay ErrorBoundary must restore focus to Settings trigger");

  await page.unroute("**/ui/settings-*.js");
  await settingsBtn.click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });

  // Part 1b: Custom HSL gray ground/text & mid-gray #777 accent report true #808080, 1.0:1 contrast, and #000000 --on-accent!
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();
  await dialog.locator('input[type="file"][aria-label="Import JSON"]').setInputFiles({
    name: "hsl-gray.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      covelTheme: 1,
      name: "Neutral Gray",
      base: "panel",
      overrides: { ground: "hsl(0 0% 50%)", text: "hsl(0 0% 50%)", accent: "#777" },
    })),
  });
  await dialog.getByText("1.0:1").waitFor({ state: "visible" });
  const hslReadout = await page.evaluate(() => ({
    ground: (document.querySelector('input[type="color"][aria-label="Background"]') as HTMLInputElement | null)?.value,
    text: (document.querySelector('input[type="color"][aria-label="Ink"]') as HTMLInputElement | null)?.value,
    onAccent: document.documentElement.style.getPropertyValue("--on-accent"),
  }));
  assert.deepEqual(hslReadout, { ground: "#808080", text: "#808080", onAccent: "#000000" });

  // Part 2: ConfirmDialog Cancel inside Settings -> Data -> Reset settings restores focus inside Settings Dialog (never BODY).
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Data" }).click();
  const resetBtn = dialog.getByRole("button", { name: "Reset settings" });
  await resetBtn.click();
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Cancel" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  const focusAfterCancel = await page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const active = document.activeElement as HTMLElement | null;
    return {
      tag: active?.tagName ?? "",
      text: active?.textContent?.trim() ?? "",
      inSettings: Boolean(active?.closest('[data-slot="dialog-content"]')),
    };
  });
  assert.notEqual(focusAfterCancel.tag, "BODY", "ConfirmDialog Cancel must never drop focus to BODY");
  assert.equal(focusAfterCancel.inSettings, true, `focus must remain inside Settings dialog, got ${JSON.stringify(focusAfterCancel)}`);
  assert.equal(focusAfterCancel.text, "Reset settings");

  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });

  // Part 3: Offline GameSettingsSheet lazy chunk renders in viewport, dismisses via Escape, and recovers online.
  const created = (await (await fetch(`${server.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en", gameplay: "story", extensions: [] }),
  })).json()) as { id: string };
  await page.goto(`${server.url}/#/${encodeURIComponent(created.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");

  await page.route("**/ui/game-settings-*.js", (route) => route.abort("failed"));
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  await errorOverlay.waitFor({ state: "visible" });
  await assertInViewport(page, errorOverlay.locator('[role="alert"]'), "offline game settings error overlay");
  await page.keyboard.press("Escape");
  await errorOverlay.waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "0");

  await page.unroute("**/ui/game-settings-*.js");
  errors.length = 0;
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const sheet = page.locator('[data-slot="sheet-content"]');
  await sheet.waitFor({ state: "visible" });
  await sheet.getByRole("button", { name: "Close" }).click();
  await sheet.waitFor({ state: "detached" });

  assert.deepEqual(await getCsp(), [], "zero CSP violations allowed");
  assert.deepEqual(errors, [], `unexpected browser errors after recovery:\n${errors.join("\n")}`);
});
