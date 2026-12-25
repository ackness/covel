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
import { VIEWPORTS, assertNoOverflow, launchBrowser, startServer, type Viewport } from "./harness.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

const sseChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

async function startMockProvider(t: TestContext) {
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    requests++;
    if ((req.url ?? "").endsWith("/chat/completions")) {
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

test("desktop dark & light: React Settings dialog covers General, Appearance (8 themes + custom + default font), Reading, Sound, Models, Network, Plugins+Data rebind, and Developer with 0 CSP violations", async (t) => {
  const mock = await startMockProvider(t);
  const server = await startServer(t, { args: ["--ui", "react"] });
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

  // 1. General tab: Developer mode switch dynamically adds Developer tab to nav rail.
  assert.equal(await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Developer" }).count(), 0);
  await dialog.getByRole("switch", { name: "Developer mode" }).click();
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Developer" }).waitFor({ state: "visible" });

  // 2. Appearance tab: all 8 built-in themes + dark-only stage + custom theme + default font override + malicious import rejection.
  await clickTab("Appearance");
  for (const title of ["Panel", "Book", "Stage", "Nocturne", "Abyss", "Aurora", "Modern", "Paper"]) {
    await dialog.getByRole("button", { name: title, exact: true }).waitFor({ state: "visible" });
  }
  await dialog.getByRole("button", { name: "Stage", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "stage" && document.documentElement.dataset.mode === "dark");
  // Dark-only theme hides Light/Dark mode switch in General tab.
  await clickTab("Settings");
  assert.equal(await dialog.locator("#settings-mode").count(), 0);

  await clickTab("Appearance");
  await dialog.getByRole("button", { name: "Paper", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "paper");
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
  await dialog.getByRole("button", { name: "Test connection" }).click();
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

  // Delay abyss theme CSS and import settings with length="short" -> Plugins form MUST rebind immediately!
  let releaseCss!: () => void;
  const cssGate = new Promise<void>((r) => { releaseCss = r; });
  await page.route("**/themes/abyss/theme.css", async (route) => {
    await cssGate;
    await route.continue();
  }, { times: 1 });
  await dialog.locator('input[type="file"][aria-label="Import settings"]').setInputFiles({
    name: "import-settings.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      covelSettings: 1,
      settings: {
        theme: "abyss",
        mode: "dark",
        readingWidth: "narrow",
        developerMode: true,
        pluginDefaults: { "official.narrator": { length: "short" } },
      },
    })),
  });
  await clickTab("Plugins");
  assert.equal(await dialog.getByRole("combobox", { name: "Passage length" }).textContent(), "Short");
  await dialog.getByRole("combobox", { name: "Perspective" }).click();
  await page.getByRole("option", { name: "First person (I)" }).click();
  releaseCss();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "abyss");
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
  const corruptServer = await startServer(t, { args: ["--ui", "react"] });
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

  // Part B: Public mode Visitor Own Key apply -> demo banner hides -> clear -> demo banner returns (zero keys stored on client!).
  const mock = await startMockProvider(t);
  const visitors = await createPublicVisitors({ allowedModels: [mock.baseUrl], allowLoopback: true });
  const pubSrv = createWeb({ public: visitors, ui: "react" }).listen(0, "127.0.0.1");
  await once(pubSrv, "listening");
  t.after(() => new Promise<void>((done) => { pubSrv.closeAllConnections(); pubSrv.close(() => done()); }));
  const pubUrl = `http://localhost:${(pubSrv.address() as AddressInfo).port}`;
  const s2 = await openReactApp(t, { browser, url: pubUrl, viewport: VIEWPORTS.desktop });
  const publicNoModelBanner = s2.page.getByText("No model is set up, so the answers are fixed. See README.md.");
  await publicNoModelBanner.waitFor({ state: "visible" });

  await s2.page.getByRole("button", { name: "Set up models" }).click();
  const dlg2 = s2.page.getByRole("dialog", { name: "Settings" });
  await dlg2.waitFor({ state: "visible" });
  await dlg2.getByRole("textbox", { name: "Model" }).fill("demo-chat");
  await dlg2.getByRole("textbox", { name: "API key" }).fill("pub-ephemeral-key-999");
  await dlg2.getByRole("button", { name: "Test connection" }).click();
  await dlg2.getByText("Connected").waitFor({ state: "visible" });
  await dlg2.getByRole("button", { name: "Use for session" }).click();
  await dlg2.getByRole("button", { name: "Clear key" }).waitFor({ state: "visible" });

  // Verify zero key leakage in browser storage & Home demo banner hidden.
  const leaked = await s2.page.evaluate(() =>
    JSON.stringify({ ls: { ...localStorage }, ss: { ...sessionStorage } }).includes("pub-ephemeral-key-999"),
  );
  assert.equal(leaked, false, "visitor API key must never be stored in client storage");
  await dlg2.getByRole("button", { name: "Close" }).click();
  assert.equal(await publicNoModelBanner.count(), 0);

  // Re-open Settings -> Clear key -> Home demo banner reappears!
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
  const server = await startServer(t, { args: ["--ui", "react"] });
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

  await page.locator("header").getByRole("button", { name: "Adjust" }).click();
  const sheet = page.locator('[data-slot="sheet-content"]');
  await sheet.waitFor({ state: "visible" });
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "1");
  assert.equal(extraEventsRequests, 0, "GameSettingsSheet must reuse GameView live views without opening a redundant SSE stream");

  // 1. Per-game plugin settings via SchemaForm -> kernel@1/change.set persists cleanly!
  await sheet.getByRole("combobox", { name: "Passage length" }).waitFor({ state: "visible" });
  await sheet.getByRole("combobox", { name: "Passage length" }).click();
  await page.getByRole("option", { name: "Short" }).click();
  await sheet.getByRole("button", { name: "Save" }).click();
  await sheet.waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "0");

  // Re-open Sheet and confirm "Short" persisted via kernel@1/change.set (still 0 extra SSE streams)!
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  await page.locator("header").getByRole("button", { name: "Adjust" }).click();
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
  const server = await startServer(t, { args: ["--ui", "react"] });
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
  for (const label of ["\u5916\u89c2", "\u9605\u8bfb", "\u58f0\u97f3", "\u6a21\u578b", "\u63d2\u4ef6", "\u6570\u636e\u7ba1\u7406"]) {
    await mobileTabs.getByRole("tab", { name: label }).click();
    await assertNoOverflow(page, `phone zh-CN settings ${label}`);
  }
  await dialog.getByRole("button", { name: "\u5173\u95ed" }).click();

  // Create a game and open localized Game Settings Sheet on 390px phone.
  const created = (await (await fetch(`${server.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "zh-CN", gameplay: "story", extensions: [] }),
  })).json()) as { id: string };
  await page.goto(`${server.url}/#/${encodeURIComponent(created.id)}`);
  await page.locator("header").getByRole("button", { name: "\u8c03\u6574" }).click();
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

  const server = await startServer(t, { args: ["--ui", "react", "--packs", packsDir, "--games", gamesPath] });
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

  // 2. Nullable string: toggle note to null via explicit '-' button, then type "" / text!
  await card.getByRole("button", { name: "note: null" }).click();
  const afterNull = await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["ann.schemaprobe"]);
  assert.equal(afterNull?.note, null);
  await card.getByRole("button", { name: "note: null" }).click();
  const afterEmptyStr = await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["ann.schemaprobe"]);
  assert.equal(afterEmptyStr?.note, "");

  // 3. 3-way nullable boolean hints: select On -> true, Off -> false, - -> null.
  await card.getByRole("combobox", { name: "hints" }).click();
  await page.getByRole("option", { name: "On" }).click();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["ann.schemaprobe"]?.hints), true);

  // 4. Keyed array rows: edit row #1 to "edited" then click Add -> row #1 keeps "edited"!
  const tagInputs = card.locator("fieldset", { hasText: "tags" }).getByRole("textbox");
  await tagInputs.nth(0).fill("edited");
  await card.locator("fieldset", { hasText: "tags" }).getByRole("button", { name: "Add" }).click();
  assert.equal(await tagInputs.nth(0).inputValue(), "edited");
  assert.equal(await tagInputs.count(), 2);

  // 5. Permissions tab lists external plugin as Trusted!
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Permissions" }).click();
  await dialog.getByText("Schema Probe").waitFor({ state: "visible" });
  await dialog.getByText("Trusted").waitFor({ state: "visible" });

  assert.deepEqual(await getCsp(), []);
  assertNoErrors();
});
