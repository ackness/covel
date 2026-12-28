import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { definePlugin, kernel as kernelContract, main, type Json } from "#kernel";
import { buildCompactedMessages, compactBacklog, normalizeSummaries } from "#contracts/compaction";
import { searchHistoryTurns } from "#contracts/history";
import type { Message } from "#contracts/model";
import { forkGame } from "../cli/program.ts";
import { findPacks } from "../cli/packs.ts";
import { cleanup } from "./cleanup.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { createPluginHarness } from "./plugin-harness.ts";

const promptChars = (messages: Message[]) => messages.reduce((n, m) => n + m.text.length, 0);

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
  for (let i = 2; i <= 5; i++) await h.turn(`Step ${i}`, longProse(i));
  assert.equal(h.asked.filter((r) => r.purpose === "compact").length, 0);

  // Fail & empty compact degrade gracefully; drop rumor & reset perspective before successful compact.
  h.setCompactMode("fail");
  await h.turn("Fail compact", longProse(6));
  h.setCompactMode("empty");
  const pre = await h.turn("Drop rumor", longProse(7), { name: "journal@1/note", input: { id: rumorId, text: null } });
  const preSeq = h.game.steps().at(-1)!.seq;
  assert.ok((await h.game.call("kernel@1/change", { set: { "official.narrator": { perspective: "default" } } })).ok);

  h.setCompactMode("ok");
  const after = await h.turn("Signal watchman", longProse(8));
  const compactReq = h.asked.find((r) => r.purpose === "compact")!;
  assert.ok(compactReq);
  assert.doesNotMatch(compactReq.messages.map((m) => m.text).join("\n"), /\[facts\]|Secret Debt|42/);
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
      const prevEp = epCount;
      const t = await h.turn(`Move ${i}`, prose(i));
      if (!compactedTurn && epCount > prevEp) compactedTurn = t;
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

  // Internal [event] handoff JSON is stripped from compaction excerpts (both talk and Cast backlog) and history@1/search.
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

  const backlogPrompts: string[] = [];
  const backlogOut = await compactBacklog({
    entries: [
      '[event] {"reason":"handoff","secret":"BACKLOG_EVENT_MARKER"}',
      ...Array.from({ length: 5 }, (_, i) => `Beat ${i + 1}: ${"Rain drummed on timber crates. ".repeat(8)}`),
    ],
    compactAt: 200,
    signal: new AbortController().signal,
    language: "en",
    t: (key, vals) => (key === "compact_episode" ? String(vals?.excerpt ?? "") : `${key}:${String(vals?.summary ?? "")}`),
    compact: async (msgs) => {
      backlogPrompts.push(msgs.map((m) => m.text).join("\n"));
      return "Clean backlog summary.";
    },
  });
  assert.ok(backlogPrompts.length === 1 && backlogOut.includes("Clean backlog summary."));
  assert.doesNotMatch(backlogPrompts[0]!, /BACKLOG_EVENT_MARKER|\[event\]/);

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
