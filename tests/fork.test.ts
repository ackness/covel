import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, main, type Game, type Json, type Step } from "#kernel";
import { model } from "#contracts/model";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { forkGame, loadWorld, missingAssets, originSchema, restore, rollbackForkedGame, save } from "../cli/program.ts";
import { assetsPlugin, createAssetStore } from "../plugins/assets/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { ForkGameResponse, Start } from "../web/messages.ts";
import { branchesOf } from "../web/server.ts";
import { syncBrowserGames, type BrowserSaveRecord } from "../web/shared/browser-saves.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { makeWav, startWeb, tempDir, TINY_PNG } from "./http-harness.ts";

const TINY_WAV = makeWav(1, 8000);
const packs = findPacks();
const { plugins: officialPlugins, texts: officialTexts } = await loadPlugins(packs);

async function makeGame(kernel: ReturnType<typeof createKernel>, id = "g1", extraPlugins: string[] = []): Promise<Game> {
  const { start } = await loadWorld(packs.worlds.get("mistport")!.folder, "en", [], packs);
  const plugins = [...new Set([...start.plugins.filter((p) => p !== "official.character"), ...extraPlugins])];
  const settings = Object.fromEntries(Object.entries(start.settings ?? {}).filter(([p]) => plugins.includes(p)));
  const game = await kernel.create({ id, ...start, first: undefined, plugins, settings });
  await game.resume();
  return game;
}

async function callOk(game: Game, name: string, input: Json = null): Promise<unknown> {
  const res = await game.call(name, input);
  assert.deepEqual(res.ok ? null : res.error, null);
  return res.ok ? res.value : undefined;
}

const storyTexts = (game: Game) =>
  game.steps().flatMap((s) => s.shows.map((shown) => game.render(shown, "en"))).map((b) => (b.type === "text" ? b.text : b.type));

function cookiePair(response: Response): string {
  const raw = response.headers.get("set-cookie");
  assert.ok(raw, "expected Set-Cookie header");
  return raw.split(";")[0]!;
}

async function setupWeb(t: TestContext, options: { password?: string; withAssets?: boolean } = {}) {
  const clean = cleanup(t);
  const sq = storageSqlite(":memory:");
  clean.add(() => sq.close());
  const assets = options.withAssets ? createAssetStore(":memory:") : undefined;
  const kernel = createKernel({
    plugins: [sq, ...(assets ? [assetsPlugin(assets)] : []), modelDemo(), ...officialPlugins],
    texts: officialTexts,
    random: () => 0.5,
  });
  const web = await startWeb(clean, { kernel, assets, hasModel: false, packs, password: options.password });
  const postRaw = (path: string, body: Json, headers: Record<string, string> = {}) =>
    fetch(web.base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { base: web.base, kernel, assets, postRaw };
}

test("forkGame line and all modes prune/preserve branches, renumber cleanly, stay independent, and validate arguments", async (t) => {
  const sq = storageSqlite(":memory:");
  cleanup(t).add(() => sq.close());
  const kernel = createKernel({ plugins: [sq, modelDemo(), ...officialPlugins], texts: officialTexts, random: () => 0.5 });
  const orig = await makeGame(kernel, "orig");
  await kernel.rename(orig.id, "Harbor Prime");

  await callOk(orig, "main@1/respond", { text: "Inspect the lighthouse" });
  const branchASeq = orig.allSteps().at(-1)!.seq;
  const branchAViews = await orig.views();
  const branchATexts = storyTexts(orig);

  await callOk(orig, "kernel@1/undo", null);
  await callOk(orig, "main@1/respond", { text: "Walk to the tavern" });
  const headSeq = orig.allSteps().at(-1)!.seq;
  const headViews = await orig.views();
  const headTexts = storyTexts(orig);
  const origRequests = new Set(orig.allSteps().map((s) => s.call.request).filter(Boolean));
  assert.equal(branchesOf(orig.allSteps()).length, 2);

  // Line mode at head: prunes Branch A & undo, renumbers, mints fresh UUIDs, preserves title/views/lineage.
  const forked = await forkGame(kernel, packs, orig.id);
  assert.notEqual(forked.id, orig.id);
  assert.equal(forked.world, "mistport");
  assert.equal(forked.title, "Harbor Prime");
  assert.deepEqual(forked.forkedFrom, { game: orig.id, step: headSeq });
  const forkSteps = forked.game.allSteps();
  assert.ok(forkSteps.length < orig.allSteps().length);
  assert.equal(branchesOf(forkSteps).length, 1);
  for (let i = 0; i < forkSteps.length; i++) {
    assert.equal(forkSteps[i]!.seq, i);
    assert.equal(forkSteps[i]!.parent, i === 0 ? null : i - 1);
    assert.ok(forkSteps[i]!.call.request && !origRequests.has(forkSteps[i]!.call.request));
    assert.ok(forkSteps[i]!.call.name !== "kernel@1/undo" && forkSteps[i]!.call.name !== "kernel@1/goto");
  }
  assert.deepEqual(originSchema.parse(forkSteps[0]!.call.input).forkedFrom, { game: orig.id, step: headSeq });
  assert.deepEqual(storyTexts(forked.game), headTexts);
  assert.deepEqual(await forked.game.views(), headViews);
  assert.equal((await kernel.list()).find((g) => g.game === forked.id)?.title, "Harbor Prime");

  // Line mode at earlier Branch A & independence.
  const forkA = await forkGame(kernel, packs, orig.id, { step: branchASeq });
  assert.deepEqual(forkA.forkedFrom, { game: orig.id, step: branchASeq });
  assert.deepEqual(storyTexts(forkA.game), branchATexts);
  assert.deepEqual(await forkA.game.views(), branchAViews);
  assert.ok(!JSON.stringify(forkA.game.allSteps()).includes("Walk to the tavern"));
  await callOk(forked.game, "main@1/respond", { text: "Order cider in the fork" });
  assert.ok(JSON.stringify(forked.game.allSteps()).includes("Order cider in the fork") && !JSON.stringify(orig.allSteps()).includes("Order cider in the fork"));

  // All mode at head & at earlier Branch A preserves both branches and activates target.
  const fullHead = await forkGame(kernel, packs, orig.id, { mode: "all" });
  assert.equal(fullHead.game.allSteps().length, orig.allSteps().length);
  assert.equal(branchesOf(fullHead.game.allSteps()).length, 2);
  const fullEarlier = await forkGame(kernel, packs, orig.id, { mode: "all", step: branchASeq });
  assert.equal(fullEarlier.game.allSteps().length, orig.allSteps().length + 1);
  assert.equal(branchesOf(fullEarlier.game.allSteps()).length, 2);
  assert.equal(branchesOf(fullEarlier.game.allSteps())[0]!.seq, branchASeq);
  assert.deepEqual(storyTexts(fullEarlier.game), branchATexts);
  assert.ok(JSON.stringify(fullEarlier.game.allSteps()).includes("Walk to the tavern"));

  // Validation errors.
  await assert.rejects(() => forkGame(kernel, packs, "missing-game"), /No game/);
  for (const step of [-1, orig.allSteps().length, 1.5]) await assert.rejects(() => forkGame(kernel, packs, orig.id, { step }), /Step must be between/);
  await assert.rejects(() => forkGame(kernel, packs, orig.id, { mode: "bogus" as "line" }), /Mode must be/);
});

test("forkGame isolates assets, rolls back on failure, and rewrites contract/scene/card.media refs without corrupting prose", async (t) => {
  const clean = cleanup(t);
  const assets = createAssetStore(":memory:");
  const mkKernel = (extra: ReturnType<typeof definePlugin>[]) => {
    const sq = storageSqlite(":memory:");
    clean.add(() => sq.close());
    return createKernel({ plugins: [sq, assetsPlugin(assets), ...extra, ...officialPlugins], texts: officialTexts, random: () => 0.5 });
  };
  const kernel = mkKernel([modelDemo()]);
  const orig = await makeGame(kernel, "media-orig", ["official.music"]);
  const activeTrack = assets.put({ kind: "audio", mime: "audio/wav", data: TINY_WAV, label: "Harbor Theme", gameId: orig.id });
  const prunedTrack = assets.put({ kind: "audio", mime: "audio/wav", data: TINY_WAV, label: "Pruned Theme", gameId: orig.id });
  const galleryImg = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "Portrait", gameId: orig.id });

  await callOk(orig, "kernel@1/change", { add: { "official.music": { tracks: [{ id: "pruned", asset: prunedTrack.id }] } } });
  await callOk(orig, "kernel@1/undo", null);
  await callOk(orig, "kernel@1/change", { add: { "official.music": { tracks: [{ id: "harbor", asset: activeTrack.id }] } } });

  // Rollback on failure leaves zero cloned assets when game removal succeeds,
  // and preserves cloned assets + surfaces rollback failure when kernel.remove fails.
  const countBefore = assets.list().items.length;
  await assert.rejects(() => forkGame(kernel, packs, orig.id, { assets, beforeRestore: () => { throw new Error("quota"); } }), /quota/);
  assert.equal(assets.list().items.length, countBefore);

  await kernel.rename(orig.id, "Named Media Orig");
  const failRenameKernel = {
    ...kernel,
    rename: async () => { throw new Error("rename disk error"); },
  };
  await assert.rejects(() => forkGame(failRenameKernel, packs, orig.id, { assets }), /rename disk error/);
  assert.equal(assets.list().items.length, countBefore);

  const gamesBeforeFailedRollback = new Set((await kernel.list()).map((g) => g.game));
  const failBothKernel = {
    ...kernel,
    rename: async () => { throw new Error("rename disk error"); },
    remove: async () => { throw new Error("remove busy"); },
  };
  await assert.rejects(
    () => forkGame(failBothKernel, packs, orig.id, { assets }),
    (err: unknown) =>
      err instanceof Error &&
      "code" in err &&
      err.code === "unavailable" &&
      /rename disk error/.test(err.message) &&
      /preserved cloned assets/.test(err.message) &&
      /remove busy/.test(err.message),
  );
  const leakedGames = (await kernel.list()).map((g) => g.game).filter((id) => !gamesBeforeFailedRollback.has(id));
  assert.equal(leakedGames.length, 1);
  const leakedForkId = leakedGames[0]!;
  const preservedAssets = assets.list({ gameId: leakedForkId }).items;
  assert.equal(preservedAssets.length, 2);
  for (const item of preservedAssets) assert.ok(assets.read(item.id), `cloned asset ${item.id} must remain readable`);

  // Shared rollbackForkedGame helper removes cloned assets once removal succeeds.
  await rollbackForkedGame(kernel, leakedForkId, preservedAssets.map((a) => a.id), assets);
  assert.equal(assets.list().items.length, countBefore);
  assert.equal((await kernel.list()).some((g) => g.game === leakedForkId), false);

  // Ambiguous restore failure (steps committed before connection dropped): rollback removes committed fork + cloned assets,
  // or preserves cloned assets when cleanup removal also fails.
  const gamesBeforeAmbiguous = new Set((await kernel.list()).map((g) => g.game));
  const ambiguousRestoreKernel = {
    ...kernel,
    restore: async (id: string, steps: Step[]) => {
      await kernel.restore(id, steps);
      throw new Error("lost commit ack");
    },
  };
  await assert.rejects(() => forkGame(ambiguousRestoreKernel, packs, orig.id, { assets }), /lost commit ack/);
  assert.equal(assets.list().items.length, countBefore);
  assert.deepEqual((await kernel.list()).map((g) => g.game).filter((id) => !gamesBeforeAmbiguous.has(id)), []);

  const ambiguousFailRemoveKernel = {
    ...ambiguousRestoreKernel,
    remove: async () => { throw new Error("remove busy"); },
  };
  await assert.rejects(
    () => forkGame(ambiguousFailRemoveKernel, packs, orig.id, { assets }),
    (err: unknown) =>
      err instanceof Error &&
      /lost commit ack/.test(err.message) &&
      /preserved cloned assets/.test(err.message) &&
      /remove busy/.test(err.message),
  );
  const survivingAmbiguous = (await kernel.list()).map((g) => g.game).filter((id) => !gamesBeforeAmbiguous.has(id));
  assert.equal(survivingAmbiguous.length, 1);
  const survivingAssets = assets.list({ gameId: survivingAmbiguous[0]! }).items;
  assert.equal(survivingAssets.length, 2);
  for (const item of survivingAssets) assert.ok(assets.read(item.id), `asset ${item.id} preserved on ambiguous restore rollback failure`);
  await rollbackForkedGame(kernel, survivingAmbiguous[0]!, survivingAssets.map((a) => a.id), assets);
  assert.equal(assets.list().items.length, countBefore);
  await kernel.rename(orig.id, "");

  // Fork clones active + gallery only, excludes pruned; deleting fork2 preserves orig, deleting orig preserves fork1.
  const forked = await forkGame(kernel, packs, orig.id, { assets });
  const forkJson = JSON.stringify(forked.game.allSteps());
  assert.ok(!forkJson.includes(activeTrack.id) && !forkJson.includes(prunedTrack.id));
  const forkAssets = assets.list({ gameId: forked.id }).items;
  assert.equal(forkAssets.length, 2);
  const clonedTrack = forkAssets.find((a) => a.label === "Harbor Theme")!;
  const clonedGallery = forkAssets.find((a) => a.label === "Portrait")!;
  assert.ok(forkJson.includes(clonedTrack.id));

  const fork2 = await forkGame(kernel, packs, orig.id, { assets });
  await kernel.remove(fork2.id);
  for (const item of assets.list({ gameId: fork2.id }).items) assets.delete(item.id);
  assert.deepEqual(assets.read(activeTrack.id)?.bytes, TINY_WAV);
  assert.deepEqual(assets.read(galleryImg.id)?.bytes, TINY_PNG);

  await kernel.remove(orig.id);
  for (const item of assets.list({ gameId: orig.id }).items) assets.delete(item.id);
  assert.equal(assets.read(activeTrack.id), null);
  const reopenedFork = await kernel.open(forked.id);
  assert.ok(JSON.stringify(reopenedFork.allSteps()).includes(clonedTrack.id));
  assert.deepEqual(assets.read(clonedTrack.id)?.bytes, TINY_WAV);
  assert.deepEqual(assets.read(clonedGallery.id)?.bytes, TINY_PNG);
  await callOk(reopenedFork, "main@1/respond", { text: "Still sailing after original deleted" });

  // Codex #1: verbatim player input text matching asset ID stays untouched while lore image ref is rewritten.
  const textGame = await makeGame(kernel, "same-id-text", ["official.lore"]);
  const dualImg = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "Dual", gameId: textGame.id });
  await callOk(textGame, "kernel@1/change", { add: { "official.lore": { entries: [{ id: "sketch", name: "Sketch", text: "A sketch", image: dualImg.id }] } } });
  await callOk(textGame, "main@1/respond", { text: dualImg.id });
  const textFork = await forkGame(kernel, packs, textGame.id, { assets });
  const clonedDual = assets.list({ gameId: textFork.id }).items.find((a) => a.label === "Dual")!;
  assert.ok(clonedDual && clonedDual.id !== dualImg.id);
  assert.deepEqual(textFork.game.allSteps().find((s) => s.call.name === "main@1/respond")!.call.input, { text: dualImg.id });
  const setChanges = JSON.stringify(textFork.game.allSteps().find((s) => s.call.name === "kernel@1/change")!.changes);
  assert.ok(setChanges.includes(clonedDual.id) && !setChanges.includes(dualImg.id));

  // Codex R2 #1: scene character literally named "image" keeps expression id mapping while portrait ref rewrites.
  let pendingCast: Json | undefined;
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      const toolCalls = purpose === "judge" && pendingCast ? [{ name: "scene@1/cast", input: pendingCast }] : [];
      if (purpose === "judge") pendingCast = undefined;
      return { model: "test", text: purpose === "judge" ? "ok" : "Mirror smiles.", toolCalls, usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const sceneKernel = mkKernel([scripted]);
  const sceneGame = await makeGame(sceneKernel, "scene-id-image", ["official.scene"]);
  const exprPng = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "Expr", gameId: sceneGame.id });
  await callOk(sceneGame, "kernel@1/change", { add: { "official.scene": { cast: [{ id: "image", name: "Mirror", expressions: [{ id: exprPng.id, name: "Smile", image: exprPng.id }] }] } } });
  pendingCast = { enter: ["image"], expressions: { image: exprPng.id } };
  await callOk(sceneGame, "main@1/respond", { text: "Mirror enters smiling." });
  const sceneFork = await forkGame(sceneKernel, packs, sceneGame.id, { assets });
  const clonedExpr = assets.list({ gameId: sceneFork.id }).items.find((a) => a.label === "Expr")!;
  await sceneKernel.remove(sceneGame.id);
  assets.delete(exprPng.id);
  const curScene = await (await sceneKernel.open(sceneFork.id)).call("scene@1/current", null);
  assert.equal(curScene.ok, true);
  if (curScene.ok) {
    const mirror = (curScene.value as { present: { id: string; expression?: string; image?: string }[] }).present.find((p) => p.id === "image");
    assert.deepEqual([mirror?.expression, mirror?.image], [exprPng.id, clonedExpr.id]);
  }
  assert.deepEqual(assets.read(clonedExpr.id)?.bytes, TINY_PNG);

  // Wave 2A: card.media.src rewrites stored asset IDs while keeping web URLs untouched.
  const mediaPacks = findPacks();
  const cardMedia = definePlugin({ id: "test.cardmedia" }).provide(main, {
    takeOver: async () => null,
    async respond({ text }, ctx) {
      const [audioId, imgId] = text.split("|");
      await ctx.show({ type: "card", title: "Clip", image: imgId, media: { kind: "audio", src: audioId!, title: "Voice" } });
      await ctx.show({ type: "card", title: "Ref", media: { kind: "web", src: "https://example.com/ref", title: "Guide" } });
      return null;
    },
  });
  mediaPacks.plugins.set(cardMedia.id, { id: cardMedia.id, folder: "", title: { en: "CardMedia" }, summary: { en: "" }, external: false, uses: [] });
  const mediaKernel = mkKernel([modelDemo(), cardMedia]);
  const mediaGame = await mediaKernel.create({ id: "card-media-orig", main: cardMedia.id, plugins: [cardMedia.id], origin: { world: "mistport", extensions: [] } });
  await mediaGame.resume();
  const clipAudio = assets.put({ kind: "audio", mime: "audio/wav", data: TINY_WAV, label: "ClipAudio", gameId: mediaGame.id });
  const clipThumb = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "ClipThumb", gameId: mediaGame.id });
  await callOk(mediaGame, "main@1/respond", { text: `${clipAudio.id}|${clipThumb.id}` });
  const mediaFork = await forkGame(mediaKernel, mediaPacks, mediaGame.id, { assets });
  const clonedClipAudio = assets.list({ gameId: mediaFork.id }).items.find((a) => a.label === "ClipAudio")!;
  const clonedClipThumb = assets.list({ gameId: mediaFork.id }).items.find((a) => a.label === "ClipThumb")!;
  await mediaKernel.remove(mediaGame.id);
  assets.delete(clipAudio.id);
  assets.delete(clipThumb.id);
  const shows = (await mediaKernel.open(mediaFork.id)).allSteps().at(-1)!.shows;
  assert.equal(shows[0]?.block.type === "card" && shows[0].block.image, clonedClipThumb.id);
  assert.equal(shows[0]?.block.type === "card" && shows[0].block.media?.src, clonedClipAudio.id);
  assert.equal(shows[1]?.block.type === "card" && shows[1].block.media?.src, "https://example.com/ref");
  assert.deepEqual(assets.read(clonedClipAudio.id)?.bytes, TINY_WAV);
  assert.deepEqual(assets.read(clonedClipThumb.id)?.bytes, TINY_PNG);

  // Runtime scene@1/setMedia (backdrop + foreground + cast) and music@1/register assets & tags are isolated across forkGame.
  const rtKernel = mkKernel([modelDemo()]);
  const rtGame = await rtKernel.create({
    id: "rt-media-orig", main: "official.narrator", plugins: ["official.narrator", "official.scene", "official.music"],
    origin: { world: "mistport", extensions: [] },
    settings: {
      "official.narrator": { world: "Pier." },
      "official.scene": { places: [{ id: "pier", name: "Pier" }], cast: [{ id: "su", name: "Su" }], start: { place: "pier", present: ["su"] } },
      "official.music": { tracks: [] },
    },
  });
  await rtGame.resume();
  const bgA = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "RtBg", tags: ["stage", "bg"], gameId: rtGame.id });
  const fgA = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "RtFg", tags: ["stage", "fg"], gameId: rtGame.id });
  const suA = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "RtSu", tags: ["sprite"], gameId: rtGame.id });
  const bgmA = assets.put({ kind: "audio", mime: "audio/wav", data: TINY_WAV, label: "RtBgm", tags: ["ambient"], gameId: rtGame.id });
  await callOk(rtGame, "scene@1/setMedia", { place: "pier", backdrop: bgA.id, foreground: fgA.id });
  await callOk(rtGame, "scene@1/setMedia", { person: "su", portrait: suA.id });
  await callOk(rtGame, "music@1/register", { id: "rt-theme", asset: bgmA.id, loop: true, play: true });
  assert.equal(missingAssets(rtGame, assets), 0);
  assert.equal(missingAssets(rtGame, createAssetStore(":memory:")), 4);
  const rtFork = await forkGame(rtKernel, packs, rtGame.id, { assets });
  await rtKernel.remove(rtGame.id);
  for (const id of [bgA.id, fgA.id, suA.id, bgmA.id]) assets.delete(id);
  const openedRt = await rtKernel.open(rtFork.id);
  const scState = (await callOk(openedRt, "scene@1/current", null)) as { backdrop?: string; foreground?: string; present: { image?: string }[] };
  const portrait = openedRt.steps().findLast(({ call }) => call.name === "scene@1/setMedia")!.call.input;
  assert.deepEqual(portrait, { person: "su", portrait: scState.present[0]?.image });
  const muState = (await callOk(openedRt, "music@1/current", null)) as { asset?: string };
  for (const [oldId, nextId, wantTag] of [[bgA.id, scState.backdrop, "bg"], [fgA.id, scState.foreground, "fg"], [suA.id, scState.present[0]?.image, "sprite"], [bgmA.id, muState.asset, "ambient"]] as const) {
    assert.ok(nextId && nextId !== oldId, `fork must remap ${oldId}`);
    assert.ok(assets.read(nextId), `cloned asset ${nextId} must remain readable`);
    assert.ok(assets.info(nextId)?.tags?.includes(wantTag), `cloned asset ${nextId} must keep tag ${wantTag}`);
  }
});

test("HTTP POST /games/:id/fork works in local and public modes with auth, validation, assets, and quota caps", async (t) => {
  const locked = await setupWeb(t, { password: "secret" });
  assert.equal((await fetch(`${locked.base}/games/g/fork`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);

  const { base, assets, postRaw } = await setupWeb(t, { withAssets: true });
  const { id } = (await (await postRaw("/games", { world: "mistport", language: "en" })).json()) as { id: string };
  await postRaw(`/games/${id}/rename`, { title: "Mist Run" });
  await postRaw(`/games/${id}/call`, { name: "character@1/choose", input: { option: "apprentice" }, request: "c1" });
  await postRaw(`/games/${id}/call`, { name: "character@1/choose", input: { option: "climbing" }, request: "c2" });
  const uploaded = (await (await fetch(`${base}/assets/upload?game=${encodeURIComponent(id)}&label=Badge`, { method: "POST", headers: { "content-type": "image/png" }, body: TINY_PNG })).json()) as { id: string };

  assert.equal((await postRaw(`/games/${id}/fork`, {}, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await fetch(`${base}/games/${id}/fork`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 400);
  for (const bad of [{ extra: true }, { step: -1 }, { step: 999 }, { mode: "bad" }] as Json[]) assert.equal((await postRaw(`/games/${id}/fork`, bad)).status, 400);
  assert.equal((await postRaw("/games/no-such-game/fork", {})).status, 404);

  const forkRes = await postRaw(`/games/${id}/fork`, {});
  assert.equal(forkRes.status, 201);
  const body = (await forkRes.json()) as ForkGameResponse;
  assert.ok(body.id !== id && body.world === "mistport" && body.title === "Mist Run" && body.forkedFrom.game === id && body.forkedFrom.step >= 2);
  assert.equal((await postRaw(`/games/${id}/fork`, null)).status, 201);
  const step1Res = await postRaw(`/games/${id}/fork`, { step: 1, mode: "all" });
  assert.equal(step1Res.status, 201);
  const step1Body = (await step1Res.json()) as ForkGameResponse;
  assert.deepEqual(step1Body.forkedFrom, { game: id, step: 1 });
  assert.equal(((await (await fetch(`${base}/games/${step1Body.id}/save`)).json()) as { steps: Step[] }).steps.at(-1)!.call.name, "kernel@1/goto");

  const start = (await (await fetch(`${base}/start?language=en`)).json()) as Start;
  assert.equal(start.games.find((g) => g.id === id)?.forkedFrom, undefined);
  assert.deepEqual(start.games.find((g) => g.id === body.id)?.forkedFrom, body.forkedFrom);

  const clonedAssetId = ((await (await fetch(`${base}/assets?game=${encodeURIComponent(body.id)}`)).json()) as { items: { id: string }[] }).items[0]!.id;
  assert.notEqual(clonedAssetId, uploaded.id);
  assert.equal((await postRaw(`/games/${id}/remove`, null)).status, 200);
  assert.equal((await fetch(`${base}/assets/${uploaded.id}`, { method: "DELETE" })).status, 200);
  assert.equal(assets!.read(uploaded.id), null);
  const servedClone = await fetch(`${base}/assets/${clonedAssetId}`);
  assert.equal(servedClone.status, 200);
  assert.deepEqual(Buffer.from(await servedClone.arrayBuffer()), TINY_PNG);

  // Public mode visitor isolation & maxGames quota cap.
  const clean = cleanup(t);
  const visitors = await createPublicVisitors({ random: () => 0.5, storage: { maxGames: 2 } });
  clean.add(() => visitors.disposeAll());
  const pub = await startWeb(clean, { public: visitors });
  const pPost = (p: string, b: Json, h: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${pub.port}${p}`, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b) });
  assert.equal((await pPost("/games/any/fork", {})).status, 404);
  const resA = await pPost("/games", { world: "mistport", language: "en" });
  const cookieA = cookiePair(resA);
  const { id: gameA } = (await resA.json()) as { id: string };
  const resB = await pPost("/games", { world: "mistport", language: "en" });
  const cookieB = cookiePair(resB);
  const { id: gameB } = (await resB.json()) as { id: string };
  assert.equal((await pPost(`/games/${gameA}/fork`, {}, { cookie: cookieB })).status, 404);
  const pubFork = await pPost(`/games/${gameA}/fork`, { mode: "line" }, { cookie: cookieA });
  assert.equal(pubFork.status, 201);
  const pubBody = (await pubFork.json()) as ForkGameResponse;
  const startA = (await (await fetch(`http://127.0.0.1:${pub.port}/start`, { headers: { cookie: cookieA } })).json()) as Start;
  const startB = (await (await fetch(`http://127.0.0.1:${pub.port}/start`, { headers: { cookie: cookieB } })).json()) as Start;
  assert.deepEqual(startA.games.map((g) => g.id).sort(), [gameA, pubBody.id].sort());
  assert.deepEqual(startB.games.map((g) => g.id), [gameB]);
  const over = await pPost(`/games/${gameA}/fork`, {}, { cookie: cookieA });
  assert.equal(over.status, 413);
  assert.equal(((await over.json()) as { error: { code: string } }).error.code, "save_too_large");
});

test("CLI /fork, removed-world forkGame vs restore, and syncBrowserGames forkedFrom lineage", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-fork-cli-");
  const games = join(dir, "games.db");
  const run = (args: string[], input: string) =>
    spawnSync(process.execPath, ["cli/play.ts", "--demo", "--games", games, "--language", "en", ...args], { input, encoding: "utf8" });

  const playRes = run(["--world", "mistport", "--game", "cli-orig"], "1\n1\n/fork nope\n/fork 999\n/fork\n/fork 1\n/quit\n");
  assert.equal(playRes.status, 0, playRes.stderr);
  assert.match(playRes.stdout, /Step must be between/);
  const forkedIds = [...playRes.stdout.matchAll(/^--game (mistport-[a-z0-9-]+)$/gm)].map((m) => m[1]!);
  assert.equal(forkedIds.length, 2);
  const [headForkId, step1ForkId] = forkedIds as [string, string];
  assert.notEqual(headForkId, step1ForkId);

  const store = storageSqlite(games);
  clean.add(() => store.close());
  const kernel = createKernel({ plugins: [store, modelDemo(), ...officialPlugins], texts: officialTexts });
  const origSteps = await kernel.save("cli-orig");
  assert.deepEqual(originSchema.parse((await kernel.save(headForkId))[0]!.call.input).forkedFrom, { game: "cli-orig", step: origSteps.length - 1 });
  const s1Steps = await kernel.save(step1ForkId);
  assert.deepEqual(originSchema.parse(s1Steps[0]!.call.input).forkedFrom, { game: "cli-orig", step: 1 });
  assert.equal(s1Steps.length, 2);
  await kernel.remove("cli-orig");
  await store.close();
  assert.equal(run(["--game", headForkId], "1\n/quit\n").status, 0);

  // Removed-world forkGame succeeds while external restore rejects missing_pack; missing plugin still fails.
  const memSq = storageSqlite(":memory:");
  clean.add(() => memSq.close());
  const mk = createKernel({ plugins: [memSq, modelDemo(), ...officialPlugins], texts: officialTexts, random: () => 0.5 });
  const { start } = await loadWorld(packs.worlds.get("mistport")!.folder, "en", [], packs);
  const plugins = start.plugins.filter((p) => p !== "official.character");
  const settings = Object.fromEntries(Object.entries(start.settings ?? {}).filter(([p]) => plugins.includes(p)));
  const removedOrig = await mk.create({ id: "mist-harbour-old", ...start, first: undefined, plugins, settings, origin: { world: "mist-harbour", extensions: [] } });
  await removedOrig.resume();
  await callOk(removedOrig, "main@1/respond", { text: "Look over the vanished quay" });
  const removedExported = await save(mk, removedOrig.id);
  await assert.rejects(() => restore(mk, packs, removedExported), { code: "missing_pack" });
  const removedFork = await forkGame(mk, packs, removedOrig.id);
  assert.equal(removedFork.world, "mist-harbour");
  assert.deepEqual(storyTexts(removedFork.game), storyTexts(removedOrig));
  await callOk(removedFork.game, "main@1/respond", { text: "Keep exploring" });
  const strippedPacks = { ...packs, plugins: new Map([...packs.plugins].filter(([id]) => id !== "official.narrator")) };
  await assert.rejects(() => forkGame(mk, strippedPacks, removedOrig.id), { code: "missing_pack" });

  // syncBrowserGames preserves valid forkedFrom lineage and ignores malformed values.
  const records: BrowserSaveRecord[] = [
    { id: "mistport-fork1", world: "mistport", title: "Forked Run", time: "2026-05-01T10:00:00.000Z", stepCount: 2, rev: 1, updatedAt: 1, save: { covel: 1, steps: [
      { seq: 0, parent: null, time: "2026-05-01T09:00:00.000Z", call: { name: "kernel@1/create", input: { world: "mistport", extensions: [], forkedFrom: { game: "mistport-orig", step: 3 } } } },
      { seq: 1, parent: 0, time: "2026-05-01T10:00:00.000Z", call: { name: "main@1/respond", input: { text: "Hi" } } },
    ] } },
    { id: "mistport-plain", world: "mistport", time: "2026-05-01T08:00:00.000Z", stepCount: 1, rev: 1, updatedAt: 1, save: { covel: 1, steps: [
      { seq: 0, parent: null, time: "2026-05-01T08:00:00.000Z", call: { name: "kernel@1/create", input: { world: "mistport", extensions: [], forkedFrom: { game: "", step: -1 } } } },
    ] } },
  ];
  const prevIdb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const prevBc = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "indexedDB", {
    value: {
      open: () => {
        const req: Record<string, unknown> = { result: { objectStoreNames: { contains: () => true }, transaction: () => {
          const tx: Record<string, unknown> = { objectStore: () => ({ getAll: () => {
            const r: Record<string, unknown> = { result: records };
            queueMicrotask(() => { (r.onsuccess as (() => void) | undefined)?.(); (tx.oncomplete as (() => void) | undefined)?.(); });
            return r;
          } }) };
          return tx;
        } } };
        queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
        return req;
      },
    },
    configurable: true, writable: true,
  });
  Object.defineProperty(globalThis, "BroadcastChannel", { value: undefined, configurable: true, writable: true });
  clean.add(() => {
    if (prevIdb) Object.defineProperty(globalThis, "indexedDB", prevIdb); else delete (globalThis as { indexedDB?: unknown }).indexedDB;
    if (prevBc) Object.defineProperty(globalThis, "BroadcastChannel", prevBc); else delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
  });
  const info = { publicMode: true, games: [] } as unknown as Start;
  assert.equal(await syncBrowserGames(info), undefined);
  assert.deepEqual(info.games.find((g) => g.id === "mistport-fork1")?.forkedFrom, { game: "mistport-orig", step: 3 });
  assert.equal(info.games.find((g) => g.id === "mistport-plain")?.forkedFrom, undefined);
});

test("forkGame rewrites story illustration tags on line forks, drops discarded branch illustrations, and keeps only latest redraw", async (t) => {
  const dir = await tempDir(t, "covel-fork-story-assets-");
  const assets = createAssetStore(join(dir, "assets"));
  const store = storageSqlite(":memory:");
  t.after(() => store.close());
  const kernel = createKernel({ plugins: [store, assetsPlugin(assets), modelDemo(), ...officialPlugins], texts: officialTexts, random: () => 0.5 });
  const game = await makeGame(kernel, "g-illust", ["official.lore"]);
  await callOk(game, "main@1/respond", { text: "Branch A" });
  const seqA = game.steps().at(-1)!.seq;
  await callOk(game, "kernel@1/goto", { step: 0 });
  await callOk(game, "main@1/respond", { text: "Branch B" });
  const seqB = game.steps().at(-1)!.seq;

  // Discarded branch A illustration + two redraws on kept branch B (second is newer, even within the same millisecond).
  // Both old (superseded) and latest branch B assets are also referenced by official.lore (dual-use).
  const artA = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "Branch A art", tags: [`story:${seqA}:0`], gameId: game.id });
  const artBOld = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "Branch B old", tags: [`story:${seqB}:0`, "codex"], gameId: game.id });
  const artBNew = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "Branch B latest", tags: [`story:${seqB}:0`], gameId: game.id });
  await callOk(game, "kernel@1/change", {
    add: {
      "official.lore": {
        entries: [
          { id: "e-old", name: "Old Sketch", text: "Superseded art", image: artBOld.id },
          { id: "e-new", name: "New Sketch", text: "Latest art", image: artBNew.id },
        ],
      },
    },
  });
  assert.ok(artA.id);

  const lineFork = await forkGame(kernel, packs, game.id, { mode: "line", step: game.steps().at(-1)!.seq, assets });
  const forkedBStep = lineFork.game.steps().find((s) => s.call.name === "main@1/respond")!;
  assert.notEqual(forkedBStep.seq, seqB);
  const lineAssets = assets.list({ gameId: lineFork.id, kind: "image", status: "ready" }).items;
  assert.equal(lineAssets.length, 2);
  const clonedLatest = lineAssets.find((a) => a.label === "Branch B latest")!;
  const clonedOld = lineAssets.find((a) => a.label === "Branch B old")!;
  assert.deepEqual(clonedLatest.tags, [`story:${forkedBStep.seq}:0`]);
  assert.deepEqual(clonedOld.tags, ["codex"]);

  const allFork = await forkGame(kernel, packs, game.id, { mode: "all", step: seqB, assets });
  const allAssets = assets.list({ gameId: allFork.id, kind: "image", status: "ready" }).items;
  const allStoryTags = allAssets.flatMap((a) => (a.tags ?? []).filter((tag) => tag.startsWith("story:"))).sort();
  assert.deepEqual(allStoryTags, [`story:${seqA}:0`, `story:${seqB}:0`].sort());

  // Forking back to seqB (before the later lore reference step) MUST still keep ONLY the latest redraw (not drop it or fall back to old).
  const earlierFork = await forkGame(kernel, packs, game.id, { mode: "line", step: seqB, assets });
  const earlierBSeq = earlierFork.game.steps().at(-1)!.seq;
  const earlierAssets = assets.list({ gameId: earlierFork.id, kind: "image", status: "ready" }).items;
  assert.equal(earlierAssets.length, 1);
  assert.equal(earlierAssets[0]!.label, "Branch B latest");
  assert.deepEqual(earlierAssets[0]!.tags, [`story:${earlierBSeq}:0`]);

  // Single latest illustration later referenced by official.lore also survives forking back to the earlier step.
  const singleGame = await makeGame(kernel, "g-illust-single", ["official.lore"]);
  await callOk(singleGame, "main@1/respond", { text: "Single beat" });
  const singleSeq = singleGame.steps().at(-1)!.seq;
  const singleArt = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "Single art", tags: [`story:${singleSeq}:0`], gameId: singleGame.id });
  await callOk(singleGame, "kernel@1/change", { add: { "official.lore": { entries: [{ id: "e-single", name: "Single", text: "Later ref", image: singleArt.id }] } } });
  const singleFork = await forkGame(kernel, packs, singleGame.id, { mode: "line", step: singleSeq, assets });
  const singleForkAssets = assets.list({ gameId: singleFork.id, kind: "image", status: "ready" }).items;
  assert.equal(singleForkAssets.length, 1);
  assert.equal(singleForkAssets[0]!.label, "Single art");
  assert.deepEqual(singleForkAssets[0]!.tags, [`story:${singleFork.game.steps().at(-1)!.seq}:0`]);

  // An index copied without the media files must not suppress the import warning.
  assert.equal(missingAssets(game, assets), 0);
  unlinkSync(join(dir, "assets", `${artBOld.id}.png`));
  assert.equal(missingAssets(game, assets), 1);
});
