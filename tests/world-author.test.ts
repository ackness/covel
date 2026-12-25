import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { definePlugin, type Json } from "#kernel";
import { model } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
import { findPacks } from "../cli/packs.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import { authorCreateWorld, authorReviseWorld, authorTranslateWorld, isEditableWorldPack, readWorldEditorState, readWorldPackData, saveWorldEditorData, saveWorldPackData } from "../cli/world-author.ts";
import type { Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

function mockModel(replies: ({ name: string; input: Json }[])[]) {
  let i = 0;
  return definePlugin({ id: "official.mock-model", scope: "host" }).provide(model, {
    async text() {
      const toolCalls = replies[Math.min(i++, replies.length - 1)] ?? [];
      return { model: "mock", text: "", toolCalls, usage: { input: 10, cached: 0, output: 10 } };
    },
  });
}

test("create, revise and translate with mock model@1 pass checkPack, retry once on invalid draft, and play cleanly", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-g2-"));
  clean.dir(dir);
  const packsDir = join(dir, "packs");
  const gamesDb = join(dir, "games.db");

  // 1. Create: first attempt returns invalid plot reference -> checkPack fails -> second attempt succeeds!
  const createModel = mockModel([
    [{
      name: "world_draft",
      input: {
        slug: "salt-tower",
        title: "Salt Tower",
        summary: "A crumbling beacon on salt flats.",
        worldPrompt: "# Salt Tower\n\nWind howls over the flats.",
        settings: {
          "official.plot": { points: [{ id: "p1", quest: "Climb", goal: "Reach top", when: "You climb.", after: ["missing-id"] }] },
        },
      },
    }],
    [{
      name: "world_draft",
      input: {
        slug: "salt-tower",
        title: "Salt Tower",
        summary: "A crumbling beacon on salt flats.",
        worldPrompt: "# Salt Tower\n\nWind howls over the flats.",
        settings: {
          "official.lore": { entries: [{ id: "keeper", name: "Maren", text: "Guards the salt lens." }] },
          "official.plot": { points: [{ id: "p1", quest: "Climb", goal: "Reach the lantern room", when: "The player reaches the lantern room." }] },
        },
      },
    }],
  ]);

  const created = await authorCreateWorld({
    packsDir, gamesFile: gamesDb, prompt: "A salt flat lighthouse mystery",
    gameplay: "chronicle", language: "en", modelPlugin: createModel,
  });
  assert.equal(created.id, "salt-tower");
  assert.ok(isEditableWorldPack(created.folder, packsDir));
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), created.folder, gamesDb)).problems, []);

  // Play a real turn + undo in the newly authored world!
  const prog = await createProgram({ games: gamesDb, packs: packsDir, models: join(dir, "none.json") });
  clean.add(() => prog.close());
  const { start } = await loadWorld(created.folder, "en", [], prog.packs);
  const game = await prog.kernel.create({ id: "play-salt", ...start });
  await game.resume();
  assert.ok((await game.call("main@1/respond", { text: "Inspect the salt lens" })).ok);
  assert.ok((await game.call("kernel@1/undo", null)).ok);

  // 2. Revise with mock model updates lore + prompt atomically and passes checkPack.
  const reviseModel = mockModel([
    [{
      name: "world_pack",
      input: {
        summary: { en: "A crumbling beacon hiding a sunken vault." },
        files: { "world.en.md": "# Salt Tower\n\nWind howls over the flats. Beneath lies a sunken vault.\n" },
      },
    }],
  ]);
  await authorReviseWorld({ packsDir, gamesFile: gamesDb, slug: "salt-tower", request: "Add a sunken vault", modelPlugin: reviseModel });
  const revised = readWorldPackData(packsDir, "salt-tower");
  assert.match(revised.files["world.en.md"]!, /sunken vault/);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), created.folder, gamesDb)).problems, []);

  // 3. Translate to Chinese preserves IDs/structure and passes full bilingual checkPack.
  const translateModel = mockModel([
    [{
      name: "world_translation",
      input: {
        title: "盐塔",
        summary: "隐藏着沉没密室的破败灯塔。",
        files: {
          "world.zh.md": "# 盐塔\n\n寒风掠过盐滩，塔下藏着一座沉没密室。\n",
          "lore-entries.zh.json": JSON.stringify([{ id: "keeper", name: "玛伦", text: "看守盐晶透镜。" }]),
          "plot-points.zh.json": JSON.stringify([{ id: "p1", quest: "登塔", goal: "抵达灯室", when: "玩家到达灯室。" }]),
        },
      },
    }],
  ]);
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "salt-tower", targetLanguage: "zh", modelPlugin: translateModel });
  const bilingual = readWorldPackData(packsDir, "salt-tower");
  assert.equal(bilingual.manifest.title.zh, "盐塔");
  assert.ok("world.zh.md" in bilingual.files);
  const checked = await checkPack(findPacks({ packs: packsDir }), created.folder, gamesDb);
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.games.map((g) => g.id).sort(), ["salt-tower-en", "salt-tower-zh"]);
});

test("invalid drafts write nothing, existing packs stay untouched, and code/traversal/built-in overwrites are refused", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-g2-sec-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packsDir = join(dir, "packs");
  await mkdir(packsDir, { recursive: true });

  // Demo fallback creates, revises, and translates cleanly offline.
  const created = await authorCreateWorld({ packsDir, prompt: "Lantern market on floating rafts", slug: "raft-market", language: "en" });
  const beforeMd = await readFile(join(created.folder, "world.en.md"), "utf8");

  // Failed create (model always emits invalid code file or bad schema) writes NOTHING.
  const evilModel = mockModel([
    [{ name: "world_pack", input: { files: { "index.ts": "console.log('pwn')" } } }],
  ]);
  await assert.rejects(
    authorReviseWorld({ packsDir, slug: "raft-market", request: "Add code", modelPlugin: evilModel }),
    { code: "invalid_input" },
  );
  assert.equal(await readFile(join(created.folder, "world.en.md"), "utf8"), beforeMd);
  assert.equal(existsSync(join(created.folder, "index.ts")), false);

  // Failed create writes nothing to disk.
  const badCreate = mockModel([
    [{ name: "world_draft", input: { slug: "broken-pack", title: "Broken", summary: "Bad", worldPrompt: "Hi", settings: { "official.plot": { points: [{ id: "x", after: ["nope"] }] } } } }],
  ]);
  await assert.rejects(
    authorCreateWorld({ packsDir, prompt: "Broken", gameplay: "chronicle", modelPlugin: badCreate }),
    { code: "invalid_input" },
  );
  assert.equal(existsSync(join(packsDir, "broken-pack")), false);

  // Direct saveWorldPackData refuses code files, path traversal, and built-in world collisions.
  const valid = readWorldPackData(packsDir, "raft-market");
  await assert.rejects(saveWorldPackData(packsDir, "../escape", valid, { mode: "create" }), { code: "invalid_input" });
  await assert.rejects(saveWorldPackData(packsDir, "mistport", valid, { mode: "create" }), { code: "not_allowed" });
  await assert.rejects(saveWorldPackData(packsDir, "MISTPORT", valid, { mode: "create" }), { code: "not_allowed" });
  await assert.rejects(
    saveWorldPackData(packsDir, "code-pack", { ...valid, files: { ...valid.files, "hack.js": "1" } }, { mode: "create" }),
    /ZodError|Only pure-data/,
  );

  // Refuses reading/editing a pack containing plugin code or symlinks.
  const codePack = join(packsDir, "has-code");
  await mkdir(codePack, { recursive: true });
  await writeFile(join(codePack, "world.json"), JSON.stringify(valid.manifest));
  await writeFile(join(codePack, "index.ts"), "export default {};");
  assert.equal(isEditableWorldPack(codePack, packsDir), false);
  assert.throws(() => readWorldPackData(packsDir, "has-code"), { code: "not_allowed" });

  await symlink(created.folder, join(packsDir, "link-pack"));
  assert.equal(isEditableWorldPack(join(packsDir, "link-pack"), packsDir), false);
  assert.throws(() => readWorldPackData(packsDir, "link-pack"), { code: "not_allowed" });

  // Demo revise & translate succeed and pass checkPack.
  await authorReviseWorld({ packsDir, slug: "raft-market", request: "Add a night ferryman" });
  await authorTranslateWorld({ packsDir, slug: "raft-market", targetLanguage: "zh" });
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), created.folder)).problems, []);

  // Regression #1: single-language { file: "world.md" } AND inline non-localized settings (perspective, pointBuy, currency, system, scene.start) translate cleanly!
  const inlinePack = join(packsDir, "inline-world");
  await mkdir(inlinePack, { recursive: true });
  await writeFile(join(inlinePack, "world.md"), "# Inline Harbor\n\nFog rolls across the quay.\n");
  await writeFile(join(inlinePack, "world.json"), JSON.stringify({
    title: { en: "Inline Harbor" },
    summary: { en: "Harbor with inline non-localized settings." },
    main: "official.narrator",
    plugins: ["official.narrator", "official.checks", "official.character", "official.scene"],
    settings: {
      "official.narrator": { world: { file: "world.md" }, perspective: "first", length: "short" },
      "official.checks": { system: { kind: "d20", dice: "1d20", targets: { easy: 8, normal: 12, hard: 16 } } },
      "official.character": { pointBuy: { budget: 0 } },
      "official.scene": { places: [], cast: [] },
    },
  }));
  await authorTranslateWorld({ packsDir, slug: "inline-world", targetLanguage: "zh" });
  const translatedInline = readWorldPackData(packsDir, "inline-world");
  assert.deepEqual(translatedInline.manifest.settings["official.narrator"], {
    world: { file: { en: "world.md", zh: "world.zh.md" } },
    perspective: "first",
    length: "short",
  });
  assert.deepEqual(translatedInline.manifest.settings["official.checks"], {
    system: { kind: "d20", dice: "1d20", targets: { easy: 8, normal: 12, hard: 16 } },
  });
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), inlinePack)).problems, []);

  // Regression #2: untrusted plugin failure sanitizes gamesFile host path from error message.
  const rogueDir = join(packsDir, "rogue");
  await mkdir(rogueDir, { recursive: true });
  await writeFile(join(rogueDir, "plugin.json"), JSON.stringify({ id: "ann.rogue", title: { en: "Rogue" }, summary: { en: "Untrusted" } }));
  await writeFile(join(rogueDir, "index.ts"), 'import { definePlugin } from "#kernel"; export default definePlugin({ id: "ann.rogue" });');
  const gamesDb = join(dir, "secret-games.db");
  await assert.rejects(
    saveWorldPackData(packsDir, "uses-rogue", {
      ...valid,
      manifest: { ...valid.manifest, plugins: [...valid.manifest.plugins, "ann.rogue"] },
    }, { mode: "create", gamesFile: gamesDb }),
    (err: Error) => !err.message.includes(dir) && /not trusted/.test(err.message),
  );
});

test("CLI create/revise/translate and Web /worlds/author API enforce auth, CSRF, publicMode refusal, and reload cleanly", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-g2-web-"));
  clean.dir(dir);
  const packsDir = join(dir, "packs");
  const gamesDb = join(dir, "games.db");
  const modelsPath = join(dir, "none.json");
  await mkdir(packsDir, { recursive: true });

  // 1. CLI create -> revise -> translate -> check
  const cli = (args: string[]) => spawnSync(process.execPath, ["cli/pack.ts", "--packs", packsDir, "--games", gamesDb, "--models", modelsPath, ...args], { encoding: "utf8" });
  assert.equal(cli(["create", "Glass observatory on a frozen lake", "--id", "glass-lake", "--language", "en", "--gameplay", "story"]).status, 0);
  assert.equal(cli(["revise", "glass-lake", "Add a cracked brass telescope"]).status, 0);
  assert.equal(cli(["translate", "glass-lake", "zh"]).status, 0);
  assert.equal(cli(["check", join(packsDir, "glass-lake")]).status, 0);

  // 2. Private Web API with Basic Auth: create, revise, translate, reload, reject CSRF & built-in overwrite.
  const prog = await createProgram({ games: gamesDb, packs: packsDir, models: modelsPath });
  clean.add(() => prog.close());
  const server = createWeb({ ...prog, password: "secret" }).listen(0, "127.0.0.1");
  await once(server, "listening");
  clean.add(() => closeHttp(server));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const auth = `Basic ${Buffer.from("user:secret").toString("base64")}`;
  const post = (path: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: auth, ...extraHeaders }, body: JSON.stringify(body) });

  // Unauthorized & cross-site CSRF rejected.
  assert.equal((await fetch(`${base}/worlds/author/create`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "x" }) })).status, 401);
  assert.equal((await post("/worlds/author/create", { prompt: "x" }, { "sec-fetch-site": "cross-site" })).status, 403);

  const start = (await (await fetch(`${base}/start?language=en`, { headers: { authorization: auth } })).json()) as Start;
  assert.equal(start.canAuthorWorlds, true);
  assert.equal(start.worlds.find((w) => w.id === "mistport")?.editable, undefined);
  assert.equal(start.worlds.find((w) => w.id === "glass-lake")?.editable, true);

  // Built-in world overwrite rejected with 403.
  assert.equal((await post("/worlds/author/revise", { slug: "mistport", request: "edit" })).status, 403);

  // Create -> revise -> translate via HTTP API.
  const cRes = await post("/worlds/author/create?language=en", { prompt: "A clockwork train crossing red sand", slug: "red-sand", language: "en", gameplay: "chronicle" });
  assert.equal(cRes.status, 200);
  const cJson = (await cRes.json()) as { ok: true; id: string; worlds: Start["worlds"] };
  assert.equal(cJson.id, "red-sand");
  assert.equal(cJson.worlds.find((w) => w.id === "red-sand")?.editable, true);

  assert.equal((await post("/worlds/author/revise?language=en", { slug: "red-sand", request: "Add a blind navigator" })).status, 200);
  assert.equal((await post("/worlds/author/translate?language=zh", { slug: "red-sand", targetLanguage: "zh" })).status, 200);

  // Start a game in the created world via POST /games!
  const gRes = await post("/games", { world: "red-sand", language: "zh" });
  assert.equal(gRes.status, 200);

  // 3. Public mode refuses /worlds/author/* with 403 and hides canAuthorWorlds.
  const visitors = await createPublicVisitors({});
  clean.add(() => visitors.disposeAll());
  const pubServer = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(pubServer, "listening");
  clean.add(() => closeHttp(pubServer));
  const pubBase = `http://localhost:${(pubServer.address() as AddressInfo).port}`;
  const pubStart = (await (await fetch(`${pubBase}/start?language=en`)).json()) as Start;
  assert.equal(pubStart.canAuthorWorlds, undefined);
  assert.equal((await fetch(`${pubBase}/worlds/author/create`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "x" }) })).status, 403);
});

test("preserves .prev backup on double-rename failure, blocks stale drafts and code-pack swaps, and preserves static audio/font assets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-g2-r1-safe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packsDir = join(dir, "packs");
  const gamesDb = join(dir, "games.db");
  await mkdir(packsDir, { recursive: true });

  const created = await authorCreateWorld({ packsDir, gamesFile: gamesDb, prompt: "Bell foundry by the harbor", slug: "bell-foundry", language: "en" });
  const origMd = await readFile(join(created.folder, "world.en.md"), "utf8");

  // #3: Audio and font assets are preserved across updates; unsupported files mark pack non-editable.
  await writeFile(join(created.folder, "voice.ogg"), Buffer.from("OggS-audio-bytes"));
  await writeFile(join(created.folder, "serif.woff2"), Buffer.from("wOF2-font-bytes"));
  assert.equal(isEditableWorldPack(created.folder, packsDir), true);
  await authorReviseWorld({ packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Add a night watchman" });
  assert.equal((await readFile(join(created.folder, "voice.ogg"))).toString(), "OggS-audio-bytes");
  assert.equal((await readFile(join(created.folder, "serif.woff2"))).toString(), "wOF2-font-bytes");

  await writeFile(join(created.folder, "notes.bin"), Buffer.from([1, 2, 3]));
  assert.equal(isEditableWorldPack(created.folder, packsDir), false);
  assert.throws(() => readWorldPackData(packsDir, "bell-foundry"), { code: "not_allowed" });
  await rm(join(created.folder, "notes.bin"));
  assert.equal(isEditableWorldPack(created.folder, packsDir), true);

  // #2a: Concurrent save before revise commits causes revise to return conflict without clobbering newer title.
  const staleModel = mockModel([
    [{ name: "world_pack", input: { title: { en: "Stale Revise Title" } } }],
  ]);
  await assert.rejects(
    authorReviseWorld({
      packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Rename", modelPlugin: staleModel,
      commitWrap: async (fn) => {
        const ed = await readWorldEditorState(packsDir, "bell-foundry", "en", gamesDb);
        await saveWorldEditorData(packsDir, "bell-foundry", {
          version: ed.version, language: ed.language, title: "Newer Saved Title", summary: ed.summary,
          main: ed.main, plugins: ed.plugins, settings: ed.settings,
        }, { gamesFile: gamesDb });
        return fn();
      },
    }),
    { code: "conflict" },
  );
  assert.equal(readWorldPackData(packsDir, "bell-foundry").manifest.title.en, "Newer Saved Title");

  // #1: Double-rename failure keeps .prev backup alive and reports its recovery path!
  let renameStep = 0;
  let backupPath = "";
  const doubleFailRename: typeof renameSync = (from, to) => {
    renameStep++;
    if (renameStep === 1) {
      backupPath = String(to);
      return renameSync(from, to);
    }
    throw Object.assign(new Error("simulated rename failure"), { code: "EIO" });
  };
  await assert.rejects(
    authorReviseWorld({
      packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Add clocktower",
      hooks: { rename: doubleFailRename },
    }),
    (err: { code?: string; message?: string }) => err.code === "unavailable" && Boolean(err.message?.includes(".prev")),
  );
  assert.ok(backupPath.endsWith(".prev"));
  assert.equal(existsSync(join(backupPath, "world.json")), true, ".prev backup must survive double rename failure");
  assert.equal(existsSync(join(backupPath, "voice.ogg")), true);
  // Restore from backup to test #2b (code-pack swap during revise).
  renameSync(backupPath, created.folder);

  // #2b: Swapping target directory to a code pack before commit is refused, leaving the code pack intact!
  await assert.rejects(
    authorReviseWorld({
      packsDir, gamesFile: gamesDb, slug: "bell-foundry", request: "Another tweak",
      commitWrap: async (fn) => {
        await rm(created.folder, { recursive: true, force: true });
        await mkdir(created.folder, { recursive: true });
        await writeFile(join(created.folder, "plugin.json"), JSON.stringify({ id: "ann.swapped", title: { en: "Swapped" }, summary: { en: "Code" } }));
        await writeFile(join(created.folder, "index.ts"), "export default {};\n");
        return fn();
      },
    }),
    { code: "conflict" },
  );
  assert.equal(existsSync(join(created.folder, "plugin.json")), true);
  assert.equal(existsSync(join(created.folder, "index.ts")), true);
  assert.ok(origMd.length > 0);
});

test("enforces regional tags, strict translation file set, partial revise merge, zh-CN create in en UI, and point-buy first plugin", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-g2-r1-lang-"));
  clean.dir(dir);
  const packsDir = join(dir, "packs");
  const gamesDb = join(dir, "games.db");
  await mkdir(packsDir, { recursive: true });

  // #14: Creating a zh-CN world preserves regional tag and plays cleanly when loaded with UI language "en".
  const zhCreated = await authorCreateWorld({
    packsDir, gamesFile: gamesDb, slug: "mist-cn", language: "zh-CN",
    prompt: "\u96fe\u4e2d\u6e2f\u53e3\u7684\u706f\u5854\u6545\u4e8b",
  });
  const zhPack = readWorldPackData(packsDir, "mist-cn");
  assert.deepEqual(Object.keys(zhPack.manifest.title), ["zh-CN"]);
  assert.ok("world.zh-CN.md" in zhPack.files);
  const enLoaded = await loadWorld(zhCreated.folder, "en");
  assert.ok(String(enLoaded.start.settings?.["official.narrator"]?.world ?? "").includes("\u96fe\u4e2d\u6e2f\u53e3"));

  // #5: Translation rejects extra source-overwriting files (e.g. world.en.md) and preserves regional zh-CN key!
  const enWorld = await authorCreateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", language: "en", prompt: "Cliffside beacon" });
  const origEnMd = await readFile(join(enWorld.folder, "world.en.md"), "utf8");
  const rogueTranslate = mockModel([
    [{ name: "world_translation", input: { title: "\u706f\u5854", files: { "world.zh-CN.md": "# \u706f\u5854\n", "world.en.md": "OVERWRITTEN" } } }],
    [{ name: "world_translation", input: { title: "\u706f\u5854", files: { "world.zh-CN.md": "# \u706f\u5854\n", "world.en.md": "STILL OVERWRITTEN" } } }],
  ]);
  await assert.rejects(
    authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", targetLanguage: "zh-CN", modelPlugin: rogueTranslate }),
    { code: "invalid_input" },
  );
  assert.equal(await readFile(join(enWorld.folder, "world.en.md"), "utf8"), origEnMd);

  // Valid zh-CN translation creates zh-CN (not truncated zh), and re-translating updates zh-CN without adding shadow zh!
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", targetLanguage: "zh-CN" });
  const tr1 = readWorldPackData(packsDir, "beacon-en");
  assert.deepEqual(Object.keys(tr1.manifest.title).sort(), ["en", "zh-CN"]);
  assert.ok("world.zh-CN.md" in tr1.files);
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", sourceLanguage: "en", targetLanguage: "zh-CN" });
  const tr2 = readWorldPackData(packsDir, "beacon-en");
  assert.deepEqual(Object.keys(tr2.manifest.title).sort(), ["en", "zh-CN"]);
  assert.equal(tr2.files["world.en.md"], origEnMd);

  // #6: Partial revise setting only official.narrator.length keeps bilingual world file refs intact!
  const partialRevise = mockModel([
    [{ name: "world_pack", input: { settings: { "official.narrator": { length: "short" } } } }],
  ]);
  await authorReviseWorld({ packsDir, gamesFile: gamesDb, slug: "beacon-en", request: "Make passages shorter", modelPlugin: partialRevise });
  const afterPartial = readWorldPackData(packsDir, "beacon-en");
  assert.equal(afterPartial.manifest.settings["official.narrator"]?.length, "short");
  assert.deepEqual(afterPartial.manifest.settings["official.narrator"]?.world, { file: { en: "world.en.md", "zh-CN": "world.zh-CN.md" } });
  const loadEn = await loadWorld(enWorld.folder, "en");
  const loadZh = await loadWorld(enWorld.folder, "zh-CN");
  assert.ok(String(loadEn.start.settings?.["official.narrator"]?.world ?? "").includes("Cliffside beacon"));
  assert.ok(String(loadZh.start.settings?.["official.narrator"]?.world ?? "").includes("[zh-CN]"));

  // #15: Pure point-buy character creation (budget > 0, no questions) sets first = "official.character" and allows allocate!
  const pointBuyModel = mockModel([
    [{
      name: "world_draft",
      input: {
        slug: "point-buy-rpg",
        title: "Iron Guild",
        summary: "Point-buy dungeon delve.",
        worldPrompt: "# Iron Guild\n\nPick your stats and descend.\n",
        settings: {
          "official.character": {
            attributes: [
              { id: "str", name: "Strength", base: 10, min: 8, max: 15 },
              { id: "wit", name: "Wit", base: 10, min: 8, max: 15 },
            ],
            pointBuy: { budget: 2 },
          },
          "official.sheet": { values: [{ id: "hp", name: "HP", rule: "Health", start: 10, min: 0, max: 10, health: true }] },
          "official.items": { start: [] },
          "official.checks": { kinds: [{ id: "force", about: "Raw strength checks" }] },
          "official.combat": { foes: [] },
          "official.lore": { entries: [] },
        },
      },
    }],
  ]);
  const rpg = await authorCreateWorld({
    packsDir, gamesFile: gamesDb, prompt: "Dungeon delve with point buy", gameplay: "tabletop-rpg", language: "en", modelPlugin: pointBuyModel,
  });
  const rpgPack = readWorldPackData(packsDir, "point-buy-rpg");
  assert.equal(rpgPack.manifest.first, "official.character");
  const prog = await createProgram({ games: gamesDb, packs: packsDir, models: join(dir, "none.json") });
  clean.add(() => prog.close());
  const { start } = await loadWorld(rpg.folder, "en", [], prog.packs);
  const game = await prog.kernel.create({ id: "pb-game", ...start });
  await game.resume();
  const alloc = await game.call("character@1/allocate", { scores: { str: 12, wit: 10 } });
  assert.equal(alloc.ok, true, alloc.ok ? "" : alloc.error.message);

  // R2 #2a: Translating en -> ja preserves an unreferenced world.ja.md draft already sitting in the pack!
  const draftDir = join(packsDir, "draft-pack");
  await mkdir(draftDir, { recursive: true });
  await writeFile(join(draftDir, "world.en.md"), "# Draft Harbor\n\nEnglish harbor.\n");
  await writeFile(join(draftDir, "world.ja.md"), "UNREFERENCED_JA_DRAFT\n");
  await writeFile(join(draftDir, "world.json"), JSON.stringify({
    title: { en: "Draft Harbor" },
    summary: { en: "Harbor." },
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: { file: { en: "world.en.md" } } } },
  }));
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "draft-pack", sourceLanguage: "en", targetLanguage: "ja" });
  assert.equal(await readFile(join(draftDir, "world.ja.md"), "utf8"), "UNREFERENCED_JA_DRAFT\n");
  const draftAfter = readWorldPackData(packsDir, "draft-pack");
  const jaRef = (draftAfter.manifest.settings["official.narrator"]?.world as { file: Record<string, string> }).file.ja;
  assert.ok(jaRef && jaRef !== "world.ja.md", `expected new ja filename distinct from unreferenced draft, got ${jaRef}`);

  // R2 #2b: Translating from zh-CN when file map has { "zh-Hans", "en" } picks zh-Hans (matching cli/program.ts pick), NOT en!
  const hansDir = join(packsDir, "hans-pack");
  await mkdir(hansDir, { recursive: true });
  await writeFile(join(hansDir, "world.en.md"), "ENGLISH_ONLY_SOURCE\n");
  await writeFile(join(hansDir, "world.zh-hans.md"), "\u7b80\u4f53\u4e2d\u6587\u6e90\u6587\n");
  await writeFile(join(hansDir, "world.json"), JSON.stringify({
    title: { "zh-CN": "\u7b80\u4f53\u6e2f\u53e3", en: "Hans Harbor" },
    summary: { "zh-CN": "\u4e2d\u6587\u7b80\u4ecb", en: "English summary" },
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: { file: { "zh-Hans": "world.zh-hans.md", en: "world.en.md" } } } },
  }));
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "hans-pack", sourceLanguage: "zh-CN", targetLanguage: "ja" });
  const hansAfter = readWorldPackData(packsDir, "hans-pack");
  const hansJaFile = (hansAfter.manifest.settings["official.narrator"]?.world as { file: Record<string, string> }).file.ja!;
  assert.match(hansAfter.files[hansJaFile]!, /\u7b80\u4f53\u4e2d\u6587\u6e90\u6587/);
  assert.doesNotMatch(hansAfter.files[hansJaFile]!, /ENGLISH_ONLY_SOURCE/);
});

test("checkPack validates official.checks harder[].if and costs[].value references and stage names", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-check-refs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packsDir = join(dir, "packs");
  const badDir = join(packsDir, "bad-checks");
  await mkdir(badDir, { recursive: true });
  await writeFile(join(badDir, "world.json"), JSON.stringify({
    title: { en: "Bad Checks" },
    summary: { en: "Broken check value references." },
    main: "official.narrator",
    plugins: ["official.narrator", "official.sheet", "official.checks"],
    settings: {
      "official.narrator": { world: "A test room." },
      "official.sheet": {
        values: [
          { id: "heat", name: "Heat", rule: "Alarm level", start: 0, min: 0, max: 6 },
          { id: "mood", name: "Mood", rule: "Town mood", start: 0, stages: ["calm", "tense"] },
        ],
      },
      "official.checks": {
        harder: [
          { id: "h1", if: { missing_val: { min: 1 } }, reason: "Missing" },
          { id: "h2", if: { mood: ["unknown_stage"] }, reason: "Bad stage" },
        ],
        costs: [
          { id: "c1", text: "Ghost cost", value: "no_such_value", by: 1 },
          { id: "c2", text: "Bad stage cost", value: "mood", to: "furious" },
          { id: "c3", text: "Numeric cost on stage", value: "mood", by: 1 },
        ],
      },
    },
  }));
  const packs = findPacks({ packs: packsDir });
  const { problems } = await checkPack(packs, badDir);
  assert.ok(problems.some((p) => p.includes("checks.harder.h1.if.missing_val: unknown value")), problems.join("\n"));
  assert.ok(problems.some((p) => p.includes("checks.harder.h2.if.mood: unknown stage unknown_stage")), problems.join("\n"));
  assert.ok(problems.some((p) => p.includes("checks.costs.c1.value: unknown value no_such_value")), problems.join("\n"));
  assert.ok(problems.some((p) => p.includes("checks.costs.c2.value: unknown stage furious")), problems.join("\n"));
  assert.ok(problems.some((p) => p.includes("checks.costs.c3.value: wrong kind of value")), problems.join("\n"));
});
