import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, type Json } from "#kernel";
import { model, type Message } from "#contracts/model";
import { checkPack } from "../cli/check.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { loadWorld } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { ScreenEvent } from "../web/messages.ts";
import { castFromScene, matchDialogueLine, mergeCast, parseDialogue, splitDialogueParagraph, type CastMember } from "../web/page/dialogue.ts";
import { createWeb } from "../web/server.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

type Call = { name: string; input: Json };

async function setup(
  t: TestContext,
  settings: Record<string, Record<string, Json>>,
  options: { plugins?: string[]; main?: string; language?: string; opening?: string } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "covel-d3-"));
  t.after(() => rm(dir, { recursive: true }));
  const db = join(dir, "games.db");
  const asked: { purpose: string; messages: Message[] }[] = [];
  let next: { story: string; calls: Call[] } = {
    story: options.opening ?? 'Rain taps the shutters.\n\nSu Yao: "Quiet fog tonight."',
    calls: [],
  };
  const makeModel = () =>
    definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async text({ purpose, messages }) {
        asked.push({ purpose, messages: structuredClone(messages) });
        const judge = purpose === "judge";
        return {
          model: "test",
          text: judge ? "none" : next.story,
          toolCalls: judge ? next.calls.splice(0) : [],
          usage: { input: 0, cached: 0, output: 0 },
        };
      },
    });
  const makeKernel = () => createKernel({ plugins: [storageSqlite(db), makeModel(), ...gamePlugins], texts: officialTexts, random: () => 0.5 });
  const kernel = makeKernel();
  const mainPlugin = options.main ?? "official.narrator-dialogue";
  const plugins = options.plugins ?? [mainPlugin, "official.bookkeeper", "official.scene", "official.time", "official.plot"];
  const game = await kernel.create({ id: "g", plugins, main: mainPlugin, language: options.language ?? "en", settings });
  await game.resume();
  return {
    kernel,
    makeKernel,
    game,
    asked,
    async turn(text: string, story: string, ...calls: Call[]) {
      next = { story, calls };
      asked.length = 0;
      const res = await game.call("main@1/respond", { text });
      assert.ok(res.ok, JSON.stringify(res));
      return asked.find((req) => req.purpose === "narrate")?.messages ?? [];
    },
  };
}

test("official.narrator-dialogue runs behind main@1 with plain dialogue text, scene+time coexistence, cache-safe prefix, and full step history", async (t) => {
  const sceneSettings: Json = {
    places: [{ id: "pier", name: "Mist Pier", mood: "quiet" }],
    cast: [
      { id: "su", name: "Su Yao" },
      { id: "ge", name: "Old Ge" },
    ],
    start: { place: "pier", present: ["su"] },
  };
  const { game, turn, asked, kernel, makeKernel } = await setup(t, {
    "official.narrator-dialogue": { world: "Mistport pier at dusk." },
    "official.scene": sceneSettings,
    "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
    "official.plot": { points: [{ id: "bell", quest: "Harbor", goal: "Hear the bell", when: "The bell strikes." }] },
  });

  // Opening system prompt instructs plain Name: "..." dialogue format in the game's language, and facts include scene + time.
  const openMsgs = asked.find((r) => r.purpose === "narrate")!.messages;
  assert.equal(openMsgs[0]!.role, "system");
  assert.match(openMsgs[0]!.text, /Name: "\.\.\."/);
  assert.match(openMsgs[0]!.text, /Mistport pier at dusk\./);
  assert.match(openMsgs[1]!.text, /Su Yao/);

  // Turn 1: bookkeeper updates scene cast via scene@1/cast and plot via plot@1/happened; after@1 advances official.time.
  const m1 = await turn(
    "I step onto the planks",
    'Lanterns sway.\n\nSu Yao: "Old Ge is coming down the stairs."\nOld Ge: "Four strokes already."',
    { name: "scene@1/cast", input: { enter: ["ge"] } },
    { name: "plot@1/happened", input: { id: "bell" } },
  );
  assert.deepEqual(m1.slice(0, openMsgs.length), openMsgs, "opening prefix stays unchanged");
  const lastStepText = game.steps().at(-1)!.shows.find((s) => s.block.type === "text" && typeof s.block.text === "string");
  assert.ok(lastStepText && lastStepText.block.type === "text" && typeof lastStepText.block.text === "string");
  assert.match(lastStepText.block.text, /Su Yao: "Old Ge is coming down the stairs\."/);

  // Turn 2: newest user message carries changed scene/time facts while earlier conversation prefix stays byte-identical.
  const seqAfterTurn1 = game.steps().at(-1)!.seq;
  const m2 = await turn("I ask about the tide", 'Old Ge: "The ebb is falling fast."');
  assert.deepEqual(m2.slice(0, m1.length), m1, "prompt prefix stays strictly append-only across turns");
  assert.match(m2.at(-1)!.text, /Old Ge/);
  assert.match(m2.at(-1)!.text, /Evening/);

  // Restart, download/restore, undo, and branching via goto all work like any normal main@1 plugin.
  const reopened = await makeKernel().open("g");
  assert.equal(reopened.steps().length, game.steps().length);
  const restored = await kernel.restore("g-copy", await kernel.save("g"));
  assert.equal(restored.steps().length, game.steps().length);

  assert.ok((await reopened.call("kernel@1/undo", null)).ok);
  assert.equal(reopened.steps().at(-1)!.parent, seqAfterTurn1);
  assert.doesNotMatch(JSON.stringify(reopened.steps()), /The ebb is falling fast/);

  assert.ok((await reopened.call("kernel@1/goto", { step: seqAfterTurn1 })).ok);
  const alt = await reopened.call("main@1/respond", { text: "I check the ledger instead" });
  assert.ok(alt.ok);

  // Localized Chinese rules work without fallback.
  const zh = await setup(t, { "official.narrator-dialogue": { world: "\u96fe\u6e2f\u7801\u5934\u3002" } }, { plugins: ["official.narrator-dialogue"], language: "zh-CN" });
  assert.match(zh.asked[0]!.messages[0]!.text, /\u59d3\u540d\uff1a/);
});

test("dialogue narrator pack passes checkPack, plays in CLI as plain text, and swaps cleanly with official.narrator", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-d3-pack-"));
  t.after(() => rm(dir, { recursive: true }));
  const packsDir = join(dir, "packs");
  const worldDir = join(packsDir, "talkport");
  const gamesDb = join(dir, "games.db");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Talkport", zh: "\u5bf9\u8bdd\u6e2f" },
      summary: { en: "A harbour told in dialogue.", zh: "\u7528\u5bf9\u8bdd\u8bb2\u8ff0\u7684\u6e2f\u53e3\u3002" },
      main: "official.narrator-dialogue",
      plugins: ["official.narrator-dialogue", "official.scene"],
      settings: {
        "official.narrator-dialogue": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
        "official.scene": {
          places: [{ id: "pier", name: "Pier" }],
          cast: [{ id: "su", name: "Su Yao" }],
          start: { place: "pier", present: ["su"] },
        },
      },
    }),
  );
  await writeFile(join(worldDir, "world.en.md"), "A quiet stone pier.");
  await writeFile(join(worldDir, "world.zh.md"), "\u5b89\u9759\u7684\u77f3\u7801\u5934\u3002");

  const packs = findPacks({ packs: packsDir });
  const checked = await checkPack(packs, worldDir, gamesDb);
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.games.length, 2);

  // CLI plays a dialogue-narrator world cleanly with plain text and /undo.
  const cli = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--new", "--world", "talkport", "--packs", packsDir, "--games", gamesDb, "--language", "en"],
    { input: "Hello Su Yao\n/undo\n/quit\n", encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /\[player\] Hello Su Yao/);
  assert.match(cli.stdout, /Back to before your last action\./);

  // Bundled mist-harbour still uses official.narrator and is unaffected.
  const harbour = await loadWorld(join(worldsFolder, "mist-harbour"), "en");
  assert.equal(harbour.start.main, "official.narrator");
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins], texts: officialTexts });
  const simple = await kernel.create({ id: "harbour", ...harbour.start, first: undefined });
  assert.ok((await simple.resume())?.ok);
});

test("web/page/dialogue parses ASCII and fullwidth speaker lines strictly against scene cast", () => {
  const cast = castFromScene([
    { plugin: "official.scene", block: { type: "card", title: "Mist Pier", image: "w/pier.webp", rows: [] } },
    { plugin: "official.scene", block: { type: "card", title: "Su Yao", image: "w/su.webp", rows: [{ name: "Expression", value: "calm" }] } },
    { plugin: "official.scene", block: { type: "card", title: "Old Ge", rows: [] } },
    { plugin: "official.scene", block: { type: "card", title: "\u82cf\u7a88", image: "w/su-zh.webp", rows: [] } },
  ]);
  assert.deepEqual(cast, [
    { name: "Su Yao", avatar: "w/su.webp", expression: "calm" },
    { name: "Old Ge" },
    { name: "\u82cf\u7a88", avatar: "w/su-zh.webp" },
  ]);

  // Empty cast never matches anything, keeping plain worlds unchanged.
  assert.equal(matchDialogueLine('Su Yao: "Hello."', []), undefined);
  assert.deepEqual(parseDialogue('Su Yao: "Hello."', []), [{ text: 'Su Yao: "Hello."' }]);

  // Matches ASCII colon, bolded speaker, parenthetical tone, and fullwidth colon via cast data.
  assert.deepEqual(matchDialogueLine('su yao: "Take this lantern."', cast), {
    speaker: "Su Yao",
    avatar: "w/su.webp",
    text: '"Take this lantern."',
  });
  assert.deepEqual(matchDialogueLine('**Old Ge** (quietly): "Four strokes."', cast), {
    speaker: "Old Ge",
    text: '"Four strokes."',
  });
  assert.deepEqual(matchDialogueLine('\u82cf\u7a88\uff1a\u201c\u96fe\u9759\u3002\u201d', cast), {
    speaker: "\u82cf\u7a88",
    avatar: "w/su-zh.webp",
    text: "\u201c\u96fe\u9759\u3002\u201d",
  });

  // Non-cast colons (timestamps, labels, strangers) stay plain narration; lone speaker prefix only matches while streaming.
  assert.equal(matchDialogueLine("10:30 the bell rings.", cast), undefined);
  assert.equal(matchDialogueLine("Warning: high tide ahead.", cast), undefined);
  assert.equal(matchDialogueLine("Su Yao:", cast, false), undefined);
  assert.deepEqual(matchDialogueLine("Su Yao:", cast, true), { speaker: "Su Yao", avatar: "w/su.webp", text: "" });

  // Mixed paragraphs split cleanly into narration and dialogue beats.
  const segments = splitDialogueParagraph(
    ["Rain taps the pier.", 'Su Yao: "Listen."', 'Old Ge: "The tide turns."', "The bell fades."],
    cast,
  );
  assert.deepEqual(segments, [
    { type: "narration", text: "Rain taps the pier." },
    { type: "dialogue", line: { speaker: "Su Yao", avatar: "w/su.webp", text: '"Listen."' } },
    { type: "dialogue", line: { speaker: "Old Ge", text: '"The tide turns."' } },
    { type: "narration", text: "The bell fades." },
  ]);

  // Line-by-line stage helper strips blank lines and rules while preserving speaker metadata.
  assert.deepEqual(parseDialogue('Fog rolls in.\n---\nSu Yao: "Come quickly."\n\n> Old Ge: "Right behind you."', cast), [
    { text: "Fog rolls in." },
    { speaker: "Su Yao", avatar: "w/su.webp", text: '"Come quickly."' },
    { speaker: "Old Ge", text: '"Right behind you."' },
  ]);

  // mergeCast updates portraits and returns false on no-op merges.
  const known = new Map<string, CastMember>();
  assert.equal(mergeCast(known, cast.slice(0, 2)), true);
  assert.equal(mergeCast(known, cast.slice(0, 2)), false);
  assert.equal(mergeCast(known, [{ name: "Su Yao", avatar: "w/su-alert.webp", expression: "alert" }]), true);
  assert.equal(known.get("su yao")?.avatar, "w/su-alert.webp");
});

test("web server streams official.scene backdrop and cast cards in views.scene for Read nameplates", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-d3-web-"));
  t.after(() => rm(dir, { recursive: true }));
  const packsDir = join(dir, "packs");
  const worldDir = join(packsDir, "stageport");
  await mkdir(worldDir, { recursive: true });
  await writeFile(join(worldDir, "world.en.md"), "A quiet harbor.");
  await writeFile(join(worldDir, "su.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+p6VQAAAAASUVORK5CYII=", "base64"));
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Stageport" },
      main: "official.narrator-dialogue",
      plugins: ["official.narrator-dialogue", "official.scene"],
      settings: {
        "official.narrator-dialogue": { world: { file: { en: "world.en.md" } } },
        "official.scene": {
          places: [{ id: "pier", name: "Mist Pier" }],
          cast: [{ id: "su", name: "Su Yao", image: "stageport/su.png" }],
          start: { place: "pier", present: ["su"] },
        },
      },
    }),
  );
  const packs = findPacks({ packs: packsDir });
  const { plugins, texts } = await loadPlugins(packs);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts, random: () => 0.5 });
  const server = createWeb({ kernel, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const { id } = (await (
    await fetch(`${base}/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "stageport", language: "en" }) })
  ).json()) as { id: string };
  const stream = await fetch(`${base}/games/${id}/events?language=en`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let views: ScreenEvent | undefined;
  while (views?.type !== "views") {
    const end = buf.indexOf("\n\n");
    if (end < 0) buf += (await reader.read()).value ?? assert.fail("stream ended");
    else {
      views = JSON.parse(buf.slice("data: ".length, end));
      buf = buf.slice(end + 2);
    }
  }
  const cast = castFromScene(views.scene);
  assert.deepEqual(cast, [{ name: "Su Yao", avatar: "stageport/su.png" }]);
  assert.equal((await fetch(`${base}/worlds/${cast[0]!.avatar}`)).status, 200);
});
