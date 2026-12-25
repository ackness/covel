import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, startDemoGame, startServer } from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

test("desktop & phone: Russian locale renders localized Home, Settings, and gameplay cleanly with zero overflow, and switching en -> ru persists", async (t) => {
  const server = await startServer(t);

  // 1. Desktop en -> switch to Russian via Settings language dropdown and verify persistence across reload.
  const desk = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop, locale: "en-US" });
  await desk.page.locator("button[aria-label='Settings']").click();
  const langSelect = desk.page.locator("dialog.settings-dialog select[aria-label='Language']");
  await langSelect.waitFor({ state: "visible" });
  await langSelect.selectOption("ru");
  await desk.page.locator("button[aria-label='\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438']").waitFor({ state: "visible" });
  await desk.page.reload();
  await desk.page.locator("button[aria-label='\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438']").waitFor({ state: "visible" });

  // Open Russian Settings and verify localized headings + zero overflow.
  await desk.page.locator("button[aria-label='\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438']").click();
  const ruDialog = desk.page.locator("dialog.settings-dialog");
  await ruDialog.waitFor({ state: "visible" });
  const dialogText = (await ruDialog.textContent()) ?? "";
  assert.match(dialogText, /\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438/);
  assert.match(dialogText, /\u0427\u0442\u0435\u043d\u0438\u0435/);
  assert.match(dialogText, /\u0417\u0432\u0443\u043a/);
  assert.match(dialogText, /\u041c\u043e\u0434\u0435\u043b\u0438/);
  assert.match(dialogText, /\u0414\u0430\u043d\u043d\u044b\u0435/);
  await assertNoOverflow(desk.page, "desktop ru settings");
  await ruDialog.locator(".drawer-head button").click();

  // Start a demo game in Russian and verify Russian gameplay UI.
  await startDemoGame(desk.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await desk.page.locator("main.game form button.primary").textContent(), "\u041e\u0442\u043f\u0440\u0430\u0432\u0438\u0442\u044c");
  const tabs = await desk.page.locator(".side-tabs [role=tab]").allTextContents();
  assert.ok(tabs.includes("\u0417\u0430\u0434\u0430\u043d\u0438\u044f"), `tabs=${tabs.join(",")}`);
  await assertNoOverflow(desk.page, "desktop ru game");
  desk.assertNoErrors();

  // 2. Phone 390x844 ru-RU: auto-detects Russian locale with zero overflow on Home and Settings.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "ru-RU" });
  await phone.page.locator("button[aria-label='\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438']").waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone ru home");
  await phone.page.locator("button[aria-label='\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438']").click();
  await phone.page.locator("dialog.settings-dialog").waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone ru settings");
  const dlg = await phone.page.evaluate(() => {
    const el = document.querySelector("dialog.settings-dialog > .adjust");
    return el ? { sw: el.scrollWidth, cw: el.clientWidth } : null;
  });
  assert.ok(dlg && dlg.sw <= dlg.cw, `phone ru settings dialog overflow: ${JSON.stringify(dlg)}`);
  phone.assertNoErrors();
});
