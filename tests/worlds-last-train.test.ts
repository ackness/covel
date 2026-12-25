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
const trainDir = join(worldsFolder, "last-train");
const face = (sides: number, n: number) => (n - 0.5) / sides;

test("Last Train passes bilingual checkPack and every image asset is referenced", async () => {
  const packs = findPacks();
  assert.equal(packs.errors.size, 0);
  const { games, problems } = await checkPack(packs, trainDir);
  assert.deepEqual(problems, []);
  assert.deepEqual(games.map((g) => g.id), ["last-train-en", "last-train-zh"]);

  const world = await loadWorld(trainDir, "en");
  const referenced = new Set<string>(["cover.webp"]);
  for (const [, name] of JSON.stringify(world.start.settings).matchAll(/"image":"last-train\/([^"]+)"/g)) {
    referenced.add(name!);
  }
  const diskImages = readdirSync(trainDir).filter((f) => /\.(webp|png|jpg)$/.test(f)).sort();
  assert.deepEqual(diskImages, [...referenced].sort());
});

test("Last Train plays through time deadlines, failure clocks, harder checks, hidden choice ending, and undo/restart/restore", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-train-play-"));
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
    const { start } = await loadWorld(trainDir, "en");
    const game = await k1.create({ id: "train-en", ...start });
    await game.resume();

    // 1. Character creation: two questions + exact 5-point linear buy + intro.
    assert.ok((await game.call("character@1/choose", { option: "helped-commuter" })).ok);
    assert.ok((await game.call("character@1/choose", { option: "hands-on" })).ok);
    assert.ok(
      (
        await game.call("character@1/allocate", {
          scores: { stamina: 2, mechanics: 3, wayfinding: 2, insight: 2, rapport: 1 },
        })
      ).ok,
    );
    assert.ok((await game.call("main@1/respond", { text: "I check the cab door and listen." })).ok);

    const viewText = async (target = game) => JSON.stringify((await target.views()).map((v) => target.render(v)));
    const startViews = await viewText();
    assert.match(startViews, /Choose Which Message to Trust/);
    assert.match(startViews, /Two Messages/);
    assert.match(startViews, /Foil blanket/);
    assert.match(startViews, /00:06/);
    assert.match(startViews, /Stalled Line 4 Carriage/);

    // Equip track chalk so all check-bonus tools can activate cleanly.
    assert.ok((await game.call("items@1/equip", { id: "track-chalk" })).ok);

    // 2. Advance 3 player turns (00:06 -> 00:21 -> 00:36 -> 00:51): q-reach-theo deadline expires via official.time!
    assert.ok((await game.call("main@1/respond", { text: "Check Kit's screenshot timestamp." })).ok);
    assert.ok((await game.call("main@1/respond", { text: "Listen at the cab radio." })).ok);
    assert.ok((await game.call("main@1/respond", { text: "Look down the rear steps." })).ok);
    assert.match(await viewText(), /00:51/);
    assert.match(JSON.stringify(game.steps().at(-1)!.shows.map((s) => game.render(s))), /missed|Get word to Theo/i);

    // 3. Failed checks settle item costs and advance Cold and wet clock until full -> makes mechanics harder!
    queue.push(face(20, 3));
    assert.ok((await game.call("check@1/start", { what: "mark cross-passage two", difficulty: "normal", kind: "wayfinding" })).ok);
    assert.match(JSON.stringify(game.steps().at(-1)!.shows.map((s) => game.render(s))), /stick of track chalk is worn/);

    // Fill Cold and wet (4/4) via failed stamina checks; next mechanics check shows harder reason!
    for (let i = 0; i < 4; i++) {
      queue.push(face(20, 2));
      assert.ok((await game.call("check@1/start", { what: "wade cold water", difficulty: "hard", kind: "stamina" })).ok);
    }
    queue.push(face(20, 4));
    assert.ok((await game.call("check@1/start", { what: "reset the seat breaker", difficulty: "normal", kind: "mechanics" })).ok);
    const harderShows = JSON.stringify(game.steps().at(-1)!.shows.map((s) => game.render(s)));
    assert.match(harderShows, /Cold and wet hands have gone clumsy and stiff/);

    // 4. Advance plot through stages, unlock hidden crossover stair choice, and reach The Last Exit!
    assert.ok((await game.call("sheet@1/set", { id: "messages_state", value: "Truth told" })).ok);
    assert.ok((await game.call("sheet@1/set", { id: "walkers", value: "At crossover" })).ok);
    assert.match(await viewText(), /Wedge the staff key and lever the contractor's chain free/);
    assert.ok((await game.call("plot@1/choose", { id: "force-chain-bar" })).ok);
    assert.match(await viewText(), /The Last Exit/);

    // 5. Undo reverts the ending choice, re-apply, then verify restart and download/restore.
    assert.ok((await game.call("kernel@1/undo", null)).ok);
    assert.doesNotMatch(await viewText(), /The Last Exit/);
    assert.ok((await game.call("plot@1/choose", { id: "force-chain-bar" })).ok);

    const saved = await k1.save("train-en");
    const k2 = makeKernel();
    const reopened = await k2.open("train-en");
    assert.match(await viewText(reopened), /The Last Exit/);
    const restored = await k2.restore("train-copy", saved);
    assert.match(await viewText(restored), /The Last Exit/);

    // 6. Chinese playthrough reaches the ending stage cleanly via the localized choice.
    const zh = await loadWorld(trainDir, "zh");
    const zhGame = await k1.create({ id: "train-zh", ...zh.start });
    await zhGame.resume();
    assert.ok((await zhGame.call("character@1/choose", { option: "late-cover" })).ok);
    assert.ok((await zhGame.call("character@1/choose", { option: "plain-spoken" })).ok);
    assert.ok(
      (
        await zhGame.call("character@1/allocate", {
          scores: { stamina: 2, mechanics: 2, wayfinding: 2, insight: 2, rapport: 2 },
        })
      ).ok,
    );
    assert.ok((await zhGame.call("main@1/respond", { text: "\u6211\u8d70\u5411\u9a7e\u9a76\u5ba4\u3002" })).ok);
    assert.ok((await zhGame.call("sheet@1/set", { id: "walkers", value: "\u62b5\u8fbe\u6e21\u7ebf\u5ba4" })).ok);
    assert.ok((await zhGame.call("plot@1/choose", { id: "force-chain-bar" })).ok);
    assert.match(await viewText(zhGame), /\u6700\u540e\u7684\u51fa\u53e3/);

    // 7. Turn 10 -> Turn 11 advances smoothly from 02:36 to 02:51 on November 16 (no 21h30m jump).
    for (let i = 0; i < 10; i++) assert.ok((await zhGame.call("main@1/respond", { text: `\u7b2c ${i + 1} \u56de\u5408\u3002` })).ok);
    const turn10 = await viewText(zhGame);
    assert.match(turn10, /02:36/);
    assert.match(turn10, /16/);
    assert.ok((await zhGame.call("main@1/respond", { text: "\u7b2c 11 \u56de\u5408\u3002" })).ok);
    const turn11 = await viewText(zhGame);
    assert.match(turn11, /02:51/);
    assert.doesNotMatch(turn11, /00:06/);
    assert.match(turn11, /16/);
  } finally {
    for (const store of stores) await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
