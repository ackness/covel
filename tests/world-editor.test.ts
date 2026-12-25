import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPack } from "../cli/check.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { createProgram } from "../cli/program.ts";
import { authorCreateWorld, authorTranslateWorld, checkWorldEditorData, readWorldEditorState, readWorldPackData, saveWorldEditorData } from "../cli/world-author.ts";
import type { WorldEditorState } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";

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
  await saveWorldEditorData(packsDir, "silver-bell", {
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
  const dir = await mkdtemp(join(tmpdir(), "covel-g3-web-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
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
  const server = createWeb({ ...prog, password: "secret" }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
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
  assert.equal((await req("GET", "/worlds/editor/mist-harbour")).status, 403);
  assert.equal((await req("GET", "/worlds/editor/code-pack")).status, 403);
  assert.equal((await req("GET", "/worlds/editor/..%2Fetc")).status, 400);

  // GET editor state -> POST check -> POST save -> POST /games playable!
  const getRes = await req("GET", "/worlds/editor/clock-harbor?language=en");
  assert.equal(getRes.status, 200);
  const ed = (await getRes.json()) as WorldEditorState;
  assert.equal(ed.slug, "clock-harbor");

  const payload = {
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

  const playRes = await req("POST", "/games", { world: "clock-harbor", language: "en" });
  assert.equal(playRes.status, 200);

  // Public mode and :memory: refuse /worlds/editor/* with 403.
  const visitors = await createPublicVisitors({});
  const pubServer = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(pubServer, "listening");
  t.after(() => { pubServer.closeAllConnections(); pubServer.close(); visitors.disposeAll(); });
  const pubBase = `http://localhost:${(pubServer.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${pubBase}/worlds/editor/clock-harbor`)).status, 403);
  assert.equal((await fetch(`${pubBase}/worlds/editor/clock-harbor/save`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })).status, 403);

  const memProg = await createProgram({ games: ":memory:", packs: packsDir, models: modelsPath });
  const memServer = createWeb({ ...memProg }).listen(0, "127.0.0.1");
  await once(memServer, "listening");
  t.after(() => { memServer.closeAllConnections(); memServer.close(); });
  const memBase = `http://localhost:${(memServer.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${memBase}/worlds/editor/clock-harbor`)).status, 403);
});
