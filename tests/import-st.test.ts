import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { createKernel, definePlugin, every, main } from "#kernel";
import { facts } from "#contracts/facts";
import { MAX_IMPORT_BYTES, importSillyTavern } from "../cli/import-st.ts";
import { findPacks } from "../cli/packs.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import { extractPngCard } from "../cli/st-png.ts";
import lorePlugin from "../plugins/lore/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { createWeb } from "../web/server.ts";
import { cleanup, closeHttp } from "./cleanup.ts";
import { createPublicVisitors } from "../web/visitors.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

// Minimal valid 1x1 transparent PNG bytes.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4, 8), data])), 0);
  return Buffer.concat([header, data, crc]);
}

function pngWithChunks(extra: Buffer[]): Buffer {
  // Insert extra chunks immediately before the 12-byte IEND chunk at the end of TINY_PNG.
  const iendStart = TINY_PNG.length - 12;
  return Buffer.concat([TINY_PNG.subarray(0, iendStart), ...extra, TINY_PNG.subarray(iendStart)]);
}

function textChunk(keyword: string, value: string, type: "tEXt" | "zTXt" = "tEXt"): Buffer {
  return makeChunk(type, Buffer.concat([Buffer.from(keyword, "latin1"), Buffer.from([0]), Buffer.from(value, "latin1")]));
}

function runCli(script: string, args: string[], input = "") {
  return spawnSync(process.execPath, [script, ...args], { cwd: REPO_ROOT, input, encoding: "utf8" });
}

test("imports v1 JSON card into a playable pure-data pack passing pack check", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-st-v1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cardPath = join(root, "v1.json");
  await writeFile(
    cardPath,
    JSON.stringify({
      name: "Captain Mora",
      description: "{{char}} captains a rusted river barge through the fog.",
      personality: "Blunt, practical, loyal to her crew.",
      scenario: "{{user}} asks {{char}} for passage before the ice closes.",
      first_mes: "Mora leans over the rail. \"You carrying coin or trouble?\"",
      mes_example: "<START>\n{{user}}: How far to Salt Bend?\n{{char}}: Three bells if the fog lifts.",
    }),
  );

  const outDir = join(root, "packs", "captain-mora");
  const result = importSillyTavern({ input: cardPath, out: outDir });
  assert.equal(result.id, "captain-mora");
  assert.equal(result.hasCover, false);
  assert.equal(result.loreCount, 1);
  assert.deepEqual(result.unsupported, []);

  // Verify pure-data output only (zero code files).
  const files = readdirSync(outDir);
  assert.equal(files.some((f) => /\.[cm]?[jt]s$/.test(f)), false);
  const worldMd = readFileSync(join(outDir, "world.md"), "utf8");
  assert.ok(worldMd.includes("Captain Mora captains a rusted river barge"));
  assert.ok(worldMd.includes("the player asks Captain Mora"));

  const games = join(root, "games.db");
  const check = runCli("cli/pack.ts", ["--packs", join(root, "packs"), "--games", games, "check", outDir]);
  assert.equal(check.status, 0, check.stderr || check.stdout);
  assert.equal(check.stderr, "");

  const play = runCli(
    "cli/play.ts",
    ["--packs", join(root, "packs"), "--games", games, "--models", join(root, "models.json"), "--demo", "--new", "--world", outDir, "--language", "en"],
    "Offer two silver coins\n/undo\n/quit\n",
  );
  assert.equal(play.status, 0, play.stderr);
  assert.doesNotMatch(play.stdout, /^\s*!/m);
  assert.match(play.stdout, /Offer two silver coins/);
  assert.match(play.stdout, /Back to before your last action/);
});

test("imports v2 JSON card with embedded character_book and lists unsupported fields", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-st-v2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cardPath = join(root, "v2.json");
  await writeFile(
    cardPath,
    JSON.stringify({
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name: "Sera Voss",
        description: "{{char}} runs the clockwork observatory. {{random:a,b}}",
        personality: "Curious and restless.",
        scenario: "The brass dome jams before an eclipse.",
        first_mes: "Sera waves a wrench from the catwalk.",
        system_prompt: "Keep descriptions crisp.",
        creator_notes: "SECRET_CREATOR_NOTE_SHOULD_NOT_APPEAR",
        alternate_greetings: ["Second greeting", "Third greeting"],
        tags: ["steampunk", "mystery"],
        creator: "AuthorX",
        extensions: { regex_scripts: [{ findRegex: "/foo/", replaceString: "SCRIPT_BODY_SECRET" }] },
        character_book: {
          scan_depth: 5,
          token_budget: 256,
          recursive_scanning: true,
          entries: [
            {
              keys: ["observatory", "/eclipse.*/i"],
              secondary_keys: ["brass"],
              case_sensitive: true,
              priority: 80,
              tags: ["astronomy", "clockwork"],
              content: "The Clockwork Observatory tracks three moons for {{char}}.",
              enabled: true,
              name: "Clockwork Observatory",
              insertion_order: 50,
              position: "before_char",
              extensions: { depth: 2 },
            },
            {
              keys: ["disabled"],
              content: "Should be skipped.",
              enabled: false,
            },
            {
              keys: [],
              content: "Always active background rule.",
              enabled: true,
              constant: true,
              comment: "Three Moons",
            },
            {
              keys: ["/regex-only/"],
              content: "No literal key remains.",
              enabled: true,
            },
          ],
        },
      },
    }),
  );

  const outDir = join(root, "packs", "sera-voss");
  const result = importSillyTavern({ input: cardPath, out: outDir });
  assert.equal(result.loreCount, 3); // Sera Voss + Observatory + Three Moons

  const worldMd = readFileSync(join(outDir, "world.md"), "utf8");
  const worldJson = JSON.parse(readFileSync(join(outDir, "world.json"), "utf8")) as {
    first?: string; plugins: string[];
    settings: { "official.character"?: { questions: { id: string; title: string; options: { id: string; tell: string }[] }[] } };
  };
  const loreJson = readFileSync(join(outDir, "lore.json"), "utf8");
  const loreParsed = JSON.parse(loreJson) as { name: string; secondaryKeys?: string[]; caseSensitive?: boolean; priority?: number; tags?: string[] }[];
  assert.equal(worldMd.includes("SECRET_CREATOR_NOTE_SHOULD_NOT_APPEAR"), false);
  assert.equal(worldMd.includes("SCRIPT_BODY_SECRET"), false);
  assert.equal(worldMd.includes("{{random"), false);
  assert.equal(worldJson.first, "official.character");
  assert.ok(worldJson.plugins.includes("official.character"));
  assert.equal(worldJson.settings["official.character"]?.questions[0]?.options.length, 3);
  assert.match(worldJson.settings["official.character"]!.questions[0]!.options[1]!.tell, /Second greeting/);
  assert.deepEqual(loreParsed[0]?.tags, ["steampunk", "mystery"]);
  const obs = loreParsed.find((e) => e.name === "Clockwork Observatory");
  assert.deepEqual(obs?.secondaryKeys, ["brass"]);
  assert.equal(obs?.caseSensitive, true);
  assert.equal(obs?.priority, 80);
  assert.deepEqual(obs?.tags, ["astronomy", "clockwork"]);
  assert.match(loreJson, /Three Moons/);

  const report = result.unsupported.join("\n");
  for (const expected of [
    "creator_notes",
    "card extensions (regex_scripts)",
    "executable SillyTavern macros",
    "system_prompt / post_history_instructions",
    "lorebook scan_depth",
    "lorebook token_budget",
    "lorebook recursive_scanning",
    "regex lorebook keys (2 omitted)",
    "disabled lorebook entries (1 skipped)",
    "non-constant lorebook entries without literal keys (1 skipped)",
  ]) {
    assert.ok(report.includes(expected), `expected unsupported report to include "${expected}", got:\n${report}`);
  }
  assert.equal(report.includes("alternate_greetings"), false, "alternate_greetings are now mapped to official.character");
  assert.equal(report.includes("secondary_keys"), false, "secondary_keys are now preserved in official.lore");
  assert.equal(report.includes("SCRIPT_BODY_SECRET"), false, "must list extension keys without dumping bodies");

  const check = runCli("cli/pack.ts", ["--packs", join(root, "packs"), "--games", join(root, "games.db"), "check", outDir]);
  assert.equal(check.status, 0, check.stderr || check.stdout);
});

test("imports v3 PNG card preferring ccv3, strips metadata from cover.png, and merges --lorebook", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-st-png-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const v2Payload = Buffer.from(
    JSON.stringify({ spec: "chara_card_v2", data: { name: "Old Name", description: "Old" } }),
    "utf8",
  ).toString("base64");
  const v3Payload = Buffer.from(
    JSON.stringify({
      spec: "chara_card_v3",
      spec_version: "3.0",
      data: {
        name: "Kestrel",
        nickname: "Kes",
        description: "{{char}} maps ruined towers.",
        scenario: "A signal lamp flickers across the canyon.",
        first_mes: "Kestrel hands you a spyglass.",
        group_only_greetings: ["Group hello"],
        assets: [{ type: "icon", uri: "ccdefault:", name: "main", ext: "png" }],
        creator_notes: "HIDDEN_PNG_NOTE_DO_NOT_KEEP",
      },
    }),
    "utf8",
  ).toString("base64");

  const pngPath = join(root, "kestrel.png");
  await writeFile(pngPath, pngWithChunks([textChunk("chara", v2Payload), textChunk("ccv3", v3Payload)]));

  const lorePath = join(root, "world-info.json");
  await writeFile(
    lorePath,
    JSON.stringify({
      entries: {
        "0": {
          key: ["Signal Tower", "tower"],
          content: "The Signal Tower relays weather warnings to {{char}}.",
          comment: "Signal Tower",
          disable: false,
          probability: 80,
          useProbability: true,
          sticky: 3,
        },
        "1": {
          key: ["ignored"],
          content: "Disabled via World Info flag.",
          disable: true,
        },
      },
    }),
  );

  const packsDir = join(root, "packs");
  const cli = runCli("cli/pack.ts", [
    "import-sillytavern",
    pngPath,
    "--out",
    packsDir,
    "--id",
    "kestrel-canyon",
    "--lorebook",
    lorePath,
  ]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Kestrel/);
  assert.match(cli.stdout, /kestrel-canyon/);

  const outDir = join(packsDir, "kestrel-canyon");
  assert.ok(existsSync(join(outDir, "cover.png")));
  const coverBytes = readFileSync(join(outDir, "cover.png"));
  assert.equal(coverBytes.toString("latin1").includes("tEXt"), false, "cover.png must strip tEXt chunks");
  assert.equal(coverBytes.toString("latin1").includes("ccv3"), false);
  assert.equal(coverBytes.toString("latin1").includes("HIDDEN_PNG_NOTE"), false);

  const lore = JSON.parse(readFileSync(join(outDir, "lore.json"), "utf8")) as { name: string; keys: string[]; image?: { image: string } }[];
  assert.equal(lore.length, 2);
  assert.equal(lore[0]!.name, "Kestrel");
  assert.deepEqual(lore[0]!.keys, ["Kes"]);
  assert.deepEqual(lore[0]!.image, { image: "cover.png" });
  assert.equal(lore[1]!.name, "Signal Tower");

  const manifest = JSON.parse(readFileSync(join(outDir, "world.json"), "utf8")) as {
    plugins: string[];
    settings: { "official.scene"?: { cast: { id: string; image: { image: string } }[]; start: { present: string[] } } };
  };
  assert.ok(manifest.plugins.includes("official.scene"));
  assert.deepEqual(manifest.settings["official.scene"]?.cast[0]?.image, { image: "cover.png" });
  assert.deepEqual(manifest.settings["official.scene"]?.start.present, ["kestrel"]);
  const loaded = await loadWorld(outDir, "en");
  assert.equal((loaded.start.settings?.["official.scene"] as { cast: { image: string }[] }).cast[0]?.image, "kestrel-canyon/cover.png");

  const check = runCli("cli/pack.ts", ["--packs", packsDir, "--games", join(root, "games.db"), "check", outDir]);
  assert.equal(check.status, 0, check.stderr || check.stdout);
});

test("imports standalone World Info lorebooks in object-map and array forms", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-st-lore-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const mapLore = join(root, "map-lore.json");
  await writeFile(
    mapLore,
    JSON.stringify({
      name: "Sunken Archive",
      entries: {
        "10": { key: ["Archive"], content: "The Sunken Archive holds flooded charts for {{char}}.", comment: "Archive" },
      },
    }),
  );
  const outMap = join(root, "packs", "sunken-archive");
  const mapRes = importSillyTavern({ input: mapLore, out: outMap });
  assert.equal(mapRes.loreCount, 1);
  assert.ok(mapRes.unsupported.some((line) => line.includes("{{char}}")));
  assert.equal(runCli("cli/pack.ts", ["--packs", join(root, "packs"), "--games", join(root, "g1.db"), "check", outMap]).status, 0);

  const arrLore = join(root, "arr-lore.json");
  await writeFile(
    arrLore,
    JSON.stringify({
      entries: [
        { keys: ["lantern"], content: "Oil lanterns burn blue near salt vents.", name: "Salt Lantern" },
      ],
    }),
  );
  const packsDir = join(root, "packs2");
  const cli = runCli("cli/pack.ts", ["--packs", packsDir, "import-sillytavern", arrLore]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(existsSync(join(packsDir, "arr-lore", "world.json")));
  assert.equal(runCli("cli/pack.ts", ["--packs", packsDir, "--games", join(root, "g2.db"), "check", join(packsDir, "arr-lore")]).status, 0);
});

test("rejects malformed inputs, compressed-only PNGs, symlinks, path traversal, and overwrites", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-st-bad-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Compressed-only PNG chunk rejected without decompressing.
  const ztxtPng = pngWithChunks([textChunk("chara", "compressed-bytes", "zTXt")]);
  assert.throws(() => extractPngCard(ztxtPng), /no SillyTavern ccv3 or chara tEXt chunk/);

  // Malformed JSON rejected.
  const badJson = join(root, "bad.json");
  await writeFile(badJson, "{not json");
  assert.throws(() => importSillyTavern({ input: badJson, out: join(root, "out-bad") }), /valid JSON or PNG/);

  // Non-card JSON rejected.
  const emptyObj = join(root, "empty.json");
  await writeFile(emptyObj, JSON.stringify({ hello: "world" }));
  assert.throws(() => importSillyTavern({ input: emptyObj, out: join(root, "out-empty") }), /neither a SillyTavern/);

  // Symlink input rejected.
  const validCard = join(root, "valid.json");
  await writeFile(validCard, JSON.stringify({ name: "Ash", description: "A traveler." }));
  const linkCard = join(root, "link.json");
  await symlink(validCard, linkCard);
  assert.throws(() => importSillyTavern({ input: linkCard, out: join(root, "out-link") }), /regular file/);

  // Path traversal in --id rejected.
  assert.throws(() => importSillyTavern({ input: validCard, out: root, id: "../escape" }), /Invalid pack id/);

  // Symlink output parent rejected.
  const realDir = join(root, "real-dir");
  await mkdir(realDir);
  const linkDir = join(root, "link-dir");
  await symlink(realDir, linkDir);
  assert.throws(() => importSillyTavern({ input: validCard, out: join(linkDir, "pack") }), /symbolic link/);

  // Truncated PNG rejected cleanly.
  assert.throws(() => extractPngCard(TINY_PNG.subarray(0, 16)), /Truncated|Invalid/);

  // Oversized input file rejected before reading into memory.
  const hugePath = join(root, "huge.json");
  await writeFile(hugePath, "");
  await truncate(hugePath, MAX_IMPORT_BYTES + 1);
  assert.throws(() => importSillyTavern({ input: hugePath, out: join(root, "out-huge") }), /byte limit/);

  // Existing world.json not overwritten.
  const existing = join(root, "existing-pack");
  importSillyTavern({ input: validCard, out: existing });
  assert.throws(() => importSillyTavern({ input: validCard, out: existing }), /already contains world\.json/);
});

test("rejects corrupted PNG structure/CRC/base64 and invalid UTF-8 bytes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-st-corrupt-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const validPayload = Buffer.from(JSON.stringify({ name: "Aria", description: "Scout." }), "utf8").toString("base64");
  const validPng = pngWithChunks([textChunk("chara", validPayload)]);
  assert.equal((extractPngCard(validPng).cardJson as { name: string }).name, "Aria");

  // Empty IDAT before empty IHDR (corrupt chunk order and headers).
  const badOrder = Buffer.concat([
    PNG_SIG,
    makeChunk("IDAT", Buffer.alloc(0)),
    makeChunk("IHDR", Buffer.alloc(0)),
    textChunk("chara", validPayload),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
  assert.throws(() => extractPngCard(badOrder), /IHDR/);

  // Bad CRC on tEXt chunk.
  const badCrc = Buffer.from(validPng);
  badCrc[badCrc.length - 13]! ^= 0xff;
  assert.throws(() => extractPngCard(badCrc), /CRC/);

  // R2 #7a: High-bit chunk type (0xC9 0x48 0x44 0x52 with valid CRC) must NOT decode as "IHDR".
  const ihdrData = TINY_PNG.subarray(16, 29);
  const badTypeRaw = Buffer.from([0xc9, 0x48, 0x44, 0x52]);
  const badTypeLen = Buffer.alloc(4);
  badTypeLen.writeUInt32BE(ihdrData.length, 0);
  const badTypeCrc = Buffer.alloc(4);
  badTypeCrc.writeUInt32BE(crc32(Buffer.concat([badTypeRaw, ihdrData])), 0);
  const highBitPng = Buffer.concat([
    PNG_SIG,
    badTypeLen,
    badTypeRaw,
    ihdrData,
    badTypeCrc,
    TINY_PNG.subarray(33, TINY_PNG.length - 12),
    textChunk("chara", validPayload),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
  assert.throws(() => extractPngCard(highBitPng), /Invalid PNG chunk type/);

  // R2 #7b: Empty IDAT followed by tEXt then another IDAT is rejected as non-consecutive IDAT.
  const idatChunk = TINY_PNG.subarray(33, TINY_PNG.length - 12);
  const splitEmptyIdat = Buffer.concat([
    PNG_SIG,
    TINY_PNG.subarray(8, 33),
    makeChunk("IDAT", Buffer.alloc(0)),
    textChunk("chara", validPayload),
    idatChunk,
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
  assert.throws(() => extractPngCard(splitEmptyIdat), /Non-consecutive PNG IDAT/);

  // R2 #7c: Invalid compressed IDAT stream (single byte 0x01) is rejected despite valid CRC.
  const corruptIdat = Buffer.concat([
    PNG_SIG,
    TINY_PNG.subarray(8, 33),
    makeChunk("IDAT", Buffer.from([0x01])),
    textChunk("chara", validPayload),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
  assert.throws(() => extractPngCard(corruptIdat), /Invalid PNG image data stream/);

  // R2 #7d: Valid zlib stream whose decoded bytes mismatch IHDR or exceed size limit is rejected.
  const truncatedZlib = Buffer.concat([
    PNG_SIG,
    TINY_PNG.subarray(8, 33),
    makeChunk("IDAT", deflateSync(Buffer.from([0]))),
    textChunk("chara", validPayload),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
  assert.throws(() => extractPngCard(truncatedZlib), /Invalid PNG image data stream/);

  // R2 #7e: Oversized IHDR dimensions exceeding decompressed limit are rejected before inflating.
  const hugeIhdr = Buffer.from(ihdrData);
  hugeIhdr.writeUInt32BE(10000, 0);
  hugeIhdr.writeUInt32BE(10000, 4);
  const bombPng = Buffer.concat([
    PNG_SIG,
    makeChunk("IHDR", hugeIhdr),
    makeChunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 0]))),
    textChunk("chara", validPayload),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
  assert.throws(() => extractPngCard(bombPng), /decompressed size limit/);

  // Trailing bytes after IEND.
  assert.throws(() => extractPngCard(Buffer.concat([validPng, Buffer.from([1, 2, 3])])), /Trailing bytes/);

  // Invalid base64 characters in character chunk.
  const badB64 = pngWithChunks([textChunk("chara", "not!valid@base64")]);
  assert.throws(() => extractPngCard(badB64), /Invalid base64/);

  // Invalid UTF-8 inside valid base64 in PNG chunk.
  const badUtf8B64 = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff, 0xfe]), Buffer.from('","description":"x"}')]).toString("base64");
  assert.throws(() => extractPngCard(pngWithChunks([textChunk("chara", badUtf8B64)])), /Invalid UTF-8/);

  // Invalid UTF-8 bytes in JSON card and lorebook files.
  const badCardPath = join(root, "bad-utf8.json");
  await writeFile(badCardPath, Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xc3, 0x28]), Buffer.from('","description":"ok"}')]));
  assert.throws(() => importSillyTavern({ input: badCardPath, out: join(root, "out-utf8") }), /Invalid UTF-8/);

  const goodCard = join(root, "good.json");
  await writeFile(goodCard, JSON.stringify({ name: "Nora", description: "Keeper." }));
  const badLorePath = join(root, "bad-lore.json");
  await writeFile(badLorePath, Buffer.concat([Buffer.from('{"entries":[{"key":["a"],"content":"'), Buffer.from([0xff]), Buffer.from('"}]}')]));
  assert.throws(() => importSillyTavern({ input: goodCard, lorebook: badLorePath, out: join(root, "out-utf8-lore") }), /Invalid UTF-8/);
});

test("refuses non-empty targets without partial writes, resolves built-in collisions, isolates non-English files, and reports use_regex/priority", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-st-safe-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const cardPath = join(root, "card.json");
  await writeFile(cardPath, JSON.stringify({
    name: "Last Train",
    description: "A midnight locomotive across salt flats.",
    character_book: {
      entries: [
        { keys: ["ticket"], content: "Stamped in brass.", enabled: true, use_regex: true, priority: 40 },
      ],
    },
  }));

  // Non-empty directory with existing world.md and a lore.json directory stays completely untouched.
  const dirtyDir = join(root, "dirty-target");
  await mkdir(join(dirtyDir, "lore.json"), { recursive: true });
  await writeFile(join(dirtyDir, "world.md"), "KEEP_EXISTING_WORLD\n");
  assert.throws(() => importSillyTavern({ input: cardPath, out: dirtyDir }), /not empty/);
  assert.equal(readFileSync(join(dirtyDir, "world.md"), "utf8"), "KEEP_EXISTING_WORLD\n");
  assert.equal(existsSync(join(dirtyDir, "world.json")), false);
  assert.equal(readdirSync(root).some((f) => f.startsWith(".covel-import-")), false);

  // Existing plugin directory is refused.
  const pluginDir = join(root, "plugin-target");
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "plugin.json"), "{}");
  assert.throws(() => importSillyTavern({ input: cardPath, out: pluginDir }), /not empty/);

  // Explicit built-in world id collision is refused.
  assert.throws(() => importSillyTavern({ input: cardPath, packsDir: join(root, "packs"), id: "last-train" }), /built-in world/);
  assert.throws(() => importSillyTavern({ input: cardPath, out: join(root, "packs", "last-train") }), /built-in world/);

  // Auto-generated id into --packs suffixes past built-in "last-train" and discovers cleanly, preserves priority, and reports use_regex.
  const packsDir = join(root, "packs");
  const auto = importSillyTavern({ input: cardPath, packsDir });
  assert.equal(auto.id, "last-train-2");
  assert.ok(auto.unsupported.includes("lorebook use_regex"), `missing use_regex in ${auto.unsupported}`);
  assert.equal(auto.unsupported.includes("lorebook priority"), false, "priority is now preserved");
  const autoLore = JSON.parse(readFileSync(join(packsDir, "last-train-2", "lore.json"), "utf8")) as { name: string; priority?: number }[];
  assert.equal(autoLore.find((e) => e.name === "ticket")?.priority, 40);
  const discovered = findPacks({ packs: packsDir });
  assert.equal(discovered.errors.size, 0, JSON.stringify([...discovered.errors]));
  assert.ok(discovered.worlds.has("last-train-2"));

  // Non-English import writes dedicated language files (no shared en mapping) and still loads under en UI language.
  const zhCard = join(root, "zh.json");
  await writeFile(zhCard, JSON.stringify({ name: "\u96fe\u57ce\u4f7f\u8005", description: "\u63d0\u706f\u7a7f\u884c\u3002" }));
  const zhDir = join(root, "packs-zh", "mist-zh");
  const zhRes = importSillyTavern({ input: zhCard, out: zhDir, language: "zh-CN" });
  const manifest = JSON.parse(readFileSync(join(zhDir, "world.json"), "utf8")) as {
    title: Record<string, string>;
    settings: { "official.narrator": { world: { file: Record<string, string> } }; "official.lore": { entries: { file: Record<string, string> } } };
  };
  assert.deepEqual(Object.keys(manifest.title), ["zh-CN"]);
  assert.deepEqual(manifest.settings["official.narrator"].world.file, { "zh-CN": "world.zh-CN.md" });
  assert.deepEqual(manifest.settings["official.lore"].entries.file, { "zh-CN": "lore.zh-CN.json" });
  assert.ok(zhRes.files.includes("world.zh-CN.md"));
  const loadedInEn = await loadWorld(zhDir, "en");
  assert.equal(loadedInEn.title, "\u96fe\u57ce\u4f7f\u8005");
  assert.ok(String(loadedInEn.start.settings?.["official.narrator"]?.world ?? "").includes("\u63d0\u706f\u7a7f\u884c"));

  // R2 #8: CLI start under --language en displays the actual Chinese title (not slug) alongside playable prose.
  const zhCli = runCli(
    "cli/play.ts",
    ["--packs", join(root, "packs-zh"), "--games", join(root, "zh-cli.db"), "--models", join(root, "none.json"), "--demo", "--new", "--world", "mist-zh", "--language", "en"],
    "/quit\n",
  );
  assert.equal(zhCli.status, 0, zhCli.stderr);
  assert.match(zhCli.stdout, /\u96fe\u57ce\u4f7f\u8005 \(--game mist-zh/);

  // Empty pre-existing directory can be published atomically.
  const emptyDir = join(root, "empty-target");
  await mkdir(emptyDir, { recursive: true });
  const emptyRes = importSillyTavern({ input: zhCard, out: emptyDir, language: "en" });
  assert.equal(emptyRes.id, "empty-target");
  assert.ok(existsSync(join(emptyDir, "world.json")));

  // Prototype-pollution pack IDs are rejected both via --id and --out folder name, and auto-id suffixes past them.
  const protoPacks = join(root, "packs-proto");
  for (const badId of ["__proto__", "constructor", "prototype", "CONSTRUCTOR"]) {
    assert.throws(() => importSillyTavern({ input: zhCard, packsDir: protoPacks, id: badId }), /Invalid pack id/);
    assert.throws(() => importSillyTavern({ input: zhCard, out: join(protoPacks, badId) }), /valid pack id/);
    assert.equal(existsSync(join(protoPacks, badId)), false);
  }
  const ctorCard = join(root, "ctor.json");
  await writeFile(ctorCard, JSON.stringify({ name: "Constructor", description: "Builds stone arches." }));
  const ctorAuto = importSillyTavern({ input: ctorCard, packsDir: protoPacks });
  assert.equal(ctorAuto.id, "constructor-2");

  // Broken symlink input fails with regular-file error (single lstatSync, never misreported as missing file).
  const brokenLink = join(root, "dangling-card.json");
  await symlink(join(root, "does-not-exist.json"), brokenLink);
  assert.throws(() => importSillyTavern({ input: brokenLink, out: join(root, "broken-out") }), /regular file/);
});

test("POST /packs/import-sillytavern imports PNG card + lorebook in private mode and enforces auth, CSRF, bounds, and public 403", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-web-st-"));
  clean.dir(root);
  const packsDir = join(root, "packs");
  await mkdir(packsDir, { recursive: true });
  const prog = await createProgram({ games: join(root, "games.db"), packs: packsDir, models: join(root, "missing.json") });
  clean.add(() => prog.close());
  const privServer = createWeb({ ...prog, password: "secret" });
  const pubVisitors = await createPublicVisitors({});
  clean.add(() => pubVisitors.disposeAll());
  const pubServer = createWeb({ public: pubVisitors });
  await new Promise<void>((r) => privServer.listen(0, "127.0.0.1", () => r()));
  await new Promise<void>((r) => pubServer.listen(0, "127.0.0.1", () => r()));
  clean.add(() => Promise.all([closeHttp(privServer), closeHttp(pubServer)]));

  const privUrl = `http://127.0.0.1:${(privServer.address() as AddressInfo).port}`;
  const pubUrl = `http://127.0.0.1:${(pubServer.address() as AddressInfo).port}`;
  const auth = { authorization: `Basic ${Buffer.from(":secret").toString("base64")}`, "content-type": "application/json" };

  const cardPayload = Buffer.from(JSON.stringify({
    spec: "chara_card_v3",
    data: {
      name: "Mariner Lin",
      description: "{{char}} tends the harbor beacon.",
      first_mes: "Lin raises the shutter.",
      alternate_greetings: ["Lin waits by the drydock."],
    },
  }), "utf8").toString("base64");
  const png = pngWithChunks([textChunk("ccv3", cardPayload)]);
  const loreJson = JSON.stringify({
    entries: [{ keys: ["beacon"], secondary_keys: ["lens"], priority: 25, tags: ["harbor"], content: "The Fresnel lens turns on brass gears.", name: "Beacon Lens" }],
  });

  // Auth, CSRF, and public-mode protections.
  assert.equal((await fetch(`${privUrl}/packs/import-sillytavern`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  assert.equal((await fetch(`${privUrl}/packs/import-sillytavern`, { method: "POST", headers: { ...auth, "sec-fetch-site": "cross-site" }, body: "{}" })).status, 403);
  assert.equal((await fetch(`${pubUrl}/packs/import-sillytavern`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ filename: "lin.png", contentBase64: png.toString("base64") }),
  })).status, 403);

  // Invalid base64 and built-in id collision rejected cleanly without leaking host paths.
  const badB64 = await fetch(`${privUrl}/packs/import-sillytavern`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ filename: "lin.png", contentBase64: "not!valid" }),
  });
  assert.equal(badB64.status, 400);
  const builtinConflict = await fetch(`${privUrl}/packs/import-sillytavern`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ filename: "lin.png", contentBase64: png.toString("base64"), id: "mistport" }),
  });
  assert.equal(builtinConflict.status, 409);
  assert.equal((await builtinConflict.text()).includes(root), false);

  // Oversized decoded card exceeds MAX_IMPORT_BYTES -> 413.
  const hugeB64 = Buffer.alloc(MAX_IMPORT_BYTES + 3, 0x61).toString("base64");
  const tooLarge = await fetch(`${privUrl}/packs/import-sillytavern`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ filename: "huge.json", contentBase64: hugeB64 }),
  });
  assert.equal(tooLarge.status, 413);

  // Valid PNG card + lorebook JSON returns 201 and reloads packs immediately.
  const okRes = await fetch(`${privUrl}/packs/import-sillytavern`, {
    method: "POST", headers: auth,
    body: JSON.stringify({
      filename: "../evil/lin.png",
      contentBase64: png.toString("base64"),
      lorebookFilename: "extra.json",
      lorebookBase64: Buffer.from(loreJson, "utf8").toString("base64"),
      language: "en",
    }),
  });
  assert.equal(okRes.status, 201);
  const body = (await okRes.json()) as { id: string; title: string; loreCount: number; hasCover: boolean; unsupported: string[] };
  assert.equal(body.id, "mariner-lin");
  assert.equal(body.title, "Mariner Lin");
  assert.equal(body.loreCount, 2);
  assert.equal(body.hasCover, true);
  assert.deepEqual(body.unsupported, []);

  // Reloaded /start advertises the imported world with its cover immediately.
  const start = (await (await fetch(`${privUrl}/start`, { headers: { authorization: auth.authorization } })).json()) as { worlds: { id: string; cover?: string }[] };
  const importedWorld = start.worlds.find((w) => w.id === "mariner-lin");
  assert.ok(importedWorld);
  assert.equal(importedWorld.cover, "mariner-lin/cover.png");
});

test("preserves case-sensitive primary and secondary lore keys and matches them in official.lore facts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "covel-st-case-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const lorePath = join(root, "case-lore.json");
  await writeFile(
    lorePath,
    JSON.stringify({
      name: "Case Book",
      entries: [
        { name: "US", keys: ["us", "US", "us"], case_sensitive: true, secondary_keys: ["c", "C", "c"], content: "Exact-case trigger entry." },
        { name: "Vault", keys: ["vault", "VAULT"], secondary_keys: ["key", "KEY"], content: "Case-insensitive trigger entry." },
      ],
    }),
  );

  const outDir = join(root, "packs", "case-book");
  const res = importSillyTavern({ input: lorePath, out: outDir });
  assert.equal(res.loreCount, 2);

  const entries = JSON.parse(readFileSync(join(outDir, "lore.json"), "utf8")) as {
    id: string; name: string; keys: string[]; secondaryKeys?: string[]; caseSensitive?: boolean;
  }[];
  assert.equal(entries[0]!.name, "US");
  assert.equal(entries[0]!.caseSensitive, true);
  assert.deepEqual(entries[0]!.keys, ["us"]);
  assert.deepEqual(entries[0]!.secondaryKeys, ["c", "C"]);
  assert.equal(entries[1]!.name, "Vault");
  assert.equal(entries[1]!.caseSensitive, undefined);
  assert.deepEqual(entries[1]!.keys, []);
  assert.deepEqual(entries[1]!.secondaryKeys, ["key"]);

  // Verify real official.lore facts@1/tell matching against imported settings.
  const loaded = await loadWorld(outDir, "en");
  const loreSettings = loaded.start.settings!["official.lore"]!;
  let told: Record<string, string> = {};
  const probe = definePlugin({ id: "test.probe", uses: { facts: every(facts) } }).provide(main, {
    takeOver: async () => null,
    async respond({ text }, ctx) {
      told = Object.assign({}, ...(await Promise.all(ctx.use.facts.map((f) => f.tell({ news: text, before: "" })))));
      return null;
    },
  });
  const checkMatch = async (passage: string) => {
    const kernel = createKernel({ plugins: [storageMemory(), lorePlugin, probe] });
    const game = await kernel.create({ id: "case-g", main: "test.probe", plugins: ["test.probe", "official.lore"], settings: { "official.lore": loreSettings } });
    assert.equal((await game.call("main@1/respond", { text: passage })).ok, true);
    return told;
  };

  assert.ok("lore/us" in (await checkMatch("us C")), "us + C must hit case-sensitive entry");
  assert.ok("lore/us" in (await checkMatch("US c")), "US + c must hit case-sensitive entry");
  assert.equal("lore/us" in (await checkMatch("Us C")), false, "wrong-case Us must miss case-sensitive entry");
  assert.equal("lore/us" in (await checkMatch("us x")), false, "missing secondary key must miss");
  assert.equal("lore/us" in (await checkMatch("US x")), false, "name without secondary key must miss");
  assert.ok("lore/vault" in (await checkMatch("vAuLt KeY")), "case-insensitive entry must still match any case");
});
