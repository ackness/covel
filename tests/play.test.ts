import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { createKernel, type Game } from "#kernel";
import bookkeeper from "../plugins/bookkeeper/index.ts";
import { modelDemo, type Request } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";
import { loadWorld, solveForm, trySolveForm, type ReadableForm } from "../cli/program.ts";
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
  assert.match(texts(reopened).at(-1)!, /"outcome":"won"/);
  const told = requests.filter((r) => r.purpose === "narrate");
  for (let i = 1; i < told.length; i++) assert.deepEqual(told[i]!.messages.slice(0, told[i - 1]!.messages.length), told[i - 1]!.messages);
  await play(reopened, "kernel@1/goto", { step: middle });
  assert.deepEqual(await reopened.views(), midViews);
  await play(reopened, "combat@1/flee");
  assert.match(texts(reopened).at(-1)!, /"outcome":"fled"/);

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
  await play(game, "main@1/respond", { text: "fight" });
  const narrate = requests.find(({ purpose }) => purpose === "narrate");
  const judge = requests.find(({ purpose }) => purpose === "judge");
  assert.match(JSON.stringify(narrate!.messages[0]), /\u4f60\u662f\u4e00\u4e2a\u4e92\u52a8\u6545\u4e8b\u7684\u53d9\u8ff0\u8005[\s\S]*Chinese \(China\)[\s\S]*\u6c88\u6e21/);
  assert.match(JSON.stringify(judge!.tools), /\u7acb\u523b\u5f00\u59cb\u6218\u6597/);
  assert.match(JSON.stringify(judge!.tools), /\u654c\u4eba\u7684\u540d\u5b57/);
  assert.match(JSON.stringify(judge!.tools.find(({ name }) => name === "plot@1/begin")), /\u5305\u62ec\u5728\u672c\u6bb5\u8fbe\u6210\u7684\u3002\u53ef\u80fd\u5206\u51e0\u6bb5\u5b8c\u6210\u7684\u884c\u52a8\u8981\u5206\u5f00\u5199/);
  assert.equal(texts(game, "zh-CN").at(-1), "Wolf\u653b\u4e86\u8fc7\u6765\uff01");
  assert.equal(texts(game, "ja").at(-1), "Wolf\u304c\u8972\u3044\u304b\u304b\u3063\u3066\u304d\u305f\uff01");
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
  const missingWorld = await run("--restore", file);
  assert.match(missingWorld.stderr, /\u4e16\u754c/);
  assert.match(missingWorld.stderr, /Missing world "missing"/);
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
          { place: "panel", block: { type: "card", title: "LongMemo", text: "Line one.\\n" + "Detail sentence. ".repeat(25) + "TAIL_MARKER" } },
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
      "/help",
      "/boguscmd",
      "/set",
      "/set ann.combo fixed hack",
      "/set ann.combo level 4",
      '/set ann.combo title ""',
      "/set ann.combo level 3",
      "/undo",
      "/set ann.combo tone tense",
      "/undo",
      "/set ann.combo tone tense",
      "/status",
      "/form 1 q=absent",
      '/form 1 "two words"=3',
      '/form 1 "two words"=8',
      '/form 1 "two words"=4 q=second note="hi there"',
      "1",
      "/quit",
    ].join("\n") + "\n",
  );
  assert.equal(played.status, 0, played.stderr);
  assert.match(played.stdout, /\/status\s+Show all active status/);
  assert.match(played.stdout, /Unknown command \/boguscmd/);
  assert.match(played.stdout, /ann\.combo:\n  tone = "calm" \(calm\|tense\)/);
  assert.match(played.stdout, /Updated ann\.combo\.level = 3\./);
  assert.match(played.stdout, /\[LongMemo\].*type \/status to read/);
  assert.equal((played.stdout.match(/TAIL_MARKER/g) ?? []).length, 1, "long card body prints only on /status");
  assert.equal((played.stdout.match(/\[Tape\] \[audio: Log 04\]/g) ?? []).length, 2, "unchanged side card prints only at startup and /status");
  assert.match(played.stdout, /> Apply preset\n/);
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
    ["calm/2/ok", "calm/3/ok", "calm/2/ok", "tense/2/ok", "calm/2/ok", "tense/2/ok", "tense/2/ok"],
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
  assert.match(barrow.stdout, /\(demo\) You are heard:/);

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

  // /quit must exit cleanly even when stdin stays open (interactive TTY/pipe).
  const quitCode = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ["cli/play.ts", "--demo", "--games", join(root, "q.db"), "--language", "en", "--world", "last-train", "--game", "q"], { stdio: ["pipe", "pipe", "pipe"] });
    let buf = "", sent = false;
    const timer = setTimeout(() => { child.kill(); reject(new Error("CLI did not exit on /quit with open stdin")); }, 5000);
    child.stdout.on("data", (chunk) => {
      buf += String(chunk);
      if (!sent && buf.endsWith("> ")) { sent = true; child.stdin.write("/quit\n"); }
    });
    child.on("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(quitCode, 0);
});
});
