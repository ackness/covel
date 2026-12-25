import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { findPacks } from "../cli/packs.ts";
import { consent, loadPlugins, snapshot, trustFile } from "../cli/plugins.ts";
import { grantPermission, inspectPermissions, revokePermission } from "../cli/trust.ts";

async function makeExternalPack(t: TestContext, options: { id?: string; uses?: string[]; marker?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "covel-a7-"));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  return { root, packsDir, packDir, textsDir, id, marker, games: join(root, "games.db") };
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
