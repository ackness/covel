import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createKernel, type Json } from "#kernel";
import { loadPlugins } from "../cli/plugins.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { modelDemo, type Request } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup } from "./cleanup.ts";

const loaded = await loadPlugins();

async function setup(options: {
  rolls?: number[];
  checksSettings?: Record<string, Json>;
  sheetSettings?: Record<string, Json>;
  characterSettings?: Record<string, Json>;
  plugins?: string[];
  dbPath?: string;
  onStore?: (close: () => Promise<void>) => void;
  onRequest?: (req: Request) => void;
} = {}) {
  let idx = 0;
  const rolls = options.rolls ?? [0.5];
  const store = storageSqlite(options.dbPath ?? ":memory:");
  options.onStore?.(() => store.close());
  const kernel = createKernel({
    plugins: [store, modelDemo(options.onRequest), ...loaded.plugins],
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

  // Check log panel now renders in multiple languages (log card + quick actions + custom roll & check forms).
  const afterViews = (await game.views()).filter((v) => v.plugin === "official.checks");
  assert.equal(afterViews.length, 4);
  const cardEn = game.render(afterViews[0]!, "en");
  const cardZh = game.render(afterViews[0]!, "zh");
  assert.equal(cardEn.type, "card");
  assert.equal(cardZh.type, "card");
  const rollFormEn = game.render(afterViews[2]!, "en");
  const checkFormEn = game.render(afterViews[3]!, "en");
  assert.equal(rollFormEn.type === "form" && rollFormEn.call, "check@1/roll");
  assert.equal(checkFormEn.type === "form" && checkFormEn.call, "check@1/start");
  assert.match(cardEn.title, /Check log \(1\)/);
  assert.match(cardZh.title, /\(1\)|\uff081\uff09/);
  assert.equal(cardEn.rows[0]!.name, "Climb check");
  assert.match(cardEn.rows[0]!.value, /^23 /);

  // Narrator receives player roll fact in the newest message (prompt prefix stays fixed).
  await game.call("main@1/respond", { text: "I pull myself onto the wall." });
  const narrateReq = requests.findLast((r) => r.purpose === "narrate");
  assert.ok(narrateReq);
  assert.match(narrateReq.messages.at(-1)!.text, /\[#1\].*Climb check.*23/);
  assert.equal(narrateReq.messages[0]!.text.includes("Climb check"), false);

  // A later turn with no new roll does not repeat the fact or emit a stale "gone" notice.
  await game.call("main@1/respond", { text: "I scan the rooftop." });
  const quietReq = requests.findLast((r) => r.purpose === "narrate");
  assert.ok(quietReq);
  assert.equal(quietReq.messages.at(-1)!.text.includes("Climb check"), false);

  // Rolling again with the same expression notifies the narrator as a fresh entry (#2).
  const r2 = await game.call("check@1/roll", { dice: "1d20", label: "Balance" });
  assert.equal(r2.ok, true);
  await game.call("main@1/respond", { text: "I step onto the beam." });
  const secondReq = requests.findLast((r) => r.purpose === "narrate");
  assert.ok(secondReq);
  assert.match(secondReq.messages.at(-1)!.text, /\[#2\].*Balance/);

  // Undo reverts turns and rolls; panel becomes quiet again.
  for (let i = 0; i < 5; i++) assert.equal((await game.call("kernel@1/undo", null)).ok, true);
  assert.equal((await game.views()).some((v) => v.plugin === "official.checks"), false);
});

test("check@1/start runs world system, modifiers, failure costs, and check log with undo/restart/restore", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-c3-"));
  clean.dir(dir);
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
  const { kernel, game } = await setup({ rolls: [0.9, 0.1], checksSettings, sheetSettings, dbPath, onStore: (c) => clean.add(c) });

  // Configured world shows quick roll & check actions plus custom roll & check forms in panel even before first roll.
  const startViews = (await game.views()).filter((v) => v.plugin === "official.checks");
  assert.equal(startViews.length, 3);
  const choices = game.render(startViews[0]!, "en");
  assert.equal(choices.type, "choices");
  assert.equal(choices.options[0]!.call, "check@1/roll");
  assert.equal(choices.options[1]!.call, "check@1/start");
  const customCheck = game.render(startViews[2]!, "en");
  assert.ok(customCheck.type === "form" && customCheck.call === "check@1/start");
  assert.equal(customCheck.fields.some((f) => f.name === "kind" && f.kind === "select" && f.options.some((o) => o.value === "stealth")), true);
  assert.equal(customCheck.fields.some((f) => f.name === "difficulty" && f.kind === "select" && f.options.map((o) => o.value).join(",") === "easy,normal,hard,extreme"), true);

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
  assert.match(logCardZh.rows[0]!.value, /91.*\u5931\u8d25/);
  assert.match(logCardJa.rows[0]!.value, /91.*\u5931\u6557/);

  // Restart & restore preserve check log and settled cost.
  const savedSteps = await kernel.save("g1");
  const restartedStore = storageSqlite(dbPath);
  clean.add(() => restartedStore.close());
  const restarted = createKernel({
    plugins: [restartedStore, modelDemo(), ...loaded.plugins],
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

  // Player-started check also applies modifiers@1 from official.character.
  const withChar = await setup({
    rolls: [0.65], // 66: fails base 50, passes modified target 70
    plugins: ["official.narrator", "official.character", "official.checks"],
    checksSettings: { system: { kind: "percentile", base: 50, partial: 10 }, kinds: [{ id: "stealth", about: "Sneak" }] },
    characterSettings: {
      attributes: [{ id: "agility", name: "Agility", base: 70, min: 10, max: 90, formula: "value", kinds: ["stealth"] }],
    },
  });
  const modCheck = await withChar.game.call("check@1/start", { what: "Cross the yard", kind: "stealth", difficulty: "normal" });
  assert.equal(modCheck.ok, true);
  assert.deepEqual(modCheck.value, { outcome: "success", dice: "66", target: 70 });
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

test("CLI /roll and /check commands roll dice, start checks, reject bad input, and undo cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-c3-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    [
      "cli/play.ts",
      "--packs",
      join(dir, "packs"),
      "--games",
      join(dir, "games.db"),
      "--models",
      join(dir, "models.json"),
      "--demo",
      "--new",
      "--world",
      mistHarbourFolder,
      "--language",
      "en",
    ],
    {
      cwd: resolve(import.meta.dirname, ".."),
      input: "1\n1\nAsh\n/roll 2d6+1 Climb\n/roll bad\n/check hard Force the rusty lock\n/undo\n/quit\n",
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[Roll: Climb\]/);
  assert.match(result.stdout, /Invalid dice notation: bad/);
  assert.match(result.stdout, /\[Check: Force the rusty lock\]/);
  assert.match(result.stdout, /\[Check log \(2\)\]/);
  assert.match(result.stdout, /Back to before your last action/);
});
