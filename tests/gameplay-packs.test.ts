import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyGameplaySelection, describeGameplayPacks, loadGameplayPacks } from "../cli/gameplay.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { createProgram, loadWorld, restore, save } from "../cli/program.ts";
import { readTexts } from "../cli/texts.ts";

const cliTexts = readTexts(join(import.meta.dirname, "../cli/texts"));

test("built-in gameplay packs validate cleanly and localize in en, zh and ja", () => {
  const packs = findPacks();
  const list = loadGameplayPacks(packs);
  assert.deepEqual(list.map((p) => p.id), ["story", "tabletop-rpg", "visual-novel", "chronicle"]);
  for (const lang of ["en", "zh", "ja"]) {
    const described = describeGameplayPacks(packs, cliTexts, lang);
    assert.equal(described.length, list.length);
    for (const item of described) {
      assert.ok(item.title && !item.title.startsWith("gameplay_"));
      assert.ok(item.summary && !item.summary.startsWith("gameplay_"));
    }
  }
});

test("applyGameplaySelection enforces mutual exclusions, refuses untrusted plugins, carries world prompt across narrators, and strips disabled settings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-g1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packsDir = join(dir, "packs");
  const untrustedDir = join(packsDir, "rogue");
  await mkdir(untrustedDir, { recursive: true });
  await writeFile(join(untrustedDir, "plugin.json"), JSON.stringify({
    id: "ann.rogue", title: { en: "Rogue" }, summary: { en: "Untrusted" },
  }));
  await writeFile(join(untrustedDir, "index.ts"), 'import { definePlugin } from "#kernel"; export default definePlugin({ id: "ann.rogue" });');

  const { kernel, packs } = await createProgram({ games: join(dir, "games.db"), packs: packsDir, models: join(dir, "none.json") });
  const { start: mistport } = await loadWorld(join(worldsFolder, "mistport"), "en", [], packs);

  // Empty selection leaves world default 100% untouched.
  assert.equal(applyGameplaySelection(mistport, packs, {}), mistport);

  // Switching to visual-novel swaps to official.narrator-dialogue, carries over world prompt, drops character first & unused settings.
  const vn = applyGameplaySelection(mistport, packs, { gameplay: "visual-novel" });
  assert.equal(vn.main, "official.narrator-dialogue");
  assert.equal(vn.first, undefined);
  assert.equal(typeof vn.settings["official.narrator-dialogue"]?.world, "string");
  assert.equal("official.narrator" in vn.settings, false);
  assert.equal("official.items" in vn.settings, false);
  const gVn = await kernel.create({ id: "vn-game", ...vn });
  await gVn.resume();
  assert.ok(gVn.plugins().some((p) => p.id === "official.narrator-dialogue" && p.on));
  assert.ok(gVn.plugins().some((p) => p.id === "official.scene" && p.on));

  // Switching to tabletop-rpg activates combat-dnd + checks + items and survives undo, restart, and save/restore!
  const rpg = applyGameplaySelection(mistport, packs, { gameplay: "tabletop-rpg" });
  const gRpg = await kernel.create({ id: "rpg-game", ...rpg });
  await gRpg.resume();
  assert.ok(gRpg.plugins().some((p) => p.id === "official.combat-dnd" && p.on));
  assert.equal(gRpg.plugins().some((p) => p.id === "official.combat" && p.on), false);
  assert.ok((await gRpg.call("main@1/respond", { text: "Check my pack" })).ok);
  assert.ok((await gRpg.call("kernel@1/undo", null)).ok);
  const saved = await save(kernel, "rpg-game");
  const prog2 = await createProgram({ games: join(dir, "games.db"), packs: packsDir, models: join(dir, "none.json") });
  const reopened = await prog2.kernel.open("rpg-game");
  assert.ok(reopened.plugins().some((p) => p.id === "official.combat-dnd" && p.on));
  const restored = await restore(prog2.kernel, prog2.packs, saved);
  assert.ok(restored.plugins().some((p) => p.id === "official.combat-dnd" && p.on));

  // Mutual exclusions: two narrators or two combat plugins refused cleanly.
  assert.throws(
    () => applyGameplaySelection(mistport, packs, { plugins: ["official.narrator", "official.narrator-dialogue"] }),
    { code: "invalid_input", message: /one narrator/ },
  );
  assert.throws(
    () => applyGameplaySelection(mistport, packs, { plugins: ["official.narrator", "official.combat", "official.combat-dnd"] }),
    { code: "invalid_input", message: /one combat/ },
  );
  // Cannot remove main plugin or select unknown gameplay pack or untrusted external plugin.
  assert.throws(
    () => applyGameplaySelection(mistport, packs, { without: ["official.narrator"] }),
    { code: "invalid_input" },
  );
  assert.throws(
    () => applyGameplaySelection(mistport, packs, { gameplay: "nonexistent" }),
    { code: "not_found" },
  );
  assert.throws(
    () => applyGameplaySelection(mistport, packs, { plugins: ["official.narrator", "ann.rogue"] }),
    { code: "not_allowed" },
  );
});

test("CLI --gameplay, --plugins and --without start customized games cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-g1-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, "games.db");

  const ok = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", db, "--world", "mist-harbour", "--game", "g-rpg", "--language", "en", "--gameplay", "tabletop-rpg", "--without", "official.guide"],
    { input: "/roll 1d20\n/undo\n/quit\n", encoding: "utf8" },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /\[Roll 1d20\]/);

  const prog = await createProgram({ games: db, models: join(dir, "none.json") });
  const game = await prog.kernel.open("g-rpg");
  assert.ok(game.plugins().some((p) => p.id === "official.combat-dnd" && p.on));
  assert.ok(game.plugins().some((p) => p.id === "official.checks" && p.on));
  assert.equal(game.plugins().some((p) => p.id === "official.guide" && p.on), false);

  // Conflicting CLI plugins fail cleanly before creating a game.
  const bad = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", db, "--world", "mist-harbour", "--game", "g-bad", "--plugins", "official.narrator,official.combat,official.combat-dnd"],
    { input: "/quit\n", encoding: "utf8" },
  );
  assert.notEqual(bad.status, 0);
});
