import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadWorld } from "../cli/program.ts";

test("a world cannot read files outside its folder", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(folder, { recursive: true }));
  for (const file of ["../secret.txt", "/etc/hostname", ".."]) {
    const world = { title: { en: "T" }, main: "a.b", plugins: ["a.b"], settings: { "a.b": { world: { file: { en: file } } } } };
    await writeFile(join(folder, "world.json"), JSON.stringify(world));
    await assert.rejects(loadWorld(folder, "en"), { name: "ZodError" });
  }
});
