import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, openGlobalSettings, startDemoGame, startServer } from "./harness.ts";

function makeTestZip(entries: { name: string; data: string; deflate?: boolean }[]): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = Buffer.from(e.data, "utf8"), comp = e.deflate ? deflateRawSync(raw) : raw, method = e.deflate ? 8 : 0;
    const crc = crc32(raw) >>> 0, nameBuf = Buffer.from(e.name, "utf8");
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14); lfh.writeUInt32LE(comp.length, 18); lfh.writeUInt32LE(raw.length, 22); lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30); locals.push(lfh, comp);
    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE((3 << 8) | 20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE((0o100644 << 16) >>> 0, 38); cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46); centrals.push(cd); offset += lfh.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

function v3Zip(tag: string) {
  return makeTestZip([
    { name: "pack/plugin.json", data: JSON.stringify({ id: "ann.lantern", title: { en: `Lantern ${tag}`, zh: `\u706f\u7b3c ${tag}` }, summary: { en: "Harbor lantern." }, uses: [] }), deflate: true },
    { name: "pack/texts/en/texts.json", data: JSON.stringify({ title: "Lantern", glow: "Glow" }), deflate: true },
    { name: "pack/texts/zh/texts.json", data: JSON.stringify({ title: "\u706f\u7b3c", glow: "\u5149\u8292" }), deflate: true },
    {
      name: "pack/index.ts",
      data: `import { definePlugin, view } from "#kernel";
export default definePlugin({ id: "ann.lantern" }).provide(view, {
  show: async () => [{ place: "panel", block: { type: "card", title: { key: "title" }, rows: [{ name: { key: "glow" }, value: ${JSON.stringify(tag)} }] } }],
});`,
      deflate: true,
    },
    {
      name: "pack/world.json",
      data: JSON.stringify({
        title: { en: `Lantern Cove ${tag}`, zh: `\u706f\u7b3c\u6e7e ${tag}` },
        summary: { en: "Cove installed from ZIP." },
        main: "official.narrator",
        plugins: ["official.narrator", "ann.lantern"],
        settings: { "official.narrator": { world: "Lanterns line the sea wall." } },
      }),
      deflate: true,
    },
  ]);
}

test("pack install UI: V1 ZIP refusal, V3 ZIP install waiting for A7 consent, replace ZIP, trusted sources, and remove", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-h1-browser-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gamesDb = join(dir, "games.db");
  const packsDir = join(dir, "packs");
  const v1Path = join(dir, "old-v1.zip");
  const v3Path1 = join(dir, "lantern.zip");
  const v3Path2 = join(dir, "lantern-v2.zip");
  await writeFile(v1Path, makeTestZip([{ name: "v1/world.yaml", data: "name: V1\n" }, { name: "v1/WORLD.md", data: "# V1\n" }]));
  await writeFile(v3Path1, v3Zip("v1"));
  await writeFile(v3Path2, v3Zip("v2"));

  const server = await startServer(t, { args: ["--games", gamesDb, "--packs", packsDir] });

  // 1. V1 ZIP upload shows clear V1 refusal notice and installs nothing.
  const v1 = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  const v1Dialog = await openGlobalSettings(v1.page, "Install packs");
  await v1Dialog.getByRole("heading", { name: "Install packs" }).waitFor({ state: "visible" });
  await v1Dialog.locator('input[type="file"][aria-label="Install ZIP"]').setInputFiles(v1Path);
  await v1Dialog.getByText(/Covel V1 pack/i).waitFor({ state: "visible" });
  assert.equal(await v1Dialog.locator("section", { hasText: "Installed packs" }).locator('[data-slot="surface-card"]').count(), 0);
  await v1Dialog.getByRole("button", { name: "Close" }).click();
  await v1Dialog.waitFor({ state: "hidden" });

  // 2. Clean session with strict zero-error assertion: V3 ZIP install -> A7 consent -> play -> replace ZIP -> trusted sources -> remove.
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const dialog = await openGlobalSettings(page, "Install packs");
  await dialog.getByRole("heading", { name: "Install packs" }).waitFor({ state: "visible" });
  await dialog.locator('input[type="file"][aria-label="Install ZIP"]').setInputFiles(v3Path1);
  const installedSection = dialog.locator("section", { hasText: "Installed packs" });
  await installedSection.locator('[data-slot="surface-card"]', { hasText: "Lantern Cove v1" }).waitFor({ state: "visible" });

  // 3. Switch to Permissions tab, inspect Untrusted, grant consent -> close Settings -> world is playable!
  await dialog.getByRole("tab", { name: "Permissions" }).click();
  const permCard = dialog.locator('[data-slot="surface-card"]', { hasText: "Lantern v1" });
  await permCard.getByText("Untrusted", { exact: true }).waitFor({ state: "visible" });
  await permCard.getByRole("button", { name: "Grant consent" }).click();
  await permCard.getByText("Trusted", { exact: true }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  await startDemoGame(page, { world: "Lantern Cove v1", intro: "Walk the pier" });
  const sideText = (await page.locator(".side-body").textContent()) ?? "";
  assert.ok(sideText.includes("v1"), `expected lantern v1 panel: ${sideText}`);

  // 4. Return home, replace ZIP with v2 -> A7 flips to Changed, add trusted sources, check V1 catalog refusal, then remove pack!
  await page.locator(".game header .back-link").click();
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  const dialog2 = await openGlobalSettings(page, "Install packs");
  const installed2 = dialog2.locator("section", { hasText: "Installed packs" });
  const [replaceChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    installed2.getByRole("button", { name: "Replace ZIP" }).click(),
  ]);
  await replaceChooser.setFiles(v3Path2);
  await installed2.locator('[data-slot="surface-card"]', { hasText: "Lantern Cove v2" }).waitFor({ state: "visible" });

  await dialog2.getByRole("tab", { name: "Permissions" }).click();
  await dialog2.locator('[data-slot="surface-card"]', { hasText: "Lantern v2" }).getByText("Changed", { exact: true }).waitFor({ state: "visible" });
  await dialog2.getByRole("tab", { name: "Install packs" }).click();

  await dialog2.getByRole("button", { name: "Trusted sources" }).click();
  await dialog2.getByRole("textbox", { name: "github:owner/* or https://..." }).fill("github:demo-author/*");
  await dialog2.getByRole("button", { name: "Add" }).click();
  await dialog2.getByText("github:demo-author/*").waitFor({ state: "visible" });

  // V1 catalog without archiveUrl/github renders incompatible badge and NO Install button!
  const v1CatSrv = createServer((_, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({ entries: [{ id: "clockwork-market", title: "Clockwork Market", repository: "covel-ai/covel-worlds", sourceRef: "main" }] }),
    );
  });
  await new Promise<void>((resolve) => v1CatSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => v1CatSrv.close());
  const v1CatBase = `http://127.0.0.1:${(v1CatSrv.address() as AddressInfo).port}`;
  await dialog2.getByRole("textbox", { name: "github:owner/* or https://..." }).fill(v1CatBase);
  await dialog2.getByRole("button", { name: "Add" }).click();
  await dialog2.getByText(v1CatBase).waitFor({ state: "visible" });
  await dialog2.getByRole("textbox", { name: /owner\/repo/i }).fill(`${v1CatBase}/catalog.json`);
  await dialog2.getByRole("button", { name: "Install", exact: true }).click();
  const catRow = dialog2.locator("div", { hasText: "Clockwork Market" }).filter({ hasText: "Not a V3 archive" }).last();
  await catRow.waitFor({ state: "visible" });
  assert.equal(await catRow.getByRole("button", { name: "Install" }).count(), 0);

  await installed2.getByRole("button", { name: "Remove" }).click();
  const confirmRemove = page.locator('[data-slot="confirm-dialog"]');
  await confirmRemove.waitFor({ state: "visible" });
  await confirmRemove.getByRole("button", { name: "Remove" }).click();
  await installed2.locator('[data-slot="surface-card"]').waitFor({ state: "detached" });
  await dialog2.getByRole("tab", { name: "Permissions" }).click();
  assert.equal(await dialog2.locator('[data-slot="surface-card"]').count(), 0);
  await dialog2.getByRole("tab", { name: "Install packs" }).click();

  // Closing Settings while an install is in flight still refreshes Home once the install completes!
  let releaseZip!: () => void;
  const zipGate = new Promise<void>((r) => { releaseZip = r; });
  await page.route("**/packs/install/zip*", async (route) => {
    const resp = await route.fetch();
    await zipGate;
    await route.fulfill({ response: resp });
  });
  await dialog2.locator('input[type="file"][aria-label="Install ZIP"]').setInputFiles(v3Path1);
  await dialog2.getByRole("button", { name: "Close" }).click();
  await dialog2.waitFor({ state: "hidden" });
  releaseZip();
  await page.locator('[data-slot="world-selector"] button', { hasText: /Lantern Cove v1/ }).waitFor({ state: "visible" });
  await page.unroute("**/packs/install/zip*");
  assertNoErrors();
});

test("phone width + zh-CN: pack installer and trusted sources render without overflow and keep zh locale", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-h1-phone-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const v3Path = join(dir, "lantern.zip");
  await writeFile(v3Path, v3Zip("v1"));
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--games", join(dir, "games.db"), "--packs", join(dir, "packs")] },
  });

  const dialog = await openGlobalSettings(page, "\u5b89\u88c5\u6269\u5c55\u5305");
  await dialog.getByRole("heading", { name: "\u5b89\u88c5\u6269\u5c55\u5305" }).waitFor({ state: "visible" });
  await dialog.locator('input[type="file"][aria-label="\u5b89\u88c5 ZIP"]').setInputFiles(v3Path);
  const installed = dialog.locator("section", { hasText: "\u5df2\u5b89\u88c5\u7684\u6269\u5c55\u5305" });
  await installed.locator('[data-slot="surface-card"]', { hasText: "\u706f\u7b3c\u6e7e v1" }).waitFor({ state: "visible" });
  await dialog.getByRole("tab", { name: "\u6743\u9650" }).click();
  await dialog.locator('[data-slot="surface-card"]', { hasText: "\u706f\u7b3c v1" }).waitFor({ state: "visible" });
  await dialog.getByRole("tab", { name: "\u5b89\u88c5\u6269\u5c55\u5305" }).click();
  await dialog.getByRole("button", { name: "\u53d7\u4fe1\u4efb\u6765\u6e90" }).click();
  await assertNoOverflow(page, "phone zh-CN pack installer");
  await installed.getByRole("button", { name: "\u79fb\u9664" }).click();
  const confirmDel = page.locator('[data-slot="confirm-dialog"]');
  await confirmDel.waitFor({ state: "visible" });
  await confirmDel.getByRole("button", { name: "\u79fb\u9664" }).click();
  await installed.locator('[data-slot="surface-card"]').waitFor({ state: "detached" });
  await dialog.getByRole("button", { name: "\u5173\u95ed" }).click();
  await dialog.waitFor({ state: "hidden" });
  assertNoErrors();
});
