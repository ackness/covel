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

test("public mode keeps two browser visitors completely isolated across desktop and phone", async (t) => {
  const server = await startServer(t, { args: ["--public"] });

  // Visitor A (desktop, en-US) starts a game and plays one step.
  const visitorA = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });
  // No first-time model setup guide in public mode; Begin is immediately clickable.
  assert.equal(await visitorA.page.locator(".model-guide").count(), 0);
  await visitorA.page.getByRole("button", { name: "Begin" }).click();
  await visitorA.page.locator("main.game").waitFor({ state: "visible" });
  const gameA = visitorA.page.url().split("#/")[1]!;
  assert.ok(gameA, "expected game id in URL hash");
  await assertNoOverflow(visitorA.page, "public desktop game");

  // Reload home: Visitor A sees their own game in Continue.
  await visitorA.page.goto(server.url);
  await visitorA.page.locator("main.home").waitFor({ state: "visible" });
  await visitorA.page.getByRole("link", { name: "Continue latest" }).waitFor({ state: "visible" });

  // Visitor B (separate browser context, phone 390x844, zh-CN) sees zero games from Visitor A.
  const visitorB = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  assert.equal(await visitorB.page.locator("a", { hasText: /继续|Continue/ }).count(), 0);
  await assertNoOverflow(visitorB.page, "public phone home");

  // Visitor B starts their own isolated game cleanly.
  await visitorB.page.getByRole("button", { name: "开始" }).click();
  await visitorB.page.locator("main.game").waitFor({ state: "visible" });
  const gameB = visitorB.page.url().split("#/")[1]!;
  assert.ok(gameB && gameB !== gameA);
  await assertNoOverflow(visitorB.page, "public phone game");

  // Settings -> Models is strictly read-only in public mode (no Save button).
  await visitorB.page.goto(server.url);
  await visitorB.page.locator("main.home").waitFor({ state: "visible" });
  await visitorB.page.getByRole("button", { name: "设置" }).click();
  const dialog = visitorB.page.getByRole("dialog", { name: "设置" });
  await dialog.waitFor({ state: "visible" });
  assert.equal(await dialog.getByRole("button", { name: "保存" }).count(), 0);
  await assertNoOverflow(visitorB.page, "public phone settings");

  visitorA.assertNoErrors();
  visitorB.assertNoErrors();
});
