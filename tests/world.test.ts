import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createProgram, loadExtension, loadWorld } from "../cli/program.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { worldsFolder } from "../cli/packs.ts";
import { checkWorld } from "../cli/check.ts";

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
  const { kernel, packs } = await createProgram({ games: ":memory:" });
  assert.equal(packs.errors.size, 0);
  for (const world of await readdir(worldsFolder)) {
    assert.ok(packs.worlds.get(world)?.cover);
    const { games, problems } = await checkWorld(packs, kernel, world);
    assert.deepEqual(problems, []);
    assert.deepEqual(games.map((game) => game.id), [`${world}-en`, `${world}-zh`]);
    for (const game of games) {
      const told = game.steps().flatMap(({ changes }) => changes.filter(({ plugin, key }) => plugin === "official.narrator" && key === "talk"));
      assert.match(JSON.stringify(told), /\[facts\].*"assistant"/, "the story has begun");
      assert.doesNotMatch(JSON.stringify(game.steps().map((step) => step.shows)), /\[facts\]/, "secrets are only for the narrator");
    }
  }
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
    ["official.character", "official.items", "official.lore", "official.narrator", "official.plot", "official.sheet"],
  );
});

test("a world with bad settings is refused at creation and stores nothing", async () => {
  const { kernel } = await createProgram({ games: ":memory:" });
  const { start } = await loadWorld(join(worldsFolder, "mist-harbour"), "en");
  const badSheet = { ...start.settings, "official.sheet": { values: [{ id: "hp", name: "HP", rule: "r", start: 99, min: 0, max: 10 }] } };
  await assert.rejects(
    kernel.create({ id: "bad", ...start, settings: badSheet }),
    { code: "invalid_input", message: /official\.sheet.*values\.0.*start must lie between min and max/ },
  );
  assert.deepEqual(await kernel.list(), []);
});

test("starting with additions follows the same rules as changing a game and commits once", async () => {
  const { kernel } = await createProgram({ games: ":memory:" });
  const { start } = await loadWorld(join(worldsFolder, "mist-harbour"), "en");
  const extra = { on: ["official.lore"], add: { "official.lore": { entries: [{ id: "fox", name: "Fox", text: "Red" }] } } };
  await assert.rejects(kernel.create({ id: "g", ...start, with: [extra, extra] }), /already has fox/);
  await assert.rejects(kernel.create({ id: "g", ...start, with: [{ add: { "official.character": { questions: [] } } }] }), /cannot grow/);
  await assert.rejects(kernel.create({ id: "g", ...start, with: [{ add: { "official.lore": "all" } } as never] }), { code: "invalid_input" });
  const words = { ...start, plugins: [...start.plugins, "official.lore"], settings: { ...start.settings, "official.lore": { entries: "abc" } } };
  await assert.rejects(kernel.create({ id: "g", ...words, with: [{ add: extra.add }] }), /entries/);
  assert.deepEqual(await kernel.list(), []);
  const game = await kernel.create({ id: "g", ...start, with: [extra], origin: ["custom", true] });
  assert.equal(game.steps().length, 1);
  assert.deepEqual((await kernel.list())[0]?.origin, ["custom", true]);
  assert.ok(game.plugins().find(({ id }) => id === "official.lore")?.on);
});

test("an external extension brings a plugin only after consent to those exact files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(root, { recursive: true }));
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
    for (const label of [id, "Forecast", "A wet day", folder, "full rights"]) assert.ok(result.stdout.includes(label), result.stdout);
  };
  await mkdir(join(folder, "texts/en"), { recursive: true });
  const title = { en: "Forecast" };
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id, title, summary: { en: "A wet day" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({
    title, extends: "mistport", plugins: [id], settings: { [id]: { days: ["rain"] } },
  }));
  await writeFile(join(folder, "texts/en/rain.md"), "Stormy");
  const source = `
    import { definePlugin, view, every } from "#kernel";
    import { facts } from "#contracts/facts";
    import { z } from "zod";
    import { place } from "./own.ts";
    process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "yes");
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
  assert.match(customRoot.packs.plugins.get(id)?.problem!, /not trusted/);
  command(["trust", id], "no\n");
  assert.ok(!existsSync(join(root, "trusted.json")));
  const refused = command(["check", folder]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /not trusted/);
  const { start } = await loadWorld(join(worldsFolder, "mistport"), "en", [folder]);
  const before = await createProgram({ packs, games });
  await assert.rejects(before.kernel.create({ id: "g", ...start }), /ann.weather/);
  assert.ok(!existsSync(marker));
  trust();
  assert.match(command(["list"]).stdout, /ann.weather/);
  assert.ok(!existsSync(marker));
  const checked = command(["check", folder]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stdout + checked.stderr, "");
  assert.ok(existsSync(marker));
  assert.deepEqual(await before.kernel.list(), []);
  await rm(marker);
  assert.equal(command(["check", "worlds/mistport"]).status, 0);
  assert.ok(!existsSync(marker), "checking a different world does not run other packs");
  const { kernel } = await createProgram({ packs, games });
  const game = await kernel.create({ id: "g", ...start });
  await game.resume();
  assert.match(JSON.stringify(await game.views()), /Stormy/);
  const reopened = (await createProgram({ packs, games })).kernel;
  assert.deepEqual((await reopened.list())[0]?.origin, { world: "mistport", extensions: ["fog"] });
  assert.match(JSON.stringify(await (await reopened.open("g")).views()), /Stormy/);
  const plain = await kernel.create({ id: "plain", plugins: ["official.narrator"], main: "official.narrator" });
  assert.ok((await plain.call("kernel@1/change", await loadExtension(folder, "en"))).ok);
  assert.match(JSON.stringify(await plain.views()), /Stormy/);

  await rm(marker);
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
  for (const ref of ["end.after: unknown point gone", "end.cancels: unknown point absent", "end.if.who: unknown sheet value", "fr: ids"])
    assert.ok(errors.split("\n").some((line) => line.includes(ref)), errors);
  await writeFile(join(folder, "fr.json"), JSON.stringify([{ id: "bad" }]));
  assert.match(check(), /fr: .*official.plot.*points\.\d+.*when or if/);
  const entry = { id: "fox", name: "Fox", text: "Red", image: { image: "fox.png" } };
  await writeFile(join(folder, "world.json"), JSON.stringify({ ...world, settings: { "official.lore": { entries: [entry] } } }));
  assert.match(check(), /fox.png/);
});
