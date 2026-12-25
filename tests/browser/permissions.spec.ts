import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, startDemoGame } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function setupUntrustedPack(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "covel-a7-browser-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packsDir = join(dir, "packs");
  const packDir = join(packsDir, "compass-pack");
  await mkdir(join(packDir, "texts", "en"), { recursive: true });
  await mkdir(join(packDir, "texts", "zh"), { recursive: true });

  await writeFile(
    join(packDir, "plugin.json"),
    JSON.stringify({
      id: "ann.compass",
      title: { en: "Harbor Compass", zh: "\u6e2f\u53e3\u7f57\u76d8" },
      summary: { en: "Tracks bearings for sailors." },
      uses: ["facts@1", "model@1"],
    }),
  );
  await writeFile(join(packDir, "texts", "en", "texts.json"), JSON.stringify({ title: "Compass", bearing: "Bearing" }));
  await writeFile(join(packDir, "texts", "zh", "texts.json"), JSON.stringify({ title: "\u7f57\u76d8", bearing: "\u65b9\u4f4d" }));
  await writeFile(
    join(packDir, "index.ts"),
    `import { definePlugin, view, every } from "#kernel";
import { facts } from "#contracts/facts";
import { model } from "#contracts/model";
export default definePlugin({
  id: "ann.compass",
  uses: { facts: every(facts), model },
}).provide(view, {
  show: async () => [{ place: "panel", block: { type: "card", title: { key: "title" }, rows: [{ name: { key: "bearing" }, value: "NNE" }] } }],
});
`,
  );
  await writeFile(
    join(packDir, "world.json"),
    JSON.stringify({
      title: { en: "Compass Bay", zh: "\u7f57\u76d8\u6e7e" },
      summary: { en: "A bay guided by an outside plugin." },
      main: "official.narrator",
      plugins: ["official.narrator", "ann.compass"],
      settings: { "official.narrator": { world: "Salt wind blows across Compass Bay." } },
    }),
  );
  return { gamesDb: join(dir, "games.db"), packsDir, packDir };
}

test("permissions UI: inspect contracts, grant consent, persist, detect changed code, confirm, and revoke", async (t) => {
  const { gamesDb, packsDir, packDir } = await setupUntrustedPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--games", gamesDb, "--packs", packsDir] },
  });

  // 1. Open Settings -> Permissions: inspect contracts, sensitive risks, digest, and Untrusted badge.
  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("heading", { name: "Permissions" }).waitFor({ state: "visible" });
  const card = dialog.locator(".perm-card", { hasText: "Harbor Compass" });
  await card.getByText("Untrusted", { exact: true }).waitFor({ state: "visible" });
  await card.getByText("facts@1", { exact: true }).waitFor({ state: "visible" });
  await card.getByText("model@1", { exact: true }).waitFor({ state: "visible" });
  await card.getByText(/spend money/i).waitFor({ state: "visible" });
  await card.getByText(/story secrets/i).waitFor({ state: "visible" });
  await card.locator(".perm-digest summary").click();
  const fullDigest = (await card.locator(".perm-digest code").textContent()) ?? "";
  assert.match(fullDigest, /^[a-f0-9]{64}$/);

  // 2. Grant consent -> flips to Trusted and persists across page reload.
  await card.getByRole("button", { name: "Grant consent" }).click();
  await card.getByText("Trusted", { exact: true }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();

  await page.reload();
  await page.locator("main.home").waitFor({ state: "visible" });
  await startDemoGame(page, { world: "Compass Bay", intro: "Check the wind" });
  await assertNoOverflow(page, "desktop game with consented outside plugin");
  const sideText = (await page.locator(".side-body").textContent()) ?? "";
  assert.ok(sideText.includes("NNE"), `expected compass panel after consent: ${sideText}`);

  // 3. Modify plugin code on disk -> Settings shows Changed warning & requires confirmation to re-grant.
  await page.locator("header.topbar .back-link").click();
  await page.locator("main.home").waitFor({ state: "visible" });
  await writeFile(join(packDir, "index.ts"), (await readFile(join(packDir, "index.ts"), "utf8")) + "\n// changed\n");
  await page.reload();
  await page.locator("main.home").waitFor({ state: "visible" });

  await page.getByRole("button", { name: "Settings" }).click();
  await dialog.waitFor({ state: "visible" });
  await card.getByText("Changed", { exact: true }).waitFor({ state: "visible" });
  await card.getByText(/changed since last consent/i).waitFor({ state: "visible" });
  await card.getByRole("button", { name: "Grant consent" }).click();
  await card.getByText("Allow this changed version?").waitFor({ state: "visible" });
  await card.getByRole("button", { name: "Confirm" }).click();
  await card.getByText("Trusted", { exact: true }).waitFor({ state: "visible" });

  // 4. Revoke consent -> flips back to Untrusted and persists across reload.
  await card.getByRole("button", { name: "Revoke" }).click();
  await card.getByText("Untrusted", { exact: true }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();

  await page.reload();
  await page.locator("main.home").waitFor({ state: "visible" });
  await page.getByRole("button", { name: "Settings" }).click();
  await card.getByText("Untrusted", { exact: true }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();
  assertNoErrors();
});

test("phone width + zh-CN: localized permissions UI renders cleanly without overflow, and simple setup stays quiet", async (t) => {
  const { gamesDb, packsDir } = await setupUntrustedPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--games", gamesDb, "--packs", packsDir] },
  });

  await page.locator("nav.rail button", { hasText: "\u8bbe\u7f6e" }).click();
  const dialog = page.locator("dialog.settings-dialog[open]");
  await dialog.getByRole("heading", { name: "\u6743\u9650" }).waitFor({ state: "visible" });
  const card = dialog.locator(".perm-card", { hasText: "\u6e2f\u53e3\u7f57\u76d8" });
  await card.getByText("\u672a\u4fe1\u4efb", { exact: true }).waitFor({ state: "visible" });
  await card.locator(".perm-digest summary").click();
  await assertNoOverflow(page, "phone zh-CN permissions settings");
  await dialog.locator(".drawer-head button").click();
  assertNoErrors();

  // Default setup with no outside packs hides Permissions section completely.
  const quiet = await openApp(t, { browser, viewport: VIEWPORTS.desktop });
  await quiet.page.getByRole("button", { name: "Settings" }).click();
  const qDialog = quiet.page.getByRole("dialog", { name: "Settings" });
  await qDialog.waitFor({ state: "visible" });
  assert.equal(await qDialog.getByRole("heading", { name: "Permissions" }).count(), 0);
  await qDialog.getByRole("button", { name: "Close" }).click();
  quiet.assertNoErrors();
});
