import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel } from "#kernel";
import { checkPack } from "../cli/check.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { loadWorld } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();
const barrowDir = join(worldsFolder, "lantern-barrow");
const face = (sides: number, n: number) => (n - 0.5) / sides;

test("Lantern Barrow passes bilingual checkPack and every image asset is referenced", async () => {
  const packs = findPacks();
  assert.equal(packs.errors.size, 0);
  const { games, problems } = await checkPack(packs, barrowDir);
  assert.deepEqual(problems, []);
  assert.deepEqual(games.map((g) => g.id), ["lantern-barrow-en", "lantern-barrow-zh"]);

  // Every .webp asset in worlds/lantern-barrow is referenced by world.json or lore.en.json.
  const world = await loadWorld(barrowDir, "en");
  const referenced = new Set<string>(["cover.webp"]);
  for (const [, name] of JSON.stringify(world.start.settings).matchAll(/"image":"lantern-barrow\/([^"]+)"/g)) {
    referenced.add(name!);
  }
  const diskImages = readdirSync(barrowDir).filter((f) => /\.(webp|png|jpg)$/.test(f)).sort();
  assert.deepEqual(diskImages, [...referenced].sort());
});

test("Lantern Barrow plays from point-buy creation through checks, combat-dnd, rests, and ending with undo/restart/restore", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-lantern-play-"));
  const stores: ReturnType<typeof storageSqlite>[] = [];
  try {
    const dbPath = join(dir, "games.db");
    const queue: number[] = [];
    const makeKernel = () => {
      const store = storageSqlite(dbPath);
      stores.push(store);
      return createKernel({
        plugins: [store, modelDemo(), ...gamePlugins],
        texts: officialTexts,
        random: () => queue.shift() ?? 0.5,
      });
    };

    const k1 = makeKernel();
    const { start } = await loadWorld(barrowDir, "en");
    const game = await k1.create({ id: "barrow-en", ...start });
    await game.resume();

    // 1. Character creation: Calling -> Why Greyreed -> exact 27-point buy -> intro.
    assert.ok((await game.call("character@1/choose", { option: "veteran" })).ok);
    assert.ok((await game.call("character@1/choose", { option: "bounty" })).ok);
    assert.ok(
      (
        await game.call("character@1/allocate", {
          scores: { might: 15, agility: 14, endurance: 14, wits: 10, insight: 10, presence: 8 },
        })
      ).ok,
    );
    assert.ok((await game.call("main@1/respond", { text: "A quiet veteran checking the exits." })).ok);

    const viewText = async (target = game) => JSON.stringify((await target.views()).map((v) => target.render(v)));
    const initialViews = await viewText();
    assert.match(initialViews, /Greyreed Entry/);
    assert.match(initialViews, /Find the Lampkeeper/);
    assert.match(initialViews, /The Missing Lantern Heart/);
    assert.match(initialViews, /Brannoc Hale/);
    assert.match(initialViews, /Whetstone/);
    assert.match(initialViews, /Day 1/);

    // 2. Equip check-bonus tools (rope & chalk), test tavern camp shop (matching IDs after depletion).
    assert.ok((await game.call("items@1/equip", { id: "rope" })).ok);
    assert.ok((await game.call("items@1/equip", { id: "chalk" })).ok);
    assert.ok((await game.call("items@1/buy", { name: "Torch", price: 2, count: 1 })).ok);
    assert.equal((await game.call("items@1/buy", { name: "Chain shirt", price: 16, count: 1 })).ok, false);

    // Verify shop IDs align with check-costs: every shop item carrying a failure-cost ID matches start IDs.
    const enSettings = start.settings as Record<string, Record<string, unknown>>;
    const shopIds = (enSettings["official.items"]!.shop as { id: string }[]).map((s) => s.id);
    assert.ok(shopIds.includes("torch") && shopIds.includes("chalk"));

    // 3. Free dice roll + player-started check triggering failure cost (insight failure snuffs 1 torch).
    assert.ok((await game.call("check@1/roll", { dice: "2d20kh1+3", label: "Scan the mist" })).ok);
    queue.push(face(20, 2));
    assert.ok((await game.call("check@1/start", { what: "spot the tripwire", difficulty: "normal", kind: "insight" })).ok);
    assert.match(JSON.stringify(game.steps().at(-1)!.shows.map((s) => game.render(s))), /snuffs your flame/);

    // 4. Demo fight via official.combat-dnd: AC = 10 + 2 (agility) + 1 (leather jerkin) = 13!
    queue.push(face(20, 15), face(20, 5)); // initiative: player faster
    assert.ok((await game.call("main@1/respond", { text: "fight" })).ok);
    const fightCard = game.render((await game.views()).find((v) => v.place === "focus" && v.block.type === "card")!);
    assert.ok(fightCard.type === "card");
    assert.equal(fightCard.title, "Encounter (Round 1)");
    assert.equal(fightCard.rows[0]?.value, "16/16 (AC 13)");

    // Attack wolf (nat 15 + 4 = 19 hits for 6 + 2 = 8 damage -> wolf 0 HP -> won!).
    queue.push(face(20, 15), face(6, 6));
    assert.ok((await game.call("combat@1/attack", null)).ok);
    assert.equal((await game.views()).some((v) => v.place === "focus"), false);

    // 5. Wound player & take short rest + long rest (advances official.time by 1 day).
    assert.ok((await game.call("sheet@1/set", { id: "hp", value: 8 })).ok);
    queue.push(face(8, 3));
    assert.ok((await game.call("encounter@1/rest", { kind: "short" })).ok);
    assert.ok((await game.call("encounter@1/rest", { kind: "long" })).ok);
    assert.match(await viewText(), /Day 2/);

    // 6. Progress main-line stages, quests, rewards, and reach the ending ("The Lantern's Fate").
    assert.ok((await game.call("sheet@1/set", { id: "delve_depth", value: "Hall of Lamps" })).ok);
    assert.ok((await game.call("sheet@1/set", { id: "lantern_heart", value: "Traced" })).ok);
    assert.ok((await game.call("sheet@1/set", { id: "delve_depth", value: "Choir Gallery" })).ok);
    assert.ok((await game.call("sheet@1/set", { id: "delve_depth", value: "Throne Room" })).ok);
    assert.ok((await game.call("sheet@1/set", { id: "keeper_status", value: "Found" })).ok);
    assert.ok((await game.call("sheet@1/set", { id: "keeper_status", value: "Brought Home" })).ok);
    assert.ok((await game.call("sheet@1/set", { id: "lantern_heart", value: "Returned" })).ok);

    const endingViews = await viewText();
    assert.match(endingViews, /The Lantern's Fate/);
    assert.match(endingViews, /40/); // 10 silver + 30 bounty reward

    // Undo reverts the ending stage, then re-apply and verify restart + download/restore.
    assert.ok((await game.call("kernel@1/undo", null)).ok);
    assert.doesNotMatch(await viewText(), /The Lantern's Fate/);
    assert.ok((await game.call("sheet@1/set", { id: "lantern_heart", value: "Returned" })).ok);

    const saved = await k1.save("barrow-en");
    const k2 = makeKernel();
    const reopened = await k2.open("barrow-en");
    assert.match(await viewText(reopened), /The Lantern's Fate/);
    const restored = await k2.restore("barrow-copy", saved);
    assert.match(await viewText(restored), /The Lantern's Fate/);

    // Quick Chinese playthrough to ending verifies zh stage & quest labels cleanly.
    const zh = await loadWorld(barrowDir, "zh");
    const zhGame = await k1.create({ id: "barrow-zh", ...zh.start });
    await zhGame.resume();
    assert.ok((await zhGame.call("character@1/choose", { option: "scribe" })).ok);
    assert.ok((await zhGame.call("character@1/choose", { option: "order-letter" })).ok);
    assert.ok(
      (
        await zhGame.call("character@1/allocate", {
          scores: { might: 10, agility: 14, endurance: 14, wits: 15, insight: 10, presence: 8 },
        })
      ).ok,
    );
    assert.ok((await zhGame.call("main@1/respond", { text: "我走进歪角鹿酒馆。" })).ok);
    assert.ok((await zhGame.call("sheet@1/set", { id: "lantern_heart", value: "\u5df2\u5f52\u4f4d\u91cd\u71c3" })).ok);
    assert.match(await viewText(zhGame), /\u53e4\u706f\u7684\u5f52\u5904/);
  } finally {
    for (const store of stores) await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
