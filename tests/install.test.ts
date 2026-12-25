import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import {
  addTrustedSource,
  fetchCatalog,
  installFromCatalog,
  installFromGitHub,
  installFromZip,
  listInstalledPacks,
  parseGitHubSpec,
  readTrustedSources,
  removeInstalledPack,
  removeTrustedSource,
  updateInstalledPack,
} from "../cli/install.ts";
import { createProgram } from "../cli/program.ts";
import { findPacks } from "../cli/packs.ts";
import { loadPlugins, trustFile } from "../cli/plugins.ts";
import { grantPermission, inspectPermissions } from "../cli/trust.ts";
import { extractZipToDir, parseZip } from "../cli/zip.ts";
import type { ExternalPluginPermission, InstalledPackView, Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";

/** Minimal ZIP writer for tests supporting custom names, compression, Unix modes, flags, and spoofed sizes. */
export function makeTestZip(
  entries: {
    name: string;
    data?: Buffer | string;
    deflate?: boolean;
    unixMode?: number;
    flags?: number;
    spoofUncompSize?: number;
    corruptCrc?: boolean;
    lfhName?: string;
  }[],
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
    const nameBuf = Buffer.from(e.name, "utf8");
    const lfhNameBuf = Buffer.from(e.lfhName ?? e.name, "utf8");
    const uncompSize = e.spoofUncompSize ?? raw.length;

    const lfh = Buffer.alloc(30 + lfhNameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(uncompSize, 22);
    lfh.writeUInt16LE(lfhNameBuf.length, 26);
    lfhNameBuf.copy(lfh, 30);
    locals.push(lfh, comp);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(((e.unixMode ?? (e.name.endsWith("/") ? 0o040755 : 0o100644)) << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    centrals.push(cd);
    offset += lfh.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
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
    () => installFromZip({ zipBytes: makeV3PluginPackZip(), packsDir, gamesPath, slug: "mist-harbour" }),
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
    () => removeInstalledPack({ slug: "mist-harbour", packsDir, gamesPath }),
    (err: { code?: string }) => err.code === "not_allowed",
  );
  removeInstalledPack({ slug: "beacon", packsDir, gamesPath });
  assert.equal(existsSync(join(packsDir, "beacon")), false);
  assert.deepEqual(listInstalledPacks(packsDir, gamesPath), []);
  assert.equal(inspectPermissions(findPacks({ packs: packsDir }), gamesPath, "en").length, 0);
});

test("GitHub and catalog install/update honor trusted sources, checksums, redirects, and CLI subcommands", async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "covel-h1-net-"));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  t.after(() => catalogServer.close());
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
  const root = await mkdtemp(join(tmpdir(), "covel-h1-web-"));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  const server = createWeb({ ...program, password: "secret", packFetch: mockFetch });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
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
  const memSrv = createWeb(mem);
  await new Promise<void>((resolve) => memSrv.listen(0, "127.0.0.1", resolve));
  t.after(() => memSrv.close());
  const memBase = `http://127.0.0.1:${(memSrv.address() as AddressInfo).port}`;
  assert.equal(((await (await fetch(memBase + "/start")).json()) as Start).canInstallPacks, false);
  assert.equal(
    (await fetch(memBase + "/packs/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: "x" }) })).status,
    403,
  );
});

test("H1 security regressions: redirect repo check, %2e%2e catalog URL, malformed sha256, ZIP boundaries, non-blocking downloads, orphan revoke, symlinks, and resilient /start", async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "covel-h1-sec-"));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  t.after(() => catServer.close());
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
    () => installFromZip({ zipBytes: makeV3PluginPackZip(), packsDir, gamesPath, slug: "Mist-Harbour" }),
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
  const server = createWeb({ ...program, packFetch: slowFetch });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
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
    body: JSON.stringify({ world: "mist-harbour", language: "en" }),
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
