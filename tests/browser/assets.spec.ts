import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { consent, snapshot } from "../../cli/plugins.ts";
import {
  VIEWPORTS,
  assertNoOverflow,
  launchBrowser,
  openApp,
  sendAnswer,
  startServer,
  waitForState,
} from "./harness.ts";

// Valid 2x2 PNG bytes (visually non-empty portrait).
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVQI12P4z8DAwMAAAwAB/wH9r76mAAAAAElFTkSuQmCC",
  "base64",
);

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("asset placeholder swaps to ready image, failed asset clears cleanly, and portrait upload works on desktop and phone", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-d5-browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const packDir = join(packsDir, "atelier");
  const gamesPath = join(root, "games.db");
  await mkdir(packDir, { recursive: true });

  await writeFile(join(packDir, "plugin.json"), JSON.stringify({
    id: "ann.sketch",
    title: { en: "Sketcher", zh: "\u63d2\u753b\u5e08" },
    summary: { en: "Reserves pending images", zh: "\u9884\u7559\u5f85\u751f\u6210\u56fe\u7247" },
    uses: ["assets@1"],
  }));
  await writeFile(join(packDir, "index.ts"), `
    import { definePlugin } from "#kernel";
    import { assets } from "#contracts/assets";
    import { review } from "#contracts/review";
    export default definePlugin({ id: "ann.sketch", uses: { assets } }).provide(review, {
      async review({ news }, ctx) {
        if (news.includes("sketch")) {
          const info = await ctx.use.assets.reserve({ kind: "image", label: "Harbour sketch" });
          await ctx.show({ type: "card", title: "Harbour sketch", image: info.id });
        }
        if (news.includes("broken")) {
          const info = await ctx.use.assets.reserve({ kind: "image", label: "Broken sketch" });
          await ctx.use.assets.fail({ id: info.id, reason: "offline" });
          await ctx.show({ type: "card", title: "Broken sketch", image: info.id });
        }
        return null;
      },
    });
  `);
  await writeFile(join(packDir, "world.json"), JSON.stringify({
    title: { en: "Harbour Atelier", zh: "\u6e2f\u6e7e\u753b\u5ba4" },
    summary: { en: "A seaside studio.", zh: "\u6d77\u8fb9\u753b\u5ba4\u3002" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.scene", "ann.sketch"],
    settings: {
      "official.narrator": { world: "Sunlight fills the seaside studio." },
      "official.scene": { places: [{ id: "studio", name: "Studio" }], start: { place: "studio", present: [] } },
    },
  }));
  await writeFile(join(root, "trusted.json"), JSON.stringify({
    "ann.sketch": consent(snapshot(packDir).digest, ["assets@1"]),
  }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath] });

  // 1. Desktop dark EN: pending placeholder -> ready image swap + failed fallback + portrait upload -> Add to cast -> undo.
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await page.locator("nav.worlds button", { hasText: "Harbour Atelier" }).click();
  await page.locator(".hero-actions button.action").first().click();
  await page.locator("main.game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");

  // Trigger a pending image card and verify live placeholder appears before bytes arrive.
  await sendAnswer(page, "Please sketch the pier");
  const slot = page.locator('.asset-slot[data-state="pending"]').first();
  await slot.waitFor({ state: "visible" });
  const assetId = await slot.getAttribute("data-asset-id");
  assert.ok(assetId && /^asset-[a-z0-9]+$/.test(assetId));

  // Finalize the pending asset via assets@1/put; placeholder must swap cleanly to <img> with loaded pixels!
  const gameId = decodeURIComponent(new URL(page.url()).hash.slice(2));
  const putRes = await fetch(`${server.url}/games/${encodeURIComponent(gameId)}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "assets@1/put",
      input: { id: assetId, mime: "image/png", data: PNG.toString("base64") },
      request: "d5-put-1",
    }),
  });
  assert.equal(putRes.status, 200);
  const readySlot = page.locator(`.asset-slot[data-asset-id="${assetId}"][data-state="ready"] img`);
  await readySlot.waitFor({ state: "visible" });
  assert.ok(await readySlot.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0));

  // Failed asset renders clean fallback without triggering any HTTP>=400 error.
  await sendAnswer(page, "Try a broken sketch");
  await page.locator('.asset-slot[data-state="failed"]').first().waitFor({ state: "visible" });

  // Open Game Settings drawer -> upload portrait -> thumbnail appears -> Add to cast -> undo reverts cleanly.
  await page.locator("nav.rail button.rail-item", { hasText: "Plugins" }).click();
  await page.locator("dialog.side-drawer[open]").waitFor({ state: "visible" });
  await page.locator(".portrait-upload input[type='text']").fill("Mio");
  await page.locator(".portrait-upload input[type='file']").setInputFiles({
    name: "mio.png",
    mimeType: "image/png",
    buffer: PNG,
  });
  const thumb = page.locator(".portrait-item img").first();
  await thumb.waitFor({ state: "visible" });
  assert.ok(await thumb.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0));
  await assertNoOverflow(page, "desktop game drawer with portrait");

  await page.locator(".portrait-item button", { hasText: "Add to cast" }).click();
  await page.locator("dialog.side-drawer[open]").waitFor({ state: "hidden" });
  await page.locator(".story .message", { hasText: "Added Scene" }).last().waitFor({ state: "visible" });
  await page.locator("details.menu > summary").click();
  await page.getByRole("button", { name: "Undo" }).click();
  await page.locator(".story .message", { hasText: "Added Scene" }).waitFor({ state: "detached" });
  assert.equal(await waitForState(page, "idle"), "idle");
  assertNoErrors();

  // Invalid upload (SVG) is rejected cleanly by the server with a localized inline error.
  const bad = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true, path: `/#/${encodeURIComponent(gameId)}` });
  await bad.page.locator("main.game").waitFor({ state: "visible" });
  await bad.page.locator("nav.rail button.rail-item", { hasText: "Plugins" }).click();
  await bad.page.locator("dialog.side-drawer[open]").waitFor({ state: "visible" });
  await bad.page.locator(".portrait-upload input[type='file']").setInputFiles({
    name: "evil.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from("<svg><script>alert(1)</script></svg>"),
  });
  await bad.page.locator(".drawer-section .models-status.problem").waitFor({ state: "visible" });

  // 2. Phone zh-CN: localized drawer & uploaded portrait without overflow, zero errors.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN", path: `/#/${encodeURIComponent(gameId)}` });
  await phone.page.locator("main.game").waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN game");
  await phone.page.locator('header.topbar button[aria-haspopup="dialog"]').click();
  await phone.page.locator("dialog.side-drawer[open]").waitFor({ state: "visible" });
  await phone.page.locator(".portrait-item img").first().waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN portrait drawer");
  phone.assertNoErrors();
});
