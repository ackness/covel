import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { consent, snapshot } from "../../cli/plugins.ts";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, startDemoGame, waitForState } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function setupPrefsPack(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "covel-a1-browser-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packsDir = join(dir, "packs");
  const packDir = join(packsDir, "prefs-isle");
  await mkdir(join(packDir, "texts", "en"), { recursive: true });
  await mkdir(join(packDir, "texts", "zh"), { recursive: true });

  await writeFile(
    join(packDir, "plugin.json"),
    JSON.stringify({ id: "ann.prefs", title: { en: "Story style", zh: "\u53d9\u4e8b\u98ce\u683c" }, summary: { en: "Player style settings." }, uses: [] }),
  );
  await writeFile(
    join(packDir, "texts", "en", "texts.json"),
    JSON.stringify({
      "settings.tone": "Tone",
      "settings.tone.calm": "Calm",
      "settings.tone.tense": "Tense",
      "settings.pacing": "Pacing",
      "settings.hints": "Show hints",
      title: "Style",
      tone: "Tone",
      pacing: "Pacing",
      hints: "Hints",
    }),
  );
  await writeFile(
    join(packDir, "texts", "zh", "texts.json"),
    JSON.stringify({
      "settings.tone": "\u57fa\u8c03",
      "settings.tone.calm": "\u5e73\u9759",
      "settings.tone.tense": "\u7d27\u5f20",
      "settings.pacing": "\u8282\u594f",
      "settings.hints": "\u663e\u793a\u63d0\u793a",
      title: "\u98ce\u683c",
      tone: "\u57fa\u8c03",
      pacing: "\u8282\u594f",
      hints: "\u63d0\u793a",
    }),
  );
  await writeFile(
    join(packDir, "index.ts"),
    `import { z } from "zod";
import { definePlugin, view } from "#kernel";

export default definePlugin({
  id: "ann.prefs",
  settings: z.object({
    tone: z.enum(["calm", "tense"]).default("calm").meta({ player: true }),
    pacing: z.number().int().min(1).max(5).default(3).meta({ player: true }),
    hints: z.boolean().default(true).meta({ player: true }),
    secret: z.string().default("world-secret").meta({ player: false }),
  }),
}).provide(view, {
  async show(_, ctx) {
    return [{
      place: "panel",
      block: {
        type: "card",
        title: { key: "title" },
        rows: [
          { name: { key: "tone" }, value: ctx.settings.tone },
          { name: { key: "pacing" }, value: String(ctx.settings.pacing) },
          { name: { key: "hints" }, value: ctx.settings.hints ? "on" : "off" },
        ],
      },
    }];
  },
});
`,
  );
  await writeFile(
    join(packDir, "world.json"),
    JSON.stringify({
      title: { en: "Style Isle", zh: "\u98ce\u683c\u5c9b" },
      summary: { en: "World with player settings." },
      main: "official.narrator",
      plugins: ["official.narrator", "ann.prefs"],
      settings: { "official.narrator": { world: "A quiet isle." }, "ann.prefs": { secret: "never-shown" } },
    }),
  );

  const gamesDb = join(dir, "games.db");
  const { digest } = snapshot(packDir);
  await writeFile(join(dir, "trusted.json"), JSON.stringify({ "ann.prefs": consent(digest, []) }));
  return { gamesDb, packsDir };
}

test("schema-driven plugin settings: global defaults, live per-game updates, undo, and quiet simple world", async (t) => {
  const { gamesDb, packsDir } = await setupPrefsPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--games", gamesDb, "--packs", packsDir], withMistHarbour: true },
  });

  // Set global defaults for external sandboxed plugin in Settings -> Defaults for new games.
  await page.getByRole("button", { name: "Settings" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Settings" });
  await settingsDialog.waitFor({ state: "visible" });
  await settingsDialog.getByRole("heading", { name: "Defaults for new games" }).waitFor({ state: "visible" });
  const card = settingsDialog.locator(".schema-card", { hasText: "Story style" });
  await card.getByRole("combobox", { name: "Tone" }).selectOption({ label: "Tense" });
  await card.getByRole("spinbutton", { name: "Pacing" }).fill("4");
  await card.getByRole("switch", { name: "Show hints" }).uncheck();
  assert.equal(await card.locator("text=secret").count(), 0);
  assert.equal(await settingsDialog.locator("text=world-secret").count(), 0);
  assert.equal(await settingsDialog.locator("text=never-shown").count(), 0);
  await settingsDialog.getByRole("button", { name: "Close" }).click();

  // Reload to confirm browser defaults persist, then start Style Isle.
  await page.reload();
  await page.locator("main.home").waitFor({ state: "visible" });
  await startDemoGame(page, { world: "Style Isle", intro: "Look around" });
  await assertNoOverflow(page, "desktop game with plugin settings");

  // Side panel reflects inherited defaults from browser localStorage.
  const sideText1 = (await page.locator(".side-body").textContent()) ?? "";
  assert.ok(sideText1.includes("tense") && sideText1.includes("4") && sideText1.includes("off"), `unexpected panel: ${sideText1}`);

  // Live update inside Game Settings drawer -> calls kernel@1/change { set }.
  await page.getByRole("button", { name: "Adjust this game" }).click();
  const drawer = page.getByRole("dialog", { name: "Adjust this game" });
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("heading", { name: "Plugin settings" }).waitFor({ state: "visible" });
  const gameCard = drawer.locator(".schema-card", { hasText: "Story style" });
  assert.equal(await gameCard.getByRole("spinbutton", { name: "Pacing" }).inputValue(), "4");
  assert.equal(await gameCard.getByRole("switch", { name: "Show hints" }).isChecked(), false);
  await gameCard.getByRole("combobox", { name: "Tone" }).selectOption({ label: "Calm" });
  await gameCard.getByRole("spinbutton", { name: "Pacing" }).fill("2");
  await gameCard.getByRole("switch", { name: "Show hints" }).check();
  await drawer.locator(".drawer-section", { hasText: "Plugin settings" }).getByRole("button", { name: "Save" }).click();
  await drawer.waitFor({ state: "hidden" });
  await waitForState(page, "idle");

  const sideText2 = (await page.locator(".side-body").textContent()) ?? "";
  assert.ok(sideText2.includes("calm") && sideText2.includes("2") && sideText2.includes("on"), `expected updated panel: ${sideText2}`);

  // Undo reverts the setting step cleanly (settings steps don't add prose/said, so check panel state).
  await page.locator("details.menu > summary").click();
  await page.getByRole("button", { name: "Undo" }).click();
  await page.waitForFunction(() => {
    if (document.documentElement.dataset.state !== "idle") return false;
    const text = document.querySelector(".side-body")?.textContent ?? "";
    return text.includes("tense") && text.includes("4") && text.includes("off");
  });

  // Reset in Global Settings restores defaults for new games.
  await page.locator("header.topbar .back-link").click();
  await page.locator("main.home").waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Settings" }).click();
  await settingsDialog.waitFor({ state: "visible" });
  const resetCard = settingsDialog.locator(".schema-card", { hasText: "Story style" });
  await resetCard.getByRole("button", { name: "Reset" }).click();
  assert.equal(await resetCard.getByRole("spinbutton", { name: "Pacing" }).inputValue(), "3");
  assert.equal(await resetCard.getByRole("switch", { name: "Show hints" }).isChecked(), true);
  await settingsDialog.getByRole("button", { name: "Close" }).click();

  // Simple world shows only active official player settings (Narrator), never uninstalled/inactive plugins like Story style.
  await startDemoGame(page, { world: "A Letter for the Lighthouse" });
  await page.getByRole("button", { name: "Adjust this game" }).click();
  await drawer.waitFor({ state: "visible" });
  await drawer.locator(".schema-card", { hasText: "Narrator" }).waitFor({ state: "visible" });
  assert.equal(await drawer.locator(".schema-card", { hasText: "Story style" }).count(), 0);
  await drawer.getByRole("button", { name: "Close" }).click();
  assertNoErrors();
});

test("phone width + zh-CN: localized schema plugin settings render cleanly without overflow", async (t) => {
  const { gamesDb, packsDir } = await setupPrefsPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--games", gamesDb, "--packs", packsDir], withMistHarbour: true },
  });

  await startDemoGame(page, { world: "\u98ce\u683c\u5c9b", intro: "\u67e5\u770b\u56db\u5468" });
  await assertNoOverflow(page, "phone zh-CN game");

  await page.locator('header.topbar button[aria-haspopup="dialog"]').click();
  const drawer = page.locator("dialog.side-drawer[open]");
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("heading", { name: "\u63d2\u4ef6\u8bbe\u7f6e" }).waitFor({ state: "visible" });
  await drawer.getByRole("combobox", { name: "\u57fa\u8c03" }).waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN plugin settings drawer");
  await drawer.locator(".drawer-head button").click();
  assertNoErrors();
});

test("nullable booleans and first nested-object input persist cleanly across global defaults and per-game saves", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-a1-r1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packsDir = join(dir, "packs");
  const packDir = join(packsDir, "nested-prefs");
  await mkdir(join(packDir, "texts", "en"), { recursive: true });
  await writeFile(
    join(packDir, "plugin.json"),
    JSON.stringify({ id: "ann.nested", title: { en: "Nested prefs" }, summary: { en: "Nested and nullable." }, uses: [] }),
  );
  await writeFile(
    join(packDir, "texts", "en", "texts.json"),
    JSON.stringify({
      "settings.hints": "Nullable hints",
      "settings.preferences": "Preferences",
      "settings.preferences.volume": "Volume",
      title: "Nested",
      hints: "Hints",
      volume: "Volume",
    }),
  );
  await writeFile(
    join(packDir, "index.ts"),
    `import { z } from "zod";
import { definePlugin, view } from "#kernel";

export default definePlugin({
  id: "ann.nested",
  settings: z.object({
    hints: z.boolean().nullable().default(null).meta({ player: true }),
    preferences: z.object({ volume: z.number().int().min(0).max(10) }).optional().meta({ player: true }),
  }),
}).provide(view, {
  async show(_, ctx) {
    return [{
      place: "panel",
      block: {
        type: "card",
        title: { key: "title" },
        rows: [
          { name: { key: "hints" }, value: ctx.settings.hints === null ? "unset" : ctx.settings.hints ? "on" : "off" },
          { name: { key: "volume" }, value: ctx.settings.preferences ? String(ctx.settings.preferences.volume) : "none" },
        ],
      },
    }];
  },
});
`,
  );
  await writeFile(
    join(packDir, "world.json"),
    JSON.stringify({
      title: { en: "Nested Isle" },
      summary: { en: "Tests nullable and optional nested settings." },
      main: "official.narrator",
      plugins: ["official.narrator", "ann.nested"],
      settings: { "official.narrator": { world: "Quiet hills." } },
    }),
  );
  const gamesDb = join(dir, "games.db");
  const { digest } = snapshot(packDir);
  await writeFile(join(dir, "trusted.json"), JSON.stringify({ "ann.nested": consent(digest, []) }));

  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--games", gamesDb, "--packs", packsDir], withMistHarbour: true },
  });

  // Global Settings: first single input into optional preferences.volume saves immediately via onChange.
  await page.getByRole("button", { name: "Settings" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Settings" });
  await settingsDialog.waitFor({ state: "visible" });
  const card = settingsDialog.locator(".schema-card", { hasText: "Nested prefs" });
  await card.getByRole("spinbutton", { name: "Volume" }).fill("3");
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("pluginDefaults") ?? "{}"));
  assert.deepEqual(stored["ann.nested"], { preferences: { volume: 3 } });
  await settingsDialog.getByRole("button", { name: "Close" }).click();

  // Start game -> panel shows hints=unset (null preserved!) and volume=3 (inherited from global default!).
  await startDemoGame(page, { world: "Nested Isle", intro: "Look around" });
  const sideText = (await page.locator(".side-body").textContent()) ?? "";
  assert.ok(sideText.includes("unset") && sideText.includes("3"), `unexpected panel: ${sideText}`);

  // Per-game Save with no changes does NOT turn null hints into false (shows "No changes").
  await page.getByRole("button", { name: "Adjust this game" }).click();
  const drawer = page.getByRole("dialog", { name: "Adjust this game" });
  await drawer.waitFor({ state: "visible" });
  const section = drawer.locator(".drawer-section", { hasText: "Plugin settings" });
  await section.getByRole("button", { name: "Save" }).click();
  await section.locator(".models-status", { hasText: "No changes" }).waitFor({ state: "visible" });

  // Changing only volume to 7 updates volume while still preserving hints = null ("unset").
  await drawer.locator(".schema-card", { hasText: "Nested prefs" }).getByRole("spinbutton", { name: "Volume" }).fill("7");
  await section.getByRole("button", { name: "Save" }).click();
  await drawer.waitFor({ state: "hidden" });
  await waitForState(page, "idle");
  const sideText2 = (await page.locator(".side-body").textContent()) ?? "";
  assert.ok(sideText2.includes("unset") && sideText2.includes("7"), `expected hints=unset and volume=7, got: ${sideText2}`);
  assertNoErrors();
});
