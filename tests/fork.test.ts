import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, main, type Game, type Json, type Step } from "#kernel";
import { model } from "#contracts/model";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { forkGame, loadWorld, originSchema, restore, save } from "../cli/program.ts";
import { syncBrowserGames, type BrowserSaveRecord } from "../web/shared/browser-saves.ts";
import { assetsPlugin, createAssetStore } from "../plugins/assets/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { ForkGameResponse, Start } from "../web/messages.ts";
import { branchesOf, createWeb } from "../web/server.ts";
import { createPublicVisitors, type PublicOptions } from "../web/visitors.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

// Minimal valid 1x1 PNG and valid 1-sample PCM WAV buffers for asset isolation tests.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF7UAAAAASUVORK5CYII=",
  "base64",
);
const TINY_WAV = Buffer.from(
  "UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA=",
  "base64",
);

const packs = findPacks();
const { plugins: officialPlugins, texts: officialTexts } = await loadPlugins(packs);

async function makeGame(kernel: ReturnType<typeof createKernel>, id = "g1", extraPlugins: string[] = []): Promise<Game> {
  const world = packs.worlds.get("mistport")!;
  const { start } = await loadWorld(world.folder, "en", [], packs);
  const plugins = [...new Set([...start.plugins.filter((p) => p !== "official.character"), ...extraPlugins])];
  const settings = Object.fromEntries(Object.entries(start.settings ?? {}).filter(([p]) => plugins.includes(p)));
  const game = await kernel.create({ id, ...start, first: undefined, plugins, settings });
  await game.resume();
  return game;
}

async function callOk(game: Game, name: string, input: Json = null): Promise<void> {
  const res = await game.call(name, input);
  assert.deepEqual(res.ok ? null : res.error, null);
}

const storyTexts = (game: Game) =>
  game
    .steps()
    .flatMap((s) => s.shows.map((shown) => game.render(shown, "en")))
    .map((b) => (b.type === "text" ? b.text : b.type));

function cookiePair(response: Response): string {
  const raw = response.headers.get("set-cookie");
  assert.ok(raw, "expected Set-Cookie header");
  return raw.split(";")[0]!;
}

async function setupWeb(t: TestContext, options: { password?: string; withAssets?: boolean } = {}) {
  const assets = options.withAssets ? createAssetStore(":memory:") : undefined;
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), ...(assets ? [assetsPlugin(assets)] : []), modelDemo(), ...officialPlugins],
    texts: officialTexts,
    random: () => 0.5,
  });
  const server = createWeb({ kernel, assets, hasModel: false, packs, password: options.password }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => closeHttp(server));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const postRaw = (path: string, body: Json, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { base, kernel, assets, postRaw };
}

async function setupPublic(t: TestContext, options: PublicOptions = {}) {
  const clean = cleanup(t);
  const visitors = await createPublicVisitors({ random: () => 0.5, ...options });
  clean.add(() => visitors.disposeAll());
  const server = createWeb({ public: visitors }).listen(0, "127.0.0.1");
  await once(server, "listening");
  clean.add(() => closeHttp(server));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = (path: string, init: RequestInit = {}) => fetch(base + path, init);
  const post = (path: string, body: Json, headers: Record<string, string> = {}) =>
    req(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { base, visitors, req, post };
}

test("forkGame line mode prunes discarded branches, renumbers cleanly, preserves title and state, and stays independent", async () => {
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), modelDemo(), ...officialPlugins],
    texts: officialTexts,
    random: () => 0.5,
  });
  const orig = await makeGame(kernel, "orig");
  await kernel.rename(orig.id, "Harbor Prime");

  // Branch A: ask about the harbor.
  await callOk(orig, "main@1/respond", { text: "Inspect the lighthouse" });
  const branchASeq = orig.allSteps().at(-1)!.seq;
  const branchAViews = await orig.views();
  const branchATexts = storyTexts(orig);

  // Undo back to opening and take Branch B.
  await callOk(orig, "kernel@1/undo", null);
  await callOk(orig, "main@1/respond", { text: "Walk to the tavern" });
  const headSeq = orig.allSteps().at(-1)!.seq;
  const headViews = await orig.views();
  const headTexts = storyTexts(orig);
  const origRequests = new Set(orig.allSteps().map((s) => s.call.request).filter(Boolean));
  assert.equal(branchesOf(orig.allSteps()).length, 2);

  // Default line fork at head: prunes Branch A and ghost undo step.
  const forked = await forkGame(kernel, packs, orig.id);
  assert.notEqual(forked.id, orig.id);
  assert.equal(forked.world, "mistport");
  assert.equal(forked.title, "Harbor Prime");
  assert.deepEqual(forked.forkedFrom, { game: orig.id, step: headSeq });

  const forkSteps = forked.game.allSteps();
  assert.ok(forkSteps.length < orig.allSteps().length, "pruned branch and undo should be removed");
  assert.equal(branchesOf(forkSteps).length, 1);
  for (let i = 0; i < forkSteps.length; i++) {
    assert.equal(forkSteps[i]!.seq, i);
    assert.equal(forkSteps[i]!.parent, i === 0 ? null : i - 1);
    assert.ok(forkSteps[i]!.call.request && !origRequests.has(forkSteps[i]!.call.request), "fresh request UUID required");
    assert.notEqual(forkSteps[i]!.call.name, "kernel@1/undo");
    assert.notEqual(forkSteps[i]!.call.name, "kernel@1/goto");
  }
  const parsedOrigin = originSchema.parse(forkSteps[0]!.call.input);
  assert.equal(parsedOrigin.world, "mistport");
  assert.deepEqual(parsedOrigin.forkedFrom, { game: orig.id, step: headSeq });
  assert.deepEqual(storyTexts(forked.game), headTexts);
  assert.deepEqual(await forked.game.views(), headViews);

  const listed = (await kernel.list()).find((g) => g.game === forked.id);
  assert.equal(listed?.title, "Harbor Prime");

  // Line fork at earlier Branch A step matches Branch A exactly.
  const forkA = await forkGame(kernel, packs, orig.id, { step: branchASeq });
  assert.deepEqual(forkA.forkedFrom, { game: orig.id, step: branchASeq });
  assert.deepEqual(storyTexts(forkA.game), branchATexts);
  assert.deepEqual(await forkA.game.views(), branchAViews);
  assert.ok(!JSON.stringify(forkA.game.allSteps()).includes("Walk to the tavern"));

  // Playing on the fork does not affect the original save (and vice versa).
  await callOk(forked.game, "main@1/respond", { text: "Order cider in the fork" });
  assert.ok(JSON.stringify(forked.game.allSteps()).includes("Order cider in the fork"));
  assert.ok(!JSON.stringify(orig.allSteps()).includes("Order cider in the fork"));

  // Validation errors.
  await assert.rejects(() => forkGame(kernel, packs, "missing-game"), /No game/);
  await assert.rejects(() => forkGame(kernel, packs, orig.id, { step: -1 }), /Step must be between/);
  await assert.rejects(() => forkGame(kernel, packs, orig.id, { step: orig.allSteps().length }), /Step must be between/);
  await assert.rejects(() => forkGame(kernel, packs, orig.id, { step: 1.5 }), /Step must be between/);
  await assert.rejects(() => forkGame(kernel, packs, orig.id, { mode: "bogus" as "line" }), /Mode must be/);
});

test("forkGame all mode preserves sibling branches at head and when targeting an earlier step", async () => {
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), modelDemo(), ...officialPlugins],
    texts: officialTexts,
    random: () => 0.5,
  });
  const orig = await makeGame(kernel, "tree");
  await callOk(orig, "main@1/respond", { text: "Follow the gull" });
  const branchASeq = orig.allSteps().at(-1)!.seq;
  const branchATexts = storyTexts(orig);
  await callOk(orig, "kernel@1/undo", null);
  await callOk(orig, "main@1/respond", { text: "Board the ferry" });
  const headSeq = orig.allSteps().at(-1)!.seq;

  // Full-tree fork at head keeps exact step count and both branches.
  const fullHead = await forkGame(kernel, packs, orig.id, { mode: "all" });
  assert.equal(fullHead.game.allSteps().length, orig.allSteps().length);
  assert.equal(branchesOf(fullHead.game.allSteps()).length, 2);
  assert.deepEqual(fullHead.forkedFrom, { game: orig.id, step: headSeq });

  // Full-tree fork targeting earlier Branch A preserves BOTH branches and activates Branch A.
  const fullEarlier = await forkGame(kernel, packs, orig.id, { mode: "all", step: branchASeq });
  assert.equal(fullEarlier.game.allSteps().length, orig.allSteps().length + 1);
  assert.equal(branchesOf(fullEarlier.game.allSteps()).length, 2);
  assert.equal(branchesOf(fullEarlier.game.allSteps())[0]!.seq, branchASeq);
  assert.deepEqual(storyTexts(fullEarlier.game), branchATexts);
  assert.ok(JSON.stringify(fullEarlier.game.allSteps()).includes("Board the ferry"));
  assert.deepEqual(fullEarlier.forkedFrom, { game: orig.id, step: branchASeq });
});

test("forkGame isolates assets so deleting original or fork never breaks the other, and rolls back on failure", async () => {
  const assets = createAssetStore(":memory:");
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), assetsPlugin(assets), modelDemo(), ...officialPlugins],
    texts: officialTexts,
    random: () => 0.5,
  });
  const orig = await makeGame(kernel, "media-orig", ["official.music"]);
  const activeTrack = assets.put({ kind: "audio", mime: "audio/wav", data: TINY_WAV, label: "Harbor Theme", gameId: orig.id });
  const prunedTrack = assets.put({ kind: "audio", mime: "audio/wav", data: TINY_WAV, label: "Pruned Theme", gameId: orig.id });
  const galleryImg = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "Portrait", gameId: orig.id });

  // Branch A references prunedTrack, then undo and take Branch B referencing activeTrack.
  await callOk(orig, "kernel@1/change", { add: { "official.music": { tracks: [{ id: "pruned", asset: prunedTrack.id }] } } });
  await callOk(orig, "kernel@1/undo", null);
  await callOk(orig, "kernel@1/change", { add: { "official.music": { tracks: [{ id: "harbor", asset: activeTrack.id }] } } });

  // Rollback check: if beforeRestore throws, zero cloned assets remain in store.
  const countBefore = assets.list().items.length;
  await assert.rejects(
    () => forkGame(kernel, packs, orig.id, { assets, beforeRestore: () => { throw new Error("quota"); } }),
    /quota/,
  );
  assert.equal(assets.list().items.length, countBefore, "failed fork must clean up cloned assets");

  // Fork in line mode: activeTrack and unreferenced galleryImg are cloned for the fork; prunedTrack is not.
  const forked = await forkGame(kernel, packs, orig.id, { assets });
  const forkStepsJson = JSON.stringify(forked.game.allSteps());
  assert.ok(!forkStepsJson.includes(activeTrack.id), "forked steps must reference cloned asset id, not original");
  assert.ok(!forkStepsJson.includes(prunedTrack.id), "pruned branch asset must not appear in forked steps");
  const forkAssets = assets.list({ gameId: forked.id }).items;
  assert.equal(forkAssets.length, 2, "expected cloned activeTrack + cloned galleryImg only");
  const clonedTrack = forkAssets.find((a) => a.label === "Harbor Theme")!;
  const clonedGallery = forkAssets.find((a) => a.label === "Portrait")!;
  assert.ok(clonedTrack && clonedGallery);
  assert.ok(forkStepsJson.includes(clonedTrack.id));

  // Create a second fork to test reverse deletion (deleting fork leaves original intact).
  const fork2 = await forkGame(kernel, packs, orig.id, { assets });
  const fork2Assets = assets.list({ gameId: fork2.id }).items;
  assert.equal(fork2Assets.length, 2);
  await kernel.remove(fork2.id);
  for (const item of fork2Assets) assets.delete(item.id);
  assert.deepEqual(assets.read(activeTrack.id)?.bytes, TINY_WAV, "deleting fork must leave original audio intact");
  assert.deepEqual(assets.read(galleryImg.id)?.bytes, TINY_PNG, "deleting fork must leave original image intact");
  assert.equal((await kernel.open(orig.id)).id, orig.id);

  // Now delete original save AND all original assets: first fork must remain 100% readable and playable.
  await kernel.remove(orig.id);
  for (const item of assets.list({ gameId: orig.id }).items) assets.delete(item.id);
  assert.equal(assets.read(activeTrack.id), null);
  const reopenedFork = await kernel.open(forked.id);
  assert.ok(JSON.stringify(reopenedFork.allSteps()).includes(clonedTrack.id));
  assert.deepEqual(assets.read(clonedTrack.id)?.bytes, TINY_WAV);
  assert.deepEqual(assets.read(clonedGallery.id)?.bytes, TINY_PNG);
  await callOk(reopenedFork, "main@1/respond", { text: "Still sailing after original deleted" });

  // Codex #1: when the exact same asset ID appears BOTH as a real image reference AND verbatim in player text,
  // forkGame rewrites ONLY the contract image reference and preserves the player's original text untouched!
  const textGame = await makeGame(kernel, "same-id-text", ["official.lore"]);
  const dualImg = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "Dual", gameId: textGame.id });
  await callOk(textGame, "kernel@1/change", { add: { "official.lore": { entries: [{ id: "sketch", name: "Sketch", text: "A sketch", image: dualImg.id }] } } });
  await callOk(textGame, "main@1/respond", { text: dualImg.id });
  const textFork = await forkGame(kernel, packs, textGame.id, { assets });
  const clonedDual = assets.list({ gameId: textFork.id }).items.find((a) => a.label === "Dual")!;
  assert.ok(clonedDual && clonedDual.id !== dualImg.id);
  const respondStep = textFork.game.allSteps().find((s) => s.call.name === "main@1/respond")!;
  assert.deepEqual(respondStep.call.input, { text: dualImg.id }, "player input text must stay verbatim");
  const settingsStep = textFork.game.allSteps().find((s) => s.call.name === "kernel@1/change")!;
  assert.ok(JSON.stringify(settingsStep.changes).includes(clonedDual.id), "contract image ref must be rewritten to cloned asset");
  assert.ok(!JSON.stringify(settingsStep.changes).includes(dualImg.id), "old image ref must not remain in forked settings");

  // Codex R2 #1: an official.scene character literally named "image" whose expression id equals the uploaded PNG id
  // must keep expressions["image"] intact while rewriting only cast[].expressions[].image so scene@1/current keeps its portrait!
  let pendingCast: Json | undefined;
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      const toolCalls = purpose === "judge" && pendingCast ? [{ name: "scene@1/cast", input: pendingCast }] : [];
      if (purpose === "judge") pendingCast = undefined;
      return { model: "test", text: purpose === "judge" ? "ok" : "Mirror smiles.", toolCalls, usage: { input: 0, cached: 0, output: 0 } };
    },
  });
  const sceneKernel = createKernel({
    plugins: [storageSqlite(":memory:"), assetsPlugin(assets), scripted, ...officialPlugins],
    texts: officialTexts,
    random: () => 0.5,
  });
  const sceneGame = await makeGame(sceneKernel, "scene-id-image", ["official.scene"]);
  const exprPng = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "Expr", gameId: sceneGame.id });
  await callOk(sceneGame, "kernel@1/change", {
    add: {
      "official.scene": {
        cast: [{ id: "image", name: "Mirror", expressions: [{ id: exprPng.id, name: "Smile", image: exprPng.id }] }],
      },
    },
  });
  pendingCast = { enter: ["image"], expressions: { image: exprPng.id } };
  await callOk(sceneGame, "main@1/respond", { text: "Mirror enters smiling." });
  const sceneFork = await forkGame(sceneKernel, packs, sceneGame.id, { assets });
  const clonedExpr = assets.list({ gameId: sceneFork.id }).items.find((a) => a.label === "Expr")!;
  assert.ok(clonedExpr && clonedExpr.id !== exprPng.id);
  await sceneKernel.remove(sceneGame.id);
  assets.delete(exprPng.id);
  const curScene = await (await sceneKernel.open(sceneFork.id)).call("scene@1/current", null);
  assert.equal(curScene.ok, true);
  if (curScene.ok) {
    const present = (curScene.value as { present: { id: string; expression?: string; image?: string }[] }).present;
    const mirror = present.find((p) => p.id === "image");
    assert.ok(mirror, "expected character id 'image' to be present");
    assert.equal(mirror.expression, exprPng.id, "expression id mapping in scene state must stay untouched");
    assert.equal(mirror.image, clonedExpr.id, "portrait image ref must resolve to cloned asset id");
  }
  assert.deepEqual(assets.read(clonedExpr.id)?.bytes, TINY_PNG);

  // Wave 2A: card.media.src rewrites non-web stored asset IDs on fork while leaving web URLs untouched.
  const mediaPacks = findPacks();
  const cardMediaPlugin = definePlugin({ id: "test.cardmedia" }).provide(main, {
    takeOver: async () => null,
    async respond({ text }, ctx) {
      const [audioId, imgId] = text.split("|");
      await ctx.show({ type: "card", title: "Clip", image: imgId, media: { kind: "audio", src: audioId!, title: "Voice" } });
      await ctx.show({ type: "card", title: "Ref", media: { kind: "web", src: "https://example.com/ref", title: "Guide" } });
      return null;
    },
  });
  mediaPacks.plugins.set(cardMediaPlugin.id, { id: cardMediaPlugin.id, folder: "", title: { en: "CardMedia" }, summary: { en: "" }, external: false, uses: [] });
  const mediaKernel = createKernel({
    plugins: [storageSqlite(":memory:"), assetsPlugin(assets), modelDemo(), cardMediaPlugin, ...officialPlugins],
    texts: officialTexts,
    random: () => 0.5,
  });
  const mediaGame = await mediaKernel.create({ id: "card-media-orig", main: cardMediaPlugin.id, plugins: [cardMediaPlugin.id], origin: { world: "mistport", extensions: [] } });
  await mediaGame.resume();
  const clipAudio = assets.put({ kind: "audio", mime: "audio/wav", data: TINY_WAV, label: "ClipAudio", gameId: mediaGame.id });
  const clipThumb = assets.put({ kind: "image", mime: "image/png", data: TINY_PNG, label: "ClipThumb", gameId: mediaGame.id });
  await callOk(mediaGame, "main@1/respond", { text: `${clipAudio.id}|${clipThumb.id}` });
  const mediaFork = await forkGame(mediaKernel, mediaPacks, mediaGame.id, { assets });
  const clonedClipAudio = assets.list({ gameId: mediaFork.id }).items.find((a) => a.label === "ClipAudio")!;
  const clonedClipThumb = assets.list({ gameId: mediaFork.id }).items.find((a) => a.label === "ClipThumb")!;
  assert.ok(clonedClipAudio && clonedClipAudio.id !== clipAudio.id);
  assert.ok(clonedClipThumb && clonedClipThumb.id !== clipThumb.id);
  await mediaKernel.remove(mediaGame.id);
  assets.delete(clipAudio.id);
  assets.delete(clipThumb.id);
  const forkedShows = (await mediaKernel.open(mediaFork.id)).allSteps().at(-1)!.shows;
  assert.equal(forkedShows[0]?.block.type === "card" && forkedShows[0].block.image, clonedClipThumb.id);
  assert.equal(forkedShows[0]?.block.type === "card" && forkedShows[0].block.media?.src, clonedClipAudio.id);
  assert.equal(forkedShows[1]?.block.type === "card" && forkedShows[1].block.media?.src, "https://example.com/ref");
  assert.deepEqual(assets.read(clonedClipAudio.id)?.bytes, TINY_WAV);
  assert.deepEqual(assets.read(clonedClipThumb.id)?.bytes, TINY_PNG);
});

test("HTTP POST /games/:id/fork works in local mode, exposes forkedFrom on /start, isolates assets, and enforces auth/validation", async (t) => {
  const locked = await setupWeb(t, { password: "secret" });
  assert.equal((await fetch(`${locked.base}/games/g/fork`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);

  const { base, assets, postRaw } = await setupWeb(t, { withAssets: true });
  const created = (await (await postRaw("/games", { world: "mistport", language: "en" })).json()) as { id: string };
  await postRaw(`/games/${created.id}/rename`, { title: "Mist Run" });
  await postRaw(`/games/${created.id}/call`, { name: "character@1/choose", input: { option: "apprentice" }, request: "c1" });
  await postRaw(`/games/${created.id}/call`, { name: "character@1/choose", input: { option: "climbing" }, request: "c2" });

  // Upload an image asset tied to the original game.
  const uploadRes = await fetch(`${base}/assets/upload?game=${encodeURIComponent(created.id)}&label=Badge`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: TINY_PNG,
  });
  assert.equal(uploadRes.status, 200);
  const uploaded = (await uploadRes.json()) as { id: string };

  // CSRF & content-type & strict schema validation checks.
  assert.equal((await postRaw(`/games/${created.id}/fork`, {}, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await fetch(`${base}/games/${created.id}/fork`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" })).status, 400);
  assert.equal((await postRaw(`/games/${created.id}/fork`, { extra: true })).status, 400);
  assert.equal((await postRaw(`/games/${created.id}/fork`, { step: -1 })).status, 400);
  assert.equal((await postRaw(`/games/${created.id}/fork`, { step: 999 })).status, 400);
  assert.equal((await postRaw(`/games/${created.id}/fork`, { mode: "bad" })).status, 400);
  assert.equal((await postRaw("/games/no-such-game/fork", {})).status, 404);

  // Valid fork with empty object {} -> 201.
  const forkRes = await postRaw(`/games/${created.id}/fork`, {});
  assert.equal(forkRes.status, 201);
  const body = (await forkRes.json()) as ForkGameResponse;
  assert.notEqual(body.id, created.id);
  assert.equal(body.world, "mistport");
  assert.equal(body.title, "Mist Run");
  assert.equal(body.forkedFrom.game, created.id);
  assert.ok(body.forkedFrom.step >= 2);

  // Valid fork with explicit step + mode: "all" + null body acceptance.
  const forkNull = await postRaw(`/games/${created.id}/fork`, null);
  assert.equal(forkNull.status, 201);
  const forkStep1 = await postRaw(`/games/${created.id}/fork`, { step: 1, mode: "all" });
  assert.equal(forkStep1.status, 201);
  const step1Body = (await forkStep1.json()) as ForkGameResponse;
  assert.deepEqual(step1Body.forkedFrom, { game: created.id, step: 1 });
  const savedStep1 = (await (await fetch(`${base}/games/${step1Body.id}/save`)).json()) as { covel: number; steps: Step[] };
  assert.equal(savedStep1.steps.at(-1)!.call.name, "kernel@1/goto");

  // GET /start lists forkedFrom on forked games and omits it on original.
  const start = (await (await fetch(`${base}/start?language=en`)).json()) as Start;
  const origSummary = start.games.find((g) => g.id === created.id)!;
  const forkSummary = start.games.find((g) => g.id === body.id)!;
  assert.equal(origSummary.forkedFrom, undefined);
  assert.deepEqual(forkSummary.forkedFrom, body.forkedFrom);
  assert.equal(forkSummary.title, "Mist Run");

  // Delete original game + original asset via HTTP; forked game's cloned asset still returns 200 with exact PNG bytes.
  const forkAssets = (await (await fetch(`${base}/assets?game=${encodeURIComponent(body.id)}`)).json()) as { items: { id: string }[] };
  assert.equal(forkAssets.items.length, 1);
  const clonedAssetId = forkAssets.items[0]!.id;
  assert.notEqual(clonedAssetId, uploaded.id);
  assert.equal((await postRaw(`/games/${created.id}/remove`, null)).status, 200);
  assert.equal((await fetch(`${base}/assets/${uploaded.id}`, { method: "DELETE" })).status, 200);
  assert.equal(assets!.read(uploaded.id), null);
  const servedClone = await fetch(`${base}/assets/${clonedAssetId}`);
  assert.equal(servedClone.status, 200);
  assert.deepEqual(Buffer.from(await servedClone.arrayBuffer()), TINY_PNG);
});

test("HTTP POST /games/:id/fork works in --public mode with visitor isolation and memory limits", async (t) => {
  const { req, post } = await setupPublic(t, { storage: { maxGames: 2 } });

  // Unauthenticated fork is refused with 404.
  assert.equal((await post("/games/any/fork", {})).status, 404);

  // Visitor A and Visitor B each create a game.
  const resA = await post("/games", { world: "mistport", language: "en" });
  const cookieA = cookiePair(resA);
  const { id: gameA } = (await resA.json()) as { id: string };
  await post(`/games/${gameA}/call`, { name: "character@1/choose", input: { option: "apprentice" }, request: "pa1" }, { cookie: cookieA });

  const resB = await post("/games", { world: "mistport", language: "en" });
  const cookieB = cookiePair(resB);
  const { id: gameB } = (await resB.json()) as { id: string };

  // Cross-visitor isolation: Visitor B cannot fork Visitor A's game.
  assert.equal((await post(`/games/${gameA}/fork`, {}, { cookie: cookieB })).status, 404);

  // Visitor A forks their own game -> 201 and appears only in Visitor A's /start.
  const forkRes = await post(`/games/${gameA}/fork`, { mode: "line" }, { cookie: cookieA });
  assert.equal(forkRes.status, 201);
  const forked = (await forkRes.json()) as ForkGameResponse;
  assert.equal(forked.forkedFrom.game, gameA);
  const startA = (await (await req("/start", { headers: { cookie: cookieA } })).json()) as Start;
  const startB = (await (await req("/start", { headers: { cookie: cookieB } })).json()) as Start;
  assert.deepEqual(startA.games.map((g) => g.id).sort(), [gameA, forked.id].sort());
  assert.deepEqual(startA.games.find((g) => g.id === forked.id)?.forkedFrom, forked.forkedFrom);
  assert.deepEqual(startB.games.map((g) => g.id), [gameB]);

  // Storage cap enforced: Visitor A already has 2/2 games -> next fork fails with 413 save_too_large.
  const overLimit = await post(`/games/${gameA}/fork`, {}, { cookie: cookieA });
  assert.equal(overLimit.status, 413);
  assert.equal(((await overLimit.json()) as { error: { code: string } }).error.code, "save_too_large");
});

test("CLI /fork [step] forks at head or an earlier step and prints the new independent game id", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-fork-cli-"));
  clean.dir(dir);
  const games = join(dir, "games.db");

  const run = (args: string[], input: string) =>
    spawnSync(process.execPath, ["cli/play.ts", "--demo", "--games", games, "--language", "en", ...args], { input, encoding: "utf8" });

  // Create game, play two choices, test invalid /fork args, fork at head and at step 1.
  const playRes = run(
    ["--world", "mistport", "--game", "cli-orig"],
    "1\n1\n/fork nope\n/fork 999\n/fork\n/fork 1\n/quit\n",
  );
  assert.equal(playRes.status, 0, playRes.stderr);
  assert.match(playRes.stdout, /Step must be between/);
  const forkedIds = [...playRes.stdout.matchAll(/^--game (mistport-[a-z0-9-]+)$/gm)].map((m) => m[1]!);
  assert.equal(forkedIds.length, 2, `expected two forked game ids in stdout:\n${playRes.stdout}`);
  const [headForkId, step1ForkId] = forkedIds as [string, string];
  assert.notEqual(headForkId, step1ForkId);

  // Verify both forked saves exist in SQLite with accurate forkedFrom and reopen cleanly via CLI.
  const store = storageSqlite(games);
  clean.add(() => store.close());
  const kernel = createKernel({ plugins: [store, modelDemo(), ...officialPlugins], texts: officialTexts });
  const origSteps = await kernel.save("cli-orig");
  const headForkSteps = await kernel.save(headForkId);
  const step1ForkSteps = await kernel.save(step1ForkId);
  assert.deepEqual(originSchema.parse(headForkSteps[0]!.call.input).forkedFrom, { game: "cli-orig", step: origSteps.length - 1 });
  assert.deepEqual(originSchema.parse(step1ForkSteps[0]!.call.input).forkedFrom, { game: "cli-orig", step: 1 });
  assert.equal(step1ForkSteps.length, 2);

  // Delete original save and verify CLI still opens and plays the forked save cleanly.
  await kernel.remove("cli-orig");
  await store.close();
  const reopen = run(["--game", headForkId], "1\n/quit\n");
  assert.equal(reopen.status, 0, reopen.stderr);
});

test("forkGame forks an open removed-world save while external restore keeps rejecting missing worlds", async () => {
  const kernel = createKernel({
    plugins: [storageSqlite(":memory:"), modelDemo(), ...officialPlugins],
    texts: officialTexts,
    random: () => 0.5,
  });
  const world = packs.worlds.get("mistport")!;
  const { start } = await loadWorld(world.folder, "en", [], packs);
  const plugins = start.plugins.filter((p) => p !== "official.character");
  const settings = Object.fromEntries(Object.entries(start.settings ?? {}).filter(([p]) => plugins.includes(p)));
  const orig = await kernel.create({
    id: "mist-harbour-old",
    ...start,
    first: undefined,
    plugins,
    settings,
    origin: { world: "mist-harbour", extensions: [] },
  });
  await orig.resume();
  await callOk(orig, "main@1/respond", { text: "Look over the vanished quay" });

  // External restore still refuses saves whose world pack is not installed.
  const exported = await save(kernel, orig.id);
  await assert.rejects(() => restore(kernel, packs, exported), { code: "missing_pack" });

  // Forking the existing removed-world save succeeds cleanly and remains playable.
  const forked = await forkGame(kernel, packs, orig.id);
  assert.equal(forked.world, "mist-harbour");
  assert.deepEqual(forked.forkedFrom, { game: orig.id, step: orig.allSteps().at(-1)!.seq });
  assert.deepEqual(storyTexts(forked.game), storyTexts(orig));
  await callOk(forked.game, "main@1/respond", { text: "Keep exploring" });

  // Missing plugin inside a removed-world save is still refused cleanly.
  const strippedPacks = { ...packs, plugins: new Map([...packs.plugins].filter(([id]) => id !== "official.narrator")) };
  await assert.rejects(() => forkGame(kernel, strippedPacks, orig.id), { code: "missing_pack" });
});

test("syncBrowserGames preserves forkedFrom lineage on evicted public-mode saves", async (t) => {
  const records: BrowserSaveRecord[] = [
    {
      id: "mistport-fork1",
      world: "mistport",
      title: "Forked Run",
      time: "2026-05-01T10:00:00.000Z",
      stepCount: 2,
      rev: 1,
      updatedAt: 1,
      save: {
        covel: 1,
        steps: [
          { seq: 0, parent: null, time: "2026-05-01T09:00:00.000Z", call: { name: "kernel@1/create", input: { world: "mistport", extensions: [], forkedFrom: { game: "mistport-orig", step: 3 } } } },
          { seq: 1, parent: 0, time: "2026-05-01T10:00:00.000Z", call: { name: "main@1/respond", input: { text: "Hi" } } },
        ],
      },
    },
    {
      id: "mistport-plain",
      world: "mistport",
      time: "2026-05-01T08:00:00.000Z",
      stepCount: 1,
      rev: 1,
      updatedAt: 1,
      save: {
        covel: 1,
        steps: [{ seq: 0, parent: null, time: "2026-05-01T08:00:00.000Z", call: { name: "kernel@1/create", input: { world: "mistport", extensions: [], forkedFrom: { game: "", step: -1 } } } }],
      },
    },
  ];
  const prevIdb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const prevBc = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const fakeIdb = {
    open() {
      const req: Record<string, unknown> = {
        result: {
          objectStoreNames: { contains: () => true },
          transaction() {
            const tx: Record<string, unknown> = {
              objectStore: () => ({
                getAll() {
                  const r: Record<string, unknown> = { result: records };
                  queueMicrotask(() => { (r.onsuccess as (() => void) | undefined)?.(); (tx.oncomplete as (() => void) | undefined)?.(); });
                  return r;
                },
              }),
            };
            return tx;
          },
        },
      };
      queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
      return req;
    },
  };
  Object.defineProperty(globalThis, "indexedDB", { value: fakeIdb, configurable: true, writable: true });
  Object.defineProperty(globalThis, "BroadcastChannel", { value: undefined, configurable: true, writable: true });
  t.after(() => {
    if (prevIdb) Object.defineProperty(globalThis, "indexedDB", prevIdb);
    else delete (globalThis as { indexedDB?: unknown }).indexedDB;
    if (prevBc) Object.defineProperty(globalThis, "BroadcastChannel", prevBc);
    else delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
  });

  const info = { publicMode: true, games: [] } as unknown as Start;
  const issue = await syncBrowserGames(info);
  assert.equal(issue, undefined);
  assert.deepEqual(info.games.find((g) => g.id === "mistport-fork1")?.forkedFrom, { game: "mistport-orig", step: 3 });
  assert.equal(info.games.find((g) => g.id === "mistport-plain")?.forkedFrom, undefined);
});
