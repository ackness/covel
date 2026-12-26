import assert from "node:assert/strict";
import { existsSync, renameSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { definePlugin, type Json } from "#kernel";
import { model } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
import { findPacks } from "../cli/packs.ts";
import { snapshot } from "../cli/plugins.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import { createStudioManager } from "../cli/studio.ts";
import { isEditablePluginPack, packFolderVersion, saveThemeDraft, validatePluginDraftStatic, validateThemeCss } from "../cli/studio-packs.ts";
import { authorCreateWorld, authorReviseWorld, authorTranslateWorld, isEditableWorldPack, readWorldEditorState, readWorldPackData, saveWorldEditorData, saveWorldPackData } from "../cli/world-author.ts";
import type { Start } from "../web/messages.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { runCli, startWeb, tempDir } from "./http-harness.ts";

function mockModel(replies: ({ name: string; input: Json }[])[], finalText = "") {
  let i = 0;
  return definePlugin({ id: "official.mock-model", scope: "host" }).provide(model, {
    async text() {
      const calls = replies[Math.min(i++, replies.length - 1)] ?? [];
      return { model: "mock", text: calls.length === 0 ? finalText : "", toolCalls: calls, usage: { input: 10, cached: 0, output: 10 } };
    },
  });
}

test("author create/revise/translate: retry-on-invalid, bilingual checkPack, regional tags, partial merge, point-buy, and checkPack ref validation", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-g2-");
  const packsDir = join(dir, "packs"), gamesDb = join(dir, "games.db");

  // 1. Create retries once on broken plot ref, plays + undoes, revises, and translates to bilingual checkPack.
  const created = await authorCreateWorld({
    packsDir, gamesFile: gamesDb, prompt: "Salt flat lighthouse", gameplay: "chronicle", language: "en",
    modelPlugin: mockModel([
      [{ name: "world_draft", input: { slug: "salt-tower", title: "Salt Tower", summary: "Beacon.", worldPrompt: "# Salt Tower\n\nWind.", settings: { "official.plot": { points: [{ id: "p1", quest: "Climb", goal: "Top", when: "Climb.", after: ["missing-id"] }] } } } }],
      [{ name: "world_draft", input: { slug: "salt-tower", title: "Salt Tower", summary: "Beacon.", worldPrompt: "# Salt Tower\n\nWind.", settings: { "official.lore": { entries: [{ id: "keeper", name: "Maren", text: "Guards lens." }] }, "official.plot": { points: [{ id: "p1", quest: "Climb", goal: "Top", when: "Reach top." }] } } } }],
    ]),
  });
  assert.ok(created.id === "salt-tower" && isEditableWorldPack(created.folder, packsDir));
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), created.folder, gamesDb)).problems, []);

  const prog = await createProgram({ games: gamesDb, packs: packsDir, models: join(dir, "none.json") });
  clean.add(() => prog.close());
  const game = await prog.kernel.create({ id: "play-salt", ...(await loadWorld(created.folder, "en", [], prog.packs)).start });
  await game.resume();
  assert.ok((await game.call("main@1/respond", { text: "Inspect lens" })).ok && (await game.call("kernel@1/undo", null)).ok);

  await authorReviseWorld({ packsDir, gamesFile: gamesDb, slug: "salt-tower", request: "Add vault", modelPlugin: mockModel([[{ name: "world_pack", input: { summary: { en: "Hiding a sunken vault." }, files: { "world.en.md": "# Salt Tower\n\nSunken vault.\n" } } }]]) });
  await authorTranslateWorld({
    packsDir, gamesFile: gamesDb, slug: "salt-tower", targetLanguage: "zh",
    modelPlugin: mockModel([[{ name: "world_translation", input: { title: "\u76d0\u5854", summary: "\u7834\u8d25\u706f\u5854\u3002", files: { "world.zh.md": "# \u76d0\u5854\n\n\u6c89\u6ca1\u5bc6\u5ba4\u3002\n", "lore-entries.zh.json": JSON.stringify([{ id: "keeper", name: "\u739b\u4f26", text: "\u770b\u5b88\u900f\u955c\u3002" }]), "plot-points.zh.json": JSON.stringify([{ id: "p1", quest: "\u767b\u5854", goal: "\u62b5\u8fbe\u706f\u5ba4", when: "\u5230\u8fbe\u706f\u5ba4\u3002" }]) } } }]]),
  });
  const checked = await checkPack(findPacks({ packs: packsDir }), created.folder, gamesDb);
  assert.deepEqual([checked.problems, checked.games.map((g) => g.id).sort()], [[], ["salt-tower-en", "salt-tower-zh"]]);

  // 2. Regional zh-CN create/translate, rogue source-overwrite refusal, partial revise merge, unreferenced draft preservation, zh-Hans pick, and point-buy first plugin.
  const zhCreated = await authorCreateWorld({ packsDir, gamesFile: gamesDb, slug: "mist-cn", language: "zh-CN", prompt: "\u96fe\u4e2d\u6e2f\u53e3\u7684\u706f\u5854" });
  assert.deepEqual(Object.keys(readWorldPackData(packsDir, "mist-cn").manifest.title), ["zh-CN"]);
  assert.ok(String((await loadWorld(zhCreated.folder, "en")).start.settings["official.narrator"]?.world ?? "").includes("\u96fe\u4e2d\u6e2f\u53e3"));

  const enWorld = await authorCreateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", language: "en", prompt: "Cliffside beacon" });
  const origEnMd = await readFile(join(enWorld.folder, "world.en.md"), "utf8");
  const rogueTr = mockModel([
    [{ name: "world_translation", input: { title: "\u706f\u5854", files: { "world.zh-CN.md": "# \u706f\u5854\n", "world.en.md": "BAD" } } }],
    [{ name: "world_translation", input: { title: "\u706f\u5854", files: { "world.zh-CN.md": "# \u706f\u5854\n", "world.en.md": "BAD2" } } }],
  ]);
  await assert.rejects(authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", targetLanguage: "zh-CN", modelPlugin: rogueTr }), { code: "invalid_input" });
  assert.equal(await readFile(join(enWorld.folder, "world.en.md"), "utf8"), origEnMd);
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", targetLanguage: "zh-CN" });
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", sourceLanguage: "en", targetLanguage: "zh-CN" });
  assert.deepEqual(Object.keys(readWorldPackData(packsDir, "beacon-en").manifest.title).sort(), ["en", "zh-CN"]);
  await authorReviseWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", request: "Shorter", modelPlugin: mockModel([[{ name: "world_pack", input: { settings: { "official.narrator": { length: "short" } } } }]]) });
  assert.deepEqual(readWorldPackData(packsDir, "beacon-en").manifest.settings["official.narrator"]?.world, { file: { en: "world.en.md", "zh-CN": "world.zh-CN.md" } });

  // Unreferenced world.ja.md preserved; zh-CN translates from zh-Hans (not en); single-file inline settings translate cleanly.
  const draftDir = join(packsDir, "draft-pack");
  await mkdir(draftDir, { recursive: true });
  await writeFile(join(draftDir, "world.en.md"), "# Draft\n"); await writeFile(join(draftDir, "world.ja.md"), "KEEP_JA\n");
  await writeFile(join(draftDir, "world.json"), JSON.stringify({ title: { en: "Draft" }, summary: { en: "D" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: { file: { en: "world.en.md" } }, perspective: "first" } } }));
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "draft-pack", sourceLanguage: "en", targetLanguage: "ja" });
  assert.equal(await readFile(join(draftDir, "world.ja.md"), "utf8"), "KEEP_JA\n");
  assert.equal(readWorldPackData(packsDir, "draft-pack").manifest.settings["official.narrator"]?.perspective, "first");

  const hansDir = join(packsDir, "hans-pack");
  await mkdir(hansDir, { recursive: true });
  await writeFile(join(hansDir, "world.en.md"), "ENGLISH_ONLY\n"); await writeFile(join(hansDir, "world.zh-hans.md"), "\u7b80\u4f53\u4e2d\u6587\u6e90\u6587\n");
  await writeFile(join(hansDir, "world.json"), JSON.stringify({ title: { "zh-CN": "\u7b80\u4f53\u6e2f\u53e3", en: "Hans" }, summary: { "zh-CN": "\u7b80\u4ecb", en: "En" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: { file: { "zh-Hans": "world.zh-hans.md", en: "world.en.md" } } } } }));
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "hans-pack", sourceLanguage: "zh-CN", targetLanguage: "ja" });
  const hansAfter = readWorldPackData(packsDir, "hans-pack");
  const jaFile = (hansAfter.manifest.settings["official.narrator"]?.world as { file: Record<string, string> }).file.ja!;
  assert.match(hansAfter.files[jaFile]!, /\u7b80\u4f53\u4e2d\u6587\u6e90\u6587/);
  assert.doesNotMatch(hansAfter.files[jaFile]!, /ENGLISH_ONLY/);

  // Point-buy RPG sets first: official.character & allows allocate; checkPack validates checks.harder & checks.costs value/stage refs.
  const rpg = await authorCreateWorld({
    packsDir, gamesFile: gamesDb, prompt: "Dungeon", gameplay: "tabletop-rpg", language: "en",
    modelPlugin: mockModel([[{ name: "world_draft", input: { slug: "point-buy-rpg", title: "Iron Guild", summary: "Delve.", worldPrompt: "# Iron\n", settings: { "official.character": { attributes: [{ id: "str", name: "Str", base: 10, min: 8, max: 15 }, { id: "wit", name: "Wit", base: 10, min: 8, max: 15 }], pointBuy: { budget: 2 } }, "official.sheet": { values: [{ id: "hp", name: "HP", rule: "H", start: 10, min: 0, max: 10, health: true }] }, "official.items": { start: [] }, "official.checks": { kinds: [{ id: "force", about: "Strength" }] }, "official.combat": { foes: [] }, "official.lore": { entries: [] } } } }]]),
  });
  assert.equal(readWorldPackData(packsDir, "point-buy-rpg").manifest.first, "official.character");
  const pbGame = await prog.kernel.create({ id: "pb", ...(await loadWorld(rpg.folder, "en", [], prog.packs)).start });
  await pbGame.resume();
  assert.equal((await pbGame.call("character@1/allocate", { scores: { str: 12, wit: 10 } })).ok, true);

  const badChecks = join(packsDir, "bad-checks");
  await mkdir(badChecks, { recursive: true });
  await writeFile(join(badChecks, "world.json"), JSON.stringify({
    title: { en: "Bad Checks" }, summary: { en: "Bad." }, main: "official.narrator", plugins: ["official.narrator", "official.sheet", "official.checks"],
    settings: {
      "official.narrator": { world: "Room." },
      "official.sheet": { values: [{ id: "heat", name: "Heat", rule: "A", start: 0, min: 0, max: 6 }, { id: "mood", name: "Mood", rule: "M", start: 0, stages: ["calm", "tense"] }] },
      "official.checks": {
        harder: [{ id: "h1", if: { missing_val: { min: 1 } }, reason: "M" }, { id: "h2", if: { mood: ["unknown_stage"] }, reason: "B" }],
        costs: [{ id: "c1", text: "G", value: "no_such_value", by: 1 }, { id: "c2", text: "S", value: "mood", to: "furious" }, { id: "c3", text: "N", value: "mood", by: 1 }],
      },
    },
  }));
  const { problems } = await checkPack(findPacks({ packs: packsDir }), badChecks);
  for (const needle of ["checks.harder.h1.if.missing_val: unknown value", "checks.harder.h2.if.mood: unknown stage unknown_stage", "checks.costs.c1.value: unknown value no_such_value", "checks.costs.c2.value: unknown stage furious", "checks.costs.c3.value: wrong kind of value"]) {
    assert.ok(problems.some((p) => p.includes(needle)), needle);
  }
});

test("security & atomicity: code/traversal/built-in/symlink refusals, static asset retention, .prev recovery, and conflict/code-swap guards", async (t) => {
  const dir = await tempDir(t, "covel-g2-sec-");
  const packsDir = join(dir, "packs"), gamesDb = join(dir, "games.db");
  await mkdir(packsDir, { recursive: true });

  const created = await authorCreateWorld({ packsDir, gamesFile: gamesDb, prompt: "Bell foundry", slug: "bell-foundry", language: "en" });
  const beforeMd = await readFile(join(created.folder, "world.en.md"), "utf8");
  await writeFile(join(created.folder, "voice.ogg"), Buffer.from("OggS-audio"));
  await writeFile(join(created.folder, "serif.woff2"), Buffer.from("wOF2-font"));
  assert.equal(isEditableWorldPack(created.folder, packsDir), true);

  // Code file, bad draft, traversal, built-in, untrusted plugin (path-free), unsupported binary, symlink refusals.
  await assert.rejects(authorReviseWorld({ packsDir, slug: "bell-foundry", request: "Add code", modelPlugin: mockModel([[{ name: "world_pack", input: { files: { "index.ts": "1" } } }]]) }), { code: "invalid_input" });
  assert.equal(await readFile(join(created.folder, "world.en.md"), "utf8"), beforeMd);
  await assert.rejects(authorCreateWorld({ packsDir, prompt: "Bad", gameplay: "chronicle", modelPlugin: mockModel([[{ name: "world_draft", input: { slug: "broken", title: "B", summary: "B", worldPrompt: "Hi", settings: { "official.plot": { points: [{ id: "x", after: ["nope"] }] } } } }]]) }), { code: "invalid_input" });
  assert.equal(existsSync(join(packsDir, "broken")), false);

  const valid = readWorldPackData(packsDir, "bell-foundry");
  await assert.rejects(saveWorldPackData(packsDir, "../escape", valid, { mode: "create" }), { code: "invalid_input" });
  await assert.rejects(saveWorldPackData(packsDir, "mistport", valid, { mode: "create" }), { code: "not_allowed" });
  await assert.rejects(saveWorldPackData(packsDir, "MISTPORT", valid, { mode: "create" }), { code: "not_allowed" });
  await assert.rejects(saveWorldPackData(packsDir, "code-pack", { ...valid, files: { ...valid.files, "hack.js": "1" } }, { mode: "create" }), /ZodError|Only pure-data/);

  await mkdir(join(packsDir, "rogue"), { recursive: true });
  await writeFile(join(packsDir, "rogue", "plugin.json"), JSON.stringify({ id: "ann.rogue", title: { en: "R" }, summary: { en: "R" } }));
  await writeFile(join(packsDir, "rogue", "index.ts"), 'import { definePlugin } from "#kernel"; export default definePlugin({ id: "ann.rogue" });');
  await assert.rejects(saveWorldPackData(packsDir, "uses-rogue", { ...valid, manifest: { ...valid.manifest, plugins: [...valid.manifest.plugins, "ann.rogue"] } }, { mode: "create", gamesFile: gamesDb }), (e: Error) => !e.message.includes(dir) && /not trusted/.test(e.message));
  await symlink(created.folder, join(packsDir, "link-pack"));
  assert.equal(isEditableWorldPack(join(packsDir, "link-pack"), packsDir), false);
  assert.throws(() => readWorldPackData(packsDir, "link-pack"), { code: "not_allowed" });

  await writeFile(join(created.folder, "notes.bin"), Buffer.from([1, 2, 3]));
  assert.equal(isEditableWorldPack(created.folder, packsDir), false);
  await rm(join(created.folder, "notes.bin"));

  // Audio & font assets survive revise; concurrent save returns conflict; double rename keeps .prev backup; code-pack swap refused.
  await authorReviseWorld({ packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Add watchman" });
  assert.deepEqual([(await readFile(join(created.folder, "voice.ogg"))).toString(), (await readFile(join(created.folder, "serif.woff2"))).toString()], ["OggS-audio", "wOF2-font"]);

  await assert.rejects(authorReviseWorld({
    packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Rename", modelPlugin: mockModel([[{ name: "world_pack", input: { title: { en: "Stale" } } }]]),
    commitWrap: async (fn) => {
      const ed = await readWorldEditorState(packsDir, "bell-foundry", "en", gamesDb);
      await saveWorldEditorData(packsDir, "bell-foundry", { version: ed.version, language: ed.language, title: "Newer Saved Title", summary: ed.summary, main: ed.main, plugins: ed.plugins, settings: ed.settings }, { gamesFile: gamesDb });
      return fn();
    },
  }), { code: "conflict" });
  assert.equal(readWorldPackData(packsDir, "bell-foundry").manifest.title.en, "Newer Saved Title");

  let step = 0, backupPath = "";
  await assert.rejects(authorReviseWorld({
    packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Add clocktower",
    hooks: { rename: ((f: Parameters<typeof renameSync>[0], to: Parameters<typeof renameSync>[1]) => { if (++step === 1) { backupPath = String(to); return renameSync(f, to); } throw Object.assign(new Error("EIO"), { code: "EIO" }); }) as typeof renameSync },
  }), (e: { code?: string; message?: string }) => e.code === "unavailable" && Boolean(e.message?.includes(".prev")));
  assert.ok(backupPath.endsWith(".prev") && existsSync(join(backupPath, "voice.ogg")));
  renameSync(backupPath, created.folder);

  await assert.rejects(authorReviseWorld({
    packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Tweak",
    commitWrap: async (fn) => {
      await rm(created.folder, { recursive: true, force: true }); await mkdir(created.folder, { recursive: true });
      await writeFile(join(created.folder, "plugin.json"), JSON.stringify({ id: "ann.swapped", title: { en: "S" }, summary: { en: "S" } }));
      await writeFile(join(created.folder, "index.ts"), "export default {};\n");
      return fn();
    },
  }), { code: "conflict" });
  assert.equal(existsSync(join(created.folder, "index.ts")), true);
});

test("CLI create/revise/translate and Web /worlds/author API enforce auth, CSRF, publicMode refusal, and reload cleanly", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-g2-web-");
  const packsDir = join(dir, "packs"), gamesDb = join(dir, "games.db"), modelsPath = join(dir, "none.json");
  await mkdir(packsDir, { recursive: true });

  const cli = (args: string[]) => runCli(["cli/pack.ts", "--packs", packsDir, "--games", gamesDb, "--models", modelsPath, ...args]);
  assert.equal((await cli(["create", "Glass observatory on a frozen lake", "--id", "glass-lake", "--language", "en", "--gameplay", "story"])).status, 0);
  assert.equal((await cli(["revise", "glass-lake", "Add brass telescope"])).status, 0);
  assert.equal((await cli(["translate", "glass-lake", "zh"])).status, 0);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), join(packsDir, "glass-lake"), gamesDb)).problems, []);

  const prog = await createProgram({ games: gamesDb, packs: packsDir, models: modelsPath });
  clean.add(() => prog.close());
  const web = await startWeb(clean, { ...prog, password: "secret" });
  const auth = { authorization: `Basic ${Buffer.from("user:secret").toString("base64")}` };

  assert.equal((await web.post("/worlds/author/create", { prompt: "x" })).status, 401);
  assert.equal((await web.post("/worlds/author/create", { prompt: "x" }, { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
  const start = (await web.get<Start>("/start?language=en", auth)).body;
  assert.deepEqual([start.canAuthorWorlds, start.worlds.find((w) => w.id === "mistport")?.editable, start.worlds.find((w) => w.id === "glass-lake")?.editable], [true, undefined, true]);
  assert.equal((await web.post("/worlds/author/revise", { slug: "mistport", request: "edit" }, auth)).status, 403);

  const cRes = await web.post("/worlds/author/create?language=en", { prompt: "Clockwork train", slug: "red-sand", language: "en", gameplay: "chronicle" }, auth);
  assert.equal(cRes.status === 200 && cRes.body.id === "red-sand" && cRes.body.worlds.find((w: { id: string }) => w.id === "red-sand")?.editable === true, true);
  assert.equal((await web.post("/worlds/author/revise?language=en", { slug: "red-sand", request: "Add navigator" }, auth)).status, 200);
  assert.equal((await web.post("/worlds/author/translate?language=zh", { slug: "red-sand", targetLanguage: "zh" }, auth)).status, 200);
  assert.equal((await web.post("/games", { world: "red-sand", language: "zh" }, auth)).status, 200);

  const visitors = await createPublicVisitors({});
  clean.add(() => visitors.disposeAll());
  const pub = await startWeb(clean, { public: visitors });
  assert.deepEqual([
    (await pub.get<Start>("/start?language=en")).body.canAuthorWorlds,
    (await pub.post("/worlds/author/create", { prompt: "x" })).status,
    (await pub.post("/studio", { mode: "blank" })).status,
  ], [undefined, 403, 403]);

  // 3. Isolated Pack Studio kernel: 5-tool Agent, live preview + relations graph, code-write refusal, undo, built-in clone asset rewrite, playtest, and explicit host Save.
  const studioPacks = join(dir, "studio-packs");
  await mkdir(studioPacks, { recursive: true });
  const studioModel = mockModel([
    [{ name: "read_guide", input: { topic: "world.skill" } }, { name: "inspect_schema", input: { id: "official.relations" } }, { name: "list_files", input: {} }],
    [{
      name: "edit_files",
      input: {
        changes: [
          { path: "evil.ts", content: "export default 1;" },
        ],
      },
    }],
    [{
      name: "edit_files",
      input: {
        changes: [
          {
            path: "world.json",
            content: JSON.stringify({
              title: { en: "Harbor Spy" },
              summary: { en: "Espionage along misty docks." },
              main: "official.narrator",
              plugins: ["official.narrator", "official.relations", "official.sheet", "official.guide"],
              settings: {
                "official.narrator": { world: { file: { en: "world.en.md" } } },
                "official.relations": {
                  entities: [{ id: "lin", name: "Agent Lin", kind: "person" }, { id: "bureau", name: "Port Bureau", kind: "faction" }],
                  relations: [{ from: "lin", to: "bureau", label: "Handler", attitude: "ally", mutual: true }],
                },
                "official.sheet": { values: [{ id: "cover", name: "Cover", rule: "Drops when spotted.", start: 10, min: 0, max: 10 }] },
              },
            }, null, 2),
          },
          { path: "world.en.md", content: "# Harbor Spy\n\nRain rattles the dispatch room.\n" },
        ],
        nextIdeas: ["Add a rival syndicate faction"],
      },
    }],
    [],
  ], 'Updated Harbor Spy.\n<\uFF5CDSML\uFF5Ccalls><\uFF5CDSML\uFF5Cinvoke name="read_file">{}</\uFF5CDSML\uFF5Cinvoke></\uFF5CDSML\uFF5Ccalls>');
  const mgr = await createStudioManager({ packsDir: studioPacks, gamesPath: join(dir, "studio-anchor.db"), modelPlugin: studioModel });
  clean.add(() => mgr.close());
  const blank = await mgr.createSession({ mode: "blank", slug: "harbor-spy", language: "en" });
  const sGame = await mgr.openSession(blank.id);
  await sGame.resume();
  const previews: string[] = [];
  const unsub = sGame.subscribe((ev) => { if (ev.type === "preview") previews.push(ev.text); });
  assert.equal(existsSync(join(studioPacks, "harbor-spy")), false, "Studio draft must NOT write to packs/ before explicit Save");
  assert.equal((await sGame.call("main@1/respond", { text: "Add Port Bureau and Cover meter" })).ok, true);
  unsub();
  assert.ok(previews.length >= 3 && previews.every((p) => p.startsWith("- ") && p.endsWith("\n")), "Studio tool previews must emit newline-separated bullets");
  const lastShows = sGame.steps().at(-1)!.shows.map((sh) => sGame.render(sh, "en"));
  const replyText = lastShows.find((b): b is { type: "text"; text: string } => b.type === "text")?.text ?? "";
  assert.equal(replyText, "Updated Harbor Spy.", "Raw DSML tool markup must be stripped cleanly from final Studio reply");
  assert.ok(lastShows.some((b) => b.type === "card" && b.title === "Tool activity"), "Tool activity summary card must be emitted");
  const relRes = await sGame.call("relations@1/list", null);
  assert.equal(relRes.ok, true);
  assert.equal((relRes.ok ? (relRes.value as { nodes: unknown[] }).nodes.length : 0), 2);
  const prevRes = await sGame.call("studio@1/preview", null);
  assert.equal(prevRes.ok && (prevRes.value as { panel: { plugin: string }[] }).panel.some((p) => p.plugin === "official.relations"), true);
  const ptRes = await sGame.call("studio@1/playtest", {});
  assert.equal(ptRes.ok && (ptRes.value as { ok: boolean }).ok, true);
  assert.equal(existsSync(join(studioPacks, "harbor-spy")), false, "Playtest must not write to packs/");
  const saved = await mgr.saveSession(blank.id);
  assert.equal(saved.id, "harbor-spy");
  assert.equal(existsSync(join(studioPacks, "harbor-spy", "world.json")), true);
  assert.equal(existsSync(join(studioPacks, "harbor-spy", "evil.ts")), false);
  // Undo rolls back draft state cleanly without mutating the already-saved pack on disk.
  assert.equal((await sGame.call("kernel@1/undo", null)).ok, true);
  assert.equal((await sGame.call("kernel@1/undo", null)).ok, true);
  assert.equal(existsSync(join(studioPacks, "harbor-spy", "world.json")), true);

  // Clone built-in mistport: rewrites in-pack asset refs to new slug & copies static binary assets cleanly on Save.
  const cloned = await mgr.createSession({ mode: "clone", sourceSlug: "mistport", slug: "mistport-remix", language: "en" });
  const savedClone = await mgr.saveSession(cloned.id);
  assert.equal(savedClone.id, "mistport-remix");
  const cloneWorld = await readFile(join(studioPacks, "mistport-remix", "world.json"), "utf8");
  assert.match(cloneWorld, /mistport-remix\/harbor-fog\.ogg/);
  assert.equal(existsSync(join(studioPacks, "mistport-remix", "harbor-fog.ogg")), true);
  assert.deepEqual((await checkPack(findPacks({ packs: studioPacks }), join(studioPacks, "mistport-remix"))).problems, []);

  // Web /studio endpoints honor auth and save cleanly to packsDir.
  const wCreate = await web.post("/studio?language=en", { mode: "blank", slug: "web-studio-demo", language: "en" }, auth);
  assert.equal(wCreate.status, 201);
  const wCall = await web.post(`/studio/${encodeURIComponent(wCreate.body.id)}/call`, { name: "main@1/respond", input: { text: "Add harbor fog note" }, request: "st-1" }, auth);
  assert.equal(wCall.status === 200 && wCall.body.ok === true, true);
  const wSave = await web.post(`/studio/${encodeURIComponent(wCreate.body.id)}/save?language=en`, {}, auth);
  assert.equal(wSave.status === 200 && wSave.body.id === "web-studio-demo", true);
  assert.equal((await web.post(`/studio/${encodeURIComponent(wCreate.body.id)}/remove`, null, auth)).status, 200);

  // 4. Stage 2 — Theme Studio: escape-defeating CSS validator, sandboxed preview route CSP/Safe Mode, clone & Save.
  for (const badCss of [
    "body { color: red !important; }",
    "body { color: red !\\69 mportant; }",
    "body { color: red !/*hide*/important; }",
    "@import 'https://evil.test/x.css';",
    "@\\69 mport url(x.css);",
    "body { background: url(https://evil.test/x.png); }",
    'body { background: url("\\68 ttps://evil.test/x.png"); }',
    "body { background: url(data:image/svg+xml,<svg/>); }",
    "body { background: url(//evil.test/x.png); }",
    'body { background: image-set("https://evil.test/x.png" 1x); }',
    "body { width: expr\\65 ssion(1); }",
    "body { -moz-binding: none; }",
    "body { content: '</style><script>alert(1)</script>'; }",
    "body { color: red; /* unclosed",
    "body { background: url('missing.webp'); }",
    "body { color: red; }\\",
    "body { \\\n color: red; }",
  ]) {
    assert.ok(validateThemeCss(badCss, new Set(["bg.webp"])).length > 0, `CSS validator must reject: ${badCss}`);
  }
  assert.deepEqual(validateThemeCss(':root { --accent: #5ab4f5; } body { background: url("bg.webp"); }', new Set(["bg.webp"])), []);

  const tCreate = await web.post("/studio?language=en", { kind: "theme", mode: "clone", sourceSlug: "breeze-stage", slug: "harbor-ink", language: "en" }, auth);
  assert.equal(tCreate.status, 201);
  const tPreview = await fetch(`${web.base}/studio/${encodeURIComponent(tCreate.body.id)}/theme-preview?language=zh&mode=light&s=${encodeURIComponent(JSON.stringify({ glassBlur: 10 }))}`, { headers: auth });
  assert.equal(tPreview.status, 200);
  const tCsp = tPreview.headers.get("content-security-policy") ?? "";
  assert.match(tCsp, /default-src 'none'/);
  assert.match(tCsp, /style-src 'nonce-[A-Za-z0-9_-]+'/);
  assert.match(tCsp, /frame-ancestors 'self'/);
  const tHtml = await tPreview.text();
  assert.match(tHtml, /lang="zh"/);
  assert.match(tHtml, /data-mode="light"/);
  assert.doesNotMatch(tHtml, /<script/i);
  assert.ok(tHtml.indexOf("--theme-blur: 10px;") > tHtml.indexOf("--theme-blur: 18px;"), "themeSettings cssVar override style must appear after draft theme.css");
  const tSafe = await fetch(`${web.base}/studio/${encodeURIComponent(tCreate.body.id)}/theme-preview?safe=1`, { headers: auth });
  const tSafeHtml = await tSafe.text();
  assert.match(tSafeHtml, /data-safe-mode="1"/);
  assert.doesNotMatch(tSafeHtml, /--theme-blur: 18px;/);
  const tSave = await web.post(`/studio/${encodeURIComponent(tCreate.body.id)}/save?language=en`, {}, auth);
  assert.equal(tSave.status === 200 && tSave.body.id === "harbor-ink" && tSave.body.kind === "theme", true);
  assert.equal(existsSync(join(packsDir, "harbor-ink", "theme.css")), true);
  // Consecutive blank creations reserve distinct slugs across unsaved drafts; backup survives double-rename failure; invalid remove fails safely.
  const b1 = await web.post("/studio?language=en", { kind: "theme", mode: "blank", language: "en" }, auth);
  const b2 = await web.post("/studio?language=en", { kind: "theme", mode: "blank", language: "en" }, auth);
  assert.notEqual(b1.body.slug, b2.body.slug, "consecutive unsaved blank drafts must allocate distinct target slugs");
  assert.equal((await web.post("/studio/..%2Foutside/remove", null, auth)).status, 404);
  assert.equal((await web.post("/studio/nonexistent-draft/remove", null, auth)).status, 404);
  let renameCount = 0;
  let backupErr = "";
  try {
    await saveThemeDraft(
      packsDir,
      "harbor-ink",
      join(packsDir, "harbor-ink"),
      new Map([["theme.json", await readFile(join(packsDir, "harbor-ink", "theme.json"), "utf8")], ["theme.css", ":root { --accent: #ffffff; }\n"]]),
      new Set(),
      {
        mode: "update",
        gamesFile: gamesDb,
        expectedVersion: packFolderVersion(packsDir, "harbor-ink"),
        hooks: { rename: (a, b) => { if (++renameCount >= 2) throw new Error("disk full"); renameSync(a, b); } },
      },
    );
  } catch (err) { backupErr = err instanceof Error ? err.message : String(err); }
  const backupMatch = /preserved at (.+)$/.exec(backupErr);
  assert.ok(backupMatch && existsSync(backupMatch[1]!), "double-rename failure must preserve .prev backup directory");
  renameSync(backupMatch![1]!, join(packsDir, "harbor-ink"));

  // 5. Stage 3 — Plugin Studio: static analyzer (zero auto-exec), digest-bound QuickJS dry-run, Save without trusted.json.
  assert.ok(validatePluginDraftStatic(new Map([
    ["plugin.json", JSON.stringify({ id: "custom.bad", uses: [], title: { en: "Bad" }, summary: { en: "Bad" } })],
    ["index.ts", 'import fs from "node:fs"; export default {};'],
  ])).problems.some((p) => /not allowed in QuickJS/.test(p)));
  assert.ok(validatePluginDraftStatic(new Map([
    ["plugin.json", JSON.stringify({ id: "official.fake", uses: [], title: { en: "Fake" }, summary: { en: "Fake" } })],
    ["index.ts", "export default {};"],
  ])).problems.some((p) => /official\./.test(p)));
  assert.ok(validatePluginDraftStatic(new Map([
    ["plugin.json", JSON.stringify({ id: "custom.nodedef", uses: [], title: { en: "NoDef" }, summary: { en: "NoDef" } })],
    ["index.ts", "// export default {}\nexport const x = 1;"],
  ])).problems.some((p) => /default export/.test(p)));

  const pCreate = await web.post("/studio?language=en", { kind: "plugin", mode: "blank", slug: "studio-counter", language: "en" }, auth);
  assert.equal(pCreate.status, 201);
  const pStatus = await web.post(`/studio/${encodeURIComponent(pCreate.body.id)}/call`, { name: "studio@1/status", input: null, request: "ps-1" }, auth);
  assert.equal(pStatus.status === 200 && pStatus.body.ok === true, true);
  const pDigest = pStatus.body.value.digest as string;
  assert.match(pDigest, /^[a-f0-9]{64}$/);
  // Wrong digest is strictly rejected (TOCTOU guard).
  const badDry = await web.post(`/studio/${encodeURIComponent(pCreate.body.id)}/call`, { name: "studio@1/dryRun", input: { confirmDigest: "0".repeat(64) }, request: "ps-2" }, auth);
  assert.equal(badDry.body.ok, false);
  // Confirmed digest runs cleanly in isolated QuickJS without touching trusted.json.
  const okDry = await web.post(`/studio/${encodeURIComponent(pCreate.body.id)}/call`, { name: "studio@1/dryRun", input: { confirmDigest: pDigest }, request: "ps-3" }, auth);
  assert.equal(okDry.status === 200 && okDry.body.ok === true && okDry.body.value.ok === true, true);
  assert.equal(existsSync(join(dir, "trusted.json")), false, "Dry-run must NEVER write trusted.json");
  // Save writes packs/studio-counter/ WITHOUT granting execution consent, and Permissions shows matching digest as untrusted.
  const pSave = await web.post(`/studio/${encodeURIComponent(pCreate.body.id)}/save?language=en`, {}, auth);
  assert.equal(pSave.status === 200 && pSave.body.id === "studio-counter" && pSave.body.needsConsent === true, true);
  assert.equal(existsSync(join(dir, "trusted.json")), false, "Plugin Save must NEVER auto-grant consent in trusted.json");
  assert.equal(snapshot(join(packsDir, "studio-counter")).digest, pDigest, "Studio static digest must match disk snapshot() bit-for-bit");
  // Lossless editability guard: adding an unbacked file (e.g. README.md) disqualifies Studio editing so files can never be silently dropped.
  assert.equal(isEditablePluginPack(join(packsDir, "studio-counter"), packsDir), true);
  await writeFile(join(packsDir, "studio-counter", "README.md"), "extra doc");
  assert.equal(isEditablePluginPack(join(packsDir, "studio-counter"), packsDir), false);
  await rm(join(packsDir, "studio-counter", "README.md"));
  const permsAfter = await web.get("/permissions?language=en", auth);
  const permEntry = (permsAfter.body.permissions as { id: string; status: string; digest?: string; editable?: boolean }[]).find((p) => p.id === "custom.studio-counter");
  assert.equal(permEntry?.status, "untrusted");
  assert.equal(permEntry?.digest, pDigest);
  assert.equal(permEntry?.editable, true);
});
