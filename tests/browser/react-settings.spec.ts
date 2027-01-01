import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser, Page } from "playwright";
import { consent, snapshot } from "../../cli/plugins.ts";
import { networkKeysPathOf, networkPathOf } from "../../cli/proxy.ts";
import { createWeb } from "../../web/server.ts";
import { createPublicVisitors } from "../../web/visitors.ts";
import { cleanup, closeHttp } from "../cleanup.ts";
import { tempDir } from "../http-harness.ts";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertInViewport,
  assertNoOverflow,
  launchBrowser,
  makeTestPng,
  openPage,
  readIdbSaves,
  selectRadixOption,
  startMockAiServer,
  startServer,
  waitUntil,
} from "./harness.ts";

const readRovingFocus = (page: Page) =>
  page.evaluate(() => {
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

describe("react-settings", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop dark & light: React Settings dialog covers General, Appearance (6 themes + custom + default font), Reading, Sound, Models, Network, Plugins+Data rebind, Developer, and en->ru with 0 CSP violations", async (t) => {
  const mock = await startMockAiServer(t);
  const server = await startServer(t);
  const { page, assertClean } = await openPage(t, { browser, url: server.url, viewport: VIEWPORTS.desktop });
  await page.locator('[data-slot="desktop-rail"]').waitFor({ state: "visible" });
  const debugRequests: string[] = [];
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith("/debug")) debugRequests.push(path);
  });

  // First-time guide dismisses cleanly across reload -> compact banner opens Models tab (folded from models.spec.ts).
  const guide = page.locator('[data-slot="model-guide"]');
  await guide.waitFor({ state: "visible" });
  await guide.getByRole("button", { name: "Continue with demo" }).click();
  await guide.waitFor({ state: "hidden" });
  await page.locator('[data-slot="no-model-banner"]').waitFor({ state: "visible" });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await guide.count(), 0);

  // Seed one stored media PNG and a decoy secret key in localStorage.
  const uploadRes = await fetch(`${server.url}/assets/upload?label=Lantern+Study`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: makeTestPng(),
  });
  assert.equal(uploadRes.status, 200);
  await page.evaluate(() => {
    localStorage.setItem("apiKey", "sk-must-not-export");
  });

  // Open Global Settings modal.
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  const clickTab = async (name: string) => {
    await dialog.locator('nav[role="tablist"]').getByRole("tab", { name }).click();
  };

  // 1. General tab: desktop vertical tablist roving focus + aria-controls/aria-labelledby + Developer mode switch.
  const desktopTabs = dialog.locator('nav[role="tablist"]');
  const generalTabBtn = desktopTabs.getByRole("tab", { name: "General" });
  await generalTabBtn.focus();
  await page.keyboard.press("ArrowDown");
  assert.deepEqual(await readRovingFocus(page), {
    activeText: "Appearance",
    activeSelected: "true",
    activeTabIndex: 0,
    controlsMatches: true,
    labelledByMatches: true,
  });
  await page.keyboard.press("Home");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "General");

  assert.equal(await desktopTabs.getByRole("tab", { name: "Developer" }).count(), 0);
  assert.equal(debugRequests.length, 0, "hidden Developer tab must not fetch /debug");
  await dialog.getByRole("switch", { name: "Developer mode" }).click();
  await desktopTabs.getByRole("tab", { name: "Developer" }).waitFor({ state: "visible" });

  // 2. Appearance tab: all 6 dual-mode built-in themes + custom theme + default font override + malicious import rejection.
  await clickTab("Appearance");
  for (const title of ["Studio", "Nocturne", "Ink & Mist", "Lantern Chronicle", "Midnight Dossier", "Breeze Stage"]) {
    await dialog.getByRole("button", { name: title, exact: true }).waitFor({ state: "visible" });
  }
  await dialog.getByRole("button", { name: "Breeze Stage", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "breeze-stage" && document.documentElement.dataset.mode === "dark");
  // Every built-in theme is dual-mode, so Light/Dark switch remains available in General tab.
  await clickTab("General");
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

  // 5. Models tab (private): DeepSeek default + More presets + native Anthropic/Google capability badges + protocol tasks + params/prices/stops + Test + Save.
  await clickTab("Models");
  const providersSection = dialog.locator("section", { hasText: "Providers" });
  const firstProviderCard = providersSection.locator('[data-slot="surface-card"]').first();
  assert.equal(await firstProviderCard.getByRole("textbox", { name: "Name" }).inputValue(), "deepseek");
  assert.equal(await firstProviderCard.getByRole("textbox", { name: "API address" }).inputValue(), "https://api.deepseek.com/v1");
  assert.equal(await dialog.getByLabel("Default model").inputValue(), "deepseek/deepseek-flash");

  await firstProviderCard.getByRole("textbox", { name: "API address" }).fill(mock.baseUrl);
  await dialog.getByLabel("Default model").fill("deepseek/demo-chat");

  // More presets dropdown adds a cloud preset (Moonshot AI) cleanly, then delete it before continuing.
  await selectRadixOption(page, providersSection.getByRole("combobox", { name: "More presets" }), "Moonshot AI (Kimi)");
  const kimiCard = providersSection.locator('[data-slot="surface-card"]').nth(1);
  assert.equal(await kimiCard.getByRole("textbox", { name: "Name" }).inputValue(), "moonshot");
  assert.equal(await kimiCard.getByRole("textbox", { name: "API address" }).inputValue(), "https://api.moonshot.cn/v1");
  await kimiCard.getByRole("button", { name: "Delete" }).click();
  await selectRadixOption(page, providersSection.getByRole("combobox", { name: "More presets" }), "MiniMax M Plan");
  const miniMaxCard = providersSection.locator('[data-slot="surface-card"]').nth(1);
  assert.equal(await miniMaxCard.getByLabel("API address").inputValue(), "https://api.minimax.cn/v1");
  await miniMaxCard.getByText(/M Plan subscription key/).waitFor();
  await miniMaxCard.getByRole("button", { name: "Delete" }).click();

  await dialog.getByRole("button", { name: "Add provider" }).click();
  const claudeCard = providersSection.locator('[data-slot="surface-card"]').nth(1);
  await claudeCard.getByRole("textbox", { name: "Name" }).fill("claude");
  await selectRadixOption(page, claudeCard.getByRole("combobox", { name: "API type" }), "Anthropic");
  assert.match((await claudeCard.getByRole("textbox", { name: "API address" }).getAttribute("placeholder")) ?? "", /api\.anthropic\.com/);
  assert.equal(await claudeCard.getByText("Decision", { exact: true }).count(), 1);
  assert.equal(await claudeCard.getByText("Image", { exact: true }).count(), 0);

  await dialog.getByRole("button", { name: "Add provider" }).click();
  const geminiCard = providersSection.locator('[data-slot="surface-card"]').nth(2);
  await geminiCard.getByRole("textbox", { name: "Name" }).fill("gemini");
  await selectRadixOption(page, geminiCard.getByRole("combobox", { name: "API type" }), "Google (Gemini)");
  await geminiCard.getByRole("textbox", { name: "API address" }).fill("https://gemini-proxy.example.test/v1beta");
  for (const cap of ["Text", "Decision", "Image", "Speech", "Voice input"]) {
    assert.equal(await geminiCard.getByText(cap, { exact: true }).count(), 1, `Google card must advertise ${cap}`);
  }

  const judge = dialog.getByLabel("Bookkeeping & rules (judge)");
  const suggest = dialog.getByLabel("Suggestions (suggest)");
  const copyJudge = dialog.getByRole("button", { name: "Copy judge model" });
  assert.equal(await suggest.getAttribute("placeholder"), "Leave blank to use default");
  assert.equal(await dialog.getByLabel("Decision (decision)").getAttribute("placeholder"), "Optional \u00b7 off when blank");
  assert.equal(await copyJudge.count(), 0);
  await judge.fill("deepseek/quick");
  assert.equal(await suggest.inputValue(), "");
  await copyJudge.click();
  assert.equal(await suggest.inputValue(), "deepseek/quick");
  await judge.fill("gemini/gemini-3.8-flash");
  assert.equal(await copyJudge.count(), 0);
  await dialog.getByLabel("History summaries (compact)").fill("deepseek/summary");

  // Protocol & Media capability warning + curated quick-pick chips.
  const imageInput = dialog.getByLabel("Illustration (image)");
  await imageInput.fill("claude/claude-sonnet-5-6");
  await dialog.getByText(/Selected provider does not support Image/i).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "gemini/gemini-3.1-flash-image", exact: true }).click();
  assert.equal(await imageInput.inputValue(), "gemini/gemini-3.1-flash-image");
  assert.equal(await dialog.getByText(/Selected provider does not support Image/i).count(), 0);
  await dialog.getByRole("button", { name: "gemini/gemini-3.8-flash-tts", exact: true }).click();
  assert.equal(await dialog.getByLabel("Read aloud (speech)").inputValue(), "gemini/gemini-3.8-flash-tts");

  const tasksSection = dialog.locator("section", { hasText: "Tasks" });
  const defaultTask = tasksSection.locator('[data-slot="surface-card"]').first();
  await defaultTask.getByRole("button", { name: "Parameters" }).click();
  await selectRadixOption(page, defaultTask.getByRole("combobox", { name: "Reasoning effort" }), "low");
  await defaultTask.getByRole("spinbutton", { name: "Temperature" }).fill("0.7");
  await defaultTask.getByRole("button", { name: "Add", exact: true }).click();
  await defaultTask.getByRole("button", { name: "Add", exact: true }).click();
  const stopInputs = dialog.getByRole("textbox", { name: "Stop sequences" });
  await stopInputs.nth(0).fill("\\n\\n");
  await stopInputs.nth(1).fill("E,N,D");
  await dialog.getByRole("button", { name: "Add task" }).click();
  const customTask = tasksSection.locator('[data-slot="surface-card"]', { has: page.locator('input[aria-label="Task name"]') }).last();
  await customTask.getByRole("textbox", { name: "Task name" }).fill("combat");
  await customTask.getByLabel("Model").fill("claude/claude-sonnet-5-6");
  await dialog.getByRole("button", { name: "Add price" }).click();
  const priceCard = dialog.locator('[data-slot="surface-card"]:has(input[aria-label="Input"])').last();
  await priceCard.getByRole("textbox", { name: "Model" }).fill("deepseek/demo-chat");
  await priceCard.getByRole("spinbutton", { name: "Input" }).fill("0.5");
  await priceCard.getByRole("spinbutton", { name: "Cached" }).fill("0.1");
  await priceCard.getByRole("spinbutton", { name: "Output" }).fill("1.5");
  await priceCard.getByRole("button", { name: "Add tier" }).click();
  await priceCard.getByRole("spinbutton", { name: "Above tokens" }).fill("256000");
  await priceCard.getByRole("spinbutton", { name: "Tier input" }).fill("1");
  await priceCard.getByRole("spinbutton", { name: "Tier cached" }).fill("0.2");
  await priceCard.getByRole("spinbutton", { name: "Tier cache write" }).fill("0.25");
  await priceCard.getByRole("spinbutton", { name: "Tier output" }).fill("3");
  await dialog.locator('[data-slot="action-bar"]').getByRole("button", { name: "Test connection" }).click();
  await dialog.getByText("Connected").waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Save" }).click();
  await waitUntil(
    () => page.evaluate(async () => Boolean(((await (await fetch("/start")).json()) as { hasModel?: boolean }).hasModel)),
    15_000,
    "hasModel",
  );
  const savedModelsJson = JSON.parse(await readFile(server.modelsPath, "utf8")) as {
    providers: Record<string, unknown>;
    text: Record<string, string>;
    params?: { default?: { reasoningEffort?: string; temperature?: number; stopSequences?: string[] } };
    prices?: Record<string, unknown>;
  };
  assert.deepEqual(savedModelsJson.providers.claude, { type: "anthropic" });
  assert.deepEqual(savedModelsJson.providers.gemini, { type: "google", url: "https://gemini-proxy.example.test/v1beta" });
  assert.equal(savedModelsJson.text.judge, "gemini/gemini-3.8-flash");
  assert.equal(savedModelsJson.text.suggest, "deepseek/quick");
  assert.equal(savedModelsJson.text.compact, "deepseek/summary");
  assert.equal(savedModelsJson.text.image, "gemini/gemini-3.1-flash-image");
  assert.equal(savedModelsJson.text.speech, "gemini/gemini-3.8-flash-tts");
  assert.equal(savedModelsJson.text.narrate, undefined);
  assert.equal(savedModelsJson.text.combat, "claude/claude-sonnet-5-6");
  assert.equal(savedModelsJson.params?.default?.reasoningEffort, "low");
  assert.equal(savedModelsJson.params?.default?.temperature, 0.7);
  assert.deepEqual(savedModelsJson.params?.default?.stopSequences, ["\n\n", "E,N,D"]);
  assert.deepEqual(savedModelsJson.prices?.["deepseek/demo-chat"], {
    input: 0.5,
    cached: 0.1,
    output: 1.5,
    tiers: [{ aboveTokens: 256000, input: 1, cached: 0.2, cacheWrite: 0.25, output: 3 }],
  });

  // 5b. Network tab: save proxy with credentials, verify scrubbing + 0o600 keys file, then clear (folded from network.spec.ts).
  await clickTab("Network");
  await dialog.getByRole("textbox", { name: "Proxy URL" }).fill("http://127.0.0.1:7890");
  await dialog.getByRole("textbox", { name: "Bypass list" }).fill("localhost, .internal");
  await dialog.getByRole("button", { name: "Proxy authentication" }).click();
  await dialog.getByRole("textbox", { name: "Proxy username" }).fill("alice");
  await dialog.getByRole("textbox", { name: "Proxy password" }).fill("BrowserSecret123");
  await dialog.getByRole("button", { name: "Apply proxy" }).click();
  await dialog.getByText("Credentials saved (leave blank to keep)").waitFor({ state: "visible" });
  assert.equal(await dialog.getByRole("textbox", { name: "Proxy password" }).inputValue(), "");
  const netJson = await readFile(networkPathOf(server.modelsPath), "utf8");
  assert.doesNotMatch(netJson, /alice|BrowserSecret123/);
  if (process.platform !== "win32") assert.equal(statSync(networkKeysPathOf(server.modelsPath)).mode & 0o777, 0o600);
  await dialog.getByRole("button", { name: "Clear proxy" }).click();
  await page.waitForFunction(() => (document.querySelector<HTMLInputElement>('input[aria-label="Proxy URL"]')?.value ?? "x") === "");
  assert.equal(existsSync(networkPathOf(server.modelsPath)), false);
  assert.equal(existsSync(networkKeysPathOf(server.modelsPath)), false);

  // 6. Plugins tab + Data tab synchronous form rebind on import (even with delayed abyss CSS!) + media delete + reset.
  await clickTab("Plugins");
  await dialog.getByRole("combobox", { name: "Passage length" }).first().click();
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

  // Invalid settings import rejects immediately without opening confirmation dialog (folded from data-settings.spec.ts).
  await dialog.locator('input[type="file"][aria-label="Import settings"]').setInputFiles({
    name: "bad-settings.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ covelSettings: 1, settings: { customThemes: [{ id: "x", name: "Evil", base: "default", overrides: { ground: "url(https://evil.test/x)" } }] } })),
  });
  await dialog.locator('[data-slot="alert"][role="alert"]').waitFor({ state: "visible" });
  assert.equal(await page.locator('[data-slot="confirm-dialog"]').count(), 0);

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
  assert.equal(await dialog.getByRole("combobox", { name: "Passage length" }).first().textContent(), "Short");
  await dialog.getByRole("combobox", { name: "Perspective" }).first().click();
  await page.getByRole("option", { name: "First person (I)" }).click();
  releaseCss();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");
  const afterImportDefaults = await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}"));
  assert.equal(afterImportDefaults["official.narrator"]?.length, "short");
  assert.equal(afterImportDefaults["official.narrator"]?.perspective, "first");

  // Data tab: custom light theme import honors absent global mode (syncs React mode -> null) and explicit global mode across reload, plus stored media delete.
  await clickTab("Data");
  const dawnTheme = { id: "dawn-light", name: "Dawn Light", base: "default", mode: "light" as const };
  const importAppearance = async (settings: Record<string, unknown>) => {
    await dialog.locator('input[type="file"][aria-label="Import settings"]').setInputFiles({
      name: "theme-mode.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ covelSettings: 1, settings })),
    });
    await importConfirm.waitFor({ state: "visible" });
    await importConfirm.getByRole("button", { name: "Confirm" }).click();
    await importConfirm.waitFor({ state: "detached" });
  };
  await importAppearance({ theme: "custom:dawn-light", customThemes: [dawnTheme] });
  const importTrial = page.locator('[data-slot="theme-trial-banner"]');
  await importTrial.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => localStorage.getItem("theme")), "lantern-chronicle");
  assert.equal(await page.evaluate(() => localStorage.getItem("mode")), "dark");
  await page.waitForFunction(() => document.documentElement.dataset.mode === "light");
  await importTrial.getByRole("button", { name: "Keep theme" }).click();
  await importTrial.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.mode === "light" && localStorage.getItem("mode") === null);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.dataset.mode === "light" && localStorage.getItem("mode") === null);

  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  await dialog.waitFor({ state: "visible" });
  await clickTab("Data");
  await importAppearance({ theme: "custom:dawn-light", mode: "dark", customThemes: [dawnTheme] });
  await page.waitForFunction(() => document.documentElement.dataset.mode === "dark" && localStorage.getItem("mode") === "dark");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.dataset.mode === "dark" && localStorage.getItem("mode") === "dark");

  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  await dialog.waitFor({ state: "visible" });
  await clickTab("Data");
  await dialog.getByText("Lantern Study").waitFor({ state: "visible" });
  await dialog.locator('[data-slot="surface-card"]', { hasText: "Lantern Study" }).getByRole("button", { name: "Delete" }).click();
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Confirm" }).click();
  await dialog.getByText("No stored media files").waitFor({ state: "visible" });

  // 7. Developer tab: fetches /debug only when opened, updates retention, and survives reload.
  await clickTab("Developer");
  await dialog.getByText("No model calls recorded yet").waitFor({ state: "visible" });
  assert.ok(debugRequests.includes("/debug"));
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Keep records" }), "30 days");

  // 8. Light mode + Russian locale switch & reload persistence (folded from russian.spec.ts).
  await clickTab("General");
  await dialog.getByRole("switch", { name: "Light mode" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.mode === "light");
  await assertNoOverflow(page, "desktop light react settings");
  await selectRadixOption(page, dialog.getByRole("combobox", { name: "Language" }), "\u0420\u0443\u0441\u0441\u043a\u0438\u0439");
  await page.locator('[data-slot="desktop-rail"] button[aria-label="\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438"]').waitFor({ state: "visible" });
  const ruText = (await page.locator('[data-slot="dialog-content"]').last().textContent()) ?? "";
  assert.match(ruText, /\u0427\u0442\u0435\u043d\u0438\u0435/);
  assert.match(ruText, /\u041c\u043e\u0434\u0435\u043b\u0438/);
  assert.match(ruText, /\u0414\u0430\u043d\u043d\u044b\u0435/);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="desktop-rail"] button[aria-label="\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438"]').waitFor({ state: "visible" });
  await assertNoOverflow(page, "desktop ru reloaded");

  await assertClean();
});

test("Models tab blocks overwrite on corrupt models.json and supports Public Visitor Own Key apply & clear", async (t) => {
  // Part A: Corrupt models.json shows destructive Alert, hides Save, and keeps Developer /debug accessible.
  const corruptServer = await startServer(t);
  await writeFile(corruptServer.modelsPath, "{ broken json");
  const s1 = await openPage(t, { browser, url: corruptServer.url, viewport: VIEWPORTS.desktop });
  await s1.page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dlg1 = s1.page.getByRole("dialog", { name: "Settings" });
  await dlg1.locator('nav[role="tablist"]').getByRole("tab", { name: "Models" }).click();
  await dlg1.locator('[data-slot="alert"][role="alert"]').waitFor({ state: "visible" });
  assert.equal(await dlg1.getByRole("button", { name: "Save" }).count(), 0);
  await dlg1.locator('nav[role="tablist"]').getByRole("tab", { name: "General" }).click();
  await dlg1.getByRole("switch", { name: "Developer mode" }).click();
  await dlg1.locator('nav[role="tablist"]').getByRole("tab", { name: "Developer" }).click();
  await dlg1.getByRole("tabpanel").getByText("No model calls recorded yet").waitFor({ state: "visible" });
  assert.equal(await readFile(corruptServer.modelsPath, "utf8"), "{ broken json");
  await s1.assertClean();

  // Part B: Public mode Visitor Own Key apply + Developer hidden/403 -> real turn -> zero leak -> clear.
  const mock = await startMockAiServer(t);
  const clean = cleanup(t);
  const visitors = await createPublicVisitors({ allowedModels: [mock.baseUrl], allowLoopback: true });
  clean.add(() => visitors.disposeAll());
  const pubSrv = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(pubSrv, "listening");
  clean.add(() => closeHttp(pubSrv));
  const pubUrl = `http://localhost:${(pubSrv.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${pubUrl}/debug`)).status, 403);
  const s2 = await openPage(t, { browser, url: pubUrl, viewport: VIEWPORTS.desktop });
  const publicNoModelBanner = s2.page.locator('[data-slot="no-model-banner"]');
  await publicNoModelBanner.waitFor({ state: "visible" });
  const bannerText = await publicNoModelBanner.innerText();
  assert.ok(bannerText.includes("Settings \u2192 Models"), `expected Settings guidance, got: ${bannerText}`);
  assert.ok(!bannerText.includes("README.md"), `should not point web players to README.md: ${bannerText}`);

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
  await dlg2.getByRole("button", { name: "Save in browser" }).click();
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
  const activeGameId = decodeURIComponent(s2.page.url().split("#/")[1]!);
  await waitUntil(
    async () => (await readIdbSaves(s2.page)).some((row) =>
      row.id === activeGameId && JSON.stringify(row.save ?? "").includes("Inspect the harbor lamp.")),
    15_000,
    `IDB(${activeGameId})`,
  );

  // No browser store may contain the visitor API key in plaintext.
  const leakedBrowser = await s2.page.evaluate(async () => {
    const idbDump: { db: string; store: string; rows: unknown[] }[] = [];
    let nonExportable = false;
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
        if (info.name === "covel-model-key") nonExportable = rows.some((key) => key instanceof CryptoKey && !key.extractable);
        idbDump.push({ db: info.name, store: storeName, rows });
      }
      db.close();
    }
    return {
      hasIdbRows: idbDump.some((d) => d.store === "saves" && d.rows.length > 0),
      nonExportable,
      leaked: JSON.stringify({ ls: { ...localStorage }, ss: { ...sessionStorage }, idb: idbDump }).includes("pub-ephemeral-key-999"),
    };
  });
  assert.equal(leakedBrowser.hasIdbRows, true, "public turn must persist save to IndexedDB");
  assert.equal(leakedBrowser.nonExportable, true, "the browser stores a non-exportable encryption key");
  assert.equal(leakedBrowser.leaked, false, "visitor API key must never be readable in browser storage");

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
  await s2.page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  await dlg2.waitFor({ state: "visible" });
  await dlg2.locator('nav[role="tablist"]').getByRole("tab", { name: "Models" }).click();
  await dlg2.getByRole("button", { name: "Clear key" }).click();
  await dlg2.getByRole("button", { name: "Clear key" }).waitFor({ state: "detached" });
  await dlg2.getByRole("button", { name: "Close" }).click();
  await publicNoModelBanner.waitFor({ state: "visible" });
  await s2.assertClean();
});

test("Game Settings Sheet: per-game change.set via SchemaForm, save rename, and nested Sheet -> ConfirmDialog overlay dimming", async (t) => {
  const server = await startServer(t);
  const { page, assertClean } = await openPage(t, { browser, url: server.url, viewport: VIEWPORTS.desktop });

  // Create two games in mistport (story gameplay so narrator is immediately editable) to test change.set, rename, and nested delete ConfirmDialog.
  const g1 = (await (await fetch(`${server.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en", plugins: ["official.narrator", "official.author"], extensions: [] }),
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

  // 4. ProposalPanel "Set up models" button honors dirty-guard confirmation before leaving Sheet for Global Settings -> Models.
  await sheet.getByRole("combobox", { name: "Passage length" }).click();
  await page.getByRole("option", { name: "Long" }).click();
  await sheet.getByRole("button", { name: "Set up models" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Keep editing" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await sheet.getByRole("combobox", { name: "Passage length" }).textContent(), "Long", "Keep editing must preserve unsaved draft");
  await sheet.getByRole("button", { name: "Set up models" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Discard changes" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  await sheet.waitFor({ state: "detached" });
  const modelsDlg = page.getByRole("dialog", { name: "Settings" });
  await modelsDlg.waitFor({ state: "visible" });
  assert.equal(await modelsDlg.locator('nav[role="tablist"]').getByRole("tab", { name: "Models" }).getAttribute("aria-selected"), "true");
  await modelsDlg.getByRole("button", { name: "Close" }).click();
  await modelsDlg.waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-open-overlays]").getAttribute("data-open-overlays"), "0");
  await assertClean();
});

test("phone 390x844 & zh-CN: localized tabbed Settings modal and Game Settings Sheet have 0px overflow and 0 CSP violations", async (t) => {
  const server = await startServer(t);
  const { page, assertClean } = await openPage(t, {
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
  await mobileTabs.getByRole("tab", { name: "\u901a\u7528" }).focus();
  await page.keyboard.press("ArrowRight");
  assert.deepEqual(await readRovingFocus(page), {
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
  await mobileTabs.getByRole("tab", { name: "\u901a\u7528" }).click();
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

  await assertClean();
});

test("SchemaForm handles nullable string ('' vs null), 3-way nullable boolean, nested object first edit, and keyed array Add/Delete in Chromium", async (t) => {
  const root = await tempDir(t, "covel-ui4-schema-");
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
        secret: z.string().default("world-secret"),
      }),
    });
  `);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.schemaprobe": consent(snapshot(packDir).digest, []) }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath] });
  const { page, assertClean } = await openPage(t, { browser, url: server.url, viewport: VIEWPORTS.desktop });

  // Open Settings -> Plugins and verify first nested edit + nullable boolean + array Add/Delete + non-player secret omission!
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Plugins" }).click();
  const card = dialog.locator('[data-slot="surface-card"]', { hasText: "Schema Probe" }).first();
  await card.waitFor({ state: "visible" });
  assert.equal(await card.locator("text=secret").count(), 0);
  assert.equal(await dialog.locator("text=world-secret").count(), 0);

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
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "General" }).click();
  await dialog.getByRole("combobox", { name: "Language" }).click();
  await page.getByRole("option", { name: /\u4e2d\u6587|Chinese/ }).click();
  const zhDialog = page.getByRole("dialog", { name: "\u8bbe\u7f6e" });
  await zhDialog.waitFor({ state: "visible" });
  await zhDialog.locator('nav[role="tablist"]').getByRole("tab", { name: "\u63d2\u4ef6" }).click();
  await zhDialog.getByRole("button", { name: "note\uff1a\u7f6e\u7a7a" }).waitFor({ state: "visible" });
  // Switch back to English before checking Permissions tab.
  await zhDialog.locator('nav[role="tablist"]').getByRole("tab", { name: "\u901a\u7528" }).click();
  await zhDialog.getByRole("combobox", { name: "\u8bed\u8a00" }).click();
  await page.getByRole("option", { name: /English/ }).click();
  await dialog.waitFor({ state: "visible" });

  // 6. Permissions tab lists external plugin as Trusted!
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Permissions" }).click();
  await dialog.getByText("Schema Probe").waitFor({ state: "visible" });
  await dialog.getByText("Trusted").waitFor({ state: "visible" });

  await assertClean();
});

test("Host provider plugin UI: Permissions consent -> ProviderPluginsPanel import auth -> Models type: plugin save", async (t) => {
  const root = await tempDir(t, "covel-ui-host-plugin-");
  const packsDir = join(root, "packs");
  const packDir = join(packsDir, "mock-codex");
  const gamesPath = join(root, "games.db");
  await mkdir(join(packDir, "texts", "en"), { recursive: true });
  await writeFile(join(packDir, "texts", "en", "texts.json"), JSON.stringify({
    import_label: "Import auth.json",
    import_placeholder: "Paste Codex auth JSON",
  }));
  await writeFile(join(packDir, "plugin.json"), JSON.stringify({
    id: "test.codex",
    scope: "host",
    title: { en: "Mock Codex" },
    summary: { en: "Browser test host provider plugin" },
    permissions: {
      secrets: true,
      http: [{ origin: "https://api.codex.test", methods: ["POST"] }],
    },
    provider: {
      id: "codex",
      label: { en: "Mock Codex" },
      protocol: "openai-responses",
      baseUrl: "https://api.codex.test/backend-api/codex",
      capabilities: ["text", "decision"],
      defaultModels: ["gpt-6.3-astra", "gpt-6.2-sol"],
    },
  }));
  await writeFile(join(packDir, "index.ts"), `
    export default {
      id: "test.codex",
      provider: {
        id: "codex",
        authMethods: [{ id: "import", kind: "import", labelKey: "import_label", inputPlaceholderKey: "import_placeholder" }],
        async startAuth() { return { kind: "import" }; },
        async completeAuth(_method, input, ctx) {
          const parsed = JSON.parse(String(input.rawJson || "{}"));
          const acc = { id: "acc-1", label: "Codex Plus", email: parsed.email || "plus@example.test", plan: "plus", accessToken: parsed.accessToken || "tok-browser-test-12345", isDefault: true, status: "ready" };
          await ctx.secrets.set("accounts", [acc]);
          return { ok: true, account: { id: acc.id, label: acc.label, email: acc.email, plan: acc.plan, isDefault: true, status: "ready" } };
        },
        async listAccounts(ctx) {
          const list = (await ctx.secrets.get("accounts")) || [];
          return list.map(({ id, label, email, plan, isDefault, status }) => ({ id, label, email, plan, isDefault, status }));
        },
        async listModels() { return ["gpt-6.3-astra", "gpt-6.2-sol"]; },
        async resolveRequest() { return { accountId: "acc-1", generation: 1, headers: {} }; },
      },
    };
  `);

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath] });
  const { page, assertClean } = await openPage(t, { browser, url: server.url, viewport: VIEWPORTS.desktop });

  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });

  // 1. Grant high-trust host permission in Permissions tab (requires ConfirmDialog).
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Permissions" }).click();
  await dialog.getByText("Mock Codex").first().waitFor({ state: "visible" });
  await dialog.getByText("Host plugin").waitFor({ state: "visible" });
  await dialog.getByText("Isolated host secret storage").waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Grant consent" }).click();
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Confirm" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  await dialog.getByText("Trusted").waitFor({ state: "visible" });

  // 2. Models tab shows ProviderPluginsPanel -> import credentials -> Use as provider -> Save.
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Models" }).click();
  const panel = dialog.locator('[data-slot="provider-plugins"]');
  await panel.waitFor({ state: "visible" });
  await panel.getByText("Sign in required").waitFor({ state: "visible" });
  await panel.getByRole("button", { name: "Import auth.json" }).click();
  await panel.getByRole("textbox", { name: "Import" }).fill(JSON.stringify({ email: "player@example.test", accessToken: "secret-browser-tok-99999" }));
  await panel.getByRole("button", { name: "Import", exact: true }).click();
  await panel.getByText("player@example.test").waitFor({ state: "visible" });
  await panel.getByText("Ready").waitFor({ state: "visible" });
  await panel.getByRole("button", { name: "Use as provider" }).click();

  assert.equal(await dialog.getByLabel("Default model").inputValue(), "codex/gpt-6.3-astra");
  await dialog.getByRole("button", { name: "Save" }).click();
  await waitUntil(
    () => page.evaluate(async () => Boolean(((await (await fetch("/start")).json()) as { hasModel?: boolean }).hasModel)),
    15_000,
    "hasModel(plugin)",
  );
  const savedJson = JSON.parse(await readFile(server.modelsPath, "utf8")) as { providers: Record<string, { type?: string; plugin?: string }>; text: Record<string, string> };
  assert.deepEqual(savedJson.providers.codex, { type: "plugin", plugin: "test.codex/codex" });
  assert.equal(savedJson.text.default, "codex/gpt-6.3-astra");
  assert.doesNotMatch(await readFile(server.modelsPath, "utf8"), /secret-browser-tok/);
  await assertNoOverflow(page, "desktop host provider plugin settings");
  await assertClean();
});

test("offline Settings & GameSettings overlay ErrorBoundary renders in viewport with Close button, recovers online, and ConfirmDialog Cancel restores focus inside Settings", async (t) => {
  const server = await startServer(t);
  const { page, errors, assertClean } = await openPage(t, { browser, url: server.url, viewport: VIEWPORTS.desktop });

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

  await assertClean();
});
});
