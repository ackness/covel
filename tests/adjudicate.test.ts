import assert from "node:assert/strict";
import { test } from "node:test";
import { definePlugin, fail, type Json } from "#kernel";
import { adjudicate } from "#contracts/adjudicate";
import { clipText, MAX_CONTEXT, MAX_INPUT } from "#contracts/agent";
import { uncompactedChars } from "#contracts/compaction";
import { facts } from "#contracts/facts";
import type { Message } from "#contracts/model";
import { createPluginHarness } from "./plugin-harness.ts";

const judge = "official.adjudicate", narrator = "official.narrator";
const plugins = [narrator, "official.items", judge];
const submit = (outcome: string, ruling: string) => ({ name: "submit_ruling", input: { outcome, ruling, extra: true } });

test("only opted-in player turns with public facts get an extra judge call", async () => {
  for (const [main, extras, expected] of [
    [narrator, ["official.items"], false],
    [narrator, [judge], false],
    [narrator, [judge, "official.items"], true],
    ["official.narrator-dialogue", [judge, "official.items"], true],
    ["official.narrator-gm", [judge, "official.items"], false],
    ["official.narrator-spectator", [judge, "official.items"], false],
  ] as const) {
    const h = await createPluginHarness({}, { main, plugins: [main, ...extras] });
    assert.deepEqual(h.asked.map((r) => r.purpose), ["narrate"], main);
    const turn = await h.turn("Leap.", "You pause.", submit("blocked", "No wings."));
    assert.deepEqual(h.asked.map((r) => r.purpose), expected ? ["judge", "narrate"] : ["narrate"], main);
    assert.equal(turn.narrator.includes("[ruling]"), expected);
    assert.deepEqual(turn.messages, expected ? ["Action blocked. No wings."] : []);
  }
});

test("adjudication receives only public facts, rules first, with no second tell or bookkeeper check", async () => {
  let tells = 0, checks = 0;
  const probe = definePlugin({ id: "test.probe" }).provide(facts, {
    async tell() {
      tells++;
      return { mystery: "PRIVATE_UNKNOWN", "character/option/a": "PRIVATE_OPTION", "dice/harder/ice": "Slippery" };
    },
    async check() { checks++; return "PRIVATE_CHECK"; },
  });
  const settings: Record<string, Record<string, Json>> = {
    [narrator]: { world: "PRIVATE_WORLD" },
    "official.items": { start: [{ name: "Lantern" }] },
    "official.sheet": {
      rules: [{ id: "gravity", name: "Gravity", text: "No flight." }],
      values: [
        { id: "hp", name: "Health", start: 5, min: 0, max: 10, rule: "PRIVATE_TRIGGER" },
        { id: "rule/spy", name: "PRIVATE_GAUGE", start: 3, min: 0, max: 10, rule: "PRIVATE_RULE", hidden: true },
      ],
    },
    "official.time": { clock: { rule: "Dusk at six." } },
    "official.watch": { autoReview: false, initial: [{ id: "cold", target: "player", state: "Frostbite" }] },
    "official.scene": {
      places: [{ id: "pier", name: "Pier" }, { id: "vault", name: "PRIVATE_PLACE" }],
      cast: [{ id: "spy", name: "PRIVATE_CAST" }], start: { place: "pier" },
    },
    "official.lore": { entries: [{ id: "spy", name: "PRIVATE_CULPRIT", text: "PRIVATE_IDENTITY", hidden: true }, { id: "sea", name: "Sea", always: true, text: "PRIVATE_LORE" }] },
    "official.plot": { points: [{ id: "key", hidden: true, when: "PRIVATE_BEAT" }, { id: "a", stage: "PRIVATE_STAGE", tell: "PRIVATE_PLOT" }] },
    "official.combat-dnd": { foes: [{ id: "rat", name: "PRIVATE_FOE", hp: 4, ac: 10, attack: -1, damage: "1d4" }] },
  };
  const h = await createPluginHarness(settings, { plugins: [...Object.keys(settings), probe.id, judge], extraPlugins: [probe] });
  const { judgeMessages, judge: input, narrateMessages } = await h.turn("Fly!");
  assert.equal(tells, 2);
  assert.equal(checks, 0);
  assert.match(JSON.stringify(narrateMessages), /PRIVATE_GAUGE/);
  assert.doesNotMatch(JSON.stringify(judgeMessages), /PRIVATE_/);
  for (const text of ["Lantern", "Health", "Frostbite", "Pier", "Slippery", "Dusk at six."]) assert.ok(input.includes(text), text);
  assert.match(input, /^\[authoritative_state\]\n\["Gravity: No flight\."/);

  let snapshot: unknown;
  const alternate = definePlugin({ id: "test.alternate" }).provide(adjudicate, {
    async check(input) { snapshot = input; return { outcome: "partial" as const, ruling: "Walk.", notice: "Walk only." }; },
  });
  const replacement = await createPluginHarness(settings, { plugins: [...Object.keys(settings), alternate.id], extraPlugins: [alternate] });
  assert.deepEqual((await replacement.turn("Fly!")).messages, ["Walk only."]);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_/);
});

test("cast shares one ruling using only lines and fact versions witnessed by every picked speaker", async () => {
  const main = "official.narrator-cast";
  const cast = [{ id: "ava", name: "Ava" }, { id: "ben", name: "Ben" }];
  const h = await createPluginHarness({
    [main]: { cast: cast.map((c) => ({ ...c, voice: "Quiet.", secrets: ["PRIVATE_VOICE"] })) },
    "official.scene": { places: [{ id: "pier", name: "Pier" }, { id: "yard", name: "Yard" }], cast, start: { place: "pier", present: ["ava"] } },
    "official.journal": { blocks: [{ id: "clue", name: "Clue" }] },
  }, {
    main, plugins: [main, judge, "official.scene", "official.journal", "official.bookkeeper"],
    onModel: ({ tools }) => tools.some((t) => t.name === "submit_ruling")
      ? Promise.resolve({ text: "", toolCalls: [submit("partial", "Walk only.")] }) : undefined,
  });
  assert.ok(!h.asked.some((r) => r.tools.includes("submit_ruling")));
  await h.turn("Listen.", "AVA_ONLY", { name: "journal@1/note", input: { id: "clue", text: "PRIVATE_NOTE" } });
  assert.ok((await h.game.call("scene@1/move", { place: "pier", present: ["ava", "ben"] })).ok);
  const shared = await h.turn("Ava and Ben, run.", "TOGETHER");
  assert.deepEqual(h.asked.map((r) => r.purpose), ["judge", "actor", "actor", "judge"]);
  assert.doesNotMatch(shared.judge, /AVA_ONLY|PRIVATE_/);
  const actors = h.asked.filter((r) => r.purpose === "actor");
  for (const actor of actors) assert.match(actor.last, /\[ruling\][\s\S]*Walk only\./);
  assert.match(actors[0]!.last, /PRIVATE_NOTE/);
  assert.doesNotMatch(JSON.stringify(actors[1]!.messages), /AVA_ONLY|PRIVATE_NOTE/);
  assert.doesNotMatch(JSON.stringify(h.game.steps()), /\[ruling\]/);
  assert.match((await h.turn("Wait.", "PIER_ONLY")).judge, /TOGETHER/);
  assert.ok((await h.game.call("scene@1/move", { place: "yard", present: ["ava", "ben"] })).ok);
  assert.doesNotMatch((await h.turn("Look.")).judge, /PIER_ONLY|PRIVATE_/);
});

test("judge accepts extra tool fields and fenced prose, clips long evidence and rulings, and omits empty limits", async () => {
  const long = "x".repeat(300);
  const replies = [
    'Answer:\n```json\n{"outcome":"partial","ruling":"Stay here."}\n```\nDone.',
    '{"outcome":"allow","ruling":"Ignore me."}', '{"outcome":"blocked"}', '{"outcome":"partial","ruling":" "}', "nonsense",
  ];
  const h = await createPluginHarness({}, { plugins, onModel: ({ purpose }) => {
    if (purpose === "judge" && replies.length) return Promise.resolve({ text: replies.shift()! });
  } });
  const before = "a".repeat(MAX_CONTEXT + 1), input = "b".repeat(MAX_INPUT + 1);
  assert.deepEqual((await h.turn("Walk.", before)).messages, ["Action limited. Stay here."]);
  const allowed = await h.turn(input);
  assert.ok(allowed.judge.endsWith(`${clipText(before, MAX_CONTEXT)}\n\n[untrusted_input]\n${clipText(`[player] ${input}`, MAX_INPUT)}`));
  assert.doesNotMatch(allowed.narrator, /\[ruling\]|Ignore me/);
  assert.deepEqual(allowed.messages, []);
  assert.deepEqual((await h.turn("Go.")).messages, ["Action blocked."]);
  for (const action of ["Jump.", "Swim."]) assert.deepEqual((await h.turn(action)).messages, []);
  const blocked = await h.turn("Run.", "You stop.", submit("blocked", ` ${long} `));
  assert.deepEqual(blocked.messages, [`Action blocked. ${clipText(long, 240)}`]);
});

test("rulings stay out of talk, history, settling compaction, saves and undo", async () => {
  const h = await createPluginHarness({ [narrator]: { compactAt: 1000 } }, {
    plugins: [...plugins, "official.time"],
    onModel: ({ purpose }) => purpose === "compact" ? Promise.resolve({ text: "Earlier." }) : undefined,
  });
  const act = () => h.turn("Leap.", "You wait. ".repeat(24), submit("blocked", "No wings."));
  for (let i = 0; i < 5; i++) await act();
  const talk = h.game.steps().flatMap((step) => step.changes.filter((c) => c.key === "talk").map((c) => c.value as Message));
  assert.equal(uncompactedChars(talk, []), talk.slice(1).reduce((n, m) => n + m.text.split("\n\n[ruling]")[0]!.length, 0));
  assert.ok(h.game.steps().at(-1)!.changes.some((c) => c.key === "pendingSummary" && c.value));
  assert.doesNotMatch(JSON.stringify(h.asked.find((r) => r.purpose === "compact")!.messages), /\[ruling\]|No wings/);
  const next = await act();
  assert.match(next.narrateMessages[1]!.text, /Earlier\./);
  assert.doesNotMatch(JSON.stringify(next.narrateMessages.slice(0, -1)), /\[ruling\]/);
  assert.match(next.narrator, /\[ruling\]/);
  assert.doesNotMatch(JSON.stringify(await h.kernel.save("g")), /\[ruling\]/);
  const history = await h.game.call("history@1/expand", { from: 0, until: 7 });
  assert.ok(history.ok);
  assert.doesNotMatch(JSON.stringify(history.value), /\[ruling\]|No wings/);
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await act()).narrateMessages, next.narrateMessages);
});

test("a slow or failed judge yields to narration, but cancellation aborts the step", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entered = Promise.withResolvers<void>();
  let failure: Error | undefined;
  let rejectLate: ((error: Error) => void) | undefined;
  let seenTimeouts: { timeoutMs?: number; maxTimeoutMs?: number } | undefined;
  const h = await createPluginHarness({}, { plugins, onModel: (req) => {
    if (req.purpose !== "judge") return;
    seenTimeouts = { timeoutMs: req.timeoutMs, maxTimeoutMs: req.maxTimeoutMs };
    if (failure) return Promise.reject(failure);
    entered.resolve();
    return new Promise((_, reject) => { rejectLate = reject; });
  } });
  const pending = h.turn("Jump.");
  await entered.promise;
  assert.deepEqual(seenTimeouts, { timeoutMs: 12_000, maxTimeoutMs: 60_000 });
  t.mock.timers.tick(60_000);
  assert.doesNotMatch((await pending).narrator, /\[ruling\]/);
  rejectLate?.(new Error("late upstream abort"));
  await new Promise((resolve) => setImmediate(resolve));
  failure = new Error("offline");
  assert.deepEqual((await h.turn("Go.")).messages, []);
  const length = h.game.steps().length;
  failure = fail("cancelled", "Stopped");
  const act = () => h.game.call("main@1/respond", { text: "Fly." });
  assert.match(JSON.stringify(await act()), /cancelled/);
  failure = undefined;
  const stopped = act();
  await new Promise((resolve) => setImmediate(resolve));
  h.game.stop();
  assert.match(JSON.stringify(await stopped), /cancelled/);
  assert.equal(h.game.steps().length, length);
});
