import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cp, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, type Game } from "#kernel";
import { plot } from "#contracts/plot";
import { sheet } from "#contracts/sheet";
import { checkPack } from "../cli/check.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import type { SceneState } from "../contracts/scene.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup } from "./cleanup.ts";
import { runNodeStdin, tempDir } from "./http-harness.ts";
import { createPluginHarness, faces, official } from "./plugin-harness.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const IMAGE_EXT = /\.(webp|png|jpe?g|gif|avif)$/i;
const V1_LEFTOVERS = new Set(["world.yaml", "world.yml", "WORLD.md", "WORLD.en-US.md", "manifest.json"]);

async function readScene(game: Game): Promise<SceneState> {
  const res = await game.call("scene@1/current", null);
  assert.ok(res.ok);
  return res.value as SceneState;
}

async function viewJson(game: Game, language?: string): Promise<string> {
  return JSON.stringify((await game.views()).map((v) => game.render(v, language)));
}

async function judgeWorld(slug: string, lang: "en" | "zh") {
  let asked: string[] = [];
  let accept: (q: string) => boolean = () => false;
  const h = await createPluginHarness((await loadWorld(join(worldsFolder, slug), lang)).start.settings, {
    language: lang,
    plugins: ["official.narrator", "official.agent", "official.sheet", "official.plot", "official.scene"],
    onModel: ({ messages, tools }) => {
      if (!tools.some((x) => x.name === "submit_verdicts")) return;
      const qs = JSON.parse(messages.at(-1)!.text.split("[questions]\n")[1]!) as { id: string; question: string }[];
      asked.push(...qs.map((q) => q.question));
      return Promise.resolve({ text: JSON.stringify({ verdicts: qs.map((q) => ({ id: q.id, choice: accept(q.question) ? "done" : "pending" })) }) });
    },
  });
  const ask = async (place: string | null, story: string, allow: (q: string) => boolean = () => false) => {
    if (place) assert.ok((await h.game.call("scene@1/move", { place })).ok);
    asked = [];
    accept = allow;
    await h.turn(story, story);
    return asked;
  };
  return { game: h.game, ask };
}

const questOf = async (game: Game, query: string) => {
  const res = await game.call("plot@1/search", { query });
  assert.ok(res.ok);
  return plot.methods.search.output.parse(res.value)[0]!;
};

const runNode = (args: string[], input = "") => runNodeStdin(args, input, REPO_ROOT);

describe("worlds", { concurrency: true }, () => {
for (const slug of ["mistport", "haruka-academy", "lantern-barrow", "last-train"]) {
  test(`${slug} passes bilingual checkPack, has zero V1 leftovers, and references all disk images`, async () => {
    // loadPlugins annotates the manifest entries during checkPack.
    const packs = findPacks();
    assert.equal(packs.errors.size, 0);
    const dir = join(worldsFolder, slug);
    const { games, problems } = await checkPack(packs, dir);
    assert.deepEqual(problems, [], `${slug} checkPack problems`);
    assert.deepEqual(games.map((g) => g.id), [`${slug}-en`, `${slug}-zh`]);

    const files = await readdir(dir);
    for (const file of files) assert.equal(V1_LEFTOVERS.has(file), false, `${slug}: unexpected V1 leftover ${file}`);

    const manifest = JSON.parse(await readFile(join(dir, "world.json"), "utf8")) as { cover?: string; main?: string };
    const diskImages = files.filter((f) => IMAGE_EXT.test(f)).sort();
    if (slug === "haruka-academy") {
      assert.equal(diskImages.length, 30);
      assert.equal(manifest.main, "official.narrator-dialogue");
    }

    const referenced = new Set<string>();
    if (manifest.cover) referenced.add(manifest.cover);
    const pattern = new RegExp(`"(?:image|foreground)":"${slug}/([^"]+)"`, "g");
    for (const lang of ["en", "zh"] as const) {
      const { start } = await loadWorld(dir, lang);
      for (const [, name] of JSON.stringify(start.settings).matchAll(pattern)) referenced.add(name!);
    }
    assert.deepEqual(diskImages, [...referenced].sort(), `${slug}: disk images must match referenced assets`);
  });
}

test("Haruka Academy plays en to Festival Day with day/night backdrops, affinity, hidden choice, undo/restart/restore, and zh smoke", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-haruka-");
  const harukaDir = join(worldsFolder, "haruka-academy");

  // Full English playthrough to Festival Day (360 turns = 20 days).
  const db = join(dir, "haruka-en.db");
  const prog = await createProgram({ games: db });
  clean.add(() => prog.close());
  const enStart = (await loadWorld(harukaDir, "en")).start;
  const game = await prog.kernel.create({ id: "haruka-en", ...enStart });
  assert.ok((await game.resume())?.ok);

  const s0 = await readScene(game);
  assert.equal(s0.place, "classroom-2b");
  assert.equal(s0.timeOfDay, "Morning");
  assert.equal(s0.backdrop, "haruka-academy/classroom-2b-day.webp");
  assert.deepEqual(s0.present.map((p) => p.id), ["kamishiro-mio", "asakura-rin"]);

  const rels = await game.call("relations@1/list", null);
  assert.ok(rels.ok);
  const graph = rels.value as { nodes: { id: string }[]; edges: { from: string; to: string }[] };
  assert.equal(graph.nodes.length, 13);
  assert.equal(graph.edges.length, 10);
  assert.equal(graph.edges.some((e) => e.from === "toujou-akane" && e.to === "literature-club"), false);

  const openQuests = await game.call("plot@1/search", { status: "open", giver: "", query: "" });
  assert.ok(openQuests.ok && (openQuests.value as unknown[]).length === 4);
  assert.ok((await viewJson(game, "en")).includes("First Week: Opening Notice"));

  assert.ok((await game.call("main@1/respond", { text: "Talk to Mio Kamishiro and Rin Asakura about Spring Mint and Class 2-B." })).ok);
  assert.equal((await readScene(game)).timeOfDay, "Morning");
  for (let i = 0; i < 11; i++) assert.ok((await game.call("main@1/respond", { text: `Prepare step ${i + 1}` })).ok);
  const dusk = await readScene(game);
  assert.equal(dusk.timeOfDay, "Dusk");
  assert.equal(dusk.backdrop, "haruka-academy/classroom-2b-night.webp");

  const loreRes = await game.call("lore@1/search", {});
  assert.ok(loreRes.ok);
  const loreIds = (loreRes.value as { entries: { id: string }[] }).entries.map((e) => e.id);
  for (const id of ["kamishiro-mio", "asakura-rin", "item-spring-mint", "place-classroom-2b"]) assert.ok(loreIds.includes(id));
  assert.equal(loreIds.includes("legend-founding-issue"), false);

  assert.ok((await game.call("scene@1/move", { place: "sakurazaka-seawall", present: ["kamishiro-mio", "shiraishi-yuma"] })).ok);
  const seawall = await readScene(game);
  assert.equal(seawall.backdrop, "haruka-academy/sakurazaka-seawall-night.webp");
  assert.deepEqual(seawall.present.map((p) => p.id), ["kamishiro-mio", "shiraishi-yuma"]);
  assert.ok((await game.call("scene@1/move", { place: "literature-clubroom", present: ["kamishiro-mio"] })).ok);
  assert.equal((await readScene(game)).backdrop, "haruka-academy/literature-clubroom-night.webp");
  assert.equal((await readScene(game)).foreground, "haruka-academy/fg-twilight-glow.webp");

  assert.equal((await game.call("sheet@1/set", { id: "kamishiro-mio", value: 15 })).ok, false);
  assert.ok((await game.call("kernel@1/change", { set: { "official.sheet": { manualCorrection: true } } })).ok);
  assert.ok((await game.call("sheet@1/set", { id: "kamishiro-mio", value: 15 })).ok);
  assert.ok(JSON.stringify(game.steps().at(-1)!.shows.map((s) => game.render(s, "en"))).includes("Familiar"));
  assert.ok((await game.views()).flatMap((v) => (v.block.type === "choices" ? v.block.options : [])).some((o) => o.call === "plot@1/choose" && (o.input as { id?: string }).id === "read-mio-tucked-draft"));
  assert.ok((await game.call("plot@1/choose", { id: "read-mio-tucked-draft" })).ok);

  assert.ok((await game.call("sheet@1/set", { id: "club_review", value: "Preserved" })).ok);
  assert.ok((await viewJson(game, "en")).includes("Preserved"));
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal((await game.views()).filter((v) => v.block.type === "card").map((v) => JSON.stringify(game.render(v, "en"))).join("\n").includes("Preserved"), false);
  assert.ok((await game.call("sheet@1/set", { id: "club_review", value: "Preserved" })).ok);

  for (let i = 0; i < 348; i++) {
    assert.ok((await game.call("main@1/respond", { text: `Festival prep ${i + 1}` })).ok);
    // Let the concurrent template tests process file and child-process events between turns.
    await setImmediate();
  }
  assert.ok((await viewJson(game, "en")).includes("Festival Day"));

  const saved = await prog.kernel.save("haruka-en");
  const reopenedProg = await createProgram({ games: db });
  clean.add(() => reopenedProg.close());
  const reopened = await reopenedProg.kernel.open("haruka-en");
  assert.ok((await viewJson(reopened, "en")).includes("Festival Day"));
  assert.equal((await readScene(reopened)).place, "literature-clubroom");

  const fresh = await createProgram({ games: ":memory:" });
  clean.add(() => fresh.close());
  const restored = await fresh.kernel.restore("restored-en", saved);
  assert.ok((await viewJson(restored, "en")).includes("Festival Day"));
  assert.equal((await readScene(restored)).place, "literature-clubroom");

  // Bilingual zh smoke: localized day/night flip, lore discovery, affinity level, hidden choice, and undo.
  const zhGame = await fresh.kernel.create({ id: "haruka-zh", ...(await loadWorld(harukaDir, "zh")).start });
  assert.ok((await zhGame.resume())?.ok);
  assert.equal((await readScene(zhGame)).timeOfDay, "\u65e9\u8bfb");
  assert.ok((await viewJson(zhGame, "zh")).includes("\u7b2c\u4e00\u5468\uff1a\u7b79\u5907\u542f\u52a8"));
  assert.ok((await zhGame.call("main@1/respond", { text: "\u548c\u795e\u4ee3\u6faa\u3001\u671d\u4ed3\u51db\u5728\u4e8c\u5e74 B \u7ec4\u804a\u8d77\u300a\u6625\u98ce\u8584\u8377\u300b\u3002" })).ok);
  assert.equal((await readScene(zhGame)).timeOfDay, "\u65e9\u8bfb");
  for (let i = 0; i < 11; i++) assert.ok((await zhGame.call("main@1/respond", { text: `step ${i}` })).ok);
  const zhDusk = await readScene(zhGame);
  assert.equal(zhDusk.timeOfDay, "\u9ec4\u660f");
  assert.equal(zhDusk.backdrop, "haruka-academy/classroom-2b-night.webp");
  assert.ok((await zhGame.call("kernel@1/change", { set: { "official.sheet": { manualCorrection: true } } })).ok);
  assert.ok((await zhGame.call("sheet@1/set", { id: "kamishiro-mio", value: 15 })).ok);
  assert.ok(JSON.stringify(zhGame.steps().at(-1)!.shows.map((s) => zhGame.render(s, "zh"))).includes("\u719f\u7edc"));
  assert.ok((await zhGame.call("plot@1/choose", { id: "read-mio-tucked-draft" })).ok);
  assert.ok((await zhGame.call("sheet@1/set", { id: "club_review", value: "\u6210\u529f\u4fdd\u7559" })).ok);
  assert.ok((await viewJson(zhGame, "zh")).includes("\u6210\u529f\u4fdd\u7559"));
});

async function worldKernels(t: TestContext, queue: number[] = []) {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-worlds-play-");
  return () => {
    const store = storageSqlite(join(dir, "games.db"));
    clean.add(() => store.close());
    return createKernel({ plugins: [store, modelDemo(), ...official.plugins], texts: official.texts, random: () => queue.shift() ?? 0.5 });
  };
}

test("Lantern Barrow plays through point-buy, checks, combat, ending, undo/restart/restore, and zh", async (t) => {
  const queue: number[] = [];
  const makeKernel = await worldKernels(t, queue);
  const barrowDir = join(worldsFolder, "lantern-barrow");
  const kBarrow = makeKernel();
  const bStart = (await loadWorld(barrowDir, "en")).start;
  const bg = await kBarrow.create({ id: "barrow-en", ...bStart });
  await bg.resume();
  assert.ok((await bg.call("character@1/choose", { option: "veteran" })).ok);
  assert.ok((await bg.call("character@1/choose", { option: "bounty" })).ok);
  assert.ok((await bg.call("character@1/allocate", { scores: { might: 15, agility: 14, endurance: 14, wits: 10, insight: 10, presence: 8 } })).ok);
  assert.ok((await bg.call("main@1/respond", { text: "A quiet veteran checking the exits." })).ok);
  const bInit = await viewJson(bg);
  for (const needle of ["Greyreed Entry", "Find the Lampkeeper", "The Missing Lantern Heart", "Brannoc Hale", "Whetstone", "Day 1"]) {
    assert.ok(bInit.includes(needle), `missing ${needle}`);
  }
  assert.doesNotMatch(bInit, /kept the heart|in disguise|steal the heart/i);
  assert.ok((await bg.call("items@1/equip", { id: "rope" })).ok);
  assert.ok((await bg.call("items@1/equip", { id: "chalk" })).ok);
  assert.ok((await bg.call("items@1/buy", { name: "Torch", price: 2, count: 1 })).ok);
  assert.equal((await bg.call("items@1/buy", { name: "Chain shirt", price: 16, count: 1 })).ok, false);
  const shopIds = ((bStart.settings as Record<string, Record<string, unknown>>)["official.items"]!.shop as { id: string }[]).map((s) => s.id);
  assert.ok(shopIds.includes("torch") && shopIds.includes("chalk"));

  const beforeRollSteps = bg.steps().length;
  assert.ok((await bg.call("check@1/roll", { dice: "2d20kh1+3", label: "Scan the mist" })).ok);
  assert.equal(bg.steps().length, beforeRollSteps);
  assert.equal((await bg.call("check@1/start", { what: "spot the tripwire", difficulty: "normal", kind: "insight" })).ok, false);

  queue.push(...faces(20, 15, 5));
  assert.ok((await bg.call("main@1/respond", { text: "fight" })).ok);
  const fightCard = bg.render((await bg.views()).find((v) => v.place === "focus" && v.block.type === "card")!);
  assert.ok(fightCard.type === "card" && fightCard.title === "Encounter (Round 1)" && fightCard.rows[0]?.value === "16/16 (AC 13)");
  assert.equal((await bg.call("items@1/buy", { name: "Torch", price: 2, count: 1 })).ok, false);
  queue.push(...faces(20, 15), ...faces(6, 6));
  assert.ok((await bg.call("combat@1/attack", null)).ok);
  assert.equal((await bg.views()).some((v) => v.place === "focus"), false);

  assert.ok((await bg.call("kernel@1/change", { set: { "official.sheet": { manualCorrection: true } } })).ok);
  assert.ok((await bg.call("sheet@1/set", { id: "hp", value: 8 })).ok);
  // Outside the Crooked Antler, shop & player long rest are unavailable while short rest advances 1 time part.
  assert.ok((await bg.call("scene@1/move", { place: "bronze-doors" })).ok);
  assert.ok((await bg.call("sheet@1/set", { id: "delve_depth", value: "Bronze Doors" })).ok);
  assert.equal((await questOf(bg, "Find the Lampkeeper")).goals[1]!.status, "open", "Bronze Doors threshold must not complete crossing");
  assert.equal((await bg.call("items@1/buy", { name: "Torch", price: 2, count: 1 })).ok, false);
  assert.equal((await bg.call("encounter@1/rest", { kind: "long" })).ok, false);
  queue.push(...faces(8, 3));
  assert.ok((await bg.call("encounter@1/rest", { kind: "short" })).ok);
  assert.ok((await bg.call("scene@1/move", { place: "crooked-antler" })).ok);
  assert.ok((await bg.call("encounter@1/rest", { kind: "long" })).ok);
  assert.match(await viewJson(bg), /Day 2/);

  for (const [id, value] of [["delve_depth", "Hall of Lamps"], ["lantern_heart", "Traced"], ["delve_depth", "Choir Gallery"], ["delve_depth", "Throne Room"], ["keeper_status", "Found"], ["keeper_status", "Brought Home"], ["lantern_heart", "Returned"]] as const) {
    assert.ok((await bg.call("sheet@1/set", { id, value })).ok);
  }
  assert.equal((await questOf(bg, "Find the Lampkeeper")).goals[1]!.status, "done");
  const bEnd = await viewJson(bg);
  assert.match(bEnd, /The Lantern's Fate/);
  assert.match(bEnd, /40/);
  assert.ok((await bg.call("kernel@1/undo", null)).ok);
  assert.doesNotMatch(await viewJson(bg), /The Lantern's Fate/);
  assert.ok((await bg.call("sheet@1/set", { id: "lantern_heart", value: "Returned" })).ok);

  const bSaved = await kBarrow.save("barrow-en");
  const kBarrow2 = makeKernel();
  assert.match(await viewJson(await kBarrow2.open("barrow-en")), /The Lantern's Fate/);
  assert.match(await viewJson(await kBarrow2.restore("barrow-copy", bSaved)), /The Lantern's Fate/);

  const bZh = await kBarrow.create({ id: "barrow-zh", ...(await loadWorld(barrowDir, "zh")).start });
  await bZh.resume();
  assert.ok((await bZh.call("character@1/choose", { option: "scribe" })).ok);
  assert.ok((await bZh.call("character@1/choose", { option: "order-letter" })).ok);
  assert.ok((await bZh.call("character@1/allocate", { scores: { might: 10, agility: 14, endurance: 14, wits: 15, insight: 10, presence: 8 } })).ok);
  assert.ok((await bZh.call("main@1/respond", { text: "\u6211\u8d70\u8fdb\u6b6a\u89d2\u9e7f\u9152\u9986\u3002" })).ok);
  assert.doesNotMatch(await viewJson(bZh, "zh"), /\u4f2a\u88c5|\u62ff\u8d70\u4e86\u706f\u82af/);
  assert.ok((await bZh.call("kernel@1/change", { set: { "official.sheet": { manualCorrection: true } } })).ok);
  assert.ok((await bZh.call("sheet@1/set", { id: "delve_depth", value: "\u9752\u94dc\u5893\u95e8" })).ok);
  assert.equal((await questOf(bZh, "\u5bfb\u627e\u5b88\u706f\u4eba")).goals[1]!.status, "open");
  assert.ok((await bZh.call("sheet@1/set", { id: "delve_depth", value: "\u5893\u5ba4\u652f\u9053" })).ok);
  assert.equal((await questOf(bZh, "\u5bfb\u627e\u5b88\u706f\u4eba")).goals[1]!.status, "done");
  assert.ok((await bZh.call("sheet@1/set", { id: "lantern_heart", value: "\u5df2\u5f52\u4f4d\u91cd\u71c3" })).ok);
  assert.match(await viewJson(bZh), /\u53e4\u706f\u7684\u5f52\u5904/);

  for (const lang of ["en", "zh"] as const) {
    const { ask } = await judgeWorld("lantern-barrow", lang);
    assert.equal((await ask("bone-hall", "Ossuary flagstones.")).some((q) => /oil case|油匣/i.test(q)), false);
    assert.ok((await ask("flooded-chamber", "Rusted shield and wooden box.")).some((q) => /oil case|油匣/i.test(q) && /wooden box|木匣/i.test(q)));
  }
});

test("Mistport keeps the gallery open at the warning and washes away only unfinished work", async () => {
  const { start } = await loadWorld(join(worldsFolder, "mistport"), "en");
  const h = await createPluginHarness(start.settings);
  const gallery = async () => (await questOf(h.game, "Three Times")).goals.map((g) => g.status);
  await h.turn("Read it", "The seal breaks.", { name: "plot@1/happened", input: { id: "examine-half-letter" } });
  await h.turn("Check the tide", "Someone claims the window has closed.",
    { name: "plot@1/lost", input: { id: "compare-tide-lines" } },
    { name: "plot@1/lost", input: { id: "preserve-gallery-record" } });
  assert.deepEqual(await gallery(), ["open", "open"]);
  await h.turn("Record the traces", "The gallery emerges. You make a rubbing.",
    { name: "sheet@1/move", input: { id: "deep-ebb", to: "Ruins fully exposed" } },
    { name: "plot@1/happened", input: { id: "preserve-gallery-record" } });
  await h.turn("Run", "The gallery floods.", { name: "sheet@1/move", input: { id: "deep-ebb", to: "Sudden flood" } });
  assert.deepEqual(await gallery(), ["missed", "done"]);

  for (const [lang, query, anchor, rec, hear, ret] of [
    ["en", "Survivor", /three years ago.*not another patient/i, /earliest ward record/i, /hears the lone survivor.*firsthand/i, /differing/i],
    ["zh", "幸存者", /三年前深潜队.*不含其他病人/, /最初的病房记录/, /底层亲耳听取/, /不同于/],
  ] as const) {
    const { game, ask } = await judgeWorld("mistport", lang);
    await ask(null, "Read half-letter.", (q) => /half-letter|半封信/.test(q));
    await ask(null, "Check Report 74.", (q) => /Report 74|第七十四号/.test(q));
    const harbor = await ask(null, "Today's fallen porter is logged.");
    assert.ok(harbor.some((q) => rec.test(q) && anchor.test(q)) && !harbor.some((q) => hear.test(q) || ret.test(q)));
    const asylum = await ask("stilltide-asylum", "The three-years-ago survivor speaks, then retracts.", (q) => hear.test(q) || ret.test(q));
    assert.ok(asylum.some((q) => hear.test(q) && anchor.test(q)) && asylum.some((q) => ret.test(q) && anchor.test(q)));
    assert.deepEqual((await questOf(game, query)).goals.map((g) => g.status), ["open", "done"]);
    await ask("guild-archive", "Smuggled admission copy confirmed.", (q) => rec.test(q));
    assert.deepEqual((await questOf(game, query)).goals.map((g) => g.status), ["done", "done"]);
  }
});

test("Last Train verifies the photo independently of radio contact and public reports", async () => {
  const { start } = await loadWorld(join(worldsFolder, "last-train"), "en");
  for (const [first, prior] of [[null, null], ["q-reach-control", "Control reached"], ["q-tell-car", "Truth told"]] as const) {
    const h = await createPluginHarness(start.settings, { spy: true });
    if (first === "q-tell-car") {
      await h.turn("Wait", "A bystander speaks.", { name: "sheet@1/move", input: { id: "messages_state", to: prior } });
      assert.equal((await h.read()).dara, 8);
      assert.ok((await h.game.call("kernel@1/undo", null)).ok);
    }
    if (first) await h.turn("Report", prior, { name: "plot@1/happened", input: { id: first } });
    assert.equal((await h.read()).dara, first === "q-tell-car" ? 18 : 8);
    const proof = await h.turn("Check the original", "Both the time and station are confirmed.",
      { name: "plot@1/happened", input: { id: "q-check-photo" } });
    assert.doesNotMatch(proof.narrator, /livestream chat/);
    assert.match(proof.messages.join(" "), /where and when/);
    assert.equal((await h.read()).messages_state, prior ?? "Photo time and place verified");
    if (!prior) assert.match(proof.messages.join(" "), /Find the Three Who Walked Ahead/);
    assert.match((await h.turn("Ask Kit")).narrator, /livestream chat/);
  }
});

test("Last Train plays through point-buy, deadlines, ending, undo/restart/restore, and zh", async (t) => {
  const makeKernel = await worldKernels(t);
  const trainDir = join(worldsFolder, "last-train");
  const kTrain = makeKernel();
  const tg = await kTrain.create({ id: "train-en", ...(await loadWorld(trainDir, "en")).start });
  await tg.resume();
  assert.ok((await tg.call("character@1/choose", { option: "helped-commuter" })).ok);
  assert.ok((await tg.call("character@1/choose", { option: "hands-on" })).ok);
  assert.ok((await tg.call("character@1/allocate", { scores: { stamina: 2, mechanics: 3, wayfinding: 2, insight: 2, rapport: 1 } })).ok);
  assert.ok((await tg.call("main@1/respond", { text: "I check the cab door and listen." })).ok);
  const tInit = await viewJson(tg);
  for (const needle of ["Choose Which Message to Trust", "Two Messages", "Foil blanket", "00:06", "Stalled Line 4 Carriage"]) {
    assert.ok(tInit.includes(needle), `missing ${needle}`);
  }
  assert.ok((await tg.call("items@1/equip", { id: "track-chalk" })).ok);
  for (let i = 0; i < 9; i++) {
    assert.ok((await tg.call("main@1/respond", { text: `Check the carriage and tunnel step ${i + 1}.` })).ok);
  }
  assert.match(await viewJson(tg), /00:51/);
  assert.match(JSON.stringify(tg.steps().at(-1)!.shows.map((s) => tg.render(s))), /missed|Get word to Theo/i);
  // force-chain-bar requires walkers at crossover AND staff-key in bag.
  assert.equal((await tg.call("plot@1/choose", { id: "force-chain-bar" })).ok, false);
  assert.ok((await tg.call("kernel@1/change", { set: { "official.sheet": { manualCorrection: true } } })).ok);
  assert.ok((await tg.call("sheet@1/set", { id: "exposure", value: 4 })).ok);
  assert.match(await viewJson(tg), /Cold and wet hands have gone clumsy and stiff/);
  assert.ok((await tg.call("sheet@1/set", { id: "messages_state", value: "Truth told" })).ok);
  assert.ok((await tg.call("sheet@1/set", { id: "walkers", value: "At crossover" })).ok);
  assert.match(await viewJson(tg), /Wedge the staff key and lever the contractor's chain free/);
  const dropKey = await tg.call("items@1/drop", { id: "staff-key", count: 1 });
  assert.equal(!dropKey.ok && dropKey.error.code, "not_allowed");
  assert.ok((await tg.call("plot@1/choose", { id: "force-chain-bar" })).ok);
  assert.match(await viewJson(tg), /The Last Exit/);
  assert.ok((await tg.call("kernel@1/undo", null)).ok);
  assert.doesNotMatch(await viewJson(tg), /The Last Exit/);
  assert.ok((await tg.call("plot@1/choose", { id: "force-chain-bar" })).ok);

  const tSaved = await kTrain.save("train-en");
  const kTrain2 = makeKernel();
  assert.match(await viewJson(await kTrain2.open("train-en")), /The Last Exit/);
  assert.match(await viewJson(await kTrain2.restore("train-copy", tSaved)), /The Last Exit/);

  // zh ending + slot 10 -> slot 11 smooth rollover (02:36 -> 02:51 on Nov 16, no 21h30m jump).
  const tZh = await kTrain.create({ id: "train-zh", ...(await loadWorld(trainDir, "zh")).start });
  await tZh.resume();
  assert.ok((await tZh.call("character@1/choose", { option: "late-cover" })).ok);
  assert.ok((await tZh.call("character@1/choose", { option: "plain-spoken" })).ok);
  assert.ok((await tZh.call("character@1/allocate", { scores: { stamina: 2, mechanics: 2, wayfinding: 2, insight: 2, rapport: 2 } })).ok);
  assert.ok((await tZh.call("main@1/respond", { text: "\u6211\u8d70\u5411\u9a7e\u9a76\u5ba4\u3002" })).ok);
  assert.ok((await tZh.call("kernel@1/change", { set: { "official.sheet": { manualCorrection: true } } })).ok);
  assert.ok((await tZh.call("sheet@1/set", { id: "walkers", value: "\u53d6\u5f97\u8054\u7cfb" })).ok);
  const wq = await questOf(tZh, "\u5148\u8d70");
  assert.deepEqual(wq.goals.map((g) => g.status), ["done", "open"]);
  assert.doesNotMatch(wq.about ?? "", /\u81f3\u4eca\u6beb\u65e0\u97f3\u8baf/);
  assert.ok((await tZh.call("scene@1/move", { place: "pump-room" })).ok);
  assert.doesNotMatch(await viewJson(tZh, "zh"), /\u4e24\u6839\u9ec4\u8272|\u55e1\u55e1\u4f5c\u54cd/);
  assert.ok((await tZh.call("sheet@1/set", { id: "walkers", value: "\u62b5\u8fbe\u6e21\u7ebf\u5ba4" })).ok);
  assert.ok((await tZh.call("plot@1/choose", { id: "force-chain-bar" })).ok);
  assert.match(await viewJson(tZh), /\u6700\u540e\u7684\u51fa\u53e3/);
  for (let i = 0; i < 30; i++) assert.ok((await tZh.call("main@1/respond", { text: `\u7b2c ${i + 1} \u56de\u5408\u3002` })).ok);
  const slot10 = await viewJson(tZh);
  assert.ok(slot10.includes("02:36") && slot10.includes("16"));
  for (let i = 0; i < 3; i++) assert.ok((await tZh.call("main@1/respond", { text: `\u7b2c ${31 + i} \u56de\u5408\u3002` })).ok);
  const slot11 = await viewJson(tZh);
  assert.ok(slot11.includes("02:51") && !slot11.includes("00:06") && slot11.includes("16"));
});

describe("hidden choices", { concurrency: true }, () => {
  const bumpContract = defineContract("bump@1", {
    methods: { bump: { input: z.object({ id: z.string(), by: z.int() }), output: z.null(), effect: "write", callers: ["player"] } },
  });
  const bumpPlugin = definePlugin({ id: "test.bump", uses: { sheet } }).provide(bumpContract, {
    async bump(input, ctx) { await ctx.use.sheet.change(input); return null; },
  });
  const cases = [
    { world: "mistport", stat: "lin-yuanzhou-trust", by: 3, choice: "copy-lin-culvert-marks", label: "Trace Lin Yuanzhou's chalk markings for the uncharted culvert", rewardText: "Culvert chalk map" },
    { world: "lantern-barrow", stat: "brannoc", by: 20, choice: "take-brannoc-token", label: "Accept Brannoc's dented watch-token and swear to bring back word of his band", rewardText: "Brannoc's watch-token" },
    { world: "last-train", stat: "dara", by: 18, choice: "wire-auxiliary-pack", label: "Bridge Dara's auxiliary dry-cell pack onto the train's reserve bus", rewardText: "+15" },
  ] as const;
  for (const c of cases) test(`${c.world} unlocks at threshold, rejects duplicate claims, and restores on undo`, async (t) => {
    const store = storageSqlite(join(await tempDir(t), "hidden.db"));
    cleanup(t).add(() => store.close());
    const k = createKernel({ plugins: [store, modelDemo(), bumpPlugin, ...official.plugins], texts: official.texts });
    const loaded = (await loadWorld(resolve(REPO_ROOT, "worlds", c.world), "en")).start;
    const { "official.character": _char, ...settings } = loaded.settings;
    const g = await k.create({ id: `h-${c.world}`, ...loaded, first: undefined, plugins: [...loaded.plugins.filter((p) => p !== "official.character"), "test.bump"], settings });
    await g.resume();
    assert.equal((await viewJson(g)).includes(c.label), false, `${c.world}: hidden choice must stay hidden before threshold`);
    assert.ok((await g.call("bump@1/bump", { id: c.stat, by: c.by })).ok);
    assert.equal((await viewJson(g)).includes(c.label), true, `${c.world}: hidden choice must unlock at threshold`);
    const claimed = await g.call("plot@1/choose", { id: c.choice });
    assert.equal(claimed.ok, true);
    assert.equal(JSON.stringify(g.steps().at(-1)!.shows.map((s) => g.render(s, "en"))).includes(c.rewardText), true, `${c.world}: reward notice must include ${c.rewardText}`);
    assert.equal((await viewJson(g)).includes(c.label), false, `${c.world}: claimed choice must disappear`);
    assert.equal((await g.call("plot@1/choose", { id: c.choice })).ok, false, `${c.world}: duplicate claim must be rejected`);
    assert.ok((await g.call("kernel@1/undo", null)).ok);
    assert.equal((await viewJson(g)).includes(c.label), true, `${c.world}: undo must restore hidden choice`);
  });
});

test("world template passes pack check and bilingual CLI play", async (t) => {
  const root = await tempDir(t, "covel-world-template-");
  const packs = join(root, "packs");
  const games = join(root, "games.db");
  const models = join(root, "models.json");
  const worldDir = resolve(REPO_ROOT, "templates/world");

  const langs = ["en", "zh"] as const;
  const [worldCheck, ...plays] = await Promise.all([
    runNode(["cli/pack.ts", "--packs", packs, "--games", games, "check", worldDir]),
    ...langs.map((lang) =>
      runNode(["cli/play.ts", "--packs", packs, "--games", join(root, `games-${lang}.db`), "--models", models, "--demo", "--new", "--world", worldDir, "--language", lang], "1\nAsh\nOpen the door\n/undo\n/quit\n"),
    ),
  ]);
  assert.equal(worldCheck.status, 0, worldCheck.stderr || worldCheck.stdout);
  assert.equal(worldCheck.stderr, "");
  for (let i = 0; i < langs.length; i++) {
    const lang = langs[i]!, play = plays[i]!;
    const expectedRole = (JSON.parse(readFileSync(join(worldDir, `character.${lang}.json`), "utf8")) as { options: { name: string }[] }[])[0]!.options[0]!.name;
    const expectedUndone = (JSON.parse(readFileSync(resolve(REPO_ROOT, `cli/texts/${lang}/texts.json`), "utf8")) as Record<string, string>).undone!;
    assert.equal(play.status, 0, play.stderr);
    assert.doesNotMatch(play.stdout, /^\s*!/m, play.stdout);
    assert.ok(play.stdout.includes(expectedRole) && play.stdout.includes("Open the door") && play.stdout.includes(expectedUndone));
  }
});

test("plugin template passes trust, pack check, and standalone type-check", async (t) => {
  const root = await tempDir(t, "covel-plugin-template-");
  const packs = join(root, "packs");
  const games = join(root, "games.db");
  const pluginFolder = join(packs, "watch");
  await cp(resolve(REPO_ROOT, "templates/plugin"), pluginFolder, { recursive: true });
  await writeFile(join(pluginFolder, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "es2024", module: "preserve", strict: true, skipLibCheck: true, allowImportingTsExtensions: true, noEmit: true, erasableSyntaxOnly: true,
      paths: { "#kernel": [resolve(REPO_ROOT, "kernel/index.ts")], "#contracts/*": [resolve(REPO_ROOT, "contracts/*.ts")], zod: [resolve(REPO_ROOT, "node_modules/zod")] },
    },
    include: ["index.ts"],
  }, null, 2));

  const [tsc, plugChain] = await Promise.all([
    runNode([resolve(REPO_ROOT, "node_modules/typescript/bin/tsc"), "-p", pluginFolder]),
    (async () => {
      const trust = await runNode(["cli/pack.ts", "--packs", packs, "--games", games, "trust", "ann.clock"], "yes\n");
      const plugCheck = await runNode(["cli/pack.ts", "--packs", packs, "--games", games, "check", pluginFolder]);
      return { trust, plugCheck };
    })(),
  ]);
  assert.equal(plugChain.trust.status, 0, plugChain.trust.stderr);
  assert.equal(plugChain.plugCheck.status, 0, plugChain.plugCheck.stderr || plugChain.plugCheck.stdout);
  assert.equal(plugChain.plugCheck.stderr, "");
  assert.equal(tsc.status, 0, tsc.stderr || tsc.stdout);
});
});
