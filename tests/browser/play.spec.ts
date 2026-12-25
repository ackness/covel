import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { createProgram, loadWorld } from "../../cli/program.ts";
import { mistHarbourFolder } from "../fixtures.ts";
import {
  VIEWPORTS,
  assertInViewport,
  assertNoOverflow,
  launchBrowser,
  openApp,
  sendAnswer,
  startDemoGame,
  undo,
  waitForState,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop: start demo game, send answer, and undo reverts story", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });

  await page.locator("nav.worlds button", { hasText: "Mistport: Quiet Fog" }).click();
  await page.getByRole("heading", { name: "Mistport: Quiet Fog" }).waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Begin" }).waitFor({ state: "visible" });
  await assertNoOverflow(page, "desktop home");

  await startDemoGame(page, { world: "Mistport: Quiet Fog" });
  await assertNoOverflow(page, "desktop game");
  assert.equal(await page.locator("main.game > aside").isVisible(), true);

  const initialProse = await page.locator(".story .prose").count();
  assert.ok(initialProse >= 1, "opening demo story should render");
  const initialTurn = (await page.locator(".turn-badge").textContent()) ?? "";

  const answer = "Inspect the foggy pier";
  await sendAnswer(page, answer);
  assert.equal(await page.locator(".story .prose").count(), initialProse + 1);
  assert.ok(((await page.locator(".story .prose").last().textContent()) ?? "").includes(`(demo) You are heard: [player] ${answer}`));
  const nextTurn = (await page.locator(".turn-badge").textContent()) ?? "";
  assert.notEqual(nextTurn, initialTurn);

  await undo(page);
  assert.equal(await page.locator(".story .prose").count(), initialProse);
  assert.equal(((await page.locator(".story").textContent()) ?? "").includes(answer), false);
  assert.equal((await page.locator(".turn-badge").textContent()) ?? "", initialTurn);
  assertNoErrors();
});

test("desktop: game settings drawer and global settings modal open and work", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  await startDemoGame(page);

  // Game settings drawer: verify sections and toggle a plugin switch.
  await page.getByRole("button", { name: "Adjust this game" }).click();
  const gameDrawer = page.getByRole("dialog", { name: "Adjust this game" });
  await gameDrawer.waitFor({ state: "visible" });
  await gameDrawer.getByRole("heading", { name: "Story routes" }).waitFor({ state: "visible" });
  await gameDrawer.getByRole("heading", { name: "Saves" }).waitFor({ state: "visible" });
  await gameDrawer.getByRole("heading", { name: "Plugins" }).waitFor({ state: "visible" });
  const firstSwitch = gameDrawer.getByRole("switch").first();
  const wasChecked = await firstSwitch.isChecked();
  await firstSwitch.click();
  await gameDrawer.waitFor({ state: "hidden" });
  await waitForState(page, "idle");
  await page.getByRole("button", { name: "Adjust this game" }).click();
  await gameDrawer.waitFor({ state: "visible" });
  assert.equal(await gameDrawer.getByRole("switch").first().isChecked(), !wasChecked);
  await gameDrawer.getByRole("button", { name: "Close" }).click();
  await gameDrawer.waitFor({ state: "hidden" });

  // Global settings modal: verify sections, mode toggle, and reading width.
  await page.getByRole("button", { name: "Settings" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Settings" });
  await settingsDialog.waitFor({ state: "visible" });
  await settingsDialog.getByRole("heading", { name: "Models" }).waitFor({ state: "visible" });
  await settingsDialog.getByRole("heading", { name: "Plugins" }).waitFor({ state: "visible" });

  const initialMode = await page.evaluate(() => document.documentElement.dataset.mode);
  const toggleModeLabel = initialMode === "dark" ? "Light mode" : "Dark mode";
  await settingsDialog.getByRole("button", { name: toggleModeLabel }).click();
  const toggledMode = await page.evaluate(() => document.documentElement.dataset.mode);
  assert.notEqual(toggledMode, initialMode);

  await settingsDialog.getByRole("combobox", { name: "Reading width" }).selectOption("wide");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.width), "wide");

  await settingsDialog.getByRole("button", { name: "Close" }).click();
  await settingsDialog.waitFor({ state: "hidden" });
  await assertNoOverflow(page, "desktop after settings");
  assertNoErrors();
});

test("phone width: layout, gameplay, side panel drawer, and settings without overflow", async (t) => {
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.phone });

  await assertNoOverflow(page, "phone home");
  await assertInViewport(page, page.getByRole("button", { name: "Begin" }), "phone Begin button");

  await startDemoGame(page);
  await assertNoOverflow(page, "phone game");
  assert.equal(await page.locator("nav.rail").isVisible(), false, "rail hides during gameplay on phone");
  await assertInViewport(page, page.locator("header.topbar"), "phone topbar");
  await assertInViewport(page, page.getByRole("textbox", { name: "What do you do?" }), "phone input");
  await assertInViewport(page, page.getByRole("button", { name: "Send" }), "phone Send button");

  await sendAnswer(page, "Check the harbor lantern");
  await assertNoOverflow(page, "phone after answer");

  // Side panel opens in a mobile drawer dialog.
  await page.getByRole("button", { name: "Toggle side panel" }).click();
  const panelDrawer = page.getByRole("dialog", { name: "Panel" });
  await panelDrawer.waitFor({ state: "visible" });
  assert.ok((await panelDrawer.getByRole("tab").count()) >= 1);
  await assertNoOverflow(page, "phone panel drawer");
  await panelDrawer.getByRole("button", { name: "Close" }).click();
  await panelDrawer.waitFor({ state: "hidden" });

  // Game settings drawer on phone.
  await page.getByRole("button", { name: "Adjust this game" }).click();
  const gameDrawer = page.getByRole("dialog", { name: "Adjust this game" });
  await gameDrawer.waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone game drawer");
  await gameDrawer.getByRole("button", { name: "Close" }).click();
  await gameDrawer.waitFor({ state: "hidden" });

  // Global settings modal reached from mobile More menu.
  await page.locator('details.menu > summary[aria-label="More"]').click();
  await page.getByRole("button", { name: "Settings" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Settings" });
  await settingsDialog.waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone settings modal");
  await settingsDialog.getByRole("button", { name: "Close" }).click();
  await settingsDialog.waitFor({ state: "hidden" });

  // Undo works from phone menu.
  await undo(page);
  assert.equal(((await page.locator(".story").textContent()) ?? "").includes("Check the harbor lantern"), false);
  await assertNoOverflow(page, "phone after undo");
  assertNoErrors();
});

test("zh-CN locale renders localized UI and starts demo game without errors", async (t) => {
  const zhTexts = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../../cli/texts/zh/texts.json"), "utf8"),
  ) as Record<string, string>;
  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop, locale: "zh-CN" });

  assert.equal(await page.evaluate(() => document.documentElement.lang), "zh-CN");
  await page.getByRole("button", { name: zhTexts.enter! }).waitFor({ state: "visible" });
  await startDemoGame(page, { intro: "Ash" });
  await assertNoOverflow(page, "zh-CN game");
  assertNoErrors();
});

test("desktop: existing save from a removed world stays visible on Home, opens, plays, and appears in Adjust", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-old-save-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gamesDb = join(dir, "games.db");
  const prog = await createProgram({ games: gamesDb, models: join(dir, "none.json") });
  const { start } = await loadWorld(mistHarbourFolder, "en");
  const created = await prog.kernel.create({ id: "mist-harbour-old1", ...start, first: undefined });
  await created.resume();
  await prog.close();

  const { page, assertNoErrors } = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { args: ["--games", gamesDb] } });
  assert.equal(await page.locator("nav.worlds button").count(), 4);
  const oldLink = page.locator("nav.games a", { hasText: "mist-harbour-old1" });
  await oldLink.waitFor({ state: "visible" });
  await oldLink.click();
  await page.locator("main.game .story .prose").first().waitFor({ state: "visible" });
  await waitForState(page, "idle");
  await sendAnswer(page, "Check the harbor lantern");
  await undo(page);
  await page.getByRole("button", { name: "Adjust this game" }).click();
  const drawer = page.getByRole("dialog", { name: "Adjust this game" });
  await drawer.locator(".save-list", { hasText: "mist-harbour-old1" }).waitFor({ state: "visible" });
  assertNoErrors();
});
