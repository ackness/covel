import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, startServer, type Viewport } from "./harness.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

async function startMockProvider(t: TestContext) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let stream = false;
    try { stream = Boolean((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean }).stream); } catch {}
    if (!stream) {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 0,
          model: "mock-chat",
          choices: [{ index: 0, message: { role: "assistant", content: "Salt mist drifts past the pier." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
        }),
      );
      return;
    }
    const chunk = `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "mock-chat", choices: [{ index: 0, delta: { content: "Salt mist drifts past the pier." }, finish_reason: "stop" }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" }).end(`${chunk}data: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

async function openReact(t: TestContext, options: { browser: Browser; url: string; viewport?: Viewport }) {
  const context = await options.browser.newContext({
    viewport: options.viewport ?? VIEWPORTS.desktop,
    locale: "en-US",
    acceptDownloads: true,
  });
  const page = await context.newPage();
  const errors: string[] = [];
  await page.addInitScript(() => {
    const w = window as unknown as { __csp?: string[] };
    w.__csp = [];
    window.addEventListener("securitypolicyviolation", (e) => {
      w.__csp!.push(`${e.violatedDirective}:${e.blockedURI}`);
    });
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
  page.on("response", (r) => { if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${r.url()}`); });
  t.after(() => context.close());

  await page.goto(options.url, { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  const assertClean = async () => {
    const csp = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
    assert.deepEqual(csp, [], `unexpected CSP violations:\n${csp.join("\n")}`);
    assert.deepEqual(errors, [], `unexpected browser errors:\n${errors.join("\n")}`);
  };
  return { page, context, assertClean };
}

let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

test("Onboarding wizard (non-blocking 3-step + skip model once configured), Ctrl+K CommandPalette, and Markdown story export", async (t) => {
  const mockUrl = await startMockProvider(t);
  const server = await startServer(t);
  const { page, assertClean } = await openReact(t, { browser, url: server.url });

  // First load stays non-blocking: model-guide and Begin remain immediately visible & interactive.
  await page.locator('[data-slot="model-guide"]').waitFor({ state: "visible" });
  await page.locator('[data-slot="home-hero"]').getByRole("button", { name: "Begin" }).waitFor({ state: "visible" });
  assert.equal(await page.locator('[data-slot="onboarding-wizard"]').count(), 0);

  // Open 3-step Onboarding Wizard via non-blocking Setup guide button.
  await page.locator('[data-slot="onboarding-trigger"]').click();
  const wizard = page.locator('[data-slot="onboarding-wizard"]');
  await wizard.waitFor({ state: "visible" });
  await wizard.getByText("Step 1 / 3").waitFor({ state: "visible" });

  // Step 1: live language switch (EN -> ZH -> EN).
  await wizard.getByRole("radio", { name: "ZH" }).click();
  await page.waitForFunction(() => document.documentElement.lang === "zh");
  await wizard.getByRole("radio", { name: "EN" }).click();
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await wizard.getByRole("button", { name: "Next" }).click();

  // Step 2: Quick Model Setup -- verify slash-model stripping on OpenAI, stale status invalidation, late response ignore, preset key clear, and OpenRouter save.
  await wizard.locator('[data-slot="onboarding-step-model"]').waitFor({ state: "visible" });
  let releaseSlowTest!: () => void;
  const slowTestGate = new Promise<void>((r) => { releaseSlowTest = r; });
  const testPayloads: Record<string, unknown>[] = [];
  await page.route("**/models/test", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    testPayloads.push(body);
    if (testPayloads.length === 1) await slowTestGate;
    await route.fulfill({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) });
  });

  // OpenAI preset with "openai/gpt-4o-mini" strips "openai/" prefix on Test, and editing cancels stale late response.
  await wizard.getByLabel("API key").fill("sk-temp-openai");
  await wizard.getByLabel("Default model").fill("openai/gpt-4o-mini");
  await wizard.getByRole("button", { name: "Test connection" }).click();
  await wizard.getByLabel("Default model").fill("second-model");
  releaseSlowTest();
  await page.waitForTimeout(80);
  assert.equal(testPayloads[0]?.["model"], "gpt-4o-mini", "OpenAI preset must strip provider prefix on test");
  assert.equal(await wizard.getByText("Connected").count(), 0, "late response from edited draft must be ignored");

  // Testing "second-model" shows Connected, then editing immediately clears Connected.
  await wizard.getByRole("button", { name: "Test connection" }).click();
  await wizard.getByText("Connected").waitFor({ state: "visible" });
  await wizard.getByLabel("Default model").fill("third-model");
  assert.equal(await wizard.getByText("Connected").count(), 0, "editing draft must clear prior Connected status");

  // Switching preset clears temporary apiKey; OpenRouter keeps "openai/gpt-4o-mini" intact on Test & Save.
  await wizard.getByRole("button", { name: "OpenRouter", exact: true }).click();
  assert.equal(await wizard.getByLabel("API key").inputValue(), "", "switching preset must clear temp apiKey");
  assert.equal(await wizard.getByLabel("Default model").inputValue(), "openai/gpt-4o-mini");
  await wizard.getByLabel("API address").fill(mockUrl);
  await wizard.getByLabel("API key").fill("sk-mock-key");
  await wizard.getByRole("button", { name: "Test connection" }).click();
  await wizard.getByText("Connected").waitFor({ state: "visible" });
  assert.equal(testPayloads.at(-1)?.["model"], "openai/gpt-4o-mini", "OpenRouter test must keep upstream slash model");
  await page.unroute("**/models/test");

  await page.evaluate(() => {
    const w = window as unknown as { __modelsEvents?: number };
    w.__modelsEvents = 0;
    window.addEventListener("covel:models", () => { w.__modelsEvents = (w.__modelsEvents ?? 0) + 1; });
  });
  await wizard.getByRole("button", { name: "Save" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).last().waitFor({ state: "visible" });
  assert.ok((await page.evaluate(() => (window as unknown as { __modelsEvents?: number }).__modelsEvents ?? 0)) >= 1);

  // Step 3: Theme Pack selection -> Finish sets onboardingDone.
  await wizard.locator('[data-slot="onboarding-step-theme"]').waitFor({ state: "visible" });
  await wizard.getByRole("button", { name: "Lantern Chronicle", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");
  await wizard.getByRole("button", { name: "Start playing" }).click();
  await wizard.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("onboardingDone")), "1");

  // Reopening Onboarding once a model is configured automatically skips the Model step (2 steps only).
  await page.locator('[data-slot="onboarding-trigger"]').click();
  await wizard.waitFor({ state: "visible" });
  await wizard.getByText("Step 1 / 2").waitFor({ state: "visible" });
  await wizard.getByRole("button", { name: "Skip setup" }).click();
  await wizard.waitFor({ state: "detached" });

  // Ctrl+K CommandPalette: filter worlds with keyboard navigation & switch selected world.
  await page.keyboard.press("Control+k");
  const palette = page.locator('[data-slot="command-palette"]');
  await palette.waitFor({ state: "visible" });
  const search = palette.locator('[data-slot="search-field"] input');
  await search.fill("Mistport");
  await page.keyboard.press("Enter");
  await palette.waitFor({ state: "detached" });
  await page.locator('[data-slot="home-hero"] h1', { hasText: "Mistport" }).waitFor({ state: "visible" });

  // Open a real game, take 1 turn, dispatch covel:game-command via Ctrl+K, and export clean Markdown (.md).
  const created = (await (await fetch(`${server.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en", gameplay: "story" }),
  })).json()) as { id: string };
  await fetch(`${server.url}/games/${encodeURIComponent(created.id)}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "main@1/respond", input: { text: "Walk along the foggy pier." }, request: "md-turn-1" }),
  });

  await page.goto(`${server.url}/#/${encodeURIComponent(created.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");

  // Verify CommandPalette hides Stage/Immersive when !hasScene, mirrors live muted/unmuted labels, and dispatches covel:game-command cleanly.
  await page.evaluate(() => {
    const w = window as unknown as { __cmds?: string[] };
    w.__cmds = [];
    window.addEventListener("covel:game-command", (ev) => {
      w.__cmds!.push((ev as CustomEvent<{ action: string }>).detail.action);
    });
  });
  // Initial state is muted -> CommandPalette shows "Unmute audio" (not "Mute audio"), toggling sound ON.
  await page.keyboard.press("Control+k");
  await palette.waitFor({ state: "visible" });
  await search.fill("Immersive");
  await palette.locator('[data-slot="command-palette-empty"]').waitFor({ state: "visible" });
  await search.fill("Unmute audio");
  await palette.locator('[data-slot="command-palette-item"]', { hasText: "Unmute audio" }).waitFor({ state: "visible" });
  await page.keyboard.press("Enter");
  await palette.waitFor({ state: "detached" });
  await page.waitForFunction(() => localStorage.getItem("soundEnabled") === "1");

  // Unmuted state -> CommandPalette now shows "Mute audio", toggling sound back OFF.
  await page.keyboard.press("Control+k");
  await palette.waitFor({ state: "visible" });
  await search.fill("Mute audio");
  await palette.locator('[data-slot="command-palette-item"]', { hasText: "Mute audio" }).waitFor({ state: "visible" });
  await page.keyboard.press("Enter");
  await palette.waitFor({ state: "detached" });
  await page.waitForFunction(() => localStorage.getItem("soundEnabled") === "0");
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __cmds?: string[] }).__cmds), ["mute", "mute"]);

  // Export story as Markdown via Ctrl+K (zero redundant /events SSE stream) and inspect the downloaded .md file.
  let extraEventRequests = 0;
  const onReq = (req: { url: () => string }) => { if (req.url().includes("/events")) extraEventRequests++; };
  page.on("request", onReq);
  await page.keyboard.press("Control+k");
  await palette.waitFor({ state: "visible" });
  await search.fill("Markdown");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.keyboard.press("Enter"),
  ]);
  page.off("request", onReq);
  assert.equal(extraEventRequests, 0, "Markdown export must read activeGame.steps without opening a new SSE stream");
  assert.match(download.suggestedFilename(), /\.md$/);
  const mdPath = await download.path();
  assert.ok(mdPath, "downloaded markdown file path should exist");
  const mdText = readFileSync(mdPath, "utf8");
  assert.match(mdText, /^# Mistport/);
  assert.match(mdText, /> Walk along the foggy pier\./);
  assert.doesNotMatch(mdText, /<[a-z!/]/i);
  await page.locator('[data-slot="toast"]', { hasText: "Story exported as Markdown." }).waitFor({ state: "visible" });

  await assertNoOverflow(page, "shell ux desktop");
  await assertClean();
});

test("Selective settings import preview, Web SillyTavern upload UI, and Developer trace disclosure", async (t) => {
  const server = await startServer(t);
  const { page, assertClean } = await openReact(t, { browser, url: server.url });

  // Seed initial theme + readingWidth + pluginDefaults in localStorage.
  await page.evaluate(() => {
    localStorage.setItem("theme", "lantern-chronicle");
    localStorage.setItem("readingWidth", "wide");
    localStorage.setItem("developerMode", "1");
    localStorage.setItem("pluginDefaults", JSON.stringify({ "official.narrator": { length: "long" } }));
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");

  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });

  // 1. Selective settings import preview in DataTab.
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Data" }).click();
  await dialog.locator('input[type="file"][aria-label="Import settings"]').setInputFiles({
    name: "selective.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      covelSettings: 1,
      settings: {
        theme: "midnight-dossier",
        mode: "dark",
        readingWidth: "narrow",
        pluginDefaults: { "official.narrator": { length: "short" } },
      },
    })),
  });

  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.waitFor({ state: "visible" });
  const picker = confirmDlg.locator('[data-slot="import-category-picker"]');
  await picker.waitFor({ state: "visible" });
  // Only present categories appear (3 checkboxes, not Custom themes or Scoped styles).
  assert.equal(await picker.locator('input[type="checkbox"]').count(), 3);
  // Uncheck "Theme & appearance" -> keep Reading & Plugin defaults checked.
  await picker.getByLabel("Theme & appearance").uncheck();
  await confirmDlg.getByRole("button", { name: "Confirm" }).click();
  await confirmDlg.waitFor({ state: "detached" });

  assert.equal(await page.evaluate(() => localStorage.getItem("theme")), "lantern-chronicle", "unchecked appearance category must be preserved");
  assert.equal(await page.evaluate(() => localStorage.getItem("readingWidth")), "narrow", "checked reading category must apply");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["official.narrator"]?.length), "short");

  // Regression (#689 blocker #2): importing a partial JSON with ALL shown checkboxes checked must preserve non-present categories.
  await dialog.locator('input[type="file"][aria-label="Import settings"]').setInputFiles({
    name: "partial-theme-only.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ covelSettings: 1, settings: { theme: "ink-mist", mode: "dark" } })),
  });
  await confirmDlg.waitFor({ state: "visible" });
  assert.equal(await picker.locator('input[type="checkbox"]').count(), 1);
  await confirmDlg.getByRole("button", { name: "Confirm" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("theme")), "ink-mist", "present appearance category must apply");
  assert.equal(await page.evaluate(() => localStorage.getItem("readingWidth")), "narrow", "non-present reading category must not be wiped");
  assert.equal(await page.evaluate(() => localStorage.getItem("developerMode")), "1", "non-present general category must not be wiped");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["official.narrator"]?.length), "short", "non-present pluginDefaults must not be wiped");

  // Regression (Codex blocker #1): importing readingWidth with 65 appearanceGame:* entries + uninstalled plugin default must preserve all 65 + uninstalled plugin.
  await page.evaluate(() => {
    for (let i = 0; i < 65; i++) localStorage.setItem(`appearanceGame:g${i}`, JSON.stringify({ mode: "dark" }));
    localStorage.setItem("pluginDefaults", JSON.stringify({ "official.narrator": { length: "short" }, "uninstalled.mod": { flag: true } }));
  });
  await dialog.locator('input[type="file"][aria-label="Import settings"]').setInputFiles({
    name: "reading-only.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ covelSettings: 1, settings: { readingWidth: "wide" } })),
  });
  await confirmDlg.waitFor({ state: "visible" });
  assert.equal(await picker.locator('input[type="checkbox"]').count(), 1);
  await confirmDlg.getByRole("button", { name: "Confirm" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  const afterSelective = await page.evaluate(() => {
    let gameCount = 0;
    for (let i = 0; i < 65; i++) if (localStorage.getItem(`appearanceGame:g${i}`)) gameCount++;
    return {
      readingWidth: localStorage.getItem("readingWidth"),
      gameCount,
      uninstalled: JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["uninstalled.mod"],
    };
  });
  assert.deepEqual(afterSelective, { readingWidth: "wide", gameCount: 65, uninstalled: { flag: true } });

  // 2. Web SillyTavern card + lorebook upload in PacksTab.
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Install packs" }).click();
  const stCard = dialog.locator('[data-slot="st-import"]');
  await stCard.waitFor({ state: "visible" });

  const stPayloads: Record<string, unknown>[] = [];
  await page.route("**/packs/import-sillytavern", async (route) => {
    stPayloads.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({
      status: 201,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "harbor-card",
        title: "Harbor Card",
        loreCount: 3,
        hasCover: true,
        unsupported: ["regex scripts"],
      }),
    });
  }, { times: 1 });

  await stCard.locator('input[aria-label="Choose PNG or JSON file"]').setInputFiles({
    name: "harbor.png",
    mimeType: "image/png",
    buffer: TINY_PNG,
  });
  await stCard.locator('input[aria-label="Choose PNG or JSON file (JSON)"]').setInputFiles({
    name: "lore.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ entries: {} })),
  });
  await stCard.getByRole("button", { name: "Import into Covel" }).click();
  await stCard.locator('[data-slot="st-import-warnings"]').getByText("regex scripts").waitFor({ state: "visible" });
  const captured = stPayloads[0];
  assert.ok(captured, "must POST to /packs/import-sillytavern");
  assert.equal(captured.filename, "harbor.png");
  assert.equal(captured.lorebookFilename, "lore.json");
  assert.equal(typeof captured.contentBase64, "string");
  assert.equal(typeof captured.lorebookBase64, "string");

  // 3. Developer trace detail expand (summary-only row omits toggle; detailed row expands redacted prompt/tools/reasoning/output).
  await page.route("**/debug*", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        games: ["mistport-1"],
        retention: { days: 7, maxRecords: 500 },
        file: true,
        totals: { calls: 2, failed: 0, input: 120, cached: 40, output: 50, cacheShare: 33, ms: 420, cost: 0.0012 },
        calls: [
          {
            id: 1,
            time: "2026-12-25T10:00:00.000Z",
            game: "mistport-1",
            step: 1,
            purpose: "narrate",
            model: "demo/m",
            ok: true,
            input: 80,
            cached: 40,
            output: 30,
            cacheShare: 50,
            ms: 250,
            cost: 0.0008,
            detail: {
              messages: [{ role: "user", content: "Look out over the harbor." }],
              tools: [{ name: "lore@1/find", args: { query: "harbor" } }],
              reasoning: "Describe the salt mist first.",
              output: "Mist rolls across the lantern posts.",
            },
          },
          {
            id: 2,
            time: "2026-12-25T10:01:00.000Z",
            game: "mistport-1",
            step: 2,
            purpose: "suggest",
            model: "demo/m",
            ok: true,
            input: 40,
            cached: 0,
            output: 20,
            cacheShare: 0,
            ms: 170,
          },
        ],
      }),
    });
  });

  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Developer" }).click();
  await dialog.getByText("narrate").waitFor({ state: "visible" });
  assert.equal(await dialog.locator('[data-slot="dev-trace-toggle"]').count(), 1, "only calls with detail should show Inspect trace toggle");
  await dialog.locator('[data-slot="dev-trace-toggle"]').click();
  const detail = dialog.locator('[data-slot="dev-trace-detail"]');
  await detail.waitFor({ state: "visible" });
  await detail.getByText("Secrets redacted").waitFor({ state: "visible" });
  await detail.getByText("Describe the salt mist first.").waitFor({ state: "visible" });
  await detail.getByText("Mist rolls across the lantern posts.").waitFor({ state: "visible" });

  await assertNoOverflow(page, "settings shell ux");
  await assertClean();
});
