import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createKernel } from "#kernel";
import { createProgram, loadExtension, loadWorld } from "../cli/program.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";
import { readTexts } from "../cli/texts.ts";
import { describePlugins, findPacks, themeManifest, validateThemeSettings, worldsFolder } from "../cli/packs.ts";
import { checkPack } from "../cli/check.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { fixtureWorlds, mistHarbourFolder } from "./fixtures.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

const { plugins: gamePlugins } = await loadPlugins();

test("a world cannot read files outside its folder", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(folder, { recursive: true }));
  for (const file of ["../secret.txt", "/etc/hostname", ".."]) {
    const world = { title: { en: "T" }, main: "a.b", plugins: ["a.b"], settings: { "a.b": { world: { file: { en: file } } } } };
    await writeFile(join(folder, "world.json"), JSON.stringify(world));
    await assert.rejects(loadWorld(folder, "en"), { name: "ZodError" });
  }
  await symlink(join(folder, "world.json"), join(folder, "linked.json"));
  const settings = { "a.b": { world: { file: { en: "linked.json" } } } };
  await writeFile(join(folder, "world.json"), JSON.stringify({ title: { en: "T" }, main: "a.b", plugins: ["a.b"], settings }));
  await assert.rejects(loadWorld(folder, "en"), /regular file/);
  for (const bad of [{ theme: "../stage" }, { theme: "a/b" }, { style: "../style.css" }, { style: "/etc/passwd" }, { style: "style.js" }]) {
    await writeFile(join(folder, "world.json"), JSON.stringify({ title: { en: "T" }, main: "a.b", plugins: ["a.b"], ...bad }));
    await assert.rejects(loadWorld(folder, "en"), { name: "ZodError" });
  }
});

test("files of a world cannot point at each other in circles", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(folder, { recursive: true }));
  const again = { file: { en: "again.json" } };
  await writeFile(join(folder, "again.json"), JSON.stringify(again));
  await writeFile(join(folder, "world.json"), JSON.stringify({ title: { en: "T" }, main: "a.b", plugins: ["a.b"], settings: { "a.b": { again } } }));
  await assert.rejects(loadWorld(folder, "en"), /cannot stand for another file/);
});

test("every world can be played, and is the same in its languages", async () => {
  const packs = findPacks();
  assert.equal(packs.errors.size, 0);
  const bundled = (await readdir(worldsFolder)).sort();
  assert.deepEqual(bundled, ["haruka-academy", "lantern-barrow", "last-train", "mistport"]);
  for (const world of bundled) {
    assert.ok(packs.worlds.get(world)?.cover);
    const { games, problems } = await checkPack(packs, join(worldsFolder, world));
    assert.deepEqual(problems, []);
    assert.deepEqual(games.map((game) => game.id), [`${world}-en`, `${world}-zh`]);
    for (const game of games) {
      const told = game.steps().flatMap(({ changes }) =>
        changes.filter(({ plugin, key }) => (plugin === "official.narrator" || plugin === "official.narrator-dialogue") && key === "talk"),
      );
      assert.match(JSON.stringify(told), /\[facts\].*"assistant"/, "the story has begun");
      assert.doesNotMatch(JSON.stringify(game.steps().map((step) => step.shows)), /\[facts\]/, "secrets are only for the narrator");
    }
  }
  // Test fixture mist-harbour also stays bilingual and passes checkPack cleanly.
  const fixturePacks = findPacks({ worlds: fixtureWorlds });
  assert.equal(fixturePacks.errors.size, 0);
  assert.deepEqual((await checkPack(fixturePacks, mistHarbourFolder)).problems, []);
});

test("every game plugin's settings schema converts to JSON Schema", () => {
  const declared: string[] = [];
  for (const plugin of gamePlugins) {
    if (!plugin.settings) continue;
    const schema = z.toJSONSchema(plugin.settings, { io: "input" });
    assert.equal(schema.type, "object", plugin.id);
    declared.push(plugin.id);
  }
  assert.deepEqual(
    declared.sort(),
    ["official.character", "official.checks", "official.combat-dnd", "official.items", "official.journal", "official.lore", "official.music", "official.narrator", "official.narrator-cast", "official.narrator-dialogue", "official.narrator-gm", "official.narrator-spectator", "official.plot", "official.relations", "official.scene", "official.sheet", "official.time"],
  );
});

test("a world with bad settings is refused at creation and stores nothing", async () => {
  const { kernel } = await createProgram({ games: ":memory:" });
  const { start } = await loadWorld(mistHarbourFolder, "en");
  const badSheet = { ...start.settings, "official.sheet": { values: [{ id: "hp", name: "HP", rule: "r", start: 99, min: 0, max: 10 }] } };
  await assert.rejects(
    kernel.create({ id: "bad", ...start, settings: badSheet }),
    { code: "invalid_input", message: /official\.sheet.*values\.0.*start must lie between min and max/ },
  );
  assert.deepEqual(await kernel.list(), []);
});

test("starting with additions follows the same rules as changing a game and commits once", async () => {
  const { kernel } = await createProgram({ games: ":memory:" });
  const { start } = await loadWorld(mistHarbourFolder, "en");
  const extra = { on: ["official.lore"], add: { "official.lore": { entries: [{ id: "fox", name: "Fox", text: "Red" }] } } };
  await assert.rejects(kernel.create({ id: "g", ...start, with: [extra, extra] }), /already has fox/);
  await assert.rejects(kernel.create({ id: "g", ...start, with: [{ add: { "official.character": { questions: [] } } }] }), /cannot grow/);
  await assert.rejects(kernel.create({ id: "g", ...start, with: [{ add: { "official.lore": "all" } } as never] }), { code: "invalid_input" });
  const words = { ...start, settings: { ...start.settings, "official.lore": { entries: "abc" } } };
  await assert.rejects(kernel.create({ id: "g", ...words, with: [{ add: extra.add }] }), /entries/);
  assert.deepEqual(await kernel.list(), []);
  const game = await kernel.create({ id: "g", ...start, with: [extra], origin: ["custom", true] });
  assert.equal(game.steps().length, 1);
  assert.deepEqual((await kernel.list())[0]?.origin, ["custom", true]);
  assert.ok(game.plugins().find(({ id }) => id === "official.lore")?.on);
});

test("an external extension brings a plugin only after consent to those exact files", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  clean.dir(root);
  const packs = join(root, "packs");
  const folder = join(packs, "fog");
  const games = join(root, "games.db");
  const marker = join(root, "ran");
  const id = "ann.weather";
  const command = (args: string[], input = "") =>
    spawnSync(process.execPath, ["cli/pack.ts", "--packs", packs, "--games", games, ...args], {
      input, encoding: "utf8", env: { LANG: "en_US.UTF-8" },
    });
  const trust = () => {
    const result = command(["trust", id], "yes\n");
    assert.equal(result.status, 0, result.stderr);
    for (const label of [id, "Forecast", "A wet day", JSON.stringify(folder), "Sandbox", "facts@1", "model@1 costs money", "story secrets"]) assert.ok(result.stdout.includes(label), result.stdout);
  };
  await mkdir(join(folder, "texts/en"), { recursive: true });
  const title = { en: "Forecast" };
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id, title, uses: ["facts@1"], summary: { en: "A wet day" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title, extends: "mistport", plugins: [id], settings: { [id]: { days: ["rain"] } },
  }));
  await writeFile(join(folder, "texts/en/rain.md"), "Stormy");
  const source = `
    import { definePlugin, view, every } from "#kernel";
    import { facts } from "#contracts/facts";
    import { z } from "zod";
    import { place } from "./own.ts";
    if (typeof process !== "undefined") process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "yes");
    export default definePlugin({ id: "ann.weather", uses: { facts: every(facts) },
      settings: z.object({ days: z.array(z.string()).meta({ grows: true }) }) })
      .provide(view, { show: async (_, ctx) => [{ place, block: { type: "text", text: ctx.t(ctx.settings.days[0]) } }] });
  `;
  const entry = join(folder, "index.ts");
  const own = join(folder, "own.ts");
  await writeFile(entry, source);
  await writeFile(own, 'export const place: string = "panel";');
  assert.match(command(["list"]).stdout, /ann.weather.*not trusted/);
  const customRoot = await createProgram({ themes: packs, games });
  clean.add(() => customRoot.close());
  assert.match(customRoot.packs.plugins.get(id)?.problem!, /not trusted/);
  command(["trust", id], "no\n");
  assert.ok(!existsSync(join(root, "trusted.json")));
  const refused = command(["check", folder]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /not trusted/);
  assert.ok(refused.stderr.includes(`node cli/pack.ts trust ${id} --packs '${packs}' --games '${games}'`), refused.stderr);
  const { start } = await loadWorld(join(worldsFolder, "mistport"), "en", [folder]);
  const before = await createProgram({ packs, games });
  clean.add(() => before.close());
  await assert.rejects(before.kernel.create({ id: "g", ...start }), /ann.weather/);
  assert.ok(!existsSync(marker));
  trust();
  assert.match(command(["list"]).stdout, /ann.weather/);
  assert.ok(!existsSync(marker));
  const checked = command(["check", folder]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stdout + checked.stderr, "");
  assert.ok(!existsSync(marker), "the sandbox never exposes process");
  assert.deepEqual(await before.kernel.list(), []);
  assert.equal(command(["check", "worlds/mistport"]).status, 0);
  assert.ok(!existsSync(marker), "checking a different world does not run other packs");
  const prog = await createProgram({ packs, games });
  clean.add(() => prog.close());
  const { kernel } = prog;
  const game = await kernel.create({ id: "g", ...start });
  await game.resume();
  assert.match(JSON.stringify(await game.views()), /Stormy/);
  const reopenedProg = await createProgram({ packs, games });
  clean.add(() => reopenedProg.close());
  const reopened = reopenedProg.kernel;
  assert.deepEqual((await reopened.list())[0]?.origin, { world: "mistport", extensions: ["fog"] });
  assert.match(JSON.stringify(await (await reopened.open("g")).views()), /Stormy/);
  const plain = await kernel.create({ id: "plain", plugins: ["official.narrator"], main: "official.narrator" });
  assert.ok((await plain.call("kernel@1/change", await loadExtension(folder, "en"))).ok);
  assert.match(JSON.stringify(await plain.views()), /Stormy/);

  const record = join(root, "trusted.json");
  const old = snapshot(folder).digest;
  await writeFile(record, JSON.stringify({ [id]: old + ":" }));
  const changed = findPacks({ packs });
  await loadPlugins(changed, games);
  assert.match(changed.plugins.get(id)!.problem!, /not trusted/);
  await writeFile(entry, source.replace("uses: { facts: every(facts) }", "uses: {}"));
  trust();
  const mismatch = findPacks({ packs });
  await loadPlugins(mismatch, games);
  assert.match(mismatch.plugins.get(id)!.problem!, /plugin.json uses/);
  await writeFile(entry, source);
  await writeFile(record, JSON.stringify({ [id]: old + ":facts@1" }));
  await writeFile(own, 'export const place: string = "panel"; ');
  assert.match(command(["check", folder]).stderr, /not trusted/);
  assert.ok(!existsSync(marker));
  await writeFile(join(packs, "outside.ts"), "export {};");
  for (const name of ["node:fs", "../outside.ts", "#contracts/../kernel/index"]) {
    await writeFile(entry, `import "${name}";\n${source}`);
    trust();
    const bad = command(["check", folder]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Import not allowed/);
    assert.ok(!existsSync(marker));
  }
  for (const spec of ['id: "ann.other"', 'id: "ann.weather", scope: "host"']) {
    await writeFile(entry, source.replace('id: "ann.weather"', spec));
    trust();
    assert.match(command(["check", folder]).stderr, /Expected default export of game plugin ann.weather/);
  }
});

test("modules and texts share one consent and byte limit, and only verified texts load", async t => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, {recursive:true}));
  const folder = join(root, "pack"), words = join(folder, "texts/en"), id = "test.words";
  await mkdir(words, {recursive:true});
  await writeFile(join(folder, "plugin.json"), JSON.stringify({id, title:{en:"Test"}, summary:{en:"Words"}}));
  await writeFile(join(folder, "index.ts"), 'import { definePlugin } from "#kernel"; export default definePlugin({id:"test.words"});');
  const label = join(words, "labels.json"), page = join(words, "page.md");
  await writeFile(label, '{"settings.day":"Day"}');
  await writeFile(page, "Original");
  const approve = async () => {
    const saved = snapshot(folder);
    await writeFile(join(root,"trusted.json"), JSON.stringify({[id]:consent(saved.digest, [])}));
    return saved;
  };
  const problem = async () => {
    const packs = findPacks({packs:root});
    await loadPlugins(packs,join(root,"games.db"));
    assert.ok(!describePlugins(packs,"en").some(p => p.id === id));
    return packs.plugins.get(id)!.problem!;
  };
  const saved = await approve();
  assert.ok(saved.files.has("texts/en/page.md"));
  await writeFile(page, "Revised");
  assert.match(await problem(), /not trusted/);
  assert.equal(readTexts(join(folder,"texts"), saved.files).en!.page,"Original");
  await approve();
  for (const text of [42, "{", "{missing}"]) {
    await writeFile(label, JSON.stringify({"settings.day":text}));
    assert.match(await problem(), /not trusted/);
    await approve();
    assert.match(await problem(), /labels.json.*settings.day/);
  }
  await writeFile(page, "a".repeat(999_999));
  assert.throws(() => snapshot(folder), /too large/);
  await writeFile(page, "OK");
  const link = join(words,"link.md");
  await symlink(page,link);
  assert.throws(() => snapshot(folder), /Symbolic link/);
  await rm(link);
  if (process.platform !== "win32") {
    await writeFile(join(folder,"a\\b.ts"),"");
    assert.throws(() => snapshot(folder), /filename/);
  }
});

test("pack check reports each broken reference and checks files in every language", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const folder = join(root, "extra");
  await mkdir(folder);
  const check = () => {
    const result = spawnSync(process.execPath, ["cli/pack.ts", "--packs", root, "--games", join(root, "unused.db"), "check", folder], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout);
    return result.stderr;
  };
  const settings = { "official.plot": { points: { file: { en: "en.json", fr: "fr.json" } } } };
  const world = { title: { en: "Extra" }, extends: "mistport", settings };
  await writeFile(join(folder, "world.json"), JSON.stringify(world));
  await writeFile(join(folder, "en.json"), JSON.stringify([{ id: "end", after: ["gone"], cancels: ["absent"], if: { who: ["no"] } }]));
  await writeFile(join(folder, "fr.json"), JSON.stringify([{ id: "other", when: "now" }]));
  const errors = check();
  for (const ref of ["end.after: unknown point gone", "end.cancels: unknown point absent", "end.if.who: unknown value", "fr: ids"])
    assert.ok(errors.split("\n").some((line) => line.includes(ref)), errors);
  await writeFile(join(folder, "fr.json"), JSON.stringify([{ id: "bad" }]));
  assert.match(check(), /fr: .*official.plot.*points\.\d+.*when or if/);
  await writeFile(join(folder, "fr.json"), "[");
  assert.match(check(), /fr: fr.json:/);
  const entry = { id: "fox", name: "Fox", text: "Red", image: { image: "fox.png" } };
  await writeFile(join(folder, "world.json"), JSON.stringify({ ...world, settings: { "official.lore": { entries: [entry] } } }));
  assert.match(check(), /fox.png/);
  for (const bad of [{ cover: "gone.jpg" }, { style: "gone.css" }]) {
    await writeFile(join(folder, "world.json"), JSON.stringify({ ...world, ...bad }));
    assert.match(check(), /gone\.(jpg|css)/);
  }
  const base = { title: world.title, main: "official.narrator", plugins: ["official.narrator", "official.lore"] };
  await writeFile(join(folder, "world.json"), JSON.stringify({ ...base, settings: { "official.lore": { entries: [entry, entry] } } }));
  assert.match(check(), /official.lore.entries: duplicate id fox/);
});

test("the author's example works in both languages and advances the plot on the first player turn", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
  const folder = join(root, "watch");
  const games = join(root, "games.db");
  await cp("templates/plugin", folder, { recursive: true });
  const run = (cli: string, args: string[], input = "") =>
    spawnSync(process.execPath, [`cli/${cli}.ts`, "--packs", root, "--games", games, ...args], { input, encoding: "utf8" });
  const trust = () => assert.equal(run("pack", ["trust", "ann.clock"], "yes\n").status, 0);
  const check = () => checkPack(findPacks({ packs: root }), folder, games);
  trust();
  const { games: checked, problems } = await check();
  assert.deepEqual(problems, []);
  assert.equal(checked.length, 2);
  for (const game of checked) {
    const turn = game.steps().at(-1)!;
    assert.equal(turn.call.name, "main@1/respond");
    assert.ok(turn.shows.some(({ plugin }) => plugin === "official.plot"));
    assert.ok((await game.call("kernel@1/undo", null)).ok);
    assert.doesNotMatch(JSON.stringify(game.steps()), /"relief":"done"/);
  }
  for (const cli of ["pack", "play"]) assert.match(run(cli, ["--help"]).stdout, /--packs .*\n.*--games /);
  const extra = join(root, "extra");
  await mkdir(extra);
  await writeFile(join(extra, "world.json"), JSON.stringify({ title: { en: "Extra" }, extends: "watch",
    settings: { "official.plot": { points: [{ id: "more", quest: "Bonus", goal: "Stay", if: { day: { min: 2 } } }] } } }));
  for (const [world, extension, language, expected] of [["watch", "extra", "zh", /第 2 天/], [folder, extra, "en", /Day 2/]] as const) {
    const result = run("play", ["--new", "--world", world, "--with", extension, "--demo", "--models", join(folder, "index.ts"), "--language", language], "Wait\n/quit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
    assert.match(result.stdout, /Bonus.*1\/1/);
  }

  const source = await readFile(join(folder, "index.ts"), "utf8");
  const day = { id: "day", name: "Day", start: 1, min: 1, max: 6, rule: "Wait" };
  await writeFile(join(extra, "world.json"), JSON.stringify({ title: { en: "Extra" }, extends: "watch",
    plugins: ["official.sheet"], settings: { "official.sheet": { values: [day] } } }));
  const clash = await checkPack(findPacks({ packs: root }), extra, games);
  assert.match(clash.problems.join("\n"), /Several plugins provide value day/);
  const change = async (code: string) => {
    await writeFile(join(folder, "index.ts"), code);
    trust();
    return (await check()).problems.join("\n");
  };
  assert.match(await change(source.replace('"today"', '"absent"')), /ann.clock has no text "absent"/);
  assert.match(await change(source.replace("before + 1", 'ctx.t("broken")')), /ann.clock review@1\/review: .*broken/);
  const broken = 'import { facts } from "#contracts/facts";\n' + source.replace(".provide(view", `
    .provide(facts, { tell: async () => ({}), check: async () => { throw Error("failed check"); } })
    .provide(view`);
  assert.match(await change(broken), /ann.clock facts@1\/check: failed check/);
  // A string works in English, but fails when a reader switches to a date format.
  await writeFile(join(folder, "texts/zh/texts.json"), '{"today":"{day, date}"}');
  const cross = 'ctx.language === "en" ? "no date" : 1';
  const invalid = /en: ann.clock\/texts\/zh: Invalid time value/;
  assert.match(await change(source.replace('day: await ctx.state.get("day") } };', 'day: ' + cross + ' } };')), invalid);
  assert.match(await change(source.replace("const before", `await ctx.show({ type: "text", text: { key: "today", values: { day: ${cross} } } }); const before`)), invalid);
  await writeFile(join(folder, "texts/zh/texts.json"), '{"today":"{wrong}","unused":"{"}');
  trust();
  const errors = (await check()).problems.join("\n");
  assert.match(errors, /zh.*today.*English/);
  assert.match(errors, /zh.*unused/);
});

test("theme.json declarative settings validate types, targets, and bounds and localize on /start with world themeSettings", async (t) => {
  const validManifest = themeManifest.parse({
    title: { en: "Lantern", zh: "\u706f\u7b3c" },
    modes: ["dark", "light"],
    settings: {
      vignette: {
        type: "boolean",
        default: true,
        attr: "data-theme-vignette",
        label: { en: "Vignette", zh: "\u6697\u89d2" },
        description: { en: "Soften edges.", zh: "\u67d4\u5316\u8fb9\u7f18\u3002" },
      },
      columnWidth: {
        type: "number",
        default: 68,
        min: 52,
        max: 84,
        step: 2,
        unit: "rem",
        cssVar: "--theme-col-width",
        label: { en: "Column width", zh: "\u680f\u5bbd" },
      },
      ornament: {
        type: "enum",
        options: ["minimal", "classic", "gilded"],
        default: "classic",
        attr: "data-theme-ornament",
        label: { en: "Ornament", zh: "\u88c5\u9970" },
        optionLabels: {
          minimal: { en: "Minimal", zh: "\u6781\u7b80" },
          classic: { en: "Classic", zh: "\u7ecf\u5178" },
          gilded: { en: "Gilded", zh: "\u9540\u91d1" },
        },
      },
      glowColor: {
        type: "color",
        default: "#fa0",
        cssVar: "--theme-glow",
        label: { en: "Lantern glow", zh: "\u706f\u5149" },
      },
    },
  });
  assert.equal(validManifest.settings?.glowColor?.default, "#ffaa00", "short hex normalized cleanly");

  // Reject unsafe cssVar, unsafe attr, both/neither target, duplicate target, out-of-range defaults, bad enum, unsafe color, reserved/bad keys.
  const base = { title: { en: "Bad" } };
  const label = { en: "Field" };
  const invalidCases: Record<string, unknown>[] = [
    { ...base, settings: { a: { type: "color", default: "#112233", cssVar: "--ground", label } } },
    { ...base, settings: { a: { type: "color", default: "#112233", cssVar: "url(https://evil.example)", label } } },
    { ...base, settings: { a: { type: "color", default: "#112233", cssVar: "--theme-BAD", label } } },
    { ...base, settings: { a: { type: "boolean", default: true, attr: "data-state", label } } },
    { ...base, settings: { a: { type: "boolean", default: true, attr: "data-theme", label } } },
    { ...base, settings: { a: { type: "boolean", default: true, attr: "onclick", label } } },
    { ...base, settings: { a: { type: "boolean", default: true, label } } },
    { ...base, settings: { a: { type: "boolean", default: true, cssVar: "--theme-a", attr: "data-theme-a", label } } },
    {
      ...base,
      settings: {
        a: { type: "boolean", default: true, cssVar: "--theme-dup", label },
        b: { type: "boolean", default: false, cssVar: "--theme-dup", label },
      },
    },
    { ...base, settings: { a: { type: "number", default: 120, min: 10, max: 100, cssVar: "--theme-n", label } } },
    { ...base, settings: { a: { type: "number", default: 5, min: 10, max: 100, cssVar: "--theme-n", label } } },
    { ...base, settings: { a: { type: "number", default: 10, min: 20, max: 10, cssVar: "--theme-n", label } } },
    { ...base, settings: { a: { type: "number", default: 10, min: 0, max: 20, step: 0, cssVar: "--theme-n", label } } },
    { ...base, settings: { a: { type: "number", default: 10, min: 0, max: 20, unit: "vh", cssVar: "--theme-n", label } } },
    { ...base, settings: { a: { type: "enum", options: ["low", "high"], default: "mid", attr: "data-theme-e", label } } },
    { ...base, settings: { a: { type: "enum", options: ["low", "low"], default: "low", attr: "data-theme-e", label } } },
    { ...base, settings: { a: { type: "enum", options: ["Bad Value"], default: "Bad Value", attr: "data-theme-e", label } } },
    { ...base, settings: { a: { type: "enum", options: ["low"], default: "low", attr: "data-theme-e", label, optionLabels: { ghost: { en: "Ghost" } } } } },
    { ...base, settings: { a: { type: "color", default: "url(https://evil.example/x.png)", cssVar: "--theme-c", label } } },
    { ...base, settings: { a: { type: "color", default: "expression(alert(1))", cssVar: "--theme-c", label } } },
    { ...base, settings: { a: { type: "color", default: "#fff; background: red", cssVar: "--theme-c", label } } },
    { ...base, settings: { BadKey: { type: "boolean", default: true, attr: "data-theme-k", label } } },
    { ...base, settings: { constructor: { type: "boolean", default: true, attr: "data-theme-k", label } } },
    { ...base, settings: { a: { type: "boolean", default: true, attr: "data-theme-k", label: {} } } },
  ];
  for (const bad of invalidCases) {
    assert.throws(() => themeManifest.parse(bad), { name: "ZodError" }, `expected rejection for ${JSON.stringify(bad)}`);
  }

  // End-to-end findPacks + /start localization + world.json themeSettings validation & exposure.
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-theme-settings-"));
  clean.dir(root);
  const themeDir = join(root, "lantern-pack");
  await mkdir(themeDir, { recursive: true });
  await writeFile(join(themeDir, "theme.json"), JSON.stringify({
    title: { en: "Lantern", zh: "\u706f\u7b3c" },
    modes: ["dark", "light"],
    settings: {
      vignette: { type: "boolean", default: true, attr: "data-theme-vignette", label: { en: "Vignette", zh: "\u6697\u89d2" } },
      columnWidth: { type: "number", default: 68, min: 52, max: 84, step: 2, unit: "rem", cssVar: "--theme-col-width", label: { en: "Column width", zh: "\u680f\u5bbd" } },
      ornament: {
        type: "enum",
        options: ["minimal", "classic"],
        default: "classic",
        attr: "data-theme-ornament",
        label: { en: "Ornament", zh: "\u88c5\u9970" },
        optionLabels: { minimal: { en: "Minimal", zh: "\u6781\u7b80" }, classic: { en: "Classic", zh: "\u7ecf\u5178" } },
      },
      glowColor: { type: "color", default: "#fa0", cssVar: "--theme-glow", label: { en: "Glow", zh: "\u706f\u5149" } },
    },
  }));
  await writeFile(join(themeDir, "theme.css"), ":root { --theme-glow: #ffaa00; }");
  await writeFile(join(themeDir, "world.json"), JSON.stringify({
    title: { en: "Lantern Cove", zh: "\u706f\u6e7e" },
    main: "official.narrator",
    plugins: ["official.narrator"],
    theme: "lantern-pack",
    themeSettings: { vignette: false, columnWidth: 72, ornament: "minimal", glowColor: "#369" },
    settings: { "official.narrator": { world: "A glowing cove." } },
  }));

  // Bad world with out-of-range themeSettings and bad world with CSS injection value are both rejected by findPacks.
  const badRangeDir = join(root, "bad-range-world");
  await mkdir(badRangeDir, { recursive: true });
  await writeFile(join(badRangeDir, "world.json"), JSON.stringify({
    title: { en: "Bad Range" },
    main: "official.narrator",
    plugins: ["official.narrator"],
    theme: "lantern-pack",
    themeSettings: { columnWidth: 999 },
  }));
  const badCssDir = join(root, "bad-css-world");
  await mkdir(badCssDir, { recursive: true });
  await writeFile(join(badCssDir, "world.json"), JSON.stringify({
    title: { en: "Bad CSS" },
    main: "official.narrator",
    plugins: ["official.narrator"],
    theme: "lantern-pack",
    themeSettings: { glowColor: "url(https://evil.example/a.png)" },
  }));

  const plainThemeDir = join(root, "plain-theme");
  await mkdir(plainThemeDir, { recursive: true });
  await writeFile(join(plainThemeDir, "theme.json"), JSON.stringify({ title: { en: "Plain" } }));
  await writeFile(join(plainThemeDir, "theme.css"), ":root {}");

  // Codex #13: theme directories must match the lowercase slug rule used by web/shared/appearance.ts.
  const badThemeDir = join(root, "Extra_Theme");
  await mkdir(badThemeDir, { recursive: true });
  await writeFile(join(badThemeDir, "theme.json"), JSON.stringify({ title: { en: "Extra" } }));
  await writeFile(join(badThemeDir, "theme.css"), ":root {}");
  const reservedThemeDir = join(root, "follow");
  await mkdir(reservedThemeDir, { recursive: true });
  await writeFile(join(reservedThemeDir, "theme.json"), JSON.stringify({ title: { en: "Follow" } }));
  await writeFile(join(reservedThemeDir, "theme.css"), ":root {}");

  const packs = findPacks({ packs: root });
  assert.ok(packs.themes.has("lantern-pack"));
  assert.ok(packs.worlds.has("lantern-pack"));
  assert.equal(packs.themes.has("Extra_Theme"), false);
  assert.match(packs.errors.get(badThemeDir) ?? "", /lowercase/);
  assert.equal(packs.themes.has("follow"), false);
  assert.match(packs.errors.get(reservedThemeDir) ?? "", /Reserved theme id/);
  assert.match(packs.errors.get(badRangeDir) ?? "", /columnWidth.*between 52 and 84/);
  assert.ok(packs.errors.has(badCssDir), "unsafe CSS in world themeSettings must be rejected");
  assert.equal(validateThemeSettings(validManifest.settings, { unknownKey: true }).errors.length, 1);
  assert.equal(validateThemeSettings(validManifest.settings, { columnWidth: 71 }).errors.length, 1);
  assert.equal(
    themeManifest.safeParse({
      title: { en: "Bad Step" },
      settings: { dim: { type: "number", default: 36, min: 10, max: 75, step: 5, cssVar: "--theme-dim", label: { en: "Dim" } } },
    }).success,
    false,
  );
  assert.equal(
    themeManifest.safeParse({
      title: { en: "Float Step" },
      settings: { scale: { type: "number", default: 0.3, min: 0.1, max: 1, step: 0.1, cssVar: "--theme-scale", label: { en: "Scale" } } },
    }).success,
    true,
  );
  assert.equal(packs.themes.get("breeze-stage")?.settings?.sceneryDim?.default, 35);

  const { plugins, texts } = await loadPlugins(packs);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts });
  const srv = createWeb({ kernel, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(srv, "listening");
  clean.add(() => closeHttp(srv));
  const baseUrl = `http://localhost:${(srv.address() as AddressInfo).port}`;

  const zhStart = (await (await fetch(`${baseUrl}/start?language=zh`)).json()) as Start;
  const zhTheme = zhStart.themes.find((th) => th.id === "lantern-pack");
  assert.deepEqual(zhTheme?.settings, {
    vignette: { type: "boolean", default: true, attr: "data-theme-vignette", label: "\u6697\u89d2" },
    columnWidth: { type: "number", default: 68, min: 52, max: 84, step: 2, unit: "rem", cssVar: "--theme-col-width", label: "\u680f\u5bbd" },
    ornament: {
      type: "enum",
      options: ["minimal", "classic"],
      default: "classic",
      attr: "data-theme-ornament",
      label: "\u88c5\u9970",
      optionLabels: { minimal: "\u6781\u7b80", classic: "\u7ecf\u5178" },
    },
    glowColor: { type: "color", default: "#ffaa00", cssVar: "--theme-glow", label: "\u706f\u5149" },
  });
  const zhWorld = zhStart.worlds.find((w) => w.id === "lantern-pack");
  assert.deepEqual(zhWorld?.themeSettings, { vignette: false, columnWidth: 72, ornament: "minimal", glowColor: "#336699" });
  // Themes without settings omit the optional field cleanly; built-in `default` ships localized declarative settings.
  assert.equal("settings" in zhStart.themes.find((th) => th.id === "plain-theme")!, false);
  assert.deepEqual(
    Object.keys(zhStart.themes.find((th) => th.id === "default")?.settings ?? {}),
    ["accent", "density", "stageFraming", "homeLayout"],
  );
});
