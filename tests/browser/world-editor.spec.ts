import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Browser } from "playwright";
import { worldsFolder } from "../../cli/packs.ts";
import { VIEWPORTS, assertNoOverflow, launchBrowser, openApp, sendAnswer, startServer, waitForState } from "./harness.ts";

let browser: Browser;

before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

test("schema-driven world editor checks valid/invalid edits, saves atomically, persists across reload, and plays cleanly on desktop and phone", async (t) => {
  const server = await startServer(t);

  // 1. Desktop: built-in world hides Edit world; create a world, open Edit world, edit metadata + schema form, test Check (bad & good), Save, reload & play!
  const desk = await openApp(t, { browser, server, viewport: VIEWPORTS.desktop });
  await desk.page.locator("nav.worlds button", { hasText: "A Letter for the Lighthouse" }).click();
  assert.equal(await desk.page.getByRole("button", { name: "Edit world" }).count(), 0);

  await desk.page.getByRole("button", { name: "Create world" }).click();
  const authorDlg = desk.page.locator("dialog.settings-dialog[open]");
  await authorDlg.waitFor({ state: "visible" });
  await authorDlg.locator("textarea").fill("A brass clocktower overlooking a drowned quay.");
  await authorDlg.locator('input[type="text"]').fill("drowned-quay");
  await authorDlg.getByRole("button", { name: "Apply" }).click();
  await authorDlg.waitFor({ state: "detached" });

  await desk.page.getByRole("button", { name: "Edit world" }).click();
  const ed = desk.page.locator("dialog.editor-dialog[open]");
  await ed.waitFor({ state: "visible" });
  await ed.getByRole("textbox", { name: "World title" }).fill("Drowned Quay Revised");
  await ed.getByRole("textbox", { name: "Summary" }).fill("Edited in the schema-driven world editor.");

  // Enable official.time & edit official.narrator schema form (world prompt + perspective).
  await ed.locator('input[type="checkbox"][value="official.time"]').check();
  const narratorCard = ed.locator("details.getting-ready", { hasText: "Narrator" });
  await narratorCard.locator("textarea").fill("# Drowned Quay Revised\n\nSalt drips from the clock hands.\n");
  await narratorCard.locator("select").first().selectOption({ label: "First person (I)" });

  // Test server-side checkPack error reporting (unknown plot prerequisite) without mutating disk!
  await ed.locator('input[type="checkbox"][value="official.plot"]').check();
  const plotCard = ed.locator('details.getting-ready[data-plugin="official.plot"]');
  await plotCard.locator("> summary").click();
  const pointsGroup = plotCard.locator("fieldset.schema-group", { hasText: "points" });
  await pointsGroup.getByRole("button", { name: "Add" }).first().click();
  await plotCard.getByRole("textbox", { name: "id" }).fill("p1");
  await plotCard.getByRole("textbox", { name: "When" }).fill("The bell rings.");
  // Regression #13: clearing required id temporarily and clicking Add must NOT discard edited When field!
  await plotCard.getByRole("textbox", { name: "id" }).fill("");
  await pointsGroup.getByRole("button", { name: "Add" }).last().click();
  assert.equal(await plotCard.getByRole("textbox", { name: "When" }).first().inputValue(), "The bell rings.");
  assert.equal(await plotCard.getByRole("textbox", { name: "id" }).first().inputValue(), "");
  await pointsGroup.locator("> .schema-fields > .provider-row").last().getByRole("button", { name: "Delete" }).last().click();
  assert.equal(await plotCard.getByRole("textbox", { name: "When" }).first().inputValue(), "The bell rings.");
  await plotCard.getByRole("textbox", { name: "id" }).fill("p1");
  const requiresGroup = plotCard.getByRole("group", { name: "Requires", exact: true });
  await requiresGroup.getByRole("button", { name: "Add" }).click();
  await requiresGroup.locator('input[type="text"]').fill("missing-point");
  await ed.getByRole("button", { name: "Check" }).click();
  await ed.locator(".problem", { hasText: "missing-point" }).waitFor({ state: "visible" });
  // Turn plot back off cleanly and verify Check passes!
  await ed.locator('input[type="checkbox"][value="official.plot"]').uncheck();
  await ed.getByRole("button", { name: "Check" }).click();
  await ed.locator(".editor-ok").waitFor({ state: "visible" });
  await assertNoOverflow(desk.page, "desktop world editor dialog");

  await ed.getByRole("button", { name: "Save" }).click();
  await ed.waitFor({ state: "detached" });
  await desk.page.locator(".hero h1", { hasText: "Drowned Quay Revised" }).waitFor({ state: "visible" });

  // Reload to verify persistence, then start and play a turn verifying official.time tab is active!
  await desk.page.reload();
  await desk.page.locator("nav.worlds button", { hasText: "Drowned Quay Revised" }).click();
  await desk.page.locator(".hero-actions button.action").first().click();
  await desk.page.locator("main.game").waitFor({ state: "visible" });
  await waitForState(desk.page, "idle");
  await desk.page.locator(".side-tabs button", { hasText: "Time" }).waitFor({ state: "visible" });
  await sendAnswer(desk.page, "Listen to the brass pendulum");
  desk.assertNoErrors();

  // 2. Complex bilingual packs (lantern-barrow, last-train, haruka-academy) round-trip through createSchemaForm -> Check -> Save!
  const complexPacks = await mkdtemp(join(tmpdir(), "covel-g3-complex-"));
  t.after(() => rm(complexPacks, { recursive: true, force: true }));
  for (const builtin of ["lantern-barrow", "last-train", "haruka-academy"]) {
    await cp(join(worldsFolder, builtin), join(complexPacks, `copy-${builtin}`), { recursive: true });
  }
  const complexServer = await startServer(t, { args: ["--packs", complexPacks] });
  const complex = await openApp(t, { browser, server: complexServer, viewport: VIEWPORTS.desktop });
  for (const label of ["Lantern Barrow", "Last Train", "Haruka Academy"]) {
    // findPacks lists built-in worlds before packsDir copies, so .last() selects the editable copy.
    await complex.page.locator("nav.worlds button", { hasText: label }).last().click();
    await complex.page.getByRole("button", { name: "Edit world" }).click();
    const ced = complex.page.locator("dialog.editor-dialog[open]");
    await ced.waitFor({ state: "visible" });
    await ced.getByRole("textbox", { name: "World title" }).fill(`${label} Copy`);
    await ced.getByRole("button", { name: "Check" }).click();
    await ced.locator(".editor-ok").waitFor({ state: "visible" });
    await ced.getByRole("button", { name: "Save" }).click();
    await ced.waitFor({ state: "detached" });
    await complex.page.locator(".hero h1", { hasText: `${label} Copy` }).waitFor({ state: "visible" });
  }
  complex.assertNoErrors();

  // 3. Phone zh-CN: localized Edit world dialog renders cleanly with zero overflow.
  const phone = await openApp(t, { browser, server, viewport: VIEWPORTS.phone, locale: "zh-CN" });
  await phone.page.locator("nav.worlds button", { hasText: "Drowned Quay Revised" }).click();
  await phone.page.getByRole("button", { name: "\u7f16\u8f91\u4e16\u754c" }).click();
  const phoneEd = phone.page.locator("dialog.editor-dialog[open]");
  await phoneEd.waitFor({ state: "visible" });
  await phoneEd.getByRole("button", { name: "\u6821\u9a8c" }).click();
  await phoneEd.locator(".editor-ok").waitFor({ state: "visible" });
  await assertNoOverflow(phone.page, "phone zh-CN world editor dialog");
  await phoneEd.getByRole("button", { name: "\u5173\u95ed" }).click();
  phone.assertNoErrors();
});
