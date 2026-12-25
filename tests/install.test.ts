import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import {
  addTrustedSource,
  commitPreparedPack,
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
import { createProgram, resolveTrustGames } from "../cli/program.ts";
import { cleanup, closeHttp } from "./cleanup.ts";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins, trustFile } from "../cli/plugins.ts";
import { grantPermission, inspectPermissions } from "../cli/trust.ts";
import { extractZipToDir, parseZip } from "../cli/zip.ts";
import type { ExternalPluginPermission, InstalledPackView, Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { createPublicVisitors } from "../web/visitors.ts";

/** Minimal ZIP writer for tests supporting custom names, compression, Unix modes, flags, and spoofed sizes. */
export function makeTestZip(
  entries: {
    name: string;
    data?: Buffer | string;
    deflate?: boolean;
    unixMode?: number;
    flags?: number;
    cdFlags?: number;
    spoofUncompSize?: number;
    corruptCrc?: boolean;
    lfhName?: string;
    zeroLfhSizes?: boolean;
    dataDescriptor?: boolean;
  }[],
  opts: { eocdCount?: number } = {},
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = typeof e.data === "string" ? Buffer.from(e.data, "utf8") : (e.data ?? Buffer.alloc(0));
    const comp = e.deflate ? deflateRawSync(raw) : raw;
    const method = e.deflate ? 8 : 0;
    const crc = ((crc32(raw) >>> 0) ^ (e.corruptCrc ? 1 : 0)) >>> 0;
    const flags = e.flags ?? 0;
    const cdFlags = e.cdFlags ?? flags;
    const nameBuf = Buffer.from(e.name, "utf8");
    const lfhNameBuf = Buffer.from(e.lfhName ?? e.name, "utf8");
    const uncompSize = e.spoofUncompSize ?? raw.length;

    const lfh = Buffer.alloc(30 + lfhNameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(e.zeroLfhSizes ? 0 : crc, 14);
    lfh.writeUInt32LE(e.zeroLfhSizes ? 0 : comp.length, 18);
    lfh.writeUInt32LE(e.zeroLfhSizes ? 0 : uncompSize, 22);
    lfh.writeUInt16LE(lfhNameBuf.length, 26);
    lfhNameBuf.copy(lfh, 30);
    locals.push(lfh, comp);
    let ddLen = 0;
    if (e.dataDescriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(comp.length, 8);
      dd.writeUInt32LE(uncompSize, 12);
      locals.push(dd);
      ddLen = 16;
    }

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(cdFlags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(((e.unixMode ?? (e.name.endsWith("/") ? 0o040755 : 0o100644)) << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    centrals.push(cd);
    offset += lfh.length + comp.length + ddLen;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  const count = opts.eocdCount ?? entries.length;
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

test("ZIP unpacker extracts valid store/deflate archives, strips single root, and supports subpath", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-zip-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const zip = makeTestZip([
    { name: "repo-main/", data: "" },
    { name: "repo-main/world.json", data: '{"title":{"en":"Bay"}}', deflate: true },
    { name: "repo-main/texts/en.md", data: "Hello sea", deflate: false },
  ]);
  const res = extractZipToDir(zip, dir);
  assert.deepEqual(res.files.sort(), ["texts/en.md", "world.json"]);
  assert.equal(await readFile(join(dir, "texts/en.md"), "utf8"), "Hello sea");

  const monoZip = makeTestZip([
    { name: "mono-main/packs/isle/world.json", data: '{"title":{"en":"Isle"}}', deflate: true },
    { name: "mono-main/README.md", data: "Root readme" },
  ]);
  const sub = parseZip(monoZip, { subpath: "packs/isle" });
  assert.deepEqual(sub.files.map((f) => f.path), ["world.json"]);
});

test("ZIP unpacker refuses traversal, symlinks, bombs, collisions, encryption, and header mismatches", () => {
  for (const badName of ["../escape.txt", "a/../../escape.txt", "/etc/passwd", "a\\b.txt", "C:evil.txt", "foo\x00bar.txt"]) {
    assert.throws(
      () => parseZip(makeTestZip([{ name: badName, data: "x" }])),
      (err: { code?: string }) => err.code === "invalid_input",
      `expected rejection for ${JSON.stringify(badName)}`,
    );
  }

  // Symlink entry (POSIX 0o120777).
  assert.throws(
    () => parseZip(makeTestZip([{ name: "link.ts", data: "/etc/passwd", unixMode: 0o120777 }])),
    /symbolic link/i,
  );

  // Special file (FIFO 0o010644).
  assert.throws(
    () => parseZip(makeTestZip([{ name: "pipe", data: "", unixMode: 0o010644 }])),
    /special file/i,
  );

  // Case-insensitive duplicate and file/directory collision.
  assert.throws(
    () => parseZip(makeTestZip([{ name: "World.json", data: "a" }, { name: "world.json", data: "b" }])),
    /Duplicate/i,
  );
  assert.throws(
    () => parseZip(makeTestZip([{ name: "sub", data: "a" }, { name: "sub/file.txt", data: "b" }])),
    /Conflicting/i,
  );

  // Zip bomb: small compressed payload expanding past maxFileBytes (even with spoofed small uncompSize!).
  const bomb = makeTestZip([{ name: "bomb.txt", data: Buffer.alloc(64 * 1024, 65), deflate: true, spoofUncompSize: 100 }]);
  assert.throws(
    () => parseZip(bomb, { limits: { maxFileBytes: 4096, maxTotalBytes: 8192 } }),
    (err: { code?: string }) => err.code === "pack_too_large",
  );

  // Too many entries, encrypted flag, CRC mismatch, and LFH vs CD name mismatch.
  assert.throws(
    () => parseZip(makeTestZip([{ name: "a.txt", data: "1" }, { name: "b.txt", data: "2" }]), { limits: { maxEntries: 1 } }),
    (err: { code?: string }) => err.code === "pack_too_large",
  );
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "1", flags: 1 }])), /Encrypted/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "1", corruptCrc: true }])), /checksum/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", lfhName: "b.txt", data: "1" }])), /Mismatched/i);
});

function makeV3PluginPackZip(options: { root?: string; id?: string; versionTag?: string; marker?: string } = {}) {
  const prefix = options.root ? `${options.root}/` : "";
  const id = options.id ?? "ann.beacon";
  const tag = options.versionTag ?? "v1";
  const markerLine = options.marker
    ? `if (typeof process !== "undefined") process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(options.marker)}, "ran");`
    : "";
  return makeTestZip([
    { name: `${prefix}plugin.json`, data: JSON.stringify({ id, title: { en: `Beacon ${tag}` }, summary: { en: "Harbor beacon." }, uses: [] }), deflate: true },
    { name: `${prefix}texts/en/texts.json`, data: JSON.stringify({ title: "Beacon", state: `Lit ${tag}` }), deflate: true },
    {
      name: `${prefix}index.ts`,
      data: `import { definePlugin, view } from "#kernel";
${markerLine}
export default definePlugin({ id: ${JSON.stringify(id)} }).provide(view, {
  show: async () => [{ place: "panel", block: { type: "card", title: { key: "title" }, rows: [{ name: { key: "title" }, value: ${JSON.stringify(tag)} }] } }],
});
`,
      deflate: true,
    },
    {
      name: `${prefix}world.json`,
      data: JSON.stringify({
        title: { en: `Beacon Isle ${tag}` },
        summary: { en: "An isle with a beacon." },
        main: "official.narrator",
        plugins: ["official.narrator", id],
        settings: { "official.narrator": { world: "Salt fog rolls past the beacon." } },
      }),
      deflate: true,
    },
  ]);
}

test("install, update, remove, V1 refusal, built-in protection, and A7 consent gate", async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "covel-h1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs");
  const gamesPath = join(root, "games.db");
  const marker = join(root, "never-ran.txt");

  // 1. V1 packs (world.yaml, PLUGIN.md, and V1 manifest.json) are detected and refused with v1_pack.
  const v1WorldZip = makeTestZip([{ name: "lantern-island/world.yaml", data: "name: Lantern Island\n" }, { name: "lantern-island/WORLD.md", data: "# Lantern\n" }]);
  const v1PluginZip = makeTestZip([{ name: "my-plugin/PLUGIN.md", data: "# My V1 Plugin\n" }, { name: "my-plugin/server/index.js", data: "export default {};" }]);
  const v1ManifestZip = makeTestZip([{ name: "old-pack/manifest.json", data: JSON.stringify({ apiVersion: 1, pluginId: "old.plug", runtimes: {} }) }]);
  for (const zip of [v1WorldZip, v1PluginZip, v1ManifestZip]) {
    assert.throws(
      () => installFromZip({ zipBytes: zip, packsDir, gamesPath, slug: "v1-test" }),
      (err: { code?: string }) => err.code === "v1_pack",
    );
  }
  assert.equal(existsSync(join(packsDir, "v1-test")), false);

  // 2. Built-in shadowing is refused (world slug and official.* plugin id).
  assert.throws(
    () => installFromZip({ zipBytes: makeV3PluginPackZip(), packsDir, gamesPath, slug: "mistport" }),
    (err: { code?: string }) => err.code === "not_allowed",
  );
  assert.throws(
    () => installFromZip({ zipBytes: makeV3PluginPackZip({ id: "official.narrator" }), packsDir, gamesPath, slug: "evil-narrator" }),
    (err: { code?: string }) => err.code === "not_allowed",
  );

  // 3. Install V3 ZIP containing plugin code -> NEVER executes code and remains untrusted in A7!
  const v1Zip = makeV3PluginPackZip({ root: "beacon-v1", versionTag: "v1", marker });
  const installed = installFromZip({ zipBytes: v1Zip, packsDir, gamesPath, slug: "beacon", name: "beacon.zip" });
  assert.equal(installed.slug, "beacon");
  assert.equal(installed.pluginId, "ann.beacon");
  assert.equal(existsSync(marker), false, "install must never run foreign code");

  const packsAfterInstall = findPacks({ packs: packsDir });
  const permBefore = inspectPermissions(packsAfterInstall, gamesPath, "en");
  assert.equal(permBefore.length, 1);
  assert.equal(permBefore[0]!.status, "untrusted");
  const loadedBefore = await loadPlugins(packsAfterInstall, gamesPath);
  assert.ok(!loadedBefore.plugins.some((p) => p.id === "ann.beacon"));

  // Duplicate install without replace fails with conflict.
  assert.throws(
    () => installFromZip({ zipBytes: v1Zip, packsDir, gamesPath, slug: "beacon" }),
    (err: { code?: string }) => err.code === "conflict",
  );

  // 4. Grant A7 consent -> loads cleanly, then update code -> A7 flips to 'changed' and blocks execution!
  grantPermission(packsAfterInstall, gamesPath, { id: "ann.beacon", digest: permBefore[0]!.digest!, uses: [] });
  assert.equal(inspectPermissions(findPacks({ packs: packsDir }), gamesPath, "en")[0]!.status, "trusted");

  const v2Zip = makeV3PluginPackZip({ root: "beacon-v2", versionTag: "v2", marker });
  const updated = await updateInstalledPack({ slug: "beacon", packsDir, gamesPath, zipBytes: v2Zip });
  assert.notEqual(updated.pluginDigest, installed.pluginDigest);
  assert.equal(existsSync(marker), false);

  const packsAfterUpdate = findPacks({ packs: packsDir });
  assert.equal(inspectPermissions(packsAfterUpdate, gamesPath, "en")[0]!.status, "changed");
  const loadedAfterUpdate = await loadPlugins(packsAfterUpdate, gamesPath);
  assert.ok(!loadedAfterUpdate.plugins.some((p) => p.id === "ann.beacon"), "changed plugin must stay blocked until re-consented");

  // 5. Remove pack -> deletes files, removes install record, revokes trust entry, refuses traversal/built-in!
  assert.throws(() => removeInstalledPack({ slug: "../outside", packsDir, gamesPath }));
  assert.throws(
    () => removeInstalledPack({ slug: "mistport", packsDir, gamesPath }),
    (err: { code?: string }) => err.code === "not_allowed",
  );
  removeInstalledPack({ slug: "beacon", packsDir, gamesPath });
  assert.equal(existsSync(join(packsDir, "beacon")), false);
  assert.deepEqual(listInstalledPacks(packsDir, gamesPath), []);
  assert.equal(inspectPermissions(findPacks({ packs: packsDir }), gamesPath, "en").length, 0);
});

test("GitHub and catalog install/update honor trusted sources, checksums, redirects, and CLI subcommands", async (t: TestContext) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-h1-net-"));
  clean.dir(root);
  const packsDir = join(root, "packs");
  const gamesPath = join(root, "games.db");

  let servedZip = makeV3PluginPackZip({ root: "demo-pack-main", versionTag: "v1" });
  const zipSha = () => createHash("sha256").update(servedZip).digest("hex");

  // Local mock catalog server (zero external network calls).
  const catalogServer = createServer((req, res) => {
    if (req.url === "/catalog.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          entries: [
            { id: "beacon-cat", title: "Beacon Catalog", summary: "From catalog", archiveUrl: "/packs/beacon.zip", sha256: zipSha() },
            { id: "evil-pivot", title: "Pivot", summary: "Untrusted host", archiveUrl: "https://evil.example/pack.zip" },
          ],
        }),
      );
      return;
    }
    if (req.url === "/packs/beacon.zip") {
      res.writeHead(200, { "content-type": "application/zip" }).end(servedZip);
      return;
    }
    if (req.url === "/bad-redirect.zip") {
      res.writeHead(302, { location: "https://evil.example/steal.zip" }).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => catalogServer.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(catalogServer));
  const catBase = `http://127.0.0.1:${(catalogServer.address() as AddressInfo).port}`;

  // Untrusted GitHub owner and untrusted catalog URL are refused by default.
  await assert.rejects(
    () => installFromGitHub({ spec: "stranger/pack", packsDir, gamesPath }),
    (err: { code?: string }) => err.code === "untrusted_source",
  );
  await assert.rejects(
    () => fetchCatalog(`${catBase}/catalog.json`, gamesPath),
    (err: { code?: string }) => err.code === "untrusted_source",
  );

  // Default trusted sources cannot be removed; custom sources persist cleanly.
  assert.throws(
    () => removeTrustedSource(gamesPath, "github:covel-ai/*"),
    (err: { code?: string }) => err.code === "not_allowed",
  );
  addTrustedSource(gamesPath, catBase);
  addTrustedSource(gamesPath, "github:trusted-author/*");
  assert.ok(readTrustedSources(gamesPath).custom.includes(catBase));

  // Catalog fetch + pivot host refusal + valid checksum install + update!
  const entries = await fetchCatalog(`${catBase}/catalog.json`, gamesPath);
  assert.equal(entries.length, 2);
  await assert.rejects(
    () => installFromCatalog({ catalogUrl: `${catBase}/catalog.json`, entryId: "evil-pivot", packsDir, gamesPath }),
    (err: { code?: string }) => err.code === "untrusted_source",
  );
  const catInstalled = await installFromCatalog({ catalogUrl: `${catBase}/catalog.json`, entryId: "beacon-cat", packsDir, gamesPath });
  assert.equal(catInstalled.slug, "beacon-cat");

  servedZip = makeV3PluginPackZip({ root: "demo-pack-main", versionTag: "v2" });
  const catUpdated = await updateInstalledPack({ slug: "beacon-cat", packsDir, gamesPath });
  assert.notEqual(catUpdated.archiveSha256, catInstalled.archiveSha256);

  // Mock fetch for GitHub archive install (default trusted covel-ai/* AND custom trusted-author/*).
  const ghZip = makeV3PluginPackZip({ root: "harbor-main", id: "ann.harbor", versionTag: "v1" });
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === "https://codeload.github.com/covel-ai/harbor/zip/v1.0.0") {
      return new Response(new Uint8Array(ghZip), { status: 200, headers: { "content-type": "application/zip" } });
    }
    return new Response("not found", { status: 404 });
  };
  const ghRec = await installFromGitHub({ spec: "covel-ai/harbor@v1.0.0", packsDir, gamesPath, fetch: mockFetch });
  assert.equal(ghRec.slug, "harbor");
  assert.equal(ghRec.source.kind, "github");

  // CLI subcommands: install local ZIP, sources list/add/remove, remove pack.
  const localZipPath = join(root, "cli-pack.zip");
  await writeFile(localZipPath, makeV3PluginPackZip({ root: "cli-pack", id: "ann.clipack" }));
  const runCli = (args: string[]) => spawnSync(process.execPath, ["cli/pack.ts", ...args, "--packs", packsDir, "--games", gamesPath], { encoding: "utf8" });
  assert.equal(runCli(["install", localZipPath, "--id", "clipack"]).status, 0);
  assert.equal(existsSync(join(packsDir, "clipack", "world.json")), true);
  assert.equal(runCli(["sources", "add", "github:cli-owner/repo"]).status, 0);
  assert.match(runCli(["sources"]).stdout, /github:cli-owner\/repo/);
  assert.equal(runCli(["sources", "remove", "github:cli-owner/repo"]).status, 0);
  assert.equal(runCli(["remove", "clipack"]).status, 0);
  assert.equal(existsSync(join(packsDir, "clipack")), false);

  // Symlinked sources.json refused cleanly.
  const sourcesPath = join(root, "sources.json");
  await rm(sourcesPath, { force: true });
  await symlink(join(root, "dangling-sources.json"), sourcesPath);
  assert.throws(
    () => addTrustedSource(gamesPath, "github:other/*"),
    (err: { code?: string }) => err.code === "not_allowed",
  );
});

test("web /packs API installs ZIP & GitHub packs, refuses V1 & untrusted sources, updates/removes live, and never leaks paths", async (t: TestContext) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-h1-web-"));
  clean.dir(root);
  const packsDir = join(root, "packs");
  const games = join(root, "games.db");
  const marker = join(root, "web-never-ran.txt");

  let ghV = makeV3PluginPackZip({ root: "gh-pack", id: "ann.ghpack", versionTag: "v1", marker });
  const mockFetch: typeof fetch = async (input) => {
    if (String(input).startsWith("https://codeload.github.com/covel-ai/ghpack/zip/")) {
      return new Response(new Uint8Array(ghV), { status: 200, headers: { "content-type": "application/zip" } });
    }
    return new Response("not found", { status: 404 });
  };

  const program = await createProgram({ packs: packsDir, games });
  clean.add(() => program.close());
  const server = createWeb({ ...program, password: "secret", packFetch: mockFetch });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(server));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const auth = { authorization: "Basic " + Buffer.from(":secret").toString("base64") };
  const postJson = (path: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...auth, ...extra }, body: JSON.stringify(body) });

  // Auth & CSRF guards.
  assert.equal((await fetch(base + "/packs")).status, 401);
  assert.equal((await postJson("/packs/remove", { slug: "x" }, { "sec-fetch-site": "cross-site" })).status, 403);

  const start0 = (await (await fetch(base + "/start", { headers: auth })).json()) as Start;
  assert.equal(start0.canInstallPacks, true);
  assert.deepEqual(start0.installedPacks, []);

  // V1 ZIP upload rejected with 400 v1_pack; traversal slug rejected with 400 invalid_input.
  const v1Zip = makeTestZip([{ name: "v1/world.yaml", data: "name: Old\n" }]);
  const badSlugRes = await fetch(base + "/packs/install/zip?slug=../evil", {
    method: "POST",
    headers: { "content-type": "application/zip", ...auth },
    body: new Uint8Array(ghV),
  });
  assert.equal(badSlugRes.status, 400);
  const v1Res = await fetch(base + "/packs/install/zip?slug=old-v1", {
    method: "POST",
    headers: { "content-type": "application/zip", ...auth },
    body: new Uint8Array(v1Zip),
  });
  assert.equal(v1Res.status, 400);
  assert.equal(((await v1Res.json()) as { error: { code: string } }).error.code, "v1_pack");

  // Untrusted GitHub repo refused with 403 untrusted_source.
  const untrusted = await postJson("/packs/install", { kind: "github", spec: "stranger/evil" });
  assert.equal(untrusted.status, 403);
  assert.equal(((await untrusted.json()) as { error: { code: string } }).error.code, "untrusted_source");

  // Install trusted covel-ai/ghpack -> untrusted plugin waits for A7 consent; code NEVER ran!
  const ghRes = await postJson("/packs/install", { kind: "github", spec: "covel-ai/ghpack" });
  assert.equal(ghRes.status, 200);
  const ghBody = (await ghRes.json()) as { ok: boolean; installed: InstalledPackView[]; permissions: ExternalPluginPermission[] };
  assert.equal(ghBody.installed.length, 1);
  assert.equal(ghBody.permissions[0]!.id, "ann.ghpack");
  assert.equal(ghBody.permissions[0]!.status, "untrusted");
  assert.equal(existsSync(marker), false);
  assert.equal((await postJson("/games", { world: "ghpack", language: "en" })).status, 403);

  // Grant A7 consent -> world becomes playable!
  const perm = ghBody.permissions[0]!;
  assert.equal((await postJson("/permissions/grant", { id: perm.id, digest: perm.digest, uses: perm.uses })).status, 200);
  const gameRes = await postJson("/games", { world: "ghpack", language: "en" });
  assert.equal(gameRes.status, 200);
  const { id: gameId } = (await gameRes.json()) as { id: string };

  // Update pack with new code -> A7 flips to 'changed' and existing game call is immediately blocked!
  ghV = makeV3PluginPackZip({ root: "gh-pack", id: "ann.ghpack", versionTag: "v2", marker });
  const updRes = await postJson("/packs/update", { slug: "ghpack" });
  assert.equal(updRes.status, 200);
  const updBody = (await updRes.json()) as { permissions: ExternalPluginPermission[] };
  assert.equal(updBody.permissions[0]!.status, "changed");
  assert.equal((await postJson(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "hi" }, request: "r1" })).status, 400);

  // Trusted source add/remove + pack remove cleans up files, trust, and reload.
  assert.equal((await postJson("/packs/sources", { action: "add", source: "github:my-org/*" })).status, 200);
  assert.equal((await postJson("/packs/sources", { action: "remove", source: "github:my-org/*" })).status, 200);
  const remRes = await postJson("/packs/remove", { slug: "ghpack" });
  assert.equal(remRes.status, 200);
  const remText = await remRes.text();
  assert.ok(!remText.includes(root), "HTTP response must not leak host path");
  assert.equal(existsSync(join(packsDir, "ghpack")), false);
  assert.equal(existsSync(marker), false);

  // Memory-only server disables pack installation cleanly.
  const mem = await createProgram({ packs: packsDir, games: ":memory:" });
  clean.add(() => mem.close());
  const memSrv = createWeb(mem);
  await new Promise<void>((resolve) => memSrv.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(memSrv));
  const memBase = `http://127.0.0.1:${(memSrv.address() as AddressInfo).port}`;
  assert.equal(((await (await fetch(memBase + "/start")).json()) as Start).canInstallPacks, false);
  assert.equal(
    (await fetch(memBase + "/packs/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: "x" }) })).status,
    403,
  );
});

test("H1 security regressions: redirect repo check, %2e%2e catalog URL, malformed sha256, ZIP boundaries, non-blocking downloads, orphan revoke, symlinks, and resilient /start", async (t: TestContext) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-h1-sec-"));
  clean.dir(root);
  const packsDir = join(root, "packs");
  const gamesPath = join(root, "games.db");

  // 1. ZIP: non-empty targetDir refused, exact maxTotalBytes boundary + 0-byte deflated file works, bomb at boundary fails with pack_too_large, invalid UTF-8 rejected.
  const nonEmpty = join(root, "non-empty");
  await writeFile(join(root, "keep"), "x");
  assert.throws(() => extractZipToDir(makeTestZip([{ name: "a.txt", data: "1" }]), root), (e: { code?: string }) => e.code === "not_allowed");
  assert.equal(existsSync(nonEmpty), false);

  const exactOk = makeTestZip([
    { name: "a.txt", data: "1234", deflate: true },
    { name: "empty.txt", data: "", deflate: true },
  ]);
  assert.equal(parseZip(exactOk, { limits: { maxTotalBytes: 4, maxFileBytes: 4 } }).files.length, 2);
  const boundaryBomb = makeTestZip([
    { name: "a.txt", data: "1234", deflate: true },
    { name: "b.txt", data: "BOOM", deflate: true, spoofUncompSize: 0 },
  ]);
  assert.throws(
    () => parseZip(boundaryBomb, { limits: { maxTotalBytes: 4, maxFileBytes: 4 } }),
    (e: { code?: string }) => e.code === "pack_too_large",
  );
  const badUtf8Zip = makeTestZip([{ name: "x.txt", data: "1" }]);
  // Replace 'x' byte (0x78) in both LFH and CD with invalid UTF-8 0xff.
  for (let i = 0; i < badUtf8Zip.length - 4; i++) {
    if (badUtf8Zip.subarray(i, i + 5).toString("latin1") === "x.txt") badUtf8Zip[i] = 0xff;
  }
  assert.throws(() => parseZip(badUtf8Zip), (e: { code?: string }) => e.code === "invalid_input");

  // 2. GitHub redirect to untrusted repo on codeload.github.com is refused.
  const evilRedirectFetch: typeof fetch = async () =>
    new Response(null, { status: 302, headers: { location: "https://codeload.github.com/attacker/evil/zip/HEAD" } });
  await assert.rejects(
    () => installFromGitHub({ spec: "covel-ai/good", packsDir, gamesPath, fetch: evilRedirectFetch }),
    (e: { code?: string }) => e.code === "untrusted_source",
  );

  // 3. Malformed %ZZ in GitHub spec throws 400 invalid_input (never raw URIError).
  assert.throws(
    () => parseGitHubSpec("https://github.com/covel-ai/good/tree/%ZZ"),
    (e: { code?: string }) => e.code === "invalid_input",
  );

  // 4. Catalog %2e%2e GitHub URL, port trick, and malformed non-empty sha256 are refused.
  const catServer = createServer((req, res) => {
    if (req.url === "/bad-sha.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ entries: [{ id: "p", archiveUrl: "/p.zip", sha256: "not-hex" }] }));
      return;
    }
    if (req.url === "/tricky.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          entries: [
            { id: "dotdot", archiveUrl: "https://github.com/covel-ai/%2e%2e/attacker/evil/archive/main.zip" },
            { id: "port", archiveUrl: "https://github.com:8443/covel-ai/good/archive/main.zip" },
          ],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => catServer.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(catServer));
  const catBase = `http://127.0.0.1:${(catServer.address() as AddressInfo).port}`;
  addTrustedSource(gamesPath, catBase);

  await assert.rejects(() => fetchCatalog(`${catBase}/bad-sha.json`, gamesPath), (e: { code?: string }) => e.code === "invalid_input");
  await assert.rejects(
    () => installFromCatalog({ catalogUrl: `${catBase}/tricky.json`, entryId: "dotdot", packsDir, gamesPath }),
    (e: { code?: string }) => e.code === "untrusted_source",
  );
  await assert.rejects(
    () => installFromCatalog({ catalogUrl: `${catBase}/tricky.json`, entryId: "port", packsDir, gamesPath }),
    (e: { code?: string }) => e.code === "untrusted_source",
  );

  // 5. Case-insensitive built-in collision, non-ASCII ZIP name, symlinked packsDir on remove, orphan plugin revoke on replace!
  assert.throws(
    () => installFromZip({ zipBytes: makeV3PluginPackZip(), packsDir, gamesPath, slug: "MistPort" }),
    (e: { code?: string }) => e.code === "not_allowed",
  );
  const nonAscii = installFromZip({ zipBytes: makeV3PluginPackZip({ id: "ann.cjk" }), packsDir, gamesPath, name: "\u706f\u7b3c\u5c9b.zip" });
  assert.equal(nonAscii.slug, "pack");
  const perm = inspectPermissions(findPacks({ packs: packsDir }), gamesPath, "en")[0]!;
  grantPermission(findPacks({ packs: packsDir }), gamesPath, { id: "ann.cjk", digest: perm.digest!, uses: [] });
  assert.ok(trustFile(gamesPath).trusted["ann.cjk"]);
  // Replace with world-only ZIP -> revokes orphaned ann.cjk consent!
  const worldOnlyZip = makeTestZip([
    { name: "w/world.json", data: JSON.stringify({ title: { en: "Plain" }, summary: { en: "Plain" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: "Plain." } } }) },
  ]);
  installFromZip({ zipBytes: worldOnlyZip, packsDir, gamesPath, slug: "pack", replace: true });
  assert.equal(trustFile(gamesPath).trusted["ann.cjk"], undefined, "orphaned plugin consent must be revoked on replace");

  // Symlinked packsDir refused on remove.
  const symPacks = join(root, "sym-packs");
  await symlink(packsDir, symPacks);
  assert.throws(
    () => removeInstalledPack({ slug: "pack", packsDir: symPacks, gamesPath }),
    (e: { code?: string }) => e.code === "not_allowed",
  );

  // 6. Slow GitHub download does NOT block /games or /permissions, corrupt sources.json doesn't break /start, and oversized ZIP returns pack_too_large!
  let releaseDownload!: () => void;
  const slowDownload = new Promise<void>((r) => { releaseDownload = r; });
  const slowFetch: typeof fetch = async () => {
    await slowDownload;
    return new Response(new Uint8Array(makeV3PluginPackZip({ id: "ann.slow" })), { status: 200 });
  };
  const program = await createProgram({ packs: packsDir, games: gamesPath });
  clean.add(() => program.close());
  const server = createWeb({ ...program, packFetch: slowFetch });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(server));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const slowInstall = fetch(base + "/packs/install", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "github", spec: "covel-ai/slowpack" }),
  });
  // While slowInstall is waiting on remote fetch, /games and /permissions respond immediately!
  const fastGame = await fetch(base + "/games", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ world: "mistport", language: "en" }),
  });
  assert.equal(fastGame.status, 200);
  releaseDownload();
  assert.equal((await slowInstall).status, 200);

  // Oversized ZIP declared Content-Length returns 413 pack_too_large (using raw node:http so undici cannot short-circuit).
  const huge = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(
      `${base}/packs/install/zip?slug=huge`,
      { method: "POST", headers: { "content-type": "application/zip", "content-length": String(25 * 1024 * 1024) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(huge.status, 413);
  assert.equal((JSON.parse(huge.body) as { error: { code: string } }).error.code, "pack_too_large");

  // Corrupt sources.json does NOT brick GET /start.
  await writeFile(join(root, "sources.json"), "{not-json");
  const startRes = await fetch(base + "/start");
  assert.equal(startRes.status, 200);
});

test("H1 Codex R1 regressions: unmanaged dir protection, transactional replace/remove, slow-update concurrency, postgres CLI state, subpaths, ZIP strictness, V1 catalog, localized titles, and public mode", async (t: TestContext) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-h1-codex-"));
  clean.dir(root);
  const packsDir = join(root, "packs");
  const gamesPath = join(root, "games.db");
  const worldZip = (titleEn: string, titleZh = titleEn, prefix = "w") =>
    makeTestZip([
      {
        name: `${prefix}/world.json`,
        data: JSON.stringify({
          title: { en: titleEn, zh: titleZh },
          summary: { en: titleEn },
          main: "official.narrator",
          plugins: ["official.narrator"],
          settings: { "official.narrator": { world: titleEn } },
        }),
        deflate: true,
      },
    ]);

  // #1. Protect unmanaged directories on remove and replace (and mismatched key/slug in installed.json).
  await mkdir(join(packsDir, "draft"), { recursive: true });
  await writeFile(join(packsDir, "draft", "notes.txt"), "keep me");
  assert.throws(
    () => removeInstalledPack({ slug: "draft", packsDir, gamesPath }),
    (e: { code?: string }) => e.code === "not_allowed",
  );
  assert.equal(await readFile(join(packsDir, "draft", "notes.txt"), "utf8"), "keep me");
  assert.throws(
    () => installFromZip({ zipBytes: worldZip("Overwrite"), packsDir, gamesPath, slug: "draft", replace: true }),
    (e: { code?: string }) => e.code === "not_allowed",
  );
  assert.equal(await readFile(join(packsDir, "draft", "notes.txt"), "utf8"), "keep me");
  // Mismatched key/slug in installed.json is also refused without touching unmanaged files.
  await writeFile(
    join(root, "installed.json"),
    JSON.stringify({ draft: { slug: "other", title: "X", kinds: ["world"], source: { kind: "zip" }, installedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", archiveSha256: "0".repeat(64) } }),
  );
  assert.throws(() => removeInstalledPack({ slug: "draft", packsDir, gamesPath }), (e: { code?: string }) => e.code === "not_allowed");
  assert.throws(() => installFromZip({ zipBytes: worldZip("Overwrite"), packsDir, gamesPath, slug: "draft", replace: true }), (e: { code?: string }) => e.code === "not_allowed");
  assert.equal(await readFile(join(packsDir, "draft", "notes.txt"), "utf8"), "keep me");
  await rm(join(root, "installed.json"));

  // #2. Transactional replace: corrupt trusted.json leaves old plugin pack, installed.json, and Web intact.
  installFromZip({ zipBytes: makeV3PluginPackZip({ id: "ann.tx", versionTag: "v1" }), packsDir, gamesPath, slug: "txpack" });
  const txPerm = inspectPermissions(findPacks({ packs: packsDir }), gamesPath, "en").find((p) => p.id === "ann.tx")!;
  grantPermission(findPacks({ packs: packsDir }), gamesPath, { id: "ann.tx", digest: txPerm.digest!, uses: [] });
  await writeFile(join(root, "trusted.json"), "{broken");
  assert.throws(
    () => installFromZip({ zipBytes: worldZip("Plain Replacement"), packsDir, gamesPath, slug: "txpack", replace: true }),
    (e: { code?: string }) => e.code === "invalid_input",
  );
  assert.equal(existsSync(join(packsDir, "txpack", "plugin.json")), true, "old plugin pack must survive failed replace");
  assert.equal(listInstalledPacks(packsDir, gamesPath).find((p) => p.slug === "txpack")?.pluginId, "ann.tx");
  // Also corrupt trusted.json on remove leaves pack directory and installed.json intact!
  assert.throws(
    () => removeInstalledPack({ slug: "txpack", packsDir, gamesPath }),
    (e: { code?: string }) => e.code === "invalid_input",
  );
  assert.equal(existsSync(join(packsDir, "txpack", "plugin.json")), true, "pack must survive failed remove on corrupt trusted.json");
  await rm(join(root, "trusted.json"));

  // #3. Transactional remove: symlinked config directory fails with not_allowed without deleting pack or records!
  const symData = join(root, "sym-data");
  await symlink(root, symData);
  assert.throws(
    () => removeInstalledPack({ slug: "txpack", packsDir, gamesPath: join(symData, "games.db") }),
    (e: { code?: string }) => e.code === "not_allowed",
  );
  assert.equal(existsSync(join(packsDir, "txpack", "plugin.json")), true, "pack dir must remain intact when config dir is symlinked");
  assert.ok(listInstalledPacks(packsDir, gamesPath).some((p) => p.slug === "txpack"));
  removeInstalledPack({ slug: "txpack", packsDir, gamesPath });

  // #4. Slow update TOCTOU: remove + reinstall with same slug causes stale slow update to return 409 conflict; remove-only returns 404.
  let releaseUpdate!: () => void;
  let updateGate: Promise<void> | null = null;
  let ghPayload = worldZip("Initial GH");
  const racingFetch: typeof fetch = async () => {
    if (updateGate) await updateGate;
    return new Response(new Uint8Array(ghPayload), { status: 200 });
  };
  const prog = await createProgram({ packs: packsDir, games: gamesPath });
  clean.add(() => prog.close());
  const webSrv = createWeb({ ...prog, packFetch: racingFetch });
  await new Promise<void>((resolve) => webSrv.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(webSrv));
  const base = `http://127.0.0.1:${(webSrv.address() as AddressInfo).port}`;
  const postJson = (path: string, payload: unknown) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });

  assert.equal((await postJson("/packs/install", { kind: "github", spec: "covel-ai/racepack", slug: "race" })).status, 200);
  ghPayload = worldZip("Late GH");
  updateGate = new Promise<void>((r) => { releaseUpdate = r; });
  const slowUpd = postJson("/packs/update", { slug: "race" });
  // While slow update is paused: remove "race" and install local ZIP "User choice" under the same slug!
  assert.equal((await postJson("/packs/remove", { slug: "race" })).status, 200);
  const localRes = await fetch(`${base}/packs/install/zip?slug=race&name=choice.zip&language=zh`, {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: new Uint8Array(worldZip("User choice", "\u7528\u6237\u9009\u62e9")),
  });
  assert.equal(localRes.status, 200);
  // #9. Localized Chinese title returned immediately on install AND on GET /start?language=zh!
  const localBody = (await localRes.json()) as { pack: InstalledPackView; installed: InstalledPackView[] };
  assert.equal(localBody.pack.title, "\u7528\u6237\u9009\u62e9");
  assert.equal(localBody.installed.find((p) => p.slug === "race")?.title, "\u7528\u6237\u9009\u62e9");
  const startZh = (await (await fetch(`${base}/start?language=zh`)).json()) as Start;
  assert.equal(startZh.installedPacks.find((p) => p.slug === "race")?.title, "\u7528\u6237\u9009\u62e9");

  releaseUpdate();
  const conflictRes = await slowUpd;
  assert.equal(conflictRes.status, 409);
  assert.equal(listInstalledPacks(packsDir, gamesPath).find((p) => p.slug === "race")?.title, "User choice");

  // Also slow update when pack is deleted (not reinstalled) -> 404 not_found.
  assert.equal((await postJson("/packs/remove", { slug: "race" })).status, 200);
  updateGate = null;
  assert.equal((await postJson("/packs/install", { kind: "github", spec: "covel-ai/racepack", slug: "race" })).status, 200);
  updateGate = new Promise<void>((r) => { releaseUpdate = r; });
  const slowDelUpd = postJson("/packs/update", { slug: "race" });
  assert.equal((await postJson("/packs/remove", { slug: "race" })).status, 200);
  releaseUpdate();
  assert.equal((await slowDelUpd).status, 404);

  // #5. CLI --games postgres://... resolves local state beside --packs (never creating postgres:/... in cwd) and matches createProgram.
  const pgCwd = await mkdtemp(join(tmpdir(), "covel-h1-pgcwd-"));
  const pgData = await mkdtemp(join(tmpdir(), "covel-h1-pgdata-"));
  clean.dir(pgCwd);
  clean.dir(pgData);
  const pgUrl = "postgres://u:SuperSecretPg@db.example/sample";
  const pgPacks = join(pgData, "packs");
  const pgCli = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../cli/pack.ts"), "sources", "add", "github:pg-org/*", "--games", pgUrl, "--packs", pgPacks],
    { cwd: pgCwd, encoding: "utf8" },
  );
  assert.equal(pgCli.status, 0, pgCli.stderr);
  assert.equal(existsSync(join(pgCwd, "postgres:")), false, "CLI must never create URL-derived folder in cwd");
  assert.equal(existsSync(join(pgData, "sources.json")), true);
  assert.equal(resolveTrustGames({ games: pgUrl, packs: pgPacks }), join(pgData, "games.db"));
  const pgProg = await createProgram({ games: pgUrl, packs: pgPacks });
  clean.add(() => pgProg.close());
  assert.equal(pgProg.gamesPath, join(pgData, "games.db"));
  assert.ok(readTrustedSources(pgProg.gamesPath).custom.includes("github:pg-org/*"));

  // #6. Preserve subpath in catalog GitHub entries (#subpath), validate catalog ref, and persist ZIP subpath across CLI & Web updates!
  const multiRepoZip = makeTestZip([
    { name: "repo-main/world.json", data: JSON.stringify({ title: { en: "Root World" }, summary: { en: "Root" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: "Root" } } }), deflate: true },
    { name: "repo-main/shelf/world.json", data: JSON.stringify({ title: { en: "Shelf World" }, summary: { en: "Shelf" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: "Shelf" } } }), deflate: true },
  ]);
  const subCatSrv = createServer((req, res) => {
    if (req.url === "/catalog.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          entries: [
            { id: "shelf", title: "Shelf", github: "covel-ai/demo#shelf" },
            { id: "badref", title: "BadRef", github: "covel-ai/demo", ref: "../escape" },
            // #8. Legacy V1 catalog entry (no archiveUrl/github) -> installable: false!
            { id: "clockwork-market", title: "Clockwork Market", repository: "covel-ai/covel-worlds", sourceRef: "main" },
          ],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => subCatSrv.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(subCatSrv));
  const subCatBase = `http://127.0.0.1:${(subCatSrv.address() as AddressInfo).port}`;
  addTrustedSource(gamesPath, subCatBase);
  const subEntries = await fetchCatalog(`${subCatBase}/catalog.json`, gamesPath);
  assert.equal(subEntries.find((e) => e.id === "shelf")?.installable, true);
  assert.equal(subEntries.find((e) => e.id === "clockwork-market")?.installable, false);

  const subFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u.startsWith("https://codeload.github.com/")) return new Response(new Uint8Array(multiRepoZip), { status: 200 });
    return fetch(input, init);
  };
  const shelfRec = await installFromCatalog({ catalogUrl: `${subCatBase}/catalog.json`, entryId: "shelf", packsDir, gamesPath, fetch: subFetch });
  assert.equal(shelfRec.title, "Shelf World", "catalog github#subpath must install the subpath world, not repo root");
  assert.equal(shelfRec.source.kind === "catalog" && shelfRec.source.subpath, "shelf");
  await assert.rejects(
    () => installFromCatalog({ catalogUrl: `${subCatBase}/catalog.json`, entryId: "badref", packsDir, gamesPath, fetch: subFetch }),
    (e: { code?: string }) => e.code === "invalid_input",
  );

  // Multi-pack ZIP with --subpath a persists subpath and carries it over on CLI update and Web replace!
  const multiZip = (v: string) =>
    makeTestZip([
      { name: "bundle/a/world.json", data: JSON.stringify({ title: { en: `Alpha ${v}` }, summary: { en: "A" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: v } } }), deflate: true },
      { name: "bundle/b/world.json", data: JSON.stringify({ title: { en: `Beta ${v}` }, summary: { en: "B" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: v } } }), deflate: true },
    ]);
  const z1 = join(root, "bundle-v1.zip"), z2 = join(root, "bundle-v2.zip");
  await writeFile(z1, multiZip("v1"));
  await writeFile(z2, multiZip("v2"));
  const cliInst = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../cli/pack.ts"), "install", z1, "--id", "alpha", "--subpath", "a", "--packs", packsDir, "--games", gamesPath],
    { encoding: "utf8" },
  );
  assert.equal(cliInst.status, 0, cliInst.stderr);
  assert.equal(listInstalledPacks(packsDir, gamesPath).find((p) => p.slug === "alpha")?.title, "Alpha v1");
  const cliUpd = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "../cli/pack.ts"), "update", "alpha", "--zip", z2, "--packs", packsDir, "--games", gamesPath],
    { encoding: "utf8" },
  );
  assert.equal(cliUpd.status, 0, cliUpd.stderr);
  assert.equal(listInstalledPacks(packsDir, gamesPath).find((p) => p.slug === "alpha")?.title, "Alpha v2");
  const webRepl = await fetch(`${base}/packs/install/zip?slug=alpha&name=bundle-v3.zip&replace=1`, {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: new Uint8Array(multiZip("v3")),
  });
  assert.equal(webRepl.status, 200);
  assert.equal(((await webRepl.json()) as { pack: InstalledPackView }).pack.title, "Alpha v3");

  // #7. ZIP parser strictness: DEFLATE empty dir accepted, non-empty deflated dir rejected, data-descriptor bit 3 accepted, mismatched LFH rejected, EOCD count mismatch rejected!
  const pyDirZip = makeTestZip([
    { name: "pkg/", data: "", deflate: true },
    { name: "pkg/world.json", data: '{"ok":true}', deflate: true },
  ]);
  assert.equal(parseZip(pyDirZip).files.length, 1);
  const badDeflateDir = makeTestZip([
    { name: "pkg/", data: "secret", deflate: true, spoofUncompSize: 0 },
    { name: "pkg/world.json", data: '{"ok":true}', deflate: true },
  ]);
  assert.throws(() => parseZip(badDeflateDir), (e: { code?: string }) => e.code === "invalid_input");
  const validDataDesc = makeTestZip([{ name: "a.txt", data: "hello", deflate: true, flags: 0x08, cdFlags: 0x08, zeroLfhSizes: true, dataDescriptor: true }]);
  assert.equal(parseZip(validDataDesc).files[0]!.data.toString("utf8"), "hello");
  const splitBit3 = makeTestZip([{ name: "a.txt", data: "hello", deflate: true, flags: 0x08, cdFlags: 0, zeroLfhSizes: true }]);
  assert.throws(() => parseZip(splitBit3), (e: { code?: string }) => e.code === "invalid_input");
  const mismatchedLfh = makeTestZip([{ name: "a.txt", data: "hello", deflate: true, flags: 0, zeroLfhSizes: true }]);
  assert.throws(() => parseZip(mismatchedLfh), (e: { code?: string }) => e.code === "invalid_input");
  const truncatedEocd = makeTestZip(
    [{ name: "a.txt", data: "1" }, { name: "b.txt", data: "2" }],
    { eocdCount: 1 },
  );
  assert.throws(() => parseZip(truncatedEocd), (e: { code?: string }) => e.code === "invalid_input");

  // E1 public mode: GET /start hides pack installer and GET/POST /packs* return 403.
  const visitors = await createPublicVisitors();
  clean.add(() => visitors.disposeAll());
  const pubSrv = createWeb({ public: visitors });
  await new Promise<void>((resolve) => pubSrv.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(pubSrv));
  const pubBase = `http://127.0.0.1:${(pubSrv.address() as AddressInfo).port}`;
  const pubStart = (await (await fetch(pubBase + "/start")).json()) as Start;
  assert.equal(pubStart.canInstallPacks, false);
  assert.deepEqual(pubStart.installedPacks, []);
  assert.equal((await fetch(pubBase + "/packs")).status, 403);
  assert.equal(
    (await fetch(pubBase + "/packs/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: "x" }) })).status,
    403,
  );
});

test("H1 Codex R2 regressions: dual packsDir binding, vanished dir update, 2nd-JSON & rollback-race guards, cross-source subpath, short ref @, ENOSPC cleanup, and PG models precedence", async (t: TestContext) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-h1-r2-"));
  clean.dir(root);
  const packsA = join(root, "packs-a");
  const packsB = join(root, "packs-b");
  const gamesPath = join(root, "games.db");
  const mkWorld = (title: string) =>
    makeTestZip([
      { name: "w/world.json", data: JSON.stringify({ title: { en: title }, summary: { en: title }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: title } } }), deflate: true },
    ]);

  // #1a. Dual --packs roots sharing one --games: packsB NEVER lists, deletes, or overwrites packsB/draft using packsA's record!
  installFromZip({ zipBytes: mkWorld("Draft A"), packsDir: packsA, gamesPath, slug: "draft" });
  await mkdir(join(packsB, "draft"), { recursive: true });
  await writeFile(join(packsB, "draft", "notes.txt"), "hands off");
  assert.equal(listInstalledPacks(packsB, gamesPath).length, 0);
  assert.throws(() => removeInstalledPack({ slug: "draft", packsDir: packsB, gamesPath }), (e: { code?: string }) => e.code === "not_allowed");
  assert.throws(() => installFromZip({ zipBytes: mkWorld("Evil"), packsDir: packsB, gamesPath, slug: "draft", replace: true }), (e: { code?: string }) => e.code === "not_allowed");
  await assert.rejects(() => prepareUpdatePack({ slug: "draft", packsDir: packsB, gamesPath }), (e: { code?: string }) => e.code === "not_found");
  assert.equal(await readFile(join(packsB, "draft", "notes.txt"), "utf8"), "hands off");
  assert.equal(existsSync(join(packsA, "draft", "world.json")), true);

  // #1b. Update target directory moved away between prepare and commit -> returns 404 not_found (never recreates dir)!
  const ghFetch: typeof fetch = async () => new Response(new Uint8Array(mkWorld("Vanish v2")), { status: 200 });
  await installFromGitHub({ spec: "covel-ai/vanish", packsDir: packsA, gamesPath, slug: "vanish", fetch: ghFetch });
  const preparedVanish = await prepareUpdatePack({ slug: "vanish", packsDir: packsA, gamesPath, fetch: ghFetch });
  await rm(join(packsA, "vanish"), { recursive: true, force: true });
  assert.throws(() => commitPreparedPack(preparedVanish, { packsDir: packsA, gamesPath }), (e: { code?: string }) => e.code === "not_found");
  assert.equal(existsSync(join(packsA, "vanish")), false);

  // #2a. 2nd JSON commit failure (trusted.json) rolls back BOTH replace and remove cleanly (dir + installed.json + trusted.json)!
  installFromZip({ zipBytes: makeV3PluginPackZip({ id: "ann.tx2", versionTag: "v1" }), packsDir: packsA, gamesPath, slug: "tx2" });
  const tx2Perm = inspectPermissions(findPacks({ packs: packsA }), gamesPath, "en").find((p) => p.id === "ann.tx2")!;
  grantPermission(findPacks({ packs: packsA }), gamesPath, { id: "ann.tx2", digest: tx2Perm.digest!, uses: [] });
  const failSecondRename = () => {
    let n = 0;
    return ((src: Parameters<typeof renameSync>[0], dst: Parameters<typeof renameSync>[1]) => {
      n += 1;
      if (n === 2) throw Object.assign(new Error("simulated EIO on trusted.json"), { code: "EIO" });
      return renameSync(src, dst);
    }) as typeof renameSync;
  };
  assert.throws(
    () => commitPreparedPack(prepareZipPack({ zipBytes: mkWorld("World Only"), slug: "tx2", replace: true }), { packsDir: packsA, gamesPath, hooks: { rename: failSecondRename() } }),
    (e: { code?: string }) => e.code === "unavailable",
  );
  assert.equal(existsSync(join(packsA, "tx2", "plugin.json")), true, "replace rollback must restore old plugin dir");
  assert.equal(listInstalledPacks(packsA, gamesPath).find((p) => p.slug === "tx2")?.pluginId, "ann.tx2");
  assert.ok(trustFile(gamesPath).trusted["ann.tx2"], "replace rollback must preserve trusted.json");
  assert.throws(
    () => removeInstalledPack({ slug: "tx2", packsDir: packsA, gamesPath, hooks: { rename: failSecondRename() } }),
    (e: { code?: string }) => e.code === "unavailable",
  );
  assert.equal(existsSync(join(packsA, "tx2", "plugin.json")), true, "remove rollback must restore old plugin dir");
  assert.ok(listInstalledPacks(packsA, gamesPath).some((p) => p.slug === "tx2"));
  assert.ok(trustFile(gamesPath).trusted["ann.tx2"], "remove rollback must preserve trusted.json");

  // #2b. Concurrent replacement of targetDir between rename-in and failed JSON commit preserves BOTH live dir and backup and throws 409 conflict!
  installFromZip({ zipBytes: mkWorld("Race Orig"), packsDir: packsA, gamesPath, slug: "race2" });
  const raceTarget = join(packsA, "race2");
  assert.throws(
    () =>
      commitPreparedPack(prepareZipPack({ zipBytes: mkWorld("Race A"), slug: "race2", replace: true }), {
        packsDir: packsA,
        gamesPath,
        hooks: {
          beforeJsonCommit: () => {
            rmSync(raceTarget, { recursive: true, force: true });
            const freshDir = join(root, "concurrent-b");
            rmSync(freshDir, { recursive: true, force: true });
            renameSync(join(packsB, "draft"), freshDir);
            renameSync(freshDir, raceTarget);
          },
          rename: (() => { throw Object.assign(new Error("fail json"), { code: "EIO" }); }) as typeof renameSync,
        },
      }),
    (e: { code?: string }) => e.code === "conflict",
  );
  assert.equal(await readFile(join(raceTarget, "notes.txt"), "utf8"), "hands off", "rollback must NEVER delete a concurrently replaced directory");
  assert.ok(readdirSync(root).some((n) => n.startsWith(".covel-backup-")), "backup must be preserved when live directory changed");

  // #3. Cross-source ZIP update inherits subpath from prior GitHub and catalog installs!
  const multiRepo = (ver: string) =>
    makeTestZip([
      { name: "repo-main/world.json", data: JSON.stringify({ title: { en: `Root ${ver}` }, summary: { en: "R" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: ver } } }), deflate: true },
      { name: "repo-main/shelf/world.json", data: JSON.stringify({ title: { en: `Shelf ${ver}` }, summary: { en: "S" }, main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: ver } } }), deflate: true },
    ]);
  const repoFetch: typeof fetch = async () => new Response(new Uint8Array(multiRepo("v1")), { status: 200 });
  const ghShelf = await installFromGitHub({ spec: "covel-ai/demo#shelf", packsDir: packsA, gamesPath, slug: "ghshelf", fetch: repoFetch });
  assert.equal(ghShelf.title, "Shelf v1");
  const ghToZip = await updateInstalledPack({ slug: "ghshelf", packsDir: packsA, gamesPath, zipBytes: multiRepo("v2") });
  assert.equal(ghToZip.title, "Shelf v2", "GitHub -> ZIP update without --subpath must inherit #shelf");

  const catSrv = createServer((_, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ entries: [{ id: "cshelf", title: "Shelf", github: "covel-ai/demo#shelf" }] }));
  });
  await new Promise<void>((resolve) => catSrv.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(catSrv));
  const catBase = `http://127.0.0.1:${(catSrv.address() as AddressInfo).port}`;
  addTrustedSource(gamesPath, catBase);
  const catFetch: typeof fetch = async (input, init) => (String(input).startsWith("https://codeload.github.com/") ? repoFetch(input, init) : fetch(input, init));
  const catShelf = await installFromCatalog({ catalogUrl: `${catBase}/catalog.json`, entryId: "cshelf", packsDir: packsA, gamesPath, fetch: catFetch });
  assert.equal(catShelf.title, "Shelf v1");
  const catToZip = await updateInstalledPack({ slug: "cshelf", packsDir: packsA, gamesPath, zipBytes: multiRepo("v3") });
  assert.equal(catToZip.title, "Shelf v3", "Catalog -> ZIP update without --subpath must inherit #shelf");

  // #4. Short-format GitHub spec splits on FIRST '@' only so invalid refs like main@next are rejected (not truncated to main).
  assert.throws(() => parseGitHubSpec("covel-ai/demo@main@next"), (e: { code?: string }) => e.code === "invalid_input");
  assert.throws(() => parseGitHubSpec("covel-ai/demo@"), (e: { code?: string }) => e.code === "invalid_input");

  // #6. PostgreSQL resolveTrustGames keeps models-before-packs precedence (preserving existing assets dir when default models + custom packs).
  assert.equal(
    resolveTrustGames({ games: "postgres://u:p@host/db", models: join(root, "default-data", "models.json"), packs: join(root, "custom-packs") }),
    join(root, "default-data", "games.db"),
  );

  // #8. Mid-write ENOSPC during commitJsonFiles cleans up ALL .covel-tmp-* and .covel-bak-* files!
  let writeCount = 0;
  assert.throws(
    () =>
      commitPreparedPack(prepareZipPack({ zipBytes: mkWorld("NoSpace"), slug: "nospace" }), {
        packsDir: packsA,
        gamesPath,
        hooks: {
          writeFd: (fd, data) => {
            writeCount += 1;
            if (writeCount === 2) {
              writeFileSync(fd, Buffer.from(data).subarray(0, 4));
              throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
            }
            writeFileSync(fd, data);
          },
        },
      }),
    (e: { code?: string }) => e.code === "unavailable",
  );
  assert.equal(readdirSync(root).filter((n) => n.startsWith(".covel-tmp-") || n.startsWith(".covel-bak-")).length, 0, "ENOSPC must leave zero .covel-tmp/.covel-bak files");
});

test("withPackLock recovers confirmed dead-PID locks, refuses symlink locks, and never steals backdated live-PID locks", async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "covel-install-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packsDir = join(root, "packs"), gamesPath = join(root, "games.db"), lockFile = join(root, ".covel-install.lock");
  await mkdir(packsDir, { recursive: true });

  // Dead PID lock is recovered cleanly.
  const dead = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  assert.ok(dead.pid && dead.pid > 0);
  await writeFile(lockFile, `${dead.pid}\n`);
  assert.equal(withPackLock(packsDir, gamesPath, () => "recovered"), "recovered");
  assert.equal(existsSync(lockFile), false);

  // Symlink lock is rejected immediately with not_allowed.
  const decoy = join(root, "decoy.txt");
  await writeFile(decoy, "decoy");
  await symlink(decoy, lockFile);
  assert.throws(() => withPackLock(packsDir, gamesPath, () => "nope"), (e: { code?: string }) => e.code === "not_allowed");
  rmSync(lockFile, { force: true });

  // Backdated (60s old) live-PID lock is NEVER stolen by mtime.
  await writeFile(lockFile, `${process.pid}\n`);
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockFile, old, old);
  assert.throws(() => withPackLock(packsDir, gamesPath, () => "stolen"), (e: { code?: string }) => e.code === "conflict");
  rmSync(lockFile, { force: true });
});
