import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { commitPreparedPack, installFromZip, prepareZipPack, withPackLock } from "../cli/install.ts";
import { createProgram, loadWorld } from "../cli/program.ts";
import { createStudioManager } from "../cli/studio.ts";
import { pruneNodeModules } from "../scripts/pack-cli.ts";
import { cleanup } from "./cleanup.ts";
import { mistHarbourFolder } from "./fixtures.ts";

const world = mistHarbourFolder;
const programUrl = pathToFileURL(join(import.meta.dirname, "../cli/program.ts")).href;

/** Plays as fast as it can and prints the request id of every step it was told is stored. */
const player = `
  import { createProgram } from ${JSON.stringify(programUrl)};
  const { kernel } = await createProgram({ games: process.argv[1] });
  const game = await kernel.open("g");
  for (let i = 0; ; i++) {
    const request = process.pid + "-" + i;
    const result = await game.call("main@1/respond", { text: "hello" }, request);
    console.log(result.ok ? request : "FAILED " + result.error.message);
  }`;

test("killing the program at any moment loses nothing that was confirmed", async (t) => {
  const clean = cleanup(t);
  const folder = await mkdtemp(join(tmpdir(), "covel-"));
  clean.dir(folder);
  const games = join(folder, "games.db");
  const initial = await createProgram({ games });
  clean.add(() => initial.close());
  await initial.kernel.create({ id: "g", ...(await loadWorld(world, "en")).start, first: undefined });
  await initial.close();

  const confirmed: string[] = [];
  for (let round = 0; round < 6; round++) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", player, games], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(child, "exit");
    let mine = 0;
    for await (const line of createInterface({ input: child.stdout })) {
      confirmed.push(line);
      if (++mine === 3) setTimeout(() => child.kill("SIGKILL"), round * 1.7);
    }
    await exited;
  }
  const restarted = await createProgram({ games });
  clean.add(() => restarted.close());
  const game = await restarted.kernel.open("g");
  const stored = new Set(game.steps().map((step) => step.call.request));
  assert.ok(confirmed.length >= 18);
  assert.deepEqual(confirmed.filter((request) => !stored.has(request)), []);
  assert.equal((await game.call("main@1/respond", { text: "still here" })).ok, true);
});

function tinyStoredZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nb = Buffer.from(name), db = Buffer.from(text), crc = crc32(db);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt32LE(crc >>> 0, 14);
    lfh.writeUInt32LE(db.length, 18); lfh.writeUInt32LE(db.length, 22); lfh.writeUInt16LE(nb.length, 26);
    locals.push(lfh, nb, db);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(db.length, 20); cd.writeUInt32LE(db.length, 24); cd.writeUInt16LE(nb.length, 28); cd.writeUInt32LE(offset, 42);
    centrals.push(cd, nb);
    offset += lfh.length + nb.length + db.length;
  }
  const cdBuf = Buffer.concat(centrals), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(centrals.length / 2, 8); eocd.writeUInt16LE(centrals.length / 2, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

test("withPackLock enforces deadline on EBUSY dead-lock retries and cleans up owned empty locks on ENOSPC", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-lock-crash-"));
  clean.dir(root);
  const packsDir = join(root, "packs"), gamesPath = join(root, "games.db"), lockFile = join(root, ".covel-install.lock");
  mkdirSync(packsDir, { recursive: true });

  // Dead-PID lock that throws EBUSY on unlink must hit conflict within timeoutMs (never freeze or overshoot).
  const dead = spawnSync(process.execPath, ["-e", ""]);
  writeFileSync(lockFile, `${dead.pid}\n`);
  const t0 = Date.now();
  assert.throws(
    () =>
      withPackLock(packsDir, gamesPath, () => "never", {
        timeoutMs: 80,
        removeLock: () => { throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); },
      }),
    { code: "conflict" },
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `expected bounded deadline exit, got ${elapsed}ms`);

  // Two distinct lock directories share one deadline rather than doubling it.
  const cfgDir = join(root, "cfg");
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, ".covel-install.lock"), `${dead.pid}\n`);
  const t1 = Date.now();
  assert.throws(
    () =>
      withPackLock(packsDir, join(cfgDir, "games.db"), () => "never", {
        timeoutMs: 80,
        removeLock: () => { throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); },
      }),
    { code: "conflict" },
  );
  assert.ok(Date.now() - t1 < 1000);

  // Clean up dead lock, then fail PID write with ENOSPC: owned empty lock must be unlinked so next acquire succeeds.
  assert.equal(withPackLock(packsDir, gamesPath, () => "recovered"), "recovered");
  assert.throws(
    () =>
      withPackLock(packsDir, gamesPath, () => "never", {
        writePid: () => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); },
      }),
    { code: "unavailable" },
  );
  assert.equal(existsSync(lockFile), false, "owned empty lock created before ENOSPC must be removed");
  assert.equal(withPackLock(packsDir, gamesPath, () => "ok-after-enospc"), "ok-after-enospc");

  // Dead-lock recovery must re-verify inode identity and never unlink a replacement lock created concurrently.
  writeFileSync(lockFile, `${dead.pid}\n`);
  let replaced = false;
  let removedPaths = 0;
  let fakeClock = 0;
  assert.throws(
    () =>
      withPackLock(packsDir, gamesPath, () => "never", {
        timeoutMs: 25,
        now: () => fakeClock,
        waitMs: (ms) => { fakeClock += ms; },
        beforeDeadUnlink: () => {
          if (replaced) return;
          replaced = true;
          rmSync(lockFile, { force: true });
          writeFileSync(lockFile, `${process.pid}\n`);
        },
        removeLock: (p) => { removedPaths++; rmSync(p, { force: true }); },
      }),
    { code: "conflict" },
  );
  assert.equal(removedPaths, 0, "replacement live lock must never be unlinked");
  assert.equal(fakeClock, 25, "deadline must stop exactly at timeoutMs without overshooting");
  assert.equal(readFileSync(lockFile, "utf8").trim(), String(process.pid));
  rmSync(lockFile, { force: true });

  // Fake-clock deadline stops strictly at timeoutMs and never attempts a dead-lock unlink at or after deadline.
  writeFileSync(lockFile, `${dead.pid}\n`);
  let clock = 0;
  const unlinkTimes: number[] = [];
  assert.throws(
    () =>
      withPackLock(packsDir, gamesPath, () => "never", {
        timeoutMs: 25,
        now: () => clock,
        waitMs: (ms) => { clock += ms; },
        removeLock: () => {
          unlinkTimes.push(clock);
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        },
      }),
    { code: "conflict" },
  );
  assert.equal(clock, 25);
  assert.ok(unlinkTimes.length > 0 && unlinkTimes.every((t) => t < 25), `unexpected unlink at/after deadline: ${unlinkTimes}`);
  rmSync(lockFile, { force: true });
});

test("commitPreparedPack reports preserved backup path when metadata commit and backup restore both fail", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-backup-crash-"));
  clean.dir(root);
  const packsDir = join(root, "packs"), gamesPath = join(root, "games.db");
  const makeWorldZip = (title: string) =>
    tinyStoredZip({
      "world.json": JSON.stringify({
        title: { en: title },
        summary: { en: "Crash test world" },
        main: "official.narrator",
        plugins: ["official.narrator"],
        settings: { "official.narrator": { world: "Harbor." } },
      }),
    });
  installFromZip({ zipBytes: makeWorldZip("V1 World"), packsDir, gamesPath, slug: "baktest" });

  let caught: Error | undefined;
  try {
    commitPreparedPack(prepareZipPack({ zipBytes: makeWorldZip("V2 World"), slug: "baktest", replace: true }), {
      packsDir,
      gamesPath,
      hooks: {
        rename: () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); },
        restoreRename: () => { throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); },
      },
    });
  } catch (err) {
    caught = err as Error;
  }
  assert.ok(caught && "code" in caught && caught.code === "unavailable");
  const m = /could not restore backup; previous copy preserved at (.+)$/.exec(caught.message);
  assert.ok(m?.[1], `expected preserved backup path in error message: ${caught.message}`);
  const backupPath = m[1]!;
  assert.equal(existsSync(backupPath), true);
  assert.match(readFileSync(join(backupPath, "world.json"), "utf8"), /V1 World/);
});

test("Studio invalid world previews stay bounded to the 16-entry cache ceiling and pruneNodeModules strips build bloat", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-studio-cache-"));
  clean.dir(root);
  const packsDir = join(root, "packs");
  mkdirSync(packsDir, { recursive: true });
  const studio = await createStudioManager({ packsDir });
  clean.add(() => studio.close());

  const { id } = await studio.createSession({ kind: "world", mode: "blank", slug: "cache-bound" });
  const game = await studio.openSession(id);
  for (let i = 0; i < 20; i++) {
    const manifest = JSON.stringify({
      title: { en: `Invalid ${i}` },
      summary: { en: "Invalid theme test" },
      main: "official.narrator",
      plugins: ["official.narrator"],
      theme: `missing-theme-${i}`,
      settings: { "official.narrator": { world: "Harbor." } },
    });
    const patched = await game.call("studio@1/patchFiles", { changes: [{ path: "world.json", content: manifest }] });
    assert.equal(patched.ok, true);
    const preview = await game.call("studio@1/preview", null);
    assert.equal(preview.ok, true);
    assert.ok(preview.ok && Array.isArray((preview.value as { problems: string[] }).problems) && (preview.value as { problems: string[] }).problems.length > 0);
  }
  assert.equal(studio.previewCacheSize(), 16);

  // Shared pruneNodeModules helper strips maps/ts/md/mp3 and .cache/docs while keeping runtime js/json.
  const nm = join(root, "node_modules", "pkg");
  mkdirSync(join(nm, ".cache"), { recursive: true });
  mkdirSync(join(nm, "docs"), { recursive: true });
  writeFileSync(join(nm, "index.js"), "export default 1;\n");
  writeFileSync(join(nm, "index.js.map"), "{}");
  writeFileSync(join(nm, "index.d.ts"), "export default 1;");
  writeFileSync(join(nm, "README.md"), "# doc");
  writeFileSync(join(nm, "clip.mp3"), "mp3");
  writeFileSync(join(nm, ".cache", "a.bin"), "x");
  writeFileSync(join(nm, "docs", "guide.txt"), "y");
  await pruneNodeModules(join(root, "node_modules"));
  assert.equal(existsSync(join(nm, "index.js")), true);
  for (const gone of ["index.js.map", "index.d.ts", "README.md", "clip.mp3", ".cache", "docs"]) {
    assert.equal(existsSync(join(nm, gone)), false, `${gone} should be pruned`);
  }
});
