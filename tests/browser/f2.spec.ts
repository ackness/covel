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

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("web page ignores scene views and sound blocks cleanly without empty tabs, folds, hidden composer or media requests", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-f2-browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const probeDir = join(packsDir, "f2probe");
  const bgmDir = join(packsDir, "f2bgm");
  const gamesPath = join(root, "games.db");
  await mkdir(probeDir, { recursive: true });
  await mkdir(bgmDir, { recursive: true });

  await writeFile(join(bgmDir, "plugin.json"), JSON.stringify({
    id: "ann.bgm",
    title: { en: "BGM Only" },
    summary: { en: "Sound-only panel plugin" },
  }));
  await writeFile(join(bgmDir, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    export default definePlugin({ id: "ann.bgm" }).provide(view, {
      show: async () => [{ place: "panel", block: { type: "sound", asset: "f2probe/panel.ogg", loop: true } }],
    });
  `);

  await writeFile(join(probeDir, "plugin.json"), JSON.stringify({
    id: "ann.f2",
    title: { en: "F2 Probe" },
    summary: { en: "Scene, sound and player settings" },
  }));
  await writeFile(join(probeDir, "world.json"), JSON.stringify({
    title: { en: "F2 Browser World" },
    main: "official.narrator",
    plugins: ["official.narrator", "ann.f2", "ann.bgm"],
    settings: { "official.narrator": { world: "Mist hangs over the harbour." } },
  }));
  await writeFile(join(probeDir, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    import { review } from "#contracts/review";
    import { z } from "zod";
    export default definePlugin({
      id: "ann.f2",
      settings: z.strictObject({
        tone: z.enum(["calm", "tense"]).default("calm").meta({ player: true }),
      }),
    })
      .provide(review, {
        async review(_, ctx) {
          await ctx.show({ type: "sound", asset: "f2probe/chime.ogg" });
          return null;
        },
      })
      .provide(view, {
        show: async (_, ctx) => [
          { place: "scene", block: { type: "card", title: "STAGE-BG", image: "f2probe/bg.webp" } },
          { place: "scene", block: { type: "card", title: "STAGE-CAST", image: "f2probe/cast.webp" } },
          { place: "scene", block: { type: "sound", asset: "f2probe/bgm.ogg", loop: true } },
          { place: "focus", block: { type: "sound", asset: "f2probe/focus.ogg", loop: true } },
          { place: "ideas", block: { type: "choices", options: [{ label: "Listen closely", call: "main@1/respond", input: { text: "Listen closely" } }] } },
          { place: "panel", block: { type: "text", text: "tone=" + ctx.settings.tone } },
        ],
      });
  `);
  await writeFile(join(root, "trusted.json"), JSON.stringify({
    "ann.f2": consent(snapshot(probeDir).digest, []),
    "ann.bgm": consent(snapshot(bgmDir).digest, []),
  }));

  const server = await startServer(t, { args: ["--packs", packsDir, "--games", gamesPath] });
  const { page, assertNoErrors } = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  const mediaRequests: string[] = [];
  page.on("request", (req) => {
    if (/\.(ogg|mp3|wav)$|\/f2probe\/(bg|cast)\.webp/.test(req.url())) mediaRequests.push(req.url());
  });

  await page.locator('[data-slot="world-selector"] button', { hasText: "F2 Browser World" }).click();
  await page.locator('[data-slot="home-hero"] button:has(svg.lucide-play)').first().click();
  await page.locator(".game").waitFor({ state: "visible" });
  assert.equal(await waitForState(page, "idle"), "idle");

  // Sound-only panel plugin produces no tab; scene cards and sound assets never appear in DOM.
  const tabLabels = await page.locator('[data-slot="side-panel"] [role="tab"]').allTextContents();
  assert.ok(tabLabels.includes("F2 Probe"), `tabs=${tabLabels.join(",")}`);
  assert.equal(tabLabels.includes("BGM Only"), false, "sound-only plugin must not create an empty tab");
  assert.equal(await page.locator(".turn-updates").count(), 0, "sound-only turn update must not create a fold");
  assert.equal(await page.locator(".game form").isVisible(), true, "sound-only focus must not hide composer");
  assert.equal(await page.locator(".focus.ideas button", { hasText: "Listen closely" }).isVisible(), true, "sound-only focus must not hide ideas");
  const bodyText = await page.locator("body").innerText();
  assert.doesNotMatch(bodyText, /STAGE-BG|STAGE-CAST|chime\.ogg|bgm\.ogg|panel\.ogg|focus\.ogg/);
  assert.match((await page.locator('[data-slot="side-panel"] .side-body').textContent()) ?? "", /tone=calm/);

  // Playing a turn with a sound show still creates no empty fold or media requests.
  await sendAnswer(page, "Listen closely");
  assert.equal(await page.locator(".turn-updates").count(), 0);
  assert.deepEqual(mediaRequests, []);

  // Calling kernel@1/change set updates the setting, displays the notice, and undo reverts it.
  const gameId = decodeURIComponent(new URL(page.url()).hash.slice(2));
  const changed = await page.evaluate(async (id) => {
    const res = await fetch(`/games/${encodeURIComponent(id)}/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "kernel@1/change", input: { set: { "ann.f2": { tone: "tense" } } }, request: "pw-set-1" }),
    });
    return res.json();
  }, gameId);
  assert.equal(changed.ok, true);
  await page.waitForFunction(() => (document.querySelector('[data-slot="side-panel"] .side-body')?.textContent ?? "").includes("tone=tense"));
  assert.match((await page.locator(".story").textContent()) ?? "", /Updated F2 Probe/);

  await page.locator('.game header [data-slot="dropdown-menu-trigger"]').click();
  await page.getByRole("menuitem", { name: "Undo" }).click();
  await page.waitForFunction(
    () =>
      document.documentElement.dataset.state === "idle" &&
      (document.querySelector('[data-slot="side-panel"] .side-body')?.textContent ?? "").includes("tone=calm") &&
      !(document.querySelector(".story")?.textContent ?? "").includes("Updated F2 Probe"),
  );

  await page.setViewportSize(VIEWPORTS.phone);
  await assertNoOverflow(page, "phone f2 game");
  assert.deepEqual(mediaRequests, []);
  assertNoErrors();
});
