import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, translate } from "#kernel";
import { checkPack } from "../cli/check.ts";
import { applyGameplaySelection, describeGameplayPacks, loadGameplayPacks } from "../cli/gameplay.ts";
import { describePlugins, findPacks, themeManifest, validateThemeSettings, worldsFolder } from "../cli/packs.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";
import { createProgram, loadExtension, loadWorld, restore, save } from "../cli/program.ts";
import { checkTexts, readTexts } from "../cli/texts.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { Start } from "../web/messages.ts";
import { cleanup } from "./cleanup.ts";
import { fixtureWorlds, mistHarbourFolder } from "./fixtures.ts";
import { startWeb, tempDir } from "./http-harness.ts";

const ROOT = join(import.meta.dirname, "..");
const { plugins: gamePlugins } = await loadPlugins();
const cliTexts = readTexts(join(ROOT, "cli/texts"));

test("world manifest security, circular files, bundled worlds checkPack, plugin JSON schemas, and creation/additions", async (t) => {
  const folder = await tempDir(t, "covel-world-");
  for (const file of ["../secret.txt", "/etc/hostname", ".."]) {
    await writeFile(join(folder, "world.json"), JSON.stringify({ title: { en: "T" }, main: "a.b", plugins: ["a.b"], settings: { "a.b": { world: { file: { en: file } } } } }));
    await assert.rejects(loadWorld(folder, "en"), { name: "ZodError" });
  }
  await symlink(join(folder, "world.json"), join(folder, "linked.json"));
  await writeFile(join(folder, "world.json"), JSON.stringify({ title: { en: "T" }, main: "a.b", plugins: ["a.b"], settings: { "a.b": { world: { file: { en: "linked.json" } } } } }));
  await assert.rejects(loadWorld(folder, "en"), /regular file/);
  for (const bad of [{ theme: "../stage" }, { theme: "a/b" }, { style: "../style.css" }, { style: "/etc/passwd" }, { style: "style.js" }]) {
    await writeFile(join(folder, "world.json"), JSON.stringify({ title: { en: "T" }, main: "a.b", plugins: ["a.b"], ...bad }));
    await assert.rejects(loadWorld(folder, "en"), { name: "ZodError" });
  }
  const again = { file: { en: "again.json" } };
  await writeFile(join(folder, "again.json"), JSON.stringify(again));
  await writeFile(join(folder, "world.json"), JSON.stringify({ title: { en: "T" }, main: "a.b", plugins: ["a.b"], settings: { "a.b": { again } } }));
  await assert.rejects(loadWorld(folder, "en"), /cannot stand for another file/);

  // Bundled worlds + fixture world bilingual checkPack & secret isolation.
  const packs = findPacks();
  assert.equal(packs.errors.size, 0);
  const bundled = (await readdir(worldsFolder)).sort();
  assert.deepEqual(bundled, ["haruka-academy", "lantern-barrow", "last-train", "mistport"]);
  for (const world of bundled) {
    assert.ok(packs.worlds.get(world)?.cover);
    const { games, problems } = await checkPack(packs, join(worldsFolder, world));
    assert.deepEqual([problems, games.map((g) => g.id)], [[], [`${world}-en`, `${world}-zh`]]);
    for (const g of games) {
      const told = g.steps().flatMap(({ changes }) => changes.filter(({ plugin, key }) => (plugin === "official.narrator" || plugin === "official.narrator-dialogue") && key === "talk"));
      assert.match(JSON.stringify(told), /\[facts\].*"assistant"/);
      assert.doesNotMatch(JSON.stringify(g.steps().map((s) => s.shows)), /\[facts\]/);
    }
  }
  assert.deepEqual((await checkPack(findPacks({ worlds: fixtureWorlds }), mistHarbourFolder)).problems, []);

  // Every game plugin settings schema converts to JSON Schema.
  assert.deepEqual(
    gamePlugins.filter((p) => p.settings).map((p) => { assert.equal(z.toJSONSchema(p.settings!, { io: "input" }).type, "object", p.id); return p.id; }).sort(),
    ["official.actors", "official.character", "official.checks", "official.combat-dnd", "official.items", "official.journal", "official.lore", "official.music", "official.narrator", "official.narrator-cast", "official.narrator-dialogue", "official.narrator-gm", "official.narrator-spectator", "official.persona", "official.plot", "official.relations", "official.scene", "official.sheet", "official.time", "official.watch"],
  );

  // Bad settings refused at creation; starting with additions commits once.
  const { kernel } = await createProgram({ games: ":memory:" });
  const { start } = await loadWorld(mistHarbourFolder, "en");
  await assert.rejects(kernel.create({ id: "bad", ...start, settings: { ...start.settings, "official.sheet": { values: [{ id: "hp", name: "HP", rule: "r", start: 99, min: 0, max: 10 }] } } }), { code: "invalid_input", message: /start must lie between min and max/ });
  const extra = { on: ["official.lore"], add: { "official.lore": { entries: [{ id: "fox", name: "Fox", text: "Red" }] } } };
  await assert.rejects(kernel.create({ id: "g", ...start, with: [extra, extra] }), /already has fox/);
  await assert.rejects(kernel.create({ id: "g", ...start, with: [{ add: { "official.character": { questions: [] } } }] }), /cannot grow/);
  await assert.rejects(kernel.create({ id: "g", ...start, with: [{ add: { "official.lore": "all" } } as never] }), { code: "invalid_input" });
  await assert.rejects(kernel.create({ id: "g", ...start, settings: { ...start.settings, "official.lore": { entries: "abc" } }, with: [{ add: extra.add }] }), /entries/);
  assert.deepEqual(await kernel.list(), []);
  const g = await kernel.create({ id: "g", ...start, with: [extra], origin: ["custom", true] });
  assert.deepEqual([g.steps().length, (await kernel.list())[0]?.origin, g.plugins().find(({ id }) => id === "official.lore")?.on], [1, ["custom", true], true]);
});

test("external plugin consent, snapshot/text/import/export guards, broken-ref checkPack, and template plugin checks", async (t) => {
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-ext-");
  const packs = join(root, "packs"), folder = join(packs, "fog"), games = join(root, "games.db"), marker = join(root, "ran"), id = "ann.weather";
  await mkdir(join(folder, "texts/en"), { recursive: true });
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id, title: { en: "Forecast" }, uses: ["facts@1"], summary: { en: "A wet day" } }));
  await writeFile(join(folder, "world.json"), JSON.stringify({ title: { en: "Forecast" }, extends: "mistport", plugins: [id], settings: { [id]: { days: ["rain"] } } }));
  await writeFile(join(folder, "texts/en/rain.md"), "Stormy");
  const source = `import { definePlugin, view, every } from "#kernel"; import { facts } from "#contracts/facts"; import { z } from "zod"; import { place } from "./own.ts";
if (typeof process !== "undefined") process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "yes");
export default definePlugin({ id: "ann.weather", uses: { facts: every(facts) }, settings: z.object({ days: z.array(z.string()).meta({ grows: true }) }) })
  .provide(view, { show: async (_, ctx) => [{ place, block: { type: "text", text: ctx.t(ctx.settings.days[0]) } }] });`;
  const entry = join(folder, "index.ts"), own = join(folder, "own.ts");
  await writeFile(entry, source); await writeFile(own, 'export const place: string = "panel";');

  const cmd = (args: string[], input = "") => spawnSync(process.execPath, ["cli/pack.ts", "--packs", packs, "--games", games, ...args], { input, encoding: "utf8", env: { LANG: "en_US.UTF-8" } });
  const trustViaFile = (uses: string[] = ["facts@1"]) => writeFile(join(root, "trusted.json"), JSON.stringify({ [id]: consent(snapshot(folder).digest, uses) }));

  // 1. CLI trust flow (verifies JSON.stringify(folder) for Windows compatibility + list + refusal on "no").
  assert.match(cmd(["list"]).stdout, /ann.weather.*not trusted/);
  cmd(["trust", id], "no\n");
  assert.equal(existsSync(join(root, "trusted.json")), false);
  const refused = cmd(["check", folder]);
  assert.equal(refused.status === 1 && refused.stderr.includes(`node cli/pack.ts trust ${id} --packs '${packs}' --games '${games}'`), true);
  const trusted = cmd(["trust", id], "yes\n");
  assert.equal(trusted.status, 0, trusted.stderr);
  for (const label of [id, "Forecast", "A wet day", JSON.stringify(folder), "Sandbox", "facts@1", "model@1, agent@1, watch@1, and narration@1 can spend money", "story secrets"]) assert.ok(trusted.stdout.includes(label), trusted.stdout);
  assert.deepEqual([(await checkPack(findPacks({ packs }), folder, games)).problems, existsSync(marker)], [[], false]);

  // 2. Trusted plugin runs in sandbox, persists across reopen, works via loadExtension; edits/bad imports/bad exports fail closed.
  const { start } = await loadWorld(join(worldsFolder, "mistport"), "en", [folder]);
  const prog = await createProgram({ packs, games });
  clean.add(() => prog.close());
  const g = await prog.kernel.create({ id: "g", ...start });
  await g.resume();
  assert.match(JSON.stringify(await g.views()), /Stormy/);
  const plain = await prog.kernel.create({ id: "plain", plugins: ["official.narrator"], main: "official.narrator" });
  assert.ok((await plain.call("kernel@1/change", await loadExtension(folder, "en"))).ok);
  assert.match(JSON.stringify(await plain.views()), /Stormy/);

  const old = snapshot(folder).digest;
  await writeFile(join(root, "trusted.json"), JSON.stringify({ [id]: old + ":" }));
  const pMismatch = findPacks({ packs }); await loadPlugins(pMismatch, games);
  assert.match(pMismatch.plugins.get(id)!.problem!, /not trusted/);
  await writeFile(entry, source.replace("uses: { facts: every(facts) }", "uses: {}"));
  await trustViaFile();
  const pUses = findPacks({ packs }); await loadPlugins(pUses, games);
  assert.match(pUses.plugins.get(id)!.problem!, /plugin.json uses/);
  await writeFile(entry, source);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ [id]: old + ":facts@1" }));
  await writeFile(own, 'export const place: string = "panel"; ');
  assert.match((await checkPack(findPacks({ packs }), folder, games)).problems.join("\n"), /not trusted/);

  await writeFile(join(packs, "outside.ts"), "export {};");
  for (const name of ["node:fs", "../outside.ts", "#contracts/../kernel/index"]) {
    await writeFile(entry, `import "${name}";\n${source}`);
    await trustViaFile();
    assert.match((await checkPack(findPacks({ packs }), folder, games)).problems.join("\n"), /Import not allowed/);
  }
  for (const spec of ['id: "ann.other"', 'id: "ann.weather", scope: "host"']) {
    await writeFile(entry, source.replace('id: "ann.weather"', spec));
    await trustViaFile();
    assert.match((await checkPack(findPacks({ packs }), folder, games)).problems.join("\n"), /Expected default export of game plugin ann.weather/);
  }
  assert.equal(existsSync(marker), false);

  // 3. Texts share consent & byte/symlink/backslash limits.
  const wFolder = join(root, "wpack"), words = join(wFolder, "texts/en");
  await mkdir(words, { recursive: true });
  await writeFile(join(wFolder, "plugin.json"), JSON.stringify({ id: "test.words", title: { en: "T" }, summary: { en: "W" } }));
  await writeFile(join(wFolder, "index.ts"), 'import { definePlugin } from "#kernel"; export default definePlugin({id:"test.words"});');
  await writeFile(join(words, "labels.json"), '{"settings.day":"Day"}'); await writeFile(join(words, "page.md"), "Original");
  const approveW = async () => { const s = snapshot(wFolder); await writeFile(join(root, "trusted.json"), JSON.stringify({ "test.words": consent(s.digest, []) })); return s; };
  const probW = async () => { const ps = findPacks({ packs: root }); await loadPlugins(ps, games); assert.ok(!describePlugins(ps, "en").some((p) => p.id === "test.words")); return ps.plugins.get("test.words")!.problem!; };
  const savedW = await approveW();
  await writeFile(join(words, "page.md"), "Revised");
  assert.match(await probW(), /not trusted/);
  assert.equal(readTexts(join(wFolder, "texts"), savedW.files).en!.page, "Original");
  for (const bad of [42, "{", "{missing}"]) { await writeFile(join(words, "labels.json"), JSON.stringify({ "settings.day": bad })); await approveW(); assert.match(await probW(), /labels.json.*settings.day/); }
  await writeFile(join(words, "page.md"), "a".repeat(999_999)); assert.throws(() => snapshot(wFolder), /too large/);
  await writeFile(join(words, "page.md"), "OK"); await symlink(join(words, "page.md"), join(words, "link.md")); assert.throws(() => snapshot(wFolder), /Symbolic link/); await rm(join(words, "link.md"));
  if (process.platform !== "win32") { await writeFile(join(wFolder, "a\\b.ts"), ""); assert.throws(() => snapshot(wFolder), /filename/); }

  // 4. Broken references & missing assets in checkPack across languages.
  const refDir = join(root, "broken-refs");
  await mkdir(refDir);
  const baseW = { title: { en: "Extra" }, extends: "mistport", settings: { "official.plot": { points: { file: { en: "en.json", fr: "fr.json" } } } } };
  await writeFile(join(refDir, "world.json"), JSON.stringify(baseW));
  await writeFile(join(refDir, "en.json"), JSON.stringify([{ id: "end", after: ["gone"], cancels: ["absent"], if: { who: ["no"] } }]));
  await writeFile(join(refDir, "fr.json"), JSON.stringify([{ id: "other", when: "now" }]));
  const refErrs = (await checkPack(findPacks({ packs: root }), refDir)).problems.join("\n");
  for (const r of ["end.after: unknown point gone", "end.cancels: unknown point absent", "end.if.who: unknown value", "fr: ids"]) assert.ok(refErrs.includes(r), refErrs);
  await writeFile(join(refDir, "fr.json"), JSON.stringify([{ id: "bad" }])); assert.match((await checkPack(findPacks({ packs: root }), refDir)).problems.join("\n"), /fr: .*when or if/);
  await writeFile(join(refDir, "fr.json"), "["); assert.match((await checkPack(findPacks({ packs: root }), refDir)).problems.join("\n"), /fr: fr.json:/);
  const fox = { id: "fox", name: "Fox", text: "Red", image: { image: "fox.png" } };
  await writeFile(join(refDir, "world.json"), JSON.stringify({ ...baseW, settings: { "official.lore": { entries: [fox] } } }));
  assert.match((await checkPack(findPacks({ packs: root }), refDir)).problems.join("\n"), /fox.png/);
  for (const bad of [{ cover: "gone.jpg" }, { style: "gone.css" }]) {
    await writeFile(join(refDir, "world.json"), JSON.stringify({ ...baseW, ...bad }));
    assert.match(findPacks({ packs: root }).errors.get(refDir) ?? "", /gone\.(jpg|css)/);
  }
  await writeFile(join(refDir, "world.json"), JSON.stringify({ title: { en: "E" }, main: "official.narrator", plugins: ["official.narrator", "official.lore"], settings: { "official.lore": { entries: [fox, fox] } } }));
  assert.match((await checkPack(findPacks({ packs: root }), refDir)).problems.join("\n"), /duplicate id fox/);

  // 5. Author template plugin works in en/zh, advances plot, and checkPack catches value clashes & runtime/i18n faults.
  const tplRoot = await tempDir(clean, "covel-tpl-"), watch = join(tplRoot, "watch"), tplGames = join(tplRoot, "games.db");
  await cp("templates/plugin", watch, { recursive: true });
  const watchUses = (JSON.parse(readFileSync(join(watch, "plugin.json"), "utf8")).uses ?? []) as string[];
  const trustWatch = () => writeFile(join(tplRoot, "trusted.json"), JSON.stringify({ "ann.clock": consent(snapshot(watch).digest, watchUses) }));
  await trustWatch();
  const { games: wGames, problems: wProbs } = await checkPack(findPacks({ packs: tplRoot }), watch, tplGames);
  assert.deepEqual([wProbs, wGames.length], [[], 2]);
  for (const wg of wGames) {
    assert.ok(wg.steps().at(-1)!.shows.some(({ plugin }) => plugin === "official.plot"));
    assert.ok((await wg.call("kernel@1/undo", null)).ok);
    assert.doesNotMatch(JSON.stringify(wg.steps()), /"relief":"done"/);
  }
  const tplSrc = await readFile(join(watch, "index.ts"), "utf8");
  const extraW = join(tplRoot, "extra"); await mkdir(extraW);
  await writeFile(join(extraW, "world.json"), JSON.stringify({ title: { en: "E" }, extends: "watch", plugins: ["official.sheet"], settings: { "official.sheet": { values: [{ id: "day", name: "Day", start: 1, min: 1, max: 6, rule: "Wait" }] } } }));
  assert.match((await checkPack(findPacks({ packs: tplRoot }), extraW, tplGames)).problems.join("\n"), /Several plugins provide value day/);
  const fault = async (code: string) => { await writeFile(join(watch, "index.ts"), code); await trustWatch(); return (await checkPack(findPacks({ packs: tplRoot }), watch, tplGames)).problems.join("\n"); };
  assert.match(await fault(tplSrc.replace('"today"', '"absent"')), /ann.clock has no text "absent"/);
  assert.match(await fault(tplSrc.replace("before + 1", 'ctx.t("broken")')), /ann.clock after@1\/after: .*broken/);
  assert.match(await fault('import { facts } from "#contracts/facts";\n' + tplSrc.replace(".provide(view", '.provide(facts, { tell: async () => ({}), check: async () => { throw Error("failed check"); } }).provide(view')), /ann.clock facts@1\/check: failed check/);
  await writeFile(join(watch, "texts/zh/texts.json"), '{"today":"{day, date}"}');
  const cross = 'ctx.language === "en" ? "no date" : 1';
  assert.match(await fault(tplSrc.replace('day: await ctx.state.get("day") } };', `day: ${cross} } };`)), /en: ann.clock\/texts\/zh: Invalid time value/);
  await writeFile(join(watch, "texts/zh/texts.json"), '{"today":"{wrong}","unused":"{"}');
  await trustWatch();
  const zErr = (await checkPack(findPacks({ packs: tplRoot }), watch, tplGames)).problems.join("\n");
  assert.ok(/zh.*today.*English/.test(zErr) && /zh.*unused/.test(zErr));
});

test("theme.json declarative settings, gameplay packs, and 100% Russian i18n coverage work end-to-end", async (t) => {
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-theme-gp-");

  // 1. Declarative theme.json settings schema validation (valid + all 24 invalid cases).
  const validManifest = themeManifest.parse({
    title: { en: "Lantern", zh: "\u706f\u7b3c" }, modes: ["dark", "light"],
    settings: {
      vignette: { type: "boolean", default: true, attr: "data-theme-vignette", label: { en: "Vignette", zh: "\u6697\u89d2" } },
      columnWidth: { type: "number", default: 68, min: 52, max: 84, step: 2, unit: "rem", cssVar: "--theme-col-width", label: { en: "Column width", zh: "\u680f\u5bbd" } },
      ornament: { type: "enum", options: ["minimal", "classic"], default: "classic", attr: "data-theme-ornament", label: { en: "Ornament", zh: "\u88c5\u9970" }, optionLabels: { minimal: { en: "Minimal", zh: "\u6781\u7b80" }, classic: { en: "Classic", zh: "\u7ecf\u5178" } } },
      glowColor: { type: "color", default: "#fa0", cssVar: "--theme-glow", label: { en: "Glow", zh: "\u706f\u5149" } },
    },
  });
  assert.equal(validManifest.settings?.glowColor?.default, "#ffaa00");
  const lbl = { en: "F" };
  for (const s of [
    { a: { type: "color", default: "#112233", cssVar: "--ground", label: lbl } },
    { a: { type: "color", default: "#112233", cssVar: "url(https://evil.example)", label: lbl } },
    { a: { type: "color", default: "#112233", cssVar: "--theme-BAD", label: lbl } },
    { a: { type: "boolean", default: true, attr: "data-state", label: lbl } },
    { a: { type: "boolean", default: true, attr: "data-theme", label: lbl } },
    { a: { type: "boolean", default: true, attr: "onclick", label: lbl } },
    { a: { type: "boolean", default: true, label: lbl } },
    { a: { type: "boolean", default: true, cssVar: "--theme-a", attr: "data-theme-a", label: lbl } },
    { a: { type: "boolean", default: true, cssVar: "--theme-dup", label: lbl }, b: { type: "boolean", default: false, cssVar: "--theme-dup", label: lbl } },
    { a: { type: "number", default: 120, min: 10, max: 100, cssVar: "--theme-n", label: lbl } },
    { a: { type: "number", default: 5, min: 10, max: 100, cssVar: "--theme-n", label: lbl } },
    { a: { type: "number", default: 10, min: 20, max: 10, cssVar: "--theme-n", label: lbl } },
    { a: { type: "number", default: 10, min: 0, max: 20, step: 0, cssVar: "--theme-n", label: lbl } },
    { a: { type: "number", default: 10, min: 0, max: 20, unit: "vh", cssVar: "--theme-n", label: lbl } },
    { a: { type: "number", default: 36, min: 10, max: 75, step: 5, cssVar: "--theme-n", label: lbl } },
    { a: { type: "enum", options: ["low", "high"], default: "mid", attr: "data-theme-e", label: lbl } },
    { a: { type: "enum", options: ["low", "low"], default: "low", attr: "data-theme-e", label: lbl } },
    { a: { type: "enum", options: ["Bad Value"], default: "Bad Value", attr: "data-theme-e", label: lbl } },
    { a: { type: "enum", options: ["low"], default: "low", attr: "data-theme-e", label: lbl, optionLabels: { ghost: { en: "G" } } } },
    { a: { type: "color", default: "url(https://evil.example/x.png)", cssVar: "--theme-c", label: lbl } },
    { a: { type: "color", default: "expression(alert(1))", cssVar: "--theme-c", label: lbl } },
    { a: { type: "color", default: "#fff; background: red", cssVar: "--theme-c", label: lbl } },
    { BadKey: { type: "boolean", default: true, attr: "data-theme-k", label: lbl } },
    { constructor: { type: "boolean", default: true, attr: "data-theme-k", label: lbl } },
    { a: { type: "boolean", default: true, attr: "data-theme-k", label: {} } },
  ]) assert.throws(() => themeManifest.parse({ title: { en: "B" }, settings: s }), { name: "ZodError" });
  assert.equal(themeManifest.safeParse({ title: { en: "F" }, settings: { scale: { type: "number", default: 0.3, min: 0.1, max: 1, step: 0.1, cssVar: "--theme-scale", label: lbl } } }).success, true);
  assert.equal(validateThemeSettings(validManifest.settings, { unknownKey: true }).errors.length, 1);
  assert.equal(validateThemeSettings(validManifest.settings, { columnWidth: 71 }).errors.length, 1);

  // Build custom themes + worlds + untrusted plugin in one packs dir.
  const mk = async (sub: string, files: Record<string, string>) => { await mkdir(join(root, sub), { recursive: true }); for (const [k, v] of Object.entries(files)) await writeFile(join(root, sub, k), v); };
  await mk("lantern-pack", {
    "theme.json": JSON.stringify({ title: { en: "Lantern", zh: "\u706f\u7b3c" }, modes: ["dark", "light"], settings: validManifest.settings }),
    "theme.css": ":root { --theme-glow: #ffaa00; }",
    "cover.webp": "x",
    "slide-a.webp": "x",
    "world.json": JSON.stringify({ title: { en: "Lantern Cove", zh: "\u706f\u6e7e" }, cover: "cover.webp", gallery: ["cover.webp", "slide-a.webp"], main: "official.narrator", plugins: ["official.narrator"], theme: "lantern-pack", themeSettings: { vignette: false, columnWidth: 72, ornament: "minimal", glowColor: "#369" }, themePresets: { gallery: { tone: "limestone" }, "uninstalled-ext": { x: 1 } }, settings: { "official.narrator": { world: "Cove." } } }),
  });
  await mk("bad-range", { "world.json": JSON.stringify({ title: { en: "R" }, main: "official.narrator", plugins: ["official.narrator"], theme: "lantern-pack", themeSettings: { columnWidth: 999 } }) });
  await mk("bad-css", { "world.json": JSON.stringify({ title: { en: "C" }, main: "official.narrator", plugins: ["official.narrator"], theme: "lantern-pack", themeSettings: { glowColor: "url(https://evil.example/a.png)" } }) });
  await mk("bad-gallery", { "world.json": JSON.stringify({ title: { en: "G" }, main: "official.narrator", plugins: ["official.narrator"], gallery: ["missing.webp"] }) });
  await mk("bad-preset", { "world.json": JSON.stringify({ title: { en: "P" }, main: "official.narrator", plugins: ["official.narrator"], themePresets: { gallery: { tone: "neon-slop" } } }) });
  await mk("plain-theme", { "theme.json": JSON.stringify({ title: { en: "Plain" } }), "theme.css": ":root {}" });
  await mk("Extra_Theme", { "theme.json": JSON.stringify({ title: { en: "E" } }), "theme.css": ":root {}" });
  await mk("follow", { "theme.json": JSON.stringify({ title: { en: "F" } }), "theme.css": ":root {}" });
  await mk("rogue", { "plugin.json": JSON.stringify({ id: "ann.rogue", title: { en: "R" }, summary: { en: "R" } }), "index.ts": 'import { definePlugin } from "#kernel"; export default definePlugin({ id: "ann.rogue" });' });

  const packs = findPacks({ packs: root });
  assert.ok(packs.themes.has("lantern-pack") && packs.worlds.has("lantern-pack") && packs.themes.get("breeze-stage")?.settings?.sceneryDim?.default === 35);
  assert.match(packs.errors.get(join(root, "Extra_Theme")) ?? "", /lowercase/);
  assert.match(packs.errors.get(join(root, "follow")) ?? "", /Reserved theme id/);
  assert.match(packs.errors.get(join(root, "bad-range")) ?? "", /between 52 and 84/);
  assert.ok(packs.errors.has(join(root, "bad-css")));
  assert.ok(packs.errors.has(join(root, "bad-gallery")));
  assert.match(packs.errors.get(join(root, "bad-preset")) ?? "", /themePresets\.gallery/);

  // 2. Gameplay packs localization, applyGameplaySelection slot/exclusion/override rules, undo/save/restore, and CLI --gameplay.
  const gpList = loadGameplayPacks(packs);
  assert.deepEqual(gpList.map((p) => p.id), ["story", "tabletop-rpg", "visual-novel", "chronicle", "minimal", "ensemble", "gm", "spectator"]);
  for (const lang of ["en", "zh", "ja", "ru"]) assert.ok(describeGameplayPacks(packs, cliTexts, lang).every((i) => i.title && !i.title.startsWith("gameplay_") && i.summary && !i.summary.startsWith("gameplay_")));

  const prog = await createProgram({ games: join(root, "gp.db"), packs: root, models: join(root, "none.json") });
  clean.add(() => prog.close());
  const bare = { main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: "Pier." } }, with: [] };
  for (const { id } of gpList) {
    const game = await prog.kernel.create({ id, ...applyGameplaySelection(bare, prog.packs, { gameplay: id }) });
    if (id === "minimal") assert.ok((await game.call("kernel@1/change", { on: ["official.lore"] })).ok);
  }
  const { start: mistport } = await loadWorld(join(worldsFolder, "mistport"), "en", [], prog.packs);
  assert.equal(applyGameplaySelection(mistport, prog.packs, {}), mistport);
  assert.throws(() => applyGameplaySelection({ ...mistport, plugins: [...mistport.plugins, "official.narrator-gm"] }, prog.packs, {}), /one narrator/);
  const extNarr = applyGameplaySelection({ ...mistport, with: [{ on: ["official.narrator-gm", "official.journal"], add: { "official.narrator-gm": { cast: [] } } }] }, prog.packs, {});
  assert.deepEqual([extNarr.with[0]!.on, "official.narrator-gm" in extNarr.with[0]!.add], [["official.journal"], false]);

  const vn = applyGameplaySelection(mistport, prog.packs, { gameplay: "visual-novel" });
  assert.deepEqual([vn.main, vn.first, typeof vn.settings["official.narrator-dialogue"]?.world, "official.items" in vn.settings], ["official.narrator-dialogue", undefined, "string", false]);
  const openingsSample = [{ id: "o1", text: "Fog lifts." }];
  const withOpenings: typeof mistport = { ...mistport, settings: { ...mistport.settings, "official.narrator": { ...mistport.settings["official.narrator"], openings: openingsSample } } };
  assert.deepEqual(applyGameplaySelection(withOpenings, prog.packs, { gameplay: "visual-novel" }).settings["official.narrator-dialogue"]?.openings, openingsSample);
  assert.deepEqual(applyGameplaySelection(withOpenings, prog.packs, { gameplay: "gm" }).settings["official.narrator-gm"]?.openings, openingsSample);
  const rpgGame = await prog.kernel.create({ id: "rpg-game", ...applyGameplaySelection(mistport, prog.packs, { gameplay: "tabletop-rpg" }) });
  await rpgGame.resume();
  assert.ok(rpgGame.plugins().some((p) => p.id === "official.combat-dnd" && p.on) && !rpgGame.plugins().some((p) => p.id === "official.combat" && p.on));
  assert.ok((await rpgGame.call("main@1/respond", { text: "Check pack" })).ok && (await rpgGame.call("kernel@1/undo", null)).ok);
  const restored = await restore(prog.kernel, prog.packs, await save(prog.kernel, "rpg-game"));
  assert.ok(restored.plugins().some((p) => p.id === "official.combat-dnd" && p.on));
  const minSel = applyGameplaySelection(mistport, prog.packs, { gameplay: "minimal" });
  assert.deepEqual([minSel.main, minSel.plugins], ["official.narrator", ["official.narrator"]]);
  const minGame = await prog.kernel.create({ id: "minimal-game", ...minSel });
  await minGame.resume();
  assert.deepEqual(minGame.plugins().filter((p) => p.on).map((p) => p.id), ["official.narrator"]);
  assert.ok((await minGame.call("main@1/respond", { text: "Check minimal" })).ok);
  const gmSel = applyGameplaySelection(mistport, prog.packs, { gameplay: "gm" });
  assert.equal(gmSel.main, "official.narrator-gm");
  const gmGame = await prog.kernel.create({ id: "gm-game", ...gmSel });
  await gmGame.resume();
  assert.ok(gmGame.plugins().some((p) => p.id === "official.narrator-gm" && p.on) && gmGame.plugins().some((p) => p.id === "official.plot" && p.on));
  assert.ok((await gmGame.call("main@1/respond", { text: "Check gm" })).ok);
  assert.equal(applyGameplaySelection(mistport, prog.packs, { main: "official.narrator-dialogue" }).main, "official.narrator-dialogue");
  assert.throws(() => applyGameplaySelection(mistport, prog.packs, { plugins: [] }), { code: "invalid_input" });
  assert.throws(() => applyGameplaySelection(mistport, prog.packs, { plugins: ["official.narrator", "official.combat", "official.combat-dnd"] }), /one combat/);
  assert.throws(() => applyGameplaySelection(mistport, prog.packs, { without: ["official.narrator"] }), { code: "invalid_input" });
  assert.throws(() => applyGameplaySelection(mistport, prog.packs, { gameplay: "nonexistent" }), { code: "not_found" });
  assert.throws(() => applyGameplaySelection(mistport, prog.packs, { plugins: ["official.narrator", "ann.rogue"] }), { code: "not_allowed" });

  // Non-slot invalid extension add is NOT silently stripped on default uncustomized start.
  const badExt = applyGameplaySelection({ main: "official.narrator", plugins: ["official.narrator"], language: "en", settings: { "official.narrator": { world: "Pier." } }, with: [{ on: [], add: { "official.lore": { entries: [{ id: "x", name: "X", text: "X." }] } } }], origin: { world: "plain", extensions: ["bad"] } }, prog.packs, {});
  assert.ok("official.lore" in badExt.with[0]!.add);
  await assert.rejects(prog.kernel.create({ id: "bad-ext", ...badExt }), { code: "invalid_input" });

  // 3. 100% Russian texts coverage across plugins, themes, CLI, desktop + Russian ICU plural/select.
  for (const dir of globSync("{plugins/*,cli}/texts", { cwd: ROOT }).map((p) => join(ROOT, p))) {
    const txs = readTexts(dir);
    assert.deepEqual(checkTexts(dir, txs), [], dir);
    assert.deepEqual(Object.keys(txs.en ?? {}).filter((k) => !(k in (txs.ru ?? {}))), [], `missing ru in ${dir}`);
  }
  for (const m of globSync("{plugins/*/plugin,themes/*/theme}.json", { cwd: ROOT })) assert.ok(JSON.parse(readFileSync(join(ROOT, m), "utf8")).title?.ru?.trim(), m);
  const desk = JSON.parse(readFileSync(join(ROOT, "desktop/src/texts.json"), "utf8")) as Record<string, Record<string, string>>;
  assert.deepEqual(Object.keys(desk.en ?? {}).filter((k) => !(k in (desk.ru ?? {}))), []);
  const checksT = readTexts(join(ROOT, "plugins/checks/texts")), narrT = readTexts(join(ROOT, "plugins/narrator/texts")), sheetT = readTexts(join(ROOT, "plugins/sheet/texts"));
  assert.match(translate(checksT, "ru", "rolled_pool", { dice: "2d6", hits: 2 }) ?? "", /2 \u0443\u0441\u043f\u0435\u0445\u0430/);
  assert.equal(translate(narrT, "ru", "summary_turns", { count: 5 }), "5 \u0445\u043e\u0434\u043e\u0432");
  assert.match(translate(sheetT, "ru", "level_val", { level: "level_5", value: 90 }) ?? "", /\u041f\u0440\u0435\u0434\u0430\u043d\u043d\u043e\u0441\u0442\u044c \(90\)/);

  // 4. Web /start in zh & ru + POST /games gameplay validation on ONE server!
  const { plugins, texts } = await loadPlugins(packs);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts });
  const web = await startWeb(clean, { kernel, hasModel: false, packs });
  const zhStart = (await web.get<Start>("/start?language=zh")).body;
  const mistportLangs = zhStart.worlds.find((w) => w.id === "mistport")?.languages ?? [];
  assert.equal(mistportLangs.includes("en") && mistportLangs.includes("zh"), true);
  assert.deepEqual(zhStart.worlds.find((w) => w.id === "lantern-pack")?.themeSettings, { vignette: false, columnWidth: 72, ornament: "minimal", glowColor: "#336699" });
  assert.deepEqual(zhStart.worlds.find((w) => w.id === "lantern-pack")?.gallery, ["lantern-pack/cover.webp", "lantern-pack/slide-a.webp"]);
  assert.deepEqual(zhStart.worlds.find((w) => w.id === "lantern-pack")?.themePresets, { gallery: { tone: "limestone" } });
  assert.equal(zhStart.themes.find((th) => th.id === "lantern-pack")?.settings?.glowColor?.default, "#ffaa00");
  assert.equal("settings" in zhStart.themes.find((th) => th.id === "plain-theme")!, false);
  assert.deepEqual(Object.keys(zhStart.themes.find((th) => th.id === "default")?.settings ?? {}), ["accent", "density", "stageFraming", "homeLayout"]);

  const ruStart = (await web.get<Start>("/start?language=ru")).body;
  assert.deepEqual([ruStart.languages.includes("ru"), ruStart.texts.settings, ruStart.texts.undo, ruStart.themes.find((th) => th.id === "default")?.title, ruStart.plugins.find((p) => p.id === "official.narrator")?.title, ruStart.gameplayPacks.find((gp) => gp.id === "story")?.title], [true, "\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438", "\u041e\u0442\u043c\u0435\u043d\u0438\u0442\u044c", "\u0421\u0442\u0443\u0434\u0438\u044f", "\u0420\u0430\u0441\u0441\u043a\u0430\u0437\u0447\u0438\u043a", "\u0427\u0438\u0441\u0442\u0430\u044f \u0438\u0441\u0442\u043e\u0440\u0438\u044f"]);
  assert.equal((await web.post("/games", { world: "mistport", language: "en", gameplay: "visual-novel" })).status, 200);
  assert.equal((await web.post("/games", { world: "mistport", language: "en", plugins: [] })).status, 400);
  assert.equal((await web.post("/games", { world: "mistport", language: "en", plugins: ["official.narrator", "official.combat", "official.combat-dnd"] })).status, 400);
  assert.equal((await web.post("/games", { world: "mistport", language: "en", plugins: ["official.narrator", "ann.rogue"] })).status, 403);

  // 5. CLI --gameplay + --without smoke.
  const cliDb = join(root, "cli-gp.db");
  const cliOk = spawnSync(process.execPath, ["cli/play.ts", "--demo", "--games", cliDb, "--world", "mistport", "--game", "g-rpg", "--language", "en", "--gameplay", "tabletop-rpg", "--without", "official.guide"], { input: "/roll 1d20\n/undo\n/quit\n", encoding: "utf8" });
  assert.equal(cliOk.status, 0, cliOk.stderr);
  assert.match(cliOk.stdout, /\[1d20\] \d+/);
  assert.match(cliOk.stdout, /Nothing to undo\./);
});
