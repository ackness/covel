import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, selectRadixOption, startDemoGame, waitForState } from "./harness.ts";

async function sendComposer(page: Page, text: string): Promise<void> {
  const beforeProse = await page.locator(".story .prose").count();
  const form = page.locator('form[data-slot="composer"]');
  await form.getByRole("textbox").fill(text);
  await form.locator('button[type="submit"]').click();
  await page.waitForFunction(
    ({ expectedProse, expectedText }: { expectedProse: number; expectedText: string }) => {
      if (document.documentElement.dataset.state !== "idle") return false;
      if (document.querySelectorAll(".story .prose").length <= expectedProse) return false;
      const said = [...document.querySelectorAll(".story .said-text")].map((node) => node.textContent ?? "");
      return said.at(-1) === expectedText;
    },
    { expectedProse: beforeProse, expectedText: text },
  );
}

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function makeQuestportPack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-b7-browser-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "questport");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Questport", zh: "\u59d4\u6258\u6e2f" },
      summary: { en: "Timed harbor errands with givers and rewards.", zh: "\u5e26\u59d4\u6258\u4eba\u3001\u62a5\u916c\u4e0e\u622a\u6b62\u65f6\u673a\u7684\u6e2f\u53e3\u59d4\u6258\u3002" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.time", "official.plot"],
      settings: {
        "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
        "official.plot": { points: { file: { en: "plot.en.json", zh: "plot.zh.json" } } },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "A foggy quay.");
  await writeFile(join(worldDir, "world.zh.md"), "\u4e00\u5ea7\u96fe\u7801\u5934\u3002");
  await writeFile(
    join(worldDir, "plot.en.json"),
    JSON.stringify([
      {
        id: "lamp",
        quest: "Lantern Run",
        about: "Carry a cold-light lamp to the tower.",
        giver: "Su Yao",
        reward: "Signal Whistle",
        goal: "Carry lamp to tower",
        when: "Player delivers lamp.",
        deadline: { if: { day: { min: 2 } }, label: "Before Day 2" },
      },
      {
        id: "bell",
        quest: "Clocktower Watch",
        giver: "Old Ge",
        reward: "Harbor Pass",
        goal: "Oil the bell chain",
        when: "Player oils the chain.",
      },
      {
        id: "secret-vault",
        quest: "Secret Vault",
        giver: "Iron Meg",
        goal: "Open the drowned hatch",
        hidden: true,
        when: "Player opens the hatch.",
      },
    ]),
  );
  await writeFile(
    join(worldDir, "plot.zh.json"),
    JSON.stringify([
      {
        id: "lamp",
        quest: "\u9001\u706f\u4efb\u52a1",
        about: "\u628a\u51b7\u5149\u706f\u9001\u5230\u706f\u5854\u3002",
        giver: "\u82cf\u7a88",
        reward: "\u4fe1\u53f7\u54e8",
        goal: "\u628a\u706f\u9001\u5230\u706f\u5854",
        when: "\u628a\u706f\u4ea4\u7ed9\u5b88\u5854\u4eba\u3002",
        deadline: { if: { day: { min: 2 } }, label: "\u7b2c2\u5929\u524d" },
      },
      {
        id: "bell",
        quest: "\u949f\u5854\u503c\u5b88",
        giver: "\u8001\u845b",
        reward: "\u6e2f\u53e3\u901a\u884c\u8bc1",
        goal: "\u7ed9\u949f\u94fe\u4e0a\u6cb9",
        when: "\u7ed9\u949f\u94fe\u4e0a\u6cb9\u3002",
      },
      {
        id: "secret-vault",
        quest: "\u79d8\u5bc6\u5b9d\u5e93",
        giver: "\u94c1\u6885",
        goal: "\u6253\u5f00\u6c89\u6ca1\u8231\u76d6",
        hidden: true,
        when: "\u6253\u5f00\u6c89\u6ca1\u8231\u76d6\u3002",
      },
    ]),
  );
  return dir;
}

test("desktop & phone: quests show giver, reward, deadline, auto-expire via time, filter cleanly, and leave mist-harbour quiet", async (t) => {
  const packsDir = await makeQuestportPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, { world: "Questport", intro: "I inspect the pier." });
  await page.getByRole("tab", { name: "Tasks" }).click();
  await assertNoOverflow(page, "desktop questport open");

  // Giver, reward, open deadline render cleanly; hidden quest never leaks.
  const sideBody = page.locator(".side-body");
  const cards = sideBody.locator("section.card");
  await cards.getByText("Su Yao", { exact: true }).waitFor({ state: "visible" });
  await cards.getByText("Signal Whistle", { exact: true }).waitFor({ state: "visible" });
  await cards.getByText("open (Before Day 2)", { exact: true }).waitFor({ state: "visible" });
  await cards.getByText("Old Ge", { exact: true }).waitFor({ state: "visible" });
  assert.equal(await sideBody.getByText("Secret Vault").count(), 0);

  // Filter by giver via plot@1/filter FormBlock -> only matching quest shows, plus Clear button.
  const filterForm = sideBody.locator('[data-slot="form-block"][data-plugin="official.plot"]');
  await filterForm.waitFor({ state: "visible" });
  await selectRadixOption(page, filterForm.locator('[data-field="giver"] [role="combobox"]'), "Su Yao");
  await filterForm.locator('[data-slot="form-submit"]').click();
  await waitForState(page, "idle");
  await filterForm.locator('[data-slot="form-clear"]').waitFor({ state: "visible" });
  assert.equal(await sideBody.locator("section.card").count(), 1);
  assert.equal(await sideBody.getByText("Clocktower Watch (0/1)").count(), 0);

  // Clear filter -> both quests return.
  await filterForm.locator('[data-slot="form-clear"]').click();
  await waitForState(page, "idle");
  assert.equal(await sideBody.locator("section.card").count(), 2);

  // Second turn rolls Day 1 Evening -> Day 2 Morning, auto-expiring Lantern Run and enabling status filter.
  await sendComposer(page, "I wait until dawn.");
  await page.locator(".story").getByText("Deadline passed (Before Day 2): Carry lamp to tower").waitFor({ state: "visible" });
  const statusTrigger = filterForm.locator('[data-field="status"] [role="combobox"]');
  await statusTrigger.waitFor({ state: "visible" });

  // Filter to Missed (1), then Undo -> filter reverts cleanly.
  await selectRadixOption(page, statusTrigger, "Missed (1)");
  await filterForm.locator('[data-slot="form-submit"]').click();
  await waitForState(page, "idle");
  assert.equal(await sideBody.locator("section.card").count(), 1);
  await sideBody.getByText("Lantern Run (0/1)").waitFor({ state: "visible" });

  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await page.getByRole("menuitem", { name: "Undo" }).click();
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await waitForState(page, "idle");
  await page.waitForFunction(() => document.querySelectorAll(".side-body section.card").length === 2);
  assertNoErrors();

  // Phone + zh-CN check.
  const phone = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--packs", packsDir] },
  });
  await startDemoGame(phone.page, { world: "\u59d4\u6258\u6e2f", intro: "\u6211\u67e5\u770b\u7801\u5934\u3002" });
  await phone.page.locator("button.panel-toggle").click();
  const drawer = phone.page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u4efb\u52a1" }).click();
  await drawer.getByText("\u8fdb\u884c\u4e2d\uff08\u7b2c2\u5929\u524d\uff09", { exact: true }).waitFor({ state: "visible" });
  const zhForm = drawer.locator('[data-slot="form-block"][data-plugin="official.plot"]');
  await selectRadixOption(phone.page, zhForm.locator('[data-field="giver"] [role="combobox"]'), "\u82cf\u7a88");
  await zhForm.locator('[data-slot="form-submit"]').click();
  await waitForState(phone.page, "idle");
  await zhForm.locator('[data-slot="form-clear"]').waitFor({ state: "visible" });
  assert.equal(await drawer.locator(".side-body section.card").count(), 1);
  await assertNoOverflow(phone.page, "phone zh-CN questport");
  phone.assertNoErrors();

  // Simple fixture world mist-harbour has zero quest filter forms or buttons.
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse", intro: "I look around." });
  await simple.page.getByRole("tab", { name: "Tasks" }).click();
  assert.equal(await simple.page.locator('.side-body [data-slot="form-block"]').count(), 0);
  assert.equal(await simple.page.locator(".side-body .choices").count(), 0);
  simple.assertNoErrors();
});
