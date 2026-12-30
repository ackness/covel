import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import type { Browser } from "playwright";
import { BROWSER_CONCURRENCY, VIEWPORTS, assertNoOverflow, launchBrowser, openApp, openGlobalSettings, startDemoGame, startServer } from "./harness.ts";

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

const forecastSpec = "covel-ai/weather@" + "a".repeat(40) + "#examples/forecast";
function v3Zip(tag: string) {
  return makeTestZip([
    {
      name: "pack/plugins/lantern/plugin.json",
      data: JSON.stringify({
        id: "ann.lantern",
        title: { en: `Lantern ${tag}`, zh: `\u706f\u7b3c ${tag}` },
        summary: { en: "Harbor lantern." },
        uses: ["facts@1", "model@1"],
      }),
      deflate: true,
    },
    { name: "pack/plugins/lantern/texts/en/texts.json", data: JSON.stringify({ title: "Lantern", glow: "Glow" }), deflate: true },
    { name: "pack/plugins/lantern/texts/zh/texts.json", data: JSON.stringify({ title: "\u706f\u7b3c", glow: "\u5149\u8292" }), deflate: true },
    {
      name: "pack/plugins/lantern/index.ts",
      data: `import { definePlugin, view, every } from "#kernel";
import { facts } from "#contracts/facts";
import { model } from "#contracts/model";
export default definePlugin({ id: "ann.lantern", uses: { facts: every(facts), model } }).provide(view, {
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
        pluginSources: { "ann.forecast": forecastSpec },
        settings: { "official.narrator": { world: "Lanterns line the sea wall." } },
      }),
      deflate: true,
    },
  ]);
}

describe("packs-permissions", { concurrency: BROWSER_CONCURRENCY }, () => {
let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop: V1 ZIP refusal, pack ZIP install, A7 permissions/digest/changed-confirm/revoke, replace ZIP, trusted sources, catalog refusal, and remove", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-packs-perms-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const v1Path = join(dir, "old-v1.zip");
  const v3Path1 = join(dir, "lantern.zip");
  const v3Path2 = join(dir, "lantern-v2.zip");
  await writeFile(v1Path, makeTestZip([{ name: "v1/world.yaml", data: "name: V1\n" }, { name: "v1/WORLD.md", data: "# V1\n" }]));
  await writeFile(v3Path1, v3Zip("v1"));
  await writeFile(v3Path2, v3Zip("v2"));

  const server = await startServer(t, { args: ["--games", join(dir, "games.db"), "--packs", join(dir, "packs")] });

  // 1. Default empty Permissions state + V1 ZIP refusal.
  const v1 = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  const v1Dialog = await openGlobalSettings(v1.page, "Permissions");
  assert.equal(await v1Dialog.locator('[data-slot="surface-card"]').count(), 0);
  await v1Dialog.getByRole("tab", { name: "Install packs" }).click();
  await v1Dialog.locator('input[type="file"][aria-label="Install ZIP"]').setInputFiles(v1Path);
  await v1Dialog.getByText(/Covel V1 pack/i).waitFor({ state: "visible" });
  assert.equal(await v1Dialog.locator("section", { hasText: "Installed packs" }).locator('[data-slot="surface-card"]').count(), 0);
  await v1Dialog.getByRole("button", { name: "Close" }).click();

  // 2. Pack ZIP install -> inspect A7 contracts, risk notices & 64-hex SHA-256 digest -> grant consent -> persists across reload -> play.
  const { page, assertClean } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const dialog = await openGlobalSettings(page, "Install packs");
  await dialog.locator('input[type="file"][aria-label="Install ZIP"]').setInputFiles(v3Path1);
  const installed = dialog.locator("section", { hasText: "Installed packs" });
  await installed.locator('[data-slot="surface-card"]', { hasText: "Lantern Cove v1" }).waitFor({ state: "visible" });

  await installed.getByText(/Plugins.*ann\.lantern/).waitFor();
  await dialog.getByRole("tab", { name: "Permissions" }).click();
  const permCard = dialog.locator('[data-slot="surface-card"]', { hasText: "Lantern v1" });
  await permCard.getByText("Untrusted", { exact: true }).waitFor({ state: "visible" });
  await permCard.getByText("facts@1", { exact: true }).waitFor({ state: "visible" });
  await permCard.getByText("model@1", { exact: true }).waitFor({ state: "visible" });
  await permCard.getByText(/spend money/i).waitFor({ state: "visible" });
  await permCard.getByText(/story secrets/i).waitFor({ state: "visible" });
  await permCard.getByRole("button", { name: /Digest:/ }).click();
  assert.match((await permCard.locator("code").textContent()) ?? "", /^[a-f0-9]{64}$/);
  await permCard.getByRole("button", { name: "Grant consent" }).click();
  await permCard.getByText("Trusted", { exact: true }).waitFor({ state: "visible" });
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "hidden" });

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await startDemoGame(page, { world: "Lantern Cove v1", intro: "Walk the pier" });
  assert.ok(((await page.locator(".side-body").textContent()) ?? "").includes("v1"));

  // 3. Replace ZIP with v2 -> Permissions flips to Changed -> confirm re-grant -> revoke & verify persistence across reload.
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
  const changedCard = dialog2.locator('[data-slot="surface-card"]', { hasText: "Lantern v2" });
  await changedCard.getByText("Changed", { exact: true }).waitFor({ state: "visible" });
  await changedCard.getByText(/changed since last consent/i).waitFor({ state: "visible" });
  await changedCard.getByRole("button", { name: "Grant consent" }).click();
  const confirm = page.locator('[data-slot="confirm-dialog"]');
  await confirm.getByText("Allow this changed version?").waitFor({ state: "visible" });
  await confirm.getByRole("button", { name: "Confirm" }).click();
  await changedCard.getByText("Trusted", { exact: true }).waitFor({ state: "visible" });

  await changedCard.getByRole("button", { name: "Revoke" }).click();
  await confirm.waitFor({ state: "visible" });
  await confirm.getByRole("button", { name: "Revoke" }).click();
  await changedCard.getByText("Untrusted", { exact: true }).waitFor({ state: "visible" });

  // 4. Trusted sources + V1 catalog refusal + Remove pack + background ZIP install refresh after Settings close.
  await dialog2.getByRole("tab", { name: "Install packs" }).click();
  await dialog2.getByRole("button", { name: "Trusted sources" }).click();
  await dialog2.getByRole("textbox", { name: "github:owner/* or https://..." }).fill("github:demo-author/*");
  await dialog2.getByRole("button", { name: "Add" }).click();
  await dialog2.getByText("github:demo-author/*").waitFor({ state: "visible" });

  const v1CatSrv = createServer((_, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({ entries: [{ id: "clockwork-market", title: "Clockwork Market", repository: "covel-ai/covel-worlds", sourceRef: "main" }] }),
    );
  });
  await new Promise<void>((resolve) => v1CatSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((done) => { v1CatSrv.closeAllConnections(); v1CatSrv.close(() => done()); }));
  const v1CatBase = `http://127.0.0.1:${(v1CatSrv.address() as AddressInfo).port}`;
  await dialog2.getByRole("textbox", { name: "github:owner/* or https://..." }).fill(v1CatBase);
  await dialog2.getByRole("button", { name: "Add" }).click();
  await dialog2.getByRole("textbox", { name: /owner\/repo/i }).fill(`${v1CatBase}/catalog.json`);
  await dialog2.getByRole("button", { name: "Install", exact: true }).click();
  const catRow = dialog2.locator("div", { hasText: "Clockwork Market" }).filter({ hasText: "Unsupported archive format" }).last();
  await catRow.waitFor({ state: "visible" });
  assert.equal(await catRow.getByRole("button", { name: "Install" }).count(), 0);

  await installed2.getByRole("button", { name: "Remove" }).click();
  await confirm.waitFor({ state: "visible" });
  await confirm.getByRole("button", { name: "Remove" }).click();
  await installed2.locator('[data-slot="surface-card"]').waitFor({ state: "detached" });
  await dialog2.getByRole("tab", { name: "Permissions" }).click();
  assert.equal(await dialog2.locator('[data-slot="surface-card"]').count(), 0);
  await dialog2.getByRole("tab", { name: "Install packs" }).click();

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
  await assertClean();
});

test("phone 390px zh-CN: localized pack installer, permissions digest, trusted sources, and remove fit with 0px overflow", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-packs-phone-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const v3Path = join(dir, "lantern.zip");
  await writeFile(v3Path, v3Zip("v1"));
  const { page, assertClean } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--games", join(dir, "games.db"), "--packs", join(dir, "packs")] },
  });

  const dialog = await openGlobalSettings(page, "\u5b89\u88c5\u6269\u5c55\u5305");
  await dialog.locator('input[type="file"][aria-label="\u5b89\u88c5 ZIP"]').setInputFiles(v3Path);
  const installed = dialog.locator("section", { hasText: "\u5df2\u5b89\u88c5\u7684\u6269\u5c55\u5305" });
  await installed.locator('[data-slot="surface-card"]', { hasText: "\u706f\u7b3c\u6e7e v1" }).waitFor({ state: "visible" });
  const download = installed.getByRole("button", { name: "\u4e0b\u8f7d ann.forecast" });
  const confirmDownload = page.locator('[data-slot="confirm-dialog"]');
  const sent: unknown[] = [];
  await page.route("**/packs/install?*", async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });
  await download.click();
  await confirmDownload.getByText(new RegExp(forecastSpec)).waitFor({ state: "visible" });
  await confirmDownload.getByText(/\u9644\u52a0\u63d2\u4ef6/).waitFor();
  await assertNoOverflow(page, "phone zh-CN external plugin confirmation");
  await page.setViewportSize({ width: 568, height: 260 });
  await assertNoOverflow(page, "landscape external plugin confirmation");
  await confirmDownload.getByRole("button", { name: "\u53d6\u6d88" }).click();
  assert.deepEqual(sent, []);
  await page.setViewportSize(VIEWPORTS.phone);
  await download.click();
  await confirmDownload.getByRole("button", { name: "\u4e0b\u8f7d" }).click();
  await dialog.getByText(/\u5df2\u5b89\u88c5 ann.forecast/).first().waitFor({ state: "visible" });
  assert.deepEqual(sent, [{ kind: "dependency", world: "lantern", expectedPluginId: "ann.forecast", spec: forecastSpec, confirmed: true }]);
  await dialog.getByRole("tab", { name: "\u6743\u9650" }).click();
  const card = dialog.locator('[data-slot="surface-card"]', { hasText: "\u706f\u7b3c v1" });
  await card.getByText("\u672a\u4fe1\u4efb", { exact: true }).waitFor({ state: "visible" });
  await card.getByRole("button", { name: /\u6458\u8981/ }).click();
  await assertNoOverflow(page, "phone zh-CN permissions");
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
  await assertClean();
});
});
