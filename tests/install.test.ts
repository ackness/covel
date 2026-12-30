import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import {
  addTrustedSource,
  commitPreparedPack,
  downloadGitHubPack,
  fetchCatalog,
  installFromCatalog,
  installFromGitHub,
  installFromZip,
  listInstalledPacks,
  parseGitHubSpec,
  prepareUpdatePack,
  prepareZipPack,
  readTrustedSources,
  removeInstalledPack,
  removeTrustedSource,
  updateInstalledPack,
  withPackLock,
} from "../cli/install.ts";
import { findPacks } from "../cli/packs.ts";
import { installPluginSpec, resolvePluginAddSpec } from "../cli/plugin-cli.ts";
import { loadPlugins, snapshot, trustFile, trustHint } from "../cli/plugins.ts";
import { createProgram, resolveTrustGames } from "../cli/program.ts";
import { grantPermission, inspectPermissions } from "../cli/trust.ts";
import { extractZipToDir, parseZip } from "../cli/zip.ts";
import type { ExternalPluginPermission, InstalledPackView, Start } from "../web/messages.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { rawHttp, runCli, runNodeStdin, startMockHttp, startWeb, tempDir } from "./http-harness.ts";

/** Minimal ZIP writer supporting compression, Unix modes, flags, spoofed sizes, data descriptors, and EOCD count. */
export function makeTestZip(
  entries: { name: string; data?: Buffer | string; deflate?: boolean; unixMode?: number; flags?: number; cdFlags?: number; spoofUncompSize?: number; corruptCrc?: boolean; lfhName?: string; zeroLfhSizes?: boolean; dataDescriptor?: boolean }[],
  opts: { eocdCount?: number } = {},
): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = typeof e.data === "string" ? Buffer.from(e.data, "utf8") : (e.data ?? Buffer.alloc(0));
    const comp = e.deflate ? deflateRawSync(raw) : raw;
    const method = e.deflate ? 8 : 0;
    const crc = ((crc32(raw) >>> 0) ^ (e.corruptCrc ? 1 : 0)) >>> 0;
    const flags = e.flags ?? 0, cdFlags = e.cdFlags ?? flags;
    const nameBuf = Buffer.from(e.name, "utf8"), lfhNameBuf = Buffer.from(e.lfhName ?? e.name, "utf8");
    const uncomp = e.spoofUncompSize ?? raw.length;

    const lfh = Buffer.alloc(30 + lfhNameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(flags, 6); lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(e.zeroLfhSizes ? 0 : crc, 14); lfh.writeUInt32LE(e.zeroLfhSizes ? 0 : comp.length, 18); lfh.writeUInt32LE(e.zeroLfhSizes ? 0 : uncomp, 22); lfh.writeUInt16LE(lfhNameBuf.length, 26);
    lfhNameBuf.copy(lfh, 30);
    locals.push(lfh, comp);
    let ddLen = 0;
    if (e.dataDescriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc, 4); dd.writeUInt32LE(comp.length, 8); dd.writeUInt32LE(uncomp, 12);
      locals.push(dd); ddLen = 16;
    }

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE((3 << 8) | 20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(cdFlags, 8); cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(uncomp, 24); cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(((e.unixMode ?? (e.name.endsWith("/") ? 0o040755 : 0o100644)) << 16) >>> 0, 38); cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    centrals.push(cd);
    offset += lfh.length + comp.length + ddLen;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  const count = opts.eocdCount ?? entries.length;
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(count, 8); eocd.writeUInt16LE(count, 10); eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

const jsStr = (s: string) => `"${[...s].map((c) => `\\u{${c.codePointAt(0)!.toString(16)}}`).join("")}"`;

function makeV3PluginPackZip(opts: { root?: string; id?: string; versionTag?: string; marker?: string; standalone?: boolean } = {}) {
  const p = opts.root ? `${opts.root}/` : "", id = opts.id ?? "ann.beacon", tag = opts.versionTag ?? "v1";
  const markerLine = opts.marker ? `if (typeof process !== "undefined") process.getBuiltinModule("fs").writeFileSync(${jsStr(opts.marker)}, "ran");` : "";
  return makeTestZip([
    { name: `${p}plugin.json`, data: JSON.stringify({ id, title: { en: `Beacon ${tag}` }, summary: { en: "Harbor beacon." }, uses: [] }), deflate: true },
    { name: `${p}texts/en/texts.json`, data: JSON.stringify({ title: "Beacon", state: `Lit ${tag}` }), deflate: true },
    { name: `${p}index.ts`, data: `import { definePlugin, view } from "#kernel";\n${markerLine}\nexport default definePlugin({ id: ${jsStr(id)} }).provide(view, { show: async () => [{ place: "panel", block: { type: "card", title: { key: "title" }, rows: [{ name: { key: "title" }, value: ${jsStr(tag)} }] } }] });\n`, deflate: true },
    ...(opts.standalone ? [] : [{ name: `${p}world.json`, data: JSON.stringify({ title: { en: `Beacon Isle ${tag}` }, summary: { en: "An isle." }, main: "official.narrator", plugins: ["official.narrator", id], settings: { "official.narrator": { world: "Salt fog." } } }), deflate: true }]),
  ]);
}

const worldZip = (titleEn: string, titleZh = titleEn, prefix = "w") =>
  makeTestZip([{ name: `${prefix}/world.json`, data: JSON.stringify({ title: { en: titleEn, zh: titleZh }, summary: { en: titleEn }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: titleEn } } }), deflate: true }]);

describe("install", { concurrency: true }, () => {
test("ZIP parser & extractor enforce safety, strict headers, bombs, UTF-8, and non-empty target refusal", async (t) => {
  const dir = await tempDir(t, "covel-zip-");
  const out = join(dir, "out");
  await mkdir(out, { recursive: true });
  const res = extractZipToDir(makeTestZip([{ name: "repo-main/", data: "" }, { name: "repo-main/world.json", data: '{"title":{"en":"Bay"}}', deflate: true }, { name: "repo-main/texts/en.md", data: "Hello sea" }]), out);
  assert.deepEqual([res.files.sort(), await readFile(join(out, "texts/en.md"), "utf8")], [["texts/en.md", "world.json"], "Hello sea"]);
  assert.deepEqual(parseZip(makeTestZip([{ name: "mono-main/packs/isle/world.json", data: '{"title":{"en":"Isle"}}', deflate: true }, { name: "mono-main/README.md", data: "x" }]), { subpath: "packs/isle" }).files.map((f) => f.path), ["world.json"]);
  assert.throws(() => extractZipToDir(makeTestZip([{ name: "a.txt", data: "1" }]), out), { code: "not_allowed" });

  // Exact boundary + 0-byte deflated + Python empty deflated dir + valid data-descriptor bit 3.
  assert.equal(parseZip(makeTestZip([{ name: "a.txt", data: "1234", deflate: true }, { name: "empty.txt", data: "", deflate: true }]), { limits: { maxTotalBytes: 4, maxFileBytes: 4 } }).files.length, 2);
  assert.equal(parseZip(makeTestZip([{ name: "pkg/", data: "", deflate: true }, { name: "pkg/world.json", data: '{"ok":true}', deflate: true }])).files.length, 1);
  assert.equal(parseZip(makeTestZip([{ name: "a.txt", data: "hello", deflate: true, flags: 0x08, cdFlags: 0x08, zeroLfhSizes: true, dataDescriptor: true }])).files[0]!.data.toString("utf8"), "hello");

  // Traversal, symlinks, FIFOs, collisions, bombs, encryption, CRC/LFH/EOCD/UTF-8/deflated-dir mismatches.
  for (const bad of ["../escape.txt", "a/../../escape.txt", "/etc/passwd", "a\\b.txt", "C:evil.txt", "foo\x00bar.txt"]) {
    assert.throws(() => parseZip(makeTestZip([{ name: bad, data: "x" }])), { code: "invalid_input" });
  }
  assert.throws(() => parseZip(makeTestZip([{ name: "link.ts", data: "/etc/passwd", unixMode: 0o120777 }])), /symbolic link/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "pipe", data: "", unixMode: 0o010644 }])), /special file/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "World.json", data: "a" }, { name: "world.json", data: "b" }])), /Duplicate/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "sub", data: "a" }, { name: "sub/file.txt", data: "b" }])), /Conflicting/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "bomb.txt", data: Buffer.alloc(64 * 1024, 65), deflate: true, spoofUncompSize: 100 }]), { limits: { maxFileBytes: 4096, maxTotalBytes: 8192 } }), { code: "pack_too_large" });
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "1234", deflate: true }, { name: "b.txt", data: "BOOM", deflate: true, spoofUncompSize: 0 }]), { limits: { maxTotalBytes: 4, maxFileBytes: 4 } }), { code: "pack_too_large" });
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "1" }, { name: "b.txt", data: "2" }]), { limits: { maxEntries: 1 } }), { code: "pack_too_large" });
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "1", flags: 1 }])), /Encrypted/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "1", corruptCrc: true }])), /checksum/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", lfhName: "b.txt", data: "1" }])), /Mismatched/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "pkg/", data: "secret", deflate: true, spoofUncompSize: 0 }, { name: "pkg/w.json", data: "{}", deflate: true }])), { code: "invalid_input" });
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "hello", deflate: true, flags: 0x08, cdFlags: 0, zeroLfhSizes: true }])), { code: "invalid_input" });
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "hello", deflate: true, flags: 0, zeroLfhSizes: true }])), { code: "invalid_input" });
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "1" }, { name: "b.txt", data: "2" }], { eocdCount: 1 })), { code: "invalid_input" });

  const badUtf8 = makeTestZip([{ name: "x.txt", data: "1" }]);
  for (let i = 0; i < badUtf8.length - 4; i++) if (badUtf8.subarray(i, i + 5).toString("latin1") === "x.txt") badUtf8[i] = 0xff;
  assert.throws(() => parseZip(badUtf8), { code: "invalid_input" });
});

test("local install/update/remove: V1/built-in/unmanaged/dual-packsDir guards, A7 consent, transactional rollbacks, and lock safety", async (t) => {
  const root = await tempDir(t, "covel-h1-");
  const packsDir = join(root, "packs"), packsB = join(root, "packs-b"), gamesPath = join(root, "games.db"), marker = join(root, "never-ran.txt");

  // 1. V1 pack & built-in collision refusals.
  for (const z of [makeTestZip([{ name: "a/world.yaml", data: "name: X\n" }]), makeTestZip([{ name: "a/PLUGIN.md", data: "# X\n" }]), makeTestZip([{ name: "a/manifest.json", data: JSON.stringify({ apiVersion: 1, pluginId: "old.p", runtimes: {} }) }])]) {
    assert.throws(() => installFromZip({ zipBytes: z, packsDir, gamesPath, slug: "v1-test" }), { code: "v1_pack" });
  }
  for (const [slug, id] of [["mistport", "ann.beacon"], ["MistPort", "ann.beacon"], ["evil-narrator", "official.narrator"]] as const) {
    assert.throws(() => installFromZip({ zipBytes: makeV3PluginPackZip({ id }), packsDir, gamesPath, slug }), { code: "not_allowed" });
  }

  // 2. Install never runs code; A7 untrusted -> trusted -> changed on update -> orphan revoke on replace -> remove.
  const v1 = installFromZip({ zipBytes: makeV3PluginPackZip({ root: "b-v1", versionTag: "v1", marker }), packsDir, gamesPath, slug: "beacon", name: "beacon.zip" });
  assert.deepEqual([v1.slug, v1.pluginId, existsSync(marker)], ["beacon", "ann.beacon", false]);
  const p0 = inspectPermissions(findPacks({ packs: packsDir }), gamesPath, "en")[0]!;
  assert.equal(p0.status, "untrusted");
  assert.equal((await loadPlugins(findPacks({ packs: packsDir }), gamesPath)).plugins.some((p) => p.id === "ann.beacon"), false);
  assert.throws(() => installFromZip({ zipBytes: makeV3PluginPackZip(), packsDir, gamesPath, slug: "beacon" }), { code: "conflict" });

  grantPermission(findPacks({ packs: packsDir }), gamesPath, { id: "ann.beacon", digest: p0.digest!, uses: [] });
  assert.equal(inspectPermissions(findPacks({ packs: packsDir }), gamesPath, "en")[0]!.status, "trusted");
  const v2 = await updateInstalledPack({ slug: "beacon", packsDir, gamesPath, zipBytes: makeV3PluginPackZip({ root: "b-v2", versionTag: "v2", marker }) });
  assert.notEqual(v2.pluginDigest, v1.pluginDigest);
  assert.equal(inspectPermissions(findPacks({ packs: packsDir }), gamesPath, "en")[0]!.status, "changed");
  assert.equal((await loadPlugins(findPacks({ packs: packsDir }), gamesPath)).plugins.some((p) => p.id === "ann.beacon"), false);
  assert.throws(() => removeInstalledPack({ slug: "../outside", packsDir, gamesPath }));
  assert.throws(() => removeInstalledPack({ slug: "mistport", packsDir, gamesPath }), { code: "not_allowed" });
  removeInstalledPack({ slug: "beacon", packsDir, gamesPath });
  assert.deepEqual([existsSync(join(packsDir, "beacon")), listInstalledPacks(packsDir, gamesPath)], [false, []]);

  // Non-ASCII ZIP name + orphan plugin revoke on replace + symlinked packsDir refusal.
  const nonAscii = installFromZip({ zipBytes: makeV3PluginPackZip({ id: "ann.cjk" }), packsDir, gamesPath, name: "\u706f\u7b3c\u5c9b.zip" });
  assert.equal(nonAscii.slug, "pack");
  grantPermission(findPacks({ packs: packsDir }), gamesPath, { id: "ann.cjk", digest: inspectPermissions(findPacks({ packs: packsDir }), gamesPath, "en")[0]!.digest!, uses: [] });
  installFromZip({ zipBytes: worldZip("Plain"), packsDir, gamesPath, slug: "pack", replace: true });
  assert.equal(trustFile(gamesPath).trusted["ann.cjk"], undefined);
  await symlink(packsDir, join(root, "sym-packs"));
  assert.throws(() => removeInstalledPack({ slug: "pack", packsDir: join(root, "sym-packs"), gamesPath }), { code: "not_allowed" });
  removeInstalledPack({ slug: "pack", packsDir, gamesPath });

  // 3. Unmanaged dir, mismatched key/slug, and dual packsDir binding.
  await mkdir(join(packsDir, "draft"), { recursive: true });
  await writeFile(join(packsDir, "draft", "notes.txt"), "keep me");
  assert.throws(() => removeInstalledPack({ slug: "draft", packsDir, gamesPath }), { code: "not_allowed" });
  assert.throws(() => installFromZip({ zipBytes: worldZip("X"), packsDir, gamesPath, slug: "draft", replace: true }), { code: "not_allowed" });
  await writeFile(join(root, "installed.json"), JSON.stringify({ draft: { slug: "other", title: "X", kinds: ["world"], source: { kind: "zip" }, installedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", archiveSha256: "0".repeat(64) } }));
  assert.throws(() => removeInstalledPack({ slug: "draft", packsDir, gamesPath }), { code: "not_allowed" });
  await rm(join(root, "installed.json"));
  assert.equal(await readFile(join(packsDir, "draft", "notes.txt"), "utf8"), "keep me");

  installFromZip({ zipBytes: worldZip("Draft A"), packsDir, gamesPath, slug: "managed" });
  await mkdir(join(packsB, "managed"), { recursive: true });
  await writeFile(join(packsB, "managed", "notes.txt"), "hands off");
  assert.equal(listInstalledPacks(packsB, gamesPath).length, 0);
  assert.throws(() => removeInstalledPack({ slug: "managed", packsDir: packsB, gamesPath }), { code: "not_allowed" });
  assert.throws(() => installFromZip({ zipBytes: worldZip("Evil"), packsDir: packsB, gamesPath, slug: "managed", replace: true }), { code: "not_allowed" });
  await assert.rejects(() => prepareUpdatePack({ slug: "managed", packsDir: packsB, gamesPath }), { code: "not_found" });

  // 4. Vanished target dir -> 404, corrupt trusted.json & symlink config dir, 2nd-rename EIO rollback, concurrent dir swap, ENOSPC cleanup.
  const ghFetch: typeof fetch = async () => new Response(new Uint8Array(worldZip("Vanish v2")), { status: 200 });
  await installFromGitHub({ spec: "covel-ai/vanish", packsDir, gamesPath, slug: "vanish", fetch: ghFetch });
  const prepVanish = await prepareUpdatePack({ slug: "vanish", packsDir, gamesPath, fetch: ghFetch });
  await rm(join(packsDir, "vanish"), { recursive: true, force: true });
  assert.throws(() => commitPreparedPack(prepVanish, { packsDir, gamesPath }), { code: "not_found" });

  installFromZip({ zipBytes: makeV3PluginPackZip({ id: "ann.tx", versionTag: "v1" }), packsDir, gamesPath, slug: "tx" });
  grantPermission(findPacks({ packs: packsDir }), gamesPath, { id: "ann.tx", digest: inspectPermissions(findPacks({ packs: packsDir }), gamesPath, "en").find((p) => p.id === "ann.tx")!.digest!, uses: [] });
  const fail2nd = () => { let n = 0; return ((s: Parameters<typeof renameSync>[0], d: Parameters<typeof renameSync>[1]) => { if (++n === 2) throw Object.assign(new Error("EIO"), { code: "EIO" }); return renameSync(s, d); }) as typeof renameSync; };
  assert.throws(() => commitPreparedPack(prepareZipPack({ zipBytes: worldZip("Plain"), slug: "tx", replace: true }), { packsDir, gamesPath, hooks: { rename: fail2nd() } }), { code: "unavailable" });
  assert.throws(() => removeInstalledPack({ slug: "tx", packsDir, gamesPath, hooks: { rename: fail2nd() } }), { code: "unavailable" });
  assert.equal(existsSync(join(packsDir, "tx", "plugin.json")) && Boolean(trustFile(gamesPath).trusted["ann.tx"]), true);

  await symlink(root, join(root, "sym-data"));
  assert.throws(() => removeInstalledPack({ slug: "tx", packsDir, gamesPath: join(root, "sym-data", "games.db") }), { code: "not_allowed" });
  await writeFile(join(root, "trusted.json"), "{broken");
  assert.throws(() => installFromZip({ zipBytes: worldZip("X"), packsDir, gamesPath, slug: "tx", replace: true }), { code: "invalid_input" });
  assert.throws(() => removeInstalledPack({ slug: "tx", packsDir, gamesPath }), { code: "invalid_input" });
  await rm(join(root, "trusted.json"));
  removeInstalledPack({ slug: "tx", packsDir, gamesPath });

  // Concurrent live-dir replacement on rollback preserves both live dir and backup + throws conflict.
  const raceTarget = join(packsDir, "managed");
  assert.throws(() => commitPreparedPack(prepareZipPack({ zipBytes: worldZip("Race A"), slug: "managed", replace: true }), {
    packsDir, gamesPath,
    hooks: {
      beforeJsonCommit: () => { rmSync(raceTarget, { recursive: true, force: true }); renameSync(join(packsB, "managed"), raceTarget); },
      rename: (() => { throw Object.assign(new Error("EIO"), { code: "EIO" }); }) as typeof renameSync,
    },
  }), { code: "conflict" });
  assert.equal(await readFile(join(raceTarget, "notes.txt"), "utf8"), "hands off");
  assert.ok(readdirSync(root).some((n) => n.startsWith(".covel-backup-")));

  // ENOSPC mid-write leaves zero .covel-tmp / .covel-bak files.
  let wc = 0;
  assert.throws(() => commitPreparedPack(prepareZipPack({ zipBytes: worldZip("NoSpace"), slug: "nospace" }), {
    packsDir, gamesPath,
    hooks: { writeFd: (fd, data) => { if (++wc === 2) { writeFileSync(fd, Buffer.from(data).subarray(0, 4)); throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); } writeFileSync(fd, data); } },
  }), { code: "unavailable" });
  assert.equal(readdirSync(root).filter((n) => n.startsWith(".covel-tmp-") || n.startsWith(".covel-bak-")).length, 0);

  // 5. withPackLock: dead PID recovery, symlink refusal, backdated live PID never stolen.
  const lockDir = await tempDir(t, "covel-lock-"), lockPacks = join(lockDir, "packs"), lockGames = join(lockDir, "games.db"), lockFile = join(lockDir, ".covel-install.lock");
  await mkdir(lockPacks, { recursive: true });
  const dead = spawnSync(process.execPath, ["-e", ""]);
  await writeFile(lockFile, `${dead.pid}\n`);
  assert.equal(withPackLock(lockPacks, lockGames, () => "ok"), "ok");
  await writeFile(join(lockDir, "decoy"), "x");
  await symlink(join(lockDir, "decoy"), lockFile);
  assert.throws(() => withPackLock(lockPacks, lockGames, () => "no"), { code: "not_allowed" });
  rmSync(lockFile, { force: true });
  await writeFile(lockFile, `${process.pid}\n`);
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockFile, old, old);
  assert.throws(() => withPackLock(lockPacks, lockGames, () => "stolen"), { code: "conflict" });
  rmSync(lockFile, { force: true });
});

test("GitHub/catalog sources, checksums, redirects, subpaths, cross-source updates, Postgres state, and CLI subcommands", async (t) => {
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-h1-net-");
  const packsDir = join(root, "packs"), gamesPath = join(root, "games.db");

  let servedZip = makeV3PluginPackZip({ root: "demo-main", versionTag: "v1" });
  const multiRepo = (ver: string) => makeTestZip([
    { name: "repo-main/world.json", data: JSON.stringify({ title: { en: `Root ${ver}` }, summary: { en: "R" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: ver } } }), deflate: true },
    { name: "repo-main/shelf/world.json", data: JSON.stringify({ title: { en: `Shelf ${ver}` }, summary: { en: "S" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: ver } } }), deflate: true },
  ]);
  const cat = await startMockHttp(clean, (req, res) => {
    if (req.url === "/catalog.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        entries: [
          { id: "beacon-cat", title: "Beacon", archiveUrl: "/packs/beacon.zip", sha256: createHash("sha256").update(servedZip).digest("hex") },
          { id: "evil-pivot", title: "Pivot", archiveUrl: "https://evil.example/pack.zip" },
          { id: "dotdot", archiveUrl: "https://github.com/covel-ai/%2e%2e/attacker/evil/archive/main.zip" },
          { id: "port", archiveUrl: "https://github.com:8443/covel-ai/good/archive/main.zip" },
          { id: "shelf", title: "Shelf", github: "covel-ai/demo#shelf" },
          { id: "badref", title: "BadRef", github: "covel-ai/demo", ref: "../escape" },
          { id: "v1-entry", title: "Old V1", repository: "covel-ai/covel-worlds", sourceRef: "main" },
        ],
      }));
      return;
    }
    if (req.url?.startsWith("/v1-catalog.json")) {
      const u = new URL(req.url, "http://127.0.0.1");
      const cursor = u.searchParams.get("cursor");
      if (!cursor) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          items: [{ key: "github:1:worlds:package:shelf", id: "dup-pack", name: "Official Shelf", github: "covel-ai/demo", path: "shelf", ref: "main" }],
          nextCursor: "page-2",
        }));
      } else if (cursor === "page-2") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          items: [
            { key: "github:2:worlds:package:shelf", id: "dup-pack", name: "Fork Shelf", github: "covel-ai/fork", path: "shelf", ref: "main" },
            { key: "github:3:worlds:package:shelf", id: "page2-only", name: "Page 2 Shelf", github: "covel-ai/demo", path: "shelf", ref: "main" },
          ],
          nextCursor: null,
        }));
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: [], nextCursor: cursor }));
      }
      return;
    }
    if (req.url === "/bad-sha.json") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ entries: [{ id: "p", archiveUrl: "/p.zip", sha256: "not-hex" }] })); return; }
    if (req.url === "/packs/beacon.zip") { res.writeHead(200, { "content-type": "application/zip" }).end(servedZip); return; }
    res.writeHead(404).end();
  });

  // Untrusted sources, redirect to untrusted repo, malformed GitHub specs, default source protection.
  await assert.rejects(() => installFromGitHub({ spec: "stranger/pack", packsDir, gamesPath }), { code: "untrusted_source" });
  await assert.rejects(() => fetchCatalog(`${cat.url}/catalog.json`, gamesPath), { code: "untrusted_source" });
  await assert.rejects(() => installFromGitHub({ spec: "covel-ai/good", packsDir, gamesPath, fetch: async () => new Response(null, { status: 302, headers: { location: "https://codeload.github.com/attacker/evil/zip/HEAD" } }) }), { code: "untrusted_source" });
  for (const badSpec of ["https://github.com/covel-ai/good/tree/%ZZ", "covel-ai/demo@main@next", "covel-ai/demo@"]) assert.throws(() => parseGitHubSpec(badSpec), { code: "invalid_input" });
  assert.throws(() => removeTrustedSource(gamesPath, "github:covel-ai/*"), { code: "not_allowed" });

  addTrustedSource(gamesPath, cat.url);
  assert.ok(readTrustedSources(gamesPath).custom.includes(cat.url));
  await assert.rejects(() => fetchCatalog(`${cat.url}/bad-sha.json`, gamesPath), { code: "invalid_input" });
  const entries = await fetchCatalog(`${cat.url}/catalog.json`, gamesPath);
  assert.deepEqual([entries.find((e) => e.id === "shelf")?.installable, entries.find((e) => e.id === "v1-entry")?.installable], [true, false]);
  for (const badId of ["evil-pivot", "dotdot", "port"]) await assert.rejects(() => installFromCatalog({ catalogUrl: `${cat.url}/catalog.json`, entryId: badId, packsDir, gamesPath }), { code: "untrusted_source" });

  // Catalog install + update + GitHub/Catalog subpath inheritance on cross-source ZIP update.
  const catInst = await installFromCatalog({ catalogUrl: `${cat.url}/catalog.json`, entryId: "beacon-cat", packsDir, gamesPath });
  servedZip = makeV3PluginPackZip({ root: "demo-main", versionTag: "v2" });
  assert.notEqual((await updateInstalledPack({ slug: "beacon-cat", packsDir, gamesPath })).archiveSha256, catInst.archiveSha256);

  const repoFetch: typeof fetch = async (input, init) => String(input).startsWith("https://codeload.github.com/") ? new Response(new Uint8Array(multiRepo("v1")), { status: 200 }) : fetch(input, init);
  const ghShelf = await installFromGitHub({ spec: "covel-ai/demo#shelf", packsDir, gamesPath, slug: "ghshelf", fetch: repoFetch });
  assert.equal(ghShelf.title, "Shelf v1");
  assert.equal((await updateInstalledPack({ slug: "ghshelf", packsDir, gamesPath, zipBytes: multiRepo("v2") })).title, "Shelf v2");
  const catShelf = await installFromCatalog({ catalogUrl: `${cat.url}/catalog.json`, entryId: "shelf", packsDir, gamesPath, fetch: repoFetch });
  assert.equal(catShelf.title, "Shelf v1");
  assert.equal((await updateInstalledPack({ slug: "shelf", packsDir, gamesPath, zipBytes: multiRepo("v3") })).title, "Shelf v3");
  await assert.rejects(() => installFromCatalog({ catalogUrl: `${cat.url}/catalog.json`, entryId: "badref", packsDir, gamesPath, fetch: repoFetch }), { code: "invalid_input" });
  const v1Items = await fetchCatalog(`${cat.url}/v1-catalog.json?kind=worlds&limit=100`, gamesPath);
  assert.equal(v1Items.length, 3);
  assert.equal(v1Items[0]?.key, "github:1:worlds:package:shelf");
  assert.equal(v1Items[2]?.id, "page2-only");
  await assert.rejects(() => installFromCatalog({ catalogUrl: `${cat.url}/v1-catalog.json?kind=worlds&limit=100`, entryId: "dup-pack", packsDir, gamesPath, fetch: repoFetch }), { code: "conflict" });
  const disambig = await installFromCatalog({ catalogUrl: `${cat.url}/v1-catalog.json?kind=worlds&limit=100`, entryId: "github:3:worlds:package:shelf", packsDir, gamesPath, fetch: repoFetch });
  assert.equal(disambig.slug, "page2-only");
  assert.equal(disambig.source.kind === "catalog" ? disambig.source.entryId : "", "github:3:worlds:package:shelf");
  assert.equal((await updateInstalledPack({ slug: "page2-only", packsDir, gamesPath, fetch: repoFetch })).slug, "page2-only");
  await assert.rejects(() => fetchCatalog(`${cat.url}/v1-catalog.json?cursor=loop`, gamesPath), { code: "pack_too_large" });

  // CLI subcommands (install with --subpath, update --zip, sources add/list/remove, remove) + Postgres state path precedence + symlinked sources.json.
  const z1 = join(root, "b1.zip"), z2 = join(root, "b2.zip");
  await writeFile(z1, multiRepo("v1")); await writeFile(z2, multiRepo("v2"));
  const packCli = (args: string[], cwd?: string) => runCli([join(import.meta.dirname, "../cli/pack.ts"), ...args], { cwd });
  assert.equal((await packCli(["install", z1, "--id", "alpha", "--subpath", "shelf", "--packs", packsDir, "--games", gamesPath])).status, 0);
  assert.equal(listInstalledPacks(packsDir, gamesPath).find((p) => p.slug === "alpha")?.title, "Shelf v1");
  assert.equal((await packCli(["update", "alpha", "--zip", z2, "--packs", packsDir, "--games", gamesPath])).status, 0);
  assert.equal(listInstalledPacks(packsDir, gamesPath).find((p) => p.slug === "alpha")?.title, "Shelf v2");
  assert.equal((await packCli(["sources", "add", "github:cli-owner/repo", "--packs", packsDir, "--games", gamesPath])).status, 0);
  assert.match((await packCli(["sources", "--packs", packsDir, "--games", gamesPath])).stdout, /github:cli-owner\/repo/);
  assert.equal((await packCli(["sources", "remove", "github:cli-owner/repo", "--packs", packsDir, "--games", gamesPath])).status, 0);
  assert.equal((await packCli(["remove", "alpha", "--packs", packsDir, "--games", gamesPath])).status, 0);

  const pgCwd = await tempDir(clean, "covel-pgcwd-"), pgData = await tempDir(clean, "covel-pgdata-"), pgUrl = "postgres://u:SuperSecret@db.example/sample";
  const pgEnv = { ...process.env, COVEL_HOME: pgData, COVEL_MODELS: "", COVEL_GAMES: "", COVEL_PACKS: "" };
  assert.equal((await runCli([join(import.meta.dirname, "../cli/pack.ts"), "sources", "add", "github:pg-org/*", "--games", pgUrl, "--packs", join(pgData, "packs")], { cwd: pgCwd, env: pgEnv })).status, 0);
  assert.deepEqual([existsSync(join(pgCwd, "postgres:")), existsSync(join(pgData, "sources.json"))], [false, true]);
  assert.equal(resolveTrustGames({ games: pgUrl, models: join(root, "def", "models.json"), packs: join(root, "cust-packs") }), join(root, "def", "games.db"));

  await rm(join(root, "sources.json"), { force: true });
  await symlink(join(root, "dangling-sources.json"), join(root, "sources.json"));
  assert.throws(() => addTrustedSource(gamesPath, "github:other/*"), { code: "not_allowed" });
});

test("a world owns separate plugins, grants, updates and removals as one installed pack", async (t) => {
  const dir = await tempDir(t, "covel-bundle-");
  const gamesPath = join(dir, "games.db"), packsDir = join(dir, "packs"), slug = "fleet";
  const opts = { gamesPath, packsDir, slug }, folder = join(packsDir, slug);
  const plugin = (id: string, path: string, tag = "") => [
    { name: path + "plugin.json", data: JSON.stringify({ id, title: { en: id }, summary: {} }) },
    { name: path + "index.ts", data: `import { definePlugin } from "#kernel"; export default definePlugin({ id: "${id}" }); // ${tag}` },
  ];
  const world = { name: "world.json", data: JSON.stringify({ title: { en: "Fleet" }, main: "official.narrator", plugins: ["official.narrator", "ann.mail", "ann.wind"] }) };
  const root = [world, ...plugin("ann.mail", "")], tail = plugin("ann.wind", "plugins/wind/");
  const bow = plugin("ann.bow", "plugins/bow/");
  for (const bad of [plugin("ann.mail", "plugins/twin/"), plugin("official.bow", "plugins/bow/"), [bow[0]!]]) {
    assert.throws(() => installFromZip({ ...opts, zipBytes: makeTestZip([...root, ...tail, ...bad]) }), /duplicate|built-in|index.ts/i);
    assert.ok(!existsSync(folder));
  }
  for (const name of ["stray", "bow/index.ts", "wind/world.json", "wind/theme.json", "wind/plugins/nested/index.ts"]) {
    const zipBytes = makeTestZip([...root, ...tail, { name: "plugins/" + name, data: "{}" }]);
    assert.throws(() => installFromZip({ ...opts, zipBytes }), { code: "invalid_input" });
  }
  const tooMany = Array.from({ length: 33 }, (_, i) => plugin(`ann.p${i}`, `plugins/p${i}/`)).flat();
  assert.throws(() => installFromZip({ ...opts, zipBytes: makeTestZip([world, ...tooMany]) }), /32 bundled/);
  const record = installFromZip({ ...opts, zipBytes: makeTestZip([...root, ...tail, ...bow]) });
  assert.deepEqual([record.pluginId, record.bundledPlugins], ["ann.mail", ["ann.bow", "ann.wind"]]);
  const discover = () => findPacks({ packs: packsDir }), packs = discover();
  assert.deepEqual(packs.worlds.get(slug)?.plugins, ["official.narrator", "ann.mail", "ann.wind", "ann.bow"]);
  assert.deepEqual([...snapshot(folder).files.keys()], ["index.ts"]);
  const listed = await runCli(["cli/covel.ts", "pack", "list", "--json", "--games", gamesPath, "--packs", packsDir]);
  const { plugins, worlds } = JSON.parse(listed.stdout);
  assert.deepEqual(plugins.filter((p: { pack?: string }) => p.pack === slug).map((p: { id: string }) => p.id), ["ann.bow", "ann.wind"]);
  assert.ok(!worlds.find((w: { id: string }) => w.id === slug).missingPlugins);
  const wind = packs.plugins.get("ann.wind")!;
  assert.ok(trustHint(wind, gamesPath).includes(`--packs '${packsDir}'`));
  const inspect = () => inspectPermissions(discover(), gamesPath, "en");
  assert.deepEqual(inspect().map((p) => [p.status, p.pack]), Array(3).fill(["untrusted", slug]));
  for (const p of inspect()) grantPermission(packs, gamesPath, { id: p.id, digest: p.digest!, uses: p.uses });
  assert.equal((await loadPlugins(discover(), gamesPath)).plugins.filter((p) => p.id.startsWith("ann.")).length, 3);
  assert.throws(() => installFromZip({ ...opts, slug: "clash", zipBytes: makeV3PluginPackZip({ id: "ann.bow" }) }), { code: "conflict" });
  await updateInstalledPack({ ...opts, zipBytes: makeTestZip([...root, ...tail]) });
  assert.equal(inspect().find((p) => p.id === "ann.wind")?.status, "trusted");
  await updateInstalledPack({ ...opts, zipBytes: makeTestZip([...root, ...plugin("ann.wind", "plugins/wind/", "changed")]) });
  assert.deepEqual(Object.fromEntries(inspect().map((p) => [p.id, p.status])), { "ann.mail": "trusted", "ann.wind": "changed" });
  assert.ok(!trustFile(gamesPath).trusted["ann.bow"]);
  removeInstalledPack(opts);
  assert.deepEqual(trustFile(gamesPath).trusted, {});
  const alone = installFromZip({ ...opts, zipBytes: makeTestZip([{ ...world, data: world.data.replace('"ann.mail",', "") }, ...tail]) });
  assert.deepEqual([alone.kinds, alone.pluginId, alone.bundledPlugins], [["world", "plugin"], undefined, ["ann.wind"]]);
  // A manually added sibling has no installed.json entry. Both its manifest and stored IDs matter.
  await mkdir(join(folder, "plugins/bow"));
  for (const { name, data } of bow) await writeFile(join(folder, name), data);
  for (const p of inspect()) grantPermission(discover(), gamesPath, { id: p.id, digest: p.digest!, uses: p.uses });
  for (const name of ["world.json", "plugins"]) {
    const target = join(folder, name);
    renameSync(target, target + ".bak");
    await symlink(join(dir, "absent"), target);
    assert.ok(discover().errors.has(folder));
    await rm(target);
    renameSync(target + ".bak", target);
  }
  await symlink(folder, join(folder, "plugins/linked"));
  assert.match(discover().errors.get(folder)!, /symbolic link/i);
  await rm(join(folder, "plugins/bow/index.ts"));
  await writeFile(join(folder, "plugins/wind/plugin.json"), "{");
  assert.deepEqual(removeInstalledPack(opts).removedPluginIds.sort(), ["ann.bow", "ann.wind"]);
  assert.deepEqual(trustFile(gamesPath).trusted, {});
});

test("only standalone packs can host providers and dependencies must be standalone game plugins", async (t) => {
  const dir = await tempDir(t, "covel-host-"), gamesPath = join(dir, "games.db"), packsDir = join(dir, "packs");
  const opts = { gamesPath, packsDir }, origin = "https://example.com", id = "ann.provider";
  const host = [
    { name: "plugin.json", data: JSON.stringify({ id, title: { en: "Host" }, summary: {}, scope: "host",
      provider: { id: "demo", label: { en: "Host" }, protocol: "openai-chat", baseUrl: origin },
      permissions: { http: [{ origin, methods: ["POST"] }] } }) },
    { name: "index.ts", data: "throw Error('must never run')" },
  ];
  const world = { name: "world.json", data: JSON.stringify({ title: { en: "Bay" }, main: "official.narrator", plugins: [] }) };
  const child = host.map((f) => ({ ...f, name: "plugins/a/" + f.name }));
  for (const entries of [[world, ...host], [world, ...child], [...host, ...child], [{ name: "theme.json", data: "{}" }, ...host]]) {
    assert.throws(() => installFromZip({ ...opts, slug: "bad", zipBytes: makeTestZip(entries) }), /standalone|plugins directory/);
  }
  for (const zipBytes of [makeTestZip(host), makeV3PluginPackZip({ id })]) {
    const prepared = prepareZipPack({ slug: "dependency", zipBytes });
    assert.throws(() => commitPreparedPack({ ...prepared, expectedPluginId: id }, opts), /standalone game plugin/);
  }
  const record = installFromZip({ ...opts, slug: "provider", zipBytes: makeTestZip(host) });
  const folder = join(packsDir, record.slug);
  assert.equal(record.pluginDigest, snapshot(folder, true).digest);
  await writeFile(join(folder, world.name), world.data);
  const packs = findPacks({ packs: packsDir });
  assert.match(packs.errors.get(folder)!, /standalone/);
  assert.ok(!packs.plugins.has(id));
});

test("dependency slugs avoid built-ins and folders created during download, unless explicitly requested", async (t) => {
  const dir = await tempDir(t, "covel-slugs-"), gamesPath = join(dir, "games.db"), packsDir = join(dir, "packs");
  const id = "ann.light", spec = "covel-ai/mistport";
  const opts = { spec, gamesPath, expectedPluginId: id, fetch: async () => new Response(new Uint8Array(makeV3PluginPackZip({ id, standalone: true }))) };
  const prepared = await downloadGitHubPack(opts);
  await mkdir(join(packsDir, "Mistport-2"), { recursive: true });
  assert.equal(commitPreparedPack(prepared, { gamesPath, packsDir }).record.slug, "mistport-3");
  await assert.rejects(installFromGitHub({ ...opts, packsDir, slug: "mistport" }), { code: "not_allowed" });
});

test("world plugin links need an exact, confirmed download followed by independent consent", async (t) => {
  const clean = cleanup(t), dir = await tempDir(clean, "covel-links-");
  const games = join(dir, "games.db"), packs = join(dir, "packs"), spec = "covel-ai/tools@v1#packs/light";
  const world = { title: { en: "Bay" }, main: "official.narrator", plugins: ["official.narrator", "ann.light"],
    pluginSources: { "ann.light": spec, "ann.tide": "stranger/tide" } };
  const archive = (pluginSources: Record<string, string>) =>
    makeTestZip([{ name: "world.json", data: JSON.stringify({ ...world, pluginSources }) }]);
  for (const bad of [{ invalid: spec }, { "official.fake": spec }, { "ann.light": "https://example.com/repo" },
    { "ann.light": "owner/repo#../file" }, Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`ann.p${i}`, spec]))]) {
    assert.throws(() => installFromZip({ slug: "bay", packsDir: packs, gamesPath: games, zipBytes: archive(bad) }), { code: "invalid_input" });
  }
  const zipBytes = archive(world.pluginSources);
  installFromZip({ slug: "bay", packsDir: packs, gamesPath: games, zipBytes });
  const list = await runCli(["cli/pack.ts", "list", "--games", games, "--packs", packs]);
  assert.ok(list.stdout.includes(`fetch-plugin bay ann.light --packs '${packs}' --games '${games}'`));
  const json = await runCli(["cli/pack.ts", "list", "--json", "--games", games, "--packs", packs]);
  const bay = JSON.parse(json.stdout).worlds.find((w: { id: string }) => w.id === "bay");
  assert.deepEqual(bay.missingPlugins, [{ id: "ann.light", spec, required: true }, { id: "ann.tide", spec: "stranger/tide", required: false }]);
  const cli = await runNodeStdin(["cli/pack.ts", "--language", "en", "--games", games, "--packs", packs, "fetch-plugin", "bay", "ann.light"], "no\n");
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(cli.stdout.includes(spec) && cli.stdout.includes("Type yes"));
  assert.equal(listInstalledPacks(packs, games).length, 1);
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let downloads = 0, plugin = "ann.wrong";
  const prog = await createProgram({ games, packs });
  clean.add(() => prog.close());
  const web = await startWeb(clean, { ...prog, packFetch: async (url: Parameters<typeof fetch>[0]) => {
    if (++downloads === 2) { started.resolve(); await finish.promise; }
    assert.equal(String(url), "https://codeload.github.com/covel-ai/tools/zip/v1");
    return new Response(new Uint8Array(makeV3PluginPackZip({ id: plugin, root: "tools-v1/packs/light", standalone: true })));
  } });
  const links = async () => (await web.get<Start>("/start")).body.installedPacks.find((p) => p.slug === "bay")!.missingPlugins;
  assert.deepEqual(await links(), bay.missingPlugins);
  const request = { kind: "dependency", world: "bay", expectedPluginId: "ann.light", spec, confirmed: true };
  const post = (overrides = {}) => web.post("/packs/install", { ...request, ...overrides });
  assert.equal((await post({ confirmed: false })).status, 400);
  assert.equal((await post({ spec: "covel-ai/other" })).status, 409);
  assert.equal((await post({ expectedPluginId: "ann.tide", spec: "stranger/tide" })).status, 403);
  assert.equal(downloads, 0);
  assert.equal((await post()).status, 400);
  assert.equal(listInstalledPacks(packs, games).length, 1);
  plugin = "ann.light";
  const pending = post();
  await started.promise;
  removeInstalledPack({ slug: "bay", packsDir: packs, gamesPath: games });
  finish.resolve();
  assert.equal((await pending).status, 409);
  assert.deepEqual(listInstalledPacks(packs, games), []);
  const reinstall = await fetch(`${web.base}/packs/install/zip?slug=bay`, {
    method: "POST", headers: { "content-type": "application/zip" }, body: new Uint8Array(zipBytes),
  });
  assert.equal(reinstall.status, 200);
  assert.equal((await post()).status, 200);
  assert.equal((await links())?.length, 1);
  assert.equal((await post()).status, 409);
  assert.equal(downloads, 3);
  const [outside] = (await web.get<Start>("/start")).body.permissions;
  assert.equal(outside?.status, "untrusted");
  const create = () => web.post("/games", { world: "bay", language: "en" });
  assert.equal((await create()).status, 403);
  const { id, digest, uses } = outside!;
  assert.equal((await web.post("/permissions/grant", { id, digest, uses, slot: null, scope: "game" })).status, 200);
  assert.equal((await create()).status, 200);
  assert.equal((await web.post("/packs/remove", { slug: "bay" })).status, 200);
  assert.deepEqual(listInstalledPacks(packs, games).map((p) => p.slug), ["light"]);
  assert.ok(trustFile(games).trusted["ann.light"]);
  installFromZip({ slug: "bay", packsDir: packs, gamesPath: games, zipBytes: archive({ "ann.fog": spec }) });
  const fogZip = join(dir, "fog.zip");
  await writeFile(fogZip, makeV3PluginPackZip({ id: "ann.fog", root: "tools-v1/packs/light", standalone: true }));
  const fetchShim = "data:text/javascript," + encodeURIComponent('import{readFileSync}from"node:fs";globalThis.fetch=async()=>new Response(readFileSync(process.env.COVEL_TEST_ZIP));');
  const fetched = await runNodeStdin(["--import", fetchShim,
    "cli/covel.ts", "pack", "fetch-plugin", "bay", "ann.fog", "--id", "custom", "--games", games, "--packs", packs],
    "yes\n", undefined, { ...process.env, COVEL_TEST_ZIP: fogZip });
  assert.equal(fetched.status, 0, fetched.stderr);
  assert.equal(findPacks({ packs }).plugins.get("ann.fog")?.folder, join(packs, "custom"));
  assert.ok(!trustFile(games).trusted["ann.fog"]);
});

test("web /packs API: auth/CSRF, V1/size/untrusted refusals, A7 consent, non-blocking & TOCTOU updates, i18n, memory/public 403", async (t) => {
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-h1-web-");
  const packsDir = join(root, "packs"), games = join(root, "games.db"), marker = join(root, "web-never-ran.txt");

  let ghV = makeV3PluginPackZip({ root: "gh-pack", id: "ann.ghpack", versionTag: "v1", marker });
  let releaseGate!: () => void;
  let gate: Promise<void> | null = null;
  const mockFetch: typeof fetch = async (input) => {
    if (gate) await gate;
    if (String(input).startsWith("https://codeload.github.com/covel-ai/")) return new Response(new Uint8Array(ghV), { status: 200, headers: { "content-type": "application/zip" } });
    return new Response("not found", { status: 404 });
  };

  const prog = await createProgram({ packs: packsDir, games });
  clean.add(() => prog.close());
  const web = await startWeb(clean, { ...prog, password: "secret", packFetch: mockFetch });
  const auth = { authorization: "Basic " + Buffer.from(":secret").toString("base64") };

  assert.equal((await web.get("/packs")).status, 401);
  assert.equal((await web.post("/packs/remove", { slug: "x" }, { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await web.get<Start>("/start", auth)).body.canInstallPacks, true);

  // Bad slug, V1 ZIP, oversized ZIP (413 pack_too_large), untrusted repo.
  assert.equal((await fetch(`${web.base}/packs/install/zip?slug=../evil`, { method: "POST", headers: { "content-type": "application/zip", ...auth }, body: new Uint8Array(ghV) })).status, 400);
  const v1Res = await fetch(`${web.base}/packs/install/zip?slug=old-v1`, { method: "POST", headers: { "content-type": "application/zip", ...auth }, body: new Uint8Array(makeTestZip([{ name: "v1/world.yaml", data: "name: Old\n" }])) });
  assert.deepEqual([v1Res.status, ((await v1Res.json()) as { error: { code: string } }).error.code], [400, "v1_pack"]);
  const huge = await rawHttp(web.port, { path: "/packs/install/zip?slug=huge", headers: { host: `localhost:${web.port}`, origin: web.base, ...auth, "content-type": "application/zip", "content-length": String(25 * 1024 * 1024) } });
  assert.deepEqual([huge.status, (JSON.parse(huge.body) as { error: { code: string } }).error.code], [413, "pack_too_large"]);
  assert.equal((await web.post("/packs/install", { kind: "github", spec: "stranger/evil" }, auth)).status, 403);

  // Install trusted GitHub pack -> untrusted A7 -> grant -> playable -> update flips changed & blocks call.
  const ghRes = await web.post<{ installed: InstalledPackView[]; permissions: ExternalPluginPermission[] }>("/packs/install", { kind: "github", spec: "covel-ai/ghpack" }, auth);
  assert.deepEqual([ghRes.status, ghRes.body.permissions[0]!.status, existsSync(marker)], [200, "untrusted", false]);
  assert.equal((await web.post("/games", { world: "ghpack", language: "en" }, auth)).status, 403);
  const perm = ghRes.body.permissions[0]!;
  assert.equal((await web.post("/permissions/grant", { id: perm.id, digest: perm.digest, uses: perm.uses }, auth)).status, 200);
  const gameRes = await web.post("/games", { world: "ghpack", language: "en" }, auth);
  assert.equal(gameRes.status, 200, gameRes.text);
  const gameId = gameRes.body.id as string;

  ghV = makeV3PluginPackZip({ root: "gh-pack", id: "ann.ghpack", versionTag: "v2", marker });
  const updRes = await web.post("/packs/update", { slug: "ghpack" }, auth);
  assert.equal(updRes.body.permissions[0].status, "changed");
  assert.equal((await web.post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "hi" }, request: "r1" }, auth)).status, 400);

  // Slow update TOCTOU: remove + local ZH ZIP reinstall returns zh title immediately & causes slow update to return 409; delete-only causes 404; slow download doesn't block /games.
  ghV = worldZip("Late GH");
  gate = new Promise<void>((r) => { releaseGate = r; });
  const slowUpd = web.post("/packs/update", { slug: "ghpack" }, auth);
  assert.equal((await web.post("/games", { world: "mistport", language: "en" }, auth)).status, 200);
  assert.equal((await web.post("/packs/remove", { slug: "ghpack" }, auth)).status, 200);
  const zhRes = await fetch(`${web.base}/packs/install/zip?slug=ghpack&name=choice.zip&language=zh`, { method: "POST", headers: { "content-type": "application/zip", ...auth }, body: new Uint8Array(worldZip("User choice", "\u7528\u6237\u9009\u62e9")) });
  assert.equal(((await zhRes.json()) as { pack: InstalledPackView }).pack.title, "\u7528\u6237\u9009\u62e9");
  assert.equal((await web.get<Start>("/start?language=zh", auth)).body.installedPacks.find((p) => p.slug === "ghpack")?.title, "\u7528\u6237\u9009\u62e9");
  releaseGate();
  assert.equal((await slowUpd).status, 409);

  // Replace with subpath preservation + sources add/remove + corrupt sources.json resilient /start + remove path-free.
  gate = null;
  assert.equal((await web.post("/packs/remove", { slug: "ghpack" }, auth)).status, 200);
  assert.equal((await web.post("/packs/install", { kind: "github", spec: "covel-ai/racepack", slug: "race" }, auth)).status, 200);
  gate = new Promise<void>((r) => { releaseGate = r; });
  const delUpd = web.post("/packs/update", { slug: "race" }, auth);
  const remRace = await web.post("/packs/remove", { slug: "race" }, auth);
  assert.equal(remRace.status === 200 && !remRace.text.includes(root), true);
  releaseGate();
  assert.equal((await delUpd).status, 404);
  assert.equal((await web.post("/packs/sources", { action: "add", source: "github:my-org/*" }, auth)).status, 200);
  assert.equal((await web.post("/packs/sources", { action: "remove", source: "github:my-org/*" }, auth)).status, 200);
  await writeFile(join(root, "sources.json"), "{not-json");
  assert.equal((await web.get("/start", auth)).status, 200);

  // :memory: and public mode disable pack installation with 403.
  const mem = await createProgram({ packs: packsDir, games: ":memory:" });
  clean.add(() => mem.close());
  const memWeb = await startWeb(clean, mem);
  assert.deepEqual([(await memWeb.get<Start>("/start")).body.canInstallPacks, (await memWeb.post("/packs/remove", { slug: "x" })).status], [false, 403]);
  const visitors = await createPublicVisitors();
  clean.add(() => visitors.disposeAll());
  const pubWeb = await startWeb(clean, { public: visitors });
  assert.deepEqual([(await pubWeb.get<Start>("/start")).body.canInstallPacks, (await pubWeb.get("/packs")).status, (await pubWeb.post("/packs/remove", { slug: "x" })).status], [false, 403, 403]);
});

test("covel plugin spec resolution, repo+name install fallback, --home, config, init, and Agent Skills sync", async (t) => {
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-plugin-dev-");
  const home = join(root, "home");
  const packsDir = join(home, "packs");
  const gamesPath = join(home, "games.db");

  // 1. Pure spec resolution matrix (official shorthand, repo+plugin, GitHub URL, ZIP, catalog).
  assert.deepEqual(resolvePluginAddSpec("atlas"), {
    kind: "github", spec: "covel-ai/covel-plugins", subpath: "plugins/atlas", fallbackSubpaths: [], defaultSlug: "atlas",
  });
  assert.deepEqual(resolvePluginAddSpec("covel.openai-codex@v0.1.0"), {
    kind: "github", spec: "covel-ai/covel-plugins@v0.1.0", subpath: "plugins/openai-codex", fallbackSubpaths: [], defaultSlug: "openai-codex",
  });
  assert.deepEqual(resolvePluginAddSpec("covel-ai/covel-plugins/schedules@main"), {
    kind: "github", spec: "covel-ai/covel-plugins@main", subpath: "plugins/schedules", fallbackSubpaths: [], defaultSlug: "schedules",
  });
  assert.deepEqual(resolvePluginAddSpec("alice/rpg-packs/weather@v2"), {
    kind: "github", spec: "alice/rpg-packs@v2", subpath: "plugins/weather", fallbackSubpaths: ["weather"], defaultSlug: "weather",
  });
  assert.deepEqual(resolvePluginAddSpec("./local.zip"), { kind: "zip", path: "./local.zip" });
  assert.deepEqual(resolvePluginAddSpec("https://api.covel.cc/v1/catalog", { entry: "atlas" }), {
    kind: "catalog", catalogUrl: "https://api.covel.cc/v1/catalog", entryId: "atlas",
  });
  assert.throws(() => resolvePluginAddSpec("https://api.covel.cc/v1/catalog"), { code: "invalid_input" });

  // 2. Repo+name install tries plugins/<name> then falls back to <name> using a single ZIP download.
  const marker = join(root, "never-ran.txt");
  const thirdPartyZip = makeTestZip([
    { name: "rpg-packs-main/weather/plugin.json", data: JSON.stringify({ id: "alice.weather", title: { en: "Weather" }, summary: { en: "Rain" }, uses: [] }) },
    { name: "rpg-packs-main/weather/index.ts", data: 'import { definePlugin } from "#kernel"; export default definePlugin({ id: "alice.weather" });\n' },
  ]);
  addTrustedSource(gamesPath, "github:alice/*");
  let fetches = 0;
  const mockFetch: typeof fetch = async (input) => {
    fetches++;
    if (String(input).startsWith("https://codeload.github.com/alice/rpg-packs/zip/")) {
      return new Response(new Uint8Array(thirdPartyZip), { status: 200, headers: { "content-type": "application/zip" } });
    }
    return new Response("not found", { status: 404 });
  };
  const installed = await installPluginSpec(resolvePluginAddSpec("alice/rpg-packs/weather@main"), { packsDir, gamesPath, fetch: mockFetch });
  assert.equal(fetches, 1);
  assert.equal(installed.slug, "weather");
  assert.equal(installed.pluginId, "alice.weather");
  assert.equal(installed.source.kind === "github" ? installed.source.subpath : "", "weather");
  assert.equal(existsSync(marker), false);

  // 3. End-to-end CLI: --home + plugin (add/list/trust/revoke/remove/sources) + config + init + skills.
  const covelCli = (args: string[], input = "") =>
    runNodeStdin([join(import.meta.dirname, "../cli/covel.ts"), ...args], input);

  const localZip = join(root, "local-plug.zip");
  await writeFile(localZip, makeV3PluginPackZip({ root: "lp", id: "ann.localplug", versionTag: "v1", marker }));
  const addRes = await covelCli(["--home", home, "plugin", "add", localZip, "--id", "lp", "--json"]);
  assert.equal(addRes.status, 0, addRes.stderr);
  assert.equal(JSON.parse(addRes.stdout).installed.pluginId, "ann.localplug");
  assert.equal(existsSync(marker), false);

  const listUntrusted = JSON.parse((await covelCli(["--home", home, "plugin", "list", "--json"])).stdout) as { external: { id: string; status: string }[] };
  assert.equal(listUntrusted.external.find((p) => p.id === "ann.localplug")?.status, "untrusted");

  const trustRes = await covelCli(["--home", home, "plugin", "trust", "ann.localplug"], "yes\n");
  assert.equal(trustRes.status, 0, trustRes.stderr);
  const listTrusted = JSON.parse((await covelCli(["--home", home, "plugin", "list", "--json"])).stdout) as { external: { id: string; status: string }[] };
  assert.equal(listTrusted.external.find((p) => p.id === "ann.localplug")?.status, "trusted");

  assert.equal((await covelCli(["--home", home, "plugin", "revoke", "ann.localplug", "--json"])).status, 0);
  const listRevoked = JSON.parse((await covelCli(["--home", home, "plugin", "list", "--json"])).stdout) as { external: { id: string; status: string }[] };
  assert.equal(listRevoked.external.find((p) => p.id === "ann.localplug")?.status, "untrusted");
  assert.equal((await covelCli(["--home", home, "plugin", "remove", "lp", "--json"])).status, 0);

  // PostgreSQL keeps trust beside the models file even when packs are elsewhere.
  const pgHome = join(root, "pg-home"), pgAlt = join(root, "pg-alt"), pgRoot = join(root, "pg-ext");
  const pgEnv = { ...process.env, COVEL_HOME: pgHome, COVEL_MODELS: "", COVEL_GAMES: "", COVEL_PACKS: "" };
  const pgBase = ["--games", "postgresql://db.invalid/covel", "--packs", join(pgRoot, "packs")];
  const pgCli = async (args: string[], input = "") => {
    const result = await runNodeStdin(["cli/covel.ts", ...pgBase, ...args], input, undefined, pgEnv);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  await pgCli(["plugin", "add", localZip, "--id", "pgplug", "--json"]);
  for (const dir of [pgHome, pgAlt]) {
    const opts = dir === pgHome ? [] : ["--models", join(dir, "models.json")];
    const status = async () => JSON.parse(await pgCli(["plugin", "list", "--json", ...opts])).external[0].status;
    const trust = ["plugin", "trust", "ann.localplug", ...opts];
    if (dir === pgHome) await pgCli(trust, "no\n");
    assert.equal(await status(), "untrusted");
    await pgCli(trust, "yes\n");
    assert.ok(existsSync(join(dir, "trusted.json")));
    assert.equal(existsSync(join(pgRoot, "trusted.json")), false);
    assert.equal(await status(), "trusted");
    const { plugins } = JSON.parse(await pgCli(["pack", "list", "--json", ...opts]));
    assert.ok(plugins.some((p: { id: string; trusted: boolean }) => p.id === "ann.localplug" && p.trusted));
    await pgCli(["plugin", "revoke", "ann.localplug", "--json", ...opts]);
    assert.equal(await status(), "untrusted");
  }

  // skills sync & config inspect.
  const syncRes = await covelCli(["--home", home, "skills", "sync", "--json"]);
  assert.equal(syncRes.status, 0, syncRes.stderr);
  assert.deepEqual(JSON.parse(syncRes.stdout).synced, ["create-world", "create-plugin"]);
  assert.equal(existsSync(join(home, ".agents/skills/create-world/SKILL.md")), true);
  assert.equal(existsSync(join(home, ".agents/skills/create-world/references/authors.md")), true);
  assert.equal(existsSync(join(home, ".agents/skills/create-plugin/SKILL.md")), true);

  // Missing env var referenced by models.json is surfaced by covel config (without leaking secrets).
  await writeFile(
    join(home, "models.json"),
    JSON.stringify({ providers: { gw: { url: "https://example.com/v1", key: "COVEL_TEST_MISSING_ENV_KEY" } }, text: { default: "gw/m1" } }),
  );
  const cfgText = await covelCli(["--home", home, "config"]);
  assert.equal(cfgText.status, 0, cfgText.stderr);
  assert.match(cfgText.stdout, /missing env: COVEL_TEST_MISSING_ENV_KEY/);
  assert.match(cfgText.stdout, /game=\(none\)/);
  const cfgRes = await covelCli(["--home", home, "config", "--json"]);
  assert.equal(cfgRes.status, 0, cfgRes.stderr);
  const cfg = JSON.parse(cfgRes.stdout) as {
    home: string;
    models: { missingEnv?: string[]; providers: { missingEnv?: string }[] };
    skills: { entries: { upToDate: boolean }[] };
  };
  assert.equal(cfg.home, home);
  assert.deepEqual(cfg.models.missingEnv, ["COVEL_TEST_MISSING_ENV_KEY"]);
  assert.equal(cfg.models.providers[0]?.missingEnv, "COVEL_TEST_MISSING_ENV_KEY");
  assert.equal(cfg.skills.entries.every((e) => e.upToDate), true);

  // init world & init plugin scaffold valid packs with bundled Agent Skills and pass pack check!
  const worldOut = join(root, "frost-harbor");
  const initWorld = await covelCli(["init", "world", worldOut, "--json"]);
  assert.equal(initWorld.status, 0, initWorld.stderr);
  assert.equal(existsSync(join(worldOut, ".agents/skills/create-world/SKILL.md")), true);
  const checkWorld = await covelCli(["--home", home, "pack", "check", worldOut]);
  assert.equal(checkWorld.status, 0, checkWorld.stderr);

  const plugParent = join(root, "dev-plugs");
  const plugOut = join(plugParent, "timer");
  const initPlug = await covelCli(["init", "plugin", plugOut, "--id", "demo.timer", "--json"]);
  assert.equal(initPlug.status, 0, initPlug.stderr);
  assert.match(JSON.parse(initPlug.stdout).nextSteps[0], /^covel plugin trust demo\.timer/);
  assert.equal(existsSync(join(plugOut, ".agents/skills/create-plugin/SKILL.md")), true);
  assert.equal((await covelCli(["--home", home, "plugin", "trust", "demo.timer", "--packs", plugParent], "yes\n")).status, 0);
  const checkPlug = await covelCli(["--home", home, "pack", "check", plugOut, "--packs", plugParent]);
  assert.equal(checkPlug.status, 0, checkPlug.stderr);

  // Custom unmanaged user skills are never overwritten by covel skills sync.
  const customRoot = join(root, "custom-skills-dir");
  const customWorldSkill = join(customRoot, ".agents/skills/create-world/SKILL.md");
  await mkdir(join(customRoot, ".agents/skills/create-world"), { recursive: true });
  await writeFile(customWorldSkill, "# My custom world skill\n");
  const customSync = await covelCli(["--home", home, "skills", "sync", customRoot, "--json"]);
  assert.equal(customSync.status, 0, customSync.stderr);
  assert.deepEqual(JSON.parse(customSync.stdout).skipped, ["create-world"]);
  assert.deepEqual(JSON.parse(customSync.stdout).synced, ["create-plugin"]);
  assert.equal(await readFile(customWorldSkill, "utf8"), "# My custom world skill\n");

  // pack create refuses --demo so offline demo mode never invokes real models.
  const demoPackCreate = await covelCli(["--home", home, "pack", "create", "A misty harbor", "--demo", "--json"]);
  assert.equal(demoPackCreate.status, 1);
  assert.equal(JSON.parse(demoPackCreate.stdout).error.code, "not_allowed");

  // Error-boundary checks: missing local ZIP -> not_found; init onto existing regular file -> conflict.
  const missingZip = await covelCli(["--home", home, "plugin", "add", join(root, "nope.zip"), "--json"]);
  assert.equal(missingZip.status, 1);
  assert.equal(JSON.parse(missingZip.stdout).error.code, "not_found");
  const blockingFile = join(root, "existing-file.txt");
  await writeFile(blockingFile, "keep");
  const initConflict = await covelCli(["init", "world", blockingFile, "--json"]);
  assert.equal(initConflict.status, 1);
  assert.equal(JSON.parse(initConflict.stdout).error.code, "conflict");

  // install.sh is POSIX-only (Linux/macOS); verify fail-closed guards on non-Windows hosts.
  if (process.platform !== "win32") {
    const installer = join(import.meta.dirname, "../install.sh");
    const pfx = join(root, "inst-pfx");
    const binDir = join(pfx, "bin");
    const libDir = join(pfx, "lib/covel");
    await mkdir(binDir, { recursive: true });
    await mkdir(join(libDir, "versions/0.0.1"), { recursive: true });
    await symlink("versions/0.0.1", join(libDir, "current"));
    const sentinel = join(root, "sentinel.txt");
    await writeFile(sentinel, "untouched");
    await symlink(sentinel, join(binDir, "covel"));
    const badVer = spawnSync("bash", [installer], {
      env: { ...process.env, PREFIX: pfx, COVEL_HOME: home, COVEL_VERSION: "../escape" },
      encoding: "utf8",
    });
    assert.notEqual(badVer.status, 0);
    assert.match(badVer.stderr, /invalid release version/);
    const earlyRefusal = spawnSync("bash", [installer], {
      env: { ...process.env, PREFIX: pfx, COVEL_HOME: home, COVEL_VERSION: "0.1.0-rc1", COVEL_RELEASE_BASE_URL: "file:///nonexistent" },
      encoding: "utf8",
    });
    assert.notEqual(earlyRefusal.status, 0);
    assert.match(earlyRefusal.stderr, /unmanaged/);
    const badUninstall = spawnSync("bash", [installer, "--uninstall"], {
      env: { ...process.env, PREFIX: pfx, COVEL_HOME: home },
      encoding: "utf8",
    });
    assert.notEqual(badUninstall.status, 0);
    assert.match(badUninstall.stderr, /unmanaged/);
    assert.equal(await readFile(sentinel, "utf8"), "untouched");
  }
});
});
