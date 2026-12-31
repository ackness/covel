import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, fail, kernel as kernelContract, main, type Json } from "#kernel";
import { buildCompactedMessages, compactAtSchema, compactBacklog, DEFAULT_COMPACT_AT_CHARS, maybeCompactTalk, normalizeSummaries, resolveCompactAt } from "#contracts/compaction";
import { facts } from "#contracts/facts";
import { searchHistoryTurns } from "#contracts/history";
import { model, type Message } from "#contracts/model";
import { review } from "#contracts/review";
import { forkGame } from "../cli/program.ts";
import { findPacks } from "../cli/packs.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { cleanup } from "./cleanup.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { createPluginHarness, official } from "./plugin-harness.ts";

// The mock counts one character per newline, including in Markdown prompts checked out with CRLF.
const promptChars = (messages: Message[]) => messages.reduce((n, m) => n + m.text.replaceAll("\r\n", "\n").length, 0);

async function compactHarness(
  narratorSettings: Record<string, Json> = { world: "Mist hangs over the harbour." },
  opts: { plugins?: string[]; extra?: Record<string, Record<string, Json>>; origin?: { world: string; extensions: string[] } } = {},
) {
  let compactMode: "ok" | "fail" | "empty" = "ok";
  let compactCount = 0;
  const h = await createPluginHarness(
    { "official.narrator": narratorSettings, ...opts.extra },
    {
      plugins: opts.plugins ?? ["official.narrator", "official.bookkeeper", "official.journal"],
      ...(opts.origin ? { origin: opts.origin } : {}),
      onModel: ({ purpose }) => {
        if (purpose !== "compact") return undefined;
        return (async () => {
          if (compactMode === "fail") throw new Error("compact down");
          if (compactMode === "empty") return { text: "   " };
          return { text: `Summary #${++compactCount}: Ash reached Lantern Pier.` };
        })();
      },
    },
  );
  return { ...h, setCompactMode: (m: "ok" | "fail" | "empty") => { compactMode = m; } };
}

test("journal topics, structured blocks, retagging, and undo work cleanly", async () => {
  const h = await compactHarness(
    { world: "Sleeper train." },
    { extra: { "official.journal": { blocks: [{ id: "clues", name: "Case Evidence", hint: "Physical clues." }, { id: "suspects", name: "Suspect Alibis", hint: "Claims." }] } } },
  );
  assert.deepEqual(await h.viewsOf(h.game, "en", "panel"), []);

  const t1 = await h.turn(
    "Examine berth four", "Found a brass stub.",
    { name: "journal@1/note", input: { id: "clues", text: "Brass stub stamped Car 4." } },
    { name: "journal@1/note", input: { id: "suspects", text: "Conductor Lin stayed in dining car." } },
    { name: "journal@1/note", input: { text: "Promised Old Ge two coppers.", topic: "promise" } },
    { name: "journal@1/note", input: { text: "Shen Du is missing his left finger.", topic: "people" } },
    { name: "journal@1/note", input: { text: "Salt store floods at high tide.", topic: "world" } },
  );
  assert.match(t1.judge, /- clues \[Case Evidence\] \(Physical clues\.\): \(empty\)/);
  assert.deepEqual(
    (await h.viewsOf(h.game, "en", "panel")).map((v) => (v.block.type === "card" ? v.block.title : "")),
    ["Case Evidence", "Suspect Alibis", "People & ties", "World & clues", "Promises"],
  );
  assert.ok((await h.viewsOf(h.game, "zh-CN", "panel")).some((v) => v.block.type === "card" && v.block.title === "\u7ea6\u5b9a\u4e0e\u627f\u8bfa"));

  // Narrator hears core memories once; clearing a block & undo work; updating/retagging by dup text preserves id & topic.
  const t2 = await h.turn("Confront Lin", "Lin hesitates.", { name: "journal@1/note", input: { id: "suspects", text: null } });
  assert.match(t2.narrator, /Core memory \(Case Evidence\): Brass stub/);
  assert.match(t2.narrator, /Core memory \(Promises\): Promised Old Ge/);
  assert.equal((await h.viewsOf(h.game, "en", "panel")).some((v) => v.block.type === "card" && v.block.title === "Suspect Alibis"), false);
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.ok((await h.viewsOf(h.game, "en", "panel")).some((v) => v.block.type === "card" && v.block.title === "Suspect Alibis"));

  const kept = h.game.steps().flatMap((s) => s.changes).findLast((c) => c.plugin === "official.journal" && c.key === "kept")!.value as { id: string; text: string; topic?: string }[];
  const pid = kept.find((n) => n.topic === "promise")!.id;
  await h.turn("Pay Ge", "Paid.", { name: "journal@1/note", input: { id: pid, text: "Paid Old Ge two coppers." } });
  await h.turn("Retag", "Noted.", { name: "journal@1/note", input: { text: "Paid Old Ge two coppers.", topic: "people" } });
  await h.turn("Dup", "Same.", { name: "journal@1/note", input: { text: "Paid Old Ge two coppers." } });
  const latest = h.game.steps().flatMap((s) => s.changes).findLast((c) => c.plugin === "official.journal" && c.key === "kept")!.value as { id: string; text: string; topic?: string }[];
  assert.equal(latest.find((n) => n.text === "Paid Old Ge two coppers.")?.id, pid);
  assert.equal(latest.find((n) => n.text === "Paid Old Ge two coppers.")?.topic, "people");

  await assert.rejects(compactHarness({ world: "Dup." }, { extra: { "official.journal": { blocks: [{ id: "a", name: "A" }, { id: "a", name: "B" }] } } }), { code: "invalid_input" });
});

test("failed and empty summaries back off with the active conversation, but rapid growth retries early", async () => {
  const h = await compactHarness({ compactAt: 1000 }, { plugins: ["official.narrator"] });
  const attempted = () => h.asked.some((r) => r.purpose === "compact");
  for (let i = 1; i <= 5; i++) await h.turn(`Step ${i}`, "a".repeat(220));
  const before = h.game.steps().at(-1)!.seq;
  h.setCompactMode("empty");
  const first = await h.turn("First failure");
  assert.ok(attempted());
  const restored = await h.roundTrip("waiting");
  h.asked.length = 0;
  assert.ok((await restored.call("main@1/respond", { text: "After restore" })).ok);
  assert.equal(attempted(), false);
  h.setCompactMode("fail");
  const attempts = [];
  for (let i = 7; i <= 20; i++) {
    const turn = await h.turn(`Step ${i}`);
    if (attempted()) attempts.push(i);
    assert.deepEqual(turn.narrateMessages.slice(0, first.narrateMessages.length), first.narrateMessages);
  }
  assert.deepEqual(attempts, [8, 11, 16]);
  h.setCompactMode("ok");
  const recovered = await h.turn("Recover");
  assert.match(recovered.narrateMessages[1]!.text, /Summary #1/);
  assert.ok(recovered.added[0]!.changes.some((c) => c.key === "compactRetry" && c.op === "del"));
  assert.ok((await h.game.call("kernel@1/goto", { step: before })).ok);
  h.setCompactMode("fail");
  await h.turn("Try another path", "b".repeat(1100));
  assert.ok(attempted(), "a failure on the abandoned branch must not defer this one");
  h.setCompactMode("ok");
  assert.match((await h.turn("Large passage")).narrateMessages[1]!.text, /Summary #2/);
});

test("a deferred summary can recover from a context rejection without replaying facts or the turn", async () => {
  let reads = 0;
  const keeper = definePlugin({ id: "test.facts" }).provide(facts, {
    async tell() { reads++; return { "test/debt": "Private debt" }; },
    async check() { return ""; },
  });
  for (const cast of [undefined, [], [{ id: "ada", name: "Ada", voice: "Dry" }]]) {
    const main = cast ? "official.narrator-cast" : "official.narrator";
    const purpose = cast?.length ? "actor" : "narrate";
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let mode = "down";
    const h = await createPluginHarness({ [main]: { compactAt: 24_000, ...(cast ? { cast } : {}) } }, {
      main, plugins: [main, keeper.id], extraPlugins: [keeper],
      onModel: async ({ purpose, messages }) => {
        if (purpose === "compact") {
          if (mode === "down") throw new Error("offline");
          if (mode === "larger") return { text: "x".repeat(40_000) };
          if (mode === "hold") { entered.resolve(); await finish.promise; }
          return { text: "The harbor." };
        }
        if (promptChars(messages) > 30_000) throw fail("unavailable", mode === "other" ? "network error" : "context length exceeded");
        return { text: messages.length === 2 ? "Beginning." : "x".repeat(5200) };
      },
    });
    for (let i = 0; i < 6; i++) await h.turn("Go");
    const before = h.game.steps().length;
    const request = (id: string) => h.game.call("main@1/respond", { text: "Cross" }, id);
    mode = "other";
    h.asked.length = 0;
    assert.equal((await request("opaque")).ok, false);
    assert.deepEqual(h.asked.map((q) => q.purpose), [purpose]);
    mode = "down";
    h.asked.length = 0;
    assert.equal((await request("fresh")).ok, false);
    assert.deepEqual(h.asked.map((q) => q.purpose), [purpose, "compact"]);
    mode = "larger";
    h.asked.length = 0;
    assert.equal((await request("longer")).ok, false);
    assert.deepEqual(h.asked.map((q) => q.purpose), [purpose, "compact"], "do not resend a longer prompt");
    mode = "hold";
    h.asked.length = 0;
    const pending = request("cross");
    await entered.promise;
    h.game.stop();
    finish.resolve();
    const stopped = await pending;
    assert.ok(!stopped.ok && stopped.error.code === "cancelled");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(h.asked.map((q) => q.purpose), [purpose, "compact"]);
    assert.equal(h.game.steps().length, before);
    const restored = await h.roundTrip();
    // A provider with an opaque refusal cannot trigger automatic recovery. An explicit retry can.
    const manual = await h.roundTrip("manual");
    mode = "other";
    const retry = () => manual.call("main@1/respond", { text: "Cross" }, "same-request");
    assert.equal((await retry()).ok, false);
    h.asked.length = 0;
    assert.ok((await retry()).ok);
    assert.deepEqual(h.asked.map((q) => q.purpose), ["compact", purpose]);
    assert.equal(manual.steps().length, before + 1);
    mode = "ok";
    for (const game of [h.game, restored]) {
      reads = 0;
      h.asked.length = 0;
      const result = await game.call("main@1/respond", { text: "Cross" }, "cross");
      assert.ok(result.ok, JSON.stringify(result));
      assert.deepEqual(h.asked.map((q) => q.purpose), [purpose, "compact", purpose]);
      assert.equal(reads, 1);
      assert.doesNotMatch(h.asked[1]!.last, /Private debt/);
      assert.match(h.asked[2]!.last, /Private debt/);
      assert.match(h.asked[2]!.messages[1]!.text, /The harbor/);
      assert.equal(game.steps().length, before + 1);
      const changes = game.steps().at(-1)!.changes;
      assert.equal(changes.filter((c) => c.key === "talk").length, 2);
      assert.equal(changes.filter((c) => c.key === "summary").length, 1);
      assert.ok(changes.some((c) => c.key === "compactRetry" && c.op === "del"));
    }
  }
});

async function afterSummaryOutage(summaryLimit: number, storyLimit: number, turns: number, {
  fourth = "Go", compactAt = 24_000, opening = "Opening.", passage = (_turn: number): number => 5200,
  storyError = "context length exceeded", summarize = (_chars: number): string => "A shorter episode.",
} = {}) {
  let turn = 0, offline = false;
  const h = await createPluginHarness({ "official.narrator": { compactAt } }, {
    plugins: ["official.narrator"],
    onModel: async ({ purpose, messages }) => {
      const summary = purpose === "compact";
      if (offline || (summary && turn <= turns)) throw fail("unavailable", "offline");
      const size = promptChars(messages);
      if (size > (summary ? summaryLimit : storyLimit)) throw fail("unavailable", summary ? "context length exceeded" : storyError);
      return { text: summary ? summarize(size) : turn ? "x".repeat(passage(turn)) : opening };
    },
  });
  for (turn = 1; turn <= turns; turn++) await h.turn(turn === 4 ? fourth : "Go");
  return { ...h, setOffline: (down: boolean) => { offline = down; } };
}

for (const [summaryLimit, storyLimit, fourth] of [[27_000, 58_000, "Go"], [6_500, 46_000, "Go"], [6_500, 46_000, "Go!"]] as const) {
  test(`a ${summaryLimit} character summary model can catch up after an outage and restore (turn 4: ${fourth})`, async () => {
    const h = await afterSummaryOutage(summaryLimit, storyLimit, 9, { fourth });
    const restored = await h.roundTrip();
    for (const game of [h.game, restored]) {
      h.asked.length = 0;
      const before = game.steps().length;
      for (let turn = 10; turn <= 14; turn++) assert.ok((await game.call("main@1/respond", { text: "Go" })).ok);
      const summary = h.asked.filter((q) => q.purpose === "compact");
      const attempts = summary.findIndex((q) => promptChars(q.messages) <= summaryLimit) + 1;
      assert.ok(attempts >= 2 && attempts <= 3);
      assert.equal(game.steps().length, before + 5);
      const changes = game.steps().slice(before).find((s) => s.changes.some((c) => c.key === "summary"))!.changes;
      assert.equal(changes.filter((c) => c.key === "summary").length, 1);
      assert.ok(changes.some((c) => c.key === "compactRetry" && c.op === "del"));
    }
  });
}

for (const [compactAt, last, first] of [[5500, 4800, "compact"], [8000, 5800, "narrate"]] as const) {
  test(`the summary and the following story must both fit after a long turn (${first} first)`, async () => {
    const h = await afterSummaryOutage(6800, 12_600, 10, { compactAt, passage: (n) => n === 10 ? last : 1200 });
    const restored = await h.roundTrip();
    const interrupted = first === "narrate" ? await h.roundTrip("interrupted") : undefined;
    for (const game of [h.game, restored, interrupted]) {
      if (!game) continue;
      h.asked.length = 0;
      const before = game.steps().length;
      const send = () => game.call("main@1/respond", { text: "Go" }, "turn-11");
      if (game === interrupted) {
        h.setOffline(true);
        assert.equal((await send()).ok, false);
        assert.equal(game.steps().length, before);
        h.setOffline(false);
        h.asked.length = 0;
      }
      assert.ok((await send()).ok);
      const requests = h.asked.length;
      assert.ok((await send()).ok);
      assert.equal(h.asked.length, requests);
      assert.equal(game.steps().length, before + 1);
      const summaries = game.steps().at(-1)!.changes.filter((c) => c.key === "summary");
      assert.equal(summaries.length, 1);
      assert.ok([5, 6].includes((summaries[0]!.value as { until: number }).until));
      assert.equal(h.asked[0]!.purpose, game === interrupted ? "compact" : first);
      assert.ok(h.asked.filter((q) => q.purpose === "compact").length <= 3);
      assert.ok(h.asked.filter((q) => q.purpose === "narrate").length <= 2);
    }
  });
}

test("the same request resumes between the last useful and rejected excerpts", async () => {
  // Only five pairs fit both models. Four leave too much story, six exceed the summary limit.
  const h = await afterSummaryOutage(6800, 15_300, 11, {
    compactAt: 3000, opening: "x".repeat(1200), passage: (n) => n === 11 ? 6000 : 1200,
  });
  const before = h.game.steps().length;
  const send = (game = h.game, text = "Go", id = "twelve") => game.call("main@1/respond", { text }, id);
  h.asked.length = 0;
  assert.equal((await send()).ok, false);
  assert.equal(h.game.steps().length, before);
  const attempted = h.asked.filter((q) => q.purpose === "compact").map((q) => q.last);
  assert.equal(attempted.length, 3);
  assert.equal(new Set(attempted).size, 3);
  const restored = await h.roundTrip();
  for (const [text, id] of [["Go", "twelve"], ["Look", "twelve"], ["Look", "new"]] as const) {
    h.asked.length = 0;
    assert.equal((await send(restored, text, id)).ok, false);
    assert.deepEqual(h.asked.filter((q) => q.purpose === "compact").map((q) => q.last), attempted);
  }
  h.asked.length = 0;
  assert.ok((await send()).ok);
  assert.deepEqual(h.asked.map((q) => q.purpose), ["compact", "narrate"]);
  assert.ok(!attempted.includes(h.asked[0]!.last));
  const summary = h.game.steps().at(-1)!.changes.find((c) => c.key === "summary")!;
  assert.equal((summary.value as { until: number }).until, 5);
  assert.ok((await send()).ok);
  assert.equal(h.asked.length, 2);
  assert.equal(h.game.steps().length, before + 1);
});

test("manual retry can use known summary limits after an opaque story error or a verbose summary", async () => {
  for (const [summaryLimit, storyLimit, length, expected, options, next = ["compact", "narrate"]] of [
    [9200, 15_000, 1200, ["compact", "compact", "narrate"], { storyError: "offline" }],
    [20_000, 8500, 220, ["compact", "narrate"], { summarize: (size: number) => size > 2250 ? "x".repeat(900) : "A shorter episode." }],
    [20_000, 8364, 220, ["compact", "narrate"], { summarize: (size: number) => size > 2250 ? "x".repeat(245) : "A" }],
    // Four fits but produces too much text. Rejections at six and five must keep the shorter candidates.
    [1500, 9600, 220, ["compact", "compact", "narrate", "compact"],
      { summarize: (size: number) => size > 1000 ? "x".repeat(650) : "A shorter episode." },
      ["compact", "narrate", "compact", "compact", "narrate"]],
  ] as const) {
    const h = await afterSummaryOutage(summaryLimit, storyLimit, 11, {
      compactAt: 3000, opening: "x".repeat(length), passage: (n) => n === 11 ? 6000 : length, ...options,
    });
    const send = () => h.game.call("main@1/respond", { text: "Go" }, "retry");
    h.asked.length = 0;
    assert.equal((await send()).ok, false);
    assert.deepEqual(h.asked.map((q) => q.purpose), expected);
    const before = promptChars(h.asked.findLast((q) => q.purpose === "narrate")!.messages);
    h.asked.length = 0;
    assert.ok((await send()).ok);
    assert.deepEqual(h.asked.map((q) => q.purpose), next);
    assert.ok(promptChars(h.asked.at(-1)!.messages) < before);
  }
});

test("a wide excerpt search makes progress across several retries of one request", async () => {
  const h = await afterSummaryOutage(4700, 29_000, 110, {
    compactAt: 1000, opening: "x".repeat(220), passage: (n) => n === 110 ? 6000 : 220,
  });
  const excerpts = new Set<string>();
  const before = h.game.steps().length;
  for (const [count, succeeds] of [[3, false], [3, false], [2, true]] as const) {
    h.asked.length = 0;
    const result = await h.game.call("main@1/respond", { text: "Go" }, "wide");
    const summaries = h.asked.filter((q) => q.purpose === "compact");
    assert.equal(summaries.length, count);
    for (const q of summaries) excerpts.add(q.last);
    assert.equal(result.ok, succeeds);
    assert.equal(h.game.steps().length, before + Number(result.ok));
  }
  assert.equal(excerpts.size, 8);
  const summary = h.game.steps().at(-1)!.changes.find((c) => c.key === "summary")!;
  assert.equal((summary.value as { until: number }).until, 17);
});

const cast = [{ id: "ada", name: "Ada", voice: "Dry" }, { id: "bob", name: "Bob", voice: "Warm" }];

test("a missed check extends the covered scene without sending the event to either model", async () => {
  const main = "official.narrator-cast";
  let actorLimit = Infinity;
  const h = await createPluginHarness({ [main]: { compactAt: 1000, cast, maxSpeakers: 1 } }, {
    main, plugins: [main, "official.bookkeeper", "official.checks"],
    onModel: ({ purpose, messages }) => {
      if (purpose === "compact") return Promise.resolve({ text: "Ada reached the door." });
      if (purpose === "actor" && promptChars(messages) > actorLimit) return Promise.reject(fail("unavailable", "context length exceeded"));
    },
  });
  const { added } = await h.turn("Ada, pick the lock. " + "Water rises. ".repeat(75), "Ada: The lock clicks.", {
    name: "check@1/attempt", input: { what: "Ada tries the BACKLOG_EVENT_MARKER lock", difficulty: "normal" },
  });
  assert.equal(added[1]?.call.name, "main@1/takeOver");
  // Bob missed the opening, the action and the check. Only the check's reply and his cue must stay verbatim.
  actorLimit = 1160;
  await h.turn("Bob?");
  const prompts = h.asked.filter((q) => q.purpose === "compact" || q.purpose === "actor");
  assert.deepEqual(prompts.map((q) => q.purpose), ["compact", "actor"]);
  assert.doesNotMatch(JSON.stringify(prompts[0]!.messages), /BACKLOG_EVENT_MARKER|\[event\]/);
  assert.doesNotMatch(prompts[1]!.last, /BACKLOG_EVENT_MARKER/);
  assert.match(prompts[1]!.last, /Ada reached the door\.\n\nAda: The lock clicks\.\n\n\[player\] Bob\?/);
});

test("actor retries combine the most useful history and missed-scene excerpts", async () => {
  const main = "official.narrator-cast";
  let turn = 0, summaryLimit = 2700, storyLimit = 8000;
  let summarize = (_messages: Message[]): string => "A shorter episode.";
  const h = await createPluginHarness({ [main]: { compactAt: 1000, cast, maxSpeakers: 1 } }, {
    main, plugins: [main],
    onModel: async ({ purpose, messages }) => {
      const summary = purpose === "compact";
      if (turn < 18 && summary) throw fail("unavailable", "offline");
      if (turn >= 18 && promptChars(messages) > (summary ? summaryLimit : storyLimit)) throw fail("unavailable", "context length exceeded");
      return { text: summary ? summarize(messages) : "x".repeat(turn >= 12 && turn < 18 ? 400 : 500) };
    },
  });
  for (turn = 1; turn < 12; turn++) await h.turn("Ada");
  const oversized = await h.roundTrip("oversized");
  for (; turn <= 17; turn++) {
    await h.turn("Bob" + "b".repeat(386));
    const text = "Bob" + "b".repeat(turn === 12 ? 6500 : 386);
    assert.ok((await oversized.call("main@1/respond", { text })).ok);
  }
  const restored = await h.roundTrip();
  const mixed = await h.roundTrip("mixed");
  const earlier = await h.roundTrip("earlier");
  const resized = await h.roundTrip("resized");
  const send = (game = h.game) => game.call("main@1/respond", { text: "Ada" }, "return");
  assert.equal((await send()).ok, false);
  h.asked.length = 0;
  assert.ok((await send()).ok);
  assert.deepEqual(h.asked.map((q) => q.purpose), ["compact", "compact", "compact", "actor"]);
  const messages = h.asked.at(-1)!.messages;
  assert.match(messages[1]!.text, /A shorter episode/);
  assert.match(messages.at(-1)!.text, /A shorter episode/);

  for (const game of [restored, oversized]) {
    storyLimit = game === oversized ? 14_000 : 8000;
    summaryLimit = 1800;
    assert.equal((await send(game)).ok, false);
    assert.equal((await send(game)).ok, false);
    summaryLimit = 6000;
    h.asked.length = 0;
    assert.ok((await send(game)).ok, "exhausted limits must not outlive a provider recovery");
    const calls = game === oversized ? ["compact", "compact", "compact", "actor"] : ["compact", "compact", "actor"];
    assert.deepEqual(h.asked.map((q) => q.purpose), calls);
  }

  // Only three dialogue turns plus five missed entries fit. Shortening both loses the fifth entry.
  summaryLimit = 2700;
  storyLimit = 9300;
  summarize = (messages) => {
    const long = promptChars(messages) > 2200;
    return messages[1]!.text.includes("Ada:") ? "H".repeat(long ? 900 : 100) : "B".repeat(long ? 1000 : 800);
  };
  assert.equal((await send(mixed)).ok, false);
  h.asked.length = 0;
  assert.ok((await send(mixed)).ok);
  const stories = h.asked.filter((q) => q.purpose === "actor");
  assert.equal(stories.length, 1, "compare both summaries before resending the story");
  const combined = stories[0]!.messages;
  assert.ok(combined[1]!.text.endsWith("\n" + "H".repeat(100)));
  assert.ok(combined.at(-1)!.text.includes("B".repeat(1000)));
  const episode = mixed.steps().at(-1)!.changes.find((c) => c.key === "summary")!;
  assert.equal((episode.value as { until: number }).until, 3);

  // Four dialogue turns saved more than five. The next attempt discovers that seven missed entries fit.
  summaryLimit = 3300;
  storyLimit = 7200;
  summarize = (messages) => "x".repeat(messages[1]!.text.includes("Ada:") && promptChars(messages) > 2800 ? 900 : 100);
  assert.equal((await send(earlier)).ok, false);
  assert.equal((await send(earlier)).ok, false);
  h.asked.length = 0;
  assert.ok((await send(earlier)).ok);
  assert.deepEqual(h.asked.map((q) => q.purpose), ["compact", "compact", "actor"]);
  const winner = earlier.steps().at(-1)!.changes.find((c) => c.key === "summary")!;
  assert.equal((winner.value as { until: number }).until, 4);

  // A capacity drop invalidates the previous winner. It must not block a fresh search on recovery.
  storyLimit = 8500;
  summarize = (messages) => "x".repeat(messages[1]!.text.includes("Ada:") ? 900 : 10);
  for (const limit of [2700, 2450, 6000]) {
    summaryLimit = limit;
    assert.equal((await send(resized)).ok, limit === 6000);
  }
});

test("a summary of a tiny opening must not enlarge the first story prompt", async () => {
  const h = await afterSummaryOutage(6500, 36_400, 5, { passage: () => 7000 });
  const { narrations, narrateMessages, added } = await h.turn("Go");
  assert.equal(narrations.length, 1);
  assert.equal(narrateMessages[2]!.text, "Opening.");
  assert.ok(!added[0]!.changes.some((c) => c.key === "summary"));
});

test("manual retry reaches the shortest whole excerpt when three automatic attempts were too large", async () => {
  const h = await afterSummaryOutage(6_500, 64_500, 13);
  const game = await h.roundTrip();
  for (let turn = 14; turn <= 15; turn++) {
    const request = () => game.call("main@1/respond", { text: "Go" }, String(turn));
    const before = game.steps().length;
    h.asked.length = 0;
    assert.equal((await request()).ok, false);
    assert.equal(game.steps().length, before);
    const rejected = h.asked.filter((q) => q.purpose === "compact").map((q) => q.last);
    assert.equal(rejected.length, 3);
    assert.equal(new Set(rejected).size, 3);
    h.asked.length = 0;
    assert.ok((await request()).ok);
    assert.deepEqual(h.asked.map((q) => q.purpose), ["compact", "narrate"]);
    assert.ok(!rejected.includes(h.asked[0]!.last));
    const summary = game.steps().at(-1)!.changes.find((c) => c.key === "summary")!;
    assert.equal((summary.value as { until: number }).until, turn === 14 ? 2 : 3);
    assert.equal(game.steps().length, before + 1);
  }
});

test("the excerpt ceiling does not disable backoff for long histories", async () => {
  for (const compactAt of [220_000, 400_000]) {
    const h = await compactHarness({ compactAt }, { plugins: ["official.narrator"] });
    h.setCompactMode("fail");
    const attempts = [];
    for (let i = 1; i <= 16; i++) {
      await h.turn("Go", i <= 5 ? "x".repeat(compactAt / 5) : "OK");
      const summary = h.asked.find((q) => q.purpose === "compact");
      if (summary) {
        assert.ok(summary.last.length < 221_000);
        attempts.push(i);
      }
    }
    assert.deepEqual(attempts, [6, 8, 11, 16]);
  }
});

test("one cast member's failed summary defers only that speaker", async () => {
  const main = "official.narrator-cast";
  let attempts = 0;
  const h = await createPluginHarness({
    [main]: { compactAt: 1000, cast },
  }, {
    main, plugins: [main],
    onModel: ({ purpose }) => {
      if (purpose === "actor") return Promise.resolve({ text: "Rain. ".repeat(35) });
      if (purpose === "compact") return Promise.resolve({ text: ++attempts === 1 ? "" : "The harbor." });
    },
  });
  const summaries = async () => (await h.turn("Ada and Bob")).added[0]!.changes
    .filter((c) => c.key === "summary").map((c) => (c.value as { speaker: string }).speaker);
  for (let i = 0; i < 5; i++) assert.deepEqual(await summaries(), []);
  assert.deepEqual(await summaries(), ["bob"]);
  assert.equal(attempts, 2);
  assert.deepEqual(await summaries(), []);
  assert.equal(attempts, 2);
  assert.deepEqual(await summaries(), ["ada"]);
});

test("a longer translation can shrink the summary excerpt without splitting pairs or leaking facts", async () => {
  const talk: Message[] = [{ role: "system", text: "System" }];
  for (let n = 1; n <= 6; n++) talk.push(
    { role: "user", text: `Step ${n}\n\n[facts]\nPrivate` },
    { role: "assistant", text: `Story ${n} ${"x".repeat(200)}` },
  );
  const prompts: string[] = [];
  const summary = await maybeCompactTalk({
    talk, compactAt: 1000, stored: [], signal: new AbortController().signal, language: "en",
    t: (key, values) => {
      const excerpt = String(values?.excerpt ?? "");
      if (excerpt.length > 750) throw new Error("Message too long");
      return excerpt || key;
    },
    compact: async (messages) => { prompts.push(messages[1]!.text); return "Short"; },
  });
  assert.deepEqual(summary, { depth: 1, from: 0, until: 3, text: "Short" });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /Step 3\n\nStory: Story 3/);
  assert.doesNotMatch(prompts[0]!, /Private|Step 4/);

  const entries = Array.from({ length: 20 }, (_, i) => `Beat ${i + 1}` + (i < 6 ? "\n\n[facts]\nPrivate" : ""));
  const attempts: string[] = [];
  const params = {
    entries, compactAt: 1, signal: new AbortController().signal, language: "en",
    t: (key: string, values?: Record<string, string | number>) => String(values?.excerpt ?? values?.summary ?? key),
    compact: async (messages: Message[]) => {
      attempts.push(messages[1]!.text);
      throw fail("unavailable", "context length exceeded");
    },
  };
  assert.equal(await compactBacklog(params), entries.join("\n\n"));
  assert.deepEqual(attempts.map((s) => s.split("\n\n").length), [12, 6, 3]);
  assert.doesNotMatch(attempts.join(""), /Private/);
  const shorter = await compactBacklog({ ...params, compact: async (messages) =>
    messages[1]!.text.includes("Beat 7") ? params.compact(messages) : "Episode" });
  assert.equal(shorter, ["Episode", ...entries.slice(6)].join("\n\n"));

  // A hidden tenth entry must not add a digit to a full nine-entry prompt.
  const scene = entries.slice(0, 16);
  scene[9] = "[event] check";
  const covered = await compactBacklog({
    ...params, entries: scene,
    t: (key, values) => key === "compact_episode" ? `${values?.until}: ${values?.excerpt}` : params.t(key, values),
    compact: async (messages) => { attempts.push(messages[1]!.text); return "Episode"; },
  });
  assert.match(attempts.at(-1)!, /^9: Beat 1.*Beat 9$/s);
  assert.equal(covered, ["Episode", ...scene.slice(10)].join("\n\n"));
});

test("chunked compaction shrinks prompts, preserves full talk and prefixes, strips hidden facts, handles oversized turns, and runs playtest", async (t) => {
  const h = await compactHarness(
    { world: "Mist hangs over the harbour.", compactAt: 1300, perspective: "first" },
    {
      plugins: ["official.narrator", "official.bookkeeper", "official.journal", "official.sheet"],
      extra: { "official.sheet": { values: [{ id: "secret_debt", name: "Secret Debt", hidden: true, start: 42, min: 0, max: 100, rule: "Hidden." }] } },
    },
  );
  const longProse = (n: number) => `Turn ${n}: `.concat("Rain hammers iron lanterns along the timber pier as figures move through fog. ".repeat(4));

  await h.turn("Inspect pier.", longProse(1),
    { name: "journal@1/note", input: { text: "Keep wax seal unbroken.", topic: "promise" } },
    { name: "journal@1/note", input: { text: "Ephemeral ferry rumor.", topic: "world" } },
  );
  const rumorId = (h.game.steps().flatMap((s) => s.changes).findLast((c) => c.plugin === "official.journal" && c.key === "kept")!.value as { id: string; text: string }[]).find((n) => n.text.includes("rumor"))!.id;
  for (let i = 2; i <= 4; i++) await h.turn(`Step ${i}`, longProse(i));
  assert.equal(h.asked.filter((r) => r.purpose === "compact").length, 0);

  // Keep the full prompt during the cooldown, drop rumor & reset perspective before successful compact.
  h.setCompactMode("fail");
  await h.turn("Step 5", longProse(5));
  assert.ok(h.asked.some((r) => r.purpose === "compact"));
  await h.turn("Cooldown compact", longProse(6));
  assert.equal(h.asked.some((r) => r.purpose === "compact"), false);
  h.setCompactMode("ok");
  const pre = await h.turn("Drop rumor", longProse(7), { name: "journal@1/note", input: { id: rumorId, text: null } });
  assert.equal(h.asked[0]!.purpose, "narrate");
  assert.doesNotMatch(pre.narrateMessages[1]!.text, /\[summary\]/);
  const compactReq = h.asked.find((r) => r.purpose === "compact")!;
  assert.ok(compactReq);
  assert.doesNotMatch(compactReq.messages.map((m) => m.text).join("\n"), /\[facts\]|Secret Debt|42/);
  const preSeq = h.game.steps().at(-1)!.seq;
  assert.ok((await h.game.call("kernel@1/change", { set: { "official.narrator": { perspective: "default" } } })).ok);

  const after = await h.turn("Signal watchman", longProse(8));
  assert.equal(h.asked[0]!.purpose, "narrate");
  assert.ok(promptChars(after.narrateMessages) < promptChars(pre.narrateMessages));
  assert.match(after.narrateMessages[1]!.text, /\[summary\]/);
  for (let i = 1; i < after.narrateMessages.length; i++) assert.equal(after.narrateMessages[i]!.role, i % 2 === 1 ? "user" : "assistant");
  for (const pat of [/Keep wax seal unbroken/, /Secret Debt/, /No longer true:.*Ephemeral ferry rumor/, /default style/i]) {
    assert.match(after.narrator, pat);
  }

  // Post-compaction prefix stays byte-identical; full talk log stays complete; en/zh Story summary card; chained compaction -> Summary #2; restore & goto rewind.
  const next = await h.turn("Step into light", longProse(9));
  assert.deepEqual(next.narrateMessages.slice(0, after.narrateMessages.length), after.narrateMessages);
  assert.equal(next.narrator, "[player] Step into light");
  assert.ok(h.game.steps().flatMap((s) => s.changes).filter((c) => c.plugin === "official.narrator" && c.key === "talk").length >= 21);
  assert.ok((await h.viewsOf(h.game, "en", "panel")).some((v) => v.plugin === "official.narrator" && v.block.type === "card" && v.block.title === "Story summary"));
  assert.ok((await h.viewsOf(h.game, "zh-CN", "panel")).some((v) => v.plugin === "official.narrator" && v.block.type === "card" && v.block.title === "\u6545\u4e8b\u6458\u8981"));

  for (let i = 10; i <= 14; i++) await h.turn(`Step ${i}`, longProse(i));
  const afterEp2 = await h.turn("Inspect beacon", longProse(15));
  // Immutable Episode #1 prefix [system, E1, ack] remains 100% byte-identical after Episode #2 is appended!
  assert.deepEqual(afterEp2.narrateMessages.slice(0, 3), after.narrateMessages.slice(0, 3));
  assert.match(afterEp2.narrateMessages[3]!.text, /Summary #2:/);
  assert.ok((await h.viewsOf(h.game, "en", "panel")).some((v) => v.plugin === "official.narrator" && v.block.type === "card" && /Summary #2:/.test(v.block.text ?? "")));
  assert.ok((await h.viewsOf(await h.roundTrip("cmp-copy"), "en", "panel")).some((v) => v.plugin === "official.narrator"));
  assert.ok((await h.game.call("kernel@1/goto", { step: preSeq })).ok);
  assert.equal((await h.viewsOf(h.game, "en", "panel")).some((v) => v.plugin === "official.narrator"), false);

  // Oversized turns shrink by whole pairs, giant single pair degrades cleanly, and oversized-first-pair fails fast (<150ms).
  const bigH = await compactHarness({ world: "Harbor.", compactAt: 24_000 });
  const big = "x".repeat(65_000);
  for (let i = 1; i <= 9; i++) await bigH.turn(big, `R${i}: ${big}`);
  await bigH.turn("go", "Fog lifts.");
  assert.equal(bigH.game.steps().flatMap((s) => s.changes).filter((c) => c.plugin === "official.narrator" && c.key === "talk").length, 23);

  const fast = await compactHarness({ world: "Harbor.", compactAt: 24_000 });
  const giant = "y".repeat(600_000);
  for (let i = 1; i <= 6; i++) await fast.turn(`W${i}`, `R${i}: ${"w".repeat(5000)}`);
  await fast.turn("pad1", "p1");
  await fast.turn(giant, "ok");
  for (let i = 1; i <= 100; i++) await fast.turn(`S${i}`, `N${i}: ${"z".repeat(4000)}`);
  await fast.turn("advance", "adv");
  const t0 = performance.now();
  await fast.turn("quick check", "Fast.");
  assert.ok(performance.now() - t0 < 150);

  // scripts/playtest.ts compaction report smoke.
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-playtest-"));
  clean.dir(dir);
  const root = resolve(import.meta.dirname, "..");
  const playtestPath = join(dir, "long.json"), outDir = join(dir, "out");
  await writeFile(playtestPath, JSON.stringify({
    world: mistHarbourFolder,
    turns: Array.from({ length: 8 }, (_, i) => ({ say: { en: `Step ${i + 1}: ${"Walk along the timber quay keeping the sealed letter dry. ".repeat(4)}` } })),
  }));
  const run = spawnSync(process.execPath, [join(root, "scripts/playtest.ts"), playtestPath, "--out", outDir, "--models", join(dir, "none.json"), "--compact-at", "1000"], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const summary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf8"));
  assert.ok(summary.compaction.count >= 1 && summary.compaction.events[0].before.promptChars > summary.compaction.events[0].after.promptChars);
});

test("immutable episode compaction works across dialogue/gm/spectator, isolates narrator-cast per actor, handles legacy summaries, and propagates abort", async () => {
  // Legacy { upTo } snapshots normalize alongside immutable Depth-1/Depth-2 intervals.
  const norm = normalizeSummaries([{ upTo: 7, text: "Old" }, { depth: 1, from: 3, until: 6, text: "New" }]);
  assert.deepEqual(norm, [{ depth: 1, from: 0, until: 3, text: "Old" }, { depth: 1, from: 3, until: 6, text: "New" }]);
  const built = buildCompactedMessages(
    [{ role: "system", text: "S" }, ...Array.from({ length: 14 }, (_, i) => ({ role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant", text: `M${i}` }))],
    norm,
    { prefix: (ep) => `[summary] ${ep.text}`, ack: "OK" },
  );
  assert.deepEqual(built.slice(0, 5).map((m) => m.text), ["S", "[summary] Old", "OK", "[summary] New", "OK"]);
  assert.equal(built[5]!.text, "M12");

  // dialogue, gm, and spectator all compact with cache-stable prefixes, facts resync, and Story summary panel card.
  const prose = (n: number) => `Passage ${n}: ` + "Lanterns sway over wet cobbles while bells mark the tide. ".repeat(4);
  for (const mainId of ["official.narrator-dialogue", "official.narrator-gm", "official.narrator-spectator"] as const) {
    let epCount = 0;
    const h = await createPluginHarness(
      { [mainId]: { world: "Mist Harbor.", compactAt: 1200 }, "official.journal": {} },
      {
        main: mainId,
        plugins: [mainId, "official.bookkeeper", "official.journal"],
        onModel: ({ purpose }) => (purpose === "compact" ? Promise.resolve({ text: `Ep#${++epCount} (${mainId})` }) : undefined),
      },
    );
    await h.turn("Start note", prose(1), { name: "journal@1/note", input: { text: "Keep ledger dry.", topic: "promise" } });
    let compactedTurn: Awaited<ReturnType<typeof h.turn>> | undefined;
    for (let i = 2; i <= 8; i++) {
      const t = await h.turn(`Move ${i}`, prose(i));
      if (!compactedTurn && t.added[0]!.changes.some((c) => c.key === "summary")) compactedTurn = t;
    }
    assert.ok(compactedTurn && epCount >= 1, `${mainId} should compact`);
    assert.match(compactedTurn.narrateMessages[1]!.text, /\[summary\]/);
    assert.match(compactedTurn.narrator, /Keep ledger dry\./);
    const next = await h.turn("Continue", prose(9));
    assert.deepEqual(next.narrateMessages.slice(0, compactedTurn.narrateMessages.length), compactedTurn.narrateMessages);
    assert.ok((await h.viewsOf(h.game, "en", "panel")).some((v) => v.plugin === mainId && v.block.type === "card" && v.block.title === "Story summary"));
  }

  // narrator-cast: per-actor isolated Episode compaction + missed-backlog compaction without cross-actor leakage.
  const castCompactPrompts: string[] = [];
  const castActorPrompts: { who: string; messages: Message[] }[] = [];
  let castEp = 0;
  const hc = await createPluginHarness(
    {
      "official.scene": {
        places: [{ id: "pier", name: "Pier" }, { id: "vault", name: "Vault" }],
        cast: [{ id: "ada", name: "Ada" }, { id: "bob", name: "Bob" }],
        start: { place: "pier", present: ["ada"] },
      },
      "official.narrator-cast": {
        world: "Harbor intrigue.",
        compactAt: 1000,
        maxSpeakers: 1,
        strategy: "mention",
        cast: [
          { id: "ada", name: "Ada", voice: "Sharp archivist." },
          { id: "bob", name: "Bob", voice: "Quiet watchman." },
        ],
      },
    },
    {
      main: "official.narrator-cast",
      plugins: ["official.narrator-cast", "official.scene"],
      onModel: ({ purpose, messages }) => {
        if (purpose === "compact") {
          castCompactPrompts.push(messages.map((m) => m.text).join("\n"));
          return Promise.resolve({ text: `CastEp#${++castEp}` });
        }
        if (purpose === "actor") {
          const sys = messages[0]?.text ?? "";
          const who = sys.includes("Ada") ? "ada" : "bob";
          castActorPrompts.push({ who, messages: structuredClone(messages) });
          return Promise.resolve({ text: `${who === "ada" ? "Ada" : "Bob"}: ${"Fog drifts past the iron crane. ".repeat(4)}` });
        }
        return undefined;
      },
    },
  );
  // Ada alone witnesses ADA_ONLY_SECRET across 8 turns -> Ada's talk compacts into CastEp#1.
  await hc.turn("Ada, hide ADA_ONLY_SECRET in the locker.", "ignored");
  for (let i = 2; i <= 8; i++) await hc.turn(`Ada, check log ${i}: ${"rain falls steadily. ".repeat(3)}`, "ignored");
  assert.ok(castEp >= 1, "Ada should trigger per-actor compaction");
  const adaLast = castActorPrompts.filter((p) => p.who === "ada").at(-1)!;
  assert.match(adaLast.messages[1]!.text, /\[summary\].*CastEp#1/s);

  // Bob enters later and stays silent through 5 long Ada exchanges -> Bob's missed backlog compacts, yet ZERO Ada-only secrets leak to Bob.
  assert.ok((await hc.game.call("scene@1/move", { place: "pier", present: ["ada", "bob"] })).ok);
  for (let i = 1; i <= 5; i++) await hc.turn(`Ada, discuss public cargo ${i}: ${"crates stacked high along the quay. ".repeat(4)}`, "ignored");
  const epBeforeBob = castEp;
  await hc.turn("Bob, what did you notice?", "ignored");
  const bobPrompt = castActorPrompts.filter((p) => p.who === "bob").at(-1)!;
  const bobFull = bobPrompt.messages.map((m) => m.text).join("\n");
  assert.ok(castEp > epBeforeBob, "Bob's oversized missed backlog should compact");
  assert.match(bobFull, /\[summary\]/);
  assert.doesNotMatch(bobFull, /ADA_ONLY_SECRET|CastEp#1/);

  // Cancelling mid-compaction propagates cancelled instead of continuing to narrate.
  const holdCompact = Promise.withResolvers<void>();
  const compactStarted = Promise.withResolvers<void>();
  let holdNext = false;
  const hAbort = await createPluginHarness(
    { "official.narrator": { world: "Harbor.", compactAt: 1000 } },
    {
      plugins: ["official.narrator"],
      onModel: ({ purpose }) => {
        if (purpose !== "compact" || !holdNext) return undefined;
        return (async () => {
          compactStarted.resolve();
          await holdCompact.promise;
          return { text: "Should not commit" };
        })();
      },
    },
  );
  for (let i = 1; i <= 5; i++) await hAbort.turn(`T${i}`, prose(i));
  holdNext = true;
  const stepsBeforeStop = hAbort.game.steps().length;
  const pending = hAbort.game.call("main@1/respond", { text: "Trigger abort during compact" });
  await compactStarted.promise;
  hAbort.game.stop();
  holdCompact.resolve();
  const stoppedRes = await pending;
  assert.equal(!stoppedRes.ok && stoppedRes.error.code, "cancelled");
  assert.equal(hAbort.game.steps().length, stepsBeforeStop);
});

test("history@1 multilingual search, expand, privacy isolation, branch sentinels across undo/goto/fork/restore, and 500/2000-turn baseline", async () => {
  type SearchOut = { totalTurns: number; episodes: { from: number; until: number; text: string }[]; totalHits: number; nextCursor: number | null; hits: { turn: number; score: number; player?: string; snippet: string }[] };
  type ExpandOut = { totalTurns: number; from: number; until: number; turns: { turn: number; player?: string; story: string }[] };

  const h = await compactHarness(
    { world: "SYSTEM_WORLD_SECRET_XYZ", compactAt: 1000 },
    {
      plugins: ["official.narrator", "official.bookkeeper", "official.sheet"],
      origin: { world: "mistport", extensions: [] },
      extra: { "official.sheet": { values: [{ id: "hidden_stat", name: "HIDDEN_STAT_99", hidden: true, start: 99, min: 0, max: 100, rule: "Hidden." }] } },
    },
  );
  await h.turn("Inspect brass lantern", "A sealed brass stub stamped Car 4 lies beneath the pier.");
  const splitSeq = h.game.steps().at(-1)!.seq;
  await h.turn("Check tide register", "ALPHAONE99: \u67e5\u5230\u4e86\u9f50\u8001\u7684\u6f6e\u7eb9\u767b\u8bb0\u4e0e\u96fe\u706f\u3002");
  const alphaSeq = h.game.steps().at(-1)!.seq;
  await h.turn("Read notes", "\u706f\u53f0\u306e\u65e5\u8a8c\u3068 \u0441\u0442\u0430\u0440\u044b\u0439 \u0444\u043e\u043d\u0430\u0440\u044c rested on the desk.");

  const search = async (g = h.game, query = "", cursor = 0) => {
    const r = await g.call("history@1/search", { query, limit: 10, cursor });
    assert.ok(r.ok, JSON.stringify(r));
    return r.value as SearchOut;
  };
  const expand = async (g = h.game, from = 0, until = 2) => {
    const r = await g.call("history@1/expand", { from, until });
    assert.ok(r.ok, JSON.stringify(r));
    return r.value as ExpandOut;
  };

  // Multilingual search (EN, ZH multi-char + single-char + mixed, JA, RU) and privacy isolation (no system/facts/event).
  assert.equal((await search(h.game, "brass stub")).hits[0]!.turn, 1);
  assert.equal((await search(h.game, "\u6f6e\u7eb9\u767b\u8bb0")).hits[0]!.turn, 2);
  assert.ok((await search(h.game, "\u706f")).totalHits >= 2);
  assert.ok((await search(h.game, "\u706f \u6f6e\u7eb9")).hits[0]!.turn === 2);
  assert.equal((await search(h.game, "\u65e5\u8a8c")).hits[0]!.turn, 3);
  assert.equal((await search(h.game, "\u0444\u043e\u043d\u0430\u0440\u044c")).hits[0]!.turn, 3);
  assert.equal((await search(h.game, "SYSTEM_WORLD_SECRET_XYZ")).totalHits, 0);
  assert.equal((await search(h.game, "HIDDEN_STAT_99")).totalHits, 0);
  assert.equal((await expand(h.game, 0, 1)).turns[0]!.player, undefined);
  const exp = await expand(h.game, 1, 3);
  assert.equal(exp.turns.length, 2);
  assert.equal(exp.turns[0]!.player, "Inspect brass lantern");
  assert.doesNotMatch(JSON.stringify(exp), /HIDDEN_STAT_99|SYSTEM_WORLD_SECRET_XYZ|\[facts\]/);

  // Branch sentinel: switch back to splitSeq and write BETA -> ALPHA must disappear completely on BETA branch, then return on goto.
  assert.ok((await h.game.call("kernel@1/goto", { step: splitSeq })).ok);
  await h.turn("Take upper quay", "BETATWO88: fresh footprints lead north.");
  assert.equal((await search(h.game, "ALPHAONE99")).totalHits, 0);
  assert.equal((await search(h.game, "BETATWO88")).totalHits, 1);

  // Fork (line and all) + save/restore round-trip preserve exact active-branch search without leaking abandoned branch.
  const packs = findPacks();
  const lineFork = await forkGame(h.kernel, packs, h.game.id, { mode: "line" });
  const allFork = await forkGame(h.kernel, packs, h.game.id, { mode: "all" });
  for (const g of [lineFork.game, allFork.game, await h.roundTrip("hist-rt")]) {
    assert.equal((await search(g, "ALPHAONE99")).totalHits, 0);
    assert.equal((await search(g, "BETATWO88")).totalHits, 1);
  }
  assert.ok((await h.game.call("kernel@1/goto", { step: alphaSeq })).ok);
  assert.equal((await search(h.game, "ALPHAONE99")).totalHits, 1);
  assert.equal((await search(h.game, "BETATWO88")).totalHits, 0);

  // narrator-cast history@1 never leaks private actor secrets and stays valid after fallback narrator compaction.
  let castFallEp = 0;
  const castH = await createPluginHarness(
    {
      "official.scene": { places: [{ id: "dock", name: "Dock" }], cast: [{ id: "ada", name: "Ada" }], start: { place: "dock", present: ["ada"] } },
      "official.narrator-cast": {
        world: "Harbor.",
        compactAt: 1000,
        cast: [{ id: "ada", name: "Ada", voice: "Calm", secrets: ["CAST_PRIVATE_SECRET_88"] }],
      },
    },
    {
      main: "official.narrator-cast",
      plugins: ["official.narrator-cast", "official.scene"],
      onModel: ({ purpose }) => {
        if (purpose === "actor") return Promise.resolve({ text: "Ada: Check the tide bell." });
        if (purpose === "compact") return Promise.resolve({ text: `FallbackEp#${++castFallEp}` });
        if (purpose === "narrate") return Promise.resolve({ text: `Empty pier passage: ${"Salt mist coils across the quay stones. ".repeat(5)}` });
        return undefined;
      },
    },
  );
  await castH.turn("Ada, report in", "ignored");
  assert.equal((await search(castH.game, "CAST_PRIVATE_SECRET_88")).totalHits, 0);
  assert.equal((await search(castH.game, "tide bell")).totalHits, 2);
  assert.ok((await castH.game.call("scene@1/move", { place: "dock", present: [] })).ok);
  for (let i = 1; i <= 7; i++) await castH.turn(`Watch empty pier ${i}`, "ignored");
  assert.ok(castFallEp >= 1, "narrator-cast fallback narrator should trigger compaction");
  const castAfterFallbackCompact = await search(castH.game, "");
  assert.deepEqual(castAfterFallbackCompact.episodes, []);
  assert.ok((await search(castH.game, "Salt mist")).totalHits >= 1);

  // Internal [event] handoff JSON is stripped from compaction excerpts and history@1/search.
  const handoffCompactPrompts: string[] = [];
  const secretHandoff = definePlugin({ id: "test.handoff", uses: { kernel: kernelContract } }).provide(main, {
    respond: async () => null,
    takeOver: (_, ctx) => ctx.use.kernel.handoff({ data: { reason: "handoff", secret: "PRIVATE_EVENT_MARKER" } }),
  });
  const hEvent = await createPluginHarness(
    { "official.narrator": { world: "Harbor.", compactAt: 1000 } },
    {
      plugins: ["official.narrator", "test.handoff"],
      first: "test.handoff",
      extraPlugins: [secretHandoff],
      onModel: ({ purpose, messages }) => {
        if (purpose !== "compact") return undefined;
        handoffCompactPrompts.push(messages.map((m) => m.text).join("\n"));
        return Promise.resolve({ text: "Clean episode summary." });
      },
    },
  );
  for (let i = 1; i <= 7; i++) await hEvent.turn(`Inspect quay ${i}`, `Passage ${i}: ${"Lantern light flickers over dark harbor water. ".repeat(4)}`);
  assert.ok(handoffCompactPrompts.length >= 1, "handoff narrator should trigger compaction");
  assert.doesNotMatch(handoffCompactPrompts.join("\n"), /PRIVATE_EVENT_MARKER|\[event\]/);
  assert.equal((await search(hEvent.game, "PRIVATE_EVENT_MARKER")).totalHits, 0);

  // 500-turn real kernel save/restore + search/expand performance baseline + 2000-turn lexical search baseline.
  const h500 = await createPluginHarness(
    { "official.narrator": { world: "Long chronicle.", compactAt: 200_000 } },
    { plugins: ["official.narrator"] },
  );
  for (let i = 1; i <= 500; i++) {
    const marker = i === 42 ? "NEEDLE_AT_42" : i === 420 ? "NEEDLE_AT_420" : "";
    await h500.turn(`Turn ${i} action ${marker}`, `Passage ${i}: ${marker} rain taps on iron rails.`);
  }
  const saved500 = await h500.kernel.save(h500.game.id);
  const saveBytes = Buffer.byteLength(JSON.stringify({ covel: 1, steps: saved500 }));
  assert.ok(saveBytes < 16_000_000, `500-turn save (${saveBytes} bytes) must fit cleanly under 16 MB restore limit`);
  const tSearch = performance.now();
  const hit42 = await search(h500.game, "NEEDLE_AT_42");
  const searchMs = performance.now() - tSearch;
  assert.equal(hit42.totalTurns, 501);
  assert.equal(hit42.hits[0]!.turn, 42);
  assert.ok(searchMs < 500, `500-turn search took ${searchMs}ms`);
  const tExpand = performance.now();
  const exp420 = await expand(h500.game, 420, 421);
  assert.ok(performance.now() - tExpand < 100);
  assert.match(exp420.turns[0]!.story, /NEEDLE_AT_420/);
  const restored500 = await h500.roundTrip("long-500-rt");
  assert.equal((await search(restored500, "NEEDLE_AT_420")).hits[0]!.turn, 420);

  // 2000-turn pure search baseline (< 500ms).
  const corpus2000 = Array.from({ length: 2000 }, (_, i) => ({
    turn: i,
    player: `Action ${i}`,
    story: i === 1337 ? "Found the sapphire compass key in \u96fe\u6e2f\u6863\u6848\u5ba4." : `Turn ${i}: steady rain over harbor stones.`,
  }));
  const t2k = performance.now();
  const hit2k = searchHistoryTurns(corpus2000, [], { query: "sapphire compass \u96fe\u6e2f", limit: 10, cursor: 0 });
  assert.equal(hit2k.hits[0]!.turn, 1337);
  assert.ok(performance.now() - t2k < 500);
});

test("compactAt defaults to null (auto), honors model@1/contextBudget or explicit override, and recovers via forced compaction below compactAt", async () => {
  assert.equal(compactAtSchema.parse(undefined), null);
  assert.equal(compactAtSchema.parse(null), null);
  assert.equal(compactAtSchema.parse(24_000), 24_000);
  assert.equal(compactAtSchema.meta()?.player, true);
  assert.equal(DEFAULT_COMPACT_AT_CHARS, 96_000);

  // resolveCompactAt fallbacks, explicit override, and abort propagation.
  let budgetCalls = 0;
  assert.equal(await resolveCompactAt({ contextBudget: async () => { budgetCalls++; return { compactAtChars: 4_000 }; } }, 24_000), 24_000);
  assert.equal(budgetCalls, 0);
  assert.equal(await resolveCompactAt({}, null), 96_000);
  assert.equal(await resolveCompactAt({ contextBudget: async () => null }, null), 96_000);
  assert.equal(await resolveCompactAt({ contextBudget: async () => { throw fail("unavailable", "not implemented"); } }, null), 96_000);
  assert.equal(await resolveCompactAt({ contextBudget: async ({ purpose }) => ({ compactAtChars: purpose === "actor" ? 8_000 : 4_000 }) }, null, "actor"), 8_000);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    resolveCompactAt({ contextBudget: async () => { throw fail("cancelled", "stopped"); } }, null, "narrate", aborted.signal),
    { code: "cancelled" },
  );

  // Auto mode uses model@1/contextBudget (4_000), explicit compactAt (24_000) overrides it, and null restores auto.
  const budgetPurposes: string[] = [];
  const autoAsked: string[] = [];
  let hintChars: number | null = 4_000;
  const budgetModel = definePlugin({ id: "test.budget-model", scope: "host" }).provide(model, {
    async contextBudget({ purpose }) {
      budgetPurposes.push(purpose);
      return hintChars ? { compactAtChars: hintChars } : null;
    },
    async text({ purpose }) {
      autoAsked.push(purpose);
      if (purpose === "compact") return { model: "test", text: "Auto-sized summary.", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      return { model: "test", text: "p".repeat(800), toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const autoKernel = createKernel({ plugins: [storageMemory(), budgetModel, ...official.plugins], texts: official.texts });
  const autoGame = await autoKernel.create({
    id: "auto-budget",
    main: "official.narrator",
    plugins: ["official.narrator"],
    settings: { "official.narrator": { world: "Harbor." } },
  });
  await autoGame.resume();
  assert.ok(budgetPurposes.includes("narrate"));
  for (let i = 1; i <= 5; i++) assert.ok((await autoGame.call("main@1/respond", { text: `Step ${i}` })).ok);
  // Explicit 24_000 overrides contextBudget(4_000) -> turn 6 (~4,900 chars) does NOT compact.
  assert.ok((await autoGame.call("kernel@1/change", { set: { "official.narrator": { compactAt: 24_000 } } })).ok);
  autoAsked.length = 0;
  assert.ok((await autoGame.call("main@1/respond", { text: "Step 6" })).ok);
  assert.deepEqual(autoAsked, ["narrate"]);
  // Resetting compactAt to null restores auto 4_000 threshold -> turn 7 compacts automatically.
  assert.ok((await autoGame.call("kernel@1/change", { set: { "official.narrator": { compactAt: null } } })).ok);
  autoAsked.length = 0;
  assert.ok((await autoGame.call("main@1/respond", { text: "Step 7" })).ok);
  assert.deepEqual(autoAsked, ["compact", "narrate"]);

  let factReads = 0;
  const keeper = definePlugin({ id: "test.low-ctx-facts" }).provide(facts, {
    async tell() { factReads++; return { "test/lantern": "Blue harbor beacon" }; },
    async check() { return ""; },
  });

  // Default compactAt (null -> fallback 96_000) with a small-context model rejecting below 96_000 chars:
  // - < MIN_COMPACT_PAIRS (turn 2) fails fast without calling compact;
  // - >= MIN_COMPACT_PAIRS (turn 7, ~32_000 chars < 96_000) forces compaction on context limit, retries with shorter prompt, and calls facts.tell() once.
  let storyLimit = 70_000, summaryLimit = 30_000;
  const h = await createPluginHarness({ "official.narrator": { world: "Harbor." } }, {
    plugins: ["official.narrator", keeper.id],
    extraPlugins: [keeper],
    onModel: async ({ purpose, messages }) => {
      const size = promptChars(messages);
      if (purpose === "compact") {
        if (size > summaryLimit) throw fail("unavailable", "context length exceeded");
        return { text: "Condensed harbor episode." };
      }
      if (size > storyLimit) throw fail("unavailable", "context length exceeded");
      return { text: "x".repeat(4400) };
    },
  });
  // Player can adjust compactAt live via kernel@1/change within [1000, 500_000] or null (auto).
  assert.equal((await h.game.call("kernel@1/change", { set: { "official.narrator": { compactAt: 999 } } })).ok, false);
  assert.ok((await h.game.call("kernel@1/change", { set: { "official.narrator": { compactAt: 96_000 } } })).ok);
  assert.ok((await h.game.call("kernel@1/change", { set: { "official.narrator": { compactAt: null } } })).ok);

  await h.turn("Step 1");
  storyLimit = 100;
  h.asked.length = 0;
  assert.equal((await h.game.call("main@1/respond", { text: "Too few turns" })).ok, false);
  assert.deepEqual(h.asked.map((q) => q.purpose), ["narrate"]);

  storyLimit = 70_000;
  for (let i = 2; i <= 6; i++) await h.turn(`Step ${i}`);

  // Direct single-step forced recovery below compactAt = 96_000 without re-reading facts.
  const direct = await h.roundTrip("forced-direct");
  storyLimit = 25_000;
  factReads = 0;
  h.asked.length = 0;
  const res = await direct.call("main@1/respond", { text: "Cross pier" });
  assert.ok(res.ok, JSON.stringify(res));
  assert.deepEqual(h.asked.map((q) => q.purpose), ["narrate", "compact", "narrate"]);
  assert.equal(factReads, 1);
  assert.ok(promptChars(h.asked[2]!.messages) < promptChars(h.asked[0]!.messages));
  assert.match(h.asked[2]!.messages[1]!.text, /Condensed harbor episode\./);
  assert.match(h.asked[2]!.last, /Blue harbor beacon/);

  // Small summaryLimit exhausting 3 forced compact tries (9 -> 4 -> 2 pairs), then manual retry resuming bounds at 1 pair below compactAt.
  storyLimit = 70_000;
  for (let i = 7; i <= 13; i++) await h.turn(`Step ${i}`);
  storyLimit = 60_000;
  summaryLimit = 6_000;
  h.asked.length = 0;
  assert.equal((await h.game.call("main@1/respond", { text: "Recover" }, "forced-req")).ok, false);
  assert.deepEqual(h.asked.map((q) => q.purpose), ["narrate", "compact", "compact", "compact"]);
  h.asked.length = 0;
  assert.ok((await h.game.call("main@1/respond", { text: "Recover" }, "forced-req")).ok);
  assert.deepEqual(h.asked.map((q) => q.purpose), ["compact", "narrate"]);

  // Cast actor missed-backlog (< 96_000 chars, >= 4 entries, < 6 talk pairs) also recovers via forced backlog compaction.
  const hc = await createPluginHarness({
    "official.narrator-cast": { world: "Pier.", cast, maxSpeakers: 1 },
  }, {
    main: "official.narrator-cast",
    plugins: ["official.narrator-cast"],
    onModel: async ({ purpose, messages }) => {
      if (purpose === "compact") return { text: "Ada guarded the pier." };
      if (purpose === "actor" && messages[0]!.text.includes("ONLY as Bob") && promptChars(messages) > 2_000) {
        throw fail("unavailable", "context length exceeded");
      }
      return { text: "Rain lashes the pier. ".repeat(30) };
    },
  });
  for (let i = 1; i <= 4; i++) await hc.turn(`Ada, watch ${i}`);
  hc.asked.length = 0;
  assert.ok((await hc.game.call("main@1/respond", { text: "Bob, report." })).ok);
  assert.deepEqual(hc.asked.map((q) => q.purpose), ["actor", "compact", "actor"]);
  assert.match(hc.asked[2]!.last, /Ada guarded the pier\./);
});

test("settling-phase parallel pre-compaction overlaps review, adopts in 0 pre-narration calls, revalidates threshold, shares retry backoff, discards oversized candidates, rolls back on undo, and degrades silently", async () => {
  type SearchOut = { totalTurns: number; episodes: { from: number; until: number; text: string }[] };
  let parallelSupported = true;
  let compactMode: "ok" | "oversized" | "fail" = "ok";
  let storyLimit = Infinity;
  let gateOverlap = false;
  let reviewEntered = Promise.withResolvers<void>();
  let compactEntered = Promise.withResolvers<void>();
  const events: string[] = [];
  const narratePrompts: Message[][] = [];

  const reviewer = definePlugin({ id: "test.parallel-reviewer" }).provide(review, {
    async review() {
      events.push("review:start");
      if (gateOverlap) {
        reviewEntered.resolve();
        await compactEntered.promise;
      }
      events.push("review:end");
      return null;
    },
  });

  const makeKernel = () => {
    const hostModel = definePlugin({ id: "test.parallel-model", scope: "host" }).provide(model, {
      async supportsParallelText() { return parallelSupported; },
      async text({ purpose, messages }) {
        events.push(`${purpose}:start`);
        if (purpose === "compact") {
          if (gateOverlap) {
            compactEntered.resolve();
            await reviewEntered.promise;
          }
          if (compactMode === "fail") throw new Error("speculative compact failed");
          events.push("compact:end");
          return {
            model: "test",
            text: compactMode === "oversized" ? "V".repeat(8000) : "Speculative harbor summary.",
            toolCalls: [],
            usage: { input: 0, cached: 0, output: 0 },
          };
        }
        if (promptChars(messages) > storyLimit) throw fail("unavailable", "context length exceeded");
        narratePrompts.push(structuredClone(messages));
        events.push("narrate:end");
        return { model: "test", text: "r".repeat(260), toolCalls: [], usage: { input: 0, cached: 0, output: 0 } };
      },
    });
    return createKernel({ plugins: [storageMemory(), hostModel, reviewer, ...official.plugins], texts: official.texts });
  };

  const k = makeKernel();
  const game = await k.create({
    id: "spec-g",
    main: "official.narrator",
    plugins: ["official.narrator", reviewer.id],
    settings: { "official.narrator": { world: "Harbor.", compactAt: 1000 } },
  });
  await game.resume();
  for (let i = 1; i <= 4; i++) assert.ok((await game.call("main@1/respond", { text: `Turn ${i}` })).ok);

  // 1. Turn 5 reaches 6 pairs >= 1000 chars: compact runs concurrently with review in finishPassage()!
  events.length = 0;
  reviewEntered = Promise.withResolvers<void>();
  compactEntered = Promise.withResolvers<void>();
  gateOverlap = true;
  assert.ok((await game.call("main@1/respond", { text: "Turn 5" })).ok);
  gateOverlap = false;
  // Both review:start and compact:start occurred before either finished (verified by mutual barrier).
  const firstEnd = Math.min(events.indexOf("review:end"), events.indexOf("compact:end"));
  assert.ok(events.indexOf("review:start") < firstEnd && events.indexOf("compact:start") < firstEnd, JSON.stringify(events));
  const turn5Changes = game.steps().at(-1)!.changes;
  assert.equal(turn5Changes.some((c) => c.key === "summary"), false, "summary must not contain unadopted candidate");
  const pendingChange = turn5Changes.find((c) => c.key === "pendingSummary");
  assert.deepEqual(pendingChange?.value, { depth: 1, from: 0, until: 4, text: "Speculative harbor summary." });
  // Unadopted candidate stays invisible to summary panel and history@1/search.
  const panelAt5 = (await game.views()).filter((v) => v.place === "panel").map((v) => game.render(v, "en"));
  assert.equal(panelAt5.some((b) => b.type === "card" && b.title === "Story summary"), false);
  const searchAt5 = await game.call("history@1/search", { query: "", limit: 10, cursor: 0 });
  assert.ok(searchAt5.ok && (searchAt5.value as SearchOut).episodes.length === 0);

  // 2. Undo case: kernel@1/undo after Turn 5 rolls back pendingSummary atomically.
  const savedAt5 = await k.save("spec-g");
  const undoCopy = await makeKernel().restore("spec-undo", savedAt5);
  assert.ok((await undoCopy.call("kernel@1/undo", null)).ok);
  assert.ok((await undoCopy.call("kernel@1/change", { set: { "official.narrator": { compactAt: 50_000 } } })).ok);
  narratePrompts.length = 0;
  assert.ok((await undoCopy.call("main@1/respond", { text: "Branch after undo" })).ok);
  assert.doesNotMatch(narratePrompts.at(-1)![1]!.text, /\[summary\]/);
  assert.equal(undoCopy.steps().at(-1)!.changes.some((c) => c.key === "summary"), false);

  // 2b. Raised threshold cancels pendingSummary without losing history or breaking prefix; forced recovery still works.
  const raisedCopy = await makeKernel().restore("spec-raised", savedAt5);
  assert.ok((await raisedCopy.call("kernel@1/change", { set: { "official.narrator": { compactAt: 100_000 } } })).ok);
  events.length = 0;
  narratePrompts.length = 0;
  assert.ok((await raisedCopy.call("main@1/respond", { text: "Turn 6 raised" })).ok);
  assert.equal(events.includes("compact:start"), false);
  assert.doesNotMatch(narratePrompts[0]![1]!.text, /\[summary\]/);
  const raisedChanges = raisedCopy.steps().at(-1)!.changes;
  assert.equal(raisedChanges.some((c) => c.key === "summary"), false);
  assert.equal(raisedChanges.find((c) => c.key === "pendingSummary")?.value, null);
  const raisedSearch = await raisedCopy.call("history@1/search", { query: "", limit: 10, cursor: 0 });
  assert.ok(raisedSearch.ok && (raisedSearch.value as SearchOut).episodes.length === 0 && (raisedSearch.value as SearchOut).totalTurns === 7);
  const raisedTurn6Msgs = narratePrompts[0]!;
  narratePrompts.length = 0;
  assert.ok((await raisedCopy.call("main@1/respond", { text: "Turn 7 raised" })).ok);
  assert.deepEqual(narratePrompts[0]!.slice(0, raisedTurn6Msgs.length), raisedTurn6Msgs);

  const forcedRaised = await makeKernel().restore("spec-raised-force", savedAt5);
  assert.ok((await forcedRaised.call("kernel@1/change", { set: { "official.narrator": { compactAt: 100_000 } } })).ok);
  storyLimit = promptChars(raisedTurn6Msgs) - 1;
  events.length = 0;
  narratePrompts.length = 0;
  assert.ok((await forcedRaised.call("main@1/respond", { text: "Turn 6 forced" })).ok);
  storyLimit = Infinity;
  assert.deepEqual(events.filter((e) => e.endsWith(":start") && e !== "review:start"), ["narrate:start", "compact:start", "narrate:start"]);
  assert.match(narratePrompts[0]![1]!.text, /\[summary\]/);
  assert.equal(forcedRaised.steps().at(-1)!.changes.filter((c) => c.key === "summary").length, 1);
  assert.equal(forcedRaised.steps().at(-1)!.changes.find((c) => c.key === "pendingSummary")?.value, null);

  // 3. Turn 6 adopts pendingSummary with 0 pre-narration compact calls, appends summary, clears pendingSummary, and preserves prefix on Turn 7.
  events.length = 0;
  narratePrompts.length = 0;
  assert.ok((await game.call("main@1/respond", { text: "Turn 6" })).ok);
  assert.equal(events[0], "narrate:start", `expected 0 pre-narration compact calls, got ${JSON.stringify(events)}`);
  assert.equal(events.includes("compact:start"), false);
  const turn6Msgs = narratePrompts[0]!;
  assert.match(turn6Msgs[1]!.text, /\[summary\]\nEarlier story episode:\nSpeculative harbor summary\./);
  const turn6Changes = game.steps().at(-1)!.changes;
  assert.equal(turn6Changes.filter((c) => c.key === "summary").length, 1);
  assert.equal(turn6Changes.find((c) => c.key === "pendingSummary")?.value, null);
  const panelAt6 = (await game.views()).filter((v) => v.place === "panel").map((v) => game.render(v, "en"));
  assert.ok(panelAt6.some((b) => b.type === "card" && b.title === "Story summary"));
  const searchAt6 = await game.call("history@1/search", { query: "", limit: 10, cursor: 0 });
  assert.ok(searchAt6.ok && (searchAt6.value as SearchOut).episodes.length === 1);

  narratePrompts.length = 0;
  assert.ok((await game.call("main@1/respond", { text: "Turn 7" })).ok);
  assert.deepEqual(narratePrompts[0]!.slice(0, turn6Msgs.length), turn6Msgs);

  // 4. Discard case: oversized pendingSummary (candidate.size >= current.size) is discarded without appending summary or looping.
  const kDiscard = makeKernel();
  const gDiscard = await kDiscard.create({
    id: "spec-discard",
    main: "official.narrator",
    plugins: ["official.narrator", reviewer.id],
    settings: { "official.narrator": { world: "Harbor.", compactAt: 1000 } },
  });
  compactMode = "oversized";
  await gDiscard.resume();
  for (let i = 1; i <= 5; i++) assert.ok((await gDiscard.call("main@1/respond", { text: `D${i}` })).ok);
  assert.ok(gDiscard.steps().at(-1)!.changes.some((c) => c.key === "pendingSummary" && c.value !== null));
  // Disable post-Turn-6 parallel settling while keeping compactAt=1000 so Turn 6 exercises oversized candidate rejection.
  parallelSupported = false;
  events.length = 0;
  narratePrompts.length = 0;
  assert.ok((await gDiscard.call("main@1/respond", { text: "D6" })).ok);
  parallelSupported = true;
  assert.equal(events.includes("compact:start"), false);
  assert.doesNotMatch(narratePrompts[0]![1]!.text, /\[summary\]/);
  const discardChanges = gDiscard.steps().at(-1)!.changes;
  assert.equal(discardChanges.some((c) => c.key === "summary"), false);
  assert.equal(discardChanges.find((c) => c.key === "pendingSummary")?.value, null);

  // 5. Silent failure shares retry backoff across speculative and regular compaction, preserves forced recovery, and degrades serially.
  const kFail = makeKernel();
  const gFail = await kFail.create({
    id: "spec-fail",
    main: "official.narrator",
    plugins: ["official.narrator", reviewer.id],
    settings: { "official.narrator": { world: "Harbor.", compactAt: 1000 } },
  });
  compactMode = "fail";
  await gFail.resume();
  const compactTurns: number[] = [];
  let savedAfterFail5: Awaited<ReturnType<typeof kFail.save>> | undefined;
  let turn5Msgs: Message[] | undefined;
  for (let i = 1; i <= 10; i++) {
    events.length = 0;
    narratePrompts.length = 0;
    assert.ok((await gFail.call("main@1/respond", { text: `F${i}` })).ok);
    const step = gFail.steps().at(-1)!;
    if (events.includes("compact:start")) compactTurns.push(i);
    const shownTexts = step.shows.map((s) => gFail.render(s, "en")).map((b) => (b.type === "text" ? b.text : ""));
    assert.equal(shownTexts.some((t) => /did not finish/i.test(t)), false, "speculative pre-compaction error must never emit hook_failed");
    assert.equal(step.changes.some((c) => c.key === "pendingSummary"), false);
    assert.equal(step.changes.some((c) => c.key === "summary"), false);
    if (i === 5) {
      assert.ok(step.changes.some((c) => c.key === "compactRetry" && c.op === "put"));
      turn5Msgs = narratePrompts[0]!;
      savedAfterFail5 = await kFail.save("spec-fail");
    } else if (i > 5) {
      assert.deepEqual(narratePrompts[0]!.slice(0, turn5Msgs!.length), turn5Msgs);
    }
  }
  assert.deepEqual(compactTurns, [5, 7, 10]);
  const failSearch = await gFail.call("history@1/search", { query: "", limit: 10, cursor: 0 });
  assert.ok(failSearch.ok && (failSearch.value as SearchOut).totalTurns === 11 && (failSearch.value as SearchOut).episodes.length === 0);

  // Recovery respects shared backoff on Turn 6, succeeds on Turn 7 settling (clearing compactRetry), and adopts on Turn 8.
  compactMode = "ok";
  const gRecover = await makeKernel().restore("spec-recover", savedAfterFail5!);
  events.length = 0;
  narratePrompts.length = 0;
  assert.ok((await gRecover.call("main@1/respond", { text: "F6" })).ok);
  assert.equal(events.includes("compact:start"), false, "Turn 6 must share Turn 5 settling backoff");
  const recoverTurn6Msgs = narratePrompts[0]!;
  events.length = 0;
  assert.ok((await gRecover.call("main@1/respond", { text: "F7" })).ok);
  assert.equal(events[0], "narrate:start");
  assert.ok(events.includes("compact:start"), "Turn 7 settling retries once backoff expires");
  const turn7RecoverChanges = gRecover.steps().at(-1)!.changes;
  assert.ok(turn7RecoverChanges.some((c) => c.key === "compactRetry" && c.op === "del"));
  assert.ok(turn7RecoverChanges.some((c) => c.key === "pendingSummary" && c.value !== null));
  // Earlier versions kept the retry record alongside a successful speculative summary.
  const priorSave = structuredClone([...gRecover.allSteps()]);
  const last = priorSave.at(-1)!;
  last.changes = last.changes.filter((c) => c.key !== "compactRetry");
  const upgraded = await makeKernel().restore("spec-upgraded", priorSave);
  assert.ok((await upgraded.call("main@1/respond", { text: "F8" })).ok);
  assert.ok(upgraded.steps().at(-1)!.changes.some((c) => c.key === "compactRetry" && c.op === "del"));
  events.length = 0;
  narratePrompts.length = 0;
  assert.ok((await gRecover.call("main@1/respond", { text: "F8" })).ok);
  assert.equal(events[0], "narrate:start");
  assert.equal(events.includes("compact:start"), false);
  assert.match(narratePrompts[0]![1]!.text, /\[summary\]\nEarlier story episode:\nSpeculative harbor summary\./);

  // Forced recovery still bypasses shared backoff when Turn 6 exceeds model context limit.
  const gForceBackoff = await makeKernel().restore("spec-force-backoff", savedAfterFail5!);
  storyLimit = promptChars(recoverTurn6Msgs) - 1;
  events.length = 0;
  narratePrompts.length = 0;
  assert.ok((await gForceBackoff.call("main@1/respond", { text: "F6 forced" })).ok);
  storyLimit = Infinity;
  assert.deepEqual(events.filter((e) => e.endsWith(":start") && e !== "review:start"), ["narrate:start", "compact:start", "narrate:start"]);
  assert.match(narratePrompts[0]![1]!.text, /\[summary\]\nEarlier story episode:\nSpeculative harbor summary\./);
  assert.ok(gForceBackoff.steps().at(-1)!.changes.some((c) => c.key === "compactRetry" && c.op === "del"));

  parallelSupported = false;
  const kSerial = makeKernel();
  const gSerial = await kSerial.create({
    id: "spec-serial",
    main: "official.narrator",
    plugins: ["official.narrator", reviewer.id],
    settings: { "official.narrator": { world: "Harbor.", compactAt: 1000 } },
  });
  await gSerial.resume();
  events.length = 0;
  for (let i = 1; i <= 5; i++) assert.ok((await gSerial.call("main@1/respond", { text: `S${i}` })).ok);
  assert.equal(events.includes("compact:start"), false, "supportsParallelText=false skips settling-phase pre-compaction");
  events.length = 0;
  assert.ok((await gSerial.call("main@1/respond", { text: "S6" })).ok);
  assert.equal(events[0], "compact:start");
});
