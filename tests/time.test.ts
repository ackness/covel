import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { defineContract, definePlugin, every, fail, type Json } from "#kernel";
import { after } from "#contracts/after";
import { changes } from "#contracts/changes";
import { time } from "#contracts/time";
import { values } from "#contracts/values";
import { createPluginHarness } from "./plugin-harness.ts";

const TIME_PLUGINS = ["official.narrator", "official.bookkeeper", "official.plot", "official.time"];

test("after@1 runs sequentially after reviewers, clock wraps parts into days, ignores non-player events, and validates settings", async () => {
  // Custom after@1 plugin runs sequentially after bookkeeper plot@1/happened with no conflict.
  const seen: string[] = [];
  const counter = definePlugin({ id: "test.counter", uses: { listeners: every(changes) }, state: { turns: z.int().default(0) } })
    .provide(values, { values: async (_, ctx) => ({ turns: await ctx.state.get("turns") }) })
    .provide(after, {
      async after({ news, story }, ctx) {
        seen.push(`${news}|${story}`);
        if (!news.startsWith("[player]")) return null;
        const before = await ctx.state.get("turns"), now = before + 1;
        await ctx.state.set("turns", now);
        for (const l of ctx.use.listeners) await l.changed({ id: "turns", before, now });
        return null;
      },
    });
  const seq = await createPluginHarness(
    { "official.plot": { points: [{ id: "spoken", quest: "Talk", goal: "Speak", when: "Spoke." }, { id: "passed", quest: "Wait", goal: "Pass turn", if: { turns: { min: 1 } } }] } },
    { plugins: ["official.narrator", "official.bookkeeper", "official.plot", "test.counter"], extraPlugins: [counter] },
  );
  await seq.turn("Hello", "You speak.", { name: "plot@1/happened", input: { id: "spoken" } });
  assert.deepEqual(seen, ['[event] {"reason":"start"}|It begins.', "[player] Hello|You speak."]);
  assert.deepEqual(
    (await seq.viewsOf(seq.game, "en", "panel")).flatMap((v) => (v.block.type === "card" ? [v.block.title] : [])),
    ["Talk (1/1)", "Wait (1/1)"],
  );

  // Clock wraps parts into days and notifies plot via values@1/changes@1; localized en/zh-CN/ja panels.
  const h = await createPluginHarness(
    {
      "official.time": { clock: { parts: ["Dawn", "Dusk", "Night"], start: 1, day: 3 } },
      "official.plot": { points: [{ id: "dusk", quest: "Watch", goal: "Reach Dusk", if: { part: ["Dusk"] } }, { id: "nextday", quest: "Watch", goal: "Day 4", if: { day: { min: 4 } } }] },
    },
    { plugins: TIME_PLUGINS, spy: true },
  );
  assert.deepEqual(await h.read(), { day: 3, part: "Dusk", days: 0, elapsed: 0 });
  await h.turn("Stand watch");
  assert.deepEqual(await h.read(), { day: 3, part: "Night", days: 0, elapsed: 1 });
  assert.deepEqual(h.announced, [{ id: "part", before: "Dusk", now: "Night" }, { id: "elapsed", before: 0, now: 1 }]);
  await h.turn("Keep watch");
  assert.deepEqual(await h.read(), { day: 4, part: "Dawn", days: 1, elapsed: 2 });
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "panel")), /Watch \(2\/2\)/);
  assert.equal((await h.viewsOf(h.game, "en", "panel")).some((v) => v.plugin === "official.time"), false);
  assert.match(JSON.stringify(await h.viewsOf(h.game, "en", "status")), /Day 4.*Dawn/);

  // Defaults in zh-CN + non-player [event] handoff does not double-count + en/zh/ja localization + invalid settings refused.
  const def = await createPluginHarness({}, { language: "zh-CN", plugins: ["official.narrator", "official.bookkeeper", "official.checks", "official.time"], spy: true });
  assert.deepEqual(await def.read(), { day: 1, part: "\u65e9\u6668", days: 0, elapsed: 0 });
  await def.turn("Climb", "Reach ledge.", { name: "check@1/attempt", input: { what: "climb", difficulty: "normal" } });
  assert.deepEqual(await def.read(), { day: 1, part: "\u5348\u540e", days: 0, elapsed: 1 });
  assert.equal(((await def.viewsOf(def.game, "ja", "status")).find((v) => v.plugin === "official.time")!.block as { title: string }).title, "\u6642\u9593");

  for (const badClock of [
    { parts: ["A", "B"], start: 2 },
    { parts: ["Day", "day"] },
    { day: 0 },
    { months: [{ name: "Apr", days: 30 }], month: 2, day: 1 },
    { months: [{ name: "Apr", days: 30 }], month: 1, day: 31 },
    { weekdays: ["Mon", "Tue"], weekday: 2 },
  ] as Json[]) {
    await assert.rejects(createPluginHarness({ "official.time": { clock: badClock } }, { plugins: TIME_PLUGINS }), { code: "invalid_input" });
  }
});

test("time keeps narrator prefix stable, supports time@1/skip, undo/branch/restore, calendar rollover, and read-only time@1/now", async () => {
  // Prefix stability + bookkeeper rules + off withdrawal.
  const p = await createPluginHarness({ "official.time": { clock: { parts: ["Morning", "Evening"], start: 0, day: 1 } } }, { plugins: TIME_PLUGINS });
  const openMsgs = structuredClone(p.asked.find((r) => r.purpose === "narrate")!.messages);
  assert.doesNotMatch(openMsgs[0]!.text, /Current time/);
  assert.match(openMsgs.at(-1)!.text, /Current time: Day 1, Morning$/);
  const t1 = await p.turn("Look around");
  assert.deepEqual(t1.narrateMessages.slice(0, openMsgs.length), openMsgs);
  assert.equal(t1.narrator, "[player] Look around");
  assert.match(t1.judge, /Morning > Evening[\s\S]*Current time: Day 1, Morning/);
  const t2 = await p.turn("Wait");
  assert.match(t2.narrator, /Current time: Day 1, Evening$/);
  assert.ok((await p.game.call("kernel@1/change", { off: ["official.time"] })).ok);
  assert.match((await p.turn("Walk")).narrator, /No longer true:.*Current time: Day 1, Evening/);

  // time@1/skip exact math across all 4 parts, whole days + same-turn plot, refused invalid skip, undo/branch/restore.
  const parts = ["Morning", "Afternoon", "Evening", "Night"];
  for (const start of [0, 1, 2, 3]) {
    const s = await createPluginHarness({ "official.time": { clock: { parts, start, day: 1 } } }, { plugins: TIME_PLUGINS, spy: true });
    await s.turn("Sleep", "Dawn.", { name: "time@1/skip", input: { to: "morning" } });
    assert.deepEqual(await s.read(), { day: 2, part: "Morning", days: 1, elapsed: 4 - start });
  }
  const sk = await createPluginHarness(
    {
      "official.time": { clock: { parts, start: 0, day: 1, rule: "Crossing the ridge takes three days." } },
      "official.plot": { points: [{ id: "camp", quest: "Road", goal: "Make camp", when: "Camp." }, { id: "arrive", quest: "Road", goal: "Day 4", if: { day: { min: 4 } } }] },
    },
    { plugins: TIME_PLUGINS, spy: true },
  );
  assert.match(sk.asked.find((r) => r.purpose === "narrate")!.last, /Crossing the ridge takes three days\./);
  const beforeSkip = sk.game.steps().at(-1)!.seq;
  const skipped = await sk.turn("March 3 days", "Marched.", { name: "plot@1/happened", input: { id: "camp" } }, { name: "time@1/skip", input: { days: 3 } });
  assert.doesNotMatch(skipped.narrator, /Crossing the ridge/);
  assert.match(skipped.judge, /Crossing the ridge takes three days\./);
  assert.deepEqual(await sk.read(), { day: 4, part: "Morning", days: 3, elapsed: 12 });
  assert.deepEqual(skipped.messages, ["Goal reached: Make camp", "Time passed: Day 4, Morning", "Goal reached: Day 4"]);
  // Invalid skip refused without breaking normal +1 advance.
  await sk.turn("Wait", "Quiet.", { name: "time@1/skip", input: {} }, { name: "time@1/skip", input: { to: "Midnight" } });
  assert.deepEqual(await sk.read(), { day: 4, part: "Afternoon", days: 3, elapsed: 13 });
  assert.deepEqual(await sk.read(await sk.roundTrip("time-copy")), { day: 4, part: "Afternoon", days: 3, elapsed: 13 });
  assert.ok((await sk.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await sk.read(), { day: 4, part: "Morning", days: 3, elapsed: 12 });
  assert.ok((await sk.game.call("kernel@1/goto", { step: beforeSkip })).ok);
  assert.deepEqual(await sk.read(), { day: 1, part: "Morning", days: 0, elapsed: 0 });

  // Calendar months, weekdays, era, year rollover + read-only time@1/now (0 steps).
  const cal = await createPluginHarness(
    {
      "official.time": {
        clock: {
          era: "Campus year", year: 1, month: 2, day: 28, weekday: 5, start: 1,
          months: [{ name: "Spring", days: 30 }, { name: "Winter", days: 28 }],
          weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
          parts: ["Morning", "Evening"],
          rule: "The bell rings at dusk.",
        },
      },
      "official.plot": { points: [{ id: "ny", quest: "Year", goal: "Year 2", if: { year: { min: 2 }, month: ["Spring"], weekday: ["Sun"] } }] },
    },
    { plugins: TIME_PLUGINS, spy: true },
  );
  const stepsBefore = cal.game.steps().length;
  const now1 = await cal.game.call("time@1/now", null);
  assert.ok(now1.ok && cal.game.steps().length === stepsBefore);
  assert.deepEqual(now1.value, {
    day: 28, part: "Evening", days: 0, elapsed: 0, year: 1, month: "Winter", weekday: "Sat", era: "Campus year",
    formatted: "Campus year 1, Winter 28 (Sat), Evening", parts: ["Morning", "Evening"], rule: "The bell rings at dusk.",
  });
  await cal.turn("Stay past midnight");
  assert.deepEqual(await cal.read(), { day: 1, part: "Morning", days: 1, elapsed: 1, weekday: "Sun", month: "Spring", year: 2 });
  assert.match(JSON.stringify(await cal.viewsOf(cal.game, "en", "panel")), /Year \(1\/1\)/);
  const now2 = await cal.game.call("time@1/now", null);
  assert.ok(now2.ok && (now2.value as { formatted: string }).formatted === "Campus year 2, Spring 1 (Sun), Morning");

  // turnsPerPart pacing delays automatic advance, emits a notice on tick, resets on skip, and formats CE years cleanly in zh.
  const paced = await createPluginHarness(
    { "official.time": { clock: { parts: ["Morning", "Noon", "Night"], start: 0, day: 16, year: 2026, month: 1, months: [{ name: "\u5341\u4e00\u6708", days: 30 }], turnsPerPart: 3 } } },
    { plugins: TIME_PLUGINS, language: "zh", spy: true },
  );
  const nowPaced = await paced.game.call("time@1/now", null);
  assert.ok(nowPaced.ok && (nowPaced.value as { formatted: string }).formatted.startsWith("2026 \u5e74"));
  for (const n of [1, 2]) {
    const turn = await paced.turn(`Chat ${n}`);
    assert.match(turn.narrator, /Morning/);
  }
  assert.equal((await paced.read()).part, "Morning");
  const t3 = await paced.turn("Chat 3");
  assert.equal((await paced.read()).part, "Noon");
  assert.ok(t3.messages.some((m) => m.includes("Noon")));
  await paced.turn("Wait", "A day and two parts pass.", { name: "time@1/skip", input: { parts: 5 } });
  assert.deepEqual(await paced.read(), { day: 18, part: "Morning", days: 2, elapsed: 6, year: 2026, month: "\u5341\u4e00\u6708" });
  await paced.turn("Wait", "Still morning.", { name: "time@1/skip", input: { parts: 2, days: 1 } }, { name: "time@1/skip", input: { parts: 1, to: "Night" } });
  assert.equal((await paced.read()).elapsed, 6, "ambiguous skips are refused and ordinary pacing resumes");

  // Reentrant clock notifications stay ordered (0->1 before 1->2) and rolled-back child skips never notify.
  const seenA: string[] = [], seenB: string[] = [];
  const subFail = defineContract("time-fail@1", { methods: { run: { input: z.null(), output: z.null(), effect: "write" } } });
  const failSkip = definePlugin({ id: "test.time-fail", uses: { time } }).provide(subFail, {
    async run(_, ctx) { await ctx.use.time.skip({ parts: 1 }); throw fail("conflict", "rollback skip"); },
  });
  const l1 = definePlugin({ id: "test.time-l1", uses: { time, bad: subFail } }).provide(changes, {
    async changed(ev, ctx) {
      if (ev.id === "elapsed") seenA.push(`${ev.before}->${ev.now}`);
      if (ev.id === "elapsed" && ev.before === 0 && ev.now === 1) {
        try { await ctx.use.bad.run(null); } catch {}
        await ctx.use.time.skip({ parts: 1 });
      }
      return null;
    },
  });
  const l2 = definePlugin({ id: "test.time-l2" }).provide(changes, {
    async changed(ev) { if (ev.id === "elapsed") seenB.push(`${ev.before}->${ev.now}`); return null; },
  });
  const ord = await createPluginHarness(
    { "official.time": { clock: { parts: ["Morning", "Afternoon", "Evening", "Night"], start: 0 } } },
    { plugins: ["official.narrator", "official.time", "test.time-fail", "test.time-l1", "test.time-l2"], extraPlugins: [failSkip, l1, l2], spy: true },
  );
  await ord.turn("Pass time");
  assert.deepEqual(seenA, ["0->1", "1->2"]);
  assert.deepEqual(seenB, ["0->1", "1->2"]);
  assert.equal((await ord.read()).elapsed, 2);
});
