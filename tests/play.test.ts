import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, type Game } from "#kernel";
import { combatPlugin } from "../plugins/combat/index.ts";
import { modelDemo, type Request } from "../plugins/model-demo/index.ts";
import { narrator } from "../plugins/narrator/index.ts";
import { storageJsonl } from "../plugins/storage-jsonl/index.ts";
import { loadWorld, officialTexts } from "../cli/program.ts";

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(directory, { recursive: true }));
  const requests: Request[] = [];
  const createProgram = () =>
    createKernel({
      plugins: [storageJsonl(directory), modelDemo((r) => requests.push(structuredClone(r))), narrator, combatPlugin],
      texts: officialTexts,
      random: () => 0.5, // attack 5, enemy hits for 2, fleeing works
    });
  const create = async (language = "en"): Promise<Game> => {
    const { start } = await loadWorld(join(import.meta.dirname, "../worlds/mist-harbour"), language);
    const game = await createProgram().create({ id: "g", ...start });
    await game.resume();
    return game;
  };
  return { file: join(directory, "g.jsonl"), requests, create, open: () => createProgram().open("g") };
}

async function play(game: Game, name: string, input: null | { text: string } | { step: number } = null) {
  const result = await game.call(name, input);
  assert.deepEqual(result.ok ? null : result.error, null);
}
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
  assert.deepEqual((await game.views()).map((v) => v.place), ["panel", "focus"]);

  const before = requests.length;
  await play(game, "combat@1/attack");
  assert.equal(requests.length, before, "fighting needs no model");
  await play(game, "combat@1/attack");
  assert.deepEqual(await game.views(), []);
  assert.match(texts(game).at(-1)!, /"outcome":"won"/);

  // Provider caches only work while every request starts with the previous one.
  for (let i = 1; i < requests.length; i++) {
    const earlier = requests[i - 1]!;
    assert.deepEqual(requests[i]!.messages.slice(0, earlier.messages.length), earlier.messages);
    assert.deepEqual(requests[i]!.tools, earlier.tools);
  }
});

test("from the prompt to the buttons, a game follows its language", async (t) => {
  const { create, requests } = await setup(t);
  const game = await create("zh-CN");
  await play(game, "main@1/respond", { text: "fight" });
  const [request] = requests;
  assert.match(JSON.stringify(request!.messages[0]), /你是一个互动故事的叙述者[\s\S]*Chinese \(China\)[\s\S]*沈渡/);
  assert.match(request!.tools[0]!.description, /立刻开始战斗/);
  assert.match(JSON.stringify(request!.tools), /敌人的名字/);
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
  assert.deepEqual(await game.views(), []);
  await play(game, "kernel@1/goto", { step: middle });
  assert.deepEqual(await game.views(), views);
  await play(game, "combat@1/flee");
  assert.match(texts(game).at(-1)!, /"outcome":"fled"/);
});

test("two programs writing at the same moment cannot overwrite each other", async (t) => {
  const { create, open, file } = await setup(t);
  await create();
  const programs = await Promise.all([open(), open()]);
  const results = await Promise.all(programs.map((game) => game.call("main@1/respond", { text: "hello" })));
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
  const winner = programs[results.findIndex((r) => r.ok)]!;
  assert.deepEqual(plain((await open()).steps()), plain(winner.steps()));
});

test("a line cut off by a crash is dropped, and two programs cannot both write", async (t) => {
  const { create, open, file } = await setup(t);
  const stale = await create();
  await appendFile(file, '{"v":1,"seq":2,"par');
  const game = await open();
  await play(game, "main@1/respond", { text: "hello" });
  assert.deepEqual(plain((await open()).steps()), plain(game.steps()));

  const result = await stale.call("main@1/respond", { text: "me too" });
  assert.equal(!result.ok && result.error.code, "conflict");
});
