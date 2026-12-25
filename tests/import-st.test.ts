import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { MAX_IMPORT_BYTES, importSillyTavern } from "../cli/import-st.ts";
import { extractPngCard } from "../cli/st-png.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

// Minimal valid 1x1 transparent PNG bytes.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
  "base64",
);

function makeChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "ascii");
  const crc = Buffer.alloc(4);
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
  const loreJson = readFileSync(join(outDir, "lore.json"), "utf8");
  assert.equal(worldMd.includes("SECRET_CREATOR_NOTE_SHOULD_NOT_APPEAR"), false);
  assert.equal(worldMd.includes("SCRIPT_BODY_SECRET"), false);
  assert.equal(worldMd.includes("{{random"), false);
  assert.match(loreJson, /Clockwork Observatory/);
  assert.match(loreJson, /Three Moons/);

  const report = result.unsupported.join("\n");
  for (const expected of [
    "creator_notes",
    "alternate_greetings (2 omitted)",
    "card extensions (regex_scripts)",
    "executable SillyTavern macros",
    "system_prompt / post_history_instructions",
    "lorebook scan_depth",
    "lorebook token_budget",
    "lorebook recursive_scanning",
    "lorebook secondary_keys",
    "regex lorebook keys (2 omitted)",
    "disabled lorebook entries (1 skipped)",
    "non-constant lorebook entries without literal keys (1 skipped)",
  ]) {
    assert.ok(report.includes(expected), `expected unsupported report to include "${expected}", got:\n${report}`);
  }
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

  const lore = JSON.parse(readFileSync(join(outDir, "lore.json"), "utf8")) as { name: string; keys: string[] }[];
  assert.equal(lore.length, 2);
  assert.equal(lore[0]!.name, "Kestrel");
  assert.deepEqual(lore[0]!.keys, ["Kes"]);
  assert.equal(lore[1]!.name, "Signal Tower");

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
