import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { findPacks } from "../cli/packs.ts";
import { consent, loadPlugins, snapshot, trustFile } from "../cli/plugins.ts";
import { createProgram } from "../cli/program.ts";
import { grantPermission, inspectPermissions, revokePermission } from "../cli/trust.ts";
import type { ExternalPluginPermission, Start } from "../web/messages.ts";
import { cleanup } from "./cleanup.ts";
import { startWeb, tempDir } from "./http-harness.ts";

async function makeExternalPack(t: TestContext, opts: { id?: string; uses?: string[] } = {}) {
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-a7-");
  const packsDir = join(root, "packs"), packDir = join(packsDir, "custom-pack"), textsDir = join(packDir, "texts", "en");
  await mkdir(textsDir, { recursive: true });
  const id = opts.id ?? "ann.compass", uses = opts.uses ?? ["facts@1", "model@1"], marker = join(root, "ran.txt");

  await writeFile(join(packDir, "plugin.json"), JSON.stringify({ id, title: { en: "Compass", zh: "\u7f57\u76d8" }, summary: { en: "Guides travelers." }, uses }));
  await writeFile(join(textsDir, "texts.json"), JSON.stringify({ title: "Compass", north: "North" }));
  await writeFile(join(packDir, "index.ts"), `import { definePlugin, view, every } from "#kernel"; import { facts } from "#contracts/facts"; import { model } from "#contracts/model";
if (typeof process !== "undefined") process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(marker)}, "ran");
export default definePlugin({ id: ${JSON.stringify(id)}, uses: { ${uses.includes("facts@1") ? "facts: every(facts)," : ""} ${uses.includes("model@1") ? "model," : ""} } })
  .provide(view, { show: async () => [{ place: "panel", block: { type: "card", title: { key: "title" }, rows: [{ name: { key: "north" }, value: "N" }] } }] });`);
  await writeFile(join(packDir, "world.json"), JSON.stringify({ title: { en: "Compass Isle" }, summary: { en: "Outside plugin." }, main: "official.narrator", plugins: ["official.narrator", id], settings: { "official.narrator": { world: "Mist." } } }));
  return { clean, root, packsDir, packDir, textsDir, id, marker, games: join(root, "games.db") };
}

test("static permissions inspection, TOCTOU guards, CLI trust interop, revoke, and built-in/traversal/symlink refusals", async (t) => {
  const { root, packsDir, packDir, textsDir, id, marker, games } = await makeExternalPack(t);
  const packs = findPacks({ packs: packsDir });

  // 1. Static inspection + digest + sensitive warnings + 0 code execution.
  const item = inspectPermissions(packs, games, "en")[0]!;
  assert.deepEqual([item.id, item.pack, item.status, item.uses, item.sensitive, item.digest, existsSync(marker)], [id, "custom-pack", "untrusted", ["facts@1", "model@1"], ["facts@1", "model@1"], snapshot(packDir).digest, false]);
  assert.equal((await loadPlugins(findPacks({ packs: packsDir }), games)).plugins.some((p) => p.id === id), false);

  // 2. TOCTOU on code edit, text edit, and plugin.json uses edit all throw conflict.
  await writeFile(join(packDir, "index.ts"), (await readFile(join(packDir, "index.ts"), "utf8")) + "\n// edited\n");
  assert.throws(() => grantPermission(packs, games, { id, digest: item.digest!, uses: item.uses }), { code: "conflict" });
  const afterCode = inspectPermissions(packs, games, "en")[0]!;
  await writeFile(join(textsDir, "texts.json"), JSON.stringify({ title: "Compass v2", north: "North" }));
  assert.throws(() => grantPermission(packs, games, { id, digest: afterCode.digest!, uses: afterCode.uses }), { code: "conflict" });
  const afterText = inspectPermissions(packs, games, "en")[0]!;
  await writeFile(join(packDir, "plugin.json"), JSON.stringify({ id, title: { en: "Compass" }, summary: { en: "Guides." }, uses: ["facts@1", "model@1", "values@1"] }));
  assert.throws(() => grantPermission(packs, games, { id, digest: afterText.digest!, uses: afterText.uses }), { code: "conflict" });

  // 3. Grant writes exact CLI format -> loads -> edit flips changed -> CLI trust matches -> revoke removes.
  await writeFile(join(packDir, "plugin.json"), JSON.stringify({ id, title: { en: "Compass", zh: "\u7f57\u76d8" }, summary: { en: "Guides." }, uses: ["facts@1", "model@1"] }));
  const ready = inspectPermissions(packs, games, "en")[0]!;
  grantPermission(packs, games, { id, digest: ready.digest!, uses: ready.uses });
  assert.equal(trustFile(games).trusted[id], consent(ready.digest!, ["facts@1", "model@1"]));
  assert.equal((await loadPlugins(findPacks({ packs: packsDir }), games)).plugins.some((p) => p.id === id), true);

  await writeFile(join(packDir, "index.ts"), (await readFile(join(packDir, "index.ts"), "utf8")) + "\n// v3\n");
  assert.equal(inspectPermissions(packs, games, "en")[0]!.status, "changed");
  assert.equal((await loadPlugins(findPacks({ packs: packsDir }), games)).plugins.some((p) => p.id === id), false);

  assert.equal(spawnSync(process.execPath, ["cli/pack.ts", "trust", id, "--packs", packsDir, "--games", games], { input: "yes\n", encoding: "utf8" }).status, 0);
  assert.equal(inspectPermissions(packs, games, "en")[0]!.status, "trusted");
  revokePermission(packs, games, id);
  assert.deepEqual([trustFile(games).trusted[id], inspectPermissions(packs, games, "en")[0]!.status, existsSync(marker)], [undefined, "untrusted", false]);

  // 4. Built-in, unknown, traversal IDs, and dangling trusted.json / plugin symlinks refused.
  const dig = snapshot(packDir).digest;
  assert.throws(() => grantPermission(packs, games, { id: "official.narrator", digest: dig, uses: [] }), { code: "not_allowed" });
  assert.throws(() => revokePermission(packs, games, "official.narrator"), { code: "not_allowed" });
  assert.throws(() => grantPermission(packs, games, { id: "ann.missing", digest: dig, uses: [] }), { code: "not_found" });
  assert.throws(() => revokePermission(packs, games, "ann.missing"), { code: "not_found" });
  for (const badId of ["../evil", "ann/evil", "__proto__.x", "UPPER.case", "nodot"]) {
    assert.throws(() => grantPermission(packs, games, { id: badId, digest: dig, uses: [] }));
    assert.throws(() => revokePermission(packs, games, badId));
  }
  await rm(join(root, "trusted.json"), { force: true });
  await symlink(join(root, "missing.json"), join(root, "trusted.json"));
  assert.throws(() => trustFile(games));
  assert.throws(() => grantPermission(packs, games, { id, digest: dig, uses: ["facts@1", "model@1"] }), { code: "not_allowed" });
  await rm(join(root, "trusted.json"));
  await symlink(join(packDir, "index.ts"), join(packDir, "extra.ts"));
  const badInfo = inspectPermissions(packs, games, "en")[0]!;
  assert.equal(badInfo.digest === undefined && /Symbolic link/.test(badInfo.problem ?? ""), true);
  assert.throws(() => grantPermission(packs, games, { id, digest: dig, uses: ["facts@1", "model@1"] }), { code: "invalid_input" });
});

test("slot edits require fresh consent and a matching provided contract", async (t) => {
  const { packsDir, packDir, id, games } = await makeExternalPack(t, { uses: [] });
  const packs = findPacks({ packs: packsDir }), digest = snapshot(packDir).digest;
  const grant = { id, digest, uses: [] };
  grantPermission(packs, games, grant);
  assert.equal(trustFile(games).trusted[id], digest + ":");
  const path = join(packDir, "plugin.json"), manifest = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...manifest, slot: "combat" }));
  assert.equal(inspectPermissions(packs, games, "en")[0]!.status, "changed");
  assert.throws(() => grantPermission(packs, games, grant), { code: "conflict" });
  const edited = findPacks({ packs: packsDir });
  await loadPlugins(edited, games);
  assert.match(edited.plugins.get(id)!.problem!, /not trusted/);
  assert.throws(() => grantPermission(edited, games, { ...grant, slot: "main" }), { code: "conflict" });
  grantPermission(edited, games, { ...grant, slot: "combat" });
  assert.equal(trustFile(games).trusted[id], consent(digest, [], "combat"));
  await loadPlugins(edited, games);
  assert.match(edited.plugins.get(id)!.problem!, /slot/);
  await writeFile(path, JSON.stringify({ ...manifest, slot: "other" }));
  assert.match(findPacks({ packs: packsDir }).errors.get(packDir)!, /slot/);
});

test("web permissions API: auth, CSRF, TOCTOU 409, live SSE close on revoke, stalled call kill, :memory: 403, and path-free errors", async (t) => {
  const { clean, root, packsDir, packDir, id, marker, games } = await makeExternalPack(t);
  const prog = await createProgram({ packs: packsDir, games });
  clean.add(() => prog.close());
  const web = await startWeb(clean, { ...prog, password: "secret" });
  const auth = { authorization: "Basic " + Buffer.from(":secret").toString("base64") };

  assert.equal((await web.get("/permissions")).status, 401);
  const startRes = (await web.get<Start>("/start", auth)).body;
  assert.deepEqual([startRes.canEditPermissions, startRes.permissions[0]?.status, existsSync(marker)], [true, "untrusted", false]);
  const info = (await web.get<{ permissions: ExternalPluginPermission[] }>("/permissions", auth)).body.permissions[0]!;
  assert.deepEqual([info.uses, info.sensitive], [["facts@1", "model@1"], ["facts@1", "model@1"]]);

  assert.equal((await web.post("/permissions/grant", { id, digest: info.digest, uses: info.uses }, { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await web.post("/permissions/revoke", { id }, { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await web.post("/permissions/grant", { id: "../evil", digest: info.digest, uses: [] }, auth)).status, 400);
  assert.equal((await web.post("/permissions/grant", { id: "official.narrator", digest: info.digest, uses: [] }, auth)).status, 403);
  assert.equal((await web.post("/permissions/grant", { id: "ann.unknown", digest: info.digest, uses: [] }, auth)).status, 404);
  assert.equal((await web.post("/games", { world: "custom-pack", language: "en" }, auth)).status, 403);

  // TOCTOU 409 -> re-inspect & grant -> open SSE -> revoke immediately closes SSE & blocks calls.
  await writeFile(join(packDir, "index.ts"), (await readFile(join(packDir, "index.ts"), "utf8")) + "\n// tweak\n");
  assert.equal((await web.post("/permissions/grant", { id, digest: info.digest, uses: info.uses }, auth)).status, 409);
  const fresh = (await web.get<{ permissions: ExternalPluginPermission[] }>("/permissions", auth)).body.permissions[0]!;
  assert.equal((await web.post("/permissions/grant", { id, digest: fresh.digest, uses: fresh.uses }, auth)).body.permissions[0].status, "trusted");

  const gameId = (await web.post("/games", { world: "custom-pack", language: "en" }, auth)).body.id as string;
  const stream = await fetch(`${web.base}/games/${gameId}/events`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body: "null" });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let seenNorth = false;
  while (!seenNorth) { const { value, done } = await reader.read(); if (done) break; if (value.includes("North")) seenNorth = true; }
  assert.equal(seenNorth, true);

  assert.equal((await web.post("/permissions/revoke", { id }, auth)).body.permissions[0].status, "untrusted");
  while (!(await reader.read()).done) {}
  assert.equal((await web.post(`/games/${gameId}/call`, { name: "main@1/respond", input: { text: "hi" }, request: "r1" }, auth)).body.error.code, "missing_pack");
  assert.equal((await web.post("/games", { world: "custom-pack", language: "en" }, auth)).status, 403);

  // Stalled call body mid-revoke on a restored game cannot execute revoked plugin.
  assert.equal((await web.post("/permissions/grant", { id, digest: fresh.digest, uses: fresh.uses }, auth)).status, 200);
  const restoredId = (await web.post("/restore", (await web.get(`/games/${gameId}/save`, auth)).body, auth)).body.id as string;
  const stalled = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: web.port, path: `/games/${restoredId}/call`, method: "POST", headers: { "content-type": "application/json", ...auth } }, (res) => {
      let data = ""; res.setEncoding("utf8"); res.on("data", (c) => (data += c)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("error", reject);
    req.write('{"name":"main@1/respond",');
    setTimeout(async () => { try { await web.post("/permissions/revoke", { id }, auth); req.end('"input":{"text":"late"},"request":"stalled-1"}'); } catch (e) { req.destroy(e as Error); } }, 30);
  });
  assert.deepEqual([stalled.status, (JSON.parse(stalled.body) as { error: { code: string } }).error.code], [400, "missing_pack"]);

  // Adding and later removing manifest slot on disk can be reviewed and granted over HTTP without restarting the server.
  const manifestPath = join(packDir, "plugin.json");
  const baseManifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
  await writeFile(manifestPath, JSON.stringify({ ...baseManifest, slot: "combat" }));
  assert.equal((await web.post("/permissions/grant", { id, digest: fresh.digest, uses: fresh.uses, slot: null }, auth)).status, 409);
  const withSlot = (await web.get<{ permissions: ExternalPluginPermission[] }>("/permissions", auth)).body.permissions[0]!;
  assert.deepEqual([withSlot.status, withSlot.slot], ["untrusted", "combat"]);
  const grantedSlot = await web.post("/permissions/grant", { id, digest: withSlot.digest, uses: withSlot.uses, slot: withSlot.slot ?? null }, auth);
  assert.equal(grantedSlot.status, 200);
  assert.deepEqual([grantedSlot.body.permissions[0].status, grantedSlot.body.permissions[0].slot], ["trusted", "combat"]);

  await writeFile(manifestPath, JSON.stringify(baseManifest));
  assert.equal((await web.post("/permissions/grant", { id, digest: withSlot.digest, uses: withSlot.uses, slot: "combat" }, auth)).status, 409);
  const noSlot = (await web.get<{ permissions: ExternalPluginPermission[] }>("/permissions", auth)).body.permissions[0]!;
  assert.deepEqual([noSlot.status, noSlot.slot], ["changed", undefined]);
  const grantedNoSlot = await web.post("/permissions/grant", { id, digest: noSlot.digest, uses: noSlot.uses, slot: noSlot.slot ?? null }, auth);
  assert.equal(grantedNoSlot.status, 200);
  assert.deepEqual([grantedNoSlot.body.permissions[0].status, grantedNoSlot.body.permissions[0].slot], ["trusted", undefined]);

  // :memory: disables permission mutations; dangling symlinks never leak host paths over HTTP.
  const memProg = await createProgram({ packs: packsDir, games: ":memory:" });
  clean.add(() => memProg.close());
  const memWeb = await startWeb(clean, memProg);
  assert.deepEqual([(await memWeb.get<Start>("/start")).body.canEditPermissions, (await memWeb.post("/permissions/grant", { id, digest: fresh.digest, uses: fresh.uses })).status], [false, 403]);

  await rm(join(root, "trusted.json"), { force: true }); await symlink(join(root, "dangling.json"), join(root, "trusted.json"));
  await rm(join(packDir, "plugin.json")); await symlink(join(root, "dangling-m.json"), join(packDir, "plugin.json"));
  for (const res of [await web.get("/start", auth), await web.get("/permissions", auth), await web.post("/games", { world: "custom-pack", language: "en" }, auth), await web.post("/permissions/grant", { id, digest: fresh.digest, uses: fresh.uses }, auth), await web.post("/permissions/revoke", { id }, auth)]) {
    assert.equal(res.text.includes(root) || res.text.includes(packsDir) || res.text.includes(games), false, res.text);
  }
});
