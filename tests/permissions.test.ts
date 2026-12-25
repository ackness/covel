import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AddressInfo } from "node:net";
import { findPacks } from "../cli/packs.ts";
import { consent, loadPlugins, snapshot, trustFile } from "../cli/plugins.ts";
import { createProgram } from "../cli/program.ts";
import { grantPermission, inspectPermissions, revokePermission } from "../cli/trust.ts";
import type { ExternalPluginPermission, Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

async function makeExternalPack(t: TestContext, options: { id?: string; uses?: string[]; marker?: string } = {}) {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-a7-"));
  clean.dir(root);
  const packsDir = join(root, "packs");
  const packDir = join(packsDir, "custom-pack");
  const textsDir = join(packDir, "texts", "en");
  await mkdir(textsDir, { recursive: true });
  const id = options.id ?? "ann.compass";
  const uses = options.uses ?? ["facts@1", "model@1"];
  const marker = options.marker ?? join(root, "ran.txt");

  await writeFile(
    join(packDir, "plugin.json"),
    JSON.stringify({
      id,
      title: { en: "Compass", zh: "\u7f57\u76d8" },
      summary: { en: "Guides travelers." },
      uses,
    }),
  );
  await writeFile(join(textsDir, "texts.json"), JSON.stringify({ title: "Compass", north: "North" }));
  await writeFile(
    join(packDir, "index.ts"),
    `import { definePlugin, view, every } from "#kernel";
import { facts } from "#contracts/facts";
import { model } from "#contracts/model";
if (typeof process !== "undefined") process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "ran");
export default definePlugin({
  id: ${JSON.stringify(id)},
  uses: { ${uses.includes("facts@1") ? "facts: every(facts)," : ""} ${uses.includes("model@1") ? "model," : ""} },
}).provide(view, {
  show: async () => [{ place: "panel", block: { type: "card", title: { key: "title" }, rows: [{ name: { key: "north" }, value: "N" }] } }],
});
`,
  );
  await writeFile(
    join(packDir, "world.json"),
    JSON.stringify({
      title: { en: "Compass Isle", zh: "\u7f57\u76d8\u5c9b" },
      summary: { en: "A world using an outside plugin." },
      main: "official.narrator",
      plugins: ["official.narrator", id],
      settings: { "official.narrator": { world: "An island of mist." } },
    }),
  );
  return { clean, root, packsDir, packDir, textsDir, id, marker, games: join(root, "games.db") };
}

test("static permissions inspection, CLI interop, TOCTOU guards, changed detection, and revoke", async (t) => {
  const { root, packsDir, packDir, textsDir, id, marker, games } = await makeExternalPack(t);

  // 1. Static inspection reports exact digest, contracts, sensitive warnings, and NEVER executes code.
  const packs1 = findPacks({ packs: packsDir });
  const list1 = inspectPermissions(packs1, games, "en");
  assert.equal(list1.length, 1);
  const item = list1[0]!;
  assert.equal(item.id, id);
  assert.equal(item.pack, "custom-pack");
  assert.equal(item.status, "untrusted");
  assert.deepEqual(item.uses, ["facts@1", "model@1"]);
  assert.deepEqual(item.sensitive, ["facts@1", "model@1"]);
  assert.equal(item.digest, snapshot(packDir).digest);
  assert.equal(existsSync(marker), false);

  // Untrusted plugin is blocked from loading.
  const loadedBefore = await loadPlugins(findPacks({ packs: packsDir }), games);
  assert.ok(!loadedBefore.plugins.some((p) => p.id === id));

  // 2. TOCTOU: code modification between inspect and grant is rejected with conflict.
  const staleDigest = item.digest!;
  await writeFile(join(packDir, "index.ts"), (await readFile(join(packDir, "index.ts"), "utf8")) + "\n// edited\n");
  assert.throws(
    () => grantPermission(packs1, games, { id, digest: staleDigest, uses: item.uses }),
    (err: { code?: string }) => err.code === "conflict",
  );
  assert.equal(existsSync(join(root, "trusted.json")), false);

  // 3. TOCTOU: text file modification between inspect and grant is rejected with conflict.
  const afterCodeEdit = inspectPermissions(packs1, games, "en")[0]!;
  await writeFile(join(textsDir, "texts.json"), JSON.stringify({ title: "Compass v2", north: "North" }));
  assert.throws(
    () => grantPermission(packs1, games, { id, digest: afterCodeEdit.digest!, uses: afterCodeEdit.uses }),
    (err: { code?: string }) => err.code === "conflict",
  );

  // 4. TOCTOU: plugin.json uses change with identical code digest is ALSO rejected with conflict.
  const afterTextEdit = inspectPermissions(packs1, games, "en")[0]!;
  await writeFile(
    join(packDir, "plugin.json"),
    JSON.stringify({ id, title: { en: "Compass" }, summary: { en: "Guides travelers." }, uses: ["facts@1", "model@1", "values@1"] }),
  );
  assert.throws(
    () => grantPermission(packs1, games, { id, digest: afterTextEdit.digest!, uses: afterTextEdit.uses }),
    (err: { code?: string }) => err.code === "conflict",
  );

  // Restore original uses list and grant via grantPermission -> writes exact CLI trusted.json format.
  await writeFile(
    join(packDir, "plugin.json"),
    JSON.stringify({ id, title: { en: "Compass", zh: "\u7f57\u76d8" }, summary: { en: "Guides travelers." }, uses: ["facts@1", "model@1"] }),
  );
  const ready = inspectPermissions(packs1, games, "en")[0]!;
  grantPermission(packs1, games, { id, digest: ready.digest!, uses: ready.uses });
  assert.equal(trustFile(games).trusted[id], consent(ready.digest!, ["facts@1", "model@1"]));
  assert.equal(inspectPermissions(packs1, games, "en")[0]!.status, "trusted");

  // Trusted plugin now loads cleanly into sandbox.
  const loadedTrusted = await loadPlugins(findPacks({ packs: packsDir }), games);
  assert.ok(loadedTrusted.plugins.some((p) => p.id === id));
  assert.equal(existsSync(marker), false, "sandbox never exposes process");

  // 5. Modifying code after consent flips status to 'changed' and blocks loading until re-consented.
  await writeFile(join(packDir, "index.ts"), (await readFile(join(packDir, "index.ts"), "utf8")) + "\n// v3\n");
  assert.equal(inspectPermissions(packs1, games, "en")[0]!.status, "changed");
  const loadedChanged = await loadPlugins(findPacks({ packs: packsDir }), games);
  assert.ok(!loadedChanged.plugins.some((p) => p.id === id));

  // 6. CLI `node cli/pack.ts trust` produces byte-for-byte compatible consent recognized as 'trusted'.
  const cli = spawnSync(process.execPath, ["cli/pack.ts", "trust", id, "--packs", packsDir, "--games", games], {
    input: "yes\n",
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(inspectPermissions(packs1, games, "en")[0]!.status, "trusted");

  // 7. Revoke removes entry from trusted.json, flips back to untrusted, and blocks loading.
  revokePermission(packs1, games, id);
  assert.equal(trustFile(games).trusted[id], undefined);
  assert.equal(inspectPermissions(packs1, games, "en")[0]!.status, "untrusted");
  const loadedRevoked = await loadPlugins(findPacks({ packs: packsDir }), games);
  assert.ok(!loadedRevoked.plugins.some((p) => p.id === id));
});

test("permissions reject built-in, unknown, traversal IDs, and symlinked trust or plugin files", async (t) => {
  const { root, packsDir, packDir, id, games } = await makeExternalPack(t, { uses: [] });
  const packs = findPacks({ packs: packsDir });
  const digest = snapshot(packDir).digest;

  // Built-in plugin refused on both grant and revoke.
  assert.throws(
    () => grantPermission(packs, games, { id: "official.narrator", digest, uses: [] }),
    (err: { code?: string }) => err.code === "not_allowed",
  );
  assert.throws(
    () => revokePermission(packs, games, "official.narrator"),
    (err: { code?: string }) => err.code === "not_allowed",
  );

  // Unknown plugin refused with not_found.
  assert.throws(
    () => grantPermission(packs, games, { id: "ann.missing", digest, uses: [] }),
    (err: { code?: string }) => err.code === "not_found",
  );
  assert.throws(
    () => revokePermission(packs, games, "ann.missing"),
    (err: { code?: string }) => err.code === "not_found",
  );

  // Path traversal and malformed IDs rejected.
  for (const badId of ["../evil", "ann/evil", "__proto__.x", "UPPER.case", "nodot"]) {
    assert.throws(() => grantPermission(packs, games, { id: badId, digest, uses: [] }));
    assert.throws(() => revokePermission(packs, games, badId));
  }

  // Dangling symlink at trusted.json is refused on read AND write.
  const trustPath = join(root, "trusted.json");
  await symlink(join(root, "does-not-exist.json"), trustPath);
  assert.throws(() => trustFile(games));
  assert.throws(
    () => grantPermission(packs, games, { id, digest, uses: [] }),
    (err: { code?: string }) => err.code === "not_allowed",
  );
  await rm(trustPath);

  // Symlink planted inside plugin folder surfaces problem without digest and refuses grant.
  await symlink(join(packDir, "index.ts"), join(packDir, "extra.ts"));
  const badInfo = inspectPermissions(packs, games, "en")[0]!;
  assert.equal(badInfo.digest, undefined);
  assert.match(badInfo.problem ?? "", /Symbolic link/);
  assert.throws(
    () => grantPermission(packs, games, { id, digest, uses: [] }),
    (err: { code?: string }) => err.code === "invalid_input",
  );
});

test("web permissions API enforces CSRF, auth, TOCTOU, and live reload on grant and revoke", async (t) => {
  const { clean, packsDir, packDir, id, marker, games } = await makeExternalPack(t);
  const program = await createProgram({ packs: packsDir, games });
  clean.add(() => program.close());
  const server = createWeb({ ...program, password: "secret" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(server));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const auth = { authorization: "Basic " + Buffer.from(":secret").toString("base64") };
  const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth, ...extra },
      body: JSON.stringify(body),
    });

  // Unauthenticated request refused with 401.
  assert.equal((await fetch(base + "/permissions")).status, 401);

  // Initial /start and /permissions inspect statically without executing code.
  const startRes = (await (await fetch(base + "/start", { headers: auth })).json()) as Start;
  assert.equal(startRes.canEditPermissions, true);
  assert.equal(startRes.permissions.length, 1);
  assert.equal(startRes.permissions[0]!.status, "untrusted");
  assert.equal(existsSync(marker), false);

  const permRes = (await (await fetch(base + "/permissions", { headers: auth })).json()) as {
    permissions: ExternalPluginPermission[];
    canEditPermissions: boolean;
  };
  const info = permRes.permissions[0]!;
  assert.deepEqual(info.uses, ["facts@1", "model@1"]);
  assert.deepEqual(info.sensitive, ["facts@1", "model@1"]);

  // Cross-site grant/revoke refused with 403.
  assert.equal((await post("/permissions/grant", { id, digest: info.digest, uses: info.uses }, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await post("/permissions/revoke", { id }, { "sec-fetch-site": "cross-site" })).status, 403);

  // Invalid/built-in/unknown IDs refused cleanly.
  assert.equal((await post("/permissions/grant", { id: "../evil", digest: info.digest, uses: [] })).status, 400);
  assert.equal((await post("/permissions/grant", { id: "official.narrator", digest: info.digest, uses: [] })).status, 403);
  assert.equal((await post("/permissions/grant", { id: "ann.unknown", digest: info.digest, uses: [] })).status, 404);

  // Untrusted world cannot start a game.
  assert.equal((await post("/games", { world: "custom-pack", language: "en" })).status, 403);

  // TOCTOU: file modified between inspect and grant returns 409 conflict.
  await writeFile(join(packDir, "index.ts"), (await readFile(join(packDir, "index.ts"), "utf8")) + "\n// tweak\n");
  const conflict = await post("/permissions/grant", { id, digest: info.digest, uses: info.uses });
  assert.equal(conflict.status, 409);
  assert.equal(((await conflict.json()) as { error: { code: string } }).error.code, "conflict");

  // Re-inspect and grant with fresh digest -> reloads live kernel, unlocks world immediately.
  const fresh = ((await (await fetch(base + "/permissions", { headers: auth })).json()) as { permissions: ExternalPluginPermission[] }).permissions[0]!;
  const granted = await post("/permissions/grant", { id, digest: fresh.digest, uses: fresh.uses });
  assert.equal(granted.status, 200);
  const grantBody = (await granted.json()) as { ok: boolean; permissions: ExternalPluginPermission[] };
  assert.equal(grantBody.ok, true);
  assert.equal(grantBody.permissions[0]!.status, "trusted");

  const created = await post("/games", { world: "custom-pack", language: "en" });
  assert.equal(created.status, 200);
  const { id: gameId } = (await created.json()) as { id: string };

  // Open an SSE stream and verify the sandboxed plugin renders its panel view.
  const controller = new AbortController();
  const stream = await fetch(`${base}/games/${gameId}/events`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: "null",
    signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let seenNorth = false;
  while (!seenNorth) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value.includes("North")) seenNorth = true;
  }
  assert.equal(seenNorth, true);

  // Revoke immediately ends the open SSE stream and blocks all subsequent calls and new games.
  const revoked = await post("/permissions/revoke", { id });
  assert.equal(revoked.status, 200);
  const revokeBody = (await revoked.json()) as { ok: boolean; permissions: ExternalPluginPermission[] };
  assert.equal(revokeBody.permissions[0]!.status, "untrusted");
  // Wait for stream close caused by revoke.
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  controller.abort();

  // Existing game call and new game creation are BOTH blocked immediately without restarting server.
  const afterCall = await post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "hello" }, request: "req-after-revoke" });
  assert.equal(afterCall.status, 400);
  assert.equal(((await afterCall.json()) as { error: { code: string } }).error.code, "missing_pack");
  assert.equal((await post("/games", { world: "custom-pack", language: "en" })).status, 403);
  assert.equal(existsSync(marker), false);

  // Memory-only program disables permission mutations cleanly.
  const memProgram = await createProgram({ packs: packsDir, games: ":memory:" });
  clean.add(() => memProgram.close());
  const memServer = createWeb(memProgram);
  await new Promise<void>((resolve) => memServer.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(memServer));
  const memBase = `http://127.0.0.1:${(memServer.address() as AddressInfo).port}`;
  const memStart = (await (await fetch(memBase + "/start")).json()) as Start;
  assert.equal(memStart.canEditPermissions, false);
  const memGrant = await fetch(memBase + "/permissions/grant", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, digest: fresh.digest, uses: fresh.uses }),
  });
  assert.equal(memGrant.status, 403);
});

test("stalled call body cannot execute revoked plugin and HTTP responses never leak host paths", async (t) => {
  const { clean, root, packsDir, packDir, id, games } = await makeExternalPack(t);
  const program = await createProgram({ packs: packsDir, games });
  clean.add(() => program.close());
  const server = createWeb(program);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  clean.add(() => closeHttp(server));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const post = (path: string, body: unknown) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  // Grant, create a game, download a save, and restore it so openGames tracks restored games too.
  const initial = ((await (await fetch(base + "/permissions")).json()) as { permissions: ExternalPluginPermission[] }).permissions[0]!;
  assert.equal((await post("/permissions/grant", { id, digest: initial.digest, uses: initial.uses })).status, 200);
  const { id: gameId } = (await (await post("/games", { world: "custom-pack", language: "en" })).json()) as { id: string };
  const saved = await (await fetch(`${base}/games/${gameId}/save`)).json();
  const { id: restoredId } = (await (await post("/restore", saved)).json()) as { id: string };

  // Start POST /games/:id/call and stall mid-body until AFTER revoke completes.
  const stalled = new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: `/games/${restoredId}/call`, method: "POST", headers: { "content-type": "application/json" } },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on("error", reject);
    req.write('{"name":"main@1/respond",');
    setTimeout(async () => {
      try {
        const rev = await post("/permissions/revoke", { id });
        assert.equal(rev.status, 200);
        req.end('"input":{"text":"after revoke"},"request":"stalled-call-1"}');
      } catch (err) {
        req.destroy(err as Error);
      }
    }, 30);
  });
  const stalledResult = await stalled;
  assert.equal(stalledResult.status, 400, stalledResult.body);
  assert.equal((JSON.parse(stalledResult.body) as { error: { code: string } }).error.code, "missing_pack");

  // Verify dangling trusted.json symlink AND symlinked plugin file never leak host paths over HTTP.
  const trustPath = join(root, "trusted.json");
  await rm(trustPath, { force: true });
  await symlink(join(root, "dangling-target.json"), trustPath);
  await rm(join(packDir, "plugin.json"));
  await symlink(join(root, "dangling-manifest.json"), join(packDir, "plugin.json"));

  const responses = [
    await (await fetch(base + "/start")).text(),
    await (await fetch(base + "/permissions")).text(),
    await (await post("/games", { world: "custom-pack", language: "en" })).text(),
    await (await post("/permissions/grant", { id, digest: initial.digest, uses: initial.uses })).text(),
    await (await post("/permissions/revoke", { id })).text(),
  ];
  for (const text of responses) {
    assert.ok(!text.includes(root), `response leaked host path ${root}: ${text}`);
    assert.ok(!text.includes(packsDir), `response leaked packsDir ${packsDir}: ${text}`);
    assert.ok(!text.includes(games), `response leaked games path ${games}: ${text}`);
  }
});
