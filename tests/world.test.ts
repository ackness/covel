import assert from "node:assert/strict";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProgram, describeWorld, loadWorld, worldsFolder } from "../cli/program.ts";

test("a world cannot read files outside its folder", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(folder, { recursive: true }));
  for (const file of ["../secret.txt", "/etc/hostname", ".."]) {
    const world = { title: { en: "T" }, main: "a.b", plugins: ["a.b"], settings: { "a.b": { world: { file: { en: file } } } } };
    await writeFile(join(folder, "world.json"), JSON.stringify(world));
    await assert.rejects(loadWorld(folder, "en"), { name: "ZodError" });
  }
});

/** What must not differ between translations: everything but the words. */
const shape = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.every((item) => typeof item === "string") ? undefined : value.map(shape);
  if (typeof value !== "object" || value === null) return typeof value === "string" ? undefined : value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, ["id", "image", "after", "cancels"].includes(key) ? item : key === "stages" ? item.length : shape(item)]),
  );
};

test("every world can be played, and is the same in its languages", async () => {
  const { kernel } = createProgram({ games: ":memory:" });
  for (const world of await readdir(worldsFolder)) {
    const folder = join(worldsFolder, world);
    const [en, zh] = await Promise.all(["en", "zh-CN"].map((language) => loadWorld(folder, language)));
    assert.deepEqual(shape(en!.start.settings), shape(zh!.start.settings));
    const { cover } = await describeWorld(folder, "en");
    const pictures = [...JSON.stringify(en!.start.settings).matchAll(/"image":"([^"]+)"/g)].map((match) => match[1]!);
    for (const picture of [`${world}/${cover}`, ...pictures]) await access(join(worldsFolder, picture));

    const game = await kernel.create({ id: world, ...en!.start });
    assert.deepEqual(await game.resume(), { ok: true, value: null });
    await game.views();
  }
});
