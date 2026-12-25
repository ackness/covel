import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import {
  VIEWPORTS,
  assertInViewport,
  assertNoOverflow,
  launchBrowser,
  openApp,
  startDemoGame,
  toggleColorMode,
  waitForState,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function makeDndPack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-c6-browser-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "barrow");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Barrow Encounter", zh: "\u53e4\u51a2\u906d\u9047" },
      summary: { en: "D&D-style fight and rest.", zh: "\u684c\u6e38\u5f0f\u6218\u6597\u4e0e\u4f11\u6574\u3002" },
      main: "official.narrator",
      plugins: [
        "official.character",
        "official.narrator",
        "official.bookkeeper",
        "official.sheet",
        "official.items",
        "official.time",
        "official.combat-dnd",
      ],
      settings: {
        "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.character": { attributes: { file: { en: "attrs.en.json", zh: "attrs.zh.json" } } },
        "official.sheet": { values: { file: { en: "values.en.json", zh: "values.zh.json" } } },
        "official.items": { start: { file: { en: "items.en.json", zh: "items.zh.json" } } },
        "official.combat-dnd": {
          hitDie: "1d8",
          hitDice: 2,
          foes: { file: { en: "foes.en.json", zh: "foes.zh.json" } },
        },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "Cold fog hangs over the barrow mouth.");
  await writeFile(join(worldDir, "world.zh.md"), "\u5bd2\u96fe\u7b3c\u7f69\u7740\u53e4\u51a2\u5165\u53e3\u3002");
  const attrsEn = [
    { id: "might", name: "Might", base: 14, min: 8, max: 18, formula: "score" },
    { id: "agility", name: "Agility", base: 14, min: 8, max: 18, formula: "score" },
    { id: "endurance", name: "Endurance", base: 14, min: 8, max: 18, formula: "score" },
    { id: "presence", name: "Presence", base: 14, min: 8, max: 18, formula: "score" },
  ];
  const attrsZh = [
    { id: "might", name: "\u529b\u91cf", base: 14, min: 8, max: 18, formula: "score" },
    { id: "agility", name: "\u654f\u6377", base: 14, min: 8, max: 18, formula: "score" },
    { id: "endurance", name: "\u4f53\u8d28", base: 14, min: 8, max: 18, formula: "score" },
    { id: "presence", name: "\u9b45\u529b", base: 14, min: 8, max: 18, formula: "score" },
  ];
  await writeFile(join(worldDir, "attrs.en.json"), JSON.stringify(attrsEn));
  await writeFile(join(worldDir, "attrs.zh.json"), JSON.stringify(attrsZh));
  await writeFile(
    join(worldDir, "values.en.json"),
    JSON.stringify([{ id: "hp", name: "HP", start: 20, min: 0, max: 20, health: true, rule: "Health." }]),
  );
  await writeFile(
    join(worldDir, "values.zh.json"),
    JSON.stringify([{ id: "hp", name: "\u751f\u547d", start: 20, min: 0, max: 20, health: true, rule: "\u751f\u547d\u3002" }]),
  );
  await writeFile(
    join(worldDir, "items.en.json"),
    JSON.stringify([
      { id: "sword", name: "Short sword", slot: "weapon", equipped: true, effects: { damage: "1d8" } },
      { id: "mail", name: "Mail shirt", slot: "armor", equipped: true, effects: { armor: 4 } },
    ]),
  );
  await writeFile(
    join(worldDir, "items.zh.json"),
    JSON.stringify([
      { id: "sword", name: "\u77ed\u5251", slot: "weapon", equipped: true, effects: { damage: "1d8" } },
      { id: "mail", name: "\u9501\u7532", slot: "armor", equipped: true, effects: { armor: 4 } },
    ]),
  );
  await writeFile(
    join(worldDir, "foes.en.json"),
    JSON.stringify([{ id: "wolf", name: "Wolf", hp: 10, ac: 12, attack: 3, damage: "1d6", morale: 3, parley: true }]),
  );
  await writeFile(
    join(worldDir, "foes.zh.json"),
    JSON.stringify([{ id: "wolf", name: "\u7070\u72fc", hp: 10, ac: 12, attack: 3, damage: "1d6", morale: 3, parley: true }]),
  );
  return dir;
}

test("desktop: D&D encounter card, defend/undo, recovery panel rests, and light mode", async (t) => {
  const packsDir = await makeDndPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, { world: "Barrow Encounter", intro: "I light the lantern." });
  await assertNoOverflow(page, "desktop dnd start");
  // Quiet when healthy and fully rested: no Encounter tab in side panel.
  assert.equal(await page.getByRole("tab", { name: "Encounter" }).count(), 0);

  // Saying "fight" makes demo model start a combat@1/start fight against Wolf (matched to preset foe).
  const form = page.locator(".game form");
  await form.getByRole("textbox").fill("fight");
  await form.locator('button[type="submit"]').click();
  await waitForState(page, "choice");
  await page.locator(".focus .card h2", { hasText: "Encounter (Round 1)" }).waitFor({ state: "visible" });
  await page.locator(".focus .card").getByText("20/20 (AC 16)").waitFor({ state: "visible" });
  await page.locator(".focus .card").getByText("10/10 (AC 12)").waitFor({ state: "visible" });
  await page.locator(".focus .choices button", { hasText: "Parley" }).waitFor({ state: "visible" });

  // Click Defend -> advances to Round 2 (unless downed, impossible at 20 HP vs 1d6), then Undo returns to Round 1.
  await page.locator(".focus .choices button", { hasText: "Defend" }).click();
  await page.locator(".focus .card h2", { hasText: "Encounter (Round 2)" }).waitFor({ state: "visible" });
  await waitForState(page, "choice");
  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/call") && r.request().method() === "POST"),
    page.getByRole("menuitem", { name: "Undo" }).click(),
  ]);
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await page.locator(".focus .card h2", { hasText: "Encounter (Round 1)" }).waitFor({ state: "visible" });
  await waitForState(page, "choice");

  // Undo the fight turn to return outside combat, lower HP to 10 via sheet@1/set, verify Recovery panel & rests.
  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/call") && r.request().method() === "POST"),
    page.getByRole("menuitem", { name: "Undo" }).click(),
  ]);
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await waitForState(page, "idle");
  const gameId = await page.evaluate(() => location.hash.slice(2));
  const wound = await page.evaluate(async (id) => {
    const r = await fetch(`/games/${encodeURIComponent(id)}/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "sheet@1/set", input: { id: "hp", value: 10 }, request: crypto.randomUUID() }),
    });
    return r.json();
  }, gameId);
  assert.equal(wound.ok, true, JSON.stringify(wound));
  await waitForState(page, "idle");

  await page.getByRole("tab", { name: "Encounter" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "Recovery" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByText("2/2 (1d8)").waitFor({ state: "visible" });
  await page.locator(".side-body").getByRole("button", { name: "Short rest" }).click();
  await waitForState(page, "idle");
  await page.locator(".side-body").getByText("1/2 (1d8)").waitFor({ state: "visible" });
  await page.locator(".side-body").getByRole("button", { name: "Long rest" }).click();
  await waitForState(page, "idle");
  // Full HP and 2/2 hit dice -> Encounter tab becomes quiet again!
  assert.equal(await page.getByRole("tab", { name: "Encounter" }).count(), 0);

  // Light mode check.
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertNoOverflow(page, "desktop dnd light");
  assertNoErrors();
});

test("phone & zh-CN: localized encounter card and recovery drawer fit cleanly, simple world stays quiet", async (t) => {
  const packsDir = await makeDndPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, { world: "\u53e4\u51a2\u906d\u9047", intro: "\u6211\u70b9\u4eae\u63d0\u706f\u3002" });
  const form = page.locator(".game form");
  await form.getByRole("textbox").fill("fight");
  await form.locator('button[type="submit"]').click();
  await waitForState(page, "choice");
  await page.locator(".focus .card h2", { hasText: "\u906d\u9047\u6218\uff08\u7b2c 1 \u8f6e\uff09" }).waitFor({ state: "visible" });
  const parleyBtn = page.locator(".focus .choices button", { hasText: "\u4ea4\u6d89" });
  await parleyBtn.waitFor({ state: "visible" });
  await assertInViewport(page, parleyBtn, "phone zh-CN parley button");
  await assertNoOverflow(page, "phone zh-CN encounter");

  // Undo fight, wound player, check Recovery drawer in zh-CN.
  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await page.getByRole("menuitem", { name: "\u64a4\u9500" }).click();
  await waitForState(page, "idle");
  const gameId = await page.evaluate(() => location.hash.slice(2));
  await page.evaluate(async (id) => {
    await fetch(`/games/${encodeURIComponent(id)}/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "sheet@1/set", input: { id: "hp", value: 12 }, request: crypto.randomUUID() }),
    });
  }, gameId);
  await waitForState(page, "idle");
  await page.locator("button.panel-toggle").click();
  const drawer = page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u906d\u9047\u6218" }).click();
  await drawer.getByRole("heading", { name: "\u4f11\u6574" }).waitFor({ state: "visible" });
  await drawer.getByRole("button", { name: "\u77ed\u4f11" }).waitFor({ state: "visible" });
  await drawer.getByRole("button", { name: "\u957f\u4f11" }).waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN recovery drawer");
  assertNoErrors();

  // Simple world mist-harbour remains untouched (no Encounter tab).
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.getByRole("tab", { name: "Encounter" }).count(), 0);
  simple.assertNoErrors();
});
