import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { checkPack } from "../cli/check.ts";
import { installFromZip, listInstalledPacks, removeInstalledPack } from "../cli/install.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { createProgram, loadWorld, resolveTrustGames } from "../cli/program.ts";
import { authorCreateWorld, authorTranslateWorld, checkWorldEditorData, readWorldEditorState, readWorldPackData, saveWorldEditorData } from "../cli/world-author.ts";
import type { WorldEditorState } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

test("world editor reads schemas, checks without mutating disk, saves atomically, and preserves bilingual files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-g3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packsDir = join(dir, "packs");
  const gamesDb = join(dir, "games.db");

  const created = await authorCreateWorld({ packsDir, gamesFile: gamesDb, prompt: "Bell tower in silver fog", slug: "silver-bell", gameplay: "chronicle", language: "en" });
  await authorTranslateWorld({ packsDir, gamesFile: gamesDb, slug: "silver-bell", targetLanguage: "zh" });

  const state = await readWorldEditorState(packsDir, "silver-bell", "en", gamesDb);
  assert.equal(state.slug, "silver-bell");
  assert.deepEqual(state.languages.sort(), ["en", "zh"]);
  assert.equal(typeof state.settings["official.narrator"]?.world, "string");
  assert.ok(state.schemas["official.narrator"]?.properties?.perspective);
  assert.ok(state.schemas["official.sheet"]?.properties?.values);
  assert.ok(state.schemas["official.plot"]?.properties?.points);

  // Check catches invalid plot reference WITHOUT modifying disk!
  const beforeWorld = await readFile(join(created.folder, "world.en.md"), "utf8");
  const badCheck = await checkWorldEditorData(packsDir, "silver-bell", {
    language: "en",
    title: "Changed Title",
    summary: "Changed Summary",
    main: state.main,
    plugins: state.plugins,
    settings: {
      ...state.settings,
      "official.narrator": { world: "# Edited\n\nShould not write on check.\n", perspective: "first" },
      "official.plot": { points: [{ id: "p1", quest: "Ring", goal: "Ring bell", when: "Bell rings.", after: ["missing-id"] }] },
    },
  }, gamesDb);
  assert.equal(badCheck.ok, false);
  assert.ok(badCheck.problems.some((p) => p.includes("missing-id")));
  assert.equal(await readFile(join(created.folder, "world.en.md"), "utf8"), beforeWorld);

  // Save refuses invalid data and leaves disk untouched.
  await assert.rejects(
    saveWorldEditorData(packsDir, "silver-bell", {
      version: state.version,
      language: "en",
      title: "Changed Title",
      summary: "Changed Summary",
      main: state.main,
      plugins: state.plugins,
      settings: {
        ...state.settings,
        "official.sheet": { values: [{ id: "hp", name: "HP", rule: "r", start: 99, min: 0, max: 10 }] },
      },
    }, { gamesFile: gamesDb }),
    { code: "invalid_input" },
  );
  assert.equal(await readFile(join(created.folder, "world.en.md"), "utf8"), beforeWorld);

  // Valid save updates world.en.md + inline narrator perspective while preserving zh translation!
  const zhBefore = await readFile(join(created.folder, "world.zh.md"), "utf8");
  await saveWorldEditorData(packsDir, "silver-bell", {
    version: state.version,
    language: "en",
    title: "Silver Bell Revised",
    summary: "Updated summary.",
    main: state.main,
    plugins: state.plugins,
    settings: {
      ...state.settings,
      "official.narrator": { world: "# Silver Bell Revised\n\nThe brass clapper is missing.\n", perspective: "first", length: "short" },
    },
  }, { gamesFile: gamesDb });
  assert.match(await readFile(join(created.folder, "world.en.md"), "utf8"), /brass clapper/);
  assert.equal(await readFile(join(created.folder, "world.zh.md"), "utf8"), zhBefore);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), created.folder, gamesDb)).problems, []);

  // Regression #3a: Switching narrator on a bilingual world preserves world.zh.md and full { file: { en, zh } } map!
  const state2 = await readWorldEditorState(packsDir, "silver-bell", "en", gamesDb);
  await saveWorldEditorData(packsDir, "silver-bell", {
    version: state2.version,
    language: "en",
    title: "Silver Bell Dialogue",
    summary: "Dialogue narrator.",
    main: "official.narrator-dialogue",
    plugins: state.plugins.map((id) => (id === "official.narrator" ? "official.narrator-dialogue" : id)),
    settings: {
      ...Object.fromEntries(Object.entries(state.settings).filter(([k]) => k !== "official.narrator")),
      "official.narrator-dialogue": { world: "# Silver Bell Dialogue\n\nSpoken lines only.\n" },
    },
  }, { gamesFile: gamesDb });
  const swapped = readWorldPackData(packsDir, "silver-bell");
  assert.deepEqual(swapped.manifest.settings["official.narrator-dialogue"]?.world, { file: { en: "world.en.md", zh: "world.zh.md" } });
  assert.equal(await readFile(join(created.folder, "world.zh.md"), "utf8"), zhBefore);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), created.folder, gamesDb)).problems, []);

  // Regression #3b: Regional language key ("zh-CN") updates the exact existing key without creating a duplicate "zh"!
  const regDir = join(packsDir, "regional-world");
  await mkdir(regDir, { recursive: true });
  await writeFile(join(regDir, "world.en.md"), "# Regional\n\nEnglish.\n");
  await writeFile(join(regDir, "world.zh-cn.md"), "# Regional ZH\n\nChinese.\n");
  await writeFile(join(regDir, "world.json"), JSON.stringify({
    title: { en: "Regional", "zh-CN": "Regional CN" },
    summary: { en: "En", "zh-CN": "Cn" },
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: { file: { en: "world.en.md", "zh-CN": "world.zh-cn.md" } } } },
  }));
  const regState = await readWorldEditorState(packsDir, "regional-world", "zh-CN", gamesDb);
  assert.equal(regState.language, "zh-CN");
  await saveWorldEditorData(packsDir, "regional-world", {
    version: regState.version,
    language: "zh-CN", title: "Regional CN Updated", summary: "Cn2", main: "official.narrator", plugins: ["official.narrator"],
    settings: { "official.narrator": { world: "# Updated CN\n\nStill regional.\n" } },
  }, { gamesFile: gamesDb });
  const regSaved = readWorldPackData(packsDir, "regional-world");
  assert.deepEqual(Object.keys(regSaved.manifest.title).sort(), ["en", "zh-CN"]);
  assert.equal(regSaved.manifest.title["zh-CN"], "Regional CN Updated");
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), regDir, gamesDb)).problems, []);

  // Regression #1 (backend): copying complex bilingual worlds (lantern-barrow, last-train, haruka-academy) round-trips cleanly!
  for (const builtin of ["lantern-barrow", "last-train", "haruka-academy"]) {
    const slug = `copy-${builtin}`;
    await cp(join(worldsFolder, builtin), join(packsDir, slug), { recursive: true });
    const ed = await readWorldEditorState(packsDir, slug, "en", gamesDb);
    const chk = await checkWorldEditorData(packsDir, slug, {
      language: ed.language, title: `${ed.title} Edited`, summary: ed.summary,
      main: ed.main, ...(ed.first ? { first: ed.first } : {}), ...(ed.theme ? { theme: ed.theme } : {}),
      plugins: ed.plugins, settings: ed.settings,
    }, gamesDb);
    assert.deepEqual(chk, { ok: true, problems: [] }, `${builtin} failed checkWorldEditorData`);
  }
});

test("Web /worlds/editor API enforces auth, CSRF, publicMode, :memory:, built-in refusal, traversal refusal, and plays edited world", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-g3-web-"));
  clean.dir(dir);
  const packsDir = join(dir, "packs");
  const gamesDb = join(dir, "games.db");
  const modelsPath = join(dir, "none.json");
  await mkdir(packsDir, { recursive: true });
  await authorCreateWorld({ packsDir, gamesFile: gamesDb, prompt: "Clockwork harbor", slug: "clock-harbor", gameplay: "story", language: "en" });

  // Also add a code-containing pack to verify editor refuses it.
  const codePack = join(packsDir, "code-pack");
  await mkdir(codePack, { recursive: true });
  await writeFile(join(codePack, "world.json"), JSON.stringify({ title: { en: "Code" }, main: "official.narrator", plugins: ["official.narrator"], settings: {} }));
  await writeFile(join(codePack, "index.ts"), "export default {};");

  const prog = await createProgram({ games: gamesDb, packs: packsDir, models: modelsPath });
  clean.add(() => prog.close());
  const server = createWeb({ ...prog, password: "secret" }).listen(0, "127.0.0.1");
  await once(server, "listening");
  clean.add(() => closeHttp(server));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const auth = `Basic ${Buffer.from("u:secret").toString("base64")}`;
  const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: auth, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  // Auth, CSRF, built-in, code-pack, and traversal refusals.
  assert.equal((await fetch(`${base}/worlds/editor/clock-harbor`)).status, 401);
  assert.equal((await req("GET", "/worlds/editor/clock-harbor", undefined, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await req("GET", "/worlds/editor/mistport")).status, 403);
  assert.equal((await req("GET", "/worlds/editor/code-pack")).status, 403);
  assert.equal((await req("GET", "/worlds/editor/..%2Fetc")).status, 400);

  // GET editor state -> POST check -> POST save -> POST /games playable!
  const getRes = await req("GET", "/worlds/editor/clock-harbor?language=en");
  assert.equal(getRes.status, 200);
  const ed = (await getRes.json()) as WorldEditorState;
  assert.equal(ed.slug, "clock-harbor");

  const payload = {
    version: ed.version,
    language: ed.language,
    title: "Clockwork Harbor Deluxe",
    summary: "Now with time tracking.",
    main: ed.main,
    plugins: [...ed.plugins, "official.time"],
    settings: {
      ...ed.settings,
      "official.narrator": { world: "# Clockwork Harbor Deluxe\n\nGears turn beneath the tide.\n", perspective: "second" },
    },
  };
  const chk = (await (await req("POST", "/worlds/editor/clock-harbor/check", payload)).json()) as { ok: boolean; problems: string[] };
  assert.equal(chk.ok, true);
  assert.deepEqual(chk.problems, []);

  const sav = await req("POST", "/worlds/editor/clock-harbor/save?language=en", payload);
  assert.equal(sav.status, 200);
  const savJson = (await sav.json()) as { ok: true; worlds: { id: string; title: string; plugins?: string[] }[] };
  assert.equal(savJson.worlds.find((w) => w.id === "clock-harbor")?.title, "Clockwork Harbor Deluxe");
  assert.ok(savJson.worlds.find((w) => w.id === "clock-harbor")?.plugins?.includes("official.time"));

  // Re-submitting the stale version via HTTP returns 409 conflict without clobbering!
  const staleRes = await req("POST", "/worlds/editor/clock-harbor/save?language=en", { ...payload, title: "Stale HTTP Title" });
  assert.equal(staleRes.status, 409);
  assert.equal(readWorldPackData(packsDir, "clock-harbor").manifest.title.en, "Clockwork Harbor Deluxe");

  // Omitting version on HTTP save returns 400 invalid_input without overwriting newer content!
  const { version: _omitted, ...noVersionPayload } = payload;
  const noVerRes = await req("POST", "/worlds/editor/clock-harbor/save?language=en", { ...noVersionPayload, title: "No Version Overwrite" });
  assert.equal(noVerRes.status, 400);
  assert.equal(readWorldPackData(packsDir, "clock-harbor").manifest.title.en, "Clockwork Harbor Deluxe");

  const playRes = await req("POST", "/games", { world: "clock-harbor", language: "en" });
  assert.equal(playRes.status, 200);

  // Public mode and :memory: refuse /worlds/editor/* with 403.
  const visitors = await createPublicVisitors({});
  clean.add(() => visitors.disposeAll());
  const pubServer = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(pubServer, "listening");
  clean.add(() => closeHttp(pubServer));
  const pubBase = `http://localhost:${(pubServer.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${pubBase}/worlds/editor/clock-harbor`)).status, 403);
  assert.equal((await fetch(`${pubBase}/worlds/editor/clock-harbor/save`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })).status, 403);

  const memProg = await createProgram({ games: ":memory:", packs: packsDir, models: modelsPath });
  clean.add(() => memProg.close());
  const memServer = createWeb({ ...memProg }).listen(0, "127.0.0.1");
  await once(memServer, "listening");
  clean.add(() => closeHttp(memServer));
  const memBase = `http://localhost:${(memServer.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${memBase}/worlds/editor/clock-harbor`)).status, 403);
});

function makeStoredZip(entries: Record<string, string | Buffer>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    const sum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(entries).length;
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test("editor splits shared file refs, preserves nested file refs and JSON string files, enforces stale version conflict, and keeps ZIP-installed packs managed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-g3-r1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packsDir = join(dir, "packs");
  const gamesDb = join(dir, "games.db");
  await mkdir(packsDir, { recursive: true });

  // #7: Editing zh-CN on a pack where en and zh-CN share world.md splits into dedicated file without mutating en!
  const sharedDir = join(packsDir, "shared-ref");
  await mkdir(sharedDir, { recursive: true });
  await writeFile(join(sharedDir, "world.md"), "# Shared English\n\nOriginal English prompt.\n");
  await writeFile(join(sharedDir, "world.json"), JSON.stringify({
    title: { en: "Shared", "zh-CN": "Shared" },
    summary: { en: "Sum", "zh-CN": "Sum" },
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: { file: { en: "world.md", "zh-CN": "world.md" } } } },
  }));
  const sharedEd = await readWorldEditorState(packsDir, "shared-ref", "zh-CN", gamesDb);
  await saveWorldEditorData(packsDir, "shared-ref", {
    version: sharedEd.version, language: "zh-CN", title: "\u5171\u4eab\u4e16\u754c", summary: "\u4e2d\u6587\u7b80\u4ecb",
    main: "official.narrator", plugins: ["official.narrator"],
    settings: { "official.narrator": { world: "# \u4e2d\u6587\u4e16\u754c\n\n\u53ea\u6539\u4e2d\u6587\u3002\n" } },
  }, { gamesFile: gamesDb });
  assert.match(String((await loadWorld(sharedDir, "en")).start.settings?.["official.narrator"]?.world ?? ""), /Original English prompt/);
  assert.match(String((await loadWorld(sharedDir, "zh-CN")).start.settings?.["official.narrator"]?.world ?? ""), /\u53ea\u6539\u4e2d\u6587/);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), sharedDir, gamesDb)).problems, []);

  // #2: Stale version token is rejected with conflict (409) without overwriting the newer save!
  await assert.rejects(
    saveWorldEditorData(packsDir, "shared-ref", {
      version: sharedEd.version, language: "en", title: "Stale Overwrite", summary: "Stale",
      main: "official.narrator", plugins: ["official.narrator"],
      settings: { "official.narrator": { world: "STALE" } },
    }, { gamesFile: gamesDb }),
    { code: "conflict" },
  );

  // #8: Nested { file: { en, zh } } inside lore.entries[0].text resolves cleanly and preserves both languages on save!
  const nestedDir = join(packsDir, "nested-ref");
  await mkdir(nestedDir, { recursive: true });
  await writeFile(join(nestedDir, "world.en.md"), "# Nested\n\nEnglish.\n");
  await writeFile(join(nestedDir, "world.zh.md"), "# \u5d4c\u5957\n\n\u4e2d\u6587\u3002\n");
  await writeFile(join(nestedDir, "entry.en.md"), "Guards the salt lens.");
  await writeFile(join(nestedDir, "entry.zh.md"), "\u770b\u5b88\u76d0\u6676\u900f\u955c\u3002");
  await writeFile(join(nestedDir, "world.json"), JSON.stringify({
    title: { en: "Nested", zh: "\u5d4c\u5957" },
    summary: { en: "En", zh: "\u4e2d" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.lore"],
    settings: {
      "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
      "official.lore": {
        entries: [{ id: "keeper", name: "Maren", text: { file: { en: "entry.en.md", zh: "entry.zh.md" } } }],
      },
    },
  }));
  const nestedEd = await readWorldEditorState(packsDir, "nested-ref", "en", gamesDb);
  const loadedEntries = nestedEd.settings["official.lore"]?.entries as { id: string; name: string; text: string }[];
  assert.equal(loadedEntries[0]?.text, "Guards the salt lens.");
  await saveWorldEditorData(packsDir, "nested-ref", {
    version: nestedEd.version, language: "en", title: "Nested Edited", summary: "En2",
    main: "official.narrator", plugins: ["official.narrator", "official.lore"],
    settings: {
      ...nestedEd.settings,
      "official.lore": { entries: [{ id: "keeper", name: "Maren", text: "Guards the cracked salt lens." }] },
    },
  }, { gamesFile: gamesDb });
  assert.equal(await readFile(join(nestedDir, "entry.en.md"), "utf8"), "Guards the cracked salt lens.");
  assert.equal(await readFile(join(nestedDir, "entry.zh.md"), "utf8"), "\u770b\u5b88\u76d0\u6676\u900f\u955c\u3002");
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), nestedDir, gamesDb)).problems, []);

  // #9: JSON string file (length.json = "short") round-trips as valid JSON!
  const jsonStrDir = join(packsDir, "json-str");
  await mkdir(jsonStrDir, { recursive: true });
  await writeFile(join(jsonStrDir, "world.en.md"), "# Short\n\nKeep it brief.\n");
  await writeFile(join(jsonStrDir, "length.json"), '"short"\n');
  await writeFile(join(jsonStrDir, "world.json"), JSON.stringify({
    title: { en: "Short World" },
    summary: { en: "Brief." },
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: { file: { en: "world.en.md" } }, length: { file: { en: "length.json" } } } },
  }));
  const jsonEd = await readWorldEditorState(packsDir, "json-str", "en", gamesDb);
  assert.equal(jsonEd.settings["official.narrator"]?.length, "short");
  const jsonChk = await checkWorldEditorData(packsDir, "json-str", {
    version: jsonEd.version, language: "en", title: "Short World", summary: "Brief.",
    main: "official.narrator", plugins: ["official.narrator"], settings: jsonEd.settings,
  }, gamesDb);
  assert.deepEqual(jsonChk, { ok: true, problems: [] });
  await saveWorldEditorData(packsDir, "json-str", {
    version: jsonEd.version, language: "en", title: "Short World", summary: "Brief.",
    main: "official.narrator", plugins: ["official.narrator"], settings: jsonEd.settings,
  }, { gamesFile: gamesDb });
  assert.equal(JSON.parse(await readFile(join(jsonStrDir, "length.json"), "utf8")), "short");
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), jsonStrDir, gamesDb)).problems, []);

  // #12: ZIP-installed pure-data world remains listed and removable in installed.json after editor save!
  const zipBytes = makeStoredZip({
    "world.json": JSON.stringify({
      title: { en: "Zip World" },
      summary: { en: "Installed from ZIP." },
      main: "official.narrator",
      plugins: ["official.narrator"],
      settings: { "official.narrator": { world: { file: { en: "world.en.md" } } } },
    }),
    "world.en.md": "# Zip World\n\nInstalled cleanly.\n",
  });
  installFromZip({ zipBytes, packsDir, gamesPath: gamesDb, slug: "zip-world", name: "zip-world.zip" });
  assert.equal(listInstalledPacks(packsDir, gamesDb).length, 1);
  const zipEd = await readWorldEditorState(packsDir, "zip-world", "en", gamesDb);
  await saveWorldEditorData(packsDir, "zip-world", {
    version: zipEd.version, language: "en", title: "Zip World Edited", summary: "Still managed.",
    main: "official.narrator", plugins: ["official.narrator"],
    settings: { "official.narrator": { world: "# Zip World Edited\n\nUpdated.\n" } },
  }, { gamesFile: gamesDb });
  const afterEdit = listInstalledPacks(packsDir, gamesDb);
  assert.equal(afterEdit.length, 1);
  assert.equal(afterEdit[0]!.slug, "zip-world");
  assert.equal(afterEdit[0]!.title, "Zip World Edited");
  removeInstalledPack({ slug: "zip-world", packsDir, gamesPath: gamesDb });
  assert.equal(listInstalledPacks(packsDir, gamesDb).length, 0);

  // R2 #1: Direct saveWorldEditorData without version is refused with invalid_input.
  await assert.rejects(
    saveWorldEditorData(packsDir, "nested-ref", {
      language: "en", title: "Missing Version", summary: "No version.",
      main: "official.narrator", plugins: ["official.narrator"], settings: {},
    }, { gamesFile: gamesDb }),
    { code: "invalid_input" },
  );

  // R2 #3: Same-language multi-reference copy-on-write preserves edits when 2 lore entries share entry.en.md and only 1 is edited!
  const sameLangDir = join(packsDir, "same-lang-ref");
  await mkdir(sameLangDir, { recursive: true });
  await writeFile(join(sameLangDir, "world.en.md"), "# Same Lang\n\nTwo entries share one file.\n");
  await writeFile(join(sameLangDir, "entry.en.md"), "Original shared note.");
  await writeFile(join(sameLangDir, "world.json"), JSON.stringify({
    title: { en: "Same Lang" },
    summary: { en: "Shared ref." },
    main: "official.narrator",
    plugins: ["official.narrator", "official.lore"],
    settings: {
      "official.narrator": { world: { file: { en: "world.en.md" } } },
      "official.lore": {
        entries: [
          { id: "first", name: "First", text: { file: { en: "entry.en.md" } } },
          { id: "second", name: "Second", text: { file: { en: "entry.en.md" } } },
        ],
      },
    },
  }));
  const sameLangEd = await readWorldEditorState(packsDir, "same-lang-ref", "en", gamesDb);
  await saveWorldEditorData(packsDir, "same-lang-ref", {
    version: sameLangEd.version, language: "en", title: "Same Lang", summary: "Shared ref.",
    main: "official.narrator", plugins: ["official.narrator", "official.lore"],
    settings: {
      ...sameLangEd.settings,
      "official.lore": {
        entries: [
          { id: "first", name: "First", text: "Edited first note." },
          { id: "second", name: "Second", text: "Original shared note." },
        ],
      },
    },
  }, { gamesFile: gamesDb });
  const reread = await readWorldEditorState(packsDir, "same-lang-ref", "en", gamesDb);
  const rereadEntries = reread.settings["official.lore"]?.entries as { id: string; text: string }[];
  assert.equal(rereadEntries[0]?.text, "Edited first note.");
  assert.equal(rereadEntries[1]?.text, "Original shared note.");
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), sameLangDir, gamesDb)).problems, []);

  // R2 #4: Renaming an entry id ("keeper" -> "changed") on a row with other-language { file } refs refuses save (conflict) and keeps Chinese intact!
  const nestedBefore = await readWorldEditorState(packsDir, "nested-ref", "en", gamesDb);
  const renamePayload = {
    version: nestedBefore.version, language: "en", title: "Nested Edited", summary: "En2",
    main: "official.narrator", plugins: ["official.narrator", "official.lore"],
    settings: {
      ...nestedBefore.settings,
      "official.lore": { entries: [{ id: "changed", name: "Maren", text: "Guards the cracked salt lens." }] },
    },
  };
  const renameChk = await checkWorldEditorData(packsDir, "nested-ref", renamePayload, gamesDb);
  assert.equal(renameChk.ok, false);
  assert.ok(renameChk.problems.some((p) => p.includes("keeper")));
  await assert.rejects(saveWorldEditorData(packsDir, "nested-ref", renamePayload, { gamesFile: gamesDb }), { code: "conflict" });
  const zhStillIntact = await loadWorld(nestedDir, "zh");
  const zhEntries = zhStillIntact.start.settings["official.lore"]?.entries as { id: string; text: string }[];
  assert.equal(zhEntries[0]?.id, "keeper");
  assert.equal(zhEntries[0]?.text, "\u770b\u5b88\u76d0\u6676\u900f\u955c\u3002");

  // R2 #5: Under PostgreSQL URL, CLI install -> revise -> listInstalledPacks -> remove keeps dirId synced via stateGames!
  const pgPacks = join(dir, "pg-packs");
  const pgModelsDir = join(dir, "pg-models");
  await mkdir(pgModelsDir, { recursive: true });
  const pgModels = join(pgModelsDir, "none.json");
  const pgUrl = "postgres://user:pass@127.0.0.1:5432/covel_test";
  const zipPath = join(dir, "pg-world.zip");
  await writeFile(zipPath, zipBytes);
  const runPack = (...args: string[]) =>
    spawnSync(process.execPath, ["cli/pack.ts", "--packs", pgPacks, "--games", pgUrl, "--models", pgModels, ...args], { encoding: "utf8" });
  const pgInst = runPack("install", zipPath, "--id", "pg-world");
  assert.equal(pgInst.status, 0, pgInst.stderr || pgInst.stdout);
  const pgRev = runPack("revise", "pg-world", "Add foghorn tower");
  assert.equal(pgRev.status, 0, pgRev.stderr || pgRev.stdout);
  const pgStateGames = resolveTrustGames({ games: pgUrl, models: pgModels, packs: pgPacks });
  const pgListed = listInstalledPacks(pgPacks, pgStateGames);
  assert.equal(pgListed.length, 1);
  assert.equal(pgListed[0]!.slug, "pg-world");
  const pgRm = runPack("remove", "pg-world");
  assert.equal(pgRm.status, 0, pgRm.stderr || pgRm.stdout);
  assert.equal(listInstalledPacks(pgPacks, pgStateGames).length, 0);

  // Self-audit Must-fix #2: omitting optional min(1) bilingual { file } fields (nested object or plugin-level) fails closed (409 conflict) and preserves other-language files!
  const biTimeDir = join(packsDir, "bilingual-time");
  await mkdir(biTimeDir, { recursive: true });
  await writeFile(join(biTimeDir, "world.en.md"), "# Harbor\n");
  await writeFile(join(biTimeDir, "world.zh.md"), "# \u6e2f\u53e3\n");
  await writeFile(join(biTimeDir, "rule.en.md"), "Advance by one watch per scene.\n");
  await writeFile(join(biTimeDir, "rule.zh.md"), "\u6bcf\u573a\u63a8\u8fdb\u4e00\u66f4\u3002\n");
  await writeFile(join(biTimeDir, "months.en.json"), JSON.stringify([{ name: "Frost", days: 30 }]));
  await writeFile(join(biTimeDir, "months.zh.json"), JSON.stringify([{ name: "\u971c\u6708", days: 30 }]));
  await writeFile(join(biTimeDir, "world.json"), JSON.stringify({
    title: { en: "Harbor", zh: "\u6e2f\u53e3" },
    summary: { en: "Time test.", zh: "\u65f6\u95f4\u6d4b\u8bd5\u3002" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.time"],
    settings: {
      "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
      "official.time": {
        clock: {
          rule: { file: { en: "rule.en.md", zh: "rule.zh.md" } },
          months: { file: { en: "months.en.json", zh: "months.zh.json" } },
        },
      },
    },
  }));
  const biEd = await readWorldEditorState(packsDir, "bilingual-time", "en", gamesDb);
  const baselinePayload = {
    version: biEd.version, language: "en", title: "Harbor", summary: "Time test.",
    main: "official.narrator", plugins: ["official.narrator", "official.time"],
    settings: biEd.settings,
  };
  assert.deepEqual(await checkWorldEditorData(packsDir, "bilingual-time", baselinePayload, gamesDb), { ok: true, problems: [] });

  const omitRuleOnlyPayload = {
    ...baselinePayload,
    settings: { ...biEd.settings, "official.time": { clock: { months: [{ name: "Frost", days: 30 }] } } },
  };
  assert.equal((await checkWorldEditorData(packsDir, "bilingual-time", omitRuleOnlyPayload, gamesDb)).ok, false);
  await assert.rejects(saveWorldEditorData(packsDir, "bilingual-time", omitRuleOnlyPayload, { gamesFile: gamesDb }), { code: "conflict" });

  const clearNestedPayload = {
    ...baselinePayload,
    settings: { ...biEd.settings, "official.time": { clock: {} } },
  };
  assert.equal((await checkWorldEditorData(packsDir, "bilingual-time", clearNestedPayload, gamesDb)).ok, false);
  await assert.rejects(saveWorldEditorData(packsDir, "bilingual-time", clearNestedPayload, { gamesFile: gamesDb }), { code: "conflict" });

  const omitPluginFieldPayload = {
    ...baselinePayload,
    settings: { "official.narrator": biEd.settings["official.narrator"]!, "official.time": {} },
  };
  assert.equal((await checkWorldEditorData(packsDir, "bilingual-time", omitPluginFieldPayload, gamesDb)).ok, false);
  await assert.rejects(saveWorldEditorData(packsDir, "bilingual-time", omitPluginFieldPayload, { gamesFile: gamesDb }), { code: "conflict" });

  const zhTimeAfter = await readWorldEditorState(packsDir, "bilingual-time", "zh", gamesDb);
  const zhClock = zhTimeAfter.settings["official.time"]?.clock as { rule?: string; months?: { name: string; days: number }[] } | undefined;
  assert.equal(zhClock?.rule, "\u6bcf\u573a\u63a8\u8fdb\u4e00\u66f4\u3002\n");
  assert.deepEqual(zhClock?.months, [{ name: "\u971c\u6708", days: 30 }]);

  // Self-audit S7: broken-symlink packsDir fails closed with not_allowed (never misreported as not_found or raw EEXIST).
  const brokenPacks = join(dir, "broken-packs");
  await symlink(join(dir, "missing-target"), brokenPacks);
  await assert.rejects(readWorldEditorState(brokenPacks, "bilingual-time", "en", gamesDb), { code: "not_allowed" });
  await assert.rejects(authorCreateWorld({ packsDir: brokenPacks, gamesFile: gamesDb, prompt: "Test", slug: "broken-test", language: "en" }), { code: "not_allowed" });

  // Self-audit Blocker #1: switching or clearing theme clears stale manifest.themeSettings instead of locking the editor out.
  const themedDir = join(packsDir, "themed-world");
  await mkdir(themedDir, { recursive: true });
  await writeFile(join(themedDir, "world.en.md"), "# Themed\n\nMist over ink.\n");
  await writeFile(join(themedDir, "world.json"), JSON.stringify({
    title: { en: "Themed World" },
    summary: { en: "Uses ink-mist settings." },
    theme: "ink-mist",
    themeSettings: { proseIndent: false },
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: { file: { en: "world.en.md" } } } },
  }));
  const themedEd = await readWorldEditorState(packsDir, "themed-world", "en", gamesDb);
  const keepTheme = {
    version: themedEd.version, language: "en", title: "Themed World", summary: "Still ink-mist.",
    theme: "ink-mist", main: "official.narrator", plugins: ["official.narrator"], settings: themedEd.settings,
  };
  assert.deepEqual(await checkWorldEditorData(packsDir, "themed-world", keepTheme, gamesDb), { ok: true, problems: [] });
  await saveWorldEditorData(packsDir, "themed-world", keepTheme, { gamesFile: gamesDb });
  assert.deepEqual(JSON.parse(await readFile(join(themedDir, "world.json"), "utf8")).themeSettings, { proseIndent: false });

  const afterKeep = await readWorldEditorState(packsDir, "themed-world", "en", gamesDb);
  const switchTheme = { ...keepTheme, version: afterKeep.version, theme: "midnight-dossier" };
  assert.deepEqual(await checkWorldEditorData(packsDir, "themed-world", switchTheme, gamesDb), { ok: true, problems: [] });
  await saveWorldEditorData(packsDir, "themed-world", switchTheme, { gamesFile: gamesDb });
  const switchedManifest = JSON.parse(await readFile(join(themedDir, "world.json"), "utf8"));
  assert.equal(switchedManifest.theme, "midnight-dossier");
  assert.equal(switchedManifest.themeSettings, undefined);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), themedDir, gamesDb)).problems, []);

  // Also test clearing theme back to default when themeSettings are present.
  await writeFile(join(themedDir, "world.json"), JSON.stringify({ ...switchedManifest, themeSettings: { dossierStamp: false } }));
  const afterStamp = await readWorldEditorState(packsDir, "themed-world", "en", gamesDb);
  const clearTheme = { ...keepTheme, version: afterStamp.version, theme: "" };
  assert.deepEqual(await checkWorldEditorData(packsDir, "themed-world", clearTheme, gamesDb), { ok: true, problems: [] });
  await saveWorldEditorData(packsDir, "themed-world", clearTheme, { gamesFile: gamesDb });
  const clearedManifest = JSON.parse(await readFile(join(themedDir, "world.json"), "utf8"));
  assert.equal(clearedManifest.theme, undefined);
  assert.equal(clearedManifest.themeSettings, undefined);
});
