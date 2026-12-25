import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, type Json } from "#kernel";
import { loadPlugins } from "../cli/plugins.ts";
import { modelDemo, type Request } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const loaded = await loadPlugins();

async function setup(options: {
  rolls?: number[];
  checksSettings?: Record<string, Json>;
  sheetSettings?: Record<string, Json>;
  characterSettings?: Record<string, Json>;
  plugins?: string[];
  dbPath?: string;
  onRequest?: (req: Request) => void;
} = {}) {
  let idx = 0;
  const rolls = options.rolls ?? [0.5];
  const kernel = createKernel({
    plugins: [storageSqlite(options.dbPath ?? ":memory:"), modelDemo(options.onRequest), ...loaded.plugins],
    texts: loaded.texts,
    random: () => rolls[Math.min(idx++, rolls.length - 1)]!,
  });
  const plugins = options.plugins ?? ["official.narrator", "official.sheet", "official.checks"];
  const settings: Record<string, Record<string, Json>> = {
    "official.narrator": { world: "A quiet stone dock." },
    ...(options.checksSettings ? { "official.checks": options.checksSettings } : {}),
    ...(options.sheetSettings ? { "official.sheet": options.sheetSettings } : {}),
    ...(options.characterSettings ? { "official.character": options.characterSettings } : {}),
  };
  const game = await kernel.create({ id: "g1", language: "en", main: "official.narrator", plugins, settings });
  return { kernel, game };
}

test("check@1/roll rolls valid dice, rejects bad expressions, updates log, and reverts on undo", async () => {
  const requests: Request[] = [];
  const { game } = await setup({ rolls: [0.0, 0.99, 0.5], onRequest: (r) => requests.push(r) });

  // Quiet before any roll or check when checks plugin has no custom world settings.
  const beforeViews = await game.views();
  assert.equal(beforeViews.some((v) => v.plugin === "official.checks"), false);

  // Invalid dice rejected with zero log entry.
  const bad = await game.call("check@1/roll", { dice: "999d20" });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "invalid_input");
  const bad2 = await game.call("check@1/roll", { dice: "not-dice" });
  assert.equal(bad2.ok, false);

  // Valid roll with keep-highest and bonus.
  const r1 = await game.call("check@1/roll", { dice: "2d20kh1+3", label: "Climb check" });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.value, { dice: "2d20kh1+3", rolls: [1, 20], kept: [20], total: 23 });

  // Check log panel now renders in multiple languages.
  const afterViews = (await game.views()).filter((v) => v.plugin === "official.checks");
  assert.equal(afterViews.length, 2); // card + quick actions
  const cardEn = game.render(afterViews[0]!, "en");
  const cardZh = game.render(afterViews[0]!, "zh");
  assert.equal(cardEn.type, "card");
  assert.equal(cardZh.type, "card");
  assert.match(cardEn.title, /Check log \(1\)/);
  assert.match(cardZh.title, /\(1\)|（1）/);
  assert.equal(cardEn.rows[0]!.name, "Climb check");
  assert.match(cardEn.rows[0]!.value, /^23 /);

  // Narrator receives player roll fact in the newest message (prompt prefix stays fixed).
  await game.call("main@1/respond", { text: "I pull myself onto the wall." });
  const narrateReq = requests.findLast((r) => r.purpose === "narrate");
  assert.ok(narrateReq);
  assert.match(narrateReq.messages.at(-1)!.text, /Climb check.*23/);
  assert.equal(narrateReq.messages[0]!.text.includes("Climb check"), false);

  // Undo reverts turn and roll; panel becomes quiet again.
  assert.equal((await game.call("kernel@1/undo", null)).ok, true);
  assert.equal((await game.call("kernel@1/undo", null)).ok, true);
  assert.equal((await game.views()).some((v) => v.plugin === "official.checks"), false);
});

test("check@1/start runs world system, modifiers, failure costs, and check log with undo/restart/restore", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-c3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "games.db");

  const checksSettings: Record<string, Json> = {
    system: { kind: "percentile", base: 50, partial: 10 },
    kinds: [{ id: "stealth", about: "Slip past guards" }],
    costs: [{ id: "alarm", kind: "stealth", value: "alert", by: 1, text: "Alert rises by 1." }],
  };
  const sheetSettings: Record<string, Json> = {
    values: [{ id: "alert", name: "Alert", start: 0, min: 0, max: 3, forward: true, rule: "Raises on failed stealth" }],
  };

  // Roll 0.9 -> 91 > 50 -> failure on percentile, triggering alert +1 cost!
  const { kernel, game } = await setup({ rolls: [0.9, 0.1], checksSettings, sheetSettings, dbPath });

  // Configured world shows quick roll & check actions in panel even before first roll.
  const startViews = (await game.views()).filter((v) => v.plugin === "official.checks");
  assert.equal(startViews.length, 1);
  const choices = game.render(startViews[0]!, "en");
  assert.equal(choices.type, "choices");
  assert.equal(choices.options[0]!.call, "check@1/roll");
  assert.equal(choices.options[1]!.call, "check@1/start");

  // Start a check directly as the player.
  const started = await game.call("check@1/start", { what: "Slip past the gate", kind: "stealth", difficulty: "normal" });
  assert.equal(started.ok, true);
  assert.deepEqual(started.value, { outcome: "failure", dice: "91", target: 50, cost: "Alert rises by 1." });

  // Check log records localized outcome per reader language.
  const views = (await game.views()).filter((v) => v.plugin === "official.checks");
  const logCardEn = game.render(views[0]!, "en");
  const logCardZh = game.render(views[0]!, "zh");
  const logCardJa = game.render(views[0]!, "ja");
  assert.equal(logCardEn.type, "card");
  assert.equal(logCardZh.type, "card");
  assert.equal(logCardJa.type, "card");
  assert.match(logCardEn.rows[0]!.value, /91.*Failure/);
  assert.match(logCardZh.rows[0]!.value, /91.*失败/);
  assert.match(logCardJa.rows[0]!.value, /91.*失敗/);

  // Restart & restore preserve check log and settled cost.
  const savedSteps = await kernel.save("g1");
  const restarted = createKernel({
    plugins: [storageSqlite(dbPath), modelDemo(), ...loaded.plugins],
    texts: loaded.texts,
    random: () => 0.1,
  });
  const reopened = await restarted.open("g1");
  const reopenedCard = reopened.render((await reopened.views()).filter((v) => v.plugin === "official.checks")[0]!, "en");
  assert.equal(reopenedCard.type, "card");
  assert.equal(reopenedCard.rows[0]!.name, "Slip past the gate");

  const restored = await restarted.restore("g2", savedSteps);
  // Undo reverts both the check log and the alert clock.
  assert.equal((await restored.call("kernel@1/undo", null)).ok, true);
  const sheetCard = restored.render((await restored.views()).find((v) => v.plugin === "official.sheet")!, "en");
  assert.equal(sheetCard.type, "card");
  assert.equal(sheetCard.rows[0]!.value, "0/3");
  // Second route with a passing roll (0.1 -> 11 <= 50) succeeds with no cost.
  const branch = await restored.call("check@1/start", { what: "Slip past the gate", kind: "stealth", difficulty: "normal" });
  assert.equal(branch.ok, true);
  assert.equal((branch.value as { outcome: string }).outcome, "success");
});

test("check log caps visible rows to latest 12 and degrades cleanly when checks plugin is off", async () => {
  const { game } = await setup({ rolls: [0.5] });
  for (let i = 1; i <= 15; i++) {
    const res = await game.call("check@1/roll", { dice: "1d20", label: `Roll ${i}` });
    assert.equal(res.ok, true);
  }
  const logCard = game.render((await game.views()).filter((v) => v.plugin === "official.checks")[0]!, "en");
  assert.equal(logCard.type, "card");
  assert.equal(logCard.title, "Check log (15)");
  assert.equal(logCard.rows.length, 12);
  assert.equal(logCard.rows[0]!.name, "Roll 15");
  assert.equal(logCard.rows[11]!.name, "Roll 4");

  // Disabling official.checks keeps game playable and refuses check@1/roll cleanly.
  const off = await setup({ plugins: ["official.narrator"] });
  const refused = await off.game.call("check@1/roll", { dice: "1d20" });
  assert.equal(refused.ok, false);
  const reply = await off.game.call("main@1/respond", { text: "Walk along the pier" });
  assert.equal(reply.ok, true);
});
