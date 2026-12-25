import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, openGlobalSettings, selectRadixOption } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("first-time guide dismisses cleanly and models settings save params, prices and single-task overrides", async (t) => {
  const { page, server, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  // First-time guide appears when no model is configured, without blocking Begin.
  const guide = page.locator('[data-slot="model-guide"]');
  await guide.waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Begin" }).waitFor({ state: "visible" });
  await assertNoOverflow(page, "desktop home with first-time guide");

  // Dismissing the guide persists across reloads and reveals the compact notice bar.
  await guide.getByRole("button", { name: "Continue with demo" }).click();
  await guide.waitFor({ state: "hidden" });
  await page.locator('[data-slot="no-model-banner"]').waitFor({ state: "visible" });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await guide.count(), 0);

  // Open Global Settings -> Models, configure provider, default + custom task + params + prices, and save.
  await page.locator('[data-slot="no-model-banner"]').getByRole("button", { name: "Set up models" }).click();
  const dialog = page.locator('[data-slot="dialog-content"]').last();
  await dialog.waitFor({ state: "visible" });

  await dialog.getByRole("textbox", { name: "API address" }).first().fill("https://api.example.test/v1");
  await dialog.getByRole("textbox", { name: "Default model" }).fill("main/demo-1");

  // Open Default model parameters and set reasoning effort + output limit + temperature.
  const tasksSection = dialog.locator("section", { hasText: "Tasks" });
  const defaultTask = tasksSection.locator('[data-slot="surface-card"]').first();
  await defaultTask.getByRole("button", { name: /^Parameters/ }).click();
  await selectRadixOption(page, defaultTask.getByRole("combobox", { name: "Reasoning effort" }), "low");
  await defaultTask.getByRole("spinbutton", { name: "Output limit" }).fill("2048");
  await defaultTask.getByRole("spinbutton", { name: "Temperature" }).fill("0.7");

  // Add a single-task override.
  await dialog.getByRole("button", { name: "Add task" }).click();
  const customTask = tasksSection.locator('[data-slot="surface-card"]').last();
  await customTask.getByRole("textbox", { name: "Task name" }).fill("combat");
  await customTask.getByRole("textbox", { name: "Model" }).fill("main/tactician");
  await customTask.getByRole("button", { name: /^Parameters/ }).click();
  await selectRadixOption(page, customTask.getByRole("combobox", { name: "Reasoning effort" }), "none");

  // Add a price entry.
  await dialog.getByRole("button", { name: "Add price" }).click();
  const priceCard = dialog.locator('[data-slot="surface-card"]:has(input[aria-label="Input"])').last();
  await priceCard.getByRole("textbox", { name: "Model" }).fill("main/demo-1");
  await priceCard.getByRole("spinbutton", { name: "Input" }).fill("0.5");
  await priceCard.getByRole("spinbutton", { name: "Cached" }).fill("0.1");
  await priceCard.getByRole("spinbutton", { name: "Output" }).fill("1.5");

  await dialog.getByRole("button", { name: "Save" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).last().waitFor({ state: "visible" });
  await assertNoOverflow(page, "desktop settings after saving models");

  const saved = JSON.parse(readFileSync(server.modelsPath, "utf8"));
  assert.equal(saved.text.default, "main/demo-1");
  assert.equal(saved.text.combat, "main/tactician");
  assert.equal(saved.params.default.reasoningEffort, "low");
  assert.equal(saved.params.default.maxOutputTokens, 2048);
  assert.equal(saved.params.default.temperature, 0.7);
  assert.equal(saved.params.combat.reasoningEffort, "none");
  assert.deepEqual(saved.prices["main/demo-1"], { input: 0.5, cached: 0.1, output: 1.5 });

  // Reloading keeps the persisted config in the settings UI and hides the no-model banner.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  assert.equal(await page.locator('[data-slot="no-model-banner"]').count(), 0);
  assertNoErrors();
});

test("phone width: first-time guide and models settings render without overflow", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.phone });
  await page.locator('[data-slot="model-guide"]').waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone home with first-time guide");
  await page.locator('[data-slot="model-guide"]').getByRole("button", { name: "Set up models" }).click();
  const dialog = page.locator('[data-slot="dialog-content"]').last();
  await dialog.waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone models settings modal");
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });
  assertNoErrors();
});

test("models settings save Anthropic without url and Google with custom url and reload cleanly", async (t) => {
  const { page, server, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  await page.locator('[data-slot="model-guide"]').getByRole("button", { name: "Set up models" }).click();
  const dialog = page.locator('[data-slot="dialog-content"]').last();
  await dialog.waitFor({ state: "visible" });

  // Configure first provider as native Anthropic with blank URL (official default).
  const providersSection = dialog.locator("section", { hasText: "Providers" });
  const firstCard = providersSection.locator('[data-slot="surface-card"]').first();
  await firstCard.getByRole("textbox", { name: "Name" }).fill("claude");
  await selectRadixOption(page, firstCard.getByRole("combobox", { name: "API type" }), "Anthropic");
  const claudeUrl = firstCard.getByRole("textbox", { name: "API address" });
  assert.match((await claudeUrl.getAttribute("placeholder")) ?? "", /api\.anthropic\.com/);

  // Add a second provider as native Google with a custom proxy URL.
  await dialog.getByRole("button", { name: "Add provider" }).click();
  const secondCard = providersSection.locator('[data-slot="surface-card"]').nth(1);
  await secondCard.getByRole("textbox", { name: "Name" }).fill("gemini");
  await selectRadixOption(page, secondCard.getByRole("combobox", { name: "API type" }), "Google (Gemini)");
  const geminiUrl = secondCard.getByRole("textbox", { name: "API address" });
  assert.match((await geminiUrl.getAttribute("placeholder")) ?? "", /generativelanguage\.googleapis\.com/);
  await geminiUrl.fill("https://gemini-proxy.example.test/v1beta");

  await dialog.getByRole("textbox", { name: "Default model" }).fill("claude/claude-sonnet-4-5");
  await dialog.getByRole("textbox", { name: "Bookkeeping & rules (judge)" }).fill("gemini/gemini-2.5-flash");

  await dialog.getByRole("button", { name: "Save" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).last().waitFor({ state: "visible" });
  await assertNoOverflow(page, "desktop settings after saving native providers");

  const saved = JSON.parse(readFileSync(server.modelsPath, "utf8"));
  assert.deepEqual(saved.providers.claude, { type: "anthropic" });
  assert.deepEqual(saved.providers.gemini, { type: "google", url: "https://gemini-proxy.example.test/v1beta" });
  assert.equal(saved.text.default, "claude/claude-sonnet-4-5");
  assert.equal(saved.text.judge, "gemini/gemini-2.5-flash");

  // Reload and verify provider types and URLs persist cleanly in the UI.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  const reloaded = await openGlobalSettings(page, "Models");
  const providerCards = reloaded.locator("section", { hasText: "Providers" }).locator('[data-slot="surface-card"]');
  assert.equal(((await providerCards.nth(0).getByRole("combobox", { name: "API type" }).textContent()) ?? "").trim(), "Anthropic");
  assert.equal(await providerCards.nth(0).getByRole("textbox", { name: "API address" }).inputValue(), "");
  assert.equal(((await providerCards.nth(1).getByRole("combobox", { name: "API type" }).textContent()) ?? "").trim(), "Google (Gemini)");
  assert.equal(
    await providerCards.nth(1).getByRole("textbox", { name: "API address" }).inputValue(),
    "https://gemini-proxy.example.test/v1beta",
  );
  await assertNoOverflow(page, "desktop settings reloaded with native providers");
  assertNoErrors();
});

test("stop sequences with newlines and commas survive saving unrelated options cleanly", async (t) => {
  const { page, server, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(server.modelsPath, JSON.stringify({
    providers: { main: { url: "https://api.example.test/v1" } },
    text: { default: "main/demo-1" },
    params: { default: { temperature: 0.6, stopSequences: ["\n\n", "E,N,D"] } },
  }));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  const dialog = await openGlobalSettings(page, "Models");

  // Change an unrelated parameter (temperature) and save without touching stop sequences.
  const defaultTask = dialog.locator("section", { hasText: "Tasks" }).locator('[data-slot="surface-card"]').first();
  await defaultTask.getByRole("button", { name: /^Parameters/ }).click();
  await defaultTask.getByRole("spinbutton", { name: "Temperature" }).fill("0.8");
  await dialog.getByRole("button", { name: "Save" }).click();
  await page.locator('[data-slot="toast"]', { hasText: "Saved" }).last().waitFor({ state: "visible" });

  const saved = JSON.parse(readFileSync(server.modelsPath, "utf8"));
  assert.deepEqual(saved.params.default.stopSequences, ["\n\n", "E,N,D"]);
  assert.equal(saved.params.default.temperature, 0.8);
  assertNoErrors();
});
