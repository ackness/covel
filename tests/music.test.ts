import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, type Json } from "#kernel";
import { loadPlugins } from "../cli/plugins.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

async function setup(
  settings: Record<string, Record<string, Json>>,
  plugins = ["official.narrator", "official.scene", "official.time", "official.music"],
  db = ":memory:",
  stores?: { close(): void }[],
) {
  const sq = storageSqlite(db);
  stores?.push(sq);
  const kernel = createKernel({ plugins: [sq, modelDemo(), ...gamePlugins], texts: officialTexts });
  const game = await kernel.create({ id: "bgm", main: "official.narrator", plugins, settings });
  await game.resume();
  const soundOf = async (g = game) => (await g.views()).find((v) => v.plugin === "official.music" && v.block.type === "sound")?.block;
  return { kernel, game, soundOf };
}

test("music matches most specific place+mood+time track and updates live on scene and time changes", async () => {
  const { game, soundOf } = await setup({
    "official.time": { clock: { parts: ["Morning", "Night"], start: 0 } },
    "official.scene": {
      places: [
        { id: "harbor", name: "Mist Harbor", mood: "calm" },
        { id: "tavern", name: "Crooked Antler", mood: "warm" },
      ],
      start: { place: "harbor" },
    },
    "official.music": {
      tracks: [
        { id: "fallback", asset: "port/default.ogg" },
        { id: "night-only", time: "Night", asset: "port/night.ogg" },
        { id: "tense-only", mood: "tense", asset: "port/tense.ogg" },
        { id: "harbor-any", place: "harbor", asset: "port/harbor.ogg" },
        { id: "harbor-tense", place: "harbor", mood: "tense", asset: "port/harbor-tense.ogg" },
        { id: "harbor-tense-night", place: "harbor", mood: "tense", time: "Night", asset: "port/storm.ogg" },
        { id: "tavern-warm", place: "Crooked Antler", mood: "warm", asset: "asset-abcd1234" },
      ],
    },
  });

  // Start: harbor + calm + Morning -> matches harbor-any (score 4 > fallback 0).
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/harbor.ogg", loop: true });

  // Move to harbor with mood tense (still Morning) -> matches harbor-tense (score 6).
  assert.ok((await game.call("scene@1/move", { place: "harbor", mood: "tense" })).ok);
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/harbor-tense.ogg", loop: true });

  // Advance player turn -> official.time steps Morning -> Night -> matches harbor-tense-night (score 7).
  assert.ok((await game.call("main@1/respond", { text: "Watch the tide." })).ok);
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/storm.ogg", loop: true });

  // Move to tavern (matched by placeName + default mood warm) -> matches asset-abcd1234.
  assert.ok((await game.call("scene@1/move", { place: "tavern" })).ok);
  assert.deepEqual(await soundOf(), { type: "sound", asset: "asset-abcd1234", loop: true });
});

test("music falls back to values@1 without official.scene, stays quiet when unmatched, and rejects unsafe assets", async () => {
  // Without official.scene, matches timeOfDay from official.time via values@1!
  const { game, soundOf } = await setup(
    {
      "official.time": { clock: { parts: ["Dawn", "Dusk"], start: 0 } },
      "official.music": { tracks: [{ time: "Dusk", asset: "demo/dusk.wav" }] },
    },
    ["official.narrator", "official.time", "official.music"],
  );
  assert.equal(await soundOf(), undefined);
  assert.ok((await game.call("main@1/respond", { text: "Wait till evening." })).ok);
  assert.deepEqual(await soundOf(), { type: "sound", asset: "demo/dusk.wav", loop: true });

  // Rejects external URLs and traversal paths at creation.
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...gamePlugins], texts: officialTexts });
  for (const bad of ["https://evil.example/a.mp3", "../secret.wav", "port/script.js", "port/a/b.ogg"]) {
    await assert.rejects(
      kernel.create({
        id: "bad",
        main: "official.narrator",
        plugins: ["official.narrator", "official.music"],
        settings: { "official.music": { tracks: [{ asset: bad }] } },
      }),
      { code: "invalid_input" },
    );
  }
});

test("music survives undo, branches, restart, download/restore, and plugin off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-music-"));
  const stores: { close(): void }[] = [];
  try {
    const db = join(dir, "games.db");
    const { kernel, game, soundOf } = await setup(
      {
        "official.scene": { places: [{ id: "dock", name: "Dock", mood: "calm" }, { id: "vault", name: "Vault", mood: "eerie" }], start: { place: "dock" } },
        "official.music": {
          tracks: [
            { place: "dock", asset: "w/dock.ogg" },
            { place: "vault", asset: "w/vault.ogg" },
          ],
        },
      },
      ["official.narrator", "official.scene", "official.music"],
      db,
      stores,
    );
    assert.deepEqual(await soundOf(), { type: "sound", asset: "w/dock.ogg", loop: true });

    assert.ok((await game.call("scene@1/move", { place: "vault" })).ok);
    const atVault = game.steps().at(-1)!.seq;
    assert.deepEqual(await soundOf(), { type: "sound", asset: "w/vault.ogg", loop: true });

    // Undo returns to dock track; goto returns to vault track.
    assert.ok((await game.call("kernel@1/undo", null)).ok);
    assert.deepEqual(await soundOf(), { type: "sound", asset: "w/dock.ogg", loop: true });
    assert.ok((await game.call("kernel@1/goto", { step: atVault })).ok);
    assert.deepEqual(await soundOf(), { type: "sound", asset: "w/vault.ogg", loop: true });

    // Restart & download/restore preserve vault track.
    const saved = await kernel.save("bgm");
    const sq2 = storageSqlite(db);
    stores.push(sq2);
    const k2 = createKernel({ plugins: [sq2, modelDemo(), ...gamePlugins], texts: officialTexts });
    assert.deepEqual(await soundOf(await k2.open("bgm")), { type: "sound", asset: "w/vault.ogg", loop: true });
    assert.deepEqual(await soundOf(await k2.restore("bgm-copy", saved)), { type: "sound", asset: "w/vault.ogg", loop: true });

    // Growing tracks mid-game via kernel@1/change works and reverts cleanly on undo.
    assert.ok((await game.call("kernel@1/change", {
      add: { "official.music": { tracks: [{ id: "vault-eerie", place: "vault", mood: "eerie", asset: "w/vault-eerie.ogg" }] } },
    })).ok);
    assert.deepEqual(await soundOf(), { type: "sound", asset: "w/vault-eerie.ogg", loop: true });
    assert.ok((await game.call("kernel@1/undo", null)).ok);
    assert.deepEqual(await soundOf(), { type: "sound", asset: "w/vault.ogg", loop: true });

    // Disabling official.music stops emitting sound views cleanly.
    assert.ok((await game.call("kernel@1/change", { off: ["official.music"] })).ok);
    assert.equal(await soundOf(), undefined);
  } finally {
    for (const s of stores) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
