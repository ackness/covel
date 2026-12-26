import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, renameSync, rmSync, utimesSync } from "node:fs";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin } from "#kernel";
import { assets, type AssetInfo } from "#contracts/assets";
import { MAX_IMAGE_PROMPT, image } from "#contracts/image";
import { review } from "#contracts/review";
import { MAX_SPEECH_TEXT, speech } from "#contracts/speech";
import { transcribe } from "#contracts/transcribe";
import { generateImageAsset, generateSpeechAsset, saveModels, transcribeAudioAsset } from "../cli/models.ts";
import { findPacks } from "../cli/packs.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import { createProxyFetch, saveNetwork } from "../cli/proxy.ts";
import { readTexts } from "../cli/texts.ts";
import { MAX_PENDING_ASSETS, assetsPlugin, createAssetStore, detectAssetMime } from "../plugins/assets/index.ts";
import { generatePicture, mediaModels, synthesizeSpeech, transcribeAudio } from "../plugins/media-models/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { models, modelsSchema, testConnection } from "../plugins/models/index.ts";
import narrator from "../plugins/narrator/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { makeWav, startMockHttp, startWeb, tempDir, TINY_PNG } from "./http-harness.ts";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([12, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.from([0, 0, 0, 0])]);
const WAV = makeWav(64);
const OGG = Buffer.concat([Buffer.from("OggS"), Buffer.from([0, 2, 0, 0])]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x84]), Buffer.from("webm")]);
const MP3_ID3 = Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x00])]);
const MP3_ID3_BODY = Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0, 0, 0, 0, 16]), Buffer.alloc(16), Buffer.from([0xff, 0xfb, 0x90, 0x00])]);
const MP3_ID3V24_FOOTER = Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0x10, 0, 0, 0, 0]), Buffer.alloc(10), Buffer.from([0xff, 0xfb, 0x90, 0x00])]);
const MP3_SYNC = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]);
const sseDone = (content: string) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

test("detectAssetMime and AssetStore enforce MIME allowlist, quotas, path/symlink guards, lock recovery, and atomic rollback", async (t) => {
  // 1. Magic-byte MIME allowlist + exact-byte MSB/MPEG/ID3/SVG/HTML/ELF rejections.
  for (const [buf, mime] of [[TINY_PNG, "image/png"], [JPEG, "image/jpeg"], [WEBP, "image/webp"], [WAV, "audio/wav"], [OGG, "audio/ogg"], [WEBM, "audio/webm"], [MP3_ID3, "audio/mpeg"], [MP3_ID3_BODY, "audio/mpeg"], [MP3_ID3V24_FOOTER, "audio/mpeg"], [MP3_SYNC, "audio/mpeg"]] as const) {
    assert.equal(detectAssetMime(buf)?.mime, mime);
  }
  const corruptRiff = Buffer.from(WEBP); corruptRiff[0] = 0x52 | 0x80;
  const corruptWebp = Buffer.from(WEBP); corruptWebp[8] = 0x57 | 0x80;
  for (const unsafe of [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    Buffer.from("<!DOCTYPE html><html><script>alert(1)</script></html>"),
    Buffer.from("export default function evil() {}"),
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
    Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x88]), Buffer.from("matroska")]),
    Buffer.alloc(64, 0xff), Buffer.from([0xff, 0xfb, 0x00, 0x00]), Buffer.from([0xff, 0xfb, 0x9c, 0x00]), Buffer.from([0xff, 0xfb, 0x90, 0x02]),
    Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]),
    Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]), Buffer.alloc(16, 0xff)]),
    Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]), Buffer.from([0xff, 0xfb, 0x90, 0x02])]),
    Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0x01, 0]), Buffer.from([0xff, 0xfb, 0x90, 0x00])]),
    corruptRiff, corruptWebp,
    Buffer.from([0xd2, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]),
    Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0xd7, 0x41, 0x56, 0x45]),
    Buffer.from([0xcf, 0x67, 0x67, 0x53, 0, 2, 0, 0]), Buffer.alloc(0),
  ]) assert.equal(detectAssetMime(unsafe), null);

  // 2. Reserve, put, fail, quotas, traversal, symlinks, reload, delete, and MAX_PENDING_ASSETS.
  const dir = await tempDir(t, "covel-assets-");
  const assetsDir = join(dir, "assets");
  const store = createAssetStore(assetsDir, { maxImageBytes: 256, maxAudioBytes: 512, maxTotalBytes: 600 });
  const pending = store.reserve({ kind: "image", label: "Mio portrait", gameId: "g1" });
  assert.match(pending.id, /^asset-[a-z0-9]+$/);
  assert.equal(store.read(pending.id), null);
  for (const bad of [{ id: pending.id, data: OGG }, { id: pending.id, mime: "image/jpeg", data: TINY_PNG }, { id: pending.id, mime: "image/svg+xml", data: Buffer.from("<svg/>") }, { id: pending.id, data: "not-valid-base64!!!" }]) {
    assert.throws(() => store.put(bad as never), { code: "invalid_input" });
  }
  const ready = store.put({ id: pending.id, mime: "image/png", data: TINY_PNG.toString("base64") });
  assert.deepEqual([ready.status, ready.mime, ready.bytes, ready.label, ready.gameId], ["ready", "image/png", TINY_PNG.length, "Mio portrait", "g1"]);
  assert.throws(() => store.put({ id: pending.id, data: JPEG }), { code: "conflict" });
  assert.throws(() => store.fail({ id: pending.id, reason: "late" }), { code: "conflict" });

  const doomed = store.reserve({ kind: "audio", label: "Line 1", gameId: "g1" });
  assert.equal(store.fail({ id: doomed.id, reason: "provider timeout" }).status, "failed");
  const audio = store.put({ kind: "audio", mime: "audio/webm; codecs=opus", data: WEBM, gameId: "g2" });
  assert.equal(audio.mime, "audio/webm");
  assert.throws(() => store.put({ kind: "image", data: Buffer.concat([TINY_PNG, Buffer.alloc(300)]) }), { code: "save_too_large" });
  assert.throws(() => store.put({ kind: "audio", data: Buffer.concat([OGG, Buffer.alloc(508)]) }), /512 byte limit/);
  const oggPart = store.put({ kind: "audio", data: Buffer.concat([OGG, Buffer.alloc(392)]), gameId: "g2" });
  assert.throws(() => store.put({ kind: "audio", data: Buffer.concat([OGG, Buffer.alloc(192)]) }), /Asset storage limit reached/);
  store.delete(oggPart.id);

  for (const badId of ["../secret", "asset-a/b", "asset-..", "/etc/passwd", "plain"]) {
    assert.throws(() => store.info(badId), { code: "invalid_input" });
    assert.throws(() => store.read(badId), { code: "invalid_input" });
    assert.throws(() => store.delete(badId), { code: "invalid_input" });
  }

  // Live & broken symlink rejections (dir, index.json, blob).
  await symlink(assetsDir, join(dir, "link-assets"));
  assert.throws(() => createAssetStore(join(dir, "link-assets")), { code: "not_allowed" });
  await symlink(join(dir, "missing-dir"), join(dir, "broken-dir"));
  assert.throws(() => createAssetStore(join(dir, "broken-dir")), { code: "not_allowed" });
  await mkdir(join(dir, "broken-idx"), { recursive: true });
  await symlink(join(dir, "missing-idx.json"), join(dir, "broken-idx", "index.json"));
  assert.throws(() => createAssetStore(join(dir, "broken-idx")), { code: "not_allowed" });
  const blobDir = join(dir, "broken-blob");
  const blobStore = createAssetStore(blobDir);
  const up = blobStore.put({ kind: "image", data: TINY_PNG, label: "swap" });
  rmSync(join(blobDir, `${up.id}.png`), { force: true });
  await symlink(join(dir, "missing.png"), join(blobDir, `${up.id}.png`));
  assert.throws(() => blobStore.read(up.id), { code: "not_allowed" });

  // Reload + delete + MAX_PENDING_ASSETS cap.
  const reloaded = createAssetStore(assetsDir, { maxImageBytes: 256, maxAudioBytes: 512, maxTotalBytes: 600 });
  assert.deepEqual([reloaded.list({ gameId: "g1" }).items.length, reloaded.list({ kind: "audio", status: "ready" }).items.length, reloaded.list().totalBytes], [2, 1, TINY_PNG.length + WEBM.length]);
  reloaded.delete(ready.id);
  assert.equal(reloaded.info(ready.id), null);
  assert.throws(() => reloaded.delete(ready.id), { code: "not_found" });

  assert.equal(MAX_PENDING_ASSETS, 64);
  const capped = createAssetStore(":memory:", { maxPending: 2 });
  const p1 = capped.reserve({ kind: "image" }), p2 = capped.reserve({ kind: "audio" });
  assert.throws(() => capped.reserve({ kind: "image" }), { code: "save_too_large" });
  capped.put({ id: p1.id, data: TINY_PNG });
  const p3 = capped.reserve({ kind: "image" });
  capped.fail({ id: p2.id, reason: "timeout" });
  capped.reserve({ kind: "image" });
  capped.delete(p3.id);
  assert.equal(capped.reserve({ kind: "image" }).status, "pending");

  // 3. Live lock protection, dead-PID recovery, commit-point rename rollback, post-rename lstat tolerance, and blob delete rollback.
  const shared = join(dir, "shared"), lockFile = join(shared, ".covel-assets.lock"), sharedIndex = join(shared, "index.json");
  let enteredRename = false;
  const storeB = createAssetStore(shared, { maxTotalBytes: TINY_PNG.length, lockTimeoutMs: 80 });
  const storeA = createAssetStore(shared, {
    maxTotalBytes: TINY_PNG.length,
    fs: {
      renameSync(from, to) {
        if (String(to) === sharedIndex && !enteredRename) {
          enteredRename = true;
          const stale = new Date(Date.now() - 60_000);
          utimesSync(lockFile, stale, stale);
          assert.throws(() => storeB.put({ kind: "image", data: TINY_PNG }), { code: "conflict" });
        }
        return renameSync(from, to);
      },
    },
  });
  const first = storeA.put({ kind: "image", data: TINY_PNG, label: "first" });
  assert.equal(enteredRename, true);
  assert.throws(() => storeB.put({ kind: "image", data: TINY_PNG }), /Asset storage limit reached/);
  assert.deepEqual(createAssetStore(shared, { maxTotalBytes: TINY_PNG.length }).read(first.id)?.bytes, TINY_PNG);

  const dead = spawnSync(process.execPath, ["-e", ""]);
  await writeFile(lockFile, `${dead.pid}:${Date.now()}:dead`);
  assert.equal(createAssetStore(shared, { maxTotalBytes: TINY_PNG.length * 4 }).reserve({ kind: "image" }).status, "pending");

  const txDir = join(dir, "tx"), txIndex = join(txDir, "index.json");
  let failIdx = false, failBlobRm = false;
  const txStore = createAssetStore(txDir, {
    fs: {
      renameSync(f, to) { if (failIdx && String(to) === txIndex) throw Object.assign(new Error("EIO idx"), { code: "EIO" }); return renameSync(f, to); },
      rmSync(p, o) { if (failBlobRm && String(p).endsWith(".png")) throw Object.assign(new Error("EIO rm"), { code: "EIO" }); return rmSync(p, o); },
    },
  });
  const saved = txStore.put({ kind: "image", data: TINY_PNG, label: "keep" });
  const txPend = txStore.reserve({ kind: "audio", label: "pend" });
  failIdx = true;
  assert.throws(() => txStore.put({ kind: "image", data: TINY_PNG }), /EIO idx/);
  assert.throws(() => txStore.reserve({ kind: "image" }), /EIO idx/);
  assert.throws(() => txStore.fail({ id: txPend.id, reason: "x" }), /EIO idx/);
  assert.throws(() => txStore.delete(saved.id), /EIO idx/);
  failIdx = false;
  assert.equal((await readdir(txDir)).filter((n) => n.endsWith(".png")).length, 1);
  assert.equal(createAssetStore(txDir).list().items.length, 2);

  failBlobRm = true;
  assert.throws(() => txStore.delete(saved.id), /EIO rm/);
  failBlobRm = false;
  assert.deepEqual([createAssetStore(txDir).info(saved.id)?.status, createAssetStore(txDir).list().totalBytes], ["ready", TINY_PNG.length]);

  const psDir = join(dir, "post-stat"), psIndex = join(psDir, "index.json");
  let triggerStat = false;
  const psStore = createAssetStore(psDir, {
    fs: {
      renameSync(f, to) { const r = renameSync(f, to); if (String(to) === psIndex) triggerStat = true; return r; },
      lstatSync(p) { if (triggerStat && p === psIndex) { triggerStat = false; throw Object.assign(new Error("EIO post"), { code: "EIO" }); } return lstatSync(p); },
    },
  });
  const committed = psStore.put({ kind: "image", data: TINY_PNG, label: "ok", tags: ["Sprite", "Dara", "sprite"] });
  assert.deepEqual(createAssetStore(psDir).read(committed.id)?.bytes, TINY_PNG);
  assert.deepEqual(createAssetStore(psDir).info(committed.id)?.tags, ["Sprite", "Dara", "sprite"]);
  assert.equal(createAssetStore(psDir).list({ tag: "dara" }).items.length, 1);
  assert.equal(createAssetStore(psDir).list({ tag: "missing" }).items.length, 0);
});

test("late-arriving assets across branches/restore and sandboxed assets@1 contract boundaries", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-assets-flow-");
  const db = join(dir, "games.db"), assetsDir = join(dir, "assets");
  const store = createAssetStore(assetsDir);
  let reservedId = "";
  const illustrator = definePlugin({ id: "test.illustrator", uses: { assets } }).provide(review, {
    async review({ news }, ctx) {
      if (!news.includes("paint")) return null;
      const info = await ctx.use.assets.reserve({ kind: "image", label: "Harbour sketch" });
      reservedId = info.id;
      await ctx.show({ type: "card", title: "Illustration", image: info.id });
      return null;
    },
  });
  const { plugins: official, texts } = await loadPlugins();
  const makeKernel = (s = store) => { const sq = storageSqlite(db); clean.add(() => sq.close()); return createKernel({ plugins: [sq, assetsPlugin(s), modelDemo(), illustrator, ...official], texts }); };
  const kernel = makeKernel();
  const game = await kernel.create({ id: "g", main: "official.narrator", plugins: ["official.narrator", "test.illustrator"], settings: { "official.narrator": { world: "By the sea." } } });
  await game.resume();
  const beforePaint = game.steps().at(-1)!.seq;
  assert.ok((await game.call("main@1/respond", { text: "Please paint the lighthouse" })).ok);
  const paintSeq = game.steps().at(-1)!.seq;
  assert.ok((await game.call("main@1/respond", { text: "Walk away" })).ok);
  assert.ok((await game.call("kernel@1/goto", { step: beforePaint })).ok);
  assert.ok((await game.call("main@1/respond", { text: "Read quietly" })).ok);
  store.put({ id: reservedId, mime: "image/webp", data: WEBP });
  assert.equal(game.steps().some((s) => s.shows.some((sh) => sh.block.type === "card" && sh.block.image === reservedId)), false);
  assert.ok((await game.call("kernel@1/goto", { step: paintSeq })).ok);
  assert.equal((await makeKernel(createAssetStore(assetsDir)).open("g")).steps().some((s) => s.shows.some((sh) => sh.block.type === "card" && sh.block.image === reservedId)), true);
  assert.equal((await makeKernel(createAssetStore(assetsDir)).restore("copy", await kernel.save("g"))).steps().some((s) => s.shows.some((sh) => sh.block.type === "card" && sh.block.image === reservedId)), true);

  // Sandboxed external plugin can reserve/put/info assets@1, while SVG and player-only delete stay blocked.
  const packsDir = join(dir, "packs"), packDir = join(packsDir, "painter");
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, "plugin.json"), JSON.stringify({ id: "ann.painter", title: { en: "Painter" }, summary: { en: "Asset test" }, uses: ["assets@1"] }));
  await writeFile(join(packDir, "index.ts"), `import { definePlugin, main, view } from "#kernel"; import { assets } from "#contracts/assets"; import { z } from "zod";
export default definePlugin({ id: "ann.painter", uses: { assets }, state: { last: z.string().nullable().default(null) } })
  .provide(main, { takeOver: async () => null, async respond({ text }, ctx) {
    if (text === "svg") { await ctx.use.assets.put({ kind: "image", data: "${Buffer.from("<svg/>").toString("base64")}" }); return null; }
    if (text === "delete") { const id = await ctx.state.get("last"); if (id) await ctx.use.assets.delete({ id }); return null; }
    const p = await ctx.use.assets.reserve({ kind: "image", label: text });
    const r = await ctx.use.assets.put({ id: p.id, mime: "image/png", data: "${TINY_PNG.toString("base64")}" });
    await ctx.state.set("last", r.id); await ctx.show({ type: "card", title: text, image: r.id }); return null;
  }})
  .provide(view, { async show(_, ctx) { const id = await ctx.state.get("last"); if (!id) return []; const info = await ctx.use.assets.info({ id }); return info ? [{ place: "panel", block: { type: "card", title: info.status, image: info.id } }] : []; } });`);
  await writeFile(join(packDir, "world.json"), JSON.stringify({ title: { en: "Painter World" }, main: "ann.painter", plugins: ["ann.painter"] }));
  await writeFile(join(dir, "trusted.json"), JSON.stringify({ "ann.painter": consent(snapshot(packDir).digest, ["assets@1"]) }));

  const prog = await createProgram({ games: join(dir, "sb.db"), packs: packsDir, models: join(dir, "none.json") });
  clean.add(() => prog.close());
  const sbGame = await prog.kernel.create({ id: "sb", main: "ann.painter", plugins: ["ann.painter"] });
  await sbGame.resume();
  assert.ok((await sbGame.call("main@1/respond", { text: "Sunset" })).ok);
  const item = prog.assets.list().items[0]!;
  assert.deepEqual([item.status, item.mime, prog.assets.read(item.id)?.bytes], ["ready", "image/png", TINY_PNG]);
  const badSvg = await sbGame.call("main@1/respond", { text: "svg" });
  assert.equal(!badSvg.ok && badSvg.error.code, "invalid_input");
  const badDel = await sbGame.call("main@1/respond", { text: "delete" });
  assert.equal(!badDel.ok && badDel.error.code, "not_allowed");
  assert.ok((await sbGame.call("assets@1/delete", { id: item.id })).ok);
  assert.equal(prog.assets.info(item.id), null);
});

test("generatePicture & synthesizeSpeech providers, ambient key isolation, validation, error scrubbing, and byte caps", async (t) => {
  assert.equal(modelsSchema.safeParse({ providers: { oai: { type: "openai" } }, text: { default: "oai/gpt-4o-mini", speech: "oai/tts-1" } }).success, true);
  process.env.OPENAI_API_KEY = "ambient-openai-must-not-leak";
  process.env.OPENAI_BASE_URL = "https://ambient.invalid/v1";
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "ambient-google-must-not-leak";
  process.env.TEST_MEDIA_SECRET_KEY = "media-secret-key-9876543210";
  t.after(() => { delete process.env.OPENAI_API_KEY; delete process.env.OPENAI_BASE_URL; delete process.env.GOOGLE_GENERATIVE_AI_API_KEY; delete process.env.TEST_MEDIA_SECRET_KEY; });

  // 1. OpenAI, compat, Google images + OpenAI speech + OpenAI testConnection (/v1/responses) with zero ambient key leak.
  const pngB64 = TINY_PNG.toString("base64");
  const seen: { url: string; auth: string; gKey: string }[] = [];
  const fakeFetch: typeof fetch = async (u, i) => {
    const h = new Headers(i?.headers);
    seen.push({ url: String(u), auth: h.get("authorization") ?? "", gKey: h.get("x-goog-api-key") ?? "" });
    if (String(u).endsWith("/audio/speech")) return new Response(new Uint8Array(WAV), { status: 200, headers: { "content-type": "audio/wav" } });
    if (String(u).endsWith("/responses")) return new Response(JSON.stringify({ id: "r1", object: "response", created_at: 0, model: "gpt-4o-mini", status: "completed", output: [{ type: "message", id: "m1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "OK", annotations: [] }] }], usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = String(u).includes(":generateContent") ? { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }] } }] } : { data: [{ b64_json: pngB64 }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const cfg = {
    providers: { oai: { type: "openai" as const }, compat: { type: "openai-compatible" as const, url: "http://compat.test/v1" }, goog: { type: "google" as const } },
    text: { default: "oai/gpt-4o-mini", image: "oai/gpt-image-1", compatImg: "compat/flux-1", googImg: "goog/gemini-2.5-flash-image", speech: "oai/tts-1" },
  };
  const i1 = await generatePicture(cfg, { prompt: "Lantern", size: "1024x1024" }, { fetch: fakeFetch });
  const i2 = await generatePicture(cfg, { prompt: "Pier", purpose: "compatImg" }, { fetch: fakeFetch });
  const i3 = await generatePicture(cfg, { prompt: "Fog", aspectRatio: "16:9", purpose: "googImg" }, { fetch: fakeFetch });
  const s1 = await synthesizeSpeech(cfg, { text: "Lanterns glow.", voice: "nova", format: "wav" }, { fetch: fakeFetch });
  const conn = await testConnection({ provider: "oai", type: "openai", model: "gpt-4o-mini", apiKey: "oai-conn-secret-123456", fetch: fakeFetch });
  assert.deepEqual(seen.map((x) => [x.url, x.auth, x.gKey]), [
    ["https://api.openai.com/v1/images/generations", "Bearer", ""],
    ["http://compat.test/v1/images/generations", "", ""],
    ["https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent", "", ""],
    ["https://api.openai.com/v1/audio/speech", "Bearer", ""],
    ["https://api.openai.com/v1/responses", "Bearer oai-conn-secret-123456", ""],
  ]);
  for (const r of [i1, i2, i3]) assert.deepEqual([r.pending, r.mime, Buffer.from(r.imageBase64!, "base64")], [false, "image/png", TINY_PNG]);
  assert.deepEqual([s1.model, s1.mime, Buffer.from(s1.audioBase64!, "base64"), conn], ["oai/tts-1", "audio/wav", WAV, { ok: true }]);

  // 2. Missing roles (incl. purpose: "default") and unsupported providers refuse with 0 hits & 0 assets.
  let hits = 0;
  const store = createAssetStore(":memory:");
  for (const purpose of ["image", "default"]) {
    await assert.rejects(generatePicture({ providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/m" } }, { prompt: "x", purpose }, { assets: store, fetch: async () => { hits++; return new Response(); } }), { code: "unavailable" });
    await assert.rejects(synthesizeSpeech({ providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/m" } }, { text: "x", purpose }, { assets: store, fetch: async () => { hits++; return new Response(); } }), { code: "unavailable" });
  }
  await assert.rejects(generatePicture({ providers: { c: { type: "anthropic" } }, text: { default: "c/m", image: "c/i" } }, { prompt: "x" }, { assets: store, fetch: async () => { hits++; return new Response(); } }), /does not support image/);
  for (const type of ["anthropic", "google"] as const) {
    await assert.rejects(synthesizeSpeech({ providers: { p: { type } }, text: { default: "p/m", speech: "p/s" } }, { text: "x" }, { assets: store, fetch: async () => { hits++; return new Response(); } }), /does not support speech/);
  }
  assert.deepEqual([hits, store.list().items.length], [0, 0]);

  // 3. Corrupt WebP & SVG rejected for images; 10 bogus MP3/MSB/HTML payloads rejected & 2 valid ID3 accepted for speech.
  const corruptRiff = Buffer.from(WEBP); corruptRiff[0] = 0x52 | 0x80;
  const corruptWebp = Buffer.from(WEBP); corruptWebp[8] = 0x57 | 0x80;
  const okWebp = await generatePicture({ providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/m", image: "oai/i" } }, { prompt: "ok" }, { assets: store, fetch: async () => new Response(JSON.stringify({ data: [{ b64_json: WEBP.toString("base64") }] }), { status: 200, headers: { "content-type": "application/json" } }) });
  assert.equal(okWebp.mime, "image/webp");
  for (const bad of [Buffer.from("<svg><script>alert(1)</script></svg>"), corruptRiff, corruptWebp]) {
    await assert.rejects(generatePicture({ providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/m", image: "oai/i" } }, { prompt: "bad" }, { assets: store, fetch: async () => new Response(JSON.stringify({ data: [{ b64_json: bad.toString("base64") }] }), { status: 200, headers: { "content-type": "application/json" } }) }), /unsupported image/i);
  }
  const badAudio = [Buffer.from("<html>no</html>"), Buffer.alloc(64, 0xff), Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]), Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]), Buffer.alloc(16, 0xff)]), Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 1, 0]), Buffer.from([0xff, 0xfb, 0x90, 0])]), Buffer.from([0xff, 0xfb, 0x90, 2]), Buffer.from([0xd2, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), Buffer.from([0xcf, 0x67, 0x67, 0x53, 0, 2, 0, 0]), TINY_PNG];
  for (const payload of badAudio) {
    await assert.rejects(synthesizeSpeech({ providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/m", speech: "oai/s" } }, { text: "bad" }, { assets: store, fetch: async () => new Response(new Uint8Array(payload), { status: 200, headers: { "content-type": "audio/mpeg" } }) }), /unsupported audio/);
  }
  for (const valid of [MP3_ID3, MP3_ID3V24_FOOTER]) {
    assert.equal((await synthesizeSpeech({ providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/m", speech: "oai/s" } }, { text: "ok" }, { fetch: async () => new Response(new Uint8Array(valid), { status: 200, headers: { "content-type": "audio/mpeg" } }) })).mime, "audio/mpeg");
  }

  // 4. Persisted disk 401 scrubbing (sync image, async image, speech), 503 retryable, and mid-stream byte caps (7 MiB image / 15 MiB speech).
  const proxySecret = "media-proxy-pass-xyz789";
  const diskDir = await tempDir(t, "covel-media-401-");
  const diskStore = createAssetStore(diskDir);
  const err401Fetch: typeof fetch = async () => new Response(JSON.stringify({ error: { message: `bad key ...3210 via ${proxySecret}` } }), { status: 401, headers: { "content-type": "application/json" } });
  const mediaSource = () => ({ config: { providers: { oai: { type: "openai" as const, url: "http://127.0.0.1:1/v1", key: "TEST_MEDIA_SECRET_KEY" } }, text: { default: "oai/m", image: "oai/i", speech: "oai/s" } }, scrub: (s: string) => s.replaceAll(proxySecret, "***") });

  await assert.rejects(generatePicture(mediaSource, { prompt: "x", label: "img-sync" }, { assets: diskStore, fetch: err401Fetch }), (e: { message?: string }) => /HTTP 401/.test(e.message ?? "") && !/3210|media-se|543210|xyz789|bad key/i.test(e.message ?? ""));
  const asyncFail = await generatePicture(mediaSource, { prompt: "x", label: "img-async", async: true }, { assets: diskStore, allowAsync: true, fetch: err401Fetch });
  await asyncFail.done;
  await assert.rejects(synthesizeSpeech(mediaSource, { text: "x", label: "tts-sync" }, { assets: diskStore, fetch: err401Fetch }), (e: { message?: string }) => /HTTP 401/.test(e.message ?? "") && !/3210|media-se|543210|xyz789|bad key/i.test(e.message ?? ""));
  const reopened = createAssetStore(diskDir);
  for (const lbl of ["img-sync", "img-async", "tts-sync"]) {
    const f = reopened.list().items.find((i) => i.label === lbl)!;
    assert.equal(f.status, "failed");
    assert.match(f.reason ?? "", /authentication failed \(HTTP 401\)/);
  }
  assert.doesNotMatch(readFileSync(join(diskDir, "index.json"), "utf8"), /3210|media-se|543210|xyz789|bad key/i);

  await assert.rejects(synthesizeSpeech({ providers: { oai: { type: "openai", url: "http://127.0.0.1:1/v1" } }, text: { default: "oai/m", speech: "oai/s" } }, { text: "503" }, { fetch: async () => new Response(JSON.stringify({ error: { message: "busy ...3210" } }), { status: 503, headers: { "content-type": "application/json" } }) }), (e: { code?: string; retryable?: boolean; message?: string }) => e.code === "unavailable" && e.retryable === true && !(e.message ?? "").includes("3210"));

  const mkStream = (chunks: number, ct: string) => {
    let pulled = 0;
    const mb = Buffer.alloc(1024 * 1024, 0x41);
    return { pulled: () => pulled, fetch: (async () => new Response(new ReadableStream({ pull(c) { if (++pulled > chunks) c.close(); else c.enqueue(mb); } }), { status: 200, headers: { "content-type": ct } })) as typeof fetch };
  };
  const imgStream = mkStream(12, "application/json");
  await assert.rejects(generatePicture({ providers: { oai: { type: "openai", url: "http://s.test/v1" } }, text: { default: "oai/m", image: "oai/i" } }, { prompt: "big" }, { fetch: imgStream.fetch }), { code: "save_too_large" });
  assert.ok(imgStream.pulled() <= 9);
  const ttsStream = mkStream(20, "audio/mpeg");
  await assert.rejects(synthesizeSpeech({ providers: { oai: { type: "openai", url: "http://s.test/v1" } }, text: { default: "oai/m", speech: "oai/s" } }, { text: "big" }, { fetch: ttsStream.fetch }), { code: "save_too_large" });
  assert.ok(ttsStream.pulled() <= 17);
});

test("in-kernel image@1 & speech@1: no auto-triggers, async undo/branch/close, game.stop cancel, and A10 proxy routing", async (t) => {
  const clean = cleanup(t);
  let releaseReady!: () => void, releaseFail!: () => void, closeArrived!: () => void, releaseClose!: () => void, speechArrived!: () => void;
  const readyGate = new Promise<void>((r) => { releaseReady = r; });
  const failGate = new Promise<void>((r) => { releaseFail = r; });
  const closeArrivedP = new Promise<void>((r) => { closeArrived = r; });
  const closeGate = new Promise<void>((r) => { releaseClose = r; });
  const speechArrivedP = new Promise<void>((r) => { speechArrived = r; });
  clean.add(() => releaseClose());
  let imgCalls = 0, speechCalls = 0, stallSpeech = false;

  const mock = await startMockHttp(clean, async (req, res, raw) => {
    const path = req.url ?? "";
    if (path.endsWith("/chat/completions")) { res.writeHead(200, { "content-type": "text/event-stream" }).end(sseDone("Mist drifts over the wooden jetty.")); return; }
    if (path.endsWith("/audio/speech")) {
      speechCalls++;
      const body = raw.length ? JSON.parse(raw.toString("utf8")) as { instructions?: string; model?: string } : {};
      if (body.model === "strict-tts" && body.instructions) { res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "unknown field instructions" } })); return; }
      if (stallSpeech) { speechArrived(); res.on("close", () => { if (!res.writableEnded) res.destroy(); }); return; }
      res.writeHead(200, { "content-type": "audio/wav" }).end(WAV);
      return;
    }
    if (path.endsWith("/audio/transcriptions")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: "Inspect the fourth bell.", language: "en" }));
      return;
    }
    if (path.endsWith("/images/generations")) {
      const n = ++imgCalls;
      if (n === 1) await readyGate;
      else if (n === 2) { await failGate; res.writeHead(500).end("upstream image failure"); return; }
      else if (n === 3) { closeArrived(); await closeGate; }
      const b = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      void b;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64") }] }));
      return;
    }
    res.writeHead(404).end();
  });

  // 1. createProgram wires assets into models: turns never trigger image/speech; async image survives undo/branch, fails cleanly, and cancels on prog.close(); speech@1/speak works + cancels cleanly on game.stop().
  const dir = await tempDir(clean, "covel-prog-media-");
  const modelsPath = join(dir, "models.json");
  saveModels(modelsPath, {
    providers: [{ name: "oai", type: "openai-compatible", url: `${mock.url}/v1` }, { name: "tts", type: "openai", url: `${mock.url}/v1` }],
    text: { default: "oai/chat", image: "oai/img", speech: "tts/gpt-4o-mini-tts", localTts: "oai/strict-tts", transcribe: "oai/asr-flash" },
  });
  const prog = await createProgram({ games: join(dir, "games.db"), models: modelsPath, packs: join(dir, "packs") });
  clean.add(() => prog.close());
  const world = await loadWorld(mistHarbourFolder, "en");
  const game = await prog.kernel.create({ id: "prog-media", ...world.start });
  assert.equal((await game.call("main@1/respond", { text: "Inspect the pier." })).ok, true);
  assert.deepEqual([imgCalls, speechCalls], [0, 0]);

  // Explicit speech@1/speak (expressive emotion + strict openai-compatible 400 fallback), transcribe@1, image tags, and game.stop() mid-flight leaving 0 pending assets.
  const sp1 = await game.call(speech.methods.speak ? "speech@1/speak" : "", { text: "Fog clears.", voice: "shimmer", emotion: "whisper", format: "wav" });
  const sp2 = await game.call("speech@1/speak", { text: "Bell rings.", emotion: "tense", format: "wav", purpose: "localTts" });
  assert.ok(sp1.ok && sp2.ok);
  assert.deepEqual(prog.assets.read((sp1.value as { asset: string }).asset)?.bytes, WAV);
  assert.equal(prog.assets.info((sp2.value as { asset: string }).asset)?.status, "ready");
  const tr1 = await game.call(transcribe.methods.transcribe ? "transcribe@1/transcribe" : "", { audioBase64: WAV.toString("base64"), language: "en-US" });
  assert.ok(tr1.ok);
  assert.equal((tr1.value as { text: string }).text, "Inspect the fourth bell.");
  assert.equal((await game.call("transcribe@1/transcribe", { audioBase64: Buffer.from("<svg/>").toString("base64") })).ok, false);
  assert.equal((await game.call("transcribe@1/transcribe", { audioBase64: "not*valid!base64" })).ok, false);
  assert.equal((await game.call("transcribe@1/transcribe", { audioBase64: WAV.toString("base64"), mime: "audio/ogg" })).ok, false);
  const m4a = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypM4A "), Buffer.alloc(8)]);
  const mp4Audio = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.from("moov....soun")]);
  const mp4Video = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.from("moov....vide")]);
  assert.deepEqual([detectAssetMime(m4a)?.mime, detectAssetMime(mp4Audio)?.mime, detectAssetMime(mp4Video)], ["audio/mp4", "audio/mp4", null]);
  const proxyFetch = createProxyFetch({ directOnly: true, noProxy: [] });
  const trDirect = await transcribeAudio(
    { providers: { oai: { type: "openai-compatible", url: `${mock.url}/v1` } }, text: { default: "oai/chat", transcribe: "oai/asr" } },
    { audio: WAV, mime: "audio/wav" },
    { fetch: proxyFetch },
  );
  assert.equal(trDirect.text, "Inspect the fourth bell.");
  // Empty env var falls back cleanly to saved key (parity with plugins/models).
  const prevEmptyEnv = process.env.COVEL_EMPTY_MEDIA_KEY_TEST;
  process.env.COVEL_EMPTY_MEDIA_KEY_TEST = "";
  try {
    const trSaved = await transcribeAudio(
      () => ({ config: { providers: { oai: { type: "openai-compatible", url: `${mock.url}/v1`, key: "COVEL_EMPTY_MEDIA_KEY_TEST" } }, text: { default: "oai/chat", transcribe: "oai/asr" } }, keys: { oai: { url: `${mock.url}/v1`, key: "saved-file-key" } } }),
      { audio: WAV },
    );
    assert.equal(trSaved.text, "Inspect the fourth bell.");
  } finally {
    if (prevEmptyEnv === undefined) delete process.env.COVEL_EMPTY_MEDIA_KEY_TEST;
    else process.env.COVEL_EMPTY_MEDIA_KEY_TEST = prevEmptyEnv;
  }
  assert.ok(mediaModels({ providers: { oai: { type: "openai-compatible", url: `${mock.url}/v1` } }, text: { default: "oai/chat" } }).provides.has("transcribe@1"));

  stallSpeech = true;
  const cancellingSpeech = game.call("speech@1/speak", { text: "Cancel mid-flight" });
  await speechArrivedP;
  game.stop();
  assert.equal((await cancellingSpeech).ok, false);
  assert.equal(prog.assets.list({ status: "pending" }).items.length, 0);
  stallSpeech = false;

  // Async image: pending -> undo & branch -> ready without mutating branch; 2nd fails; 3rd fails on prog.close().
  const g1 = await game.call("image@1/generate", { prompt: "Foggy dock", async: true });
  assert.ok(g1.ok);
  const out1 = g1.value as { asset: string; pending: boolean };
  assert.equal(out1.pending && prog.assets.info(out1.asset)?.status === "pending", true);
  assert.equal((await game.call("kernel@1/undo", null)).ok, true);
  assert.equal((await game.call("main@1/respond", { text: "Turn inland." })).ok, true);
  const branchSteps = game.steps().length;
  releaseReady();
  for (let i = 0; i < 40 && prog.assets.info(out1.asset)?.status === "pending"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual([prog.assets.info(out1.asset)?.status, prog.assets.read(out1.asset)?.bytes, game.steps().length], ["ready", TINY_PNG, branchSteps]);

  const g2 = await game.call("image@1/generate", { prompt: "Broken", async: true });
  assert.ok(g2.ok);
  const out2 = g2.value as { asset: string };
  releaseFail();
  for (let i = 0; i < 40 && prog.assets.info(out2.asset)?.status === "pending"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(prog.assets.info(out2.asset)?.status, "failed");

  const g3 = await game.call("image@1/generate", { prompt: "Held", async: true });
  assert.ok(g3.ok);
  const out3 = g3.value as { asset: string };
  await closeArrivedP;
  await prog.close();
  assert.equal(prog.assets.info(out3.asset)?.status, "failed");

  // 2. A10 HTTP proxy routing + 407 credential scrubbing for BOTH generateImageAsset and generateSpeechAsset.
  const proxyPass = "media-proxy-secret-42";
  const expectedAuth = `Basic ${Buffer.from(`alice:${proxyPass}`).toString("base64")}`;
  let proxyHits = 0;
  const proxy = await startMockHttp(clean, (req, res, body) => {
    proxyHits++;
    if (req.headers["proxy-authorization"] !== expectedAuth) { res.writeHead(407).end(`Rejected ${proxyPass}`); return; }
    const target = new URL(req.url!);
    const up = httpRequest({ hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: req.method, headers: { ...req.headers, host: target.host } }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers); upRes.pipe(res);
    });
    up.end(body);
  });
  const pModels = join(dir, "proxy-models.json");
  saveModels(pModels, { providers: [{ name: "oai", type: "openai", url: `${mock.url}/v1`, apiKey: "local-test-key" }], text: { default: "oai/m", image: "oai/i", speech: "oai/s" } });
  saveNetwork(pModels, { proxyUrl: proxy.url, noProxy: [], useEnv: false, username: "alice", password: proxyPass });
  const pStore = createAssetStore(":memory:");
  const pImg = await generateImageAsset(pModels, { prompt: "Via proxy", async: true }, { assets: pStore });
  await pImg.done;
  const pTts = await generateSpeechAsset(pModels, { text: "Via proxy", format: "wav" }, { assets: pStore });
  assert.deepEqual([proxyHits, pStore.read(pImg.asset!)?.bytes, pStore.read(pTts.asset!)?.bytes], [2, TINY_PNG, WAV]);

  saveNetwork(pModels, { proxyUrl: proxy.url, noProxy: [], useEnv: false, username: "alice", password: "wrong-proxy-password-999" });
  const failImg = await generateImageAsset(pModels, { prompt: "Fail", async: true }, { assets: pStore });
  await failImg.done;
  assert.equal(pStore.info(failImg.asset!)?.status === "failed" && !/media-proxy-secret-42|wrong-proxy-password-999/.test(pStore.info(failImg.asset!)?.reason ?? ""), true);
  await assert.rejects(generateSpeechAsset(pModels, { text: "Fail", format: "wav" }, { assets: pStore }), (e: { message?: string }) => !/media-proxy-secret-42|wrong-proxy-password-999/.test(e.message ?? ""));
});

test("web /assets, /image, and /speech enforce auth, CSRF, MIME/length caps, publicMode 403, and clean server.close shutdown", async (t) => {
  const clean = cleanup(t);
  const mock = await startMockHttp(clean, async (req, res) => {
    if (req.url?.endsWith("/images/generations")) { await new Promise((r) => setTimeout(r, 25)); res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: TINY_PNG.toString("base64") }] })); return; }
    if (req.url?.endsWith("/audio/speech")) { res.writeHead(200, { "content-type": "audio/wav" }).end(WAV); return; }
    if (req.url?.endsWith("/audio/transcriptions")) { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: "Listen to the tide bell.", language: "en" })); return; }
    res.writeHead(404).end();
  });

  const dir = await tempDir(clean, "covel-media-web-");
  const modelsPath = join(dir, "models.json");
  const packs = findPacks({});
  const store = createAssetStore(join(dir, "assets"), { maxImageBytes: 256, maxAudioBytes: 4096, maxTotalBytes: 8192 });
  const kernel = createKernel({ plugins: [storageMemory(), assetsPlugin(store)] });
  const auth = { authorization: `Basic ${Buffer.from("user:secret-web-password").toString("base64")}` };
  const web = await startWeb(clean, { kernel, assets: store, packs, hasModel: false, modelsPath, password: "secret-web-password" });
  const pub = await startWeb(clean, { public: await createPublicVisitors({}) });

  // 1. Before image/speech config: /start flags false, POST /image & /speech refuse purpose:"default" with 0 assets.
  const s0 = (await web.get("/start", auth)).body;
  assert.deepEqual([s0.hasImage, s0.hasSpeech], [false, false]);
  assert.equal((await web.post("/image", { prompt: "No", purpose: "default" }, auth)).status >= 400, true);
  assert.equal((await web.post("/speech", { text: "No", purpose: "default" }, auth)).status >= 400, true);
  assert.equal(store.list().items.length, 0);

  // 2. /assets/:id 202 pending -> 200 ready (strict headers) -> 409 failed -> upload validation & DELETE.
  const pend = store.reserve({ kind: "image", label: "Sketch", gameId: "g1" });
  assert.equal((await fetch(`${web.base}/assets/${pend.id}`, { headers: auth })).status, 202);
  assert.equal((await web.get(`/assets/${pend.id}/info`, auth)).body.status, "pending");
  store.put({ id: pend.id, data: TINY_PNG });
  const rPng = await fetch(`${web.base}/assets/${pend.id}`, { headers: auth });
  assert.deepEqual([rPng.status, rPng.headers.get("content-type"), rPng.headers.get("x-content-type-options"), rPng.headers.get("content-disposition"), rPng.headers.get("content-security-policy")], [200, "image/png", "nosniff", "inline", "default-src 'none'"]);
  assert.deepEqual(Buffer.from(await rPng.arrayBuffer()), TINY_PNG);

  const broken = store.reserve({ kind: "image", gameId: "g1" });
  store.fail({ id: broken.id, reason: "network" });
  assert.equal((await fetch(`${web.base}/assets/${broken.id}`, { headers: auth })).status, 409);

  const upOk = await fetch(`${web.base}/assets/upload?game=g1&label=Mio`, { method: "POST", headers: { ...auth, "content-type": "image/png" }, body: TINY_PNG });
  assert.equal(upOk.status, 200);
  const upId = ((await upOk.json()) as AssetInfo).id;
  for (const [ct, payload, st] of [["image/svg+xml", Buffer.from("<svg/>"), 400], ["text/html", Buffer.from("<html/>"), 400], ["image/png", Buffer.from("<svg/>"), 400], ["application/octet-stream", OGG, 400], ["image/png", Buffer.concat([TINY_PNG, Buffer.alloc(300)]), 413]] as const) {
    assert.equal((await fetch(`${web.base}/assets/upload?game=g1`, { method: "POST", headers: { ...auth, "content-type": ct }, body: payload })).status, st, ct);
  }
  assert.equal((await fetch(`${web.base}/assets/upload?game=g1`, { method: "POST", headers: { ...auth, "content-type": "image/png", "sec-fetch-site": "cross-site" }, body: TINY_PNG })).status, 403);
  assert.equal((await fetch(`${web.base}/assets/${upId}`, { method: "DELETE", headers: auth })).status, 200);
  assert.equal((await fetch(`${web.base}/assets/${upId}`, { headers: auth })).status, 404);

  // 3. Configure image + speech + transcribe -> auth, CSRF, validation, 202 async image (with tags) + 200 speech + 200 transcribe + /assets serving + publicMode 403.
  saveModels(modelsPath, { providers: [{ name: "oai", type: "openai", url: `${mock.url}/v1` }], text: { default: "oai/m", image: "oai/gpt-image-1", speech: "oai/tts-1", transcribe: "oai/whisper-1" } });
  const s1 = (await web.get("/start", auth)).body;
  assert.deepEqual([s1.hasImage, s1.hasSpeech, s1.hasTranscribe], [true, true, true]);
  const wavBody = new Uint8Array(WAV);
  assert.equal((await fetch(`${web.base}/transcribe`, { method: "POST", headers: { "content-type": "audio/wav" }, body: wavBody })).status, 401);
  assert.equal((await fetch(`${web.base}/transcribe`, { method: "POST", headers: { ...auth, "content-type": "audio/wav", "sec-fetch-site": "cross-site" }, body: wavBody })).status, 403);
  assert.equal((await fetch(`${web.base}/transcribe`, { method: "POST", headers: { ...auth, "content-type": "audio/wav" }, body: Buffer.from("<svg/>") })).status, 400);
  assert.equal((await fetch(`${pub.base}/transcribe`, { method: "POST", headers: { "content-type": "audio/wav" }, body: wavBody })).status, 403);
  const trHttp = await fetch(`${web.base}/transcribe?language=en`, { method: "POST", headers: { ...auth, "content-type": "audio/wav" }, body: wavBody });
  assert.equal(trHttp.status, 200);
  assert.equal(((await trHttp.json()) as { text: string }).text, "Listen to the tide bell.");
  assert.equal((await transcribeAudioAsset(modelsPath, WAV, { language: "en" })).text, "Listen to the tide bell.");

  for (const [path, validBody, badBodies] of [
    ["/image", { prompt: "Hi" }, [{ prompt: "   " }, { prompt: "a".repeat(MAX_IMAGE_PROMPT + 1) }, { prompt: "Hi", size: "bad" }]],
    ["/speech", { text: "Hi" }, [{ text: "   " }, { text: "a".repeat(MAX_SPEECH_TEXT + 1) }]],
  ] as const) {
    assert.equal((await web.post(path, validBody)).status, 401);
    assert.equal((await web.post(path, validBody, { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
    for (const b of badBodies) assert.equal((await web.post(path, b, auth)).status, 400);
    assert.equal((await pub.post(path, validBody)).status, 403);
  }
  const pubStart = (await pub.get("/start")).body;
  assert.deepEqual([pubStart.hasImage, pubStart.hasSpeech], [false, false]);

  const img202 = await web.post("/image", { prompt: "Harbour lantern.", tags: ["stage", "backdrop"], gameId: "g-1" }, auth);
  assert.deepEqual([img202.status, img202.body.pending, img202.body.model], [202, true, "oai/gpt-image-1"]);
  for (let i = 0; i < 40 && (await web.get(`/assets/${img202.body.asset}/info`, auth)).body.status === "pending"; i++) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(store.info(img202.body.asset)?.tags, ["stage", "backdrop"]);
  const servedImg = await fetch(`${web.base}/assets/${img202.body.asset}`, { headers: auth });
  assert.deepEqual([servedImg.status, servedImg.headers.get("content-type"), Buffer.from(await servedImg.arrayBuffer())], [200, "image/png", TINY_PNG]);

  const tts200 = await web.post("/speech", { text: "Harbour mist.", format: "wav", gameId: "g-1" }, auth);
  assert.deepEqual([tts200.status, tts200.body.mime, tts200.body.model], [200, "audio/wav", "oai/tts-1"]);
  const servedWav = await fetch(`${web.base}/assets/${tts200.body.asset}`, { headers: auth });
  assert.deepEqual([servedWav.status, servedWav.headers.get("content-type"), servedWav.headers.get("x-content-type-options"), Buffer.from(await servedWav.arrayBuffer())], [200, "audio/wav", "nosniff", WAV]);

  // 4. server.close() aborts in-flight sync /image AND async 202 /image + open SSE cleanly.
  const holdFetch = () => {
    let aborted = false, started!: () => void;
    const startedP = new Promise<void>((r) => { started = r; });
    const fn: typeof fetch = (_u, init) => { started(); return new Promise((_res, rej) => { init?.signal?.addEventListener("abort", () => { aborted = true; rej(new DOMException("Aborted", "AbortError")); }, { once: true }); }); };
    return { fn, startedP, aborted: () => aborted };
  };
  const hSync = holdFetch();
  const syncWeb = await startWeb(clean, { kernel, assets: createAssetStore(":memory:"), packs, hasModel: false, modelsPath, testFetch: hSync.fn });
  const syncReq = fetch(`${syncWeb.base}/image`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "Sync hold", async: false }) });
  await hSync.startedP;
  await new Promise<void>((done) => syncWeb.server.close(() => done()));
  assert.equal(hSync.aborted(), true);
  assert.notEqual((await syncReq.catch(() => null))?.status, 200);

  const hAsync = holdFetch();
  const progA = await createProgram({ games: ":memory:", models: modelsPath, packs: join(dir, "packs-a") });
  clean.add(() => progA.close());
  const asyncWeb = await startWeb(clean, { ...progA, testFetch: hAsync.fn });
  const { id: gid } = (await asyncWeb.post("/games", { world: "mistport", language: "en" })).body;
  const sseRes = await fetch(`${asyncWeb.base}/games/${gid}/events?language=en`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
  const sseReader = sseRes.body!.getReader();
  await sseReader.read();
  const aImg = await asyncWeb.post("/image", { prompt: "Async hold", async: true, gameId: gid });
  assert.equal(aImg.status, 202);
  await hAsync.startedP;
  await new Promise<void>((done) => asyncWeb.server.close(() => done()));
  assert.deepEqual([hAsync.aborted(), progA.assets.info(aImg.body.asset)?.status], [true, "failed"]);
  while (!(await sseReader.read()).done) {}
});
