import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { lstatSync, renameSync, rmSync, utimesSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, main, view } from "#kernel";
import { assets, type AssetInfo } from "#contracts/assets";
import { review } from "#contracts/review";
import { findPacks } from "../cli/packs.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";
import { createProgram } from "../cli/program.ts";
import { MAX_PENDING_ASSETS, assetsPlugin, createAssetStore, detectAssetMime } from "../plugins/assets/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { createWeb } from "../web/server.ts";
import { cleanup } from "./cleanup.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([12, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.from([0, 0, 0, 0])]);
const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.from([12, 0, 0, 0]), Buffer.from("WAVEfmt "), Buffer.from([0, 0, 0, 0])]);
const OGG = Buffer.concat([Buffer.from("OggS"), Buffer.from([0, 2, 0, 0])]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x84]), Buffer.from("webm")]);
const MP3_ID3 = Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x00])]);
const MP3_ID3_BODY = Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0, 0, 0, 0, 16]), Buffer.alloc(16), Buffer.from([0xff, 0xfb, 0x90, 0x00])]);
const MP3_ID3V24_FOOTER = Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0x10, 0, 0, 0, 0]), Buffer.alloc(10), Buffer.from([0xff, 0xfb, 0x90, 0x00])]);
const MP3_SYNC = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]);

test("detectAssetMime accepts allowlisted image and audio formats and rejects unsafe files", () => {
  assert.equal(detectAssetMime(PNG)?.mime, "image/png");
  assert.equal(detectAssetMime(JPEG)?.mime, "image/jpeg");
  assert.equal(detectAssetMime(WEBP)?.mime, "image/webp");
  assert.equal(detectAssetMime(WAV)?.mime, "audio/wav");
  assert.equal(detectAssetMime(OGG)?.mime, "audio/ogg");
  assert.equal(detectAssetMime(WEBM)?.mime, "audio/webm");
  assert.equal(detectAssetMime(MP3_ID3)?.mime, "audio/mpeg");
  assert.equal(detectAssetMime(MP3_ID3_BODY)?.mime, "audio/mpeg");
  assert.equal(detectAssetMime(MP3_ID3V24_FOOTER)?.mime, "audio/mpeg");
  assert.equal(detectAssetMime(MP3_SYNC)?.mime, "audio/mpeg");

  for (const unsafe of [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    Buffer.from("<!DOCTYPE html><html><script>alert(1)</script></html>"),
    Buffer.from("export default function evil() {}"),
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), // ELF binary
    Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x88]), Buffer.from("matroska")]),
    Buffer.alloc(64, 0xff), // All-0xFF fake MPEG sync with reserved bitrate/sample rate
    Buffer.from([0xff, 0xfb, 0x00, 0x00]), // MPEG free bitrate 0000
    Buffer.from([0xff, 0xfb, 0x9c, 0x00]), // MPEG reserved sample rate 11
    Buffer.from([0xff, 0xfb, 0x90, 0x02]), // MPEG reserved emphasis 10
    Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), // Bare empty ID3v2 header
    Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.alloc(16, 0xff)]), // ID3 + all-0xFF
    Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.from([0xff, 0xfb, 0x90, 0x02])]), // ID3 + reserved emphasis
    Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00]), Buffer.from([0xff, 0xfb, 0x90, 0x00])]), // ID3 tag size past EOF
    Buffer.from([0xd2, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), // MSB-corrupted RIFF WAV
    Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0xd7, 0x41, 0x56, 0x45]), // MSB-corrupted WAVE
    Buffer.from([0xcf, 0x67, 0x67, 0x53, 0, 2, 0, 0]), // MSB-corrupted OggS
    Buffer.alloc(0),
  ]) {
    assert.equal(detectAssetMime(unsafe), null);
  }
});

test("AssetStore handles reserve, put, fail, persistence, filters, quotas, MIME/size/path validation and delete", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-assets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const assetsDir = join(dir, "assets");
  const store = createAssetStore(assetsDir, { maxImageBytes: 256, maxAudioBytes: 512, maxTotalBytes: 600 });

  // Reserve -> pending -> put -> ready
  const pending = store.reserve({ kind: "image", label: "Mio portrait", gameId: "g1" });
  assert.equal(pending.status, "pending");
  assert.match(pending.id, /^asset-[a-z0-9]+$/);
  assert.equal(store.read(pending.id), null);
  assert.equal(store.info(pending.id)?.status, "pending");

  // Kind mismatch and declared MIME mismatch refused cleanly while keeping pending state.
  assert.throws(() => store.put({ id: pending.id, data: OGG }), { code: "invalid_input" });
  assert.throws(() => store.put({ id: pending.id, mime: "image/jpeg", data: PNG }), { code: "invalid_input" });
  assert.throws(() => store.put({ id: pending.id, mime: "image/svg+xml", data: Buffer.from("<svg/>") }), { code: "invalid_input" });
  assert.throws(() => store.put({ id: pending.id, data: "not-valid-base64!!!" }), { code: "invalid_input" });
  assert.equal(store.info(pending.id)?.status, "pending");

  // Finalize with valid PNG bytes (base64).
  const ready = store.put({ id: pending.id, mime: "image/png", data: PNG.toString("base64") });
  assert.equal(ready.status, "ready");
  assert.equal(ready.mime, "image/png");
  assert.equal(ready.bytes, PNG.length);
  assert.equal(ready.label, "Mio portrait");
  assert.equal(ready.gameId, "g1");
  assert.deepEqual(store.read(pending.id)?.bytes, PNG);

  // Finalized asset cannot be overwritten or failed.
  assert.throws(() => store.put({ id: pending.id, data: JPEG }), { code: "conflict" });
  assert.throws(() => store.fail({ id: pending.id, reason: "late" }), { code: "conflict" });

  // Reserve -> fail -> failed.
  const doomed = store.reserve({ kind: "audio", label: "Line 1", gameId: "g1" });
  const failed = store.fail({ id: doomed.id, reason: "provider timeout" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "provider timeout");

  // Direct put for audio + per-file size limit AND cumulative total quota enforcement.
  const audio = store.put({ kind: "audio", mime: "audio/webm; codecs=opus", data: WEBM, gameId: "g2" });
  assert.equal(audio.status, "ready");
  assert.equal(audio.mime, "audio/webm");
  assert.throws(() => store.put({ kind: "image", data: Buffer.concat([PNG, Buffer.alloc(300)]) }), { code: "save_too_large" });
  assert.throws(() => store.put({ kind: "audio", data: Buffer.concat([OGG, Buffer.alloc(508)]) }), /512 byte limit/);
  // Fill 400 B (< 512 B per-file cap) then try another 200 B (< 512 B per-file cap) to hit cumulative 600 B total quota.
  const oggPart = store.put({ kind: "audio", data: Buffer.concat([OGG, Buffer.alloc(392)]), gameId: "g2" });
  assert.equal(oggPart.bytes, 400);
  assert.throws(() => store.put({ kind: "audio", data: Buffer.concat([OGG, Buffer.alloc(192)]) }), /Asset storage limit reached/);
  store.delete(oggPart.id);

  // Path traversal & invalid ids rejected.
  for (const badId of ["../secret", "asset-a/b", "asset-..", "/etc/passwd", "plain"]) {
    assert.throws(() => store.info(badId), { code: "invalid_input" });
    assert.throws(() => store.read(badId), { code: "invalid_input" });
    assert.throws(() => store.delete(badId), { code: "invalid_input" });
  }

  // Symlinked storage dir refused.
  const linkDir = join(dir, "link-assets");
  await symlink(assetsDir, linkDir);
  assert.throws(() => createAssetStore(linkDir), { code: "not_allowed" });

  // Persistence across store reload + list filters + delete freeing bytes.
  const reloaded = createAssetStore(assetsDir, { maxImageBytes: 256, maxAudioBytes: 512, maxTotalBytes: 600 });
  assert.deepEqual(reloaded.read(ready.id)?.bytes, PNG);
  assert.equal(reloaded.list({ gameId: "g1" }).items.length, 2);
  assert.equal(reloaded.list({ kind: "audio", status: "ready" }).items.length, 1);
  assert.equal(reloaded.list().totalBytes, PNG.length + WEBM.length);

  reloaded.delete(ready.id);
  assert.equal(reloaded.info(ready.id), null);
  assert.equal(reloaded.read(ready.id), null);
  assert.equal(reloaded.list().totalBytes, WEBM.length);
  assert.throws(() => reloaded.delete(ready.id), { code: "not_found" });

  // Broken symlinks for storage dir, index.json, and asset blobs must all be rejected with not_allowed.
  const brokenDir = join(dir, "broken-assets-dir");
  await symlink(join(dir, "does-not-exist-dir"), brokenDir);
  assert.throws(() => createAssetStore(brokenDir), { code: "not_allowed" });

  const brokenIdxDir = join(dir, "broken-idx-dir");
  await mkdir(brokenIdxDir, { recursive: true });
  await symlink(join(dir, "does-not-exist-index.json"), join(brokenIdxDir, "index.json"));
  assert.throws(() => createAssetStore(brokenIdxDir), { code: "not_allowed" });

  const brokenBlobDir = join(dir, "broken-blob-dir");
  const brokenBlobStore = createAssetStore(brokenBlobDir);
  const uploaded = brokenBlobStore.put({ kind: "image", data: PNG, label: "swap-me" });
  const blobPath = join(brokenBlobDir, `${uploaded.id}.png`);
  rmSync(blobPath, { force: true });
  await symlink(join(dir, "does-not-exist.png"), blobPath);
  assert.throws(() => brokenBlobStore.read(uploaded.id), { code: "not_allowed" });

  // Pending reserve() cap prevents unbounded index growth and frees slots on put/fail/delete.
  assert.equal(MAX_PENDING_ASSETS, 64);
  const capped = createAssetStore(":memory:", { maxPending: 2 });
  const p1 = capped.reserve({ kind: "image", label: "p1" });
  const p2 = capped.reserve({ kind: "audio", label: "p2" });
  assert.throws(() => capped.reserve({ kind: "image", label: "p3" }), { code: "save_too_large" });
  capped.put({ id: p1.id, data: PNG });
  const p3 = capped.reserve({ kind: "image", label: "p3" });
  assert.throws(() => capped.reserve({ kind: "image", label: "p4" }), { code: "save_too_large" });
  capped.fail({ id: p2.id, reason: "timeout" });
  const p4 = capped.reserve({ kind: "image", label: "p4" });
  assert.throws(() => capped.reserve({ kind: "image", label: "p5" }), { code: "save_too_large" });
  capped.delete(p3.id);
  assert.equal(capped.reserve({ kind: "image", label: "p5" }).status, "pending");
  assert.equal(capped.list({ status: "pending" }).items.length, 2);
  assert.equal(p4.status, "pending");
});

test("AssetStore guards live locks, keeps rename as commit point, and rolls back index/blob faults cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-assets-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Two instances sharing one folder with quota == 1 PNG: paused live holder with 60s-old lock mtime is NEVER stolen!
  const shared = join(dir, "shared");
  const lockFile = join(shared, ".covel-assets.lock");
  const sharedIndex = join(shared, "index.json");
  let enteredRename = false;
  const storeB = createAssetStore(shared, { maxTotalBytes: PNG.length, lockTimeoutMs: 80 });
  const storeA = createAssetStore(shared, {
    maxTotalBytes: PNG.length,
    fs: {
      renameSync(from, to) {
        if (String(to) === sharedIndex && !enteredRename) {
          enteredRename = true;
          // Backdate A's live lock by 60s and attempt concurrent write from B while A still holds the lock.
          const stale = new Date(Date.now() - 60_000);
          utimesSync(lockFile, stale, stale);
          assert.throws(() => storeB.put({ kind: "image", data: PNG, label: "second-while-locked" }), { code: "conflict" });
        }
        return renameSync(from, to);
      },
    },
  });
  const first = storeA.put({ kind: "image", data: PNG, label: "first" });
  assert.equal(enteredRename, true);
  assert.throws(() => storeB.put({ kind: "image", data: PNG, label: "second-after-commit" }), /Asset storage limit reached/);
  assert.deepEqual(storeB.read(first.id)?.bytes, PNG);
  const reopened = createAssetStore(shared, { maxTotalBytes: PNG.length });
  assert.deepEqual(reopened.read(first.id)?.bytes, PNG);
  assert.equal(reopened.list().totalBytes, PNG.length);
  assert.equal((await readdir(shared)).filter((name) => name.endsWith(".png")).length, 1);

  // Confirmed dead PID lock IS recovered cleanly.
  const dead = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(dead.pid && dead.pid > 0);
  await writeFile(lockFile, `${dead.pid}:${Date.now()}:dead`);
  const afterDead = createAssetStore(shared, { maxTotalBytes: PNG.length * 4 }).reserve({ kind: "image", label: "recovered" });
  assert.equal(afterDead.status, "pending");

  // 2. Targeted index.json renameSync fault (reaching the exact commit point) rolls back memory AND disk for put/reserve/fail/delete.
  const txDir = join(dir, "tx");
  const txIndex = join(txDir, "index.json");
  let failIndexRename = false;
  let failPostRenameLstat = false;
  let failBlobDelete = false;
  const txStore = createAssetStore(txDir, {
    fs: {
      renameSync(from, to) {
        if (failIndexRename && String(to) === txIndex) {
          const err = new Error("EIO on index rename") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        }
        return renameSync(from, to);
      },
      lstatSync(path) {
        if (failPostRenameLstat && path === txIndex) {
          failPostRenameLstat = false;
          const err = new Error("EIO on post-commit lstat") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        }
        return lstatSync(path);
      },
      rmSync(path, opts) {
        if (failBlobDelete && String(path).endsWith(".png")) {
          const err = new Error("EIO on blob rm") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        }
        return rmSync(path, opts);
      },
    },
  });
  const saved = txStore.put({ kind: "image", data: PNG, label: "keep-me" });
  const pending = txStore.reserve({ kind: "audio", label: "pending-line" });

  failIndexRename = true;
  assert.throws(() => txStore.put({ kind: "image", data: PNG, label: "rollback-put" }), /EIO on index rename/);
  assert.equal(txStore.list().items.length, 2);
  assert.equal((await readdir(txDir)).filter((n) => n.endsWith(".png")).length, 1);

  assert.throws(() => txStore.reserve({ kind: "image", label: "rollback-reserve" }), /EIO on index rename/);
  assert.equal(txStore.list().items.length, 2);

  assert.throws(() => txStore.fail({ id: pending.id, reason: "boom" }), /EIO on index rename/);
  assert.equal(txStore.info(pending.id)?.status, "pending");

  assert.throws(() => txStore.delete(saved.id), /EIO on index rename/);
  assert.equal(txStore.info(saved.id)?.status, "ready");
  assert.deepEqual(txStore.read(saved.id)?.bytes, PNG);
  failIndexRename = false;

  const afterRenameFault = createAssetStore(txDir);
  assert.equal(afterRenameFault.list().items.length, 2);
  assert.deepEqual(afterRenameFault.read(saved.id)?.bytes, PNG);
  assert.equal(afterRenameFault.info(pending.id)?.status, "pending");

  // 3. Post-rename lstat EIO must NOT roll back or delete the committed blob!
  let renameCount = 0;
  const postStatDir = join(dir, "post-stat");
  const postStatIndex = join(postStatDir, "index.json");
  let triggerLstat = false;
  const postStore = createAssetStore(postStatDir, {
    fs: {
      renameSync(from, to) {
        const res = renameSync(from, to);
        if (String(to) === postStatIndex) { renameCount++; triggerLstat = true; }
        return res;
      },
      lstatSync(path) {
        if (triggerLstat && path === postStatIndex) {
          triggerLstat = false;
          const err = new Error("EIO after commit") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        }
        return lstatSync(path);
      },
    },
  });
  const committed = postStore.put({ kind: "image", data: PNG, label: "post-stat-ok" });
  assert.equal(renameCount, 1);
  assert.equal(committed.status, "ready");
  assert.deepEqual(postStore.read(committed.id)?.bytes, PNG);
  assert.deepEqual(createAssetStore(postStatDir).read(committed.id)?.bytes, PNG);

  // 4. Delete blob rmSync failure restores index AND quota cleanly on both live and reopened stores!
  failBlobDelete = true;
  assert.throws(() => txStore.delete(saved.id), /EIO on blob rm/);
  failBlobDelete = false;
  assert.equal(txStore.info(saved.id)?.status, "ready");
  assert.equal(txStore.list().totalBytes, PNG.length);
  assert.deepEqual(txStore.read(saved.id)?.bytes, PNG);
  const reopenedTx = createAssetStore(txDir);
  assert.equal(reopenedTx.info(saved.id)?.status, "ready");
  assert.equal(reopenedTx.list().totalBytes, PNG.length);
  assert.deepEqual(reopenedTx.read(saved.id)?.bytes, PNG);
});

test("late-arriving assets stay bound to their original step across turns, undo, branches, restart and restore", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-assets-flow-"));
  clean.dir(dir);
  const db = join(dir, "games.db");
  const assetsDir = join(dir, "assets");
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
  const makeKernel = (s = store) => {
    const sq = storageSqlite(db);
    clean.add(() => sq.close());
    return createKernel({ plugins: [sq, assetsPlugin(s), modelDemo(), illustrator, ...official], texts });
  };

  const kernel = makeKernel();
  const game = await kernel.create({
    id: "g",
    main: "official.narrator",
    plugins: ["official.narrator", "test.illustrator"],
    settings: { "official.narrator": { world: "By the sea." } },
  });
  await game.resume();
  const beforePaint = game.steps().at(-1)!.seq;

  // Step reserves asset id immediately and shows card with pending asset id.
  assert.ok((await game.call("main@1/respond", { text: "Please paint the lighthouse" })).ok);
  const paintSeq = game.steps().at(-1)!.seq;
  assert.match(reservedId, /^asset-[a-z0-9]+$/);
  assert.equal(store.info(reservedId)?.status, "pending");

  // Player moves on, then rewinds and branches BEFORE the image bytes arrive.
  assert.ok((await game.call("main@1/respond", { text: "Walk away" })).ok);
  assert.ok((await game.call("kernel@1/goto", { step: beforePaint })).ok);
  assert.ok((await game.call("main@1/respond", { text: "Read quietly" })).ok);

  // Late bytes arrive asynchronously after branching!
  store.put({ id: reservedId, mime: "image/webp", data: WEBP });
  assert.equal(store.info(reservedId)?.status, "ready");

  // Current branch (without painting) does NOT contain the late card.
  assert.equal(
    game.steps().some((s) => s.shows.some((sh) => sh.block.type === "card" && sh.block.image === reservedId)),
    false,
  );

  // Switching back to paintSeq finds the exact card, now backed by ready bytes, and survives restart + restore!
  assert.ok((await game.call("kernel@1/goto", { step: paintSeq })).ok);
  const reopened = await makeKernel(createAssetStore(assetsDir)).open("g");
  assert.equal(
    reopened.steps().some((s) => s.shows.some((sh) => sh.block.type === "card" && sh.block.image === reservedId)),
    true,
  );
  const restored = await makeKernel(createAssetStore(assetsDir)).restore("copy", await kernel.save("g"));
  assert.equal(
    restored.steps().some((s) => s.shows.some((sh) => sh.block.type === "card" && sh.block.image === reservedId)),
    true,
  );
});

test("sandboxed external plugin can reserve, put, and inspect assets@1 while player-only delete and unsafe files stay blocked", async (t) => {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-assets-sandbox-"));
  clean.dir(dir);
  const packsDir = join(dir, "packs");
  const packDir = join(packsDir, "painter");
  const gamesPath = join(dir, "games.db");
  await mkdir(packDir, { recursive: true });

  await writeFile(join(packDir, "plugin.json"), JSON.stringify({
    id: "ann.painter",
    title: { en: "Painter" },
    summary: { en: "Sandboxed asset tester" },
    uses: ["assets@1"],
  }));
  await writeFile(join(packDir, "index.ts"), `
    import { definePlugin, main, view } from "#kernel";
    import { assets } from "#contracts/assets";
    import { z } from "zod";
    const PNG = "${PNG.toString("base64")}";
    export default definePlugin({
      id: "ann.painter",
      uses: { assets },
      state: { last: z.string().nullable().default(null) },
    })
      .provide(main, {
        async takeOver() { return null; },
        async respond({ text }, ctx) {
          if (text === "svg") {
            await ctx.use.assets.put({ kind: "image", data: "${Buffer.from("<svg/>").toString("base64")}" });
            return null;
          }
          if (text === "delete") {
            const id = await ctx.state.get("last");
            if (id) await ctx.use.assets.delete({ id });
            return null;
          }
          const pending = await ctx.use.assets.reserve({ kind: "image", label: text });
          const ready = await ctx.use.assets.put({ id: pending.id, mime: "image/png", data: PNG });
          await ctx.state.set("last", ready.id);
          await ctx.show({ type: "card", title: text, image: ready.id });
          return null;
        },
      })
      .provide(view, {
        async show(_, ctx) {
          const id = await ctx.state.get("last");
          if (!id) return [];
          const info = await ctx.use.assets.info({ id });
          return info ? [{ place: "panel", block: { type: "card", title: info.status, image: info.id } }] : [];
        },
      });
  `);
  await writeFile(join(packDir, "world.json"), JSON.stringify({
    title: { en: "Painter World" },
    main: "ann.painter",
    plugins: ["ann.painter"],
  }));
  await writeFile(join(dir, "trusted.json"), JSON.stringify({
    "ann.painter": consent(snapshot(packDir).digest, ["assets@1"]),
  }));

  const prog = await createProgram({ games: gamesPath, packs: packsDir, models: join(dir, "none.json") });
  clean.add(() => prog.close());
  const { kernel, assets: store } = prog;
  const game = await kernel.create({ id: "g", main: "ann.painter", plugins: ["ann.painter"] });
  await game.resume();

  // Sandboxed reserve + put + info succeeds and persists beside games.db!
  assert.ok((await game.call("main@1/respond", { text: "Sunset" })).ok);
  const list = store.list();
  assert.equal(list.items.length, 1);
  const item = list.items[0] as AssetInfo;
  assert.equal(item.status, "ready");
  assert.equal(item.mime, "image/png");
  assert.deepEqual(store.read(item.id)?.bytes, PNG);

  // Unsafe SVG rejected cleanly inside sandbox.
  const badSvg = await game.call("main@1/respond", { text: "svg" });
  assert.equal(!badSvg.ok && badSvg.error.code, "invalid_input");

  // Sandboxed plugin cannot call player-only assets@1/delete.
  const badDel = await game.call("main@1/respond", { text: "delete" });
  assert.equal(!badDel.ok && badDel.error.code, "not_allowed");
  assert.equal(store.info(item.id)?.status, "ready");

  // Player CAN delete via assets@1/delete.
  assert.ok((await game.call("assets@1/delete", { id: item.id })).ok);
  assert.equal(store.info(item.id), null);
});

test("web server serves assets strictly as media with nosniff/CSP, handles 202 pending, upload validation and delete", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-assets-web-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packs = findPacks();
  const { plugins, texts } = await loadPlugins(packs);
  const store = createAssetStore(join(dir, "assets"), { maxImageBytes: 256, maxAudioBytes: 512, maxTotalBytes: 1024 });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), assetsPlugin(store), modelDemo(), ...plugins], texts });
  const server = createWeb({ kernel, assets: store, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;

  // Pending -> 202 on /assets/:id, 200 on /assets/:id/info
  const pending = store.reserve({ kind: "image", label: "Scene sketch", gameId: "g1" });
  const pendingRes = await fetch(`${base}/assets/${pending.id}`);
  assert.equal(pendingRes.status, 202);
  assert.equal(((await pendingRes.json()) as AssetInfo).status, "pending");
  const infoRes = await fetch(`${base}/assets/${pending.id}/info`);
  assert.equal(infoRes.status, 200);
  assert.equal(((await infoRes.json()) as AssetInfo).status, "pending");

  // Ready -> 200 with strict image Content-Type, nosniff, inline, CSP default-src 'none'
  store.put({ id: pending.id, data: PNG });
  const readyRes = await fetch(`${base}/assets/${pending.id}`);
  assert.equal(readyRes.status, 200);
  assert.equal(readyRes.headers.get("content-type"), "image/png");
  assert.equal(readyRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(readyRes.headers.get("content-disposition"), "inline");
  assert.equal(readyRes.headers.get("content-security-policy"), "default-src 'none'");
  assert.deepEqual(Buffer.from(await readyRes.arrayBuffer()), PNG);

  // Failed -> 409 on /assets/:id, 200 on /assets/:id/info
  const broken = store.reserve({ kind: "image", gameId: "g1" });
  store.fail({ id: broken.id, reason: "network" });
  assert.equal((await fetch(`${base}/assets/${broken.id}`)).status, 409);
  assert.equal(((await (await fetch(`${base}/assets/${broken.id}/info`)).json()) as AssetInfo).status, "failed");

  // Upload valid portrait image succeeds; SVG, HTML, fake PNG header, audio, oversized and cross-site are rejected!
  const upOk = await fetch(`${base}/assets/upload?game=g1&label=Mio`, {
    method: "POST", headers: { "content-type": "image/png" }, body: PNG,
  });
  assert.equal(upOk.status, 200);
  const uploaded = (await upOk.json()) as AssetInfo;
  assert.equal(uploaded.status, "ready");
  assert.equal(uploaded.label, "Mio");

  for (const [ct, payload, expectedStatus] of [
    ["image/svg+xml", Buffer.from("<svg><script>alert(1)</script></svg>"), 400],
    ["text/html", Buffer.from("<html><script>alert(1)</script></html>"), 400],
    ["image/png", Buffer.from("<svg><script>alert(1)</script></svg>"), 400],
    ["application/octet-stream", OGG, 400],
    ["image/png", Buffer.concat([PNG, Buffer.alloc(300)]), 413],
  ] as const) {
    const bad = await fetch(`${base}/assets/upload?game=g1`, {
      method: "POST", headers: { "content-type": ct }, body: payload,
    });
    assert.equal(bad.status, expectedStatus, `expected ${expectedStatus} for ${ct}`);
  }
  const crossSite = await fetch(`${base}/assets/upload?game=g1`, {
    method: "POST", headers: { "content-type": "image/png", "sec-fetch-site": "cross-site" }, body: PNG,
  });
  assert.equal(crossSite.status, 403);

  // List & delete via HTTP
  const listed = (await (await fetch(`${base}/assets?game=g1&kind=image`)).json()) as { items: AssetInfo[]; totalBytes: number };
  assert.equal(listed.items.length, 3);
  assert.equal(listed.totalBytes, PNG.length * 2);
  assert.equal((await fetch(`${base}/assets/${uploaded.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await fetch(`${base}/assets/${uploaded.id}`)).status, 404);
});
