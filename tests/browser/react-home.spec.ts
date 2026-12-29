import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser } from "playwright";
import { createProgram, loadWorld } from "../../cli/program.ts";
import { mistHarbourFolder } from "../fixtures.ts";
import {
  BROWSER_CONCURRENCY,
  VIEWPORTS,
  assertAllImagesLoaded,
  assertNoOverflow,
  launchBrowser,
  openApp,
  selectRadixOption,
  startServer,
} from "./harness.ts";

describe("react-home", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("React Home: 4 official worlds, 2-click start, Getting Ready, removed-world save, V1 notice, light mode & 0 CSP violations", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-react-home-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gamesDb = join(dir, "games.db");
  const prog = await createProgram({ games: gamesDb, models: join(dir, "none.json") });
  const { start } = await loadWorld(mistHarbourFolder, "en");
  const seeded = await prog.kernel.create({ id: "mist-harbour-old1", ...start, first: undefined });
  await seeded.resume();
  // Also seed a world-less save (world: null) to verify it NEVER falsely attaches to Mistport's "Continue latest".
  const orphan = await prog.kernel.create({ id: "orphan-manual-1", main: "official.narrator", plugins: ["official.narrator"] });
  await orphan.resume();
  await prog.close();

  const server = await startServer(t, { args: ["--games", gamesDb] });
  const app = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  const { page } = app;

  // Verify React shell + nonce CSP meta + 4 official worlds with loaded cover art (and zero public-deployment notice in private mode).
  assert.equal(await page.locator('[data-slot="public-notice"]').count(), 0, "private mode must never show public deployment notice");
  const hasNonce = await page.evaluate(() => Boolean(document.querySelector('meta[name="csp-nonce"]')?.getAttribute("content")));
  assert.equal(hasNonce, true, "CSP nonce meta must be injected");
  const worldButtons = page.locator('[data-slot="world-selector"] button[data-world-id]');
  assert.equal(await worldButtons.count(), 4);
  const worldIds = (await worldButtons.evaluateAll((els) => els.map((e) => e.getAttribute("data-world-id")))).sort();
  assert.deepEqual(worldIds, ["haruka-academy", "lantern-barrow", "last-train", "mistport"]);
  // WorldSelector uses aria-pressed only (no duplicate aria-current).
  assert.equal(await worldButtons.first().getAttribute("aria-current"), null);

  assert.equal(await worldButtons.locator("img").count(), 4);
  await assertAllImagesLoaded(page, "react-home 4 official world covers");
  const loadedCovers = await worldButtons.locator("img").evaluateAll((imgs) =>
    imgs.every((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0),
  );
  assert.equal(loadedCovers, true, "all 4 official world covers must load cleanly");

  // Null-world & removed-world saves stay visible in SavesSection, but Mistport hero MUST still show "Begin" (not "Continue latest")!
  await page.locator('[data-slot="world-selector"] button[data-world-id="mistport"]').click();
  assert.equal(await page.locator('[data-slot="home-hero"]').getByRole("button", { name: "Continue latest" }).count(), 0, "null-world save must not hijack Continue latest");
  await page.locator('[data-slot="home-hero"]').getByRole("button", { name: "Begin" }).waitFor({ state: "visible" });
  await page.locator('[data-slot="saves-list"] [data-slot="save-row"][data-game-id="orphan-manual-1"]').waitFor({ state: "visible" });

  // Getting Ready stays collapsed by default, opens cleanly, sets gameplay pack, supports WAI-ARIA radio arrow keys, and updates pack select to "Customized" on manual override!
  const readyTrigger = page.locator('[data-slot="getting-ready"] button').first();
  assert.equal(await readyTrigger.getAttribute("aria-expanded"), "false");
  await readyTrigger.click();
  assert.equal(await readyTrigger.getAttribute("aria-expanded"), "true");
  await page.locator("#getting-ready-pack").click();
  await page.getByRole("option", { name: "Stage & Romance" }).click();
  await page.locator('[data-slot="getting-ready"]').getByText("Customized").waitFor({ state: "visible" });
  // Roving radio keyboard navigation in Narrator radiogroup moves focus & selection and flips pack select to "Customized" (not "Default for this world")!
  const narratorGroup = page.locator('[data-slot="getting-ready"] [role="radiogroup"]').first();
  const checkedNarrator = narratorGroup.locator('[role="radio"][aria-checked="true"]');
  assert.equal(await checkedNarrator.getAttribute("tabindex"), "0");
  const beforeNarrator = (await checkedNarrator.textContent())?.trim();
  await page.locator("#getting-ready-pack:focus").waitFor();
  await page.keyboard.press("Tab");
  await page.keyboard.press("ArrowRight");
  const afterNarrator = (await checkedNarrator.textContent())?.trim();
  assert.notEqual(afterNarrator, beforeNarrator, "ArrowRight must move radio selection in GettingReady");
  assert.ok(await checkedNarrator.evaluate((el) => el === document.activeElement));
  assert.equal(await page.locator("#getting-ready-pack").textContent(), "Customized", "manual plugin override must show Customized in pack select");
  // Restore Stage & Romance pack, then re-click already-selected Mistport card: customization must NOT be silently dropped!
  await page.locator("#getting-ready-pack").click();
  await page.getByRole("option", { name: "Stage & Romance" }).click();
  await page.locator('[data-slot="world-selector"] button[data-world-id="mistport"]').click();
  await page.locator('[data-slot="getting-ready"]').getByText("Customized").waitFor({ state: "visible" });
  // Switching to a different world DOES reset customization cleanly, and switching back starts from default.
  await page.locator('[data-slot="world-selector"] button[data-world-id="lantern-barrow"]').click();
  assert.equal(await page.locator('[data-slot="getting-ready"]').getByText("Customized").count(), 0);
  await page.locator('[data-slot="world-selector"] button[data-world-id="mistport"]').click();
  await readyTrigger.click();
  await page.locator("#getting-ready-pack").click();
  await page.getByRole("option", { name: "Stage & Romance" }).click();
  await page.locator('[data-slot="getting-ready"]').getByText("Customized").waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Reset to world default" }).click();
  assert.equal(await page.locator('[data-slot="getting-ready"]').getByText("Customized").count(), 0);
  await readyTrigger.click();
  assert.equal(await readyTrigger.getAttribute("aria-expanded"), "false");

  // Removed-world save (mist-harbour-old1) is visible, downloadable, and deletable via ConfirmDialog (not window.confirm).
  const oldSaveCard = page.locator('[data-slot="saves-list"] [data-game-id="mist-harbour-old1"]');
  await oldSaveCard.waitFor({ state: "visible" });
  assert.equal(await oldSaveCard.locator('a[download="mist-harbour-old1.json"]').count(), 1);

  // V1 save upload triggers localized v1_save Alert cleanly without creating a game.
  const v1File = join(dir, "v1-export.json");
  await writeFile(v1File, JSON.stringify({ format: "covel-player-archive", session: { id: "s1", worldId: "haruka" }, messages: [] }));
  await page.locator('[data-slot="home-view"] input[type="file"]').setInputFiles(v1File);
  await page.locator('[data-slot="restore-error"]').getByText(/Covel V1/).waitFor({ state: "visible" });

  // Delete removed-world save through Tier 3 ConfirmDialog and verify removal + Toast.
  let nativeDialogFired = false;
  page.on("dialog", () => { nativeDialogFired = true; });
  await oldSaveCard.getByRole("button", { name: "Delete" }).click();
  const confirmDlg = page.getByRole("alertdialog");
  await confirmDlg.waitFor({ state: "visible" });
  await confirmDlg.getByRole("button", { name: "Delete" }).click();
  await oldSaveCard.waitFor({ state: "detached" });
  assert.equal(nativeDialogFired, false, "must never call window.confirm()");

  // 2-click start with Stage & Romance after re-clicking active Mistport card -> POST /games MUST include customized main & plugins!
  await page.locator('[data-slot="world-selector"] button[data-world-id="mistport"]').click();
  await readyTrigger.click();
  await page.locator("#getting-ready-pack").click();
  await page.getByRole("option", { name: "Stage & Romance" }).click();
  await page.locator('[data-slot="world-selector"] button[data-world-id="mistport"]').click();
  const [createGameReq] = await Promise.all([
    page.waitForRequest((req) => req.url().endsWith("/games") && req.method() === "POST"),
    page.locator('[data-slot="home-hero"]').getByRole("button", { name: "Begin" }).click(),
  ]);
  const createPayload = createGameReq.postDataJSON() as { world: string; main?: string; plugins?: string[] };
  assert.equal(createPayload.world, "mistport");
  assert.equal(createPayload.main, "official.narrator-dialogue", "re-clicking active world must not strip customized gameplay pack");
  assert.ok(createPayload.plugins?.includes("official.scene"), "Stage & Romance plugins must be sent in POST /games");
  await page.waitForFunction(() => location.hash.startsWith("#/mistport-"));
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"][data-ui="react"]').waitFor({ state: "visible" });
  await page.locator('[data-slot="home-hero"]').getByRole("button", { name: "Continue latest" }).waitFor({ state: "visible" });

  // Multi-world save delete stability: create a second save in lantern-barrow, reload Home (auto-selects lantern-barrow + lantern-chronicle),
  // then delete that newest save WITHOUT clicking a world card — Home must stay on lantern-barrow and keep its theme (no world/theme jump!).
  await page.locator('[data-slot="world-selector"] button[data-world-id="lantern-barrow"]').click();
  await page.locator('[data-slot="home-hero"]').getByRole("button", { name: "Begin" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/lantern-barrow-"));
  await page.goto(server.url, { waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"][data-ui="react"]').waitFor({ state: "visible" });
  await page.locator('[data-slot="home-hero"] h1', { hasText: /Lantern Barrow/ }).waitFor({ state: "visible" });
  const beforeTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  const newestLbSave = page.locator('[data-slot="saves-list"] [data-slot="save-row"]').first();
  await newestLbSave.getByRole("button", { name: "Delete" }).click();
  const lbConfirm = page.getByRole("alertdialog");
  await lbConfirm.waitFor({ state: "visible" });
  await lbConfirm.getByRole("button", { name: "Delete" }).click();
  await lbConfirm.waitFor({ state: "detached" });
  await page.locator('[data-slot="home-hero"] h1', { hasText: /Lantern Barrow/ }).waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), beforeTheme, "deleting newest save on Home must not jump to another world or change theme");

  // Dark <-> Light mode toggle works cleanly with zero overflow.
  const initialMode = await page.evaluate(() => document.documentElement.dataset.mode);
  const toggleName = initialMode === "dark" ? "Light mode" : "Dark mode";
  await page.locator('[data-slot="desktop-rail"]').getByRole("button", { name: toggleName }).click();
  assert.notEqual(await page.evaluate(() => document.documentElement.dataset.mode), initialMode);
  await assertNoOverflow(page, "react home desktop toggled mode");
  await app.assertClean();
});

test("React Home: AI World Author (Create/Revise/Translate) and World Editor (Check, 409 conflict recovery, Save)", async (t) => {
  const server = await startServer(t);
  const app = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  const { page } = app;

  // Built-in world hides Edit/Revise/Translate buttons, and offers Remix in Studio.
  await page.locator('[data-slot="world-selector"] button[data-world-id="mistport"]').click();
  assert.equal(await page.getByRole("button", { name: "Edit world" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Revise world" }).count(), 0);
  await page.getByRole("button", { name: "Remix in Studio" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/studio/"));
  await page.locator(".game aside").getByRole("tab", { name: "Relations" }).waitFor({ state: "visible" });
  await page.locator(".game aside").getByRole("tab", { name: "Relations" }).click();
  await page.locator('[data-slot="relations-graph"] svg.rel-graph').waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Save to library" }).click();
  await page.getByText(/World pack saved/).waitFor({ state: "visible" });
  await page.locator(".back-link").click();
  await page.locator('[data-slot="world-selector"] button[data-world-id="mistport-custom"]').waitFor({ state: "visible" });

  // Theme Studio: sandboxed iframe preview loads cleanly with 0 CSP/console errors, toggles mode, and saves to library.
  await page.getByRole("button", { name: "New in Studio" }).click();
  await page.getByRole("menuitem", { name: "New theme pack" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/studio/"));
  const themeFrame = page.locator('iframe[data-slot="studio-theme-preview"]');
  await themeFrame.waitFor({ state: "visible" });
  assert.equal(await themeFrame.getAttribute("sandbox"), "", "Theme preview iframe must enforce strict empty sandbox");
  await page.getByRole("button", { name: "Save to library" }).click();
  await page.getByText(/Theme pack saved/).waitFor({ state: "visible" });
  await page.locator(".back-link").click();
  await page.locator('[data-slot="home-view"][data-ui="react"]').waitFor({ state: "visible" });

  // Plugin Studio: static check + explicit QuickJS dry-run + Save -> Permissions handoff (never auto-consented).
  await page.getByRole("button", { name: "New in Studio" }).click();
  await page.getByRole("menuitem", { name: "New plugin pack" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/studio/"));
  await page.locator(".game aside").getByRole("button", { name: /Confirm & dry-run/ }).click();
  await page.getByText(/QuickJS dry-run passed/).waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Save to library" }).click();
  await page.getByText(/without granting execution rights/).waitFor({ state: "visible" });
  await page.locator(".composer-dock").getByRole("button", { name: "Permissions" }).click();
  const permDialog = page.getByRole("dialog");
  await permDialog.waitFor({ state: "visible" });
  await permDialog.getByText("custom.custom-plugin").waitFor({ state: "visible" });
  await permDialog.getByText("Untrusted").first().waitFor({ state: "visible" });
  await permDialog.getByRole("button", { name: "Close" }).click();
  await permDialog.waitFor({ state: "detached" });
  await page.locator(".back-link").click();
  await page.locator('[data-slot="home-view"][data-ui="react"]').waitFor({ state: "visible" });

  // Create pure-data world via WorldAuthorDialog.
  await page.getByRole("button", { name: "Create world" }).click();
  const createDlg = page.getByRole("dialog");
  await createDlg.waitFor({ state: "visible" });
  await createDlg.locator("#author-prompt").fill("A brass observatory hanging above a canyon of clouds.");
  await createDlg.locator("#author-slug").fill("cloud-lens");
  await createDlg.getByRole("button", { name: "Apply" }).click();
  await createDlg.waitFor({ state: "detached" });

  // Newly created world is selected and editable.
  await page.locator('[data-slot="home-hero"] h1', { hasText: "A brass observatory" }).waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Edit world" }).waitFor({ state: "visible" });

  // Editable English-only world viewed in zh shows mismatch alert + Translate button that pre-selects zh.
  const zhApp = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "zh-CN" });
  await zhApp.page.locator('[data-slot="world-selector"] button[data-world-id="cloud-lens"]').click();
  const mismatchAlert = zhApp.page.locator('[data-slot="home-hero-body"] [data-slot="alert"]');
  await mismatchAlert.waitFor({ state: "visible" });
  await mismatchAlert.getByRole("button", { name: "\u7ffb\u8bd1\u4e16\u754c" }).click();
  const zhAuthorDlg = zhApp.page.locator('[data-slot="world-author"]');
  await zhAuthorDlg.waitFor({ state: "visible" });
  assert.match((await zhAuthorDlg.locator("#author-language").textContent()) ?? "", /\(zh\)/);
  await zhAuthorDlg.getByRole("button", { name: "\u53d6\u6d88" }).click();
  await zhAuthorDlg.waitFor({ state: "detached" });
  await zhApp.assertClean();
  await zhApp.page.close();

  // Open World Editor, edit title/summary and a plugin SchemaForm field, verify edits survive tab toggles, run Check (0 problems).
  await page.getByRole("button", { name: "Edit world" }).click();
  const editorDlg = page.locator('[data-slot="world-editor-dialog"]');
  await editorDlg.waitFor({ state: "visible" });
  await editorDlg.locator("#editor-title").fill("Cloud Lens Revised");
  await editorDlg.locator("#editor-summary").fill("Edited cleanly in React World Editor.");
  await editorDlg.getByRole("tab", { name: /Plugin settings/ }).click();
  const worldField = editorDlg.locator('[data-plugin="official.narrator"] textarea').first();
  await worldField.waitFor({ state: "visible" });
  const origPluginVal = await worldField.inputValue();
  const draftPluginVal = `${origPluginVal} [tab-check]`.trim();
  await worldField.fill(draftPluginVal);
  await editorDlg.getByRole("tab", { name: "World" }).click();
  await editorDlg.getByRole("tab", { name: /Plugin settings/ }).click();
  assert.equal(await worldField.inputValue(), draftPluginVal, "SchemaForm draft must persist across editor tab toggles");
  await editorDlg.getByRole("tab", { name: "World" }).click();
  await editorDlg.getByRole("button", { name: "Check" }).click();
  await editorDlg.locator('[data-slot="editor-status"]').getByText(/0 problems/i).waitFor({ state: "visible" });

  // Simulate concurrent disk change to trigger 409 optimistic-concurrency conflict.
  // Reloading a dirty draft MUST ask confirmation; cancelling preserves every unsaved edit!
  const worldJsonPath = join(server.packsDir, "cloud-lens", "world.json");
  const raw = JSON.parse(await readFile(worldJsonPath, "utf8")) as Record<string, unknown>;
  raw.summary = { en: "Concurrent external edit." };
  await writeFile(worldJsonPath, JSON.stringify(raw, null, 2));

  await editorDlg.getByRole("button", { name: "Save" }).click();
  const reloadBtn = editorDlg.locator('[data-slot="editor-status"]').getByRole("button", { name: "Reload" });
  await reloadBtn.waitFor({ state: "visible" });
  await reloadBtn.click();
  const confirmReload = page.locator('[data-slot="confirm-dialog"]');
  await confirmReload.waitFor({ state: "visible" });
  await confirmReload.getByRole("button", { name: "Cancel" }).click();
  await confirmReload.waitFor({ state: "detached" });
  assert.equal(await editorDlg.locator("#editor-title").inputValue(), "Cloud Lens Revised", "cancelling 409 reload must keep title draft");
  assert.equal(await editorDlg.locator("#editor-summary").inputValue(), "Edited cleanly in React World Editor.", "cancelling 409 reload must keep summary draft");
  await editorDlg.getByRole("tab", { name: /Plugin settings/ }).click();
  assert.equal(await worldField.inputValue(), draftPluginVal, "cancelling 409 reload must keep plugin SchemaForm draft");

  // Explicitly confirm reload -> disk changes replace draft cleanly.
  await reloadBtn.click();
  await confirmReload.waitFor({ state: "visible" });
  await confirmReload.getByRole("button", { name: "Reload" }).click();
  await confirmReload.waitFor({ state: "detached" });
  await editorDlg.getByRole("tab", { name: "World" }).click();
  await page.waitForFunction(
    () => (document.querySelector("#editor-summary") as HTMLTextAreaElement | null)?.value === "Concurrent external edit.",
  );

  // Save BOTH title and modified plugin world value cleanly -> reopen editor and verify plugin value actually persisted!
  const persistedPluginWorld = "A sunlit brass observatory suspended over silver cloud banks.";
  await editorDlg.locator("#editor-title").fill("Cloud Lens Final");
  await editorDlg.getByRole("tab", { name: /Plugin settings/ }).click();
  await worldField.fill(persistedPluginWorld);
  await editorDlg.getByRole("button", { name: "Save" }).click();
  await editorDlg.waitFor({ state: "detached" });
  await page.locator('[data-slot="home-hero"] h1', { hasText: "Cloud Lens Final" }).waitFor({ state: "visible" });

  await page.getByRole("button", { name: "Edit world" }).click();
  await editorDlg.waitFor({ state: "visible" });
  await editorDlg.getByRole("tab", { name: /Plugin settings/ }).click();
  assert.equal(await worldField.inputValue(), persistedPluginWorld, "reopened World Editor must display saved plugin value");

  // Dirty close guard + auto-reveal validation error + clean close:
  await editorDlg.getByRole("tab", { name: "World" }).click();
  await editorDlg.locator("#editor-title").fill("");
  await editorDlg.getByRole("tab", { name: /Plugin settings/ }).click();
  await editorDlg.getByRole("button", { name: "Check" }).click();
  // Auto-reveal switches back to World tab and focuses #editor-title on empty title validation error!
  await editorDlg.locator("#editor-title").waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => document.activeElement?.id), "editor-title", "validation error must auto-reveal and focus failing field");
  await editorDlg.locator("#editor-title").fill("Unsaved Draft Title");
  await editorDlg.locator('[data-slot="action-bar-dirty"]').waitFor({ state: "visible" });
  await editorDlg.getByRole("button", { name: "Cancel" }).click();
  const confirmDiscard = page.locator('[data-slot="confirm-dialog"]');
  await confirmDiscard.waitFor({ state: "visible" });
  await confirmDiscard.getByRole("button", { name: "Keep editing" }).click();
  await confirmDiscard.waitFor({ state: "detached" });
  assert.equal(await editorDlg.locator("#editor-title").inputValue(), "Unsaved Draft Title", "Keep editing must preserve unsaved title");
  await editorDlg.getByRole("button", { name: "Cancel" }).click();
  await confirmDiscard.waitFor({ state: "visible" });
  await confirmDiscard.getByRole("button", { name: "Discard changes" }).click();
  await confirmDiscard.waitFor({ state: "detached" });
  await editorDlg.waitFor({ state: "detached" });

  // Translate world -> clearing optional English `world` string must submit "" and preserve Chinese file ref!
  await page.getByRole("button", { name: "Translate world" }).click();
  const transDlg = page.getByRole("dialog");
  await transDlg.waitFor({ state: "visible" });
  await transDlg.getByRole("button", { name: "Apply" }).click();
  await transDlg.waitFor({ state: "detached" });

  await page.getByRole("button", { name: "Edit world" }).click();
  await editorDlg.waitFor({ state: "visible" });
  const langControl = editorDlg.locator("#editor-lang");
  await langControl.waitFor({ state: "visible" });
  // Read original non-empty Chinese world text first via SegmentedControl (clean draft switches without discard prompt).
  await langControl.getByRole("radio", { name: /^zh/ }).click();
  await editorDlg.getByRole("tab", { name: /Plugin settings/ }).click();
  const zhWorldBefore = await worldField.inputValue();
  assert.ok(zhWorldBefore.trim().length > 0, "translated world must have non-empty Chinese world text");

  // Switch back to English, clear optional `world` field to "", Check + Save, and confirm Chinese file ref survives intact!
  await langControl.getByRole("radio", { name: "en", exact: true }).click();
  await editorDlg.getByRole("tab", { name: /Plugin settings/ }).click();
  await worldField.fill("");
  const [checkReq] = await Promise.all([
    page.waitForRequest((req) => req.url().includes("/worlds/editor/cloud-lens/check") && req.method() === "POST"),
    editorDlg.getByRole("button", { name: "Check" }).click(),
  ]);
  const checkPayload = checkReq.postDataJSON() as { settings?: Record<string, Record<string, unknown>> };
  assert.equal(checkPayload.settings?.["official.narrator"]?.world, "", "clearing existing optional string must emit '' instead of omitting key");
  await editorDlg.locator('[data-slot="editor-status"]').getByText(/0 problems/i).waitFor({ state: "visible" });
  await editorDlg.getByRole("button", { name: "Save" }).click();
  await editorDlg.waitFor({ state: "detached" });

  // Reopen World Editor in Chinese -> Chinese world text is completely preserved!
  await page.getByRole("button", { name: "Edit world" }).click();
  await editorDlg.waitFor({ state: "visible" });
  await langControl.getByRole("radio", { name: /^zh/ }).click();
  await editorDlg.getByRole("tab", { name: /Plugin settings/ }).click();
  assert.equal(await worldField.inputValue(), zhWorldBefore, "clearing English world field must preserve Chinese world file ref");

  // Track editor GET count during slow save + onSaved() /start refresh: /start refresh MUST NOT trigger a redundant editor reload!
  let editorGetCount = 0;
  const onEditorReq = (req: { url: () => string; method: () => string }) => {
    if (req.method() === "GET" && req.url().includes("/worlds/editor/cloud-lens")) editorGetCount++;
  };
  page.on("request", onEditorReq);

  // Slow-save lock regression: entire plugin form stays disabled through BOTH POST /save AND the post-save onSaved() /start refresh!
  let releaseSave!: () => void;
  const saveGate = new Promise<void>((r) => { releaseSave = r; });
  let onSaveHeld!: () => void;
  const saveHeld = new Promise<void>((r) => { onSaveHeld = r; });
  let releaseStart!: () => void;
  const startGate = new Promise<void>((r) => { releaseStart = r; });
  let onStartHeld!: () => void;
  const startHeld = new Promise<void>((r) => { onStartHeld = r; });
  let holdNextStart = false;

  await page.route("**/worlds/editor/cloud-lens/save*", async (route) => {
    const resp = await route.fetch();
    const body = await resp.text();
    holdNextStart = true;
    onSaveHeld();
    await saveGate;
    await route.fulfill({ response: resp, body });
  }, { times: 1 });
  await page.route("**/start*", async (route) => {
    if (!holdNextStart) {
      await route.continue();
      return;
    }
    holdNextStart = false;
    onStartHeld();
    await startGate;
    await route.continue();
  });

  await editorDlg.getByRole("button", { name: "Save" }).click();
  await saveHeld;
  assert.equal(await worldField.isDisabled(), true, "plugin SchemaForm textarea must be locked while POST /save is in flight");
  assert.equal(await editorDlg.getByRole("button", { name: "Cancel" }).isDisabled(), true, "Cancel must be disabled during save");

  releaseSave();
  await startHeld;
  await page.waitForTimeout(80);
  assert.equal(await editorDlg.isVisible(), true, "editor dialog must remain open while onSaved() refresh is pending");
  assert.equal(await worldField.isDisabled(), true, "plugin SchemaForm textarea must remain locked during onSaved() /start refresh");

  releaseStart();
  await editorDlg.waitFor({ state: "detached" });
  page.off("request", onEditorReq);
  assert.equal(editorGetCount, 0, "background /start refresh must not re-fetch WorldEditor and wipe edits");
  await page.unroute("**/start*");

  // WorldAuthor dirty close guard: typing a prompt and clicking Cancel asks confirmation; Keep editing preserves prompt.
  await page.getByRole("button", { name: "Create world" }).click();
  const authorDlg = page.locator('[data-slot="world-author"]');
  await authorDlg.waitFor({ state: "visible" });
  await authorDlg.locator("#author-prompt").fill("Draft harbor prompt");
  await authorDlg.getByRole("button", { name: "Cancel" }).click();
  await confirmDiscard.waitFor({ state: "visible" });
  await confirmDiscard.getByRole("button", { name: "Keep editing" }).click();
  await confirmDiscard.waitFor({ state: "detached" });
  assert.equal(await authorDlg.locator("#author-prompt").inputValue(), "Draft harbor prompt");
  await authorDlg.getByRole("button", { name: "Cancel" }).click();
  await confirmDiscard.waitFor({ state: "visible" });
  await confirmDiscard.getByRole("button", { name: "Discard changes" }).click();
  await authorDlg.waitFor({ state: "detached" });

  // WorldAuthor book attachment: parses local Markdown, auto-switches detected language, allows promptless Create, and supports opening in Studio.
  await page.getByRole("button", { name: "Create world" }).click();
  await authorDlg.waitFor({ state: "visible" });
  await authorDlg.locator('input[type="file"]').setInputFiles({
    name: "lantern-book.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("---\ntitle: Lantern Book\nauthor: Lin\nlang: zh\n---\n# \u7b2c\u4e00\u7ae0 \u96fe\u6e2f\n\u949f\u58f0\u5728\u6d77\u96fe\u4e2d\u54cd\u8d77\u3002\n## \u7b2c\u4e8c\u7ae0 \u706f\u5854\n\u5b88\u5854\u4eba\u70b9\u4eae\u63d0\u706f\u3002"),
  });
  await authorDlg.getByText("Lantern Book").waitFor({ state: "visible" });
  assert.match((await authorDlg.locator("#author-language").textContent()) ?? "", /\(zh\)/);
  await authorDlg.getByRole("button", { name: "Design in Studio" }).waitFor({ state: "visible" });
  await authorDlg.locator("#author-slug").fill("lantern-book-world");
  await authorDlg.getByRole("button", { name: "Apply" }).click();
  await authorDlg.waitFor({ state: "detached" });
  await page.locator('[data-slot="home-hero"] h1', { hasText: "Lantern Book" }).waitFor({ state: "visible" });

  // Book -> Pack Studio Visual Design Workbench (Book drawer, Visual theme sandbox preview + Apply, Files direct editor, Save & Play loop).
  await page.getByRole("button", { name: "Create world" }).click();
  await authorDlg.waitFor({ state: "visible" });
  await authorDlg.locator('input[type="file"]').setInputFiles({
    name: "snow-temple.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Snow Temple\n\nAuthor: Shi\n\n## Chapter 1 Temple Snow\nWind howls over the straw yard.\n\n## Chapter 2 Fire in the Night\nFlames rise behind the mountain shrine.\n"),
  });
  await authorDlg.getByText("Snow Temple").waitFor({ state: "visible" });
  await authorDlg.getByText("Shi").waitFor({ state: "visible" });
  await authorDlg.locator("#author-slug").fill("snow-temple-studio");
  await authorDlg.getByRole("button", { name: "Design in Studio" }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/studio/"));

  const workbench = page.locator('[data-slot="studio-world-workbench"]');
  await workbench.waitFor({ state: "visible" });
  const worldPreviewFrame = workbench.locator('iframe[data-slot="studio-world-preview"]');
  await worldPreviewFrame.waitFor({ state: "visible" });
  assert.equal(await worldPreviewFrame.getAttribute("sandbox"), "", "World preview iframe must enforce strict empty sandbox");

  // Book tab: read Chapter 2 excerpt and prefill composer with director prompt (never auto-sends).
  await workbench.getByRole("tab", { name: "Book" }).click();
  const bookDrawer = workbench.locator('[data-slot="studio-book-drawer"]');
  await bookDrawer.getByText("Wind howls over the straw yard.").waitFor({ state: "visible" });
  await selectRadixOption(page, bookDrawer.getByRole("combobox"), "2. Chapter 2 Fire in the Night");
  await bookDrawer.getByText("Flames rise behind the mountain shrine.").waitFor({ state: "visible" });
  await bookDrawer.getByRole("button", { name: "Use as opening" }).click();
  assert.match(await page.locator('[data-slot="composer-input"]').inputValue(), /Chapter 2/);

  // Visual tab: test SchemaForm Reset sync, then switch to Lantern Chronicle + Light mode and apply cleanly to world.json.
  await workbench.getByRole("tab", { name: "Visual" }).click();
  const visualPanel = workbench.locator('[data-slot="studio-visual-panel"]');
  const accentCombo = visualPanel.locator('[data-slot="schema-form"]').getByRole("combobox").first();
  await selectRadixOption(page, accentCombo, "Ocean");
  await visualPanel.getByRole("button", { name: "Reset" }).click();
  assert.match((await accentCombo.textContent()) ?? "", /Violet/, "Visual Reset must resync SchemaForm internal controls");
  await selectRadixOption(page, visualPanel.getByRole("combobox").first(), "Lantern Chronicle");
  await visualPanel.getByRole("radio", { name: "Light mode" }).click();
  await visualPanel.getByRole("button", { name: "Apply to draft" }).click();
  await visualPanel.getByText("Theme applied to world.json").waitFor({ state: "visible" });

  // Files tab: verify persisted world.json theme, no false stale on Book->Files, draft survives outer tab switch & collapse, and error never binds wrong file.
  await workbench.getByRole("tab", { name: "Files" }).click();
  const fileEditor = workbench.locator('[data-slot="studio-file-editor"]');
  const fileArea = fileEditor.locator("textarea");
  const waitFileText = (needle: string) => page.waitForFunction(
    (s) => Boolean((document.querySelector('[data-slot="studio-file-editor"] textarea') as HTMLTextAreaElement | null)?.value.includes(s)),
    needle,
  );
  await waitFileText('"lantern-chronicle"');
  await selectRadixOption(page, fileEditor.getByRole("combobox"), /^world\.en\.md/);
  await waitFileText("Snow Temple");
  const origWorldMd = await fileArea.inputValue();
  const editedWorldMd = `${origWorldMd}\nSnow falls heavier around the temple gate.\n`;
  await fileArea.fill(editedWorldMd);
  await workbench.getByRole("tab", { name: "Book" }).click();
  await workbench.getByRole("tab", { name: "Files" }).click();
  assert.equal(await fileEditor.getByText(/changed on the server/i).count(), 0, "tab switch must not trigger false stale warning");
  await page.locator(".game aside").getByRole("tab", { name: "Narrator" }).click();
  await page.locator(".game aside").getByRole("tab", { name: "Pack Studio" }).click();
  assert.equal(await fileArea.inputValue(), editedWorldMd, "unsaved Files draft must survive outer SidePanel tab switch");

  // Concurrent external edit triggers stale warning, disables Apply (never overwrites remote change), and Reload brings latest text cleanly.
  const studioId = decodeURIComponent(new URL(page.url()).hash.replace("#/studio/", ""));
  await fileArea.fill(`${editedWorldMd}Local unsaved note.\n`);
  const remoteRes = await page.evaluate(async (sid) => {
    const res = await fetch(`/studio/${encodeURIComponent(sid)}/call?language=en`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "studio@1/patchFiles", input: { changes: [{ path: "world.en.md", content: "# Snow Temple\n\nRemote concurrent edit.\n" }] }, request: "remote-conc-1" }),
    });
    return res.ok;
  }, studioId);
  assert.equal(remoteRes, true);
  await fileEditor.getByText(/changed on the server/i).waitFor({ state: "visible" });
  assert.equal(await fileEditor.getByRole("button", { name: "Apply & check" }).isDisabled(), true, "stale draft must block Apply to prevent overwriting newer revision");
  await fileEditor.getByRole("button", { name: "Reload" }).click();
  await waitFileText("Remote concurrent edit.");

  // Read failure when switching files must disable textarea, never show previous file content, and allow retry.
  let failNextRead = true;
  await page.route(`**/studio/${encodeURIComponent(studioId)}/call*`, async (route) => {
    const body = route.request().postDataJSON() as { name?: string; input?: { path?: string } } | null;
    if (failNextRead && body?.name === "studio@1/readFile" && body.input?.path === "world.json") {
      failNextRead = false;
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "unavailable", message: "Read failed", retryable: true } }) });
      return;
    }
    await route.continue();
  });
  await selectRadixOption(page, fileEditor.getByRole("combobox"), /^world\.json/);
  await fileEditor.getByText("Read failed").waitFor({ state: "visible" });
  assert.equal(await fileArea.isDisabled(), true, "failed readFile must keep textarea disabled");
  assert.equal(await fileArea.inputValue(), "", "failed readFile must never display previous file contents");
  await fileEditor.getByRole("button", { name: "Try again" }).click();
  await waitFileText('"lantern-chronicle"');
  assert.equal(await fileArea.isDisabled(), false);
  await page.unroute(`**/studio/${encodeURIComponent(studioId)}/call*`);

  // Reload with delayed initial studio@1/status: Visual controls stay disabled until baseline snapshot arrives.
  let holdInitialStatus = true, releaseInitialStatus!: () => void;
  const initialStatusGate = new Promise<void>((r) => { releaseInitialStatus = r; });
  let initialStatusSeen!: () => void;
  const initialStatusReady = new Promise<void>((r) => { initialStatusSeen = r; });
  await page.route(`**/studio/${encodeURIComponent(studioId)}/call*`, async (route) => {
    const body = route.request().postDataJSON() as { name?: string } | null;
    if (holdInitialStatus && body?.name === "studio@1/status") {
      holdInitialStatus = false;
      initialStatusSeen();
      await initialStatusGate;
    }
    await route.continue();
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await workbench.waitFor({ state: "visible" });
  await initialStatusReady;
  assert.equal(await visualPanel.getByRole("combobox").first().isDisabled(), true, "Visual theme select must stay disabled before first status snapshot");
  assert.equal(await visualPanel.getByRole("button", { name: "Apply to draft" }).isDisabled(), true);
  releaseInitialStatus();
  await page.waitForFunction(() => !(document.querySelector('[data-slot="studio-visual-panel"] [role="combobox"]') as HTMLButtonElement | null)?.disabled);
  await page.unroute(`**/studio/${encodeURIComponent(studioId)}/call*`);

  // Save to library -> Start playing banner appears, hides on subsequent edit, and reappears cleanly after re-saving.
  await workbench.getByRole("tab", { name: "Files" }).click();
  await selectRadixOption(page, fileEditor.getByRole("combobox"), /^world\.en\.md/);
  await waitFileText("Remote concurrent edit.");
  await fileArea.fill(editedWorldMd);
  await fileEditor.getByRole("button", { name: "Apply & check" }).click();
  await fileEditor.getByText("Saved to draft (0 issues)").waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Save to library" }).click();
  const playNowBtn = page.locator(".composer-dock").getByRole("button", { name: "Start playing" });
  await playNowBtn.waitFor({ state: "visible" });
  await fileArea.fill(`${editedWorldMd}Lantern embers glow.\n`);
  await fileEditor.getByRole("button", { name: "Apply & check" }).click();
  await playNowBtn.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Save to library" }).click();
  await playNowBtn.waitFor({ state: "visible" });
  const savedWorldJson = JSON.parse(await readFile(join(server.packsDir, "snow-temple-studio", "world.json"), "utf8")) as { theme?: string };
  assert.equal(savedWorldJson.theme, "lantern-chronicle", "saved world.json must persist theme chosen in Visual workbench");
  assert.match(await readFile(join(server.packsDir, "snow-temple-studio", "world.en.md"), "utf8"), /Lantern embers glow/);
  assert.equal(existsSync(join(server.packsDir, "snow-temple-studio", "book.md")), false, "saved world pack must never export read-only book.md");

  // Unsaved local workbench edit asks confirmation before Start playing navigates away (even when panel is collapsed).
  await fileArea.fill(`${editedWorldMd}Unapplied local draft.\n`);
  await page.locator(".panel-toggle").click();
  await playNowBtn.click();
  await confirmDiscard.waitFor({ state: "visible" });
  await confirmDiscard.getByRole("button", { name: "Keep editing" }).click();
  await confirmDiscard.waitFor({ state: "detached" });
  assert.ok(page.url().includes("#/studio/"), "Keep editing must stay in Studio");
  await playNowBtn.click();
  await confirmDiscard.waitFor({ state: "visible" });
  await confirmDiscard.getByRole("button", { name: "Discard changes" }).click();
  await confirmDiscard.waitFor({ state: "detached" });
  await page.waitForFunction(() => location.hash.startsWith("#/snow-temple-studio"));
  await page.locator('[data-slot="topbar"] h1', { hasText: "Snow Temple" }).waitFor({ state: "visible" });
  // When user chooses Follow the world, the newly saved world's theme applies live.
  await page.evaluate(() => localStorage.setItem("theme", "follow"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "lantern-chronicle");
  await assertNoOverflow(page, "saved studio world live play desktop");

  // Phone 390px zh-CN Studio Workbench smoke: 0px overflow & localized Chinese workbench tabs.
  const zhStudioPhone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await zhStudioPhone.page.locator('[data-slot="world-selector"] button[data-world-id="snow-temple-studio"]').click();
  await zhStudioPhone.page.getByRole("button", { name: "\u5de5\u574a\u5bf9\u8bdd\u7f16\u8f91" }).click();
  await zhStudioPhone.page.waitForFunction(() => location.hash.startsWith("#/studio/"));
  await zhStudioPhone.page.locator(".panel-toggle").click();
  const zhWb = zhStudioPhone.page.locator('[data-slot="studio-world-workbench"]');
  await zhWb.waitFor({ state: "visible" });
  await zhWb.getByRole("tab", { name: "\u89c6\u89c9" }).waitFor({ state: "visible" });
  await zhWb.getByRole("tab", { name: "\u6587\u4ef6" }).waitFor({ state: "visible" });
  await assertNoOverflow(zhStudioPhone.page, "studio world workbench phone zh-CN");
  await zhStudioPhone.assertClean();
  await zhStudioPhone.page.close();

  await app.assertClean();
});

test("React Home: offline WorldAuthor chunk failure keeps Home mounted, shows focus-trapped overlay, and retries cleanly once online", async (t) => {
  const server = await startServer(t);
  const app = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const { page, errors } = app;

  await page.route("**/ui/world-author-*.js", (route) => route.abort("failed"));
  await page.getByRole("button", { name: "Create world" }).click();

  const errorOverlay = page.locator('[data-slot="error-overlay"]');
  await errorOverlay.waitFor({ state: "visible" });
  assert.equal(await page.locator('[data-slot="home-view"][data-ui="react"]').isVisible(), true, "Home must remain mounted behind local dialog ErrorBoundary");

  await page.unroute("**/ui/world-author-*.js");
  errors.length = 0;

  await errorOverlay.getByRole("button", { name: "Reload view" }).click();
  await errorOverlay.waitFor({ state: "detached" });
  const authorDlg = page.getByRole("dialog", { name: "Create world" });
  await authorDlg.waitFor({ state: "visible" });
  await authorDlg.getByRole("button", { name: "Close" }).click();
  await authorDlg.waitFor({ state: "detached" });

  await app.assertClean();
});

test("React Home: public mode hides authoring & shows no-model banner, corrupt models.json shows alert, phone zh-CN & ru-RU 0px overflow", async (t) => {
  // 1. Public mode: authoring hidden, no-model banner shown with Set up models trigger.
  const pubServer = await startServer(t, { args: ["--public", "--allow-model", "default"] });
  const pub = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.desktop });
  assert.equal(await pub.page.getByRole("button", { name: "Create world" }).count(), 0);
  assert.equal(await pub.page.getByRole("button", { name: "New in Studio" }).count(), 0);
  await pub.page.locator('[data-slot="no-model-banner"]').waitFor({ state: "visible" });
  const pubBannerText = await pub.page.locator('[data-slot="no-model-banner"]').innerText();
  assert.ok(pubBannerText.includes("Settings \u2192 Models") && !pubBannerText.includes("README.md"), pubBannerText);
  await pub.page.locator('[data-slot="no-model-banner"]').getByRole("button", { name: "Set up models" }).waitFor({ state: "visible" });
  await pub.assertClean();

  // 2. Corrupt models.json shows destructive Alert on Home.
  const badServer = await startServer(t);
  await writeFile(badServer.modelsPath, "{ broken json");
  const bad = await openApp(t, { browser, server: badServer, viewport: VIEWPORTS.desktop });
  await bad.page.locator('[data-slot="model-config-error"]').waitFor({ state: "visible" });
  await bad.assertClean();

  // 3. Phone 390x844 in zh-CN: 0px overflow on Home + Getting Ready pack selection + localized V1 save notice.
  const zhPhone = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.phone, locale: "zh-CN", allowHttpErrors: true });
  await assertNoOverflow(zhPhone.page, "react home phone zh-CN");
  await zhPhone.page.locator('[data-slot="world-selector"] button', { hasText: "\u96fe\u6e2f\uff1a\u96fe\u9759\u4e4b\u65f6" }).click();
  const zhReady = zhPhone.page.locator('[data-slot="getting-ready"]');
  await zhReady.locator("button").first().click();
  await selectRadixOption(zhPhone.page, zhReady.getByRole("combobox").first(), "\u821e\u53f0\u4e0e\u5267\u60c5");
  await zhReady.locator('[data-slot="badge"]').waitFor({ state: "visible" });
  await assertNoOverflow(zhPhone.page, "react home phone zh-CN getting ready open");
  await zhPhone.page.locator('[data-slot="home-view"] input[type="file"]').setInputFiles({
    name: "v1-zh.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ format: "covel-player-archive", session: { id: "s1", worldId: "haruka" }, messages: [] })),
  });
  await zhPhone.page.locator('[data-slot="restore-error"]').getByText(/Covel V1/).waitFor({ state: "visible" });
  await assertNoOverflow(zhPhone.page, "react home phone zh-CN v1 notice");
  await zhPhone.assertClean();

  // 4. Phone 390x844 in ru-RU: 0px overflow & Russian strings rendered.
  const ruPhone = await openApp(t, { browser, server: pubServer, viewport: VIEWPORTS.phone, locale: "ru-RU" });
  await ruPhone.page.locator('[data-slot="home-hero"]').getByRole("button", { name: "\u041d\u0430\u0447\u0430\u0442\u044c" }).waitFor({ state: "visible" });
  await assertNoOverflow(ruPhone.page, "react home phone ru-RU");
  await ruPhone.assertClean();

  // 5. Fork lineage badge renders cleanly on save rows when forkedFrom metadata is present on /start.
  const forkApp = await openApp(t, { browser, server: badServer, viewport: VIEWPORTS.desktop });
  await forkApp.page.route("**/start*", async (route) => {
    const resp = await route.fetch();
    const data = (await resp.json()) as { games: unknown[] };
    data.games = [
      { id: "mistport-root", world: "mistport", time: "2026-12-25T10:00:00.000Z", title: "Harbor Run" },
      { id: "mistport-fork", world: "mistport", time: "2026-12-25T11:00:00.000Z", forkedFrom: { game: "mistport-root", step: 4 } },
    ];
    await route.fulfill({ response: resp, body: JSON.stringify(data) });
  });
  await forkApp.page.reload({ waitUntil: "domcontentloaded" });
  const lineage = forkApp.page.locator('[data-slot="save-row"][data-game-id="mistport-fork"] [data-slot="fork-lineage"]');
  await lineage.waitFor({ state: "visible" });
  assert.match((await lineage.textContent()) ?? "", /Forked from Harbor Run.*step 4/);
  await forkApp.assertClean();
});
});
