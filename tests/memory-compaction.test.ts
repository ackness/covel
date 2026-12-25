import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { Json } from "#kernel";
import type { Message } from "#contracts/model";
import { cleanup } from "./cleanup.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { createPluginHarness } from "./plugin-harness.ts";

const promptChars = (messages: Message[]) => messages.reduce((n, m) => n + m.text.length, 0);

async function compactHarness(
  narratorSettings: Record<string, Json> = { world: "Mist hangs over the harbour." },
  opts: { plugins?: string[]; extra?: Record<string, Record<string, Json>> } = {},
) {
  let compactMode: "ok" | "fail" | "empty" = "ok";
  let compactCount = 0;
  const h = await createPluginHarness(
    { "official.narrator": narratorSettings, ...opts.extra },
    {
      plugins: opts.plugins ?? ["official.narrator", "official.bookkeeper", "official.journal"],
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
