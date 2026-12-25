import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, openGlobalSettings, startServer } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("public mode keeps two browser visitors completely isolated across desktop and phone", async (t) => {
  const server = await startServer(t, { args: ["--public"] });

  // Visitor A (desktop, en-US) starts a game and plays one step.
  const visitorA = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });
  // No first-time model setup guide in public mode; Begin is immediately clickable.
  assert.equal(await visitorA.page.locator('[data-slot="model-guide"]').count(), 0);
  await visitorA.page.getByRole("button", { name: "Begin" }).click();
  await visitorA.page.locator(".game").waitFor({ state: "visible" });
  const gameA = visitorA.page.url().split("#/")[1]!;
  assert.ok(gameA, "expected game id in URL hash");
  await assertNoOverflow(visitorA.page, "public desktop game");

  // Reload home: Visitor A sees their own game in Continue.
  await visitorA.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await visitorA.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  await visitorA.page.getByRole("button", { name: "Continue latest" }).waitFor({ state: "visible" });

  // Visitor B (separate browser context, phone 390x844, zh-CN) sees zero games from Visitor A.
  const visitorB = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  assert.equal(await visitorB.page.locator('[data-slot="saves-list"] [data-game-id]').count(), 0);
  await assertNoOverflow(visitorB.page, "public phone home");

  // Visitor B starts their own isolated game cleanly.
  await visitorB.page.getByRole("button", { name: "\u5f00\u59cb" }).click();
  await visitorB.page.locator(".game").waitFor({ state: "visible" });
  const gameB = visitorB.page.url().split("#/")[1]!;
  assert.ok(gameB && gameB !== gameA);
  await assertNoOverflow(visitorB.page, "public phone game");

  // Settings -> Models is strictly read-only in public mode (no Save button).
  await visitorB.page.goto(server.url, { waitUntil: "domcontentloaded" });
  await visitorB.page.locator('[data-slot="home-view"]').waitFor({ state: "visible" });
  const dialog = await openGlobalSettings(visitorB.page, "\u6a21\u578b");
  assert.equal(await dialog.getByRole("button", { name: "\u4fdd\u5b58" }).count(), 0);
  await assertNoOverflow(visitorB.page, "public phone settings");

  visitorA.assertNoErrors();
  visitorB.assertNoErrors();
});
