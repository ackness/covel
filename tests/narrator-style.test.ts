import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
const usage = { input: 0, cached: 0, output: 0 };

function setup(
  narratorSettings: Record<string, Json> = { world: "Mist hangs over the harbour." },
  options: { games?: string; language?: string; onStore?: (close: () => void) => void } = {},
) {
  const calls: Message[][] = [];
  const fakeModel = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ messages }) {
      calls.push(structuredClone(messages));
      return { model: "fake", text: `Passage ${calls.length}.`, toolCalls: [], usage };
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
  return kernel
    .create({
      id: "g",
      plugins: ["official.narrator"],
      main: "official.narrator",
      language: options.language ?? "en",
      origin: { world: "mistport", extensions: [] },
      settings: { "official.narrator": narratorSettings },
    })
    .then(async (game) => {
      await game.resume();
      return {
        kernel,
        makeKernel,
        game,
        calls,
        async say(text: string) {
          const res = await game.call("main@1/respond", { text });
          assert.ok(res.ok, JSON.stringify(res));
          return calls.at(-1)!;
        },
        async set(fields: Record<string, Json>) {
          return game.call("kernel@1/change", { set: { "official.narrator": fields } });
        },
      };
    });
}

test("default narrator settings leave prompts unchanged and mid-game style changes preserve prompt prefix", async () => {
  const { calls, say, set } = await setup();

  // Opening & first turn with defaults emit zero style noise.
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.length, 2);
  assert.equal(calls[0]![1]!.text, '[event] {"reason":"start"}');

  const t1 = await say("I look out to sea.");
  assert.equal(t1[3]!.text, "[player] I look out to sea.");
  const prefix1 = structuredClone(t1);

  // Change all three settings mid-game: system prompt & prior messages stay byte-for-byte identical.
  assert.ok((await set({ perspective: "first", length: "short", dialogue: "high" })).ok);
  const t2 = await say("I hail the ferryman.");
  assert.deepEqual(t2.slice(0, prefix1.length), prefix1);
  assert.equal(t2[0]!.text, prefix1[0]!.text);
  const msg2 = t2.at(-1)!.text;
  assert.match(msg2, /\[facts\]/);
  assert.match(msg2, /first person/i);
  assert.match(msg2, /short/i);
  assert.match(msg2, /spoken dialogue/i);

  // Next turn with unchanged settings does not repeat style instructions.
  const t3 = await say("I wait for his reply.");
  assert.equal(t3.at(-1)!.text, "[player] I wait for his reply.");

  // Switching to other non-default values updates cleanly without "No longer true" clutter.
  const prefix3 = structuredClone(t3);
  assert.ok((await set({ perspective: "third", length: "long", dialogue: "low" })).ok);
  const t4 = await say("I step onto the jetty.");
  assert.deepEqual(t4.slice(0, prefix3.length), prefix3);
  const msg4 = t4.at(-1)!.text;
  assert.match(msg4, /third person/i);
  assert.match(msg4, /longer passages/i);
  assert.match(msg4, /favor narration/i);
  assert.doesNotMatch(msg4, /No longer true/);

  // Changing only perspective emits only perspective, not unchanged length/dialogue.
  assert.ok((await set({ perspective: "omniscient" })).ok);
  const t5 = await say("I glance at the lighthouse.");
  const msg5 = t5.at(-1)!.text;
  assert.match(msg5, /omniscient/i);
  assert.doesNotMatch(msg5, /Passage length:/);
  assert.doesNotMatch(msg5, /Share of dialogue:/);

  // Reverting back to defaults emits explicit reset instructions once, then stays quiet.
  assert.ok((await set({ perspective: "default", length: "medium", dialogue: "balanced" })).ok);
  const t6 = await say("I turn back to the lane.");
  const msg6 = t6.at(-1)!.text;
  assert.match(msg6, /default style/i);
  assert.match(msg6, /medium length/i);
  assert.match(msg6, /balanced mix/i);
  assert.doesNotMatch(msg6, /No longer true/);

  const t7 = await say("I walk home.");
  assert.equal(t7.at(-1)!.text, "[player] I walk home.");
});

test("style instructions localize in zh-CN and ja, and non-player or invalid fields are refused", async () => {
  const zh = await setup({ world: "\u6d77\u96fe\u5f25\u6f2b\u3002", perspective: "second", length: "short", dialogue: "high" }, { language: "zh-CN" });
  assert.match(zh.calls[0]![0]!.text, /\u4f60\u662f\u4e00\u4e2a\u4e92\u52a8\u6545\u4e8b\u7684\u53d9\u8ff0\u8005/);
  assert.doesNotMatch(zh.calls[0]![0]!.text, /\u7bc7\u5e45\u957f\u5ea6/);
  const zhOpen = zh.calls[0]![1]!.text;
  assert.match(zhOpen, /\u53d9\u4e8b\u89c6\u89d2.*\u7b2c\u4e8c\u4eba\u79f0/);
  assert.match(zhOpen, /\u7bc7\u5e45\u957f\u5ea6.*\u7b80\u77ed/);
  assert.match(zhOpen, /\u5bf9\u8bdd\u6bd4\u4f8b.*\u5bf9\u8bdd/);

  const ja = await setup({ world: "\u9727\u306e\u6e2f\u3002", perspective: "first", length: "long", dialogue: "low" }, { language: "ja" });
  assert.match(ja.calls[0]![0]!.text, /\u8a9e\u308a\u624b/);
  const jaOpen = ja.calls[0]![1]!.text;
  assert.match(jaOpen, /\u8996\u70b9.*\u4e00\u4eba\u79f0/);
  assert.match(jaOpen, /\u6587\u306e\u9577\u3055/);
  assert.match(jaOpen, /\u4f1a\u8a71\u306e\u5272\u5408/);

  // Non-player `world` field and invalid enum values are refused cleanly.
  const badWorld = await zh.set({ world: "rewritten" });
  assert.equal(badWorld.ok, false);
  assert.equal(badWorld.error.code, "not_allowed");
  const badEnum = await zh.set({ perspective: "fourth" });
  assert.equal(badEnum.ok, false);
  assert.equal(badEnum.error.code, "invalid_input");
  const badKey = await zh.set({ extra: "nope" });
  assert.equal(badKey.ok, false);
  assert.equal(badKey.error.code, "not_allowed");
});

test("narrator style survives undo, second route, restart, download/restore, CLI /set, and leaves simple worlds unchanged", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-a2-"));
  clean.dir(dir);
  const games = join(dir, "games.db");
  const { kernel, makeKernel, game, calls, say, set } = await setup({ world: "A quiet pier." }, { games, onStore: clean.add });
  const beforeChange = game.steps().at(-1)!.seq;

  assert.ok((await set({ perspective: "first", length: "short" })).ok);
  const t1 = await say("I step forward.");
  assert.match(t1.at(-1)!.text, /first person/i);
  assert.match(t1.at(-1)!.text, /short/i);

  // Restart & download/restore preserve settings and told history without re-emitting.
  const reopened = await makeKernel().open("g");
  assert.ok((await reopened.call("main@1/respond", { text: "I listen." })).ok);
  assert.equal(calls.at(-1)!.at(-1)!.text, "[player] I listen.");
  const restored = await restore(makeKernel(), findPacks(), await save(makeKernel(), "g"));
  assert.ok((await restored.call("main@1/respond", { text: "I nod." })).ok);
  assert.equal(calls.at(-1)!.at(-1)!.text, "[player] I nod.");

  // Undo turns + undo change.set reverts cleanly back to defaults (no style facts emitted).
  for (let i = 0; i < 3; i++) {
    const res = await reopened.call("kernel@1/undo", null);
    assert.ok(res.ok, JSON.stringify(res));
  }
  assert.ok((await reopened.call("main@1/respond", { text: "Back to default." })).ok);
  assert.equal(calls.at(-1)!.at(-1)!.text, "[player] Back to default.");

  // Second route via goto diverges cleanly to omniscient perspective.
  assert.ok((await reopened.call("kernel@1/goto", { step: beforeChange })).ok);
  assert.ok((await reopened.call("kernel@1/change", { set: { "official.narrator": { perspective: "omniscient" } } })).ok);
  assert.ok((await reopened.call("main@1/respond", { text: "A gull wheels overhead." })).ok);
  const branch = calls.at(-1)!;
  assert.match(branch.at(-1)!.text, /omniscient/i);
  assert.doesNotMatch(branch.at(-1)!.text, /first person/i);

  // Bundled mist-harbour stays quiet with default settings.
  const packs = findPacks();
  const { start } = await loadWorld(mistHarbourFolder, "en", [], packs);
  const simpleCalls: Message[][] = [];
  const simpleKernel = createKernel({
    plugins: [
      storageSqlite(":memory:"),
      definePlugin({ id: "test.m", scope: "host" }).provide(model, {
        async text({ messages }) {
          simpleCalls.push(structuredClone(messages));
          return { model: "fake", text: "Waves lap.", toolCalls: [], usage };
        },
      }),
      ...gamePlugins,
    ],
    texts: officialTexts,
    random: () => 0.5,
  });
  const mh = await simpleKernel.create({ id: "mh", ...start });
  assert.ok((await mh.call("character@1/choose", { option: "climbing" })).ok);
  assert.ok((await mh.call("character@1/choose", { option: "shoulder" })).ok);
  assert.ok((await mh.call("main@1/respond", { text: "I am Ash." })).ok);
  assert.ok(simpleCalls.length > 0);
  assert.doesNotMatch(simpleCalls[0]![1]!.text, /Narrative perspective:|Passage length:|Share of dialogue:/);

  // CLI /set updates official.narrator style, applies on next turn, and /undo reverts cleanly.
  const root = resolve(import.meta.dirname, "..");
  const cliDb = join(dir, "cli.db");
  const cli = spawnSync(
    process.execPath,
    [join(root, "cli/play.ts"), "--demo", "--world", mistHarbourFolder, "--language", "en", "--games", cliDb],
    {
      cwd: root,
      input: "1\n1\nI am Ash\n/set official.narrator perspective first\nI open the satchel.\n/undo\n/undo\n/quit\n",
      encoding: "utf8",
    },
  );
  assert.equal(cli.status, 0, cli.stderr);
  const cliStore = storageSqlite(cliDb);
  clean.add(() => cliStore.close());
  const cliKernel = createKernel({
    plugins: [cliStore, definePlugin({ id: "test.m2", scope: "host" }).provide(model, { async text() { return { model: "fake", text: "ok", toolCalls: [], usage }; } }), ...gamePlugins],
    texts: officialTexts,
  });
  const cliGame = await cliKernel.open("default");
  const savedCli = await save(cliKernel, "default");
  const allTalk = savedCli.steps.flatMap((s) => s.changes).filter((c) => c.plugin === "official.narrator" && c.key === "talk");
  assert.match(JSON.stringify(allTalk), /first person/i);
  // Active lineage after two /undo commands (turn + /set) reverted cleanly to defaults.
  const activeTalk = cliGame.steps().flatMap((s) => s.changes).filter((c) => c.plugin === "official.narrator" && c.key === "talk");
  assert.doesNotMatch(JSON.stringify(activeTalk), /first person/i);
});

test("narrator author's note injects only in newest message, preserves prompt prefix, resets cleanly, and validates length", async () => {
  const { game, calls, say, set } = await setup();
  const t1 = await say("I step onto the wharf.");
  assert.equal(t1.at(-1)!.text, "[player] I step onto the wharf.");
  const prefix1 = structuredClone(t1);

  // Setting author's note keeps system prompt and prior turns byte-for-byte identical.
  assert.ok((await set({ note: "Keep tension high and emphasize salt air." })).ok);
  const t2 = await say("I check the moorings.");
  assert.deepEqual(t2.slice(0, prefix1.length), prefix1);
  assert.match(t2.at(-1)!.text, /Author's note: Keep tension high and emphasize salt air\./);

  // Unchanged note does not repeat on the next turn.
  const t3 = await say("I listen to the ropes.");
  assert.equal(t3.at(-1)!.text, "[player] I listen to the ropes.");

  // Updating note replaces without "No longer true" clutter; clearing emits clear notice once.
  assert.ok((await set({ note: "Slow down for a quiet dialogue beat." })).ok);
  const t4 = await say("I hail the watchman.");
  assert.match(t4.at(-1)!.text, /Author's note: Slow down for a quiet dialogue beat\./);
  assert.doesNotMatch(t4.at(-1)!.text, /No longer true/);

  assert.ok((await set({ note: "" })).ok);
  const t5 = await say("I nod and move on.");
  assert.match(t5.at(-1)!.text, /Author's note: cleared/);
  const t6 = await say("I keep walking.");
  assert.equal(t6.at(-1)!.text, "[player] I keep walking.");

  // Undo reverts note changes cleanly and >400 char notes are rejected.
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  const afterUndo = await say("Back before clearing.");
  assert.equal(afterUndo.at(-1)!.text, "[player] Back before clearing.");
  const tooLong = await set({ note: "x".repeat(401) });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error.code, "invalid_input");

  // Localized author's note in zh-CN.
  const zh = await setup({ world: "\u6d77\u96fe\u3002", note: "\u52a0\u5f3a\u60ac\u7591\u6c1b\u56f4\u3002" }, { language: "zh-CN" });
  assert.match(zh.calls[0]![1]!.text, /\u4f5c\u8005\u5907\u6ce8\uff1a\u52a0\u5f3a\u60ac\u7591\u6c1b\u56f4\u3002/);
  assert.ok(calls.length > 0);
});
