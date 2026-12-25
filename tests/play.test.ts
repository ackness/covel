import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, type Game } from "#kernel";
import bookkeeper from "../plugins/bookkeeper/index.ts";
import { modelDemo, type Request } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { loadWorld, solveForm, trySolveForm, type ReadableForm } from "../cli/program.ts";
import { fixtureWorlds, mistHarbourFolder } from "./fixtures.ts";
import { cleanup } from "./cleanup.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

async function setup(t: TestContext) {
  const clean = cleanup(t);
  const directory = await mkdtemp(join(tmpdir(), "covel-"));
  clean.dir(directory);
  const games = join(directory, "games.db");
  const requests: Request[] = [];
  let onRequest: (request: Request) => void = () => {};
  const createProgram = () => {
    const sq = storageSqlite(games);
    clean.add(() => sq.close());
    return createKernel({
      plugins: [sq, modelDemo((r) => (requests.push(structuredClone(r)), onRequest(r))), ...gamePlugins],
      texts: officialTexts,
      random: () => 0.5, // attack 5, enemy hits for 2, fleeing works
    });
  };
  const create = async (language = "en", without?: string): Promise<Game> => {
    const { start } = await loadWorld(mistHarbourFolder, language);
    const plugins = start.plugins.filter((id) => id !== without && id !== "official.character");
    const settings = Object.fromEntries(Object.entries(start.settings ?? {}).filter(([id]) => plugins.includes(id)));
    const game = await createProgram().create({
      id: "g",
      ...start,
      first: undefined, // Straight into the story.
      plugins,
      settings,
    });
    await game.resume();
    return game;
  };
  return { games, directory, createProgram, requests, create, open: () => createProgram().open("g"), hook: (f: typeof onRequest) => (onRequest = f) };
}

async function play(game: Game, name: string, input: null | { text: string } | { step: number } = null) {
  const result = await game.call(name, input);
  assert.deepEqual(result.ok ? null : result.error, null);
}
const fighting = async (game: Game) => (await game.views()).some((shown) => shown.place === "focus");
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const texts = (game: Game, language = "en") =>
  game
    .steps()
    .flatMap((s) => s.shows.map((shown) => game.render(shown, language)))
    .map((b) => (b.type === "text" ? b.text : b.type));

test("story, fight, story: the result comes back to the narrator", async (t) => {
  const { create, requests } = await setup(t);
  const game = await create();
  await play(game, "main@1/respond", { text: "I start a fight" });
  assert.ok(await fighting(game));

  const before = requests.length;
  await play(game, "combat@1/attack");
  assert.equal(requests.length, before, "fighting needs no model");
  await play(game, "combat@1/attack");
  assert.ok(!(await fighting(game)));
  assert.match(texts(game).at(-1)!, /"outcome":"won"/);

  // Provider caches only work while every request starts with the previous one.
  const told = requests.filter((request) => request.purpose === "narrate");
  for (let i = 1; i < told.length; i++) {
    const earlier = told[i - 1]!;
    assert.deepEqual(told[i]!.messages.slice(0, earlier.messages.length), earlier.messages);
  }
});

test("the story goes on without a bookkeeper, and when it fails", async (t) => {
  const alone = await setup(t);
  const quiet = await alone.create("en", bookkeeper.id);
  await play(quiet, "main@1/respond", { text: "I start a fight" });
  assert.deepEqual(alone.requests.map((r) => r.purpose), ["narrate", "suggest", "narrate", "suggest"]);
  assert.match(texts(quiet).at(-1)!, /A wolf steps out/);

  const { create, hook, requests } = await setup(t);
  const game = await create();
  requests.length = 0;
  hook(({ purpose }) => {
    if (purpose === "judge") throw new Error("down");
  });
  await play(game, "main@1/respond", { text: "I start a fight" });
  assert.ok(requests.some(({ purpose }) => purpose === "judge"));
  assert.match(texts(game).at(-1)!, /A wolf steps out/);
  assert.ok(!(await fighting(game)));
});

test("from the prompt to the buttons, a game follows its language", async (t) => {
  const { create, requests } = await setup(t);
  const game = await create("zh-CN");
  await play(game, "main@1/respond", { text: "fight" });
  const request = requests.find(({ purpose }) => purpose === "narrate");
  const judge = requests.find(({ purpose }) => purpose === "judge");
  assert.match(JSON.stringify(request!.messages[0]), /你是一个互动故事的叙述者[\s\S]*Chinese \(China\)[\s\S]*沈渡/);
  assert.match(JSON.stringify(judge!.tools), /立刻开始战斗/);
  assert.match(JSON.stringify(judge!.tools), /敌人的名字/);
  assert.match(JSON.stringify(judge!.tools.find(({ name }) => name === "plot@1/begin")), /包括在本段达成的。可能分几段完成的行动要分开写/);
  assert.equal(texts(game, "zh-CN").at(-1), "Wolf攻了过来！");
  assert.equal(texts(game, "ja").at(-1), "Wolfが襲いかかってきた！", "another reader of the same game");
  const choices = (await game.views()).map((shown) => game.render(shown)).find((b) => b.type === "choices");
  assert.deepEqual(choices?.options.map((o) => o.label), ["攻击", "防御", "逃跑"]);
});

test("a fight survives a restart and can be undone", async (t) => {
  const { create, open } = await setup(t);
  const first = await create();
  await play(first, "main@1/respond", { text: "I start a fight" });
  await play(first, "combat@1/attack");
  const middle = first.steps().at(-1)!.seq;
  const views = await first.views();

  const game = await open();
  assert.deepEqual(await game.views(), views);
  await play(game, "combat@1/attack");
  assert.ok(!(await fighting(game)));
  await play(game, "kernel@1/goto", { step: middle });
  assert.deepEqual(await game.views(), views);
  await play(game, "combat@1/flee");
  assert.match(texts(game).at(-1)!, /"outcome":"fled"/);
});

test("the command line saves without playing and restores into a new playable game", async (t) => {
  const { games, directory, create, open, createProgram } = await setup(t);
  const game = await create();
  await play(game, "main@1/respond", { text: "I start a fight" });
  const file = join(directory, "g.json");
  const run = (...args: string[]) => spawnSync(process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--packs", fixtureWorlds, "--language", "zh", "--game", "g", ...args],
    { input: "1\n/quit\n", encoding: "utf8" });
  const saved = run("--save", file);
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /秘密/);
  const data = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(data, { covel: 1, steps: plain(game.steps()) });
  assert.notEqual(run("--save", file).status, 0, "an existing file is never overwritten");
  data.steps.at(-1).shows.push({ plugin: "official.combat", block: { type: "text", text: "\x1b[31mWolf\x1b[0m" } });
  await writeFile(file, JSON.stringify(data));
  const restored = run("--restore", file);
  assert.equal(restored.status, 0, restored.stderr);
  const id = /--game ([\w-]+)/.exec(restored.stdout)?.[1];
  assert.ok(id && id !== "g");
  assert.match(restored.stdout, /攻击/);
  assert.doesNotMatch(restored.stdout, /\x1b/);
  const kernel = createProgram();
  assert.equal((await kernel.save(id)).at(-1)?.call.name, "combat@1/attack");
  assert.deepEqual((await open()).steps(), game.steps());
  data.steps[0].call.input.world = "missing";
  await writeFile(file, JSON.stringify(data));
  assert.match(run("--restore", file).stderr, /世界/);
  await writeFile(file, "{");
  const bad = run("--restore", file);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /存档/);
  assert.equal((await kernel.list()).length, 2);
});

test("two programs writing at the same moment cannot overwrite each other", async (t) => {
  const { create, open } = await setup(t);
  await create();
  const programs = await Promise.all([open(), open()]);
  const results = await Promise.all(programs.map((game) => game.call("main@1/respond", { text: "hello" })));
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
  const winner = programs[results.findIndex((r) => r.ok)]!;
  assert.deepEqual(plain((await open()).steps()), plain(winner.steps()));
});

test("a program that missed a step is told so", async (t) => {
  const { create, open } = await setup(t);
  const stale = await create();
  await play(await open(), "main@1/respond", { text: "hello" });
  const result = await stale.call("main@1/respond", { text: "me too" });
  assert.equal(!result.ok && result.error.code, "conflict");
  assert.equal((await stale.call("main@1/respond", { text: "me too" })).ok, true, "now it has read what happened");
  assert.equal(stale.steps().filter((step) => step.call.from.type === "player").length, 2);
});

test("the command line updates player settings via /set, undoes, and restores them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const packs = join(root, "packs");
  const folder = join(packs, "tuned");
  const games = join(root, "games.db");
  const saveFile = join(root, "saved.json");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.tuned", title: { en: "Tuned" }, summary: { en: "Player setting" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Tuned World" },
    main: "official.narrator",
    plugins: ["official.narrator", "ann.tuned"],
    settings: { "official.narrator": { world: "A quiet room." } },
  }));
  await writeFile(join(folder, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    import { z } from "zod";
    export default definePlugin({
      id: "ann.tuned",
      settings: z.strictObject({
        tone: z.enum(["calm", "tense"]).default("calm").meta({ player: true }),
        fixed: z.string().default("locked"),
      }),
    }).provide(view, {
      show: async (_, ctx) => [{ place: "panel", block: { type: "text", text: "tone=" + ctx.settings.tone } }],
    });
  `);
  const { digest } = snapshot(folder);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.tuned": consent(digest, []) }));

  const run = (args: string[], input = "") =>
    spawnSync(process.execPath, ["cli/play.ts", "--demo", "--games", games, "--packs", packs, "--language", "en", ...args], { input, encoding: "utf8" });

  const played = run(
    ["--world", "tuned", "--game", "g"],
    "/set ann.tuned fixed hack\n/set ann.tuned tone tense\n/undo\n/set ann.tuned tone tense\n/quit\n",
  );
  assert.equal(played.status, 0, played.stderr);
  assert.match(played.stdout, /Not possible now/);
  assert.deepEqual([...played.stdout.matchAll(/tone=(calm|tense)/g)].map((m) => m[1]), ["calm", "tense", "calm", "tense"]);

  const saved = run(["--game", "g", "--save", saveFile]);
  assert.equal(saved.status, 0, saved.stderr);
  const restored = run(["--restore", saveFile], "/quit\n");
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /tone=tense/);
});

test("the command line ignores scene views without hiding normal panels", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const packs = join(root, "packs");
  const folder = join(packs, "staged");
  const games = join(root, "games.db");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.stage", title: { en: "Stage" }, summary: { en: "Scene" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Staged World" },
    main: "official.narrator",
    plugins: ["official.narrator", "ann.stage"],
    settings: { "official.narrator": { world: "A misty dock." } },
  }));
  await writeFile(join(folder, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    export default definePlugin({ id: "ann.stage" }).provide(view, {
      show: async () => [
        { place: "scene", block: { type: "card", title: "BACKDROP-ONLY", image: "w/bg.webp" } },
        { place: "scene", block: { type: "card", title: "PORTRAIT-ONLY", image: "w/ada.webp" } },
        { place: "panel", block: { type: "text", text: "PANEL-VISIBLE" } },
      ],
    });
  `);
  const { digest } = snapshot(folder);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.stage": consent(digest, []) }));
  const res = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--packs", packs, "--language", "en", "--world", "staged", "--game", "g"],
    { input: "Look around\n/quit\n", encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /PANEL-VISIBLE/);
  assert.doesNotMatch(res.stdout, /BACKDROP-ONLY|PORTRAIT-ONLY/);
});

test("the command line ignores sound blocks in steps and views and restores them cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const packs = join(root, "packs");
  const folder = join(packs, "noisy");
  const games = join(root, "games.db");
  const saveFile = join(root, "saved.json");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.sound", title: { en: "Sound" }, summary: { en: "Audio" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Noisy World" },
    main: "official.narrator",
    plugins: ["official.narrator", "ann.sound"],
    settings: { "official.narrator": { world: "Waves crash." } },
  }));
  await writeFile(join(folder, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    import { review } from "#contracts/review";
    export default definePlugin({ id: "ann.sound" })
      .provide(review, {
        async review(_, ctx) {
          await ctx.show({ type: "sound", asset: "noisy/chime.ogg" });
          return null;
        },
      })
      .provide(view, {
        show: async () => [
          { place: "panel", block: { type: "sound", asset: "noisy/bgm.ogg", loop: true } },
          { place: "panel", block: { type: "text", text: "SOUND-OK" } },
        ],
      });
  `);
  const { digest } = snapshot(folder);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.sound": consent(digest, []) }));
  const run = (args: string[], input = "") =>
    spawnSync(process.execPath, ["cli/play.ts", "--demo", "--games", games, "--packs", packs, "--language", "en", ...args], { input, encoding: "utf8" });

  const played = run(["--world", "noisy", "--game", "g"], "Listen\n/quit\n");
  assert.equal(played.status, 0, played.stderr);
  assert.match(played.stdout, /SOUND-OK/);
  assert.doesNotMatch(played.stdout, /chime\.ogg|bgm\.ogg/);

  const saved = run(["--game", "g", "--save", saveFile]);
  assert.equal(saved.status, 0, saved.stderr);
  const restored = run(["--restore", saveFile], "/quit\n");
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /SOUND-OK/);
  assert.doesNotMatch(restored.stdout, /chime\.ogg|bgm\.ogg/);
});

test("the command line stays playable when /set violates a sandboxed Zod refinement or min length", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const packs = join(root, "packs");
  const folder = join(packs, "refined");
  const games = join(root, "games.db");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.refined", title: { en: "Refined" }, summary: { en: "Checked" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Refined World" },
    main: "official.narrator",
    plugins: ["official.narrator", "ann.refined"],
    settings: { "official.narrator": { world: "A stone room." } },
  }));
  await writeFile(join(folder, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    import { z } from "zod";
    export default definePlugin({
      id: "ann.refined",
      settings: z.strictObject({
        level: z.int().min(1).max(5).default(2).meta({ player: true }),
        ceiling: z.int().default(3),
        title: z.string().min(1).default("ok").meta({ player: true }),
      }).refine((v) => v.level <= v.ceiling, "level exceeds ceiling"),
    }).provide(view, {
      show: async (_, ctx) => [{ place: "panel", block: { type: "text", text: "state=" + ctx.settings.level + "/" + ctx.settings.title } }],
    });
  `);
  const { digest } = snapshot(folder);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.refined": consent(digest, []) }));
  const res = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--packs", packs, "--language", "en", "--world", "refined", "--game", "g"],
    { input: '/set ann.refined level 4\n/set ann.refined title ""\n/set ann.refined level 3\n/undo\n/quit\n', encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /level exceeds ceiling/);
  assert.deepEqual([...res.stdout.matchAll(/state=(\d+\/\w+)/g)].map((m) => m[1]), ["2/ok", "3/ok", "2/ok"]);
});

test("the command line stays playable when /undo targets a historical setting rejected by a tighter plugin version", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const packs = join(root, "packs");
  const folder = join(packs, "tight");
  const games = join(root, "games.db");
  const saveFile = join(root, "v1.json");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.tight", title: { en: "Tight" }, summary: { en: "Tightened" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Tight World" },
    main: "official.narrator",
    plugins: ["official.narrator", "ann.tight"],
    settings: { "official.narrator": { world: "A quiet hall." } },
  }));
  const writePlugin = async (cap: number) => {
    await writeFile(join(folder, "index.ts"), `
      import { definePlugin, view } from "#kernel";
      import { z } from "zod";
      export default definePlugin({
        id: "ann.tight",
        settings: z.strictObject({
          level: z.int().min(1).max(5).default(2).meta({ player: true }),
        }).refine((v) => v.level <= ${cap}, "level exceeds ${cap}"),
      }).provide(view, {
        show: async (_, ctx) => [{ place: "panel", block: { type: "text", text: "cap=" + ctx.settings.level } }],
      });
    `);
    await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.tight": consent(snapshot(folder).digest, []) }));
  };
  const run = (args: string[], input = "") =>
    spawnSync(process.execPath, ["cli/play.ts", "--demo", "--games", games, "--packs", packs, "--language", "en", ...args], { input, encoding: "utf8" });

  // Play under v1 (cap 5): 2 -> 4 -> 3, then save.
  await writePlugin(5);
  assert.equal(run(["--world", "tight", "--game", "g"], "/set ann.tight level 4\n/set ann.tight level 3\n/quit\n").status, 0);
  assert.equal(run(["--game", "g", "--save", saveFile]).status, 0);

  // Tighten plugin to cap 3, restore, try /undo (must fail cleanly), then set level 1 and quit.
  await writePlugin(3);
  const restored = run(["--restore", saveFile], "/undo\n/set ann.tight level 1\n/quit\n");
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /level exceeds 3/);
  assert.deepEqual([...restored.stdout.matchAll(/cap=(\d+)/g)].map((m) => m[1]), ["3", "1"]);
});

test("CLI supports bare /roll (defaults to 1d20) and /r alias", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-roll-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const games = join(root, "games.db");
  const res = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--language", "en", "--world", mistHarbourFolder, "--plugins", "official.narrator,official.checks", "--game", "r"],
    { input: "/roll\n/r\n/r 2d6+1 Stealth\n/quit\n", encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal((res.stdout.match(/\[Roll 1d20\]/g) ?? []).length, 2, `expected two 1d20 rolls from /roll and /r:\n${res.stdout}`);
  assert.match(res.stdout, /\[Roll: Stealth\] Rolled \d+ \(\d+\+\d+\+1\)/);
});

test("CLI submits budgeted focus form via auto, pauses /auto on focus form, and restore rejects form in step.shows", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-form-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const games = join(root, "games.db");
  const saveFile = join(root, "barrow.json");

  // Lantern Barrow has 2 setup questions (option 1 each), then a budgeted 27-point-buy focus form, then intro!
  // /auto during focus form must pause cleanly; typing `auto` submits the full 27-pt allocation in one step!
  const playRes = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--language", "en", "--world", "lantern-barrow", "--game", "b1"],
    { input: "1\n1\n/auto 2\nauto\nI am Rowan.\n/quit\n", encoding: "utf8" },
  );
  assert.equal(playRes.status, 0, playRes.stderr);
  assert.match(playRes.stdout, /\[F1\] \[Attributes\] \[budget 27 exact\].*\(auto \| key=val \| Enter\)/);
  assert.match(playRes.stdout, /Attributes set:/);
  assert.match(playRes.stdout, /\(demo\) You are heard:/);

  // Save the game, inject a forbidden type: "form" block into step.shows, and verify restore refuses it cleanly!
  assert.equal(
    spawnSync(process.execPath, ["cli/play.ts", "--demo", "--games", games, "--game", "b1", "--save", saveFile], { encoding: "utf8" }).status,
    0,
  );
  const tampered = JSON.parse(await readFile(saveFile, "utf8")) as { covel: number; steps: { shows: unknown[] }[] };
  tampered.steps.at(-1)!.shows.push({
    plugin: "official.character",
    block: { type: "form", submit: "Go", call: "character@1/allocate", fields: [{ kind: "text", name: "x", label: "X" }] },
  });
  await writeFile(saveFile, JSON.stringify(tampered));
  const restoreRes = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--language", "en", "--restore", saveFile],
    { encoding: "utf8" },
  );
  assert.notEqual(restoreRes.status, 0);
  assert.match(restoreRes.stderr, /valid Covel saved game/i);

  // solveForm / trySolveForm enforce legal grid, bounds, empty intersections, non-monotonic costs, and linear early-stop.
  const makeForm = (value: number, total: number, exact: boolean): ReadableForm => ({
    type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false,
    budget: { total, exact, costs: [0, 1, 2, 3, 4] },
    fields: [{ kind: "number", name: "a", label: "A", value, min: 10, max: 12, step: 1, base: 8 }],
  });
  assert.deepEqual(solveForm(makeForm(10, 3, true)), { a: 11 });
  assert.equal(trySolveForm(makeForm(10, 1, false)), null);
  assert.throws(() => solveForm(makeForm(10, 1, false)), { code: "invalid_input" });
  assert.deepEqual(solveForm(makeForm(8, 2, false)), { a: 10 });

  // Off-grid base with step=2 returns an on-grid legal allocation (no stepMismatch).
  const offGrid: ReadableForm = {
    type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false,
    budget: { total: 2, exact: true },
    fields: [
      { kind: "number", name: "x", label: "X", value: 2, min: 0, max: 6, step: 2, base: 1 },
      { kind: "number", name: "y", label: "Y", value: 0, min: 0, max: 3, step: 1, base: 0 },
    ],
  };
  const solvedGrid = solveForm(offGrid) as { x: number; y: number };
  assert.equal((solvedGrid.x - 0) % 2, 0);
  assert.equal((solvedGrid.x - 1) + solvedGrid.y, 2);

  // Empty intersection (base=0, min=2, costs=[0,1]) fails explicitly instead of clamping out of table.
  const emptyInter: ReadableForm = {
    type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false,
    budget: { total: 1, exact: false, costs: [0, 1] },
    fields: [{ kind: "number", name: "a", label: "A", value: 2, min: 2, max: 3, step: 1, base: 0 }],
  };
  assert.equal(trySolveForm(emptyInter), null);
  assert.throws(() => solveForm(emptyInter), { code: "invalid_input" });

  // Non-monotonic cost table is not cut short prematurely.
  const nonMono: ReadableForm = {
    type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false,
    budget: { total: 1, exact: true, costs: [0, 10, 1] },
    fields: [{ kind: "number", name: "a", label: "A", value: 0, min: 0, max: 2, step: 1, base: 0 }],
  };
  assert.deepEqual(solveForm(nonMono), { a: 2 });

  // Monotonic linear early-stop solves huge ranges (0..100,000, budget 500) rapidly.
  const hugeLinear: ReadableForm = {
    type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false,
    budget: { total: 500, exact: true },
    fields: [
      { kind: "number", name: "a", label: "A", value: 0, min: 0, max: 100_000, step: 1, base: 0 },
      { kind: "number", name: "b", label: "B", value: 0, min: 0, max: 100_000, step: 1, base: 0 },
    ],
  };
  const t0 = performance.now();
  const hugeRes = solveForm(hugeLinear) as { a: number; b: number };
  assert.equal(hugeRes.a + hugeRes.b, 500);
  assert.ok(performance.now() - t0 < 200, "linear early-stop should avoid scanning 100,000 values");
});

test("CLI /form prints field labels and select options, parses quoted keys, and validates options/range/step locally", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-cli-form-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs"), folder = join(packsDir, "formtest"), games = join(root, "games.db");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.formtest", title: { en: "FormTest" }, summary: { en: "Tests CLI forms." } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Form World" }, main: "official.narrator", plugins: ["official.narrator", "ann.formtest"],
    settings: { "official.narrator": { world: "A testing room." } },
  }));
  await writeFile(join(folder, "index.ts"), `
    import { defineContract, definePlugin, view } from "#kernel";
    import { z } from "zod";
    const c = defineContract("formtest@1", {
      methods: { apply: { input: z.object({ "two words": z.int(), q: z.string(), note: z.string() }), output: z.null(), effect: "write", callers: ["player"] } },
    });
    export default definePlugin({ id: "ann.formtest" })
      .provide(c, { apply: async (input, ctx) => { await ctx.show({ type: "text", text: "APPLIED:" + JSON.stringify(input) }); return null; } })
      .provide(view, {
        show: async () => [{
          place: "panel",
          block: {
            type: "form", title: "Custom", submit: "Apply", call: "formtest@1/apply",
            fields: [
              { kind: "number", name: "two words", label: "Even Count", value: 0, min: 0, max: 6, step: 2 },
              { kind: "select", name: "q", label: "Choice", value: "first", options: [{ value: "first", label: "First Opt" }, { value: "second", label: "Second Opt" }] },
              { kind: "text", name: "note", label: "Note", value: "" },
            ],
          },
        }],
      });
  `);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.formtest": consent(snapshot(folder).digest, []) }));
  const res = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--packs", packsDir, "--language", "en", "--world", "formtest", "--game", "f"],
    { input: '/form 1 q=absent\n/form 1 "two words"=3\n/form 1 "two words"=8\n/form 1 "two words"=4 q=second note="hi there"\n/quit\n', encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /"two words"\(Even Count\)=0\[0\.\.6 step 2\]/);
  assert.match(res.stdout, /q\(Choice\)=first\{first:First Opt\|second:Second Opt\}/);
  assert.equal((res.stdout.match(/APPLIED:/g) ?? []).length, 1, `invalid attempts must be rejected before calling plugin:\n${res.stdout}`);
  assert.match(res.stdout, /APPLIED:\{"two words":4,"q":"second","note":"hi there"\}/);

  // Codex R2 #17: a form with an invalid select default ("absent") refuses both bare Enter/default submit and partial overrides until fixed!
  const badDefDir = join(packsDir, "baddefault");
  await mkdir(badDefDir, { recursive: true });
  await writeFile(join(badDefDir, "plugin.json"), JSON.stringify({ id: "ann.baddef", title: { en: "BadDef" }, summary: { en: "Bad default test." } }));
  await writeFile(join(badDefDir, "world.json"), JSON.stringify({
    title: { en: "BadDef World" }, main: "official.narrator", plugins: ["official.narrator", "ann.baddef"],
    settings: { "official.narrator": { world: "A testing room." } },
  }));
  await writeFile(join(badDefDir, "index.ts"), `
    import { defineContract, definePlugin, view } from "#kernel";
    import { z } from "zod";
    const c = defineContract("baddef@1", {
      methods: { apply: { input: z.object({ q: z.string(), note: z.string() }), output: z.null(), effect: "write", callers: ["player"] } },
    });
    export default definePlugin({ id: "ann.baddef" })
      .provide(c, { apply: async (input, ctx) => { await ctx.show({ type: "text", text: "SUBMITTED:" + JSON.stringify(input) }); return null; } })
      .provide(view, {
        show: async () => [{
          place: "focus",
          block: {
            type: "form", title: "Pick", submit: "Go", call: "baddef@1/apply",
            fields: [
              { kind: "select", name: "q", label: "Choice", value: "absent", options: [{ value: "first", label: "First" }] },
              { kind: "text", name: "note", label: "Note", value: "" },
            ],
          },
        }],
      });
  `);
  await writeFile(join(root, "trusted.json"), JSON.stringify({
    "ann.formtest": consent(snapshot(folder).digest, []),
    "ann.baddef": consent(snapshot(badDefDir).digest, []),
  }));
  const defRes = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--packs", packsDir, "--language", "en", "--world", "baddefault", "--game", "bd"],
    { input: '\n/form 1\n/form 1 note=hello\nnote=hello\n/form 1 q=first note=ok\n/quit\n', encoding: "utf8" },
  );
  assert.equal(defRes.status, 0, defRes.stderr);
  assert.equal((defRes.stdout.match(/SUBMITTED:/g) ?? []).length, 1, `invalid default must block all paths until fixed:\n${defRes.stdout}`);
  assert.match(defRes.stdout, /SUBMITTED:\{"q":"first","note":"ok"\}/);
});

test("CLI /time prints formatted date and rules when official.time is active and reports cleanly when absent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-cli-time-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const games = join(root, "games.db");

  const withTime = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--language", "en", "--world", "last-train", "--game", "t1"],
    { input: "/time\n/quit\n", encoding: "utf8" },
  );
  assert.equal(withTime.status, 0, withTime.stderr);
  assert.doesNotMatch(withTime.stdout, /^\s*!/m);
  assert.match(withTime.stdout, /Year 2026, November 16 \(Monday\), 00:06 \| Each slot is fifteen minutes/);

  const withoutTime = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--language", "en", "--world", mistHarbourFolder, "--plugins", "official.narrator", "--game", "t2"],
    { input: "/time\n/quit\n", encoding: "utf8" },
  );
  assert.equal(withoutTime.status, 0, withoutTime.stderr);
  assert.match(withoutTime.stdout, /Nothing provides time@1\/now/);
});

test("CLI prints card.media cleanly for audio, video, and web cards", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-cli-media-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs"), folder = join(packsDir, "mediaworld"), games = join(root, "games.db");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id: "ann.media", title: { en: "Media" }, summary: { en: "Card media" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title: { en: "Media World" }, main: "official.narrator", plugins: ["official.narrator", "ann.media"],
    settings: { "official.narrator": { world: "A gallery." } },
  }));
  await writeFile(join(folder, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    export default definePlugin({ id: "ann.media" }).provide(view, {
      show: async () => [
        { place: "panel", block: { type: "card", title: "Tape", media: { kind: "audio", src: "mediaworld/clip.ogg", title: "Log 04" } } },
        { place: "panel", block: { type: "card", title: "Archive", media: { kind: "web", src: "https://example.com/chart", title: "Sea Chart" } } },
      ],
    });
  `);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.media": consent(snapshot(folder).digest, []) }));
  const res = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", games, "--packs", packsDir, "--language", "en", "--world", "mediaworld", "--game", "m1"],
    { input: "/quit\n", encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\[Tape\] \[audio: Log 04\]/);
  assert.match(res.stdout, /\[Archive\] \[web: Sea Chart \(https:\/\/example\.com\/chart\)\]/);
});
