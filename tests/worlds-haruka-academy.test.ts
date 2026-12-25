import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Game } from "#kernel";
import { checkPack } from "../cli/check.ts";
import { findPacks, worldsFolder } from "../cli/packs.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import type { SceneState } from "../contracts/scene.ts";
import { cleanup } from "./cleanup.ts";

const HARUKA_DIR = join(worldsFolder, "haruka-academy");
const IMAGE_EXT = /\.(webp|png|jpe?g|gif|avif)$/i;
const V1_LEFTOVERS = new Set(["world.yaml", "world.yml", "WORLD.md", "WORLD.en-US.md", "manifest.json"]);

async function readScene(game: Game): Promise<SceneState> {
  const res = await game.call("scene@1/current", null);
  assert.ok(res.ok);
  return res.value as SceneState;
}

test("Haruka Academy passes bilingual checkPack, has zero V1 leftovers, and references 100% of disk images", async () => {
  const packs = findPacks();
  assert.equal(packs.errors.size, 0);

  const { games, problems } = await checkPack(packs, HARUKA_DIR);
  assert.deepEqual(problems, []);
  assert.deepEqual(games.map((g) => g.id), ["haruka-academy-en", "haruka-academy-zh"]);

  const files = await readdir(HARUKA_DIR);
  for (const file of files) assert.equal(V1_LEFTOVERS.has(file), false, `unexpected V1 leftover: ${file}`);

  const diskImages = files.filter((file) => IMAGE_EXT.test(file)).sort();
  assert.equal(diskImages.length, 27, "expected cover + 11 backdrops + 15 portraits/expressions");

  const manifest = JSON.parse(await readFile(join(HARUKA_DIR, "world.json"), "utf8")) as { cover?: string; main?: string };
  assert.equal(manifest.main, "official.narrator-dialogue");

  const referenced = new Set<string>();
  if (manifest.cover) referenced.add(manifest.cover);
  for (const language of ["en", "zh"] as const) {
    const { start } = await loadWorld(HARUKA_DIR, language);
    for (const [, name] of JSON.stringify(start.settings).matchAll(/"image":"haruka-academy\/([^"]+)"/g)) {
      referenced.add(name!);
    }
  }
  const unused = diskImages.filter((file) => !referenced.has(file));
  assert.deepEqual(unused, [], `unreferenced images on disk: ${unused.join(", ")}`);
  for (const ref of referenced) assert.ok(diskImages.includes(ref), `missing referenced image: ${ref}`);
});

test("Haruka Academy plays to Festival Day with demo model in en and zh, flipping day/night backdrops, affinity, hidden choice, undo, restart and restore", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-haruka-"));
  clean.dir(dir);

  const cases = [
    {
      language: "en" as const,
      morning: "Morning",
      dusk: "Dusk",
      preserved: "Preserved",
      firstStage: "First Week: Opening Notice",
      endingStage: "Festival Day",
      mention: "Talk to Mio Kamishiro and Rin Asakura about Spring Mint and Class 2-B.",
      expectedLore: ["kamishiro-mio", "asakura-rin", "item-spring-mint", "place-classroom-2b"],
      affinityLevel: "Familiar",
      hiddenChoiceId: "read-mio-tucked-draft",
    },
    {
      language: "zh" as const,
      morning: "\u65e9\u8bfb",
      dusk: "\u9ec4\u660f",
      preserved: "\u6210\u529f\u4fdd\u7559",
      firstStage: "\u7b2c\u4e00\u5468\uff1a\u7b79\u5907\u542f\u52a8",
      endingStage: "\u6b63\u5f0f\u5f00\u796d",
      mention: "\u548c\u795e\u4ee3\u6faa\u3001\u671d\u4ed3\u51db\u5728\u4e8c\u5e74 B \u7ec4\u804a\u8d77\u300a\u6625\u98ce\u8584\u8377\u300b\u3002",
      expectedLore: ["kamishiro-mio", "asakura-rin", "item-spring-mint", "place-classroom-2b"],
      affinityLevel: "\u719f\u7edc",
      hiddenChoiceId: "read-mio-tucked-draft",
    },
  ];

  for (const tc of cases) {
    const db = join(dir, `haruka-${tc.language}.db`);
    const prog = await createProgram({ games: db });
    clean.add(() => prog.close());
    const { kernel } = prog;
    const { start } = await loadWorld(HARUKA_DIR, tc.language);
    const game = await kernel.create({ id: `haruka-${tc.language}`, ...start });
    assert.ok((await game.resume())?.ok);

    // 1. Initial scene: Class 2-B daytime backdrop, Mio & Rin present, localized Morning period.
    const initialScene = await game.call("scene@1/current", null);
    assert.ok(initialScene.ok);
    const scene0 = initialScene.value as SceneState;
    assert.equal(scene0.place, "classroom-2b");
    assert.equal(scene0.timeOfDay, tc.morning);
    assert.equal(scene0.backdrop, "haruka-academy/classroom-2b-day.webp");
    assert.deepEqual(scene0.present.map((p) => p.id), ["kamishiro-mio", "asakura-rin"]);

    // 2. Initial relations & quests (hidden Akane->Literature Club edge stays secret).
    const rels = await game.call("relations@1/list", null);
    assert.ok(rels.ok);
    const graph = rels.value as { nodes: { id: string }[]; edges: { from: string; to: string }[] };
    assert.equal(graph.nodes.length, 13);
    assert.equal(graph.edges.length, 10);
    assert.equal(graph.edges.some((e) => e.from === "toujou-akane" && e.to === "literature-club"), false);

    const openQuests = await game.call("plot@1/search", { status: "open", giver: "", query: "" });
    assert.ok(openQuests.ok);
    assert.equal((openQuests.value as unknown[]).length, 4);

    const renderedStart = (await game.views()).map((v) => JSON.stringify(game.render(v, tc.language))).join("\n");
    assert.ok(renderedStart.includes(tc.firstStage), `${tc.language}: missing initial stage`);

    // 3. Advance 4 demo turns (Morning -> Lunch -> After School -> Club Hours -> Dusk):
    //    auto-flips official.scene backdrop from day to night AND discovers mentioned Almanac entries.
    assert.ok((await game.call("main@1/respond", { text: tc.mention })).ok);
    for (let i = 0; i < 3; i++) assert.ok((await game.call("main@1/respond", { text: `Prepare step ${i + 1}` })).ok);

    const duskScene = await game.call("scene@1/current", null);
    assert.ok(duskScene.ok);
    const sceneDusk = duskScene.value as SceneState;
    assert.equal(sceneDusk.timeOfDay, tc.dusk);
    assert.equal(sceneDusk.backdrop, "haruka-academy/classroom-2b-night.webp");

    const loreResult = await game.call("lore@1/search", {});
    assert.ok(loreResult.ok);
    const knownLoreIds = (loreResult.value as { entries: { id: string }[] }).entries.map((e) => e.id);
    for (const id of tc.expectedLore) assert.ok(knownLoreIds.includes(id), `${tc.language}: missing lore ${id}`);
    assert.equal(knownLoreIds.includes("legend-founding-issue"), false, "hidden lore must not leak");

    // 4. Moving scenes at Dusk picks night backdrops on day/night places and default art on Literature Clubroom.
    assert.ok((await game.call("scene@1/move", { place: "sakurazaka-seawall", present: ["kamishiro-mio", "shiraishi-yuma"] })).ok);
    const seawall = await readScene(game);
    assert.equal(seawall.backdrop, "haruka-academy/sakurazaka-seawall-night.webp");
    assert.deepEqual(seawall.present.map((p) => p.id), ["kamishiro-mio", "shiraishi-yuma"]);

    assert.ok((await game.call("scene@1/move", { place: "literature-clubroom", present: ["kamishiro-mio"] })).ok);
    const clubroom = await readScene(game);
    assert.equal(clubroom.backdrop, "haruka-academy/literature-clubroom.webp");

    // 5. Affinity threshold (15) triggers level-up notice & unlocks hidden choice read-mio-tucked-draft.
    const raiseMio = await game.call("sheet@1/set", { id: "kamishiro-mio", value: 15 });
    assert.ok(raiseMio.ok);
    const lastShows = game.steps().at(-1)!.shows.map((s) => JSON.stringify(game.render(s, tc.language))).join("\n");
    assert.ok(lastShows.includes(tc.affinityLevel), `${tc.language}: expected level ${tc.affinityLevel}`);

    const viewsAfterRaise = await game.views();
    const hiddenOption = viewsAfterRaise
      .flatMap((v) => (v.block.type === "choices" ? v.block.options : []))
      .find((o) => o.call === "plot@1/choose" && (o.input as { id?: string }).id === tc.hiddenChoiceId);
    assert.ok(hiddenOption, `${tc.language}: hidden choice ${tc.hiddenChoiceId} should unlock`);

    assert.ok((await game.call("plot@1/choose", { id: tc.hiddenChoiceId })).ok);

    // 6. Preserve the Literature Clubroom -> completes q-lit-preserve and raises readiness & Mio affinity.
    assert.ok((await game.call("sheet@1/set", { id: "club_review", value: tc.preserved })).ok);
    const preservedViews = (await game.views()).map((v) => JSON.stringify(game.render(v, tc.language))).join("\n");
    assert.ok(preservedViews.includes(tc.preserved), `${tc.language}: club_review should be ${tc.preserved}`);

    // 7. Undo reverts club_review preservation cleanly (card value reverts; form select still lists all stage choices), then re-apply it.
    assert.ok((await game.call("kernel@1/undo", null)).ok);
    const revertedCards = (await game.views()).filter((v) => v.block.type === "card").map((v) => JSON.stringify(game.render(v, tc.language))).join("\n");
    assert.equal(revertedCards.includes(tc.preserved), false, `${tc.language}: undo should revert club_review`);
    assert.ok((await game.call("sheet@1/set", { id: "club_review", value: tc.preserved })).ok);

    // 8. Play forward through the remaining 20 days with demo model to reach the Festival Day ending stage.
    //    4 turns already elapsed (4/6 of Day 1); 116 more player turns reach elapsed = 120 (days = 20, April 28).
    for (let turn = 0; turn < 116; turn++) {
      const res = await game.call("main@1/respond", { text: `Festival prep ${turn + 1}` });
      assert.ok(res.ok);
    }

    const endingViews = (await game.views()).map((v) => JSON.stringify(game.render(v, tc.language))).join("\n");
    assert.ok(endingViews.includes(tc.endingStage), `${tc.language}: expected ending stage ${tc.endingStage}`);

    // 9. Restart (reopen from SQLite) and Save/Restore into a fresh kernel preserve Festival Day + scene.
    const saved = await kernel.save(`haruka-${tc.language}`);
    const reopenedProg = await createProgram({ games: db });
    clean.add(() => reopenedProg.close());
    const reopened = await reopenedProg.kernel.open(`haruka-${tc.language}`);
    const reopenedViews = (await reopened.views()).map((v) => JSON.stringify(reopened.render(v, tc.language))).join("\n");
    assert.ok(reopenedViews.includes(tc.endingStage), `${tc.language}: reopened game keeps ending stage`);
    assert.equal((await readScene(reopened)).place, "literature-clubroom");

    const fresh = await createProgram({ games: ":memory:" });
    clean.add(() => fresh.close());
    const restored = await fresh.kernel.restore(`restored-${tc.language}`, saved);
    const restoredViews = (await restored.views()).map((v) => JSON.stringify(restored.render(v, tc.language))).join("\n");
    assert.ok(restoredViews.includes(tc.endingStage), `${tc.language}: restored game keeps ending stage`);
    assert.equal((await readScene(restored)).place, "literature-clubroom");
  }
});
