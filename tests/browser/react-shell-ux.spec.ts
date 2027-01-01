import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import type { Browser } from "playwright";
import { BROWSER_CONCURRENCY, VIEWPORTS, assertNoOverflow, launchBrowser, openApp, selectRadixOption, startMockAiServer } from "./harness.ts";

describe("react-shell-ux", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

test("Onboarding wizard (non-blocking 3-step + skip model once configured), Ctrl+K CommandPalette, and Markdown story export", async (t) => {
  const mock = await startMockAiServer(t, { reply: "Salt mist drifts past the pier." });
  const { page, server, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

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
  await wizard.getByRole("radio", { name: "\u4e2d\u6587" }).click();
  await page.waitForFunction(() => document.documentElement.lang === "zh");
  await wizard.getByRole("radio", { name: "English" }).click();
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await wizard.getByRole("button", { name: "Next" }).click();

  // Step 2: Quick Model Setup -- DeepSeek default, example chips, slash-model stripping on OpenAI, stale status invalidation, late response ignore, preset key clear, and OpenRouter save.
  await wizard.locator('[data-slot="onboarding-step-model"]').waitFor({ state: "visible" });
  assert.equal(await wizard.getByLabel("API address").inputValue(), "https://api.deepseek.com/v1");
  assert.equal(await wizard.getByLabel("Default model").inputValue(), "deepseek-flash");
  await selectRadixOption(page, wizard.getByRole("combobox", { name: "More presets" }), "Qwen Token Plan");
  assert.equal(await wizard.getByLabel("API address").inputValue(), "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1");
  await wizard.getByText(/Alibaba Cloud restricts/).waitFor();
  await wizard.getByRole("button", { name: "DeepSeek", exact: true }).click();
  await wizard.getByLabel("API key").fill("sk-ds-temp");
  await wizard.getByRole("combobox", { name: "API type" }).click();
  await page.getByRole("option", { name: "Google (Gemini)" }).click();
  assert.equal(await wizard.getByLabel("API address").inputValue(), "", "switching API type from DeepSeek must clear preset URL");
  assert.equal(await wizard.getByLabel("API key").inputValue(), "", "switching API type must clear temporary API key");
  await wizard.getByRole("button", { name: "DeepSeek", exact: true }).click();
  await wizard.getByRole("button", { name: "deepseek-v4-pro", exact: true }).click();
  assert.equal(await wizard.getByLabel("Default model").inputValue(), "deepseek-v4-pro");

  let releaseSlowTest!: () => void;
  const slowTestGate = new Promise<void>((r) => { releaseSlowTest = r; });
  const testPayloads: Record<string, unknown>[] = [];
  await page.route("**/models/test", async (route) => {
    testPayloads.push(route.request().postDataJSON() as Record<string, unknown>);
    if (testPayloads.length === 1) await slowTestGate;
    await route.fulfill({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) });
  });

  await wizard.getByRole("button", { name: "OpenAI", exact: true }).click();
  assert.equal(await wizard.getByLabel("Default model").inputValue(), "gpt-6-luna");
  await wizard.getByLabel("API key").fill("sk-temp-openai");
  await wizard.getByLabel("Default model").fill("openai/gpt-6-luna");
  await wizard.getByRole("button", { name: "Test connection" }).click();
  await wizard.getByLabel("Default model").fill("second-model");
  releaseSlowTest();
  await page.waitForTimeout(80);
  assert.equal(testPayloads[0]?.["model"], "gpt-6-luna", "OpenAI preset must strip provider prefix on test");
  assert.equal(await wizard.getByText("Connected").count(), 0, "late response from edited draft must be ignored");

  await wizard.getByRole("button", { name: "Test connection" }).click();
  await wizard.getByText("Connected").waitFor({ state: "visible" });
  await wizard.getByLabel("Default model").fill("third-model");
  assert.equal(await wizard.getByText("Connected").count(), 0, "editing draft must clear prior Connected status");

  await wizard.getByRole("button", { name: "Ollama", exact: true }).click();
  assert.equal(await wizard.getByLabel("Default model").inputValue(), "qwen3");
  await page.route("**/models/discover", (route) =>
    route.fulfill({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true, models: ["qwen3:8b", "gemma4"] }) }),
  );
  await wizard.getByRole("button", { name: "Fetch models" }).click();
  await wizard.getByRole("button", { name: "qwen3:8b", exact: true }).click();
  assert.equal(await wizard.getByLabel("Default model").inputValue(), "qwen3:8b");
  await page.unroute("**/models/discover");

  await wizard.getByRole("button", { name: "OpenRouter", exact: true }).click();
  assert.equal(await wizard.getByRole("button", { name: "qwen3:8b", exact: true }).count(), 0, "switching preset clears discovered model pills");
  assert.equal(await wizard.getByLabel("API key").inputValue(), "", "switching preset must clear temp apiKey");
  assert.equal(await wizard.getByLabel("Default model").inputValue(), "deepseek/deepseek-v4.1-flash");
  await wizard.getByLabel("API address").fill(mock.baseUrl);
  await wizard.getByLabel("API key").fill("sk-mock-key");
  // Discovered OpenRouter model with same-name provider prefix ("openrouter/auto") must keep its upstream prefix on test.
  await page.route("**/models/discover", (route) =>
    route.fulfill({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true, models: ["openrouter/auto", "deepseek/deepseek-v4.1-flash"] }) }),
  );
  await wizard.getByRole("button", { name: "Fetch models" }).click();
  await wizard.getByRole("button", { name: "openrouter/auto", exact: true }).click();
  // Editing API key OR closing and reopening the wizard preserves the picked upstream model ID ("openrouter/auto").
  await wizard.getByLabel("API key").fill("sk-mock-key-2");
  await wizard.getByRole("button", { name: "Skip setup" }).click();
  await wizard.waitFor({ state: "detached" });
  await page.locator('[data-slot="onboarding-trigger"]').click();
  await wizard.waitFor({ state: "visible" });
  await wizard.getByRole("button", { name: "Next" }).click();
  await wizard.getByLabel("API key").fill("sk-mock-key-3");
  await wizard.getByRole("button", { name: "Test connection" }).click();
  await wizard.getByText("Connected").waitFor({ state: "visible" });
  assert.equal(testPayloads.at(-1)?.["model"], "openrouter/auto", "picked same-prefix model must retain upstream ID after API key edit and reopen");
  await wizard.getByRole("button", { name: "Fetch models" }).click();
  await wizard.getByRole("button", { name: "deepseek/deepseek-v4.1-flash", exact: true }).click();
  await page.unroute("**/models/discover");
  await wizard.getByRole("button", { name: "Test connection" }).click();
  await wizard.getByText("Connected").waitFor({ state: "visible" });
  assert.equal(testPayloads.at(-1)?.["model"], "deepseek/deepseek-v4.1-flash", "OpenRouter test must keep upstream slash model");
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

  // World tab shows optional collapsed-by-default Usage & cache disclosure; only fetches lightweight /debug?game=...&summary=1 when expanded.
  let debugGets = 0;
  const onDebugReq = (req: { url(): string }) => { if (req.url().includes("/debug?game=") && req.url().includes("summary=1")) debugGets += 1; };
  page.on("request", onDebugReq);
  const side = page.locator('[data-slot="side-panel"]');
  await side.getByRole("tab", { name: "World" }).click();
  const usageTrigger = side.getByRole("button", { name: "Usage & cache" });
  await usageTrigger.waitFor({ state: "visible" });
  assert.equal(debugGets, 0, "Usage & cache must stay collapsed with zero eager /debug fetches");
  await usageTrigger.click();
  await side.getByText(/calls/).waitFor({ state: "visible" });
  assert.ok(debugGets >= 1);
  // Developer mode syncs live via covel:settings (covering import/restore), and desktop panel width survives desktop -> phone -> desktop resize.
  await side.getByRole("button", { name: "Developer mode", exact: true }).waitFor({ state: "visible" });
  await page.evaluate(() => {
    localStorage.setItem("developerMode", "1");
    window.dispatchEvent(new Event("covel:settings"));
  });
  await side.getByRole("button", { name: "Developer", exact: true }).waitFor({ state: "visible" });
  await page.evaluate(() => localStorage.setItem("panelWidth", "360"));
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");
  const getSideWidth = () => side.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  assert.equal(await getSideWidth(), 360);
  await page.setViewportSize({ width: 390, height: 844 });
  await side.waitFor({ state: "detached" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await side.waitFor({ state: "visible" });
  assert.equal(await getSideWidth(), 360, "desktop side panel must preserve custom 360px width across breakpoint remount");
  await page.evaluate(() => { localStorage.removeItem("developerMode"); localStorage.removeItem("panelWidth"); });
  page.off("request", onDebugReq);

  // CommandPalette hides Stage/Immersive when !hasScene, mirrors live muted/unmuted labels, and dispatches covel:game-command cleanly.
  await page.evaluate(() => {
    const w = window as unknown as { __cmds?: string[] };
    w.__cmds = [];
    window.addEventListener("covel:game-command", (ev) => { w.__cmds!.push((ev as CustomEvent<{ action: string }>).detail.action); });
  });
  await page.keyboard.press("Control+k");
  await palette.waitFor({ state: "visible" });
  await search.fill("Immersive");
  await palette.locator('[data-slot="command-palette-empty"]').waitFor({ state: "visible" });
  await search.fill("Unmute audio");
  await palette.locator('[data-slot="command-palette-item"]', { hasText: "Unmute audio" }).waitFor({ state: "visible" });
  await page.keyboard.press("Enter");
  await palette.waitFor({ state: "detached" });
  await page.waitForFunction(() => localStorage.getItem("soundEnabled") === "1");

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
  const [download] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
  page.off("request", onReq);
  assert.equal(extraEventRequests, 0, "Markdown export must read activeGame.steps without opening a new SSE stream");
  assert.match(download.suggestedFilename(), /\.md$/);
  const mdText = readFileSync((await download.path())!, "utf8");
  assert.match(mdText, /^# Mistport/);
  assert.match(mdText, /> Walk along the foggy pier\./);
  assert.doesNotMatch(mdText, /<[a-z!/]/i);
  await page.locator('[data-slot="toast"]', { hasText: "Story exported as Markdown" }).waitFor({ state: "visible" });

  // Chained overlay close: opening Settings from Ctrl+K CommandPalette must keep focus inside Settings (not yanked back to composer), and Escape restores focus cleanly.
  const composer = page.locator('[data-slot="composer"] textarea');
  await composer.focus();
  await page.keyboard.press("Control+k");
  await palette.waitFor({ state: "visible" });
  await search.fill("preferences");
  await palette.locator('[data-slot="command-palette-item"]', { hasText: "Settings" }).waitFor({ state: "visible" });
  await page.keyboard.press("Enter");
  await palette.waitFor({ state: "detached" });
  const settingsDialog = page.getByRole("dialog", { name: "Settings" });
  await settingsDialog.waitFor({ state: "visible" });
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  assert.equal(
    await settingsDialog.evaluate((el) => el.contains(document.activeElement)),
    true,
    "focus must stay inside newly opened Settings dialog after CommandPalette unmounts",
  );
  await page.keyboard.press("Escape");
  await settingsDialog.waitFor({ state: "detached" });
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  assert.equal(
    await page.evaluate(() => {
      const a = document.activeElement;
      return Boolean(a && a !== document.body && a !== document.documentElement);
    }),
    true,
    "closing Settings via Escape must restore focus instead of dropping to BODY",
  );

  await assertNoOverflow(page, "shell ux desktop");
  await assertClean();
});

test("Selective settings import preview and Developer trace disclosure", async (t) => {
  const { page, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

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
  const importInput = dialog.locator('input[type="file"][aria-label="Import settings"]');
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  const picker = confirmDlg.locator('[data-slot="import-category-picker"]');

  await importInput.setInputFiles({
    name: "selective.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      covelSettings: 1,
      settings: { theme: "midnight-dossier", mode: "dark", readingWidth: "narrow", pluginDefaults: { "official.narrator": { length: "short" } } },
    })),
  });
  await picker.waitFor({ state: "visible" });
  assert.equal(await picker.locator('input[type="checkbox"]').count(), 3);
  await picker.getByLabel("Theme & appearance").uncheck();
  await confirmDlg.getByRole("button", { name: "Confirm" }).click();
  await confirmDlg.waitFor({ state: "detached" });

  assert.equal(await page.evaluate(() => localStorage.getItem("theme")), "lantern-chronicle", "unchecked appearance category must be preserved");
  assert.equal(await page.evaluate(() => localStorage.getItem("readingWidth")), "narrow", "checked reading category must apply");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["official.narrator"]?.length), "short");

  // Regression: importing a partial JSON with ALL shown checkboxes checked must preserve non-present categories.
  await importInput.setInputFiles({
    name: "partial-theme-only.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ covelSettings: 1, settings: { theme: "ink-mist", mode: "dark" } })),
  });
  await confirmDlg.waitFor({ state: "visible" });
  assert.equal(await picker.locator('input[type="checkbox"]').count(), 1);
  await confirmDlg.getByRole("button", { name: "Confirm" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("theme")), "ink-mist");
  assert.equal(await page.evaluate(() => localStorage.getItem("readingWidth")), "narrow");
  assert.equal(await page.evaluate(() => localStorage.getItem("developerMode")), "1");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["official.narrator"]?.length), "short");

  // Regression: importing readingWidth with 65 appearanceGame:* entries + uninstalled plugin default must preserve all 65 + uninstalled plugin.
  await page.evaluate(() => {
    for (let i = 0; i < 65; i++) localStorage.setItem(`appearanceGame:g${i}`, JSON.stringify({ mode: "dark" }));
    localStorage.setItem("pluginDefaults", JSON.stringify({ "official.narrator": { length: "short" }, "uninstalled.mod": { flag: true } }));
  });
  await importInput.setInputFiles({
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
    return { readingWidth: localStorage.getItem("readingWidth"), gameCount, uninstalled: JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}")["uninstalled.mod"] };
  });
  assert.deepEqual(afterSelective, { readingWidth: "wide", gameCount: 65, uninstalled: { flag: true } });

  // 2. Developer trace detail expand (summary-only row omits toggle; detailed row expands redacted prompt/tools/reasoning/output).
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
            id: 1, time: "2026-12-25T10:00:00.000Z", game: "mistport-1", step: 1, purpose: "narrate", model: "demo/m", ok: true,
            input: 80, cached: 40, output: 30, cacheShare: 50, ms: 250, cost: 0.0008,
            detail: {
              messages: [{ role: "user", content: "Look out over the harbor." }],
              tools: [{ name: "lore@1/find", args: { query: "harbor" } }],
              reasoning: "Describe the salt mist first.",
              output: "Mist rolls across the lantern posts.",
            },
          },
          { id: 2, time: "2026-12-25T10:01:00.000Z", game: "mistport-1", step: 2, purpose: "suggest", model: "demo/m", ok: true, input: 40, cached: 0, output: 20, cacheShare: 0, ms: 170 },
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

test("Dedicated 404 page handles unknown HTTP paths, malformed hashes, missing games, and returns cleanly to Worlds", async (t) => {
  const { startServer, openPage } = await import("./harness.ts");
  const server = await startServer(t);

  // 1. Desktop EN: direct navigation to unknown HTTP pathname returns HTTP 404 with themed NotFoundView & returns to /.
  const desktop = await openPage(t, { browser, url: server.url, path: "/", allowHttpErrors: true, viewport: VIEWPORTS.desktop });
  const { page } = desktop;
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await page.locator('[data-slot="desktop-rail"] [data-slot="github-link"]').getAttribute("href"), "https://github.com/ackness/covel");
  assert.equal(await page.locator('[data-slot="desktop-rail"] [data-slot="docs-link"]').getAttribute("href"), "https://covel.cc/docs/en/");
  assert.equal(await page.locator('[data-slot="desktop-rail"] [data-slot="github-link"]').getAttribute("rel"), "noopener noreferrer");

  const resp = await page.goto(`${server.url}/does-not-exist/trail`, { waitUntil: "domcontentloaded" });
  assert.equal(resp?.status(), 404);
  const notFound = page.locator('[data-slot="not-found-view"]');
  await notFound.waitFor({ state: "visible" });
  await notFound.getByRole("heading", { name: "Page not found" }).waitFor({ state: "visible" });
  assert.equal(await notFound.locator('[data-slot="not-found-path"]').textContent(), "/does-not-exist/trail");
  assert.equal(await page.title(), "Page not found - Covel");
  assert.equal(await page.locator('[data-slot="desktop-rail"] a[aria-current="page"]').count(), 0);
  await assertNoOverflow(page, "404 desktop");

  await notFound.locator('[data-slot="not-found-home"]').click();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => `${location.pathname}${location.hash}`), "/");

  // Browser Back restores 404 cleanly; Shell desktop rail Worlds link also returns to /.
  await page.goBack();
  await notFound.waitFor({ state: "visible" });
  await page.locator('[data-slot="desktop-rail"] a', { hasText: "Worlds" }).click();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => location.pathname), "/");

  // 2. Malformed hash routes (incl. raw and percent-encoded separators/query/fragment) and missing game ID show NotFoundView without live game controls.
  for (const badHash of ["#/a/b", "#/a%2Fb", "#/abc?ref=help", "#/abc#frag", "#/abc%3Fref=1", "#/abc%23frag", "#/studio/abc%3Fref=1", "#/studio/abc%23frag", "#/studio/", "#weird"]) {
    await page.evaluate((h: string) => { location.hash = h; }, badHash);
    await notFound.waitFor({ state: "visible" });
    assert.equal(await notFound.locator('[data-slot="not-found-path"]').textContent(), decodeURI(badHash));
    await notFound.locator('[data-slot="not-found-home"]').click();
    await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  }

  await page.evaluate(() => { location.hash = "#/no-such-game-404"; });
  await notFound.waitFor({ state: "visible" });
  await notFound.getByRole("heading", { name: "Page not found" }).waitFor({ state: "visible" });
  assert.equal(await page.title(), "Page not found - Covel");
  assert.equal(await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).count(), 0);
  await page.keyboard.press("Control+k");
  const pal = page.getByRole("dialog", { name: "Command palette" });
  await pal.waitFor({ state: "visible" });
  assert.equal(await pal.getByText("Adjust this game").count(), 0);
  await page.keyboard.press("Escape");
  await pal.waitFor({ state: "detached" });
  await notFound.locator('[data-slot="not-found-home"]').click();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await desktop.assertClean();

  // 3. Mobile ZH: UTF-8 percent-encoded unknown path decodes cleanly with zero overflow and returns to Worlds.
  const mobile = await openPage(t, {
    browser, url: server.url, path: "/%E4%B8%8D%E5%AD%98%E5%9C%A8", allowHttpErrors: true, viewport: VIEWPORTS.phone, locale: "zh-CN",
  });
  const mView = mobile.page.locator('[data-slot="not-found-view"]');
  await mView.waitFor({ state: "visible" });
  await mView.getByRole("heading", { name: "\u627e\u4e0d\u5230\u8fd9\u4e2a\u9875\u9762" }).waitFor({ state: "visible" });
  assert.equal(await mView.locator('[data-slot="not-found-path"]').textContent(), "/\u4e0d\u5b58\u5728");
  await assertNoOverflow(mobile.page, "404 mobile zh");
  await mView.locator('[data-slot="not-found-home"]').click();
  await mobile.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await mobile.page.locator('[data-slot="home-status"] [data-slot="docs-link"]').getAttribute("href"), "https://covel.cc/docs/");
  assert.equal(await mobile.page.locator('[data-slot="home-status"] [data-slot="github-link"]').getAttribute("href"), "https://github.com/ackness/covel");
  assert.equal(await mobile.page.evaluate(() => location.pathname), "/");
  await mobile.assertClean();
});

test("Settings General displays version, commit hash GitHub link, update dot, incremental/full buttons, channel switcher, and data folder", async (t) => {
  const { page, assertClean } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  let mockStatus: Record<string, unknown> = {
    channel: "github",
    state: "available",
    currentVersion: "0.1.0",
    currentCommit: "87adf3fb10c55a3b",
    latestVersion: "0.2.0",
    releaseUrl: "https://github.com/ackness/covel/releases/tag/v0.2.0",
    canApply: true,
    canApplyFull: true,
    canConfigureChannel: true,
    dataDir: "~/.covel",
    downloadBytes: 1_500_000,
    fullBytes: 24_000_000,
  };
  const actions: Record<string, unknown>[] = [];
  let getCount = 0;
  let releaseSlowCheck!: () => void;
  let markSlowCheckEntered!: () => void;
  const slowCheckEntered = new Promise<void>((r) => { markSlowCheckEntered = r; });
  const slowCheckRelease = new Promise<void>((r) => { releaseSlowCheck = r; });
  let markOpenDirDone!: () => void;
  const openDirDone = new Promise<void>((r) => { markOpenDirDone = r; });
  await page.route("**/start*", async (route) => {
    const resp = await route.fetch();
    const data = (await resp.json()) as { build: Record<string, unknown> };
    data.build.dataDir = "~/.covel";
    data.build.canOpenDataDir = true;
    await route.fulfill({ response: resp, body: JSON.stringify(data) });
  });
  await page.route("**/update", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      actions.push(body);
      if (body.action === "open_data_dir") {
        await route.fulfill({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) });
        markOpenDirDone();
        return;
      }
      if (body.action === "check") {
        markSlowCheckEntered();
        await slowCheckRelease;
        await route.fulfill({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ...mockStatus, state: "checking" }) });
        return;
      }
      if (body.action === "channel") {
        mockStatus = { ...mockStatus, channel: body.source, customUrl: body.customUrl, state: "up_to_date" };
      } else if (body.action === "apply") {
        mockStatus = { ...mockStatus, state: "ready", appliedMode: body.mode ?? "incremental" };
      }
      await route.fulfill({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(mockStatus) });
      return;
    }
    getCount++;
    // First passive GET returns "checking" to verify UI polls until desktop startup check settles!
    const reply = getCount === 1 ? { ...mockStatus, state: "checking" } : mockStatus;
    await route.fulfill({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(reply) });
  });

  await page.route("**/update?notes*", route => route.fulfill({ json: { versions: ["0.2.0"], total: 1, items: [] } }));
  // Trigger fresh load so passive GET /update starts in "checking" and polls cleanly to "available".
  await page.reload();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  const settingsBtn = page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]');
  await settingsBtn.waitFor({ state: "visible" });
  await page.waitForFunction(() => (document.querySelector('[data-slot="desktop-rail"] [data-slot="settings-trigger"]')?.getAttribute("aria-label") ?? "").includes("0.2.0"));
  assert.ok(getCount >= 2, "UI must poll GET /update when startup check is still in checking state");

  const notes = page.locator('[data-slot="release-notes"]');
  await notes.getByText("No release notes available").waitFor();
  await notes.getByRole("button", { name: "Later" }).click();
  await settingsBtn.click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Release notes" }).click();
  await notes.getByRole("button", { name: "Install update" }).waitFor();
  await notes.getByText("No release notes available").waitFor();
  await page.keyboard.press("Escape");
  await dialog.getByText("Version & updates").waitFor({ state: "visible" });
  await dialog.getByText(/^v\d+\.\d+\.\d+/).waitFor({ state: "visible" });
  await dialog.getByText("Update v0.2.0 available").waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Download update" }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: /Full overwrite/ }).waitFor({ state: "visible" });
  await dialog.getByText("Data folder").waitFor({ state: "visible" });

  // Regression P1 #2: clicking Open folder during an in-flight Check MUST NOT wedge polling or freeze "Checking..."!
  const beforePollCount = getCount;
  await dialog.getByRole("button", { name: "Check for updates" }).click();
  await slowCheckEntered;
  await dialog.getByRole("button", { name: "Open folder" }).click();
  await openDirDone;
  releaseSlowCheck();
  await dialog.getByText("Update v0.2.0 available").waitFor({ state: "visible" });
  assert.ok(getCount > beforePollCount, "Polling must resume cleanly after concurrent open_data_dir");
  assert.deepEqual(actions.slice(0, 2), [{ action: "check" }, { action: "open_data_dir" }]);

  // Click Full overwrite -> transitions to Ready with Restart button.
  await dialog.getByRole("button", { name: /Full overwrite/ }).click();
  await dialog.getByRole("button", { name: "Restart to apply" }).waitFor({ state: "visible" });
  assert.deepEqual(actions[2], { action: "apply", mode: "full" });

  // Switch update channel to Custom CDN / R2 and save URL.
  await dialog.locator("#settings-update-channel").click();
  await page.getByRole("option", { name: "Custom CDN / R2" }).click();
  await dialog.getByLabel("Manifest base URL").fill("https://updates.covel.cc/stable");
  await dialog.getByRole("button", { name: "Save source" }).click();
  await dialog.getByText("Up to date").waitFor({ state: "visible" });
  assert.deepEqual(actions[3], { action: "channel", source: "custom", customUrl: "https://updates.covel.cc/stable" });

  await assertClean();
});

test("Release notes remember dismissal, follow new versions and stay readable across themes", async t => {
  const { page, assertClean } = await openApp(t, { browser });
  let latestVersion = "0.3.0";
  const notes = page.locator('[data-slot="release-notes"]');
  await page.route("**/update", route => route.fulfill({ json: {
    channel: "github", state: "available", currentVersion: "0.1.0", latestVersion, releaseUrl: "https://github.com/ackness/covel/releases/latest",
  } }));
  await page.route("**/update?notes*", route => {
    const zh = route.request().url().includes("language=zh");
    const items = Array.from({ length: 36 }, (_, i) => ({
      category: i < 30 ? "features" : "fixes", area: i < 30 ? "Studio" : "Desktop",
      summary: zh ? "更新内容" : "Updated <script> text", details: ["One", "Two"], version: i < 30 ? latestVersion : "0.2.0", pr: 123,
    }));
    return route.fulfill({ json: { total: 2, versions: [latestVersion, "0.2.0"], items } });
  });
  await page.reload();
  await notes.getByText("Update to v0.3.0").waitFor();
  await notes.getByText(/2 releases/).waitFor();
  assert.equal(await notes.getByRole("link", { name: "Release page" }).getAttribute("href"), "https://github.com/ackness/covel/releases/latest");
  await notes.getByRole("button", { name: "Desktop" }).click();
  await page.waitForFunction(() => document.querySelector('[data-slot="release-body"]')!.scrollTop > 100);
  assert.match(await notes.innerText(), /Updated <script> text.*One and Two.*#123/);
  await page.keyboard.press("Escape");
  await notes.waitFor({ state: "hidden" });
  await page.reload();
  await page.locator('[data-slot="desktop-rail"] [aria-label*="0.3.0"]').waitFor();
  assert.equal(await notes.count(), 0);

  // Regression P2 #2: even if localStorage.setItem throws on dismissal, in-session ref prevents immediate re-popup loops
  // across overlay open/close transitions, while Settings -> Release notes still opens manually.
  latestVersion = "0.3.1";
  await page.addInitScript(() => {
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k: string, v: string) {
      if (k.startsWith("covel:notes:")) throw new DOMException("QuotaExceededError", "QuotaExceededError");
      return orig.call(this, k, v);
    };
  });
  await page.reload();
  await notes.getByText("Update to v0.3.1").waitFor();
  await notes.getByRole("button", { name: "Later" }).click();
  await notes.waitFor({ state: "hidden" });
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dlg = page.getByRole("dialog", { name: "Settings" });
  await dlg.waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await dlg.waitFor({ state: "detached" });
  assert.equal(await notes.count(), 0, "dismissed release notes must not re-open when localStorage.setItem fails");
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  await dlg.waitFor({ state: "visible" });
  await dlg.getByRole("button", { name: "Release notes" }).click();
  await notes.getByText("Update to v0.3.1").waitFor();
  await notes.getByText(/2 releases/).waitFor();
  await page.keyboard.press("Escape");
  await notes.waitFor({ state: "hidden" });
  await dlg.waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await dlg.waitFor({ state: "detached" });
  await assertClean();
  for (const [i, theme] of ["default", "nocturne", "ink-mist", "breeze-stage", "lantern-chronicle", "midnight-dossier"].entries()) {
    latestVersion = "0.4." + i;
    const mode = i % 2 ? "dark" : "light";
    await page.evaluate(({ mode, theme }) => {
      localStorage.setItem("language", "zh");
      localStorage.setItem("mode", mode);
      localStorage.setItem("theme", theme);
    }, { mode, theme });
    await page.setViewportSize(i % 2 ? VIEWPORTS.desktop : { width: 320, height: 640 });
    await page.reload();
    await notes.getByText("更新到 v" + latestVersion).waitFor();
    await notes.getByText(/更新内容/).last().waitFor();
    assert.equal(await page.locator("html").getAttribute("data-mode"), mode);
    assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
    assert.ok(await notes.evaluate(el => [el, ...el.querySelectorAll("nav, [data-slot=release-body]")].every(e => e.scrollWidth <= e.clientWidth + 1)));
    await assertNoOverflow(page, theme);
    await page.mouse.click(2, 2);
    await notes.waitFor({ state: "hidden" });
    await assertClean();
  }
});

test("Release notes keep install, download progress and restart usable without remote text", async t => {
  const { page, assertClean } = await openApp(t, { browser, allowHttpErrors: true });
  const actions: unknown[] = [];
  let notesAttempt = 0;
  let releaseFirstNotes!: () => void;
  const firstNotesGate = new Promise<void>(r => { releaseFirstNotes = r; });
  const status = { channel: "github", state: "available", currentVersion: "0.1.0", latestVersion: "0.2.0", canApply: true };
  await page.route("**/update?notes*", async route => {
    if (++notesAttempt === 1) {
      await firstNotesGate;
      return route.fulfill({ status: 500, body: "boom" });
    }
    return route.fulfill({ json: { total: 0, items: [], versions: [] } });
  });
  await page.route("**/update", async route => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      actions.push(body);
      if (body.action === "restart") return route.fulfill({ json: { ok: true, restarting: true } });
      status.state = "downloading";
    }
    return route.fulfill({ json: { ...status, downloadBytes: 200, downloadedBytes: 90 } });
  });
  await page.emulateMedia({ forcedColors: "active" });
  await page.reload();
  const notes = page.locator('[data-slot="release-notes"]');
  const loadingStatus = notes.locator('[role="status"][aria-busy="true"]');
  await loadingStatus.waitFor({ state: "visible" });
  const fcVis = await loadingStatus.evaluate(el => {
    const label = el.querySelector("span");
    const bar = el.querySelector(".covel-shimmer");
    const lr = label?.getBoundingClientRect();
    return { labelW: lr?.width ?? 0, labelH: lr?.height ?? 0, borderW: bar ? parseFloat(getComputedStyle(bar).borderTopWidth) : 0 };
  });
  assert.ok(fcVis.labelW > 10 && fcVis.labelH > 8 && fcVis.borderW >= 1, `forced-colors loading indicator must be visible: ${JSON.stringify(fcVis)}`);
  await page.emulateMedia({ forcedColors: "none" });
  releaseFirstNotes();
  await notes.locator('[data-slot="alert"]').waitFor({ state: "visible" });
  assert.equal(await notes.getByText("No release notes available").count(), 0);
  await notes.getByRole("button", { name: "Try again" }).click();
  await notes.getByText("No release notes available").waitFor({ state: "visible" });
  await notes.getByRole("button", { name: "Install update" }).click();
  await notes.getByText(/Downloading.*45%/).waitFor();
  status.state = "ready";
  const restarted = page.waitForResponse(r => r.url().endsWith("/update") && r.request().method() === "POST");
  await notes.getByRole("button", { name: "Restart to apply" }).click();
  await notes.getByText(/Restarting/).waitFor();
  await restarted;
  assert.deepEqual(actions, [{ action: "apply", mode: "incremental" }, { action: "restart" }]);
  await notes.locator('[data-slot="dialog-close"]').click();
  await notes.waitFor({ state: "hidden" });
  await assertClean();
});
});
