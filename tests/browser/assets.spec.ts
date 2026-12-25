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
  openGameSettings,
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
  await page.locator('[data-slot="world-selector"] button', { hasText: "Harbour Atelier" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");

  // Trigger a pending image card and verify live placeholder appears before bytes arrive.
  await sendAnswer(page, "Please sketch the pier");
  const slot = page.locator('[data-asset-id][data-state="pending"]').first();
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
  const readySlot = page.locator(`img[data-asset-id="${assetId}"][data-state="ready"]`);
  await readySlot.waitFor({ state: "visible" });
  assert.ok(await readySlot.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0));

  // Failed asset renders clean fallback without triggering any HTTP>=400 error.
  await sendAnswer(page, "Try a broken sketch");
  await page.locator('[data-asset-id][data-state="failed"]').first().waitFor({ state: "visible" });

  // Open Game Settings drawer -> upload portrait -> thumbnail appears -> Add to cast -> undo reverts cleanly.
  const drawer = await openGameSettings(page);
  const portraits = drawer.locator("section", { hasText: "Portraits" });
  await portraits.getByRole("textbox").fill("Mio");
  await portraits.locator('input[type="file"]').setInputFiles({
    name: "mio.png",
    mimeType: "image/png",
    buffer: PNG,
  });
  const thumb = portraits.locator('[data-slot="surface-card"] img[data-state="ready"]').first();
  await thumb.waitFor({ state: "visible" });
  assert.ok(await thumb.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0));
  await assertNoOverflow(page, "desktop game drawer with portrait");

  const addCastCall = page.waitForResponse((res) => res.request().method() === "POST" && res.url().includes("/call") && res.status() === 200);
  await portraits.getByRole("button", { name: "Add to cast" }).click();
  await addCastCall;
  assert.equal(await drawer.isVisible(), true, "game settings drawer stays open after adding portrait to cast");
  await drawer.getByRole("button", { name: "Close" }).click();
  await drawer.waitFor({ state: "hidden" });
  await page.locator(".story .message", { hasText: "Added Scene" }).last().waitFor({ state: "visible" });
  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await page.getByRole("menuitem", { name: "Undo" }).click();
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await page.locator(".story .message", { hasText: "Added Scene" }).waitFor({ state: "detached" });
  assert.equal(await waitForState(page, "idle"), "idle");
  assertNoErrors();

  // Invalid upload (SVG) is rejected cleanly by the server with a localized inline error.
  const bad = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true, path: `/#/${encodeURIComponent(gameId)}` });
  await bad.page.locator(".game").waitFor({ state: "visible" });
  const badDrawer = await openGameSettings(bad.page);
  const badPortraits = badDrawer.locator("section", { hasText: "Portraits" });
  await badPortraits.locator('input[type="file"]').setInputFiles({
    name: "evil.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from("<svg><script>alert(1)</script></svg>"),
  });
  await badPortraits.getByRole("alert").waitFor({ state: "visible" });

  // 2. Phone zh-CN: localized drawer & uploaded portrait without overflow, zero errors.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN", path: `/#/${encodeURIComponent(gameId)}` });
  await phone.page.locator(".game").waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN game");
  const phoneDrawer = await openGameSettings(phone.page);
  await phoneDrawer.locator('[data-slot="surface-card"] img[data-state="ready"]').first().waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN portrait drawer");
  phone.assertNoErrors();
});
