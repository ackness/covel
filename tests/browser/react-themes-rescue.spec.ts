import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { createProgram } from "../../cli/program.ts";
import { createWeb } from "../../web/server.ts";
import { VIEWPORTS, assertNoOverflow, launchBrowser, type Viewport } from "./harness.ts";

async function openReactApp(
  t: TestContext,
  options: { browser: Browser; url: string; viewport: Viewport; locale?: string },
) {
  const context = await options.browser.newContext({
    viewport: options.viewport,
    locale: options.locale ?? "en-US",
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

async function startCustomServer(t: TestContext, opts?: { packsDir?: string }) {
  const dir = await mkdtemp(join(tmpdir(), "covel-rescue-"));
  const modelsPath = join(dir, "models.json");
  const prog = await createProgram({ games: ":memory:", models: modelsPath, ...(opts?.packsDir ? { packs: opts.packsDir } : {}) });
  const srv = createWeb({ ...prog, modelsPath }).listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    await new Promise<void>((done) => {
      srv.closeAllConnections();
      srv.close(() => done());
    });
    await rm(dir, { recursive: true, force: true });
  });
  return { url: `http://localhost:${(srv.address() as AddressInfo).port}`, dir };
}

test("5 themes declarative SchemaForm settings, typography preservation, legacy fallback notice, and Global/World/Save scope isolation", async (t) => {
  const srv = await startCustomServer(t);
  const { page, getCsp, assertNoErrors } = await openReactApp(t, { browser, url: srv.url, viewport: VIEWPORTS.desktop });

  // 1. Legacy removed theme ("book") falls back cleanly to "default" with a one-time notice toast.
  await page.evaluate(() => {
    localStorage.setItem("theme", "book");
  });
  await page.reload();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await page.locator('[data-slot="toast"]').filter({ hasText: 'Theme "book" is unavailable; using default.' }).waitFor({ state: "visible" });

  // 2. Open Settings -> Appearance: verify 5 built-in themes apply with no trial banner, declarative SchemaForm mutates DOM live, and typography persists across theme switch!
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();

  // Studio (default) declarative settings: Accent palette -> Ocean, Layout density -> Compact.
  const themeSection = dialog.locator('[data-slot="theme-settings-section"]');
  await themeSection.waitFor({ state: "visible" });
  await themeSection.getByRole("combobox", { name: "Accent palette" }).click();
  await page.getByRole("option", { name: "Ocean", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-accent") === "ocean");
  await themeSection.getByRole("combobox", { name: "Layout density" }).click();
  await page.getByRole("option", { name: "Compact", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-density") === "compact");

  // Pick Serif font, then switch to Lantern Chronicle -> typography override MUST survive theme switch!
  await dialog.getByRole("combobox", { name: "Font family" }).click();
  await page.getByRole("option", { name: "Serif", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--story-font").includes("Newsreader"));

  await dialog.getByRole("button", { name: "Lantern Chronicle", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");
  assert.equal(await page.locator('[data-slot="theme-trial-banner"]').count(), 0, "built-in themes must apply immediately without a 15s trial");
  assert.ok(
    await page.evaluate(() => document.documentElement.style.getPropertyValue("--story-font").includes("Newsreader")),
    "switching built-in themes must preserve user typography overrides",
  );

  // Mutate Lantern Chronicle's boolean + number declarative settings via SchemaForm, then reset them.
  const glowInput = themeSection.getByRole("spinbutton", { name: /Lantern glow warmth/ });
  await glowInput.fill("28");
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue("--theme-glow") === "28%");
  await themeSection.getByRole("switch", { name: "Double-rule chronicle borders" }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-rules") === "false");
  await dialog.getByRole("button", { name: "Reset theme settings" }).click();
  await page.waitForFunction(() =>
    document.documentElement.style.getPropertyValue("--theme-glow") === "18%" &&
    document.documentElement.getAttribute("data-theme-rules") === "true",
  );

  // Close Settings cleanly.
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });

  // 3. Global / This World / This Save scope isolation & delta-saving cascade across two saves in mistport.
  const g1 = (await (await fetch(`${srv.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en", gameplay: "story" }),
  })).json()) as { id: string };
  const g2 = (await (await fetch(`${srv.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en", gameplay: "story" }),
  })).json()) as { id: string };

  await page.goto(`${srv.url}/#/${encodeURIComponent(g1.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");

  // 3a. Delta-saving check: changing Layout density in "This save" must NOT bake Global Accent palette into the child scope.
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();
  const scopeCtrl = dialog.locator('[data-slot="appearance-scope"] [data-slot="segmented-control"]');
  await scopeCtrl.waitFor({ state: "visible" });

  // Reset Global to Studio with Accent = Ocean and default Comfortable density.
  await dialog.getByRole("button", { name: "Studio", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await themeSection.getByRole("combobox", { name: "Layout density" }).click();
  await page.getByRole("option", { name: "Comfortable", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-density") === "comfortable");
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme-accent")), "ocean");

  // In "This save", override ONLY Layout density -> Compact.
  await scopeCtrl.getByRole("radio", { name: "This save" }).click();
  await themeSection.getByRole("combobox", { name: "Layout density" }).click();
  await page.getByRole("option", { name: "Compact", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-density") === "compact");

  const storedSaveDelta = await page.evaluate((id) => {
    const raw = localStorage.getItem(`appearanceGame:${id}`);
    return raw ? JSON.parse(raw) : null;
  }, g1.id);
  assert.deepEqual(
    storedSaveDelta,
    { themeSettings: { default: { density: "compact" } } },
    "child scope must store only overridden keys, not inherited parent values",
  );

  // Subsequent Global Accent change -> Emerald MUST still cascade cleanly into g1 while keeping density = compact!
  await scopeCtrl.getByRole("radio", { name: "Global" }).click();
  await themeSection.getByRole("combobox", { name: "Accent palette" }).click();
  await page.getByRole("option", { name: "Emerald", exact: true }).click();
  await page.waitForFunction(() =>
    document.documentElement.getAttribute("data-theme-accent") === "emerald" &&
    document.documentElement.getAttribute("data-theme-density") === "compact",
  );

  // Restore Global to Lantern Chronicle for the multi-scope theme isolation assertions below.
  await dialog.getByRole("button", { name: "Lantern Chronicle", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");

  // 3b. Scope isolation across This save / This world / Global themes.
  await scopeCtrl.getByRole("radio", { name: "This save" }).click();
  await dialog.getByRole("button", { name: "Midnight Dossier", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "midnight-dossier");
  await dialog.locator('[data-slot="theme-settings-section"]').getByRole("combobox", { name: "Signal lamp color" }).click();
  await page.getByRole("option", { name: "Rail cyan", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme-signal") === "cyan");

  // Also set "This world" scope to Ink & Mist (should affect g2, NOT override g1's This save scope!).
  await scopeCtrl.getByRole("radio", { name: "This world" }).click();
  await dialog.getByRole("button", { name: "Ink & Mist", exact: true }).click();
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });

  // g1 keeps its Save-scoped Midnight Dossier + cyan signal.
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "midnight-dossier");
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme-signal")), "cyan");

  // Navigating to g2 inherits World-scoped Ink & Mist (zero bleed from g1's Save scope!).
  await page.goto(`${srv.url}/#/${encodeURIComponent(g2.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist");
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme-signal")), null);

  // Returning to Home: mistport (most recently played) reflects World-scoped Ink & Mist (no bleed from g1 Save scope);
  // selecting another world (Lantern Barrow) immediately inherits Global Lantern Chronicle (zero cross-world bleed!).
  await page.goto(`${srv.url}/`);
  await page.waitForFunction(() => document.documentElement.dataset.theme === "ink-mist");
  await page.locator('[data-slot="world-card"]', { hasText: "Lantern Barrow" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");

  await assertNoOverflow(page, "scoped themes desktop");
  assert.deepEqual(await getCsp(), []);
  assertNoErrors();
});

test("4-Layer Zero-Code Safe Mode & Rescue: ?safe=1 URL, 5x Escape, 15s external trial keep/auto-revert, and 300ms hidden-UI sentinel", async (t) => {
  const packsDir = await mkdtemp(join(tmpdir(), "covel-rescue-packs-"));
  t.after(() => rm(packsDir, { recursive: true, force: true }));

  // Benign external theme pack (triggers Layer 3 15s trial).
  await mkdir(join(packsDir, "safe-ext"), { recursive: true });
  await writeFile(join(packsDir, "safe-ext", "theme.json"), JSON.stringify({
    title: { en: "Safe External" },
    modes: ["dark", "light"],
  }));
  await writeFile(join(packsDir, "safe-ext", "theme.css"), ":root { --accent: #38bdf8; }");

  // Malicious external theme pack hiding <main> and [data-slot="settings-trigger"] (triggers Layer 4 300ms sentinel).
  await mkdir(join(packsDir, "evil-blank"), { recursive: true });
  await writeFile(join(packsDir, "evil-blank", "theme.json"), JSON.stringify({
    title: { en: "Evil Blank" },
    modes: ["dark", "light"],
  }));
  await writeFile(
    join(packsDir, "evil-blank", "theme.css"),
    'main, [data-slot="settings-trigger"] { display: none !important; }',
  );

  // Malicious external theme pack blanking ancestor `body` via opacity: 0 (must NOT bypass Layer 4 sentinel!).
  await mkdir(join(packsDir, "evil-opacity"), { recursive: true });
  await writeFile(join(packsDir, "evil-opacity", "theme.json"), JSON.stringify({
    title: { en: "Evil Opacity" },
    modes: ["dark", "light"],
  }));
  await writeFile(join(packsDir, "evil-opacity", "theme.css"), "body { opacity: 0 !important; }");

  // Malicious external world pack using built-in "default" theme plus hostile world style.css (must trigger Layer 4 sentinel!).
  await mkdir(join(packsDir, "zz-evil-world"), { recursive: true });
  await writeFile(join(packsDir, "zz-evil-world", "world.json"), JSON.stringify({
    title: { en: "Evil World" },
    summary: { en: "World with hostile style.css" },
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: "Hostile style test." } },
    theme: "default",
    style: "style.css",
  }));
  await writeFile(join(packsDir, "zz-evil-world", "style.css"), "body { opacity: 0 !important; }");

  const srv = await startCustomServer(t, { packsDir });
  const { page, getCsp, assertNoErrors } = await openReactApp(t, { browser, url: srv.url, viewport: VIEWPORTS.desktop });

  // Layer 1: ?safe=1 URL physically unloads theme stylesheets, shows SafeModeBanner with 3 actions, and supports Reset + Exit.
  await page.evaluate(() => {
    localStorage.setItem("theme", "lantern-chronicle");
    localStorage.setItem("appearance", JSON.stringify({ fontSize: 20 }));
  });
  await page.goto(`${srv.url}/?safe=1`);
  const safeBanner = page.locator('[data-slot="safe-mode-banner"]');
  await safeBanner.waitFor({ state: "visible" });
  assert.deepEqual(await page.evaluate(() => ({
    safe: document.documentElement.dataset.safeMode,
    links: document.head.querySelectorAll("link[data-theme]").length,
    storySize: document.documentElement.style.getPropertyValue("--story-size"),
  })), { safe: "1", links: 0, storySize: "" });

  await safeBanner.getByRole("button", { name: "Reset appearance" }).click();
  await safeBanner.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  assert.equal(new URL(page.url()).searchParams.has("safe"), false, "Reset appearance must strip ?safe=1 from URL");
  assert.equal(await page.evaluate(() => localStorage.getItem("appearance")), null);

  // Layer 2: 5x quick Escape outside text inputs triggers Safe Mode; 5x Escape inside a textarea does NOT!
  const game = (await (await fetch(`${srv.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en", gameplay: "story" }),
  })).json()) as { id: string };
  await page.goto(`${srv.url}/#/${encodeURIComponent(game.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");

  const composer = page.locator('[data-slot="composer-input"]');
  await composer.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.safeMode ?? null), null, "Escape inside textarea must not trigger Safe Mode");

  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (let i = 0; i < 5; i++) await page.keyboard.press("Escape");
  await safeBanner.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.head.querySelectorAll("link[data-theme]").length), 0);
  await safeBanner.getByRole("button", { name: "Exit safe mode" }).click();
  await safeBanner.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");

  // Layer 3: 15-second external-theme trial -> Keep theme keeps it, Revert now reverts, and 15s timeout auto-reverts!
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();

  await dialog.getByRole("button", { name: "Safe External", exact: true }).click();
  const trialBanner = page.locator('[data-slot="theme-trial-banner"]');
  await trialBanner.waitFor({ state: "visible" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "safe-ext");
  await trialBanner.getByRole("button", { name: "Keep theme" }).click();
  await trialBanner.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "safe-ext");

  // Switch back to Studio (no trial), verify saved custom:* "Use" button triggers Layer 3 trial,
  // and verify scoped trial isolation across GeneralTab & AppearanceTab Reset theme!
  await dialog.getByRole("button", { name: "Studio", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await dialog.getByLabel("Theme name").fill("Amber Desk");
  await dialog.getByRole("button", { name: "Add theme" }).click();
  await trialBanner.waitFor({ state: "visible" });
  await trialBanner.getByRole("button", { name: "Keep theme" }).click();
  await trialBanner.waitFor({ state: "detached" });

  await dialog.getByRole("button", { name: "Studio", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await dialog.getByRole("button", { name: "Use", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });
  await trialBanner.getByRole("button", { name: "Revert now" }).click();
  await trialBanner.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");

  // Start a "This world" trial; changing Global theme in GeneralTab must NOT prematurely keep the world trial,
  // while clicking "Reset theme" in "This world" scope must cancel it cleanly!
  const scopeCtrl = dialog.locator('[data-slot="appearance-scope"] [data-slot="segmented-control"]');
  await scopeCtrl.getByRole("radio", { name: "This world" }).click();
  await dialog.getByRole("button", { name: "Safe External", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });

  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Settings" }).click();
  await dialog.getByRole("combobox", { name: "Theme" }).click();
  await page.getByRole("option", { name: "Ink & Mist", exact: true }).click();
  assert.equal(await trialBanner.isVisible(), true, "GeneralTab Global theme switch must not keep an active world-scoped trial");

  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Appearance" }).click();
  await scopeCtrl.getByRole("radio", { name: "This world" }).click();
  await dialog.getByRole("button", { name: "Reset to theme" }).click();
  await trialBanner.waitFor({ state: "detached" });
  await scopeCtrl.getByRole("radio", { name: "Global" }).click();
  await dialog.getByRole("button", { name: "Studio", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");

  // Install virtual clock, pick Safe External, and verify 15s auto-revert!
  await page.clock.install();
  await dialog.getByRole("button", { name: "Safe External", exact: true }).click();
  await trialBanner.waitFor({ state: "visible" });
  await page.clock.runFor(16_000);
  await trialBanner.waitFor({ state: "detached" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "default");
  await page.locator('[data-slot="toast"]').filter({ hasText: "Reverted to the previous theme." }).first().waitFor({ state: "visible" });

  // Layer 4a: 300ms DOM visibility sentinel auto-reverts Evil Blank (which hides <main> & settings-trigger)!
  await dialog.getByRole("button", { name: "Evil Blank", exact: true }).click();
  await page.clock.runFor(600);
  await safeBanner.waitFor({ state: "visible" });
  const afterSentinel = await page.evaluate(() => ({
    safe: document.documentElement.dataset.safeMode,
    storedTheme: localStorage.getItem("theme"),
    links: document.head.querySelectorAll("link[data-theme]").length,
    mainVisible: getComputedStyle(document.querySelector("main")!).display !== "none",
  }));
  assert.deepEqual(afterSentinel, { safe: "1", storedTheme: "default", links: 0, mainVisible: true });

  // Layer 4b: 300ms sentinel catches ancestor `body { opacity: 0 }`!
  await safeBanner.getByRole("button", { name: "Exit safe mode" }).click();
  await safeBanner.waitFor({ state: "detached" });
  await dialog.getByRole("button", { name: "Evil Opacity", exact: true }).click();
  await page.clock.runFor(600);
  await safeBanner.waitFor({ state: "visible" });
  const afterOpacitySentinel = await page.evaluate(() => ({
    safe: document.documentElement.dataset.safeMode,
    storedTheme: localStorage.getItem("theme"),
    links: document.head.querySelectorAll("link[data-theme]").length,
    bodyOpacity: getComputedStyle(document.body).opacity,
  }));
  assert.deepEqual(afterOpacitySentinel, { safe: "1", storedTheme: "default", links: 0, bodyOpacity: "1" });

  // Layer 4c: 300ms sentinel also guards untrusted world `style.css` even when the world uses built-in "default" theme!
  await safeBanner.getByRole("button", { name: "Exit safe mode" }).click();
  await safeBanner.waitFor({ state: "detached" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });
  await page.goto(`${srv.url}/`);
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await page.locator('[data-slot="world-card"]', { hasText: "Evil World" }).click();
  await page.clock.runFor(600);
  await safeBanner.waitFor({ state: "visible" });
  const afterWorldStyleSentinel = await page.evaluate(() => ({
    safe: document.documentElement.dataset.safeMode,
    links: document.head.querySelectorAll("link[data-theme]").length,
    bodyOpacity: getComputedStyle(document.body).opacity,
  }));
  assert.deepEqual(afterWorldStyleSentinel, { safe: "1", links: 0, bodyOpacity: "1" });

  assert.deepEqual(await getCsp(), []);
  assertNoErrors();
});

test("Settings dirty close/tab guards, SecretInput visibility toggle, DataTab restore confirm, and GameSettingsSheet SSE + plugin toggle stability", async (t) => {
  const srv = await startCustomServer(t);
  const { page, getCsp, assertNoErrors } = await openReactApp(t, { browser, url: srv.url, viewport: VIEWPORTS.desktop });

  // 1. Settings -> Models: SecretInput show/hide toggle + dirty tab-switch & close ConfirmDialog guards.
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Models" }).click();

  const keyInput = dialog.getByLabel("API key");
  await keyInput.fill("sk-demo-secret-123");
  assert.equal(await keyInput.getAttribute("type"), "password");
  await dialog.getByRole("button", { name: "Show value" }).click();
  assert.equal(await keyInput.getAttribute("type"), "text");
  await dialog.getByRole("button", { name: "Hide value" }).click();
  assert.equal(await keyInput.getAttribute("type"), "password");

  // ActionBar displays Unsaved changes cue.
  await dialog.locator('[data-slot="action-bar-dirty"]').waitFor({ state: "visible" });

  // Attempting to switch tabs while dirty opens ConfirmDialog; Keep editing preserves typed API key.
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Settings" }).click();
  const confirmDlg = page.locator('[data-slot="confirm-dialog"]');
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Keep editing" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await keyInput.inputValue(), "sk-demo-secret-123");

  // Closing while dirty prompts ConfirmDialog; Discard changes closes cleanly.
  await dialog.getByRole("button", { name: "Close" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Discard changes" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  await dialog.waitFor({ state: "detached" });

  // 2. DataTab Restore backup requires ConfirmDialog (Cancel preserves state; Confirm restores).
  await page.locator('[data-slot="desktop-rail"] [data-slot="settings-trigger"]').click();
  await dialog.waitFor({ state: "visible" });
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Data" }).click();
  await dialog.getByRole("button", { name: "Back up now" }).click();
  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Settings" }).click();
  await dialog.getByRole("combobox", { name: "Reading width" }).click();
  await page.getByRole("option", { name: "Wide" }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem("readingWidth")), "wide");

  await dialog.locator('nav[role="tablist"]').getByRole("tab", { name: "Data" }).click();
  await dialog.getByRole("button", { name: "Restore backup" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Cancel" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("readingWidth")), "wide");

  await dialog.getByRole("button", { name: "Restore backup" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Confirm" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => localStorage.getItem("readingWidth")), null);
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });

  // 3. GameSettingsSheet: stays open after plugin toggle, survives background SSE views.seen tick, and prompts on dirty close!
  const game = (await (await fetch(`${srv.url}/games`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en", gameplay: "story" }),
  })).json()) as { id: string };
  await page.goto(`${srv.url}/#/${encodeURIComponent(game.id)}`);
  await page.waitForFunction(() => document.documentElement.dataset.state === "idle");

  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: "Plugins" }).click();
  const sheet = page.locator('[data-slot="sheet-content"]');
  await sheet.waitFor({ state: "visible" });

  // Edit Passage length -> trigger a background turn advancing views.seen -> draft MUST NOT be wiped!
  await sheet.getByRole("combobox", { name: "Passage length" }).click();
  await page.getByRole("option", { name: "Long" }).click();
  await sheet.locator('[data-slot="action-bar-dirty"]').waitFor({ state: "visible" });

  const bgRes = await fetch(`${srv.url}/games/${encodeURIComponent(game.id)}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "main@1/respond", input: { text: "Background tick" }, request: "bg-sse-tick" }),
  });
  assert.equal(bgRes.status, 200);
  await page.waitForTimeout(250);
  assert.equal(await sheet.getByRole("combobox", { name: "Passage length" }).textContent(), "Long", "background SSE views.seen tick must not wipe dirty SchemaForm edits");

  // Toggle a plugin switch -> Sheet MUST remain open!
  const journalSwitch = sheet.locator("#game-plugin-official\\.journal");
  const wasChecked = await journalSwitch.getAttribute("aria-checked");
  await journalSwitch.click();
  await page.waitForFunction(
    ([sel, prev]) => document.querySelector(sel!)?.getAttribute("aria-checked") !== prev,
    ["#game-plugin-official\\.journal", wasChecked] as const,
  );
  assert.equal(await sheet.isVisible(), true, "toggling a plugin must keep GameSettingsSheet open");
  assert.equal(await sheet.getByRole("combobox", { name: "Passage length" }).textContent(), "Long", "plugin toggle must preserve dirty SchemaForm draft");

  // Attempting to close dirty sheet shows ConfirmDialog -> Keep editing -> Discard changes.
  await sheet.getByRole("button", { name: "Close" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Keep editing" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  assert.equal(await sheet.isVisible(), true);

  await sheet.getByRole("button", { name: "Close" }).click();
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Discard changes" }).click();
  await confirmDlg.waitFor({ state: "detached" });
  await sheet.waitFor({ state: "detached" });

  assert.deepEqual(await getCsp(), []);
  assertNoErrors();
});
