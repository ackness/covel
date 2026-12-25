import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model, type Message } from "#contracts/model";
import { findPacks } from "../cli/packs.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { loadWorld, restore, save } from "../cli/program.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup } from "./cleanup.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();
type Call = { name: string; input: Json };

async function setup(
  narratorSettings: Record<string, Json> = { world: "Mist hangs over the harbour." },
  options: { games?: string; language?: string; plugins?: string[]; extraSettings?: Record<string, Record<string, Json>>; onStore?: (close: () => void) => void } = {},
) {
  const requests: { purpose: string; messages: Message[] }[] = [];
  let nextStory = "A quiet turn unfolds along the quay.";
  let nextJudgeCalls: Call[] = [];
  let compactBehavior: "ok" | "fail" | "empty" = "ok";
  let compactCount = 0;

  const fakeModel = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      requests.push({ purpose, messages: structuredClone(messages) });
      if (purpose === "judge") {
        const toolCalls = nextJudgeCalls.splice(0);
        return { model: "fake", text: "none", toolCalls, usage: { input: 50, cached: 0, output: 10 } };
      }
      if (purpose === "compact") {
        if (compactBehavior === "fail") throw new Error("compact provider down");
        if (compactBehavior === "empty") return { model: "fake", text: "   ", toolCalls: [], usage: { input: 100, cached: 0, output: 0 } };
        compactCount += 1;
        return {
          model: "fake",
          text: `Summary #${compactCount}: Ash reached Lantern Pier, kept the sealed letter safe, and promised Old Ge two coppers.`,
          toolCalls: [],
          usage: { input: 200, cached: 0, output: 40 },
        };
      }
      const chars = messages.reduce((n, m) => n + m.text.length, 0);
      return { model: "fake", text: nextStory, toolCalls: [], usage: { input: Math.ceil(chars / 4), cached: 0, output: 60 } };
    },
  });

  const makeKernel = () => {
    const sq = storageSqlite(options.games ?? ":memory:");
    options.onStore?.(() => sq.close());
    return createKernel({
      plugins: [sq, fakeModel, ...gamePlugins],
      texts: officialTexts,
      random: () => 0.5,
    });
  };
  const kernel = makeKernel();
  const game = await kernel.create({
    id: "g",
    plugins: options.plugins ?? ["official.narrator", "official.bookkeeper", "official.journal"],
    main: "official.narrator",
    language: options.language ?? "en",
    origin: { world: "mistport", extensions: [] },
    settings: { "official.narrator": narratorSettings, ...options.extraSettings },
  });
  await game.resume();

  const panel = async (language = options.language ?? "en", target = game) =>
    (await target.views()).filter((v) => v.place === "panel").map((v) => ({ plugin: v.plugin, block: target.render(v, language) }));

  return {
    kernel,
    makeKernel,
    game,
    requests,
    panel,
    setCompactMode(mode: "ok" | "fail" | "empty") {
      compactBehavior = mode;
    },
    async turn(text: string, story = "A quiet turn unfolds along the quay.", ...calls: Call[]) {
      nextStory = story;
      nextJudgeCalls = calls;
      const res = await game.call("main@1/respond", { text });
      assert.ok(res.ok, JSON.stringify(res));
      return requests.findLast((r) => r.purpose === "narrate")!.messages;
    },
  };
}

const promptChars = (messages: Message[]) => messages.reduce((n, m) => n + m.text.length, 0);

test("core memories group by optional topic, reach narrator via facts@1, and stay quiet when empty", async () => {
  const { game, panel, turn } = await setup();

  // Quiet before any notes or compaction.
  assert.deepEqual(await panel("en"), []);

  // Bookkeeper records categorized core memories + an untagged note.
  await turn(
    "I swear to pay Old Ge two coppers",
    "Old Ge nods and points toward the salt store.",
    { name: "journal@1/note", input: { text: "Promised Old Ge two coppers for directions.", topic: "promise" } },
    { name: "journal@1/note", input: { text: "Shen Du is missing his left little finger.", topic: "people" } },
    { name: "journal@1/note", input: { text: "The salt store boardwalk floods at high tide.", topic: "world" } },
  );

  // Player can read categorized core memories in en and zh-CN.
  const enCards = await panel("en");
  assert.deepEqual(
    enCards.map((c) => ({ plugin: c.plugin, title: c.block.type === "card" ? c.block.title : "", text: c.block.type === "card" ? c.block.text : "" })),
    [
      { plugin: "official.journal", title: "People & ties", text: "Shen Du is missing his left little finger." },
      { plugin: "official.journal", title: "World & clues", text: "The salt store boardwalk floods at high tide." },
      { plugin: "official.journal", title: "Promises", text: "Promised Old Ge two coppers for directions." },
    ],
  );
  const zhCards = await panel("zh-CN");
  assert.deepEqual(
    zhCards.map((c) => (c.block.type === "card" ? c.block.title : "")),
    ["\u4eba\u7269\u4e0e\u5173\u7cfb", "\u4e16\u754c\u4e0e\u7ebf\u7d22", "\u7ea6\u5b9a\u4e0e\u627f\u8bfa"],
  );

  // Narrator hears core memories once in newest message (prompt-cache safe) and not repeated when unchanged.
  const m1 = await turn("I head down the boardwalk.", "Fog thickens around the pilings.");
  assert.match(m1.at(-1)!.text, /Core memory \(Promises\): Promised Old Ge two coppers/);
  assert.match(m1.at(-1)!.text, /Core memory \(People & ties\): Shen Du is missing/);
  const m2 = await turn("I keep walking.", "Planks creak beneath your boots.");
  assert.doesNotMatch(m2.at(-1)!.text, /Core memory/);

  // Updating note text by id preserves its topic.
  const noteId = game
    .steps()
    .flatMap((s) => s.changes)
    .findLast((c) => c.plugin === "official.journal" && c.key === "kept")!
    .value as { id: string; text: string; topic?: string }[];
  const promiseId = noteId.find((n) => n.topic === "promise")!.id;
  await turn("I pay Old Ge", "Old Ge pockets the coins.", {
    name: "journal@1/note",
    input: { id: promiseId, text: "Paid Old Ge the two coppers owed." },
  });
  const afterUpdate = await panel("en");
  assert.ok(afterUpdate.some((c) => c.block.type === "card" && c.block.title === "Promises" && c.block.text === "Paid Old Ge the two coppers owed."));

  // Re-tagging an existing note by duplicate text without id updates its topic in place with the same id.
  await turn("Old Ge remembers", "The debt is noted.", {
    name: "journal@1/note",
    input: { text: "Paid Old Ge the two coppers owed.", topic: "people" },
  });
  const afterRetag = game
    .steps()
    .flatMap((s) => s.changes)
    .findLast((c) => c.plugin === "official.journal" && c.key === "kept")!
    .value as { id: string; text: string; topic?: string }[];
  assert.equal(afterRetag.find((n) => n.text === "Paid Old Ge the two coppers owed.")?.id, promiseId);
  assert.equal(afterRetag.find((n) => n.text === "Paid Old Ge the two coppers owed.")?.topic, "people");

  // Re-recording duplicate text while omitting both id and topic preserves its existing topic with no extra state write.
  await turn("Old Ge nods again", "Still remembered.", {
    name: "journal@1/note",
    input: { text: "Paid Old Ge the two coppers owed." },
  });
  const afterDup = await panel("en");
  assert.ok(afterDup.some((c) => c.block.type === "card" && c.block.title === "People & ties" && c.block.text?.includes("Paid Old Ge the two coppers owed.")));
  assert.equal(afterDup.some((c) => c.block.type === "card" && c.block.title === "Notes"), false);
});

test("long talks compact a large chunk at once while keeping talk complete, shrinking prompts, preserving prefixes, and refreshing core memories", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-b9-"));
  clean.dir(dir);
  const games = join(dir, "games.db");
  const { kernel, makeKernel, game, requests, panel, turn, setCompactMode } = await setup(
    { world: "Mist hangs over the harbour.", compactAt: 1300, perspective: "first" },
    { games, onStore: clean.add },
  );

  const longProse = (n: number) => `Turn ${n}: `.concat("Rain hammers the iron lanterns along the timber pier as figures move through the fog. ".repeat(4));

  // Turn 1 records a core memory note that must survive compaction.
  await turn("I inspect the pier.", longProse(1), {
    name: "journal@1/note",
    input: { text: "Keep the wax seal on the letter unbroken.", topic: "promise" },
  });
  await turn("I cross the bridge.", longProse(2));
  await turn("I check the moorings.", longProse(3));
  await turn("I skirt the ropewalk.", longProse(4));
  const beforeCompact = await turn("I duck behind the warehouse.", longProse(5));
  assert.equal(requests.filter((r) => r.purpose === "compact").length, 0, "should not compact until enough pairs accumulate");
  assert.equal((await panel("en")).some((c) => c.plugin === "official.narrator"), false);

  // Graceful degradation: when compaction fails or returns empty, the story turn still succeeds with full talk.
  setCompactMode("fail");
  await turn("I listen at the shutter.", longProse(6));
  assert.equal(requests.filter((r) => r.purpose === "compact").length, 1);
  assert.equal((await panel("en")).some((c) => c.plugin === "official.narrator"), false);

  setCompactMode("empty");
  const preSuccess = await turn("I move down the steps.", longProse(7));
  assert.equal(requests.filter((r) => r.purpose === "compact").length, 2);
  assert.equal((await panel("en")).some((c) => c.plugin === "official.narrator"), false);
  const preSeq = game.steps().at(-1)!.seq;

  // Successful chunked compaction: shrinks prompt measurably, preserves strict role alternation, refreshes core memory + style.
  setCompactMode("ok");
  const afterCompact = await turn("I signal the watchman.", longProse(8));
  assert.equal(requests.filter((r) => r.purpose === "compact").length, 3);
  assert.ok(promptChars(afterCompact) < promptChars(preSuccess), `expected prompt shrinkage: ${promptChars(afterCompact)} < ${promptChars(preSuccess)}`);
  assert.equal(afterCompact[0]!.role, "system");
  assert.equal(afterCompact[1]!.role, "user");
  assert.match(afterCompact[1]!.text, /\[summary\]/);
  assert.equal(afterCompact[2]!.role, "assistant");
  for (let i = 1; i < afterCompact.length; i++) {
    assert.equal(afterCompact[i]!.role, i % 2 === 1 ? "user" : "assistant", `strict role alternation at index ${i}`);
  }
  // Core memory and non-default perspective are cleanly refreshed in the compaction turn's [facts], without stale "No longer true".
  assert.match(afterCompact.at(-1)!.text, /Keep the wax seal on the letter unbroken/);
  assert.match(afterCompact.at(-1)!.text, /first person/i);
  assert.doesNotMatch(afterCompact.at(-1)!.text, /No longer true/);

  // Next turn extends the post-compaction prefix byte-for-byte without repeating refreshed facts or compacting again.
  const nextAfter = await turn("I step into the lantern light.", longProse(9));
  assert.equal(requests.filter((r) => r.purpose === "compact").length, 3);
  assert.deepEqual(nextAfter.slice(0, afterCompact.length), afterCompact);
  assert.equal(nextAfter.at(-1)!.text, "[player] I step into the lantern light.");

  // Full talk log in saved history stays 100% append-only and complete (never truncated).
  const fullTalk = game.steps().flatMap((s) => s.changes).filter((c) => c.plugin === "official.narrator" && c.key === "talk");
  assert.ok(fullTalk.length >= 1 + 10 * 2, `expected full untruncated talk log, got ${fullTalk.length}`);
  assert.match(JSON.stringify(fullTalk), /I inspect the pier/);
  assert.ok(beforeCompact.length > 0);

  // Story summary card is readable in both en and zh-CN.
  const narratorEn = (await panel("en")).find((c) => c.plugin === "official.narrator")!;
  assert.equal(narratorEn.block.type, "card");
  assert.equal(narratorEn.block.title, "Story summary");
  assert.match(narratorEn.block.text ?? "", /Summary #1:/);
  assert.match(narratorEn.block.rows[0]!.value, /\d+ turns?/);
  const narratorZh = (await panel("zh-CN")).find((c) => c.plugin === "official.narrator")!;
  assert.equal(narratorZh.block.type, "card");
  assert.equal(narratorZh.block.title, "\u6545\u4e8b\u6458\u8981");

  // Chained second compaction folds previous summary into Summary #2 once another full chunk accumulates.
  for (let i = 10; i <= 14; i++) await turn(`Step ${i}`, longProse(i));
  assert.ok(requests.filter((r) => r.purpose === "compact").length >= 4);
  const compactCalls = requests.filter((r) => r.purpose === "compact");
  assert.match(compactCalls.at(-1)!.messages[1]!.text, /Summary #1:/);
  const narrator2 = (await panel("en")).find((c) => c.plugin === "official.narrator")!;
  assert.ok(narrator2.block.type === "card" && /Summary #2:/.test(narrator2.block.text ?? ""));

  // Restart & download/restore preserve summary and full log cleanly.
  const reopened = await makeKernel().open("g");
  assert.ok((await panel("en", reopened)).some((c) => c.plugin === "official.narrator"));
  const restored = await restore(makeKernel(), findPacks(), await save(kernel, "g"));
  assert.ok((await panel("en", restored)).some((c) => c.plugin === "official.narrator"));

  // Undo / goto back before compaction removes the summary card and restores full uncompacted prompt.
  assert.ok((await game.call("kernel@1/goto", { step: preSeq })).ok);
  assert.equal((await panel("en")).some((c) => c.plugin === "official.narrator"), false);

  // Normal bundled simple world (mist-harbour) triggers zero compactions and keeps Narrator tab hidden.
  const packs = findPacks();
  const { start } = await loadWorld(mistHarbourFolder, "en", [], packs);
  const simpleRequests: string[] = [];
  const simpleKernel = createKernel({
    plugins: [
      storageSqlite(":memory:"),
      definePlugin({ id: "test.simple", scope: "host" }).provide(model, {
        async text({ purpose }) {
          simpleRequests.push(purpose);
          return { model: "fake", text: "Waves lap.", toolCalls: [], usage: { input: 10, cached: 0, output: 10 } };
        },
      }),
      ...gamePlugins,
    ],
    texts: officialTexts,
    random: () => 0.5,
  });
  const mh = await simpleKernel.create({ id: "mh", ...start });
  await mh.call("character@1/choose", { option: "climbing" });
  await mh.call("character@1/choose", { option: "shoulder" });
  await mh.call("main@1/respond", { text: "I am Ash." });
  assert.equal(simpleRequests.includes("compact"), false);
  assert.equal((await mh.views()).some((v) => v.plugin === "official.narrator"), false);
});

test("scripts/playtest.ts reports prompt size and remembered facts before and after compaction", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-b9-playtest-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = resolve(import.meta.dirname, "..");
  const playtestPath = join(dir, "long.json");
  const outDir = join(dir, "out");
  const longLine = "I walk along the timber quay looking for Old Ge and keeping the sealed letter dry beneath my coat. ".repeat(3);
  await writeFile(
    playtestPath,
    JSON.stringify({
      world: mistHarbourFolder,
      turns: Array.from({ length: 8 }, (_, i) => ({ say: { en: `Step ${i + 1}: ${longLine}` } })),
    }),
  );
  const run = spawnSync(
    process.execPath,
    [join(root, "scripts/playtest.ts"), playtestPath, "--out", outDir, "--models", join(dir, "none.json"), "--compact-at", "1000"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  const summary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf8"));
  assert.ok(summary.compaction.count >= 1, JSON.stringify(summary.compaction));
  const first = summary.compaction.events[0];
  assert.ok(first.before.promptChars > first.after.promptChars, JSON.stringify(first));
  assert.ok(first.before.messages > first.after.messages, JSON.stringify(first));
  assert.ok(first.after.liveFacts > 0, JSON.stringify(first));
  assert.ok(summary.compaction.remembered.condensedTurns >= 4);
  assert.match(summary.compaction.remembered.summary, /^\(demo\) Condensed \d+ earlier passages\.$/);
});

test("compaction strips hidden [facts] from summary prompts and preserves facts/style transitions on the compaction turn", async () => {
  const { game, requests, turn } = await setup(
    { world: "Mist hangs over the harbour.", compactAt: 1300, perspective: "first" },
    {
      plugins: ["official.narrator", "official.bookkeeper", "official.journal", "official.sheet"],
      extraSettings: {
        "official.sheet": {
          values: [{ id: "secret_debt", name: "Secret Debt", hidden: true, start: 42, min: 0, max: 100, rule: "Hidden guild debt." }],
        },
      },
    },
  );
  const longProse = (n: number) => `Turn ${n}: `.concat("Rain drums across the iron lanterns while gulls cry above the foggy dockside. ".repeat(4));

  await turn("I examine the pier.", longProse(1), {
    name: "journal@1/note",
    input: { text: "Ephemeral rumor about the ferry.", topic: "world" },
  });
  const rumorId = (
    game
      .steps()
      .flatMap((s) => s.changes)
      .findLast((c) => c.plugin === "official.journal" && c.key === "kept")!
      .value as { id: string }[]
  )[0]!.id;
  await turn("I check the ropewalk.", longProse(2));
  await turn("I watch the fog.", longProse(3));
  await turn("I avoid a fight on the quay.", longProse(4));
  // Turn 5 deletes the ephemeral rumor right before Turn 6 compacts, and player resets perspective to default right before Turn 6.
  await turn("The rumor proves false.", longProse(5), { name: "journal@1/note", input: { id: rumorId, text: null } });
  assert.ok((await game.call("kernel@1/change", { set: { "official.narrator": { perspective: "default" } } })).ok);

  const compactTurn = await turn("I knock at the lighthouse door.", longProse(6));
  const compactReq = requests.find((r) => r.purpose === "compact");
  assert.ok(compactReq, "expected compaction to fire on turn 6");
  const compactPrompt = compactReq.messages.map((m) => m.text).join("\n");
  assert.doesNotMatch(compactPrompt, /\[facts\]|Secret Debt|42/);

  // Hidden sheet fact still reaches narrator in newest [facts], while dropped rumor emits gone and perspective emits default reset.
  const latestUser = compactTurn.at(-1)!.text;
  assert.match(latestUser, /Secret Debt/);
  assert.match(latestUser, /No longer true:.*Ephemeral rumor about the ferry/);
  assert.match(latestUser, /default style/i);

  // Next turn repeats none of those transitions and stays prefix-stable.
  const nextTurn = await turn("I wait inside the doorway.", "The lamp steadies.");
  assert.deepEqual(nextTurn.slice(0, compactTurn.length), compactTurn);
  assert.equal(nextTurn.at(-1)!.text, "[player] I wait inside the doorway.");
});

test("oversized compaction prompts shrink by whole turn pairs or degrade cleanly without wedging later turns", async () => {
  // 1. Reproduce 9 x 65,000-char turns + Turn 10 "go": second compaction shrinks batch to fit 1M guard instead of throwing Message too long.
  const { game, requests, turn } = await setup({ world: "Harbor.", compactAt: 24_000 });
  const big = "x".repeat(65_000);
  for (let i = 1; i <= 9; i++) await turn(big, `Reply ${i}: ${big}`);
  const afterGo = await turn("go", "The fog lifts cleanly.");
  assert.ok(afterGo.length > 0);
  assert.ok(requests.filter((r) => r.purpose === "compact").length >= 2, "chained compaction still succeeded by shrinking turn pairs");
  // Full talk log stays intact (1 system + 1 opening pair + 10 turn pairs = 23 messages).
  const talkWrites = game.steps().flatMap((s) => s.changes).filter((c) => c.plugin === "official.narrator" && c.key === "talk");
  assert.equal(talkWrites.length, 23);

  // 2. Even when a single pair alone exceeds compact_update's translation guard (>550k chars), compaction degrades cleanly and play continues.
  const huge = await setup({ world: "Harbor.", compactAt: 24_000 });
  const giant = "y".repeat(600_000);
  for (let i = 1; i <= 6; i++) await huge.turn(`Turn ${i}`, `Short reply ${i}`);
  // First compaction succeeds on normal turns, then 6 giant turns push even a single pair past compact_update's 1M guard.
  for (let i = 7; i <= 12; i++) await huge.turn(giant, "ok");
  const afterGiant = await huge.turn("still playing", "Still alive.");
  assert.ok(afterGiant.length > 0);
  const giantTalk = huge.game.steps().flatMap((s) => s.changes).filter((c) => c.plugin === "official.narrator" && c.key === "talk");
  assert.equal(giantTalk.length, 1 + 14 * 2);

  // 3. Oversized first pair followed by many normal pairs fails fast in O(1) without O(N^2) string rebuilding.
  const fastFail = await setup({ world: "Harbor.", compactAt: 24_000 });
  for (let i = 1; i <= 6; i++) await fastFail.turn(`Warmup ${i}`, `Reply ${i}: ${"w".repeat(5000)}`);
  assert.equal(fastFail.requests.filter((r) => r.purpose === "compact").length, 1);
  // Two uncompacted normal turns remain after first compaction (upTo=9, pairs=2), then add giant pair + 100 normal pairs.
  await fastFail.turn("pad1", "p1");
  await fastFail.turn(giant, "ok");
  for (let i = 1; i <= 100; i++) await fastFail.turn(`Step ${i}`, `Note ${i}: ${"z".repeat(4000)}`);
  // Second compaction trims up to the giant pair, leaving the giant pair as the first uncompacted pair.
  await fastFail.turn("advance", "adv");
  const t0 = performance.now();
  await fastFail.turn("quick check", "Fast reply.");
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 150, `expected oversized-first-pair compaction check to fail fast, took ${elapsedMs.toFixed(1)}ms`);
});

test("official.journal supports world-declared structured memory blocks alongside freeform notes", async () => {
  const blocks: Json = [
    { id: "clues", name: "Case Evidence", hint: "Verified physical clues found on the train." },
    { id: "suspects", name: "Suspect Alibis", hint: "Current claims and contradictions." },
  ];
  const { game, requests, panel, turn } = await setup(
    { world: "A sleeper train crosses the salt flats." },
    { extraSettings: { "official.journal": { blocks } } },
  );

  // Panel stays quiet while all blocks are empty, while bookkeeper sees declared sections and hints.
  assert.deepEqual(await panel("en"), []);
  await turn(
    "I examine berth four",
    "You find a brass stub beneath the bunk and question Conductor Lin.",
    { name: "journal@1/note", input: { id: "clues", text: "Brass ticket stub stamped Car 4 found under berth." } },
    { name: "journal@1/note", input: { id: "suspects", text: "Conductor Lin claims he stayed in the dining car." } },
    { name: "journal@1/note", input: { text: "Promised the porter not to wake Car 2.", topic: "promise" } },
  );
  const judgePrompt = requests.findLast((r) => r.purpose === "judge")!.messages.at(-1)!.text;
  assert.match(judgePrompt, /- clues \[Case Evidence\] \(Verified physical clues found on the train\.\): \(empty\)/);
  assert.match(judgePrompt, /- suspects \[Suspect Alibis\] \(Current claims and contradictions\.\): \(empty\)/);

  // Panel renders structured block cards first, followed by standard topic cards.
  const cards = (await panel("en")).map((c) => (c.block.type === "card" ? { title: c.block.title, text: c.block.text } : null));
  assert.deepEqual(cards, [
    { title: "Case Evidence", text: "Brass ticket stub stamped Car 4 found under berth." },
    { title: "Suspect Alibis", text: "Conductor Lin claims he stayed in the dining car." },
    { title: "Promises", text: "Promised the porter not to wake Car 2." },
  ]);

  // Narrator receives block labels in facts, and updating/clearing a block works cleanly.
  const m2 = await turn("I confront Lin", "Lin hesitates.", { name: "journal@1/note", input: { id: "suspects", text: null } });
  assert.match(m2.at(-1)!.text, /Core memory \(Case Evidence\): Brass ticket stub/);
  assert.match(m2.at(-1)!.text, /Core memory \(Suspect Alibis\): Conductor Lin/);
  assert.deepEqual((await panel("en")).map((c) => (c.block.type === "card" ? c.block.title : "")), ["Case Evidence", "Promises"]);

  // Undo restores the cleared block cleanly.
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await panel("en")).map((c) => (c.block.type === "card" ? c.block.title : "")), ["Case Evidence", "Suspect Alibis", "Promises"]);

  // Duplicate block ids are refused cleanly on game creation.
  await assert.rejects(
    setup({ world: "Dup." }, { extraSettings: { "official.journal": { blocks: [{ id: "a", name: "A" }, { id: "a", name: "B" }] } } }),
    { code: "invalid_input" },
  );
});
