import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { createKernel, type Game } from "#kernel";
import bookkeeper from "../plugins/bookkeeper/index.ts";
import { modelDemo, type Request } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";
import { loadWorld, solveForm, trySolveForm, type ReadableForm } from "../cli/program.ts";
import { parseKeyValueInput } from "../cli/session.ts";
import { createStreamSanitizer, formatBlockForTerminal, parseDisplayPack, pickableChoicesForTerminal, printTerminalViews, resolveBlockStyle, sanitizeTerminalText } from "../cli/terminal.ts";
import { cleanup } from "./cleanup.ts";
import { fixtureWorlds, mistHarbourFolder } from "./fixtures.ts";
import { runNodeStdin, tempDir } from "./http-harness.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

async function setup(t: TestContext) {
  const clean = cleanup(t);
  const directory = await tempDir(clean);
  const games = join(directory, "games.db");
  const requests: Request[] = [];
  let onRequest: (request: Request) => void = () => {};
  const createProgram = () => {
    const sq = storageSqlite(games);
    clean.add(() => sq.close());
    return createKernel({
      plugins: [sq, modelDemo((r) => (requests.push(structuredClone(r)), onRequest(r))), ...gamePlugins],
      texts: officialTexts,
      random: () => 0.5,
    });
  };
  const create = async (language = "en", without?: string): Promise<Game> => {
    const { start } = await loadWorld(mistHarbourFolder, language);
    const plugins = start.plugins.filter((id) => id !== without && id !== "official.character");
    const settings = Object.fromEntries(Object.entries(start.settings ?? {}).filter(([id]) => plugins.includes(id)));
    const game = await createProgram().create({ id: "g", ...start, first: undefined, plugins, settings });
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
  game.steps().flatMap((s) => s.shows.map((shown) => game.render(shown, language))).map((b) => (b.type === "text" ? b.text : b.type));
const runPlay = (args: string[], input = "") => runNodeStdin(["cli/play.ts", "--demo", ...args], input);

async function cliPacks(t: TestContext) {
  const root = await tempDir(t);
  const packs = join(root, "packs");
  const games = join(root, "games.db");
  const run = (args: string[], input = "") => runPlay(["--games", games, "--packs", packs, "--language", "en", ...args], input);
  return { root, packs, run };
}

describe("play", { concurrency: true }, () => {
test("story-fight-story preserves cache prefix, survives restart/goto/flee, and handles bookkeeper off or down", async (t) => {
  const { create, open, requests } = await setup(t);
  const game = await create();
  await play(game, "main@1/respond", { text: "I start a fight" });
  assert.ok(await fighting(game));
  const before = requests.length;
  await play(game, "combat@1/attack");
  assert.equal(requests.length, before, "fighting needs no model");
  const middle = game.steps().at(-1)!.seq;
  const midViews = await game.views();

  // Reopen mid-fight, finish winning, verify narrator receives outcome & cache prefix stays append-only, then goto(middle) + flee.
  const reopened = await open();
  assert.deepEqual(await reopened.views(), midViews);
  await play(reopened, "combat@1/attack");
  assert.ok(!(await fighting(reopened)));
  const told = requests.filter((r) => r.purpose === "narrate");
  assert.match(told.at(-1)!.messages.at(-1)!.text, /"outcome":"won"/);
  assert.doesNotMatch(texts(reopened).at(-1)!, /\[event\]|"outcome"/);
  for (let i = 1; i < told.length; i++) assert.deepEqual(told[i]!.messages.slice(0, told[i - 1]!.messages.length), told[i - 1]!.messages);
  await play(reopened, "kernel@1/goto", { step: middle });
  assert.deepEqual(await reopened.views(), midViews);
  await play(reopened, "combat@1/flee");
  assert.match(requests.filter((r) => r.purpose === "narrate").at(-1)!.messages.at(-1)!.text, /"outcome":"fled"/);
  assert.doesNotMatch(texts(reopened).at(-1)!, /\[event\]|"outcome"/);

  // Without bookkeeper, and when judge fails, story keeps advancing without entering combat.
  const alone = await setup(t);
  const quiet = await alone.create("en", bookkeeper.id);
  await play(quiet, "main@1/respond", { text: "I start a fight" });
  assert.deepEqual(alone.requests.map((r) => r.purpose), ["narrate", "suggest", "narrate", "suggest"]);
  assert.match(texts(quiet).at(-1)!, /A wolf steps out/);

  const down = await setup(t);
  const dg = await down.create();
  down.requests.length = 0;
  down.hook(({ purpose }) => { if (purpose === "judge") throw new Error("down"); });
  await play(dg, "main@1/respond", { text: "I start a fight" });
  assert.ok(down.requests.some(({ purpose }) => purpose === "judge"));
  assert.match(texts(dg).slice(-2).join("\n"), /A wolf steps out[\s\S]*Background state or suggestions update did not finish/);
  assert.ok(!(await fighting(dg)));
});

test("localization follows game/reader language, concurrent writers serialize, and stale handles report conflict", async (t) => {
  const { create, requests } = await setup(t);
  const game = await create("zh-CN");
  assert.doesNotMatch(texts(game).join(" "), /\[event\]|"reason"/);
  await play(game, "main@1/respond", { text: "hello" });
  assert.match(texts(game).at(-1)!, /\u5df2\u6536\u5230\uff1ahello/);
  await play(game, "main@1/respond", { text: "fight" });
  const narrate = requests.find(({ purpose }) => purpose === "narrate");
  const judge = requests.find(({ purpose }) => purpose === "judge");
  assert.match(JSON.stringify(narrate!.messages[0]), /\u4f60\u662f\u4e00\u4e2a\u4e92\u52a8\u6545\u4e8b\u7684\u53d9\u8ff0\u8005[\s\S]*Chinese \(China\)[\s\S]*\u6c88\u6e21/);
  assert.match(JSON.stringify(judge!.tools), /\u7acb\u523b\u5f00\u59cb\u6218\u6597/);
  assert.match(JSON.stringify(judge!.tools), /\u654c\u4eba\u7684\u540d\u5b57/);
  assert.match(JSON.stringify(judge!.tools.find(({ name }) => name === "plot@1/begin")), /\u5305\u62ec\u5728\u672c\u6bb5\u8fbe\u6210\u7684\u3002\u53ef\u80fd\u5206\u51e0\u6bb5\u5b8c\u6210\u7684\u884c\u52a8\u8981\u5206\u5f00\u5199/);
  assert.equal(texts(game, "zh-CN").at(-1), "\u72fc\u653b\u4e86\u8fc7\u6765\uff01");
  assert.equal(texts(game, "ja").at(-1), "\u72fc\u304c\u8972\u3044\u304b\u304b\u3063\u3066\u304d\u305f\uff01");
  const choices = (await game.views()).map((shown) => game.render(shown)).find((b) => b.type === "choices");
  assert.deepEqual(choices?.options.map((o) => o.label), ["\u653b\u51fb", "\u9632\u5fa1", "\u9003\u8dd1"]);

  // Concurrent writers cannot overwrite each other.
  const c1 = await setup(t);
  await c1.create();
  const programs = await Promise.all([c1.open(), c1.open()]);
  const results = await Promise.all(programs.map((g) => g.call("main@1/respond", { text: "hello" })));
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
  assert.deepEqual(plain((await c1.open()).steps()), plain(programs[results.findIndex((r) => r.ok)]!.steps()));

  // Stale handle is told conflict, then succeeds after catching up.
  const c2 = await setup(t);
  const stale = await c2.create();
  await play(await c2.open(), "main@1/respond", { text: "hello" });
  const conflict = await stale.call("main@1/respond", { text: "me too" });
  assert.equal(!conflict.ok && conflict.error.code, "conflict");
  assert.equal((await stale.call("main@1/respond", { text: "me too" })).ok, true);
  assert.equal(stale.steps().filter((s) => s.call.from.type === "player").length, 2);
});

test("CLI --save/--restore strips ANSI, never overwrites, rejects invalid/missing worlds, and rejects tampered form shows", async (t) => {
  const { games, directory, create, open, createProgram } = await setup(t);
  const game = await create();
  await play(game, "main@1/respond", { text: "I start a fight" });
  const file = join(directory, "g.json");
  const run = (...args: string[]) => runPlay(["--games", games, "--packs", fixtureWorlds, "--language", "zh", "--game", "g", ...args], "1\n/quit\n");

  const saved = await run("--save", file);
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /\u79d8\u5bc6/);
  const data = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(data, { covel: 1, steps: plain(game.steps()) });
  assert.notEqual((await run("--save", file)).status, 0);

  data.steps.at(-1).shows.push({ plugin: "official.combat", block: { type: "text", text: "\x1b[31mWolf\x1b[0m" } });
  await writeFile(file, JSON.stringify(data));
  const restored = await run("--restore", file);
  assert.equal(restored.status, 0, restored.stderr);
  const id = /--game ([\w-]+)/.exec(restored.stdout)?.[1];
  assert.ok(id && id !== "g");
  assert.match(restored.stdout, /\u653b\u51fb/);
  assert.doesNotMatch(restored.stdout, /\x1b/);
  const kernel = createProgram();
  assert.equal((await kernel.save(id)).at(-1)?.call.name, "combat@1/attack");
  assert.deepEqual((await open()).steps(), game.steps());

  // Forbidden form block in step.shows, missing world, and malformed JSON all refuse cleanly.
  const tampered = structuredClone(data);
  tampered.steps.at(-1).shows.push({ plugin: "official.character", block: { type: "form", submit: "Go", call: "character@1/allocate", fields: [{ kind: "text", name: "x", label: "X" }] } });
  await writeFile(file, JSON.stringify(tampered));
  const badForm = await runPlay(["--games", games, "--language", "en", "--restore", file]);
  assert.notEqual(badForm.status, 0);
  assert.match(badForm.stderr, /valid Covel saved game/i);

  data.steps[0].call.input.world = "missing";
  await writeFile(file, JSON.stringify(data));
  assert.match((await run("--restore", file)).stderr, /\u4e16\u754c/);
  await writeFile(file, "{");
  const bad = await run("--restore", file);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /\u5b58\u6863/);
  assert.equal((await kernel.list()).length, 2);
});

test("CLI /set refinements and /undo, scene/sound hiding, card.media, and /form validation", async (t) => {
  const { root, packs, run } = await cliPacks(t);
  const saveFile = join(root, "combo.json");
  const comboDir = join(packs, "combo");
  const formDir = join(packs, "formtest");
  await Promise.all([comboDir, formDir].map((dir) => mkdir(dir, { recursive: true })));

  await writeFile(join(comboDir, "plugin.json"), JSON.stringify({ id: "ann.combo", title: { en: "Combo" }, summary: { en: "CLI pack" } }));
  await writeFile(join(comboDir, "world.json"), JSON.stringify({
    title: { en: "Combo World" }, main: "official.narrator", plugins: ["official.narrator", "ann.combo", "ann.formtest"],
    settings: { "official.narrator": { world: "A quiet dock." } },
  }));
  await writeFile(join(comboDir, "index.ts"), `
    import { definePlugin, view } from "#kernel";
    import { review } from "#contracts/review";
    import { z } from "zod";
    export default definePlugin({
      id: "ann.combo",
      settings: z.strictObject({
        tone: z.enum(["calm", "tense"]).default("calm").meta({ player: true }),
        fixed: z.string().default("locked"),
        level: z.int().min(1).max(5).default(2).meta({ player: true }),
        ceiling: z.int().default(3),
        title: z.string().min(1).default("ok").meta({ player: true }),
      }).refine((v) => v.level <= v.ceiling, "level exceeds ceiling"),
    })
      .provide(review, { async review(_, ctx) { await ctx.show({ type: "sound", asset: "combo/chime.ogg" }); return null; } })
      .provide(view, {
        show: async (_, ctx) => [
          { place: "scene", block: { type: "card", title: "BACKDROP-ONLY", image: "w/bg.webp" } },
          { place: "scene", block: { type: "card", title: "PORTRAIT-ONLY", image: "w/ada.webp" } },
          { place: "panel", block: { type: "sound", asset: "combo/bgm.ogg", loop: true } },
          { place: "panel", block: { type: "text", text: "state=" + ctx.settings.tone + "/" + ctx.settings.level + "/" + ctx.settings.title } },
          { place: "panel", block: { type: "card", title: "Tape", media: { kind: "audio", src: "combo/clip.ogg", title: "Log 04" } } },
          { place: "panel", block: { type: "card", title: "Archive", media: { kind: "web", src: "https://example.com/chart", title: "Sea Chart" } } },
        ],
      });
  `);

  await writeFile(join(formDir, "plugin.json"), JSON.stringify({ id: "ann.formtest", title: { en: "FormTest" }, summary: { en: "Forms" } }));
  await writeFile(join(formDir, "index.ts"), `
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
        }, {
          place: "panel", block: {
            type: "choices", layout: { kind: "hand" },
            options: [{ label: "Apply preset", description: "Even", call: "formtest@1/apply", input: { "two words": 2, q: "first", note: "preset" } }],
          },
        }],
      });
  `);

  await writeFile(join(root, "trusted.json"), JSON.stringify({
    "ann.combo": consent(snapshot(comboDir).digest, []),
    "ann.formtest": consent(snapshot(formDir).digest, []),
  }));
  const played = await run(
    ["--world", "combo", "--game", "g"],
    [
      "/set ann.combo fixed hack",
      "/set ann.combo level 4",
      '/set ann.combo title ""',
      "/set ann.combo level 3",
      "/undo",
      "/set ann.combo tone tense",
      "/undo",
      "/set ann.combo tone tense",
      "/form 1 q=absent",
      '/form 1 "two words"=3',
      '/form 1 "two words"=8',
      '/form 1 "two words"=4 q=second note="hi there"',
      "1",
      "/quit",
    ].join("\n") + "\n",
  );
  assert.equal(played.status, 0, played.stderr);
  assert.match(played.stdout, /Not possible now/);
  assert.match(played.stdout, /level exceeds ceiling/);
  assert.doesNotMatch(played.stdout, /BACKDROP-ONLY|PORTRAIT-ONLY|chime\.ogg|bgm\.ogg/);
  assert.match(played.stdout, /\[Tape\] \[audio: Log 04\]/);
  assert.match(played.stdout, /\[Archive\] \[web: Sea Chart \(https:\/\/example\.com\/chart\)\]/);
  assert.match(played.stdout, /"two words"\(Even Count\)=0\[0\.\.6 step 2\]/);
  assert.match(played.stdout, /q\(Choice\)=first\{first:First Opt\|second:Second Opt\}/);
  assert.match(played.stdout, /^1\. Apply preset - Even$/m);
  assert.equal((played.stdout.match(/APPLIED:/g) ?? []).length, 2);
  assert.match(played.stdout, /APPLIED:\{"two words":2,"q":"first","note":"preset"\}/);
  assert.match(played.stdout, /APPLIED:\{"two words":4,"q":"second","note":"hi there"\}/);
  assert.deepEqual(
    [...played.stdout.matchAll(/state=(\w+\/\d+\/\w+)/g)].map((m) => m[1]),
    ["calm/2/ok", "calm/3/ok", "calm/2/ok", "tense/2/ok", "calm/2/ok", "tense/2/ok"],
  );

  assert.equal((await run(["--game", "g", "--save", saveFile])).status, 0);
  const restored = await run(["--restore", saveFile], "/quit\n");
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /state=tense\/2\/ok/);
  assert.doesNotMatch(restored.stdout, /chime\.ogg|bgm\.ogg/);
});

test("CLI blocks an invalid select default until explicitly corrected", async (t) => {
  const { root, packs, run } = await cliPacks(t);
  const badDefDir = join(packs, "baddefault");
  await mkdir(badDefDir, { recursive: true });
  await writeFile(join(badDefDir, "plugin.json"), JSON.stringify({ id: "ann.baddef", title: { en: "BadDef" }, summary: { en: "Bad default" } }));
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

  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.baddef": consent(snapshot(badDefDir).digest, []) }));
  const defRes = await run(["--world", "baddefault", "--game", "bd"], "\n/form 1\n/form 1 note=hello\nnote=hello\n/form 1 q=first note=ok\n/quit\n");
  assert.equal(defRes.status, 0, defRes.stderr);
  assert.equal((defRes.stdout.match(/SUBMITTED:/g) ?? []).length, 1);
  assert.match(defRes.stdout, /SUBMITTED:\{"q":"first","note":"ok"\}/);
});

test("CLI /undo rejects a historical level above a tightened plugin limit and keeps the game playable", async (t) => {
  const { root, packs, run } = await cliPacks(t);
  const tightSave = join(root, "tight.json");
  const tightDir = join(packs, "tight");
  await mkdir(tightDir, { recursive: true });
  await writeFile(join(tightDir, "plugin.json"), JSON.stringify({ id: "ann.tight", title: { en: "Tight" }, summary: { en: "Tightened" } }));
  await writeFile(join(tightDir, "world.json"), JSON.stringify({
    title: { en: "Tight World" }, main: "official.narrator", plugins: ["official.narrator", "ann.tight"],
    settings: { "official.narrator": { world: "A quiet hall." } },
  }));
  const writeTight = async (cap: number) => {
    await writeFile(join(tightDir, "index.ts"), `
      import { definePlugin, view } from "#kernel";
      import { z } from "zod";
      export default definePlugin({
        id: "ann.tight",
        settings: z.strictObject({ level: z.int().min(1).max(5).default(2).meta({ player: true }) }).refine((v) => v.level <= ${cap}, "level exceeds ${cap}"),
      }).provide(view, { show: async (_, ctx) => [{ place: "panel", block: { type: "text", text: "cap=" + ctx.settings.level } }] });
    `);
    await writeFile(join(root, "trusted.json"), JSON.stringify({
      "ann.tight": consent(snapshot(tightDir).digest, []),
    }));
  };

  await writeTight(5);
  assert.equal((await run(["--world", "tight", "--game", "tg"], "/set ann.tight level 4\n/set ann.tight level 3\n/quit\n")).status, 0);
  assert.equal((await run(["--game", "tg", "--save", tightSave])).status, 0);
  await writeTight(3);
  const tightRes = await run(["--restore", tightSave], "/undo\n/set ann.tight level 1\n/quit\n");
  assert.equal(tightRes.status, 0, tightRes.stderr);
  assert.match(tightRes.stdout, /level exceeds 3/);
  assert.deepEqual([...tightRes.stdout.matchAll(/cap=(\d+)/g)].map((m) => m[1]), ["3", "1"]);
});

test("CLI /roll, /r, /time, budgeted focus form auto & /auto pause, and solveForm edge cases", async (t) => {
  const root = await tempDir(t, "covel-cli-cmds-");

  // Run the 3 independent CLI sessions in parallel against isolated DB files.
  const [rollRes, timeRes, barrow] = await Promise.all([
    runPlay(
      ["--games", join(root, "r.db"), "--language", "en", "--world", mistHarbourFolder, "--plugins", "official.narrator,official.checks", "--game", "r"],
      "/roll\n/r\n/r 2d6+1 Stealth\n/undo\n/time\n/quit\n",
    ),
    runPlay(["--games", join(root, "t1.db"), "--language", "en", "--world", "last-train", "--game", "t1"], "/time\n/quit\n"),
    runPlay(["--games", join(root, "b1.db"), "--language", "en", "--world", "lantern-barrow", "--game", "b1"], "1\n1\n/auto 2\nauto\nI am Rowan.\n/quit\n"),
  ]);
  assert.equal(rollRes.status, 0, rollRes.stderr);
  assert.equal((rollRes.stdout.match(/\[1d20\] \d+/g) ?? []).length, 2);
  assert.match(rollRes.stdout, /\[Stealth\] \d+ \(\d+, \d+\)/);
  assert.match(rollRes.stdout, /Nothing to undo\./);
  assert.match(rollRes.stdout, /Nothing provides time@1\/now/);

  assert.equal(timeRes.status, 0, timeRes.stderr);
  assert.doesNotMatch(timeRes.stdout, /^\s*!/m);
  assert.match(timeRes.stdout, /November 16, 2026 \(Monday\), 00:06 \| Each slot is fifteen minutes/);

  assert.equal(barrow.status, 0, barrow.stderr);
  assert.match(barrow.stdout, /\[F1\] \[Attributes\] \[budget 27 exact\].*\(auto \| key=val \| Enter\)/);
  assert.match(barrow.stdout, /Attributes set:/);
  assert.match(barrow.stdout, /\(demo\) Demo mode: no model is connected\./);
  assert.doesNotMatch(barrow.stdout, /\[event\]|"reason"/);

  // solveForm / trySolveForm: legal grid, bounds, empty intersection, non-monotonic costs, huge linear early-stop.
  const makeForm = (value: number, total: number, exact: boolean): ReadableForm => ({
    type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false,
    budget: { total, exact, costs: [0, 1, 2, 3, 4] },
    fields: [{ kind: "number", name: "a", label: "A", value, min: 10, max: 12, step: 1, base: 8 }],
  });
  assert.deepEqual(solveForm(makeForm(10, 3, true)), { a: 11 });
  assert.equal(trySolveForm(makeForm(10, 1, false)), null);
  assert.throws(() => solveForm(makeForm(10, 1, false)), { code: "invalid_input" });
  assert.deepEqual(solveForm(makeForm(8, 2, false)), { a: 10 });

  const solvedGrid = solveForm({
    type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false, budget: { total: 2, exact: true },
    fields: [{ kind: "number", name: "x", label: "X", value: 2, min: 0, max: 6, step: 2, base: 1 }, { kind: "number", name: "y", label: "Y", value: 0, min: 0, max: 3, step: 1, base: 0 }],
  }) as { x: number; y: number };
  assert.equal(solvedGrid.x % 2, 0);
  assert.equal((solvedGrid.x - 1) + solvedGrid.y, 2);

  const emptyInter: ReadableForm = {
    type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false,
    budget: { total: 1, exact: false, costs: [0, 1] },
    fields: [{ kind: "number", name: "a", label: "A", value: 2, min: 2, max: 3, step: 1, base: 0 }],
  };
  assert.equal(trySolveForm(emptyInter), null);
  assert.throws(() => solveForm(emptyInter), { code: "invalid_input" });

  assert.deepEqual(solveForm({
    type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false,
    budget: { total: 1, exact: true, costs: [0, 10, 1] },
    fields: [{ kind: "number", name: "a", label: "A", value: 0, min: 0, max: 2, step: 1, base: 0 }],
  }), { a: 2 });

  const t0 = performance.now();
  const huge = solveForm({
    type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false, budget: { total: 500, exact: true },
    fields: [{ kind: "number", name: "a", label: "A", value: 0, min: 0, max: 100_000, step: 1, base: 0 }, { kind: "number", name: "b", label: "B", value: 0, min: 0, max: 100_000, step: 1, base: 0 }],
  }) as { a: number; b: number };
  assert.equal(huge.a + huge.b, 500);
  assert.ok(performance.now() - t0 < 200);
});

const compactMapPack = parseDisplayPack({
  id: "demo.compact-map",
  title: "Compact Map",
  rules: [
    {
      match: { plugin: "demo.travel", place: "focus", type: "choices", layout: "spatial" },
      display: { density: "compact", mapStyle: "graph", currentMarker: "@", numberStyle: "bracket" },
    },
    {
      match: { type: "card" },
      display: { border: "box", showShareBar: true },
    },
  ],
});

async function makeTravelPacks(t: TestContext, prefix: string) {
  const root = await tempDir(t, prefix);
  const packsDir = join(root, "packs");
  const pluginDir = join(packsDir, "travel");
  const gamesDb = join(root, "games.db");
  await mkdir(join(pluginDir, "texts/en"), { recursive: true });
  await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({
    id: "demo.travel", title: { en: "Harbor Travel" }, summary: { en: "Spatial travel plugin" }, uses: [],
  }));
  await writeFile(join(pluginDir, "texts/en/texts.json"), JSON.stringify({
    dock: "Dock", tower: "Tower", go_tower: "Walk to Tower", go_dock: "Return to Dock", arrived: "Arrived at {place}.",
  }));
  await writeFile(join(pluginDir, "world.json"), JSON.stringify({
    title: { en: "Travel World" }, main: "official.narrator", plugins: ["official.narrator", "demo.travel"],
    settings: { "official.narrator": { world: "A tiny coastal map." } },
  }));
  await writeFile(join(pluginDir, "index.ts"), `
    import { z } from "zod";
    import { defineContract, definePlugin, view } from "#kernel";
    const travel = defineContract("travel@1", {
      methods: {
        go: {
          description: "Move to a connected node.",
          input: z.object({ to: z.enum(["dock", "tower"]), steps: z.int().default(1) }),
          output: z.object({ at: z.string(), steps: z.int() }),
          effect: "write",
          callers: ["player"],
        },
      },
    });
    export default definePlugin({ id: "demo.travel", state: { at: z.string().default("dock") } })
      .provide(travel, {
        async go({ to, steps }, ctx) {
          await ctx.state.set("at", to);
          await ctx.show({ type: "text", text: { key: "arrived", values: { place: to } } });
          return { at: to, steps };
        },
      })
      .provide(view, {
        async show(_, ctx) {
          const at = await ctx.state.get("at");
          const next = at === "dock" ? "tower" : "dock";
          return [{
            place: "focus",
            block: {
              type: "choices",
              options: [{ label: { key: next === "tower" ? "go_tower" : "go_dock" }, call: "travel@1/go", input: { to: next } }],
              layout: {
                kind: "spatial",
                nodes: [
                  { x: 10, y: 50, label: { key: "dock" }, current: at === "dock", ...(next === "dock" ? { option: 0 } : {}) },
                  { x: 80, y: 20, label: { key: "tower" }, current: at === "tower", ...(next === "tower" ? { option: 0 } : {}) },
                ],
                edges: [[0, 1]],
              },
            },
          }];
        },
      });
  `);
  await writeFile(join(pluginDir, "display.json"), JSON.stringify(compactMapPack));
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "demo.travel": consent(snapshot(pluginDir).digest, []) }));
  const runCovel = (args: string[], input = "") =>
    runNodeStdin(["cli/covel.ts", "--packs", packsDir, "--games", gamesDb, "--language", "en", "--demo", ...args], input);
  return { root, packsDir, gamesDb, runCovel };
}

test("terminal sanitizer, declarative display packs, key=value parsing, and view formatting", () => {
  // 1. Terminal sanitizer neutralizes split OSC/CSI/BiDi/C0 controls across streaming chunks.
  assert.equal(sanitizeTerminalText("Hi \x1b[31mred\x1b[0m \x1b]52;c;ZXZpbA==\x07\u202eok\r\nnext\x00"), "Hi red ok\nnext");
  const stream = createStreamSanitizer();
  const s1 = stream.push("Safe \x1b]52;c;");
  const s2 = stream.push("ZXZpbA==\x07 tail \x1b[3");
  const s3 = stream.push("1mX\x1b[0m");
  assert.equal(s1 + s2 + s3 + stream.flush(), "Safe  tail X");

  // 2. Declarative display pack matches plugin/place/type/layout cleanly and never alters choice numbering.
  const spatialBlock = {
    type: "choices" as const,
    options: [{ label: "Go to Tower", description: "Steep climb", call: "travel@1/go", input: { to: "tower" } }],
    layout: {
      kind: "spatial" as const,
      nodes: [
        { x: 10, y: 50, label: "Dock", current: true },
        { x: 80, y: 20, label: "Tower", option: 0 },
      ],
      edges: [[0, 1] as [number, number]],
    },
  };
  const style = resolveBlockStyle({ plugin: "demo.travel", place: "focus", block: spatialBlock }, compactMapPack);
  const renderedMap = formatBlockForTerminal(spatialBlock, 0, { style });
  assert.equal(renderedMap.choiceCount, 1);
  assert.match(renderedMap.lines.join("\n"), /@ Dock -> Tower/);
  assert.match(renderedMap.lines.join("\n"), /\[1\] Go to Tower/);
  assert.doesNotMatch(renderedMap.lines.join("\n"), /Steep climb/);
  const renderedCard = formatBlockForTerminal(
    { type: "card", title: "Fuel", rows: [{ name: "Oil", value: "3/4", share: 0.75 }] },
    0,
    { style: resolveBlockStyle({ plugin: "demo.travel", place: "status", block: { type: "card", title: "Fuel", rows: [] } }, compactMapPack) },
  );
  assert.match(renderedCard.lines.join("\n"), /\[######--\] 75%/);
  assert.match(renderedCard.lines[0]!, /^\+-+\+$/);

  // 3. Linear budget base annotation, localized form formatting, dot-nested key=value + prototype guard, focus-locked choices, partial view numbering.
  const linearBaseForm = formatBlockForTerminal({
    type: "form", title: "Attributes", submit: "Finish", call: "character@1/allocate", nest: "scores", input: {}, inline: false,
    budget: { total: 5, exact: true },
    fields: [
      { kind: "number", name: "stamina", label: "Stamina", value: 1, min: 0, max: 5, step: 1, base: 1 },
      { kind: "number", name: "focus", label: "Focus", value: 1, min: 0, max: 5, step: 1, base: 1 },
    ],
  });
  assert.match(linearBaseForm.lines[0]!, /\[budget 5 exact above base=1\]/);
  const mixedBaseForm = formatBlockForTerminal({
    type: "form", title: "Mixed", submit: "Go", call: "character@1/allocate", nest: "scores", input: {}, inline: false,
    budget: { total: 4, exact: true },
    fields: [
      { kind: "number", name: "a", label: "A", value: 1, min: 0, max: 5, step: 1, base: 1 },
      { kind: "number", name: "b", label: "B", value: 2, min: 0, max: 5, step: 1, base: 2 },
    ],
  });
  assert.match(mixedBaseForm.lines[0]!, /a=1\[0\.\.5,base=1\].*b=2\[0\.\.5,base=2\]/);
  const localizedForm = formatBlockForTerminal({
    type: "form", title: "Attributes", submit: "Finish", call: "character@1/allocate", nest: "scores", input: {}, inline: false,
    fields: [
      { kind: "number", name: "might", label: "\u529b\u91cf", value: 8, min: 8, max: 15, step: 1 },
      { kind: "text", name: "name", label: "\u540d\u53f7 / \u79f0\u547c", value: "\u827e\u6587" },
    ],
  });
  assert.match(localizedForm.lines[0]!, /might\(\u529b\u91cf\)=8\[8\.\.15\] name\(\u540d\u53f7 \/ \u79f0\u547c\)="\u827e\u6587"/);
  const emptyValCard = formatBlockForTerminal({
    type: "card", title: "Origin", rows: [{ name: "Undertow local", value: "" }, { name: "Note", value: "Ready" }],
  });
  assert.equal(emptyValCard.lines.join("\n"), "[Origin] Undertow local | Note: Ready");

  const fakeAllocateGame = {
    methods: () => [{
      name: "character@1/allocate",
      input: { type: "object", properties: { scores: { type: "object", additionalProperties: { type: "integer" } } } },
    }],
  } as unknown as Game;
  assert.deepEqual(
    parseKeyValueInput(fakeAllocateGame, "character@1/allocate", ["scores.stamina=3", "scores.focus=2"]),
    { scores: { stamina: 3, focus: 2 } },
  );
  assert.throws(() => parseKeyValueInput(fakeAllocateGame, "character@1/allocate", ["__proto__.polluted=1"]), { code: "invalid_input" });
  assert.throws(() => parseKeyValueInput(fakeAllocateGame, "character@1/allocate", ["constructor.prototype.x=1"]), { code: "invalid_input" });
  assert.equal(parseKeyValueInput({ methods: () => [] } as unknown as Game, "travel@1/go", ['{"to":"dock"}']), null);
  assert.deepEqual(
    pickableChoicesForTerminal([
      { plugin: "official.items", place: "panel", block: { type: "choices", options: [{ label: "Equip", call: "items@1/equip", input: {} }] } },
      { plugin: "official.character", place: "focus", block: { type: "form", submit: "Go", call: "character@1/allocate", input: {}, inline: false, fields: [] } },
    ]),
    [],
  );

  let captured = "";
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => { captured += String(chunk); return true; }) as typeof process.stdout.write;
  try {
    printTerminalViews(
      [
        { plugin: "a", place: "ideas", block: { type: "choices", options: [{ label: "Idea 1", call: "main@1/respond", input: { text: "1" } }, { label: "Idea 2", call: "main@1/respond", input: { text: "2" } }] } },
        { plugin: "b", place: "panel", block: { type: "choices", options: [{ label: "Panel Btn", call: "items@1/equip", input: {} }] } },
      ],
      { filter: (v) => v.place === "panel" },
    );
  } finally {
    process.stdout.write = origWrite;
  }
  assert.match(captured, /3\. Panel Btn/);
  assert.doesNotMatch(captured, /1\. Panel Btn/);
});

test("3-client PoC: one-shot CLI display/kv/preset, NDJSON v1 stdio protocol, and interactive REPL", async (t) => {
  const { root, packsDir, gamesDb, runCovel } = await makeTravelPacks(t, "covel-3client-poc-");
  await mkdir(join(packsDir, "preset"), { recursive: true });
  await writeFile(join(packsDir, "preset/world.json"), JSON.stringify({
    title: { en: "Preset World" }, main: "official.narrator", first: "official.character", plugins: ["official.character", "official.narrator"],
    settings: { "official.character": { profile: { presets: [{ label: "Quick Rowan", fields: { name: "Rowan" } }] } } },
  }));

  // Client 1: built-in one-shot CLI with --display vs --safe fallback + preset pick flow.
  const [created, newWithViews] = await Promise.all([
    runCovel(["new", "--world", "travel", "--game", "g1", "--json"]),
    runCovel(["new", "--world", "preset", "--with-views", "--game", "gpreset"]),
  ]);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(newWithViews.status, 0, newWithViews.stderr);
  assert.match(newWithViews.stdout, /1\. Quick Rowan/);

  const [styledView, safeView, badDisplay, pickedStart] = await Promise.all([
    runCovel(["view", "--game", "g1", "--display", "demo.compact-map"]),
    runCovel(["view", "--game", "g1", "--display", "demo.compact-map", "--safe"]),
    runCovel(["view", "--game", "g1", "--display", "nonexistent-pack"]),
    runCovel(["pick", "1", "--game", "gpreset"]),
  ]);
  assert.equal(styledView.status, 0, styledView.stderr);
  assert.match(styledView.stdout, /@ Dock -> Tower/);
  assert.match(styledView.stdout, /\[1\] Walk to Tower/);
  assert.equal(safeView.status, 0, safeView.stderr);
  assert.match(safeView.stdout, /1\. Walk to Tower/);
  assert.doesNotMatch(safeView.stdout, /@ Dock/);
  assert.equal(badDisplay.status, 0, badDisplay.stderr);
  assert.match(badDisplay.stderr, /display fallback/);
  assert.match(badDisplay.stdout, /1\. Walk to Tower/);
  assert.equal(pickedStart.status, 0, pickedStart.stderr);
  const profileIdx = pickedStart.stdout.indexOf("Name: Rowan");
  const openingIdx = pickedStart.stdout.indexOf("(demo)");
  assert.ok(profileIdx >= 0 && openingIdx > profileIdx, pickedStart.stdout);

  // Schema-driven key=value call syntax works on external QuickJS plugin contract!
  const kvCall = await runCovel(["call", "travel@1/go", "to=tower", "steps=2", "--game", "g1", "--json"]);
  assert.equal(kvCall.status, 0, kvCall.stderr);
  assert.deepEqual(JSON.parse(kvCall.stdout).value, { at: "tower", steps: 2 });

  // Client 2: standalone NDJSON v1 client using `screen`, `steps` (tail=0), `call` + `withViews`, stale `seen`, and `stop`.
  const stdio = await runCovel(
    ["play", "--game", "g1", "--stdio"],
    [
      JSON.stringify({ id: "s1", op: "screen", v: 1, tail: 5 }),
      JSON.stringify({ id: "z0", op: "steps", tail: 0 }),
      JSON.stringify({ id: "c1", op: "call", name: "travel@1/go", input: { to: "dock" }, withViews: true }),
      JSON.stringify({ id: "conflict", op: "call", name: "kernel@1/change", input: { on: ["official.combat", "official.combat-dnd"] } }),
      JSON.stringify({ id: "stale", op: "call", name: "travel@1/go", input: { to: "tower" }, seen: 0 }),
      JSON.stringify({ id: "st", op: "stop" }),
    ].join("\n") + "\n",
  );
  assert.equal(stdio.status, 0, stdio.stderr);
  const events = stdio.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  const zeroStepsRes = events.find((e) => e.id === "z0" && e.type === "result")!;
  assert.equal(zeroStepsRes.ok, true);
  assert.deepEqual(zeroStepsRes.steps, []);
  const screenRes = events.find((e) => e.id === "s1" && e.type === "result")!;
  assert.equal(screenRes.v, 1);
  assert.equal(screenRes.ok, true);
  assert.deepEqual(screenRes.world, { id: "travel", title: "Travel World" });
  assert.ok(Array.isArray(screenRes.methods) && (screenRes.methods as { name: string }[]).some((m) => m.name === "travel@1/go"));
  for (const st of screenRes.steps as Record<string, unknown>[]) assert.equal("call" in st, false);
  const callRes = events.find((e) => e.id === "c1" && e.type === "result")!;
  assert.equal(callRes.ok, true);
  assert.deepEqual(callRes.value, { at: "dock", steps: 1 });
  assert.ok(Array.isArray(callRes.views));
  const conflict = events.find((e) => e.id === "conflict" && e.type === "result")!;
  assert.equal(conflict.ok, false);
  assert.match((conflict.error as { message: string }).message, /one combat/i);
  assert.equal(conflict.seen, callRes.seen);
  const staleRes = events.find((e) => e.id === "stale" && e.type === "result")!;
  assert.equal(staleRes.ok, false);
  assert.equal((staleRes.error as { code: string; message: string }).code, "expired");
  assert.ok((staleRes.error as { message: string }).message.length > 0);
  const stopRes = events.find((e) => e.id === "st" && e.type === "result")!;
  assert.equal(stopRes.ok, true);

  // Client 3: REPL sees the exact same option numbering, localized /help, /set listing, /status, /screen, and /call k=v.
  const repl = await runCovel(
    ["play", "--game", "g1", "--display", "demo.compact-map"],
    "/help\n/set\n/status\n/screen 2\n/call travel@1/go to=tower\n/quit\n",
  );
  assert.equal(repl.status, 0, repl.stderr);
  assert.match(repl.stdout, /\/status, \/view, \/screen/);
  assert.match(repl.stdout, /@ Dock -> Tower/);
  assert.match(repl.stdout, /Arrived at tower\./);
  assert.match(repl.stdout, /\[1\] Return to Dock/);

  // Parallel read-only checks + non-mutating stdio regressions (invalid viewer & multi-stop cancel) against g1.
  const modelsFile = join(root, "models.json");
  await writeFile(modelsFile, JSON.stringify({ providers: { p: { url: "https://example.com/v1" } }, text: { default: "p/m1" } }));
  const [cliZeroSteps, zhRepl, screenSection, beforeInvalidRes, badViewerStdio, multiStop, screenWithModel] = await Promise.all([
    runCovel(["steps", "--game", "g1", "--tail", "0", "--json"]),
    runNodeStdin(["cli/covel.ts", "--packs", packsDir, "--games", gamesDb, "--language", "zh", "--demo", "play", "--game", "g1"], "/help\n/quit\n"),
    runCovel(["screen", "--game", "g1", "--tail", "1", "--section", "focus"]),
    runCovel(["steps", "--game", "g1", "--json"]),
    runCovel(["play", "--game", "g1", "--stdio"], `${JSON.stringify({ id: "bv", op: "call", name: "travel@1/go", input: { to: "dock" }, withViews: true, viewer: "../bad" })}\n`),
    runCovel(
      ["play", "--game", "g1", "--stdio"],
      [
        JSON.stringify({ id: "r0", op: "resume" }),
        JSON.stringify({ id: "ca", op: "call", name: "travel@1/go", input: { to: "dock" }, request: "req-a" }),
        JSON.stringify({ id: "cb", op: "call", name: "travel@1/go", input: { to: "dock" }, request: "req-b" }),
        JSON.stringify({ id: "sa", op: "stop", request: "req-a" }),
        JSON.stringify({ id: "sb", op: "stop", request: "req-b" }),
      ].join("\n") + "\n",
    ),
    runNodeStdin(["cli/covel.ts", "--packs", packsDir, "--games", gamesDb, "--models", modelsFile, "screen", "--game", "g1", "--json"]),
  ]);
  assert.equal(cliZeroSteps.status, 0, cliZeroSteps.stderr);
  assert.deepEqual(JSON.parse(cliZeroSteps.stdout).steps, []);
  assert.equal(zhRepl.status, 0, zhRepl.stderr);
  assert.match(zhRepl.stdout, /\u6e38\u620f\u5185\u659c\u6760\u547d\u4ee4/);
  assert.equal(screenSection.status, 0, screenSection.stderr);
  assert.match(screenSection.stdout, /Travel World \(g1/);
  assert.match(screenSection.stdout, /\[focus:demo\.travel\]/);
  assert.doesNotMatch(screenSection.stdout, /Arrived at tower\./);
  const beforeInvalid = JSON.parse(beforeInvalidRes.stdout) as { seen: number };
  assert.equal(badViewerStdio.status, 0, badViewerStdio.stderr);
  const badViewerEvt = JSON.parse(badViewerStdio.stdout.trim()) as { ok: boolean; error: { code: string }; seen: number };
  assert.equal(badViewerEvt.ok, false);
  assert.equal(badViewerEvt.error.code, "invalid_input");
  assert.equal(badViewerEvt.seen, beforeInvalid.seen);
  assert.equal(multiStop.status, 0, multiStop.stderr);
  const msEvents = multiStop.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal((msEvents.find((e) => e.id === "ca" && e.type === "result")!.error as { code: string }).code, "cancelled");
  assert.equal((msEvents.find((e) => e.id === "cb" && e.type === "result")!.error as { code: string }).code, "cancelled");
  assert.equal(msEvents.some((e) => e.type === "step"), false);
  assert.equal(screenWithModel.status, 0, screenWithModel.stderr);
  assert.equal(JSON.parse(screenWithModel.stdout).hasModel, true);
});

test("CLI flags, error formatting, invalid models config, COVEL_GAME --new isolation, and request idempotency", async (t) => {
  const { root, packsDir, gamesDb, runCovel } = await makeTravelPacks(t, "covel-cli-flags-");
  const modelsFile = join(root, "models.json");
  await writeFile(modelsFile, "{broken json");
  const env = { ...process.env, COVEL_GAME: "", COVEL_HOME: root, COVEL_MODELS: "", COVEL_GAMES: "", COVEL_PACKS: "" };

  const pgProbe = spawnSync(
    process.execPath,
    ["-e", 'import("./cli/program.ts").then(({ programOptions, resolveStorageTarget }) => console.log(JSON.stringify(resolveStorageTarget(programOptions.games.default, ""))))'],
    { env: { ...process.env, COVEL_GAMES: "postgresql://example.invalid/test" }, encoding: "utf8" },
  );
  assert.equal(pgProbe.status, 0, pgProbe.stderr);
  assert.deepEqual(JSON.parse(pgProbe.stdout), { kind: "postgres", url: "postgresql://example.invalid/test" });

  // Run independent flag, help, unknown-command, and invalid-models-config CLI checks in parallel.
  const [playHelp, packListJson, badFlag, pickHelp, missingGame, unknownCmd, modelsPlain, modelsJson, configPlain, configJson, createdG1] = await Promise.all([
    runCovel(["play", "-h"]),
    runCovel(["pack", "list", "--json"]),
    runCovel(["pack", "list", "--bogus-flag", "--json"]),
    runCovel(["pick", "--help"]),
    runNodeStdin(["cli/covel.ts", "view"], "", undefined, env),
    runNodeStdin(["cli/covel.ts", "no-such-cmd"], "", undefined, env),
    runNodeStdin(["cli/covel.ts", "models", "check"], "", undefined, env),
    runNodeStdin(["cli/covel.ts", "models", "check", "--json"], "", undefined, env),
    runNodeStdin(["cli/covel.ts", "config"], "", undefined, env),
    runNodeStdin(["cli/covel.ts", "config", "--json"], "", undefined, env),
    runCovel(["new", "--world", "travel", "--game", "g1", "--json"]),
  ]);
  assert.equal(playHelp.status, 0);
  assert.equal(packListJson.status, 0, packListJson.stderr);
  assert.equal(JSON.parse(packListJson.stdout).ok, true);
  assert.equal(badFlag.status, 1);
  assert.equal(JSON.parse(badFlag.stdout).error.code, "invalid_input");
  assert.match(pickHelp.stdout, /current view[\s\S]*covel call/i);
  assert.equal(createdG1.status, 0, createdG1.stderr);

  for (const [result, message] of [[missingGame, /Missing --game/], [unknownCmd, /Unknown command/]] as const) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /\[object Object\]/);
  }
  for (const [plain, json] of [[modelsPlain, modelsJson], [configPlain, configJson]] as const) {
    assert.equal(plain.status, 1);
    assert.match(plain.stdout + plain.stderr, /Models config file is invalid/);
    assert.equal(json.status, 1);
    const data = JSON.parse(json.stdout);
    const models = data.models ?? data;
    assert.deepEqual([data.ok, models.path, models.configured, models.providers], [false, modelsFile, false, []]);
    assert.match(models.error, /Models config file is invalid/);
  }

  // Both entry points distinguish an explicit new save ID from the environment's current game.
  const gameEnv = { ...env, COVEL_GAME: "g1" };
  const newCases = [
    ["covel", ["play", "--stdio", "--new"], null],
    ["play", ["--stdio", "--new", "--game", "named-stdio"], "named-stdio"],
    ["play", ["--stdio"], "g1"],
    ["covel", ["new", "--json"], null],
  ] as const;
  const newResults = await Promise.all(newCases.map(([entry, args]) =>
    runNodeStdin(
      [`cli/${entry}.ts`, "--demo", "--games", gamesDb, "--packs", packsDir, "--world", "travel", ...args],
      '{"id":"s1","op":"screen","v":1}\n', undefined, gameEnv,
    ),
  ));
  for (const [idx, result] of newResults.entries()) {
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    const expected = newCases[idx]![2];
    assert.ok(output.ok && output.game);
    if (expected) assert.equal(output.game, expected);
    else assert.notEqual(output.game, "g1");
  }

  const retry = () => runCovel(["call", "travel@1/go", "to=dock", "--game", "named-stdio", "--request", "retry-go-1", "--json"]);
  const firstCall = await retry(), retryCall = await retry();
  assert.equal(firstCall.status, 0, firstCall.stderr);
  assert.equal(retryCall.status, 0, retryCall.stderr);
  assert.equal(JSON.parse(retryCall.stdout).seen, JSON.parse(firstCall.stdout).seen);
});
});
