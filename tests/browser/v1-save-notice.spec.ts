import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, startServer } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

const V1_SAVE = Buffer.from(JSON.stringify({
  format: "covel-player-archive",
  schemaVersion: 1,
  exportedAt: "2026-01-01T00:00:00.000Z",
  session: { id: "s1", worldId: "mistport", status: "active", phase: "playing", locale: "en", activePlugins: [], completedPlayerTurns: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", metadata: {} },
  world: null,
  characters: [],
  messages: [],
  playerInputs: [],
  turns: [],
  completedPlayerTurns: [],
  pluginState: [],
}));

test("desktop & phone: uploading a Covel V1 save shows a clear localized notice in English and Chinese without creating a game", async (t) => {
  const server = await startServer(t);

  // Desktop en: uploading V1 save displays clear V1 notice, non-V1 junk displays invalid_save.
  const desk = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, allowHttpErrors: true });
  await desk.page.locator(".hero-actions input[type='file']").setInputFiles({
    name: "covel-v1-save.json",
    mimeType: "application/json",
    buffer: V1_SAVE,
  });
  const problem = desk.page.locator("section.hero > p.problem").last();
  await problem.waitFor({ state: "visible" });
  assert.match((await problem.textContent()) ?? "", /Covel V1 save and cannot be converted/i);
  assert.equal(await desk.page.locator("nav.games a").count(), 0);
  await assertNoOverflow(desk.page, "desktop v1 save notice");

  await desk.page.locator(".hero-actions input[type='file']").setInputFiles({
    name: "bad.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ random: 123 })),
  });
  await desk.page.waitForFunction(() => (document.querySelector("section.hero > p.problem:last-of-type")?.textContent ?? "").includes("not a valid Covel saved game"));
  assert.deepEqual(desk.errors.filter((e) => !e.includes("status of 400")), []);

  // Phone 390x844 zh-CN: uploading V1 save shows localized Chinese notice with zero overflow.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN", allowHttpErrors: true });
  await phone.page.locator(".hero-actions input[type='file']").setInputFiles({
    name: "covel-v1-save.json",
    mimeType: "application/json",
    buffer: V1_SAVE,
  });
  await phone.page.waitForFunction(() => (document.querySelector("section.hero > p.problem:last-of-type")?.textContent ?? "").includes("Covel V1"));
  assert.match((await phone.page.locator("section.hero > p.problem").last().textContent()) ?? "", /Covel V1.*\u65e0\u6cd5\u81ea\u52a8\u8f6c\u6362/);
  await assertNoOverflow(phone.page, "phone v1 save notice zh-CN");
  assert.deepEqual(phone.errors.filter((e) => !e.includes("status of 400")), []);
});
