import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyGameplaySelection, describeGameplayPacks, loadGameplayPacks } from "../cli/gameplay.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { createProgram, loadWorld, restore, save } from "../cli/program.ts";
import { readTexts } from "../cli/texts.ts";
import type { Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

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
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-g1-"));
  clean.dir(dir);
  const packsDir = join(dir, "packs");
  const untrustedDir = join(packsDir, "rogue");
  await mkdir(untrustedDir, { recursive: true });
  await writeFile(join(untrustedDir, "plugin.json"), JSON.stringify({
    id: "ann.rogue", title: { en: "Rogue" }, summary: { en: "Untrusted" },
  }));
  await writeFile(join(untrustedDir, "index.ts"), 'import { definePlugin } from "#kernel"; export default definePlugin({ id: "ann.rogue" });');

  const prog1 = await createProgram({ games: join(dir, "games.db"), packs: packsDir, models: join(dir, "none.json") });
  clean.add(() => prog1.close());
  const { kernel, packs } = prog1;
  const { start: mistport } = await loadWorld(join(worldsFolder, "mistport"), "en", [], packs);

  // Empty selection leaves legal world default untouched, still validates base slot exclusions, and filters conflicting extension slots.
  assert.equal(applyGameplaySelection(mistport, packs, {}), mistport);
  assert.throws(
    () => applyGameplaySelection({ ...mistport, plugins: [...mistport.plugins, "official.narrator-gm"] }, packs, {}),
    { code: "invalid_input", message: /one narrator/ },
  );
  const extNarratorConflict = applyGameplaySelection(
    { ...mistport, with: [{ on: ["official.narrator-gm", "official.journal"], add: { "official.narrator-gm": { cast: [] } } }] },
    packs,
    {},
  );
  assert.deepEqual(extNarratorConflict.with[0]!.on, ["official.journal"]);
  assert.equal("official.narrator-gm" in extNarratorConflict.with[0]!.add, false);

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
  clean.add(() => prog2.close());
  const reopened = await prog2.kernel.open("rpg-game");
  assert.ok(reopened.plugins().some((p) => p.id === "official.combat-dnd" && p.on));
  const restored = await restore(prog2.kernel, prog2.packs, saved);
  assert.ok(restored.plugins().some((p) => p.id === "official.combat-dnd" && p.on));

  // Main-only override replaces the exclusive narrator slot without needing explicit plugins[].
  const swapped = applyGameplaySelection(mistport, packs, { main: "official.narrator-dialogue" });
  assert.equal(swapped.main, "official.narrator-dialogue");
  assert.ok(swapped.plugins.includes("official.narrator-dialogue"));
  assert.equal(swapped.plugins.includes("official.narrator"), false);

  // Extension additions for disabled plugins or conflicting combat slots are filtered cleanly.
  const withExt = {
    ...mistport,
    with: [{ on: ["official.combat"], add: { "official.lore": { entries: [{ id: "e1", name: "E", text: "T" }] } } }],
  };
  const extStory = applyGameplaySelection(withExt, packs, { gameplay: "story" });
  assert.equal("official.lore" in extStory.with[0]!.add, false);
  const extRpg = applyGameplaySelection(withExt, packs, { gameplay: "tabletop-rpg" });
  assert.deepEqual(extRpg.with[0]!.on, []);

  // Mutual exclusions: two narrators or two combat plugins refused cleanly.
  assert.throws(() => applyGameplaySelection(mistport, packs, { plugins: [] }), { code: "invalid_input" });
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
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-g1-cli-"));
  clean.dir(dir);
  const db = join(dir, "games.db");

  const ok = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", db, "--world", "mistport", "--game", "g-rpg", "--language", "en", "--gameplay", "tabletop-rpg", "--without", "official.guide"],
    { input: "/roll 1d20\n/undo\n/quit\n", encoding: "utf8" },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /\[Roll 1d20\]/);

  const prog = await createProgram({ games: db, models: join(dir, "none.json") });
  clean.add(() => prog.close());
  const game = await prog.kernel.open("g-rpg");
  assert.ok(game.plugins().some((p) => p.id === "official.combat-dnd" && p.on));
  assert.ok(game.plugins().some((p) => p.id === "official.checks" && p.on));
  assert.equal(game.plugins().some((p) => p.id === "official.guide" && p.on), false);

  // Conflicting CLI plugins fail cleanly before creating a game.
  const bad = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", db, "--world", "mistport", "--game", "g-bad", "--plugins", "official.narrator,official.combat,official.combat-dnd"],
    { input: "/quit\n", encoding: "utf8" },
  );
  assert.notEqual(bad.status, 0);
});

test("Web /start exposes gameplayPacks and plugin slots, and POST /games validates pre-start overrides", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-g1-web-"));
  clean.dir(dir);
  const packsDir = join(dir, "packs");
  const untrustedDir = join(packsDir, "rogue");
  await mkdir(untrustedDir, { recursive: true });
  await writeFile(join(untrustedDir, "plugin.json"), JSON.stringify({
    id: "ann.rogue", title: { en: "Rogue" }, summary: { en: "Untrusted" },
  }));
  await writeFile(join(untrustedDir, "index.ts"), 'import { definePlugin } from "#kernel"; export default definePlugin({ id: "ann.rogue" });');

  const prog = await createProgram({ games: join(dir, "games.db"), packs: packsDir, models: join(dir, "none.json") });
  clean.add(() => prog.close());
  const server = createWeb({ ...prog, hasModel: false }).listen(0, "127.0.0.1");
  await once(server, "listening");
  clean.add(() => closeHttp(server));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;

  const start = (await (await fetch(`${base}/start?language=en`)).json()) as Start;
  assert.equal(start.gameplayPacks.length, 4);
  assert.equal(start.plugins.find((p) => p.id === "official.narrator")?.slot, "main");
  assert.equal(start.plugins.find((p) => p.id === "official.combat-dnd")?.slot, "combat");
  assert.ok(start.worlds.every((w) => typeof w.main === "string" && Array.isArray(w.plugins) && w.plugins.length > 0));

  // Starting with a gameplay pack or custom plugin list succeeds.
  const postJson = (body: unknown) =>
    fetch(`${base}/games`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const vnRes = await postJson({ world: "mistport", language: "en", gameplay: "visual-novel" });
  assert.equal(vnRes.status, 200);
  const { id: vnId } = (await vnRes.json()) as { id: string };
  const vnGame = await prog.kernel.open(vnId);
  assert.ok(vnGame.plugins().some((p) => p.id === "official.narrator-dialogue" && p.on));
  assert.ok(vnGame.plugins().some((p) => p.id === "official.scene" && p.on));

  // Conflicting slots, empty plugin lists and untrusted plugins are rejected server-side.
  assert.equal((await postJson({ world: "mistport", language: "en", plugins: [] })).status, 400);
  assert.equal((await postJson({ world: "mistport", language: "en", plugins: ["official.narrator", "official.narrator-dialogue"] })).status, 400);
  assert.equal((await postJson({ world: "mistport", language: "en", plugins: ["official.narrator", "official.combat", "official.combat-dnd"] })).status, 400);
  assert.equal((await postJson({ world: "mistport", language: "en", plugins: ["official.narrator", "ann.rogue"] })).status, 403);

  // R2 #6: Default uncustomized start preserves non-slot invalid extension `add` entries so kernel rejects with invalid_input!
  const defaultBadExt = applyGameplaySelection(
    {
      main: "official.narrator",
      plugins: ["official.narrator"],
      language: "en",
      settings: { "official.narrator": { world: "Pier." } },
      with: [{ on: [], add: { "official.lore": { entries: [{ id: "x", name: "X", text: "X." }] } } }],
      origin: { world: "plain", extensions: ["bad-ext"] },
    },
    prog.packs,
    {},
  );
  assert.ok("official.lore" in defaultBadExt.with[0]!.add, "non-slot invalid extension add must not be silently stripped on default start");
  await assert.rejects(prog.kernel.create({ id: "bad-ext-game", ...defaultBadExt }), { code: "invalid_input" });
});
