import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Browser } from "playwright";
import {
  VIEWPORTS,
  assertInViewport,
  assertNoOverflow,
  launchBrowser,
  openApp,
  startDemoGame,
  toggleColorMode,
} from "./harness.ts";

let browser: Browser;

before(async () => {
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
});

async function makeRelationsPack(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covel-b3-browser-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worldDir = join(dir, "harbor-web");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Harbor Web", zh: "\u6e2f\u53e3\u5173\u7cfb\u7f51" },
      summary: { en: "Factions and shifting loyalties.", zh: "\u6d3e\u7cfb\u4e0e\u53d8\u5e7b\u7684\u5fe0\u8bda\u3002" },
      main: "official.narrator",
      plugins: ["official.narrator", "official.relations"],
      settings: {
        "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.relations": {
          entities: { file: { en: "entities.en.json", zh: "entities.zh.json" } },
          relations: { file: { en: "relations.en.json", zh: "relations.zh.json" } },
        },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "Mist curls across the harbor.");
  await writeFile(join(worldDir, "world.zh.md"), "\u6d53\u96fe\u7b3c\u7f69\u7740\u6e2f\u53e3\u3002");
  await writeFile(
    join(worldDir, "entities.en.json"),
    JSON.stringify([
      { id: "su", name: "Su Yao", kind: "person", about: "Harbor clerk" },
      { id: "lin", name: "Captain Lin", kind: "person", about: "Smuggler skipper" },
      { id: "guild", name: "Tide Guild", kind: "faction", about: "Dockside merchants" },
      { id: "fangs", name: "Salt Fangs", kind: "faction", about: "Rival smugglers" },
      { id: "mole", name: "Hidden Mole", kind: "person", hidden: true },
    ]),
  );
  await writeFile(
    join(worldDir, "entities.zh.json"),
    JSON.stringify([
      { id: "su", name: "\u82cf\u7a88", kind: "person", about: "\u6e2f\u52a1\u4e66\u8bb0" },
      { id: "lin", name: "\u6797\u8239\u957f", kind: "person", about: "\u8d70\u79c1\u8239\u957f" },
      { id: "guild", name: "\u6f6e\u6c50\u5546\u4f1a", kind: "faction", about: "\u7801\u5934\u5546\u4eba" },
      { id: "fangs", name: "\u76d0\u7259\u5e2e", kind: "faction", about: "\u5bf9\u624b\u5e2e\u6d3e" },
      { id: "mole", name: "\u6697\u7ebf", kind: "person", hidden: true },
    ]),
  );
  await writeFile(
    join(worldDir, "relations.en.json"),
    JSON.stringify([
      { from: "su", to: "guild", label: "Clerk", attitude: "ally", mutual: true },
      { from: "guild", to: "fangs", label: "Blood feud", attitude: "hostile", mutual: true, note: "Pier arson" },
      { from: "lin", to: "su", label: "Owes a favor", attitude: "friendly", mutual: false },
      { from: "su", to: "lin", label: "Distrusts", attitude: "tense", mutual: false },
      { from: "mole", to: "fangs", label: "Informant", attitude: "ally", mutual: false },
      { from: "su", to: "fangs", label: "Secret pact", attitude: "friendly", mutual: true, hidden: true },
    ]),
  );
  await writeFile(
    join(worldDir, "relations.zh.json"),
    JSON.stringify([
      { from: "su", to: "guild", label: "\u4e66\u8bb0", attitude: "ally", mutual: true },
      { from: "guild", to: "fangs", label: "\u4e16\u4ec7", attitude: "hostile", mutual: true, note: "\u7801\u5934\u7eb5\u706b" },
      { from: "lin", to: "su", label: "\u6b20\u4eba\u60c5", attitude: "friendly", mutual: false },
      { from: "su", to: "lin", label: "\u8b66\u60d5", attitude: "tense", mutual: false },
      { from: "mole", to: "fangs", label: "\u7ebf\u4eba", attitude: "ally", mutual: false },
      { from: "su", to: "fangs", label: "\u5bc6\u7ea6", attitude: "friendly", mutual: true, hidden: true },
    ]),
  );
  return dir;
}

test("desktop: SVG relations graph renders people vs factions, attitudes, tooltips, focus, dark & light modes, and hides secrets", async (t) => {
  const packsDir = await makeRelationsPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.desktop,
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, { world: "Harbor Web", intro: "I walk along the fog-draped pier." });
  await assertNoOverflow(page, "desktop relations");

  await page.getByRole("tab", { name: "Relations" }).click();
  const svg = page.locator("svg.rel-graph");
  await svg.waitFor({ state: "visible" });
  await assertInViewport(page, svg, "desktop relations svg");

  // 2 visible people (circles) + 2 visible factions (rects); hidden mole & secret pact absent.
  assert.equal(await svg.locator('g.rel-node[data-kind="person"] > circle.rel-shape--person').count(), 2);
  assert.equal(await svg.locator('g.rel-node[data-kind="faction"] > rect.rel-shape--faction').count(), 2);
  assert.equal(await svg.locator("g.rel-edge").count(), 4);
  assert.equal(await svg.locator('g.rel-edge[data-attitude="ally"]').count(), 1);
  assert.equal(await svg.locator('g.rel-edge[data-attitude="hostile"]').count(), 1);
  assert.equal(await svg.locator('g.rel-edge[data-attitude="friendly"] path[marker-end]').count(), 1);
  assert.equal(await svg.locator('g.rel-edge[data-attitude="tense"] path[marker-end]').count(), 1);

  // Opposite directed edges curve (quadratic Q) so labels do not overlap.
  const linToSu = await svg.locator('g.rel-edge[data-from="lin"][data-to="su"] path').getAttribute("d");
  const suToLin = await svg.locator('g.rel-edge[data-from="su"][data-to="lin"] path').getAttribute("d");
  assert.ok(linToSu?.includes(" Q ") && suToLin?.includes(" Q "), `expected curved opposite edges: ${linToSu} / ${suToLin}`);

  // Tooltips and list card render together, without leaking hidden entries.
  const suTitle = await svg.locator('g.rel-node[data-node="su"] > title').textContent();
  assert.match(suTitle ?? "", /Su Yao.*Harbor clerk/);
  await page.locator(".side-body").getByText("Blood feud (Hostile) \u2014 Pier arson").waitFor({ state: "visible" });
  assert.equal(await page.locator(".side-body").getByText("Hidden Mole").count(), 0);
  assert.equal(await page.locator(".side-body").getByText("Secret pact").count(), 0);

  // Clicking a node focuses connected edges and dims unrelated ones; clicking again clears focus.
  await svg.locator('g.rel-node[data-node="lin"]').click();
  assert.equal(await svg.locator('g.rel-node[data-node="lin"].is-focus').count(), 1);
  assert.equal(await svg.locator('g.rel-node[data-node="fangs"].is-dim').count(), 1);
  await svg.locator('g.rel-node[data-node="lin"]').click();
  assert.equal(await svg.locator("g.is-dim").count(), 0);

  // Light mode renders cleanly without overflow.
  await toggleColorMode(page);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "light");
  await assertInViewport(page, svg, "desktop relations svg light");
  await assertNoOverflow(page, "desktop relations light");
  assertNoErrors();
});

test("phone & zh-CN: Relations SVG graph works in mobile drawer and simple world stays quiet", async (t) => {
  const packsDir = await makeRelationsPack(t);
  const { page, assertNoErrors } = await openApp(t, {
    browser,
    viewport: VIEWPORTS.phone,
    locale: "zh-CN",
    serverOptions: { args: ["--packs", packsDir] },
  });

  await startDemoGame(page, { world: "\u6e2f\u53e3\u5173\u7cfb\u7f51", intro: "\u6211\u8d70\u4e0a\u96fe\u4e2d\u7801\u5934\u3002" });
  await assertNoOverflow(page, "phone zh-CN relations");

  await page.locator("button.panel-toggle").click();
  const drawer = page.locator('[data-slot="sheet-content"]');
  await drawer.waitFor({ state: "visible" });
  await drawer.getByRole("tab", { name: "\u5173\u7cfb" }).click();
  const svg = drawer.locator("svg.rel-graph");
  await svg.waitFor({ state: "visible" });
  await assertInViewport(page, svg, "phone zh-CN relations svg");
  assert.equal(await svg.locator("g.rel-node").count(), 4);
  assert.equal(await svg.locator("g.rel-edge").count(), 4);
  await drawer.getByText("\u4e16\u4ec7\uff08\u654c\u5bf9\uff09\u2014\u2014 \u7801\u5934\u7eb5\u706b").waitFor({ state: "visible" });
  assert.equal(await drawer.getByText("\u6697\u7ebf").count(), 0);
  await assertNoOverflow(page, "phone zh-CN relations drawer");
  assertNoErrors();

  // Simple world mist-harbour has no Relations tab and no graph SVG.
  const simple = await openApp(t, { browser, viewport: VIEWPORTS.desktop, serverOptions: { withMistHarbour: true } });
  await startDemoGame(simple.page, { world: "A Letter for the Lighthouse" });
  assert.equal(await simple.page.getByRole("tab", { name: "Relations" }).count(), 0);
  assert.equal(await simple.page.locator("svg.rel-graph").count(), 0);
  simple.assertNoErrors();
});
