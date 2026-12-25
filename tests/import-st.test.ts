import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, symlink, truncate, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { createKernel, definePlugin, every, main } from "#kernel";
import { facts } from "#contracts/facts";
import { checkPack } from "../cli/check.ts";
import { MAX_IMPORT_BYTES, importSillyTavern } from "../cli/import-st.ts";
import { findPacks } from "../cli/packs.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import { extractPngCard } from "../cli/st-png.ts";
import lorePlugin from "../plugins/lore/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { rawHttp, startWeb, tempDir, TINY_PNG } from "./http-harness.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4, 8), data])), 0);
  return Buffer.concat([header, data, crc]);
}

const pngWithChunks = (extra: Buffer[]) => Buffer.concat([TINY_PNG.subarray(0, TINY_PNG.length - 12), ...extra, TINY_PNG.subarray(TINY_PNG.length - 12)]);
const textChunk = (kw: string, val: string, type: "tEXt" | "zTXt" = "tEXt") =>
  makeChunk(type, Buffer.concat([Buffer.from(kw, "latin1"), Buffer.from([0]), Buffer.from(val, "latin1")]));

test("imports v1/v2/v3 cards and standalone World Info lorebooks with ccv3 cover stripping and checkPack validation", async (t) => {
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-st-import-");
  const packsDir = join(root, "packs"), games = join(root, "games.db");

  // 1. V1 JSON card -> pure-data pack passing checkPack and playable with undo.
  const v1Path = join(root, "v1.json");
  await writeFile(v1Path, JSON.stringify({
    name: "Captain Mora", description: "{{char}} captains a rusted river barge.", personality: "Blunt, loyal.",
    scenario: "{{user}} asks {{char}} for passage.", first_mes: 'Mora leans over the rail. "Coin or trouble?"',
    mes_example: "<START>\n{{user}}: How far?\n{{char}}: Three bells.",
  }));
  const v1Out = join(packsDir, "captain-mora");
  const v1Res = importSillyTavern({ input: v1Path, out: v1Out });
  assert.deepEqual([v1Res.id, v1Res.hasCover, v1Res.loreCount, v1Res.unsupported], ["captain-mora", false, 1, []]);
  assert.equal(readdirSync(v1Out).some((f) => /\.[cm]?[jt]s$/.test(f)), false);
  const v1Md = readFileSync(join(v1Out, "world.md"), "utf8");
  assert.ok(v1Md.includes("Captain Mora captains") && v1Md.includes("the player asks Captain Mora"));
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), v1Out, games)).problems, []);
  const prog = await createProgram({ games, packs: packsDir, models: join(root, "none.json") });
  clean.add(() => prog.close());
  const g = await prog.kernel.create({ id: "mora", ...(await loadWorld(v1Out, "en")).start });
  assert.equal((await g.call("main@1/respond", { text: "Offer two silver coins" })).ok, true);
  assert.equal((await g.call("kernel@1/undo", null)).ok, true);

  // 2. V2 JSON card with character_book, alternate_greetings -> official.character, and unsupported report.
  const v2Path = join(root, "v2.json");
  await writeFile(v2Path, JSON.stringify({
    spec: "chara_card_v2", spec_version: "2.0",
    data: {
      name: "Sera Voss", description: "{{char}} runs the observatory. {{random:a,b}}", personality: "Curious.", scenario: "Dome jams.", first_mes: "Sera waves.",
      system_prompt: "Crisp.", creator_notes: "SECRET_CREATOR_NOTE", alternate_greetings: ["Second greeting", "Third greeting"], tags: ["steampunk", "mystery"],
      extensions: { regex_scripts: [{ findRegex: "/foo/", replaceString: "SCRIPT_BODY_SECRET" }] },
      character_book: {
        scan_depth: 5, token_budget: 256, recursive_scanning: true,
        entries: [
          { keys: ["observatory", "/eclipse.*/i"], secondary_keys: ["brass"], case_sensitive: true, priority: 80, tags: ["astronomy", "clockwork"], content: "Tracks three moons for {{char}}.", enabled: true, name: "Clockwork Observatory" },
          { keys: ["disabled"], content: "Skip.", enabled: false },
          { keys: [], content: "Always active.", enabled: true, constant: true, comment: "Three Moons" },
          { keys: ["/regex-only/"], content: "No literal.", enabled: true },
        ],
      },
    },
  }));
  const v2Out = join(packsDir, "sera-voss");
  const v2Res = importSillyTavern({ input: v2Path, out: v2Out });
  assert.equal(v2Res.loreCount, 3);
  const v2Md = readFileSync(join(v2Out, "world.md"), "utf8");
  assert.equal(/SECRET_CREATOR_NOTE|SCRIPT_BODY_SECRET|\{\{random/.test(v2Md), false);
  const v2Json = JSON.parse(readFileSync(join(v2Out, "world.json"), "utf8"));
  assert.deepEqual([v2Json.first, v2Json.settings["official.character"].questions[0].options.length], ["official.character", 3]);
  const v2Lore = JSON.parse(readFileSync(join(v2Out, "lore.json"), "utf8"));
  const obs = v2Lore.find((e: { name: string }) => e.name === "Clockwork Observatory");
  assert.deepEqual([v2Lore[0].tags, obs.secondaryKeys, obs.caseSensitive, obs.priority, obs.tags], [["steampunk", "mystery"], ["brass"], true, 80, ["astronomy", "clockwork"]]);
  const rep = v2Res.unsupported.join("\n");
  for (const exp of ["creator_notes", "card extensions (regex_scripts)", "executable SillyTavern macros", "system_prompt / post_history_instructions", "lorebook scan_depth", "lorebook token_budget", "lorebook recursive_scanning", "regex lorebook keys (2 omitted)", "disabled lorebook entries (1 skipped)", "non-constant lorebook entries without literal keys (1 skipped)"]) {
    assert.ok(rep.includes(exp), exp);
  }
  assert.equal(/alternate_greetings|secondary_keys|SCRIPT_BODY_SECRET/.test(rep), false);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), v2Out, games)).problems, []);

  // 3. V3 PNG preferring ccv3, stripping tEXt from cover.png, wiring official.scene, and merging --lorebook via CLI.
  const v2B64 = Buffer.from(JSON.stringify({ spec: "chara_card_v2", data: { name: "Old Name", description: "Old" } })).toString("base64");
  const v3B64 = Buffer.from(JSON.stringify({ spec: "chara_card_v3", spec_version: "3.0", data: { name: "Kestrel", nickname: "Kes", description: "{{char}} maps towers.", scenario: "Lamp flickers.", first_mes: "Hands spyglass.", creator_notes: "HIDDEN_PNG_NOTE" } })).toString("base64");
  const pngPath = join(root, "kestrel.png"), lorePath = join(root, "wi.json");
  await writeFile(pngPath, pngWithChunks([textChunk("chara", v2B64), textChunk("ccv3", v3B64)]));
  await writeFile(lorePath, JSON.stringify({ entries: { "0": { key: ["Signal Tower"], content: "Relays weather to {{char}}.", comment: "Signal Tower", disable: false }, "1": { key: ["ignored"], content: "Skip.", disable: true } } }));
  const cli = spawnSync(process.execPath, ["cli/pack.ts", "import-sillytavern", pngPath, "--out", packsDir, "--id", "kestrel-canyon", "--lorebook", lorePath], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  const v3Out = join(packsDir, "kestrel-canyon");
  assert.equal(/tEXt|ccv3|HIDDEN_PNG_NOTE/.test(readFileSync(join(v3Out, "cover.png")).toString("latin1")), false);
  const v3Lore = JSON.parse(readFileSync(join(v3Out, "lore.json"), "utf8"));
  assert.deepEqual([v3Lore.length, v3Lore[0].name, v3Lore[0].keys, v3Lore[0].image, v3Lore[1].name], [2, "Kestrel", ["Kes"], { image: "cover.png" }, "Signal Tower"]);
  assert.equal(((await loadWorld(v3Out, "en")).start.settings["official.scene"] as { cast: { image: string }[] }).cast[0]?.image, "kestrel-canyon/cover.png");
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), v3Out, games)).problems, []);

  // 4. Standalone World Info in object-map and array forms.
  const mapLore = join(root, "map-lore.json"), arrLore = join(root, "arr-lore.json");
  await writeFile(mapLore, JSON.stringify({ name: "Sunken Archive", entries: { "10": { key: ["Archive"], content: "Charts for {{char}}.", comment: "Archive" } } }));
  await writeFile(arrLore, JSON.stringify({ entries: [{ keys: ["lantern"], content: "Oil lanterns burn blue.", name: "Salt Lantern" }] }));
  const mapRes = importSillyTavern({ input: mapLore, out: join(packsDir, "sunken-archive") });
  assert.ok(mapRes.loreCount === 1 && mapRes.unsupported.some((l) => l.includes("{{char}}")));
  const arrRes = importSillyTavern({ input: arrLore, packsDir });
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), join(packsDir, "sunken-archive"), games)).problems, []);
  assert.deepEqual((await checkPack(findPacks({ packs: packsDir }), join(packsDir, arrRes.id), games)).problems, []);
});

test("rejects malformed/corrupt PNGs, symlinks, collisions, proto IDs, and keeps non-English zh-CN title intact", async (t) => {
  const root = await tempDir(t, "covel-st-bad-");
  const validPayload = Buffer.from(JSON.stringify({ name: "Aria", description: "Scout." })).toString("base64");
  const validPng = pngWithChunks([textChunk("chara", validPayload)]);
  assert.equal((extractPngCard(validPng).cardJson as { name: string }).name, "Aria");

  // PNG structural / CRC / high-bit / IDAT / zlib / IHDR bomb / trailing / base64 / UTF-8 rejections.
  const ihdrData = TINY_PNG.subarray(16, 29), idatChunk = TINY_PNG.subarray(33, TINY_PNG.length - 12);
  const badCrc = Buffer.from(validPng); badCrc[badCrc.length - 13]! ^= 0xff;
  const badTypeRaw = Buffer.from([0xc9, 0x48, 0x44, 0x52]), badTypeLen = Buffer.alloc(4), badTypeCrc = Buffer.alloc(4);
  badTypeLen.writeUInt32BE(ihdrData.length, 0); badTypeCrc.writeUInt32BE(crc32(Buffer.concat([badTypeRaw, ihdrData])), 0);
  const hugeIhdr = Buffer.from(ihdrData); hugeIhdr.writeUInt32BE(10000, 0); hugeIhdr.writeUInt32BE(10000, 4);
  const badUtf8B64 = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff, 0xfe]), Buffer.from('","description":"x"}')]).toString("base64");

  for (const [buf, pattern] of [
    [pngWithChunks([textChunk("chara", "x", "zTXt")]), /no SillyTavern/],
    [TINY_PNG.subarray(0, 16), /Truncated|Invalid/],
    [Buffer.concat([PNG_SIG, makeChunk("IDAT", Buffer.alloc(0)), makeChunk("IHDR", Buffer.alloc(0)), textChunk("chara", validPayload), makeChunk("IEND", Buffer.alloc(0))]), /IHDR/],
    [badCrc, /CRC/],
    [Buffer.concat([PNG_SIG, badTypeLen, badTypeRaw, ihdrData, badTypeCrc, idatChunk, textChunk("chara", validPayload), makeChunk("IEND", Buffer.alloc(0))]), /Invalid PNG chunk type/],
    [Buffer.concat([PNG_SIG, TINY_PNG.subarray(8, 33), makeChunk("IDAT", Buffer.alloc(0)), textChunk("chara", validPayload), idatChunk, makeChunk("IEND", Buffer.alloc(0))]), /Non-consecutive PNG IDAT/],
    [Buffer.concat([PNG_SIG, TINY_PNG.subarray(8, 33), makeChunk("IDAT", Buffer.from([0x01])), textChunk("chara", validPayload), makeChunk("IEND", Buffer.alloc(0))]), /Invalid PNG image data stream/],
    [Buffer.concat([PNG_SIG, TINY_PNG.subarray(8, 33), makeChunk("IDAT", deflateSync(Buffer.from([0]))), textChunk("chara", validPayload), makeChunk("IEND", Buffer.alloc(0))]), /Invalid PNG image data stream/],
    [Buffer.concat([PNG_SIG, makeChunk("IHDR", hugeIhdr), makeChunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 0]))), textChunk("chara", validPayload), makeChunk("IEND", Buffer.alloc(0))]), /decompressed size limit/],
    [Buffer.concat([validPng, Buffer.from([1, 2, 3])]), /Trailing bytes/],
    [pngWithChunks([textChunk("chara", "not!valid@base64")]), /Invalid base64/],
    [pngWithChunks([textChunk("chara", badUtf8B64)]), /Invalid UTF-8/],
  ] as const) assert.throws(() => extractPngCard(buf), pattern);

  // Malformed JSON, bad UTF-8, symlinks, size cap, non-empty targets, built-in & proto-ID collisions.
  const validCard = join(root, "valid.json");
  await writeFile(validCard, JSON.stringify({ name: "Last Train", description: "Locomotive.", character_book: { entries: [{ keys: ["ticket"], content: "Brass.", enabled: true, use_regex: true, priority: 40 }] } }));
  await writeFile(join(root, "bad.json"), "{not json");
  await writeFile(join(root, "empty.json"), '{"hello":"world"}');
  await writeFile(join(root, "bad-utf8.json"), Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xc3, 0x28]), Buffer.from('","description":"ok"}')]));
  await writeFile(join(root, "bad-lore.json"), Buffer.concat([Buffer.from('{"entries":[{"key":["a"],"content":"'), Buffer.from([0xff]), Buffer.from('"}]}')]));
  await writeFile(join(root, "huge.json"), ""); await truncate(join(root, "huge.json"), MAX_IMPORT_BYTES + 1);
  await symlink(validCard, join(root, "link.json"));
  await symlink(join(root, "missing.json"), join(root, "broken.json"));
  await mkdir(join(root, "real-dir")); await symlink(join(root, "real-dir"), join(root, "link-dir"));
  await mkdir(join(root, "dirty", "lore.json"), { recursive: true }); await writeFile(join(root, "dirty", "world.md"), "KEEP\n");

  assert.throws(() => importSillyTavern({ input: join(root, "bad.json"), out: join(root, "o1") }), /valid JSON or PNG/);
  assert.throws(() => importSillyTavern({ input: join(root, "empty.json"), out: join(root, "o2") }), /neither a SillyTavern/);
  assert.throws(() => importSillyTavern({ input: join(root, "bad-utf8.json"), out: join(root, "o3") }), /Invalid UTF-8/);
  assert.throws(() => importSillyTavern({ input: validCard, lorebook: join(root, "bad-lore.json"), out: join(root, "o4") }), /Invalid UTF-8/);
  assert.throws(() => importSillyTavern({ input: join(root, "huge.json"), out: join(root, "o5") }), /byte limit/);
  assert.throws(() => importSillyTavern({ input: join(root, "link.json"), out: join(root, "o6") }), /regular file/);
  assert.throws(() => importSillyTavern({ input: join(root, "broken.json"), out: join(root, "o7") }), /regular file/);
  assert.throws(() => importSillyTavern({ input: validCard, out: join(root, "link-dir", "p") }), /symbolic link/);
  assert.throws(() => importSillyTavern({ input: validCard, out: root, id: "../escape" }), /Invalid pack id/);
  assert.throws(() => importSillyTavern({ input: validCard, out: join(root, "dirty") }), /not empty/);
  assert.equal(readFileSync(join(root, "dirty", "world.md"), "utf8"), "KEEP\n");

  const packsDir = join(root, "packs");
  assert.throws(() => importSillyTavern({ input: validCard, packsDir, id: "last-train" }), /built-in world/);
  const auto = importSillyTavern({ input: validCard, packsDir });
  assert.equal(auto.id, "last-train-2");
  assert.ok(auto.unsupported.includes("lorebook use_regex") && !auto.unsupported.includes("lorebook priority"));
  assert.throws(() => importSillyTavern({ input: validCard, out: join(packsDir, auto.id) }), /already contains world\.json/);

  for (const badId of ["__proto__", "constructor", "prototype", "CONSTRUCTOR"]) {
    assert.throws(() => importSillyTavern({ input: validCard, packsDir, id: badId }), /Invalid pack id/);
    assert.throws(() => importSillyTavern({ input: validCard, out: join(packsDir, badId) }), /valid pack id/);
  }
  const ctorCard = join(root, "ctor.json");
  await writeFile(ctorCard, JSON.stringify({ name: "Constructor", description: "Builds arches." }));
  assert.equal(importSillyTavern({ input: ctorCard, packsDir }).id, "constructor-2");

  // Non-English zh-CN isolation + CLI displays Chinese title under --language en + empty target dir works.
  const zhCard = join(root, "zh.json");
  await writeFile(zhCard, JSON.stringify({ name: "\u96fe\u57ce\u4f7f\u8005", description: "\u63d0\u706f\u7a7f\u884c\u3002" }));
  const zhPacks = join(root, "packs-zh"), zhDir = join(zhPacks, "mist-zh");
  const zhRes = importSillyTavern({ input: zhCard, out: zhDir, language: "zh-CN" });
  assert.ok(zhRes.files.includes("world.zh-CN.md"));
  assert.equal((await loadWorld(zhDir, "en")).title, "\u96fe\u57ce\u4f7f\u8005");
  const zhCli = spawnSync(process.execPath, ["cli/play.ts", "--packs", zhPacks, "--games", join(root, "zh.db"), "--models", join(root, "none.json"), "--demo", "--new", "--world", "mist-zh", "--language", "en"], { cwd: REPO_ROOT, input: "/quit\n", encoding: "utf8" });
  assert.equal(zhCli.status, 0, zhCli.stderr);
  assert.match(zhCli.stdout, /\u96fe\u57ce\u4f7f\u8005 \(--game mist-zh/);
  const emptyDir = join(root, "empty-target");
  await mkdir(emptyDir, { recursive: true });
  assert.equal(importSillyTavern({ input: zhCard, out: emptyDir, language: "en" }).id, "empty-target");
});

test("POST /packs/import-sillytavern enforces auth/CSRF/public-403/pack_too_large and case-sensitive lore keys work in official.lore", async (t) => {
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-web-st-");
  const packsDir = join(root, "packs");
  await mkdir(packsDir, { recursive: true });
  const prog = await createProgram({ games: join(root, "games.db"), packs: packsDir, models: join(root, "none.json") });
  clean.add(() => prog.close());
  const priv = await startWeb(clean, { ...prog, password: "secret" });
  const visitors = await createPublicVisitors({});
  clean.add(() => visitors.disposeAll());
  const pub = await startWeb(clean, { public: visitors });
  const auth = { authorization: `Basic ${Buffer.from(":secret").toString("base64")}` };

  const png = pngWithChunks([textChunk("ccv3", Buffer.from(JSON.stringify({ spec: "chara_card_v3", data: { name: "Mariner Lin", description: "{{char}} tends the beacon.", first_mes: "Lin raises the shutter.", alternate_greetings: ["Drydock."] } })).toString("base64"))]);
  const loreJson = JSON.stringify({ entries: [{ keys: ["beacon"], secondary_keys: ["lens"], priority: 25, tags: ["harbor"], content: "Fresnel lens.", name: "Beacon Lens" }] });

  assert.equal((await priv.post("/packs/import-sillytavern", {})).status, 401);
  assert.equal((await priv.post("/packs/import-sillytavern", {}, { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await pub.post("/packs/import-sillytavern", { filename: "lin.png", contentBase64: png.toString("base64") })).status, 403);
  assert.equal((await priv.post("/packs/import-sillytavern", { filename: "lin.png", contentBase64: "not!valid" }, auth)).status, 400);
  const conflict = await priv.post("/packs/import-sillytavern", { filename: "lin.png", contentBase64: png.toString("base64"), id: "mistport" }, auth);
  assert.equal(conflict.status === 409 && !conflict.text.includes(root), true);

  // Oversized HTTP Content-Length AND oversized decoded base64 both return 413 pack_too_large (never save_too_large).
  const overHttp = await rawHttp(priv.port, { path: "/packs/import-sillytavern", headers: { host: `localhost:${priv.port}`, origin: priv.base, ...auth, "content-type": "application/json", "content-length": String(MAX_IMPORT_BYTES * 4) }, body: "{}" });
  assert.deepEqual([overHttp.status, (JSON.parse(overHttp.body) as { error: { code: string } }).error.code], [413, "pack_too_large"]);
  const overCard = await priv.post("/packs/import-sillytavern", { filename: "huge.json", contentBase64: Buffer.alloc(MAX_IMPORT_BYTES + 3, 0x61).toString("base64") }, auth);
  assert.deepEqual([overCard.status, overCard.body.error.code], [413, "pack_too_large"]);

  const ok = await priv.post("/packs/import-sillytavern", { filename: "../evil/lin.png", contentBase64: png.toString("base64"), lorebookFilename: "extra.json", lorebookBase64: Buffer.from(loreJson).toString("base64"), language: "en" }, auth);
  assert.deepEqual([ok.status, ok.body.id, ok.body.loreCount, ok.body.hasCover], [201, "mariner-lin", 2, true]);
  assert.equal((await priv.get("/start", auth)).body.worlds.find((w: { id: string }) => w.id === "mariner-lin")?.cover, "mariner-lin/cover.png");

  // Case-sensitive primary & secondary lore keys preserved and matched in official.lore facts@1/tell.
  const casePath = join(root, "case-lore.json"), caseOut = join(packsDir, "case-book");
  await writeFile(casePath, JSON.stringify({ name: "Case Book", entries: [{ name: "US", keys: ["us", "US", "us"], case_sensitive: true, secondary_keys: ["c", "C", "c"], content: "Exact." }, { name: "Vault", keys: ["vault", "VAULT"], secondary_keys: ["key", "KEY"], content: "Insensitive." }] }));
  importSillyTavern({ input: casePath, out: caseOut });
  const entries = JSON.parse(readFileSync(join(caseOut, "lore.json"), "utf8"));
  assert.deepEqual([entries[0].caseSensitive, entries[0].keys, entries[0].secondaryKeys], [true, ["us"], ["c", "C"]]);
  assert.deepEqual([entries[1].caseSensitive, entries[1].keys, entries[1].secondaryKeys], [undefined, [], ["key"]]);

  const loreSettings = (await loadWorld(caseOut, "en")).start.settings["official.lore"]!;
  let told: Record<string, string> = {};
  const probe = definePlugin({ id: "test.probe", uses: { facts: every(facts) } }).provide(main, {
    takeOver: async () => null, async respond({ text }, ctx) { told = Object.assign({}, ...(await Promise.all(ctx.use.facts.map((f) => f.tell({ news: text, before: "" }))))); return null; },
  });
  const hit = async (text: string) => {
    const g = await createKernel({ plugins: [storageMemory(), lorePlugin, probe] }).create({ id: "cg", main: "test.probe", plugins: ["test.probe", "official.lore"], settings: { "official.lore": loreSettings } });
    await g.call("main@1/respond", { text });
    return told;
  };
  assert.equal("lore/us" in (await hit("us C")), true);
  assert.equal("lore/us" in (await hit("US c")), true);
  assert.equal("lore/us" in (await hit("Us C")), false);
  assert.equal("lore/us" in (await hit("us x")), false);
  assert.equal("lore/us" in (await hit("US x")), false);
  assert.equal("lore/vault" in (await hit("vAuLt KeY")), true);
});
