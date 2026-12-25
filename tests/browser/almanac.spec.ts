import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  selectRadixOption,
  sendAnswer,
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

async function makeChroniclePack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-b4-browser-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "chronicle");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Chronicle", zh: "\u7f16\u5e74\u53f2" },
      summary: { en: "A harbor of hidden records.", zh: "\u85cf\u7740\u79d8\u5bc6\u8bb0\u5f55\u7684\u6e2f\u53e3\u3002" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.lore"],
      settings: {
        "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.lore": { entries: { file: { en: "lore.en.json", zh: "lore.zh.json" } } },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "A foggy harbor.");
  await writeFile(join(worldDir, "world.zh.md"), "\u96fe\u4e2d\u7684\u6e2f\u53e3\u3002");
  await writeFile(
    join(worldDir, "lore.en.json"),
    JSON.stringify([
      { id: "pier", name: "Lantern Pier", category: "place", about: "Timber dock in the fog.", text: "SECRET_PIER_TEXT" },
      { id: "bell", name: "Old Bell", category: "legend", about: "Strikes four times at ebb.", text: "SECRET_BELL_TEXT" },
      { id: "vault", name: "Secret Vault", category: "place", hidden: true, about: "Flooded crypt.", text: "SECRET_VAULT_TEXT" },
    ]),
  );
  await writeFile(
    join(worldDir, "lore.zh.json"),
    JSON.stringify([
      { id: "pier", name: "\u706f\u5854\u6808\u6865", category: "place", about: "\u96fe\u4e2d\u7684\u6728\u5236\u6808\u6865\u3002", text: "SECRET_PIER_TEXT" },
      { id: "bell", name: "\u53e4\u949f", category: "legend", about: "\u9000\u6f6e\u65f6\u8fde\u54cd\u56db\u58f0\u3002", text: "SECRET_BELL_TEXT" },
      { id: "vault", name: "\u5bc6\u5ba4", category: "place", hidden: true, about: "\u88ab\u6c34\u6df9\u6ca1\u7684\u5bc6\u5ba4\u3002", text: "SECRET_VAULT_TEXT" },
    ]),
  );
  return dir;
}

test("desktop: almanac hides unlearned entries, groups categories, filters and undoes", async (t) => {
  const packsDir = await makeChroniclePack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, { world: "Chronicle" });
  // No Codex tab before anything is discovered.
  assert.equal(await page.getByRole("tab", { name: "Codex" }).count(), 0);

  // Mention Lantern Pier, Old Bell, and hidden Secret Vault.
  await sendAnswer(page, "I walk past Lantern Pier, Old Bell, and Secret Vault.");
  await page.getByRole("tab", { name: "Codex" }).click();
  await page.locator(".side-body").getByRole("heading", { name: "Places (1)" }).waitFor({ state: "visible" });
  await page.locator(".side-body").getByRole("heading", { name: "Legends (1)" }).waitFor({ state: "visible" });
  const bodyText = await page.locator(".side-body").textContent();
  assert.match(bodyText ?? "", /Lantern Pier/);
  assert.match(bodyText ?? "", /Old Bell/);
  assert.doesNotMatch(bodyText ?? "", /Secret Vault|SECRET_/);

  // Filter category via lore@1/filter FormBlock -> Places only, then undo -> both categories return.
  const loreForm = page.locator('.side-body [data-slot="form-block"][data-plugin="official.lore"]');
  await loreForm.waitFor({ state: "visible" });
  await selectRadixOption(page, loreForm.locator('[data-field="category"] [role="combobox"]'), "Places (1)");
  await loreForm.locator('[data-slot="form-submit"]').click();
  await waitForState(page, "idle");
  assert.equal(await page.locator(".side-body").getByRole("heading", { name: "Legends (1)" }).count(), 0);
  await loreForm.locator('[data-slot="form-clear"]').waitFor({ state: "visible" });

  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await page.getByRole("menuitem", { name: "Undo" }).click();
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await waitForState(page, "idle");
  await page.locator(".side-body").getByRole("heading", { name: "Legends (1)" }).waitFor({ state: "visible" });

  // Light mode check.
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertNoOverflow(page, "desktop chronicle light");
  assertNoErrors();
});

test("phone & zh-CN: almanac categories and filtering work in drawer", async (t) => {
  const packsDir = await makeChroniclePack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, { world: "\u7f16\u5e74\u53f2" });
  await sendAnswer(page, "\u6211\u8d70\u8fc7\u706f\u5854\u6808\u6865\u548c\u53e4\u949f\uff0c\u542c\u8bf4\u4e86\u5bc6\u5ba4\u3002");

  await page.locator("button.panel-toggle").click();
  const drawer = page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u56fe\u9274" }).click();
  await drawer.getByRole("heading", { name: "\u5730\u70b9\uff081\uff09" }).waitFor({ state: "visible" });
  await drawer.getByRole("heading", { name: "\u4f20\u8bf4\uff081\uff09" }).waitFor({ state: "visible" });
  assert.equal(await drawer.getByText("\u5bc6\u5ba4").count(), 0);

  const zhForm = drawer.locator('[data-slot="form-block"][data-plugin="official.lore"]');
  await selectRadixOption(page, zhForm.locator('[data-field="category"] [role="combobox"]'), "\u4f20\u8bf4\uff081\uff09");
  await zhForm.locator('[data-slot="form-submit"]').click();
  await waitForState(page, "idle");
  assert.equal(await drawer.getByRole("heading", { name: "\u5730\u70b9\uff081\uff09" }).count(), 0);
  await zhForm.locator('[data-slot="form-clear"]').waitFor({ state: "visible" });
  await assertNoOverflow(page, "phone zh-CN almanac drawer");
  assertNoErrors();
});
