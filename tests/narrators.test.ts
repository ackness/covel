import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, view, type Json } from "#kernel";
import { after } from "#contracts/after";
import { passageEvidence } from "#contracts/agent";
import { decision, type DecisionAnswer } from "#contracts/decision";
import { facts } from "#contracts/facts";
import { lore } from "#contracts/lore";
import { model, type Message } from "#contracts/model";
import { narration } from "#contracts/narration";
import { plot } from "#contracts/plot";
import { signals } from "#contracts/watch";
import { createDebugStore, debugPlugin } from "../plugins/debug-jsonl/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { castFromScene, matchDialogueLine, parseDialogue } from "../web/shared/dialogue.ts";
import { cleanup, closeHttp } from "./cleanup.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { createPluginHarness, official } from "./plugin-harness.ts";

const usage = { input: 20, cached: 0, output: 15 };

test("official.narrator-cast voices present cast with cache-safe prefixes, stop abort, exact-id/empty-scene/reserved-id safety, and undo/restore", async () => {
  const actorCalls: { speaker: string; sys: string; messages: Message[] }[] = [];
  const judgeInputs: string[] = [];
  let failSpeaker: string | undefined;
  let abortOnSpeaker: (() => void) | undefined;
  let narratorCalls = 0;

  const castModel = definePlugin({ id: "test.cast-model", scope: "host" }).provide(model, {
    async text({ purpose, messages }, ctx) {
      if (purpose === "judge") {
        judgeInputs.push(messages.at(-1)!.text);
        return { model: "test", text: "none", toolCalls: [], usage };
      }
      if (purpose === "actor") {
        const sys = messages[0]!.text;
        const speaker = /ONLY as (.+?) in/.exec(sys)?.[1] ?? "unknown";
        actorCalls.push({ speaker, sys, messages: structuredClone(messages) });
        if (abortOnSpeaker) { const stop = abortOnSpeaker; abortOnSpeaker = undefined; stop(); if (ctx.signal.aborted) throw new Error("aborted"); }
        if (speaker === failSpeaker) throw new Error("actor down");
        if (speaker === "Adam") return { model: "test", text: '"Zinnia left a lantern by the gate."', toolCalls: [], usage };
        if (speaker === "Ben") return { model: "test", text: '"Hi."', toolCalls: [], usage };
        return { model: "test", text: `"${speaker} responds (${messages.length})."`, toolCalls: [], usage };
      }
      narratorCalls += 1;
      return { model: "test", text: "Silent courtyard.", toolCalls: [], usage };
    },
  });

  const makeK = () => createKernel({ plugins: [storageMemory(), castModel, ...official.plugins], texts: official.texts, random: () => 0.5 });
  const k = makeK();
  const game = await k.create({
    id: "cast-g", main: "official.narrator-cast", plugins: ["official.narrator-cast", "official.scene", "official.time", "official.sheet"],
    settings: {
      "official.narrator-cast": {
        world: "Lantern pier.", maxSpeakers: 2, strategy: "mention",
        cast: [
          { id: "su", name: "Su Yao", aliases: ["Clerk"], voice: "Measured clerk." },
          { id: "lin", name: "Captain Lin", aliases: ["Skipper"], voice: "Blunt smuggler." },
          { id: "ge", name: "Old Ge", voice: "Cautious boatman." },
        ],
      },
      "official.scene": { places: [{ id: "pier", name: "Pier" }], cast: [{ id: "su", name: "Su Yao" }, { id: "lin", name: "Captain Lin" }, { id: "ge", name: "Old Ge" }], start: { place: "pier", present: ["su", "lin"] } },
      "official.sheet": { values: [{ id: "tide", name: "Tide", rule: "Height", start: 3, min: 0, max: 10 }] },
    },
  });
  await game.resume();
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Su Yao", "Captain Lin"]);
  assert.match(actorCalls[0]!.messages.at(-1)!.text, /Tide/);
  const suFirst = structuredClone(actorCalls[0]!.messages);

  // Alias mention orders Captain Lin first; Su Yao preserves prefix, hears Lin's line, and formats Name: "...".
  actorCalls.length = 0;
  assert.ok((await game.call("main@1/respond", { text: "Skipper, is the boat ready?" })).ok);
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Captain Lin", "Su Yao"]);
  assert.deepEqual(actorCalls[1]!.messages.slice(0, suFirst.length), suFirst);
  assert.doesNotMatch(actorCalls[1]!.messages.at(-1)!.text, /Tide/);
  assert.match(actorCalls[1]!.messages.at(-1)!.text, /Captain Lin:/);
  const shown = game.render(game.steps().at(-1)!.shows[0]!, "en");
  assert.ok(shown.type === "text" && /^Captain Lin: "Captain Lin responds[\s\S]*\n\nSu Yao: "Su Yao responds/.test(shown.text));

  // Player setting maxSpeakers=1 + round-robin rotates without repeating last speaker; partial failure degrades cleanly.
  assert.ok((await game.call("kernel@1/change", { set: { "official.narrator-cast": { maxSpeakers: 1, strategy: "round-robin" } } })).ok);
  actorCalls.length = 0;
  assert.ok((await game.call("main@1/respond", { text: "Wait." })).ok);
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Captain Lin"]);

  assert.ok((await game.call("kernel@1/change", { set: { "official.narrator-cast": { maxSpeakers: 2 } } })).ok);
  failSpeaker = "Su Yao";
  assert.ok((await game.call("main@1/respond", { text: "Anyone?" })).ok);
  assert.ok((game.render(game.steps().at(-1)!.shows[0]!, "en") as { text: string }).text.startsWith("Captain Lin:"));
  failSpeaker = undefined;

  // Restore & undo preserve state.
  assert.equal((await makeK().restore("cast-copy", await k.save("cast-g"))).steps().length, game.steps().length);
  const respondsBefore = game.steps().filter((s) => s.call.name === "main@1/respond").length;
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal(game.steps().filter((s) => s.call.name === "main@1/respond").length, respondsBefore - 1);

  // 3rd rotating actor receives established sheet/time facts on first spoken turn; game.stop() halts mid-turn immediately.
  const rot = await k.create({
    id: "cast-rot", main: "official.narrator-cast", plugins: ["official.narrator-cast", "official.time", "official.sheet"],
    settings: {
      "official.narrator-cast": { world: "Pier.", maxSpeakers: 2, strategy: "round-robin", cast: [{ id: "su", name: "Su Yao", voice: "C." }, { id: "lin", name: "Captain Lin", voice: "S." }, { id: "ge", name: "Old Ge", voice: "B." }] },
      "official.sheet": { values: [{ id: "tide", name: "Tide", rule: "H", start: 4, min: 0, max: 10 }] },
    },
  });
  actorCalls.length = 0;
  await rot.resume();
  actorCalls.length = 0;
  assert.ok((await rot.call("main@1/respond", { text: "What is the tide?" })).ok);
  assert.equal(actorCalls[0]!.speaker, "Old Ge");
  assert.match(actorCalls[0]!.messages.at(-1)!.text, /Tide.*4/);
  assert.match(actorCalls[0]!.messages.at(-1)!.text, /Morning/);

  actorCalls.length = 0;
  abortOnSpeaker = () => rot.stop();
  const aborted = await rot.call("main@1/respond", { text: "Hold." });
  assert.equal(!aborted.ok && aborted.error.code, "cancelled");
  assert.equal(actorCalls.length, 1);

  // Empty scene falls back to narrator; exact-id beats alias & dedupes; multi-speaker before reaches lore & bookkeeper; "_narrator"/"_news" never collide.
  actorCalls.length = 0; narratorCalls = 0;
  const empty = await k.create({
    id: "empty-sc", main: "official.narrator-cast", plugins: ["official.narrator-cast", "official.scene"],
    settings: {
      "official.narrator-cast": { world: "Yard.", cast: [{ id: "_narrator", name: "Ada", voice: "ADA_VOICE" }] },
      "official.scene": { places: [{ id: "yard", name: "Yard" }, { id: "vault", name: "Vault" }], cast: [{ id: "_narrator", name: "Ada" }], start: { place: "yard", present: [] } },
    },
  });
  await empty.resume();
  assert.equal(actorCalls.length, 0);
  assert.equal(narratorCalls, 1);

  actorCalls.length = 0;
  const alias = await k.create({
    id: "alias-sc", main: "official.narrator-cast", plugins: ["official.narrator-cast", "official.scene"],
    settings: {
      "official.narrator-cast": { world: "Dock.", maxSpeakers: 3, strategy: "mention", cast: [{ id: "ann", name: "Ann", aliases: ["Bob"], voice: "ANN_VOICE" }, { id: "bob", name: "Bob", voice: "BOB_VOICE" }] },
      "official.scene": { places: [{ id: "dock", name: "Dock" }], cast: [{ id: "ann", name: "Ann" }, { id: "bob", name: "Bob" }, { id: "dup", name: "Ann" }], start: { place: "dock", present: ["ann", "bob", "dup"] } },
    },
  });
  await alias.resume();
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Ann", "Bob"]);
  assert.match(actorCalls[0]!.sys, /ANN_VOICE/);
  assert.match(actorCalls[1]!.sys, /BOB_VOICE/);

  // Actor id "_news" alongside Ben preserves full multi-speaker before for lore + bookkeeper.
  actorCalls.length = 0; judgeInputs.length = 0;
  const multi = await k.create({
    id: "multi-news", main: "official.narrator-cast", plugins: ["official.narrator-cast", "official.lore", "official.bookkeeper"],
    settings: {
      "official.narrator-cast": { world: "Gate.", maxSpeakers: 2, cast: [{ id: "_news", name: "Adam", voice: "Talk." }, { id: "ben", name: "Ben", voice: "Terse." }] },
      "official.lore": { entries: [{ id: "zinnia", name: "Zinnia", category: "person", about: "Keeper.", text: "ZINNIA_LORE_FACT" }] },
    },
  });
  await multi.resume();
  actorCalls.length = 0; judgeInputs.length = 0;
  assert.ok((await multi.call("main@1/respond", { text: "What next?" })).ok);
  assert.match(actorCalls[0]!.messages.at(-1)!.text, /ZINNIA_LORE_FACT/);
  assert.match(judgeInputs[0]!, /Zinnia left a lantern/);
  assert.match(judgeInputs[0]!, /Ben: "Hi\."/);
});

test("official.narrator-cast unifies lore profiles, isolates private secrets and scene presence history, and supports smart decision@1 speaker selection", async () => {
  const actorCalls: { speaker: string; sys: string; messages: Message[] }[] = [];
  const decisionStates: unknown[] = [];
  let decisionMode: "normal" | "low" | "empty" | "throw" = "normal";
  let turnTag = "T0";

  const castModel = definePlugin({ id: "test.cast-unified-model", scope: "host" })
    .provide(model, {
      async text({ purpose, messages }) {
        if (purpose === "actor") {
          const sys = messages[0]!.text;
          const speaker = /ONLY as (.+?) in/.exec(sys)?.[1] ?? "unknown";
          actorCalls.push({ speaker, sys, messages: structuredClone(messages) });
          return { model: "test", text: `"${speaker} says ${turnTag}."`, toolCalls: [], usage };
        }
        return { model: "test", text: `Narrator ${turnTag}.`, toolCalls: [], usage };
      },
    })
    .provide(decision, {
      async decide({ state, questions }) {
        decisionStates.push(state);
        if (decisionMode === "throw") throw new Error("decision unavailable");
        if (decisionMode === "empty") return { model: "test-dec", answers: {}, usage };
        const answers: Record<string, DecisionAnswer> = {};
        for (const k of Object.keys(questions)) {
          if (decisionMode === "low") {
            answers[k] = { type: "boolean", probability: k === "a1" ? 0.4 : 0.1 };
          } else {
            answers[k] = { type: "boolean", probability: k === "a2" ? 0.9 : k === "a0" ? 0.7 : 0.2 };
          }
        }
        return { model: "test-dec", answers, usage };
      },
    });

  const k = createKernel({ plugins: [storageMemory(), castModel, ...official.plugins], texts: official.texts, random: () => 0.5 });

  // (a)-(c): Empty narrator-cast.cast inherits voice/rules/secrets from official.lore, isolates secrets per actor, and isolates log by scene presence.
  const game = await k.create({
    id: "cast-unified",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.scene", "official.lore"],
    settings: {
      "official.narrator-cast": { world: "Mist pier.", maxSpeakers: 2, strategy: "mention", cast: [] },
      "official.scene": {
        places: [{ id: "pier", name: "Pier" }],
        cast: [
          { id: "su", name: "Su Yao" },
          { id: "lin", name: "Captain Lin" },
          { id: "ge", name: "Old Ge" },
        ],
        start: { place: "pier", present: ["su"] },
      },
      "official.lore": {
        entries: [
          { id: "su", name: "Su Yao", category: "person", text: "Harbor clerk.", voice: "SU_LORE_VOICE", rules: ["SU_LORE_RULE"], secrets: ["SU_SECRET_ONLY"] },
          { id: "lin", name: "Captain Lin", category: "person", text: "Smuggler captain.", voice: "LIN_LORE_VOICE", rules: ["LIN_LORE_RULE"], secrets: ["LIN_SECRET_ONLY"] },
          { id: "ge", name: "Old Ge", category: "person", text: "Watchman.", voice: "GE_LORE_VOICE", rules: ["GE_LORE_RULE"], secrets: ["GE_SECRET_ONLY"] },
          { id: "lock", name: "the lock", text: "SILENT_WITNESS_CLUE" },
        ],
      },
    },
  });

  // Turn 0 (opening): only Su Yao is present; gets voice, rules, and secrets from official.lore.
  turnTag = "OPEN_ONLY_SU";
  await game.resume();
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Su Yao"]);
  assert.match(actorCalls[0]!.sys, /SU_LORE_VOICE[\s\S]*SU_LORE_RULE[\s\S]*SU_SECRET_ONLY/);
  assert.doesNotMatch(actorCalls[0]!.sys, /LIN_SECRET_ONLY|GE_SECRET_ONLY/);

  // Turn 1: still only Su Yao present.
  actorCalls.length = 0;
  turnTag = "T1_ONLY_SU";
  assert.ok((await game.call("main@1/respond", { text: "T1_WHISPER_TO_SU" })).ok);
  const suAfterT1 = structuredClone(actorCalls[0]!.messages);

  // Turn 2: Captain Lin and Old Ge enter; Su Yao and Captain Lin speak (Old Ge is present but silent).
  assert.ok((await game.call("scene@1/move", { place: "pier", present: ["su", "lin", "ge"] })).ok);
  actorCalls.length = 0;
  turnTag = "T2_ALL_THREE";
  assert.ok((await game.call("main@1/respond", { text: "Su Yao and Captain Lin, check the lock." })).ok);
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Su Yao", "Captain Lin"]);
  // Su Yao preserves prompt-cache prefix across turns.
  assert.deepEqual(actorCalls[0]!.messages.slice(0, suAfterT1.length), suAfterT1);
  // Captain Lin inherits lore voice/rules/secrets, NEVER sees Su's secret, and NEVER sees Turn 1 lines spoken while absent.
  const linCall = actorCalls[1]!;
  assert.match(linCall.sys, /LIN_LORE_VOICE[\s\S]*LIN_LORE_RULE[\s\S]*LIN_SECRET_ONLY/);
  assert.doesNotMatch(JSON.stringify(linCall.messages), /SU_SECRET_ONLY|GE_SECRET_ONLY|OPEN_ONLY_SU|T1_ONLY_SU|T1_WHISPER_TO_SU/);
  assert.match(linCall.messages.at(-1)!.text, /Su Yao says T2_ALL_THREE/);
  const suAfterT2 = structuredClone(actorCalls[0]!.messages);

  // Turn 3: Su Yao leaves; Old Ge speaks -> Old Ge DOES see Turn 2 lines (was present), still NEVER sees Turn 1 lines or others' secrets.
  assert.ok((await game.call("scene@1/move", { place: "pier", present: ["lin", "ge"] })).ok);
  actorCalls.length = 0;
  turnTag = "T3_WITHOUT_SU";
  assert.ok((await game.call("main@1/respond", { text: "Old Ge, what did you hear? T3_PLAYER_LINE" })).ok);
  const geCall = actorCalls.find((c) => c.speaker === "Old Ge")!;
  assert.ok(geCall);
  assert.match(geCall.sys, /GE_LORE_VOICE[\s\S]*GE_LORE_RULE[\s\S]*GE_SECRET_ONLY/);
  assert.doesNotMatch(JSON.stringify(geCall.messages), /SU_SECRET_ONLY|LIN_SECRET_ONLY|OPEN_ONLY_SU|T1_ONLY_SU|T1_WHISPER_TO_SU|while away/);
  assert.match(geCall.messages.at(-1)!.text, /SILENT_WITNESS_CLUE/);
  assert.match(geCall.messages.at(-1)!.text, /Su Yao says T2_ALL_THREE/);
  assert.match(geCall.messages.at(-1)!.text, /Captain Lin says T2_ALL_THREE/);

  // Turn 4: Su Yao returns -> Su Yao misses Turn 3 lines spoken while absent, while keeping prompt-cache prefix.
  assert.ok((await game.call("scene@1/move", { place: "pier", present: ["su", "lin", "ge"] })).ok);
  actorCalls.length = 0;
  turnTag = "T4_SU_RETURNS";
  assert.ok((await game.call("main@1/respond", { text: "Su Yao, welcome back." })).ok);
  const suT4 = actorCalls.find((c) => c.speaker === "Su Yao")!;
  assert.ok(suT4);
  assert.deepEqual(suT4.messages.slice(0, suAfterT2.length), suAfterT2);
  assert.doesNotMatch(suT4.messages.at(-1)!.text, /T3_WITHOUT_SU|T3_PLAYER_LINE/);

  // (d): strategy: "smart" picks speakers by decision@1 probability, falls back to top 1 when all < 0.5, and falls back to "mention" on error.
  assert.ok((await game.call("kernel@1/change", { set: { "official.narrator-cast": { strategy: "smart", maxSpeakers: 2 } } })).ok);
  actorCalls.length = 0;
  decisionStates.length = 0;
  decisionMode = "normal";
  turnTag = "T5_SMART";
  assert.ok((await game.call("main@1/respond", { text: "The fog thickens." })).ok);
  assert.equal(decisionStates.length, 1);
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Old Ge", "Su Yao"]);

  actorCalls.length = 0;
  decisionMode = "low";
  assert.ok((await game.call("main@1/respond", { text: "Silence falls." })).ok);
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Captain Lin"]);

  actorCalls.length = 0;
  decisionMode = "empty";
  assert.ok((await game.call("main@1/respond", { text: "Captain Lin, answer me now." })).ok);
  assert.equal(actorCalls[0]!.speaker, "Captain Lin");

  actorCalls.length = 0;
  decisionMode = "throw";
  assert.ok((await game.call("main@1/respond", { text: "Captain Lin, answer me." })).ok);
  assert.equal(actorCalls[0]!.speaker, "Captain Lin");

  // (e): Shared aliases never leak secrets across actors, hidden lore stays out of actor prompts, and alias fallback never merges distinct scene histories.
  const isoGame = await k.create({
    id: "cast-iso-guards",
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.scene", "official.lore"],
    settings: {
      "official.narrator-cast": {
        world: "Deck.", maxSpeakers: 2, strategy: "mention",
        cast: [{ id: "ada", name: "Ada", aliases: ["Bob"], voice: "ADA_VOICE" }],
      },
      "official.scene": {
        places: [{ id: "deck", name: "Deck" }],
        cast: [
          { id: "ada", name: "Ada", aliases: ["Captain"] },
          { id: "bob", name: "Bob", aliases: ["Captain"] },
          { id: "mole", name: "Mole" },
        ],
        start: { place: "deck", present: ["ada", "mole"] },
      },
      "official.lore": {
        entries: [
          { id: "ada", name: "Ada", keys: ["Captain"], category: "person", text: "Ada bg.", secrets: ["A_SECRET"] },
          { id: "mole", name: "Mole", category: "person", hidden: true, text: "MOLE_BG", secrets: ["MOLE_SECRET"] },
        ],
      },
    },
  });
  actorCalls.length = 0;
  turnTag = "PRIVATE_TO_A";
  await isoGame.resume();
  const moleCall = actorCalls.find((c) => c.speaker === "Mole")!;
  assert.ok(moleCall);
  assert.doesNotMatch(moleCall.sys, /MOLE_BG|MOLE_SECRET|A_SECRET/);

  assert.ok((await isoGame.call("scene@1/move", { place: "deck", present: ["bob"] })).ok);
  actorCalls.length = 0;
  turnTag = "BOB_TURN";
  assert.ok((await isoGame.call("main@1/respond", { text: "Hello Bob." })).ok);
  assert.deepEqual(actorCalls.map((c) => c.speaker), ["Bob"]);
  assert.doesNotMatch(JSON.stringify(actorCalls[0]!.messages), /A_SECRET|ADA_VOICE|PRIVATE_TO_A/);
});

test("returning cast members hear only witnessed or retold facts across compaction, restore and undo", async () => {
  const main = "official.narrator-cast";
  const cast = [{ id: "ava", name: "Ava" }, { id: "ben", name: "Ben" }];
  const h = await createPluginHarness({
    [main]: { compactAt: 1000, cast: cast.map((c) => ({ ...c, voice: "Quiet.", secrets: [`${c.name}_PRIVATE`] })) },
    "official.scene": { places: [{ id: "pier", name: "Pier" }], cast, start: { present: ["ava", "ben"] } },
    "official.journal": { blocks: [{ id: "clue", name: "Clue" }] },
    "official.lore": { entries: [
      { id: "tide", name: "Tide", always: true, text: "PUBLIC_TIDE" },
      { id: "pear", name: "Golden Pear", text: "OWL_MARKER" },
      { id: "bell", name: "Glass Bell", keys: ["Chime"], caseSensitive: true, secondaryKeys: ["glass"], text: "BELL_MARKER" },
    ] },
  }, {
    main, plugins: [main, "official.scene", "official.lore", "official.journal", "official.relations", "official.bookkeeper"],
    onModel: ({ purpose }) => purpose === "compact" ? Promise.resolve({ text: "Fog at the pier." }) : undefined,
  });
  const actor = (name: string) => h.asked.findLast((r) => r.purpose === "actor" && r.messages[0]!.text.includes(`ONLY as ${name} in`))!;
  const benStart = actor("Ben").messages, avaStart = actor("Ava").messages;
  const move = async (present: string[]) => assert.ok((await h.game.call("scene@1/move", { place: "pier", present })).ok);
  await move(["ava"]);
  const clue = (text: string | null) => ({ name: "journal@1/note", input: { id: "clue", text } });
  await h.turn("Tell me about Golden Pear.", "AVA_ONLY: I found a glass Chime.", clue("NOTE_MARKER"),
    { name: "relations@1/set", input: { from: "Ava", to: "Owl", label: "REL_MARKER" } },
    { name: "lore@1/learn", input: { name: "Lost Key", category: "item", about: "KEY_MARKER", keys: ["Brass Token"] } });
  const ava = actor("Ava");
  assert.deepEqual(ava.messages.slice(0, avaStart.length), avaStart);
  assert.match(ava.last, /Golden Pear: OWL_MARKER/);
  assert.doesNotMatch(JSON.stringify(ava.messages), /Ben_PRIVATE/);

  await move(["ava", "ben"]);
  await h.turn("Welcome back Ben", "Hello.", clue(null));
  assert.deepEqual(h.asked.map((r) => r.purpose), ["actor", "actor", "judge"]);
  const ben = actor("Ben");
  const unseen = /OWL_MARKER|BELL_MARKER|KEY_MARKER|NOTE_MARKER|REL_MARKER|AVA_ONLY|Ava_PRIVATE/;
  assert.deepEqual(ben.messages.slice(0, benStart.length), benStart);
  assert.doesNotMatch(JSON.stringify(ben.messages), unseen);
  assert.match(ben.last, /missed 1 exchange while away/);
  for (const marker of ["BELL_MARKER", "KEY_MARKER", "NOTE_MARKER", "REL_MARKER"]) assert.ok(actor("Ava").last.includes(marker));
  assert.doesNotMatch(actor("Ava").last, /while away/);

  await h.turn("Ben, let me tell you about Golden Pear and the glass chime.");
  assert.deepEqual(actor("Ben").messages.slice(0, ben.messages.length), ben.messages);
  assert.match(actor("Ben").last, /OWL_MARKER/);
  assert.doesNotMatch(actor("Ben").last, /while away|BELL_MARKER|KEY_MARKER|NOTE_MARKER/);
  assert.match(actor("Ava").last, /No longer true: .*NOTE_MARKER/);
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  for (let i = 0; i < 5; i++) {
    await h.turn("Ben, wait by the pier.", "Waves lap against the jetty. ".repeat(10));
    assert.doesNotMatch(JSON.stringify(actor("Ben").messages), unseen);
  }
  assert.match(actor("Ben").messages[1]!.text, /\[summary\]/);
  assert.match(actor("Ben").last, /PUBLIC_TIDE/);

  const copy = await h.roundTrip();
  h.asked.length = 0;
  assert.ok((await copy.call("main@1/respond", { text: "Ben, how is the weather?" })).ok);
  assert.doesNotMatch(JSON.stringify(actor("Ben").messages), unseen);
  await h.turn("Ava, what was made of glass?", "A Chime and a Brass Token.");
  assert.match(actor("Ben").last, /BELL_MARKER[\s\S]*KEY_MARKER/);
  assert.doesNotMatch(JSON.stringify(actor("Ben").messages), /OWL_MARKER|Ava_PRIVATE/);

  await move([]);
  await h.turn("Inspect Golden Pear.", "ALONE_AT_PIER");
  assert.match(h.asked[0]!.last, /OWL_MARKER/);
  await h.turn("Wait.");
  await move(["ben"]);
  await h.turn("Welcome back Ben");
  assert.match(actor("Ben").last, /missed 2 exchanges while away/);
  assert.doesNotMatch(JSON.stringify(actor("Ben").messages), /ALONE_AT_PIER|OWL_MARKER/);
});

test("official.narrator-gm, spectator, dialogue, shared diffFacts, and web/shared/dialogue parser work cleanly", async () => {
  // GM mode ([gm], time after@1, check@1/attempt) & Spectator mode ([spectator], Continue chip, time + undo).
  const gm = await createPluginHarness(
    { "official.narrator-gm": { world: "Salt crypts.", party: "Mira the scout." } },
    { main: "official.narrator-gm", plugins: ["official.narrator-gm", "official.time", "official.checks", "official.bookkeeper"], randoms: [0.7] },
  );
  const gm0 = structuredClone(gm.asked.find((r) => r.purpose === "narrate")!.messages);
  assert.match(gm0[0]!.text, /Game Master[\s\S]*Mira the scout/);
  const gmTurn = await gm.turn("A cold draft whistles.", "Mira tests the lock.", { name: "check@1/attempt", input: { what: "Pick lock", difficulty: "normal" } });
  assert.deepEqual(gmTurn.narrateMessages.slice(0, gm0.length), gm0);
  assert.match(gmTurn.narrateMessages.at(-1)!.text, /^\[gm\] A cold draft whistles/);
  assert.match(gmTurn.judge, /\[passage\]\n\[gm\] A cold draft whistles\.\n\n\[party\] Mira tests the lock\./);
  assert.deepEqual(passageEvidence({ before: "Earlier.", news: "[gm] Rain falls.", story: "Mira opens the gate." }), {
    context: "[before]\nEarlier.\n\n[gm]\nRain falls.", input: "[party]\nMira opens the gate.",
  });
  assert.deepEqual(passageEvidence({ before: "Earlier.", news: "[player] Open gate.", story: "Gate opens." }), {
    context: "[before]\nEarlier.\n\n[narrator]\nGate opens.", input: "Open gate.",
  });
  assert.match(gm.asked.findLast((r) => r.purpose === "narrate")!.last, /^\[event\] .*"reason":"check".*"Pick lock"/);
  assert.match(JSON.stringify(await gm.viewsOf(gm.game, "en", "status")), /Afternoon/);

  const sp = await createPluginHarness(
    { "official.narrator-spectator": { world: "Quiet harbor." } },
    { main: "official.narrator-spectator", plugins: ["official.narrator-spectator", "official.time"] },
  );
  assert.ok((await sp.viewsOf(sp.game, "en", "ideas")).some((v) => v.block.type === "choices" && v.block.options.some((o) => o.label === "Continue story")));
  const sp0 = structuredClone(sp.asked.at(-1)!.messages);
  const sp1 = await sp.turn("Continue the story.", 'Su Yao: "Tide turns."');
  assert.deepEqual(sp1.narrateMessages.slice(0, sp0.length), sp0);
  assert.match(sp1.narrateMessages.at(-1)!.text, /^\[spectator\] Continue the story\./);
  assert.match(JSON.stringify(await sp.viewsOf(sp.game, "en", "status")), /Afternoon/);
  assert.ok((await sp.game.call("kernel@1/undo", null)).ok);
  assert.match(JSON.stringify(await sp.viewsOf(sp.game, "en", "status")), /Morning/);

  // Dialogue narrator behind main@1 with scene+time+plot coexistence, cache-safe prefix, undo/restore, and zh rules.
  const dlg = await createPluginHarness(
    {
      "official.narrator-dialogue": { world: "Mistport pier." },
      "official.scene": { places: [{ id: "pier", name: "Mist Pier", mood: "quiet" }], cast: [{ id: "su", name: "Su Yao" }, { id: "ge", name: "Old Ge" }], start: { place: "pier", present: ["su"] } },
      "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } },
      "official.plot": { points: [{ id: "bell", quest: "Harbor", goal: "Hear bell", when: "Bell strikes." }] },
    },
    { main: "official.narrator-dialogue", plugins: ["official.narrator-dialogue", "official.bookkeeper", "official.scene", "official.time", "official.plot"] },
  );
  const d0 = structuredClone(dlg.asked.find((r) => r.purpose === "narrate")!.messages);
  assert.match(d0[0]!.text, /Name: "\.\.\."/);
  const d1 = await dlg.turn("Step onto planks", 'Su Yao: "Old Ge is coming."', { name: "scene@1/cast", input: { enter: ["ge"] } }, { name: "plot@1/happened", input: { id: "bell" } });
  const seq1 = dlg.game.steps().at(-1)!.seq;
  assert.deepEqual(d1.narrateMessages.slice(0, d0.length), d0);
  const d2 = await dlg.turn("Ask tide", 'Old Ge: "Ebb falls fast."');
  assert.deepEqual(d2.narrateMessages.slice(0, d1.narrateMessages.length), d1.narrateMessages);
  assert.match(d2.narrator, /Old Ge[\s\S]*Evening/);
  assert.equal((await dlg.roundTrip("dlg-copy")).steps().length, dlg.game.steps().length);
  assert.ok((await dlg.game.call("kernel@1/undo", null)).ok);
  assert.equal(dlg.game.steps().at(-1)!.parent, seq1);
  const zhDlg = await createPluginHarness({ "official.narrator-dialogue": { world: "\u96fe\u6e2f\u3002" } }, { main: "official.narrator-dialogue", plugins: ["official.narrator-dialogue"], language: "zh-CN" });
  assert.match(zhDlg.asked[0]!.messages[0]!.text, /\u59d3\u540d\uff1a/);

  // Shared diffFacts: sends revocation once, resends after undo, and queries facts@1 once per turn in narrator-cast.
  let activeFact: string | undefined = "Lantern glows pale blue.";
  const shared: Record<string, string> = {};
  let tellCount = 0;
  const userPrompts: string[] = [];
  const probeFacts = definePlugin({ id: "test.probe-facts" }).provide(facts, {
    async tell(): Promise<Record<string, string>> { tellCount += 1; return activeFact ? { "test.probe/lantern": activeFact, ...shared } : shared; },
    async check() { return ""; },
  });
  const capModel = definePlugin({ id: "test.cap", scope: "host" }).provide(model, {
    async text({ messages }) { userPrompts.push(messages.at(-1)!.text); return { model: "test", text: "Quiet night.", toolCalls: [], usage }; },
  });
  for (const id of ["official.narrator-dialogue", "official.narrator-gm", "official.narrator-spectator"] as const) {
    activeFact = "Lantern glows pale blue.";
    userPrompts.length = 0;
    const k = createKernel({ plugins: [storageMemory(), capModel, probeFacts, ...official.plugins], texts: official.texts });
    const g = await k.create({ id: `d-${id}`, main: id, plugins: [id, "test.probe-facts"], settings: { [id]: { world: "Dock." } } });
    await g.resume();
    assert.match(userPrompts.at(-1)!, /Lantern glows pale blue/);
    activeFact = undefined;
    await g.call("main@1/respond", { text: "Wait." });
    assert.match(userPrompts.at(-1)!, /No longer true:.*Lantern glows pale blue/);
    await g.call("main@1/respond", { text: "Wait again." });
    assert.doesNotMatch(userPrompts.at(-1)!, /No longer true:/);
    await g.call("kernel@1/undo", null);
    await g.call("kernel@1/undo", null);
    await g.call("main@1/respond", { text: "Retry." });
    assert.match(userPrompts.at(-1)!, /No longer true:.*Lantern glows pale blue/);
  }
  activeFact = "Bell tolls twice.";
  tellCount = 0;
  userPrompts.length = 0;
  const ck = createKernel({ plugins: [storageMemory(), capModel, probeFacts, ...official.plugins], texts: official.texts });
  const cg = await ck.create({
    id: "dc", main: "official.narrator-cast", plugins: ["official.narrator-cast", "official.scene", "test.probe-facts"],
    settings: { "official.scene": { places: [{ id: "dock", name: "Dock" }], cast: [{ id: "a", name: "Ada" }, { id: "b", name: "Ben" }], start: { present: ["a", "b"] } } },
  });
  await cg.resume();
  assert.equal(tellCount, 1);
  activeFact = undefined;
  await cg.call("main@1/respond", { text: "Listen." });
  assert.equal(tellCount, 2);
  assert.equal(userPrompts.slice(-2).filter((p) => p.includes("No longer true:")).length, 2);
  assert.ok((await cg.call("scene@1/move", { place: "dock", present: ["a"] })).ok);
  activeFact = "Blue lantern signals danger.";
  shared["time/rule"] = "Dusk at six.";
  assert.ok((await cg.call("main@1/respond", { text: "Look." })).ok);
  assert.match(userPrompts.at(-1)!, /Blue lantern/);
  assert.ok((await cg.call("scene@1/move", { place: "dock", present: ["b"] })).ok);
  assert.ok((await cg.call("main@1/respond", { text: "Ben, look." })).ok);
  assert.doesNotMatch(userPrompts.at(-1)!, /Blue lantern/);
  assert.match(userPrompts.at(-1)!, /Dusk at six/);
  assert.ok((await cg.call("main@1/respond", { text: activeFact })).ok);
  assert.match(userPrompts.at(-1)!, /\[facts\]\nBlue lantern/);
  assert.equal(tellCount, 5);

  // web/shared/dialogue parser against scene cast.
  const cast = castFromScene([
    { plugin: "official.scene", block: { type: "card", title: "Mist Pier", image: "w/pier.webp", rows: [] } },
    { plugin: "official.scene", block: { type: "card", title: "Su Yao", image: "w/su.webp", rows: [{ name: "Expression", value: "calm" }] } },
    { plugin: "official.scene", block: { type: "card", title: "Old Ge", rows: [] } },
    { plugin: "official.scene", block: { type: "card", title: "\u82cf\u7a88", image: "w/su-zh.webp", rows: [] } },
  ]);
  assert.equal(matchDialogueLine('Su Yao: "Hi."', []), undefined);
  assert.deepEqual(matchDialogueLine('su yao: "Take this."', cast), { speaker: "Su Yao", avatar: "w/su.webp", text: '"Take this."' });
  assert.deepEqual(matchDialogueLine('**Old Ge** (quietly): "Four strokes."', cast), { speaker: "Old Ge", text: '"Four strokes."' });
  assert.deepEqual(matchDialogueLine('\u82cf\u7a88\uff1a\u201c\u96fe\u9759\u3002\u201d', cast), { speaker: "\u82cf\u7a88", avatar: "w/su-zh.webp", text: "\u201c\u96fe\u9759\u3002\u201d" });
  assert.equal(matchDialogueLine("10:30 the bell rings.", cast), undefined);
  assert.equal(matchDialogueLine("Su Yao:", cast, false), undefined);
  assert.deepEqual(matchDialogueLine("Su Yao:", cast, true), { speaker: "Su Yao", avatar: "w/su.webp", text: "" });
  assert.deepEqual(parseDialogue('Fog rolls.\n---\nSu Yao: "Come."\n\n> Old Ge: "Coming."', cast), [
    { text: "Fog rolls." },
    { speaker: "Su Yao", avatar: "w/su.webp", text: '"Come."' },
    { speaker: "Old Ge", text: '"Coming."' },
  ]);
});

test("narrator style settings and author's note preserve prompt prefix, localize, validate, and revert cleanly on undo/branch", async () => {
  const h = await createPluginHarness({ "official.narrator": { world: "Mist hangs over the harbour." } }, { plugins: ["official.narrator"] });
  const set = (fields: Record<string, Json>) => h.game.call("kernel@1/change", { set: { "official.narrator": fields } });

  // Defaults emit zero style noise.
  assert.equal(h.asked[0]!.last, '[event] {"reason":"start"}');
  const t1 = await h.turn("Look out to sea.");
  assert.equal(t1.narrator, "[player] Look out to sea.");
  const prefix1 = structuredClone(t1.narrateMessages);
  const beforeStyle = h.game.steps().at(-1)!.seq;

  // Mid-game style change preserves prefix; unchanged turn stays quiet; delta emits only changed field; reset to default emits once.
  assert.ok((await set({ perspective: "first", length: "short", dialogue: "high" })).ok);
  const t2 = await h.turn("Hail ferryman.");
  assert.deepEqual(t2.narrateMessages.slice(0, prefix1.length), prefix1);
  assert.match(t2.narrator, /first person[\s\S]*short[\s\S]*spoken dialogue/i);
  assert.equal((await h.turn("Wait.")).narrator, "[player] Wait.");

  assert.ok((await set({ perspective: "omniscient" })).ok);
  const t4 = await h.turn("Glance lighthouse.");
  assert.match(t4.narrator, /omniscient/i);
  assert.doesNotMatch(t4.narrator, /Passage length:|No longer true/);

  assert.ok((await set({ perspective: "default", length: "medium", dialogue: "balanced" })).ok);
  const t5 = await h.turn("Turn back.");
  assert.match(t5.narrator, /default style[\s\S]*medium length[\s\S]*balanced mix/i);
  assert.doesNotMatch(t5.narrator, /No longer true/);
  assert.equal((await h.turn("Walk home.")).narrator, "[player] Walk home.");

  // Author's note: prefix-safe inject, silent when unchanged, update without "No longer true", clear once, >400 rejected.
  const preNote = structuredClone(h.asked.at(-1)!.messages);
  assert.ok((await set({ note: "Emphasize salt air." })).ok);
  const n1 = await h.turn("Check moorings.");
  assert.deepEqual(n1.narrateMessages.slice(0, preNote.length), preNote);
  assert.match(n1.narrator, /Author's note: Emphasize salt air\./);
  assert.equal((await h.turn("Listen ropes.")).narrator, "[player] Listen ropes.");
  assert.ok((await set({ note: "Quiet dialogue beat." })).ok);
  assert.doesNotMatch((await h.turn("Hail watchman.")).narrator, /No longer true/);
  assert.ok((await set({ note: "" })).ok);
  assert.match((await h.turn("Nod.")).narrator, /Author's note: cleared/);
  assert.equal((await h.turn("Walk.")).narrator, "[player] Walk.");
  const tooLong = await set({ note: "x".repeat(401) });
  assert.equal(!tooLong.ok && tooLong.error.code, "invalid_input");

  // Restore & goto branch cleanly.
  assert.equal((await h.roundTrip("st-copy")).steps().length, h.game.steps().length);
  assert.ok((await h.game.call("kernel@1/goto", { step: beforeStyle })).ok);
  assert.ok((await set({ perspective: "third" })).ok);
  assert.match((await h.turn("Branch.")).narrator, /third person/i);

  // zh-CN & ja localization + non-player/invalid field refusals.
  const zh = await createPluginHarness(
    { "official.narrator": { world: "\u6d77\u96fe\u3002", perspective: "second", length: "short", dialogue: "high", note: "\u52a0\u5f3a\u60ac\u7591\u3002" } },
    { plugins: ["official.narrator"], language: "zh-CN" },
  );
  assert.match(zh.asked[0]!.last, /\u7b2c\u4e8c\u4eba\u79f0[\s\S]*\u7b80\u77ed[\s\S]*\u5bf9\u8bdd[\s\S]*\u4f5c\u8005\u5907\u6ce8\uff1a\u52a0\u5f3a\u60ac\u7591\u3002/);
  const ja = await createPluginHarness(
    { "official.narrator": { world: "\u9727\u306e\u6e2f\u3002", perspective: "first", length: "long", dialogue: "low" } },
    { plugins: ["official.narrator"], language: "ja" },
  );
  assert.match(ja.asked[0]!.last, /\u4e00\u4eba\u79f0[\s\S]*\u6587\u306e\u9577\u3055[\s\S]*\u4f1a\u8a71\u306e\u5272\u5408/);

  assert.equal((await zh.game.call("kernel@1/change", { set: { "official.narrator": { world: "x" } } })).ok, false);
  assert.equal((await zh.game.call("kernel@1/change", { set: { "official.narrator": { perspective: "fourth" } } })).ok, false);
  assert.equal((await zh.game.call("kernel@1/change", { set: { "official.narrator": { extra: "x" } } })).ok, false);
});

test("CLI /auto enforces 1..20 limit, stops on active focus/character baton, and halts immediately after failed follow-up", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-auto-cli-"));
  clean.dir(dir);
  const root = resolve(import.meta.dirname, "..");
  const packsDir = join(dir, "packs");
  const worldDir = join(packsDir, "check-spec");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "Check Watch", zh: "\u68c0\u5b9a\u65c1\u89c2" },
      main: "official.narrator-spectator",
      plugins: ["official.narrator-spectator", "official.bookkeeper", "official.checks"],
      settings: { "official.narrator-spectator": { world: "Rusted gate." } },
    }),
  );

  // 1. /auto 0 and /auto 21 rejected; /auto 3 advances exactly 3 steps.
  const run = spawnSync(
    process.execPath,
    [join(root, "cli/play.ts"), "--demo", "--packs", packsDir, "--world", "check-spec", "--language", "en", "--games", join(dir, "ok.db")],
    { cwd: root, input: "/auto 0\n/auto 21\n/auto 3\n/quit\n", encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal((run.stdout.match(/That input does not fit/g) ?? []).length, 2);
  assert.equal((run.stdout.match(/Heard: Continue the story\./g) ?? []).length, 3);

  // 2. /auto stops on active focus choice (mist-harbour character creation).
  const stopped = spawnSync(
    process.execPath,
    [join(root, "cli/play.ts"), "--demo", "--world", mistHarbourFolder, "--language", "en", "--games", join(dir, "mh.db")],
    { cwd: root, input: "/auto 3\n/quit\n", encoding: "utf8" },
  );
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.doesNotMatch(stopped.stdout, /Continue the story/);

  // 3. /auto halts immediately after a failed follow-up step with 0 retries or extra turns.
  const sse = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  let reqCount = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      reqCount += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tools?: unknown[] };
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse({ tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "check_1_attempt", arguments: '{"what":"Pick lock","difficulty":"normal"}' } }] }) + sse({}, "tool_calls") + "data: [DONE]\n\n");
        return;
      }
      if (reqCount <= 2) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse({ content: "Mira tests the lock." }) + sse({}, "stop") + "data: [DONE]\n\n");
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "follow-up down" } }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  clean.add(() => closeHttp(server));
  const modelsPath = join(dir, "models.json");
  await writeFile(modelsPath, JSON.stringify({ providers: { mock: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, key: "MOCK_AUTO_KEY" } }, text: { default: "mock/m" } }));

  const child = spawn(
    process.execPath,
    [join(root, "cli/play.ts"), "--packs", packsDir, "--world", "check-spec", "--language", "en", "--games", join(dir, "fail.db"), "--models", modelsPath],
    { cwd: root, env: { ...process.env, MOCK_AUTO_KEY: "sk-test" }, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += String(d)));
  child.stdin.end("/auto 3\n/quit\n");
  const [code] = (await once(child, "close")) as [number];
  assert.equal(code, 0, stderr);
  assert.equal(reqCount, 4);
});

test("seeded openings work across narrators with zero-LLM start, focus picker, undo, character handoff, cast presence, and spectator gating", async () => {
  const calls: { purpose: string; messages: Message[] }[] = [];
  const trackModel = definePlugin({ id: "test.opening-model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      calls.push({ purpose, messages: structuredClone(messages) });
      return { model: "test", text: purpose === "actor" ? '"Ack."' : `Reply ${calls.length}.`, toolCalls: [], usage };
    },
  });
  const watchEvents: string[] = [];
  const watchSpy = definePlugin({ id: "test.opening-watch-spy", scope: "host" }).provide(signals, {
    async changed(ev) { watchEvents.push(`${ev.kind}:${ev.record.id}`); return null; },
  });
  const k = createKernel({ plugins: [storageMemory(), trackModel, watchSpy, ...official.plugins], texts: official.texts, random: () => 0.5 });
  const viewsBy = async (g: Awaited<ReturnType<typeof k.create>>, place: string) =>
    (await g.views()).filter((v) => v.place === place).map((v) => g.render(v, "en"));

  // (a) Single opening on official.narrator: 0 LLM calls on start, time stays Morning, prefix cache preserved, works after character handoff.
  const single = await k.create({
    id: "open-single", main: "official.narrator", plugins: ["official.narrator", "official.time", "official.sheet"],
    settings: {
      "official.narrator": { world: "Mist pier.", openings: [{ id: "pier", text: "Cold salt fog clings to the pier." }] },
      "official.sheet": { values: [{ id: "tide", name: "Tide", rule: "Height", start: 3, min: 0, max: 10 }] },
    },
  });
  await single.resume();
  assert.equal(calls.length, 0);
  assert.deepEqual(single.render(single.steps().at(-1)!.shows[0]!, "en"), { type: "text", text: "Cold salt fog clings to the pier." });
  assert.match(JSON.stringify(await viewsBy(single, "status")), /Morning/);
  assert.ok((await single.call("main@1/respond", { text: "Check the mooring." })).ok);
  assert.equal(calls.length, 1);
  const t1Msgs = calls[0]!.messages;
  assert.deepEqual(t1Msgs.map((m) => m.role), ["system", "user", "assistant", "user"]);
  assert.match(t1Msgs[1]!.text, /^\[event\] \{"reason":"start"\}[\s\S]*Tide/);
  assert.deepEqual([t1Msgs[2]!.text, t1Msgs[3]!.text], ["Cold salt fog clings to the pier.", "[player] Check the mooring."]);
  assert.ok((await single.call("main@1/respond", { text: "Walk on." })).ok);
  assert.deepEqual(calls[1]!.messages.slice(0, t1Msgs.length), t1Msgs);

  calls.length = 0;
  const charGame = await k.create({
    id: "open-char", main: "official.narrator", first: "official.character", plugins: ["official.character", "official.narrator"],
    settings: {
      "official.character": { questions: [{ id: "role", title: "Role", options: [{ id: "scout", name: "Scout" }] }] },
      "official.narrator": { world: "Pass.", openings: [{ id: "gate", text: "Snow buries the gatehouse." }] },
    },
  });
  await charGame.resume();
  assert.ok((await charGame.call("character@1/choose", { option: "scout" })).ok);
  assert.ok((await charGame.call("main@1/respond", { text: "I am Ash." })).ok);
  assert.equal(calls.length, 0);
  assert.deepEqual(charGame.render(charGame.steps().at(-1)!.shows[0]!, "en"), { type: "text", text: "Snow buries the gatehouse." });
  assert.ok((await charGame.call("main@1/respond", { text: "Open the gate." })).ok);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.messages[1]!.text, /Scout[\s\S]*I am Ash/);
  assert.equal(calls[0]!.messages[2]!.text, "Snow buries the gatehouse.");

  // (b) Multiple openings: focus picker with 0 LLM calls, free text refused, invalid/second pick refused, undo restores picker.
  calls.length = 0;
  const longText = `${"Rain drums on slate roofs. ".repeat(8)}Lanterns sway.`;
  const multi = await k.create({
    id: "open-multi", main: "official.narrator", plugins: ["official.narrator"],
    settings: { "official.narrator": { world: "Harbor.", openings: [{ id: "a", title: "At the pier", summary: "Start by the water.", text: "Pier opening." }, { id: "b", text: longText }] } },
  });
  await multi.resume();
  assert.equal(calls.length, 0);
  const focus0 = await viewsBy(multi, "focus");
  assert.ok(focus0.length === 2 && focus0[0]!.type === "card" && focus0[0]!.title === "Choose how the story begins");
  assert.deepEqual(focus0[0]!.rows[0], { name: "At the pier", value: "Start by the water." });
  assert.ok(focus0[0]!.rows[1]!.name === "#2" && focus0[0]!.rows[1]!.value.length <= 140 && focus0[0]!.rows[1]!.value.endsWith("..."));
  assert.ok(focus0[1]!.type === "choices" && focus0[1]!.options[0]!.call === "opening@1/pick");
  assert.ok((await multi.call("main@1/respond", { text: "Skip." })).ok);
  assert.equal(calls.length, 0);
  assert.deepEqual(multi.render(multi.steps().at(-1)!.shows[0]!, "en"), { type: "text", text: "Pick one of the openings first." });
  const badPick = await multi.call("opening@1/pick", { id: "missing" });
  assert.equal(!badPick.ok && badPick.error.code, "not_found");
  assert.ok((await multi.call("opening@1/pick", { id: "b" })).ok);
  assert.equal(calls.length, 0);
  assert.deepEqual(multi.render(multi.steps().at(-1)!.shows[0]!, "en"), { type: "text", text: longText });
  assert.deepEqual(await viewsBy(multi, "focus"), []);
  const secondPick = await multi.call("opening@1/pick", { id: "a" });
  assert.equal(!secondPick.ok && secondPick.error.code, "not_allowed");
  assert.ok((await multi.call("kernel@1/undo", null)).ok);
  assert.equal((await viewsBy(multi, "focus")).length, 2);
  assert.ok((await multi.call("opening@1/pick", { id: "a" })).ok);
  assert.equal(calls.length, 0);
  assert.deepEqual(multi.render(multi.steps().at(-1)!.shows[0]!, "en"), { type: "text", text: "Pier opening." });

  // (c) official.narrator-cast + official.scene: 0 LLM calls on start; present actor sees opening, absent actor entering later does not; initial watches settle silently.
  calls.length = 0;
  watchEvents.length = 0;
  const cast = await k.create({
    id: "open-cast", main: "official.narrator-cast", plugins: ["official.narrator-cast", "official.scene", "official.watch"],
    settings: {
      "official.narrator-cast": { world: "Dock.", openings: [{ id: "dock", text: "SEEDED_DOCK_OPENING" }], cast: [{ id: "su", name: "Su Yao", voice: "Measured." }, { id: "lin", name: "Captain Lin", voice: "Blunt." }] },
      "official.scene": { places: [{ id: "pier", name: "Pier" }], cast: [{ id: "su", name: "Su Yao" }, { id: "lin", name: "Captain Lin" }], start: { place: "pier", present: ["su"] } },
      "official.watch": { autoReview: false, initial: [{ id: "lin-sick", target: "lin", state: "Home sick" }] },
    },
  });
  await cast.resume();
  assert.equal(calls.length, 0);
  assert.deepEqual(watchEvents, []);
  assert.ok((await cast.call("main@1/respond", { text: "Su Yao, listen." })).ok);
  assert.equal(calls.length, 1);
  assert.deepEqual(watchEvents, []);
  assert.match(calls[0]!.messages.at(-1)!.text, /SEEDED_DOCK_OPENING/);
  assert.match(calls[0]!.messages.at(-1)!.text, /Home sick/);
  assert.ok((await cast.call("scene@1/move", { place: "pier", present: ["su", "lin"] })).ok);
  calls.length = 0;
  assert.ok((await cast.call("main@1/respond", { text: "Captain Lin, report." })).ok);
  const linCall = calls.find((c) => c.messages[0]!.text.includes("Captain Lin"))!;
  assert.ok(linCall && !JSON.stringify(linCall.messages).includes("SEEDED_DOCK_OPENING"));

  // (d) official.narrator-spectator with 2 openings emits focus without Continue story ideas until picked.
  calls.length = 0;
  const spec = await k.create({
    id: "open-spec", main: "official.narrator-spectator", plugins: ["official.narrator-spectator"],
    settings: { "official.narrator-spectator": { world: "Quiet hall.", openings: [{ id: "s1", title: "Dawn", text: "Dawn breaks." }, { id: "s2", title: "Dusk", text: "Dusk falls." }] } },
  });
  await spec.resume();
  assert.equal(calls.length, 0);
  assert.equal((await viewsBy(spec, "focus")).length, 2);
  assert.deepEqual(await viewsBy(spec, "ideas"), []);
  assert.ok((await spec.call("opening@1/pick", { id: "s1" })).ok);
  assert.equal(calls.length, 0);
  assert.deepEqual(await viewsBy(spec, "focus"), []);
  assert.ok((await viewsBy(spec, "ideas")).some((b) => b.type === "choices" && b.options.some((o) => o.label === "Continue story")));

  // (e) Dialogue narrator perspective/length/note settings, bookkeeper prose-drift retry, and visible hook_failed notice.
  calls.length = 0;
  let judgeReplies = 0;
  let failHook = false;
  const driftModel = definePlugin({ id: "test.drift-model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      calls.push({ purpose, messages: structuredClone(messages) });
      if (purpose === "judge") {
        judgeReplies++;
        if (failHook) throw new Error("judge down");
        if (judgeReplies === 1) return { model: "test", text: "I should update trust now.", toolCalls: [], usage };
        return { model: "test", text: "", toolCalls: [{ name: "sheet@1/change", input: { id: "trust", by: 2 } }], usage };
      }
      return { model: "test", text: 'Mio: "Welcome back."', toolCalls: [], usage };
    },
  });
  const dk = createKernel({ plugins: [storageMemory(), driftModel, ...official.plugins], texts: official.texts, random: () => 0.5 });
  const dg = await dk.create({
    id: "dlg-style", main: "official.narrator-dialogue", plugins: ["official.narrator-dialogue", "official.bookkeeper", "official.sheet"],
    settings: {
      "official.narrator-dialogue": { world: "Clubroom.", perspective: "first", length: "short", note: "Keep it crisp." },
      "official.sheet": { values: [{ id: "trust", name: "Trust", rule: "Trust", start: 0, min: 0, max: 10 }] },
    },
  });
  await dg.resume();
  const dlgMsgs = calls.find((c) => c.purpose === "narrate")!.messages.map((m) => m.text).join("\n");
  assert.match(dlgMsgs, /first person[\s\S]*Keep it crisp\./i);
  assert.equal(judgeReplies, 2, "Bookkeeper must retry once when first answer is non-none prose with 0 tool calls");
  assert.match(JSON.stringify((await dg.views()).map((v) => dg.render(v, "en"))), /2\/10/);
  failHook = true;
  assert.ok((await dg.call("main@1/respond", { text: "Next beat." })).ok);
  const failedShows = dg.steps().at(-1)!.shows.map((s) => dg.render(s, "en"));
  assert.ok(failedShows.some((b) => b.type === "text" && /Background state or suggestions update did not finish/.test(b.text)));
});

test("review@1 partial failures clear Guide stale ideas silently while surfacing Bookkeeper retry failures", async (t) => {
  const clean = cleanup(t);
  const traceDir = await mkdtemp(join(tmpdir(), "covel-guide-trace-"));
  clean.dir(traceDir);
  const tracePath = join(traceDir, "debug.jsonl");
  let guideMode: "ok" | "fail" = "ok";
  let bookMode: "ok" | "prose_retry_fail" | "prose_retry_prose" | "refuse_ask_fail" | "refuse_tool_fail" = "ok";
  let viewShouldFail = false;
  let judgeTurnCall = 0;
  let storyTurn = 0;
  const mockModel = definePlugin({ id: "test.review-partial-model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      if (purpose === "narrate") {
        judgeTurnCall = 0;
        return { model: "test", text: `Scene ${++storyTurn}.`, toolCalls: [], usage };
      }
      if (purpose === "suggest") {
        if (guideMode === "fail") throw new Error("suggest unavailable");
        return { model: "test", text: "- Inspect the lantern\n- Call the watch", toolCalls: [], usage };
      }
      if (purpose === "judge") {
        judgeTurnCall++;
        if (bookMode === "prose_retry_fail") {
          if (judgeTurnCall === 1) return { model: "test", text: "Trust should rise.", toolCalls: [], usage };
          throw new Error("prose retry failed");
        }
        if (bookMode === "prose_retry_prose") {
          return { model: "test", text: "Trust still rose without calling a tool.", toolCalls: [], usage };
        }
        if (bookMode === "refuse_ask_fail") {
          if (judgeTurnCall === 1) {
            return {
              model: "test", text: "", usage,
              toolCalls: [
                { name: "sheet@1/change", input: { id: "trust", by: 2 } },
                { name: "sheet@1/change", input: { id: "missing", by: 1 } },
              ],
            };
          }
          throw new Error("correction ask failed");
        }
        if (bookMode === "refuse_tool_fail") {
          if (judgeTurnCall === 1) {
            return {
              model: "test", text: "", usage,
              toolCalls: [
                { name: "sheet@1/change", input: { id: "trust", by: 1 } },
                { name: "sheet@1/change", input: { id: "missing", by: 1 } },
              ],
            };
          }
          return { model: "test", text: "", usage, toolCalls: [{ name: "sheet@1/change", input: { id: "still_missing", by: 1 } }] };
        }
        return { model: "test", text: "none", toolCalls: [], usage };
      }
      return { model: "test", text: "ok", toolCalls: [], usage };
    },
  });
  const flakyView = definePlugin({ id: "test.flaky-view" }).provide(view, {
    async show() {
      if (viewShouldFail) throw new Error("view unavailable");
      return [];
    },
  });
  const k = createKernel({ plugins: [storageMemory(), debugPlugin(createDebugStore({ tracePath })), mockModel, flakyView, ...official.plugins], texts: official.texts, random: () => 0.5 });
  const g = await k.create({
    id: "review-partial", main: "official.narrator",
    plugins: ["official.narrator", "official.guide", "official.bookkeeper", "official.sheet", "test.flaky-view"],
    settings: {
      "official.narrator": { world: "Harbor." },
      "official.sheet": { values: [{ id: "trust", name: "Trust", rule: "Trust", start: 0, min: 0, max: 10 }] },
    },
  });
  const hookErrors = () =>
    g.steps().at(-1)!.shows.map((s) => g.render(s, "en"))
      .filter((b) => b.type === "text" && /Background state or suggestions update did not finish/.test(b.text));
  const ideas = async () =>
    (await g.views()).filter((v) => v.place === "ideas").map((v) => g.render(v, "en"));
  const trustText = async () => JSON.stringify((await g.views()).map((v) => g.render(v, "en")));

  // 1. Turn 1 generates ideas; Turn 2 Guide fails -> story kept, stale ideas cleared silently (no hook_failed), failed suggest recorded in debug-jsonl, undo restores ideas.
  await g.resume();
  assert.equal((await ideas()).length, 1);
  guideMode = "fail";
  assert.ok((await g.call("main@1/respond", { text: "Walk to the pier." })).ok);
  assert.ok(g.steps().at(-1)!.shows.some((s) => s.block.type === "text" && s.block.text === "Scene 2."));
  assert.deepEqual(await ideas(), [], "Guide model failure must clear stale ideas instead of rolling back");
  assert.equal(hookErrors().length, 0, "Guide timeout/failure must degrade silently without showing hook_failed");
  const traceRows = (await readFile(tracePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(traceRows.some((r) => r.name === "model@1/text" && r.input?.purpose === "suggest" && r.result?.ok === false), "Failed suggest call must remain recorded in debug-jsonl");
  assert.ok((await g.call("kernel@1/undo", null)).ok);
  assert.equal((await ideas()).length, 1, "Undo must restore the prior turn's ideas");

  // 2. Bookkeeper prose-drift retry failure surfaces hook notice; concurrent Guide failure still emits notice once.
  bookMode = "prose_retry_fail";
  assert.ok((await g.call("main@1/respond", { text: "Hail the keeper." })).ok);
  assert.equal(hookErrors().length, 1);
  assert.deepEqual(await ideas(), []);

  // 3. Bookkeeper refused-tool retry ask failure preserves accepted write (trust = 2) and surfaces notice.
  guideMode = "ok";
  bookMode = "refuse_ask_fail";
  assert.ok((await g.call("main@1/respond", { text: "Share the letter." })).ok);
  assert.match(await trustText(), /2\/10/);
  assert.equal(hookErrors().length, 1);

  // 4. Bookkeeper second-pass useTool failure preserves accepted write (trust = 3) and surfaces notice.
  bookMode = "refuse_tool_fail";
  assert.ok((await g.call("main@1/respond", { text: "Offer the lantern." })).ok);
  assert.match(await trustText(), /3\/10/);
  assert.equal(hookErrors().length, 1);

  // 5. Bookkeeper second-pass prose drift (still returning non-"none" prose with 0 tool calls) surfaces hook notice.
  bookMode = "prose_retry_prose";
  assert.ok((await g.call("main@1/respond", { text: "Check the ledger." })).ok);
  assert.equal(hookErrors().length, 1);

  // 6. Guide view-collection failure clears stale ideas silently without rollback or hook_failed notice.
  bookMode = "ok";
  assert.equal((await ideas()).length, 1);
  viewShouldFail = true;
  assert.ok((await g.call("main@1/respond", { text: "Cross the jetty." })).ok);
  viewShouldFail = false;
  assert.deepEqual(await ideas(), []);
  assert.equal(hookErrors().length, 0);

  // 7. Bookkeeper pass-1 deduplicates identical duplicate tool calls in a single reply.
  const dedup = await createPluginHarness(
    { "official.sheet": { values: [{ id: "trust", name: "Trust", start: 0, min: 0, max: 10, rule: "T." }] } },
    { plugins: ["official.narrator", "official.bookkeeper", "official.sheet"] },
  );
  await dedup.turn(
    "Help twice", "She thanks you once.",
    { name: "sheet@1/change", input: { id: "trust", by: 2 } },
    { name: "sheet@1/change", input: { id: "trust", by: 2 } },
  );
  assert.match(JSON.stringify(await dedup.viewsOf(dedup.game, "en", "status")), /"2\/10"/);
});

test("repeat: true continue option matches manual vs CLI /auto input across UI languages and works with custom plugin IDs", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-repeat-opt-"));
  clean.dir(dir);
  const root = resolve(import.meta.dirname, "..");
  const packsDir = join(dir, "packs");
  const worldDir = join(packsDir, "en-watch");
  await mkdir(worldDir, { recursive: true });
  await writeFile(
    join(worldDir, "world.json"),
    JSON.stringify({
      title: { en: "English Watch", zh: "\u82f1\u6587\u65c1\u89c2" },
      main: "official.narrator-spectator",
      plugins: ["official.narrator-spectator"],
      settings: { "official.narrator-spectator": { world: "Quiet harbor." } },
    }),
  );
  const dbPath = join(dir, "en-watch.db");
  // Start game in English so game language is "en".
  const init = spawnSync(
    process.execPath,
    [join(root, "cli/play.ts"), "--demo", "--packs", packsDir, "--world", "en-watch", "--language", "en", "--games", dbPath, "--game", "g1"],
    { cwd: root, input: "/quit\n", encoding: "utf8" },
  );
  assert.equal(init.status, 0, init.stderr);

  // Reopen the SAME English game with Chinese reader UI (--language zh): pick manual option 1 AND run /auto 1.
  const zhRun = spawnSync(
    process.execPath,
    [join(root, "cli/play.ts"), "--demo", "--packs", packsDir, "--world", "en-watch", "--language", "zh", "--games", dbPath, "--game", "g1"],
    { cwd: root, input: "1\n/auto 1\n/quit\n", encoding: "utf8" },
  );
  assert.equal(zhRun.status, 0, zhRun.stderr);
  // Both manual continue and /auto must send the exact English continue_prompt from the plugin, never Chinese UI text.
  assert.equal((zhRun.stdout.match(/Heard: Continue the story\./g) ?? []).length, 2);
  assert.doesNotMatch(zhRun.stdout, /\u7ee7\u7eed\u63a8\u8fdb\u6545\u4e8b/);
});

test("official.narrator-cast accepts narration@1/continue and blocks re-entrant after@1 requests", async () => {
  const trigger = defineContract("cast-continue@1", {
    methods: { go: { input: z.null(), output: z.null(), effect: "write", callers: ["player"] } },
  });
  let reentrantError = "";
  const driver = definePlugin({ id: "test.cast-driver", uses: { narration } })
    .provide(trigger, {
      async go(_, ctx) {
        await ctx.show({ type: "text", text: "Arrived at pier." });
        await ctx.use.narration.continue(null);
        return null;
      },
    })
    .provide(after, {
      async after(_, ctx) {
        try { await ctx.use.narration.continue(null); } catch (e) { reentrantError = e instanceof Error ? e.message : String(e); }
        return null;
      },
    });
  let calls = 0;
  const fakeModel = definePlugin({ id: "test.cast-cont-model", scope: "host" }).provide(model, {
    async text() { calls++; return { model: "test", text: 'Ava: "You made it."', toolCalls: [], usage }; },
  });
  const k = createKernel({ plugins: [storageMemory(), fakeModel, driver, ...official.plugins], texts: official.texts, random: () => 0.5 });
  const g = await k.create({
    id: "cast-cont", main: "official.narrator-cast", plugins: ["official.narrator-cast", "test.cast-driver"],
    settings: { "official.narrator-cast": { world: "Dock.", openings: [{ id: "o1", text: "At the dock." }], cast: [{ id: "ava", name: "Ava", voice: "Warm." }] } },
  });
  await g.resume();
  assert.equal(calls, 0);
  const res = await g.call("cast-continue@1/go", null);
  assert.ok(res.ok, JSON.stringify(res));
  assert.equal(calls, 1);
  assert.match(reentrantError, /Narration is already in progress/);
});

test("official.narrator-cast prevents hidden lore/sheet/items/plot leaks on return, attributes cross-scene triggers locally, and seeds pre-M4 saves", async () => {
  const seenPrompts: { speaker: string; text: string; full: string }[] = [];
  let turnNum = 0;
  const fakeModel = definePlugin({ id: "test.cast-sec-model", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      const sys = messages[0]?.text ?? "";
      const last = messages.at(-1)?.text ?? "";
      if (purpose === "narrate" || purpose === "actor") {
        const speaker = sys.includes("Ava") ? "ava" : sys.includes("Ben") ? "ben" : "narrator";
        seenPrompts.push({ speaker, text: last, full: messages.map((m) => m.text).join("\n") });
        return { model: "test", text: `${speaker === "ben" ? "Ben" : "Ava"}: "Noted."`, toolCalls: [], usage };
      }
      if (purpose === "judge") {
        turnNum++;
        if (turnNum === 1) {
          return {
            model: "test", text: "", usage,
            toolCalls: [
              { name: "lore@1/learn", input: { id: "ava", name: "Ava", category: "person", about: "Spy" } },
              { name: "sheet@1/change", input: { id: "conspiracy", by: 7 } },
              { name: "items@1/gain", input: { name: "Bloody Dagger", count: 1 } },
              { name: "plot@1/begin", input: { quest: "Secret Murder", about: "Hide the evidence.", goals: ["Hide the dagger"] } },
              { name: "plot@1/happened", input: { id: "pier_secret" } },
            ],
          };
        }
        return { model: "test", text: "none", toolCalls: [], usage };
      }
      return { model: "test", text: "ok", toolCalls: [], usage };
    },
  });
  const k = createKernel({ plugins: [storageMemory(), fakeModel, ...official.plugins], texts: official.texts, random: () => 0.5 });
  const g = await k.create({
    id: "cast-sec", main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.bookkeeper", "official.scene", "official.lore", "official.sheet", "official.items", "official.plot"],
    settings: {
      "official.narrator-cast": {
        world: "Harbor.",
        openings: [{ id: "o1", text: "At the pier." }],
        cast: [{ id: "ava", name: "Ava", voice: "Quiet." }, { id: "ben", name: "Ben", voice: "Blunt." }],
      },
      "official.scene": {
        places: [{ id: "pier", name: "Pier" }, { id: "vault", name: "Vault" }],
        cast: [{ id: "ava", name: "Ava" }, { id: "ben", name: "Ben" }],
        start: { place: "pier", present: ["ava"] },
      },
      "official.lore": {
        entries: [{ id: "ava", name: "Ava", person: true, hidden: true, text: "AVA_HIDDEN_SPY_SECRET" }],
      },
      "official.sheet": {
        values: [{ id: "conspiracy", name: "Conspiracy", start: 0, min: 0, max: 10, hidden: true, rule: "Secret plot." }],
      },
      "official.plot": {
        points: [
          { id: "pier_secret", when: "Ava confides a secret at the pier", tell: "PIER_MURDER_PLOT" },
          { id: "vault_gold", if: { place: ["vault"] }, tell: "VAULT_SECRET_GOLD" },
        ],
      },
    },
  });
  await g.resume();
  // Turn 1 at pier (Ava only): bookkeeper unlocks hidden Ava lore, raises hidden conspiracy to 7, gives Bloody Dagger, adds Secret Murder quest.
  assert.ok((await g.call("main@1/respond", { text: "Ava, tell me." })).ok);
  // Ben enters the pier; player greets Ben without mentioning Ava or any secrets -> NONE of the 4 pier secrets may leak to Ben.
  assert.ok((await g.call("scene@1/move", { place: "pier", present: ["ava", "ben"] })).ok);
  seenPrompts.length = 0;
  assert.ok((await g.call("main@1/respond", { text: "Ben, nice weather today." })).ok);
  const benPier = seenPrompts.find((p) => p.speaker === "ben")!;
  assert.ok(benPier);
  for (const secret of ["AVA_HIDDEN_SPY_SECRET", "Conspiracy", "Bloody Dagger", "Secret Murder", "PIER_MURDER_PLOT"]) {
    assert.equal(benPier.text.includes(secret), false, `Ben must not leak ${secret}: ${benPier.text}`);
  }
  // Cross-scene move pier -> vault (only Ben present) triggers plot/vault_gold -> Ben MUST see vault_gold and NEVER leak pier_secret or conspiracy!
  assert.ok((await g.call("scene@1/move", { place: "vault", present: ["ben"] })).ok);
  seenPrompts.length = 0;
  assert.ok((await g.call("main@1/respond", { text: "Ben, look around." })).ok);
  const benVault = seenPrompts.find((p) => p.speaker === "ben")!;
  assert.ok(benVault && benVault.text.includes("VAULT_SECRET_GOLD"), `Ben in vault should see vault_gold: ${benVault?.text}`);
  for (const secret of ["PIER_MURDER_PLOT", "Conspiracy", "Bloody Dagger", "Secret Murder"]) {
    assert.equal(benVault.text.includes(secret), false, `Ben in vault must not leak ${secret}: ${benVault.text}`);
  }
  assert.ok((await g.call("scene@1/move", { place: "pier", present: ["ava"] })).ok);
  seenPrompts.length = 0;
  assert.ok((await g.call("main@1/respond", { text: "Ava, how is the pier?" })).ok);
  const avaPier = seenPrompts.find((p) => p.speaker === "ava")!;
  assert.ok(avaPier && !avaPier.full.includes("VAULT_SECRET_GOLD"), `Ava at pier must not leak vault_gold: ${avaPier?.full}`);
  assert.ok(avaPier.full.includes("PIER_MURDER_PLOT"), `Ava at pier must retain pier_secret in her history: ${avaPier.full}`);

  // Pre-M4 save upgrade: stripping witnesses & witnessed while previously seen facts mutated on an Ava-only turn never leaks new values to Ben.
  const saved = await k.save("cast-sec");
  const preM4 = saved.map((step) => ({
    ...step,
    changes: step.changes.filter((c) => !(c.plugin === "official.narrator-cast" && (c.key === "witnesses" || c.key === "witnessed"))),
  }));
  const upgraded = await k.restore("cast-sec-upgraded", preM4);
  assert.ok((await upgraded.call("scene@1/move", { place: "pier", present: ["ava", "ben"] })).ok);
  seenPrompts.length = 0;
  assert.ok((await upgraded.call("main@1/respond", { text: "Ben, still quiet?" })).ok);
  const benUpgraded = seenPrompts.find((p) => p.speaker === "ben")!;
  for (const secret of ["AVA_HIDDEN_SPY_SECRET", "Conspiracy: 7/10", "Bloody Dagger", "PIER_MURDER_PLOT"]) {
    assert.ok(benUpgraded && !benUpgraded.full.includes(secret), `Upgraded pre-M4 save must not leak ${secret} to Ben`);
  }

  // Brand-new M4 save where witnesses empties after completing an old quest must NOT re-seed from stale allTold when a new secret quest begins!
  let m4Turn = 0;
  const m4Prompts: { speaker: string; text: string }[] = [];
  const m4Model = definePlugin({ id: "test.cast-m4-empty", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      const sys = messages[0]?.text ?? "", last = messages.at(-1)?.text ?? "";
      if (purpose === "narrate" || purpose === "actor") {
        const speaker = sys.includes("Ava") ? "ava" : "ben";
        m4Prompts.push({ speaker, text: last });
        return { model: "test", text: `${speaker === "ben" ? "Ben" : "Ava"}: "Okay."`, toolCalls: [], usage };
      }
      if (purpose === "judge") {
        m4Turn++;
        if (m4Turn === 1) return { model: "test", text: "", usage, toolCalls: [{ name: "plot@1/happened", input: { id: "old_q" } }] };
        if (m4Turn === 2) return { model: "test", text: "", usage, toolCalls: [{ name: "plot@1/begin", input: { quest: "Secret Murder", about: "Quiet.", goals: ["Hide dagger"] } }] };
        return { model: "test", text: "none", toolCalls: [], usage };
      }
      return { model: "test", text: "ok", toolCalls: [], usage };
    },
  });
  const mk = createKernel({ plugins: [storageMemory(), m4Model, ...official.plugins], texts: official.texts, random: () => 0.5 });
  const mg = await mk.create({
    id: "m4-empty", main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.bookkeeper", "official.scene", "official.plot"],
    settings: {
      "official.narrator-cast": {
        world: "Dock.", openings: [{ id: "o1", text: "Dock." }],
        cast: [{ id: "ava", name: "Ava", voice: "Quiet." }, { id: "ben", name: "Ben", voice: "Blunt." }],
      },
      "official.scene": { places: [{ id: "pier", name: "Pier" }], cast: [{ id: "ava", name: "Ava" }, { id: "ben", name: "Ben" }], start: { place: "pier", present: ["ava", "ben"] } },
      "official.plot": { points: [{ id: "old_q", quest: "Old Quest", goal: "Check rope", when: "Rope checked" }] },
    },
  });
  await mg.resume();
  assert.ok((await mg.call("main@1/respond", { text: "Ava and Ben, check the rope." })).ok);
  assert.ok((await mg.call("scene@1/move", { place: "pier", present: ["ava"] })).ok);
  assert.ok((await mg.call("main@1/respond", { text: "Ava, we have a secret." })).ok);
  assert.ok((await mg.call("scene@1/move", { place: "pier", present: ["ava", "ben"] })).ok);
  m4Prompts.length = 0;
  assert.ok((await mg.call("main@1/respond", { text: "Ava and Ben, welcome back." })).ok);
  const benM4 = m4Prompts.find((p) => p.speaker === "ben")!;
  const avaM4 = m4Prompts.find((p) => p.speaker === "ava")!;
  assert.ok(benM4 && !benM4.text.includes("Secret Murder"), `Ben must not leak Secret Murder after witnesses emptied: ${benM4?.text}`);
  assert.ok(avaM4 && avaM4.text.includes("Secret Murder"), `Ava must see Secret Murder: ${avaM4?.text}`);

  // Direct cross-scene jump without intermediate turn (separate move, same-turn happened/move in either order, and after@1 agent verification, for both single-actor and solo present: []).
  for (const startPresent of [["ava"], []] as string[][]) for (const mode of ["separate", "happened-then-move", "move-then-happened", "agent-after"] as const) {
    let dirTurn = 0;
    const dirPrompts: { speaker: string; full: string }[] = [];
    const moveCall = { name: "scene@1/move", input: { place: "vault", present: ["ben"] } };
    const revealCall = { name: "plot@1/happened", input: { id: "pier_secret" } };
    const alarmCall = { name: "sheet@1/change", input: { id: "alarm", by: 1 } };
    const byMode = {
      separate: [revealCall, alarmCall],
      "happened-then-move": [revealCall, moveCall, alarmCall],
      "move-then-happened": [moveCall, revealCall, alarmCall],
      "agent-after": [moveCall, alarmCall],
    };
    const dirModel = definePlugin({ id: "test.cast-direct", scope: "host" }).provide(model, {
      async text({ purpose, messages, tools }) {
        const sys = messages[0]?.text ?? "";
        if (purpose === "narrate" || purpose === "actor") {
          const speaker = sys.includes("Ava") ? "ava" : sys.includes("Ben") ? "ben" : "narrator";
          dirPrompts.push({ speaker, full: messages.map((m) => m.text).join("\n") });
          return { model: "test", text: `${speaker === "ben" ? "Ben" : "Ava"}: "Okay."`, toolCalls: [], usage };
        }
        if (purpose === "judge" && tools?.some((t) => t.name === "submit_verdicts")) {
          const qm = /\[questions\]\n([\s\S]+)$/.exec(messages.at(-1)!.text);
          const qs = qm ? (JSON.parse(qm[1]!) as { id: string }[]) : [];
          return { model: "test", text: "", usage, toolCalls: [{ name: "submit_verdicts", input: { verdicts: qs.map((q) => ({ id: q.id, choice: "done", reason: "Found clue at pier" })) } }] };
        }
        if (purpose === "judge" && ++dirTurn === 1) return { model: "test", text: "", usage, toolCalls: byMode[mode] };
        return { model: "test", text: "none", toolCalls: [], usage };
      },
    });
    const dk = createKernel({ plugins: [storageMemory(), dirModel, ...official.plugins], texts: official.texts, random: () => 0.5 });
    const dg = await dk.create({
      id: `direct-${startPresent.length}-${mode}`, main: "official.narrator-cast",
      plugins: ["official.plot", "official.narrator-cast", ...(mode === "agent-after" ? ["official.agent"] : []), "official.bookkeeper", "official.scene", "official.sheet"],
      settings: {
        "official.narrator-cast": {
          world: "Dock.", openings: [{ id: "o1", text: "Dock." }],
          cast: [{ id: "ava", name: "Ava", voice: "Quiet." }, { id: "ben", name: "Ben", voice: "Blunt." }],
        },
        "official.scene": { places: [{ id: "pier", name: "Pier" }, { id: "vault", name: "Vault" }], cast: [{ id: "ava", name: "Ava" }, { id: "ben", name: "Ben" }], start: { place: "pier", present: startPresent } },
        "official.sheet": { values: [{ id: "alarm", name: "Alarm", start: 0, min: 0, max: 10, rule: "Raise on arrival." }] },
        "official.plot": {
          points: [
            { id: "pier_secret", when: "Pier clue", tell: "PIER_MURDER_PLOT" },
            { id: "pier_task", quest: "Pier", goal: "PIER_PRIVATE_TASK", after: ["pier_secret"], if: { alarm: { min: 9 } } },
            { id: "pier_auto", after: ["pier_secret"], if: { place: ["pier"] }, tell: "PIER_AUTO_CLUE" },
            { id: "vault_gold", if: { place: ["vault"] }, tell: "VAULT_SECRET_GOLD" },
            { id: "vault_stage", after: ["vault_gold"], stage: "VAULT_STAGE" },
            { id: "chained", after: ["pier_secret"], if: { place: ["vault"] }, tell: "VAULT_CHAINED" },
            { id: "alarm", if: { place: ["vault"], alarm: { min: 1 } }, tell: "VAULT_ALARM" },
            { id: "enter", quest: "Vault", goal: "Enter", if: { place: ["vault"] } },
            { id: "safe", quest: "Vault", goal: "CRACK_SAFE", after: ["enter"], if: { alarm: { min: 9 } } },
          ],
        },
      },
    });
    await dg.resume();
    assert.ok((await dg.call("main@1/respond", { text: "Inspect the pier." })).ok);
    if (mode === "separate") assert.ok((await dg.call(moveCall.name, moveCall.input)).ok);
    dirPrompts.length = 0;
    assert.ok((await dg.call("main@1/respond", { text: "Ben, check the vault." })).ok);
    const benDirect = dirPrompts.find((p) => p.speaker === "ben")!;
    assert.ok(benDirect, `${mode}/${startPresent.length}: Ben speaks in vault`);
    const arrivals = ["VAULT_SECRET_GOLD", "VAULT_STAGE", "VAULT_CHAINED", "VAULT_ALARM", "CRACK_SAFE"];
    assert.deepEqual(arrivals.filter((fact) => !benDirect.full.includes(fact)), [], `${mode}: missing arrival facts`);
    assert.equal(benDirect.full.includes("PIER_MURDER_PLOT"), false, `${mode}: Ben must not leak pier witness fact`);
    assert.equal(benDirect.full.includes("PIER_PRIVATE_TASK"), false, `${mode}: Ben must not learn the pier task`);
    assert.equal(benDirect.full.includes("PIER_AUTO_CLUE"), false, `${mode}: Ben must not leak pier-only auto fact`);
    if (startPresent.includes("ava")) {
      assert.ok((await dg.call("scene@1/move", { place: "pier", present: ["ava"] })).ok);
      dirPrompts.length = 0;
      assert.ok((await dg.call("main@1/respond", { text: "Ava, back at the pier." })).ok);
      const avaBack = dirPrompts.find((p) => p.speaker === "ava")!;
      assert.ok(avaBack && avaBack.full.includes("PIER_MURDER_PLOT"), `${mode}: Ava retains pier witness fact`);
      assert.ok(avaBack.full.includes("PIER_PRIVATE_TASK"), `${mode}: Ava retains the pier task`);
      assert.deepEqual(arrivals.filter((fact) => avaBack.full.includes(fact)), [], `${mode}: Ava must not learn vault facts`);
    }
  }

  // Genuine pre-M4 upgrade: Ben saw 0/10 & nothing in allTold on Turn 1; Ava alone mutates to 7/10 & Bloody Dagger on Turn 2; strip witnesses/witnessed -> Ben must not leak 7/10 or Bloody Dagger.
  let upTurn = 0;
  const upPrompts: { speaker: string; full: string }[] = [];
  const upModel = definePlugin({ id: "test.cast-prem4", scope: "host" }).provide(model, {
    async text({ purpose, messages }) {
      const sys = messages[0]?.text ?? "";
      if (purpose === "narrate" || purpose === "actor") {
        const speaker = sys.includes("Ava") ? "ava" : "ben";
        upPrompts.push({ speaker, full: messages.map((m) => m.text).join("\n") });
        return { model: "test", text: `${speaker === "ben" ? "Ben" : "Ava"}: "Fine."`, toolCalls: [], usage };
      }
      if (purpose === "judge" && ++upTurn === 2) {
        return {
          model: "test", text: "", usage,
          toolCalls: [{ name: "sheet@1/change", input: { id: "conspiracy", by: 7 } }, { name: "items@1/gain", input: { name: "Bloody Dagger", count: 1 } }],
        };
      }
      return { model: "test", text: "none", toolCalls: [], usage };
    },
  });
  const uk = createKernel({ plugins: [storageMemory(), upModel, ...official.plugins], texts: official.texts, random: () => 0.5 });
  const ug = await uk.create({
    id: "prem4-mut", main: "official.narrator-cast",
    plugins: ["official.narrator-cast", "official.bookkeeper", "official.scene", "official.sheet", "official.items"],
    settings: {
      "official.narrator-cast": { world: "Dock.", openings: [{ id: "o1", text: "Dock." }], cast: [{ id: "ava", name: "Ava", voice: "Quiet." }, { id: "ben", name: "Ben", voice: "Blunt." }] },
      "official.scene": { places: [{ id: "pier", name: "Pier" }], cast: [{ id: "ava", name: "Ava" }, { id: "ben", name: "Ben" }], start: { place: "pier", present: ["ava", "ben"] } },
      "official.sheet": { values: [{ id: "conspiracy", name: "Conspiracy", start: 0, min: 0, max: 10, hidden: true, rule: "Secret." }] },
    },
  });
  await ug.resume();
  assert.ok((await ug.call("main@1/respond", { text: "Ava and Ben, stand watch." })).ok);
  assert.ok((await ug.call("scene@1/move", { place: "pier", present: ["ava"] })).ok);
  assert.ok((await ug.call("main@1/respond", { text: "Ava, act now." })).ok);
  const preM4Mut = (await uk.save("prem4-mut")).map((step) => ({
    ...step, changes: step.changes.filter((c) => !(c.plugin === "official.narrator-cast" && (c.key === "witnesses" || c.key === "witnessed"))),
  }));
  const ugRestored = await uk.restore("prem4-mut-up", preM4Mut);
  assert.ok((await ugRestored.call("scene@1/move", { place: "pier", present: ["ava", "ben"] })).ok);
  upPrompts.length = 0;
  assert.ok((await ugRestored.call("main@1/respond", { text: "Ben, any news?" })).ok);
  const benMut = upPrompts.find((p) => p.speaker === "ben")!;
  assert.ok(benMut && !benMut.full.includes("7/10") && !benMut.full.includes("Bloody Dagger"), `Ben must not leak mutated pre-M4 facts: ${benMut?.full}`);

  // Legacy custom plot@1 / lore@1 plugins omitting optional facts / match degrade cleanly without throwing unavailable.
  const legacyPlot = definePlugin({ id: "test.legacy-plot" }).provide(plot, {
    happened: async () => null, lost: async () => null, begin: async () => null, choose: async () => null, search: async () => [], settle: async () => null,
  });
  const legacyLore = definePlugin({ id: "test.legacy-lore" }).provide(lore, {
    learn: async () => ({ id: "x", created: false }), search: async () => ({ total: 0, counts: { person: 0, place: 0, item: 0, legend: 0 }, entries: [] }), profiles: async () => [],
  }).provide(facts, { tell: async () => ({ "lore/custom": "Custom secret" }), check: async () => "" });
  const lk = createKernel({ plugins: [storageMemory(), upModel, legacyPlot, legacyLore, ...official.plugins], texts: official.texts, random: () => 0.5 });
  const lg = await lk.create({
    id: "legacy-opt", main: "official.narrator-cast", plugins: ["official.narrator-cast", "official.scene", legacyPlot.id, legacyLore.id],
    settings: {
      "official.narrator-cast": { world: "Dock.", cast: [{ id: "ava", name: "Ava", voice: "Quiet." }] },
      "official.scene": { places: [{ id: "pier", name: "Pier" }], cast: [{ id: "ava", name: "Ava" }], start: { place: "pier", present: ["ava"] } },
    },
  });
  await lg.resume();
  assert.ok((await lg.call("main@1/respond", { text: "Ava, hello." })).ok);
});
