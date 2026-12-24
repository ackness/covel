import assert from "node:assert/strict";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createProgram, describeWorld, gamePlugins, loadWorld, worldsFolder } from "../cli/program.ts";
import { themesFolder } from "../web/server.ts";

test("a world cannot read files outside its folder", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(folder, { recursive: true }));
  for (const file of ["../secret.txt", "/etc/hostname", ".."]) {
    const world = { title: { en: "T" }, main: "a.b", plugins: ["a.b"], settings: { "a.b": { world: { file: { en: file } } } } };
    await writeFile(join(folder, "world.json"), JSON.stringify(world));
    await assert.rejects(loadWorld(folder, "en"), { name: "ZodError" });
  }
  for (const bad of [{ theme: "../stage" }, { theme: "a/b" }, { style: "../style.css" }, { style: "/etc/passwd" }, { style: "style.js" }]) {
    await writeFile(join(folder, "world.json"), JSON.stringify({ title: { en: "T" }, main: "a.b", plugins: ["a.b"], ...bad }));
    await assert.rejects(describeWorld(folder, "en"), { name: "ZodError" });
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

test("files of a world cannot point at each other in circles", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "covel-"));
  t.after(() => rm(folder, { recursive: true }));
  const again = { file: { en: "again.json" } };
  await writeFile(join(folder, "again.json"), JSON.stringify(again));
  await writeFile(join(folder, "world.json"), JSON.stringify({ title: { en: "T" }, main: "a.b", plugins: ["a.b"], settings: { "a.b": { again } } }));
  await assert.rejects(loadWorld(folder, "en"), /cannot stand for another file/);
});

test("every world can be played, and is the same in its languages", async () => {
  const { kernel } = createProgram({ games: ":memory:" });
  for (const world of await readdir(worldsFolder)) {
    const folder = join(worldsFolder, world);
    const [en, zh] = await Promise.all(["en", "zh-CN"].map((language) => loadWorld(folder, language)));
    assert.deepEqual(shape(en!.start.settings), shape(zh!.start.settings));
    const waits = [en!, zh!].map(({ start }) => {
      const stages: unknown[] = [];
      const { points = [] } = (start.settings!["official.plot"] ?? {}) as { points?: { id: string; if?: object; after?: string[]; cancels?: string[] }[] };
      const sheet = (start.settings!["official.sheet"] ?? {}) as { values?: { id: string; stages?: string[] }[] };
      for (const point of points) {
        for (const other of [...(point.after ?? []), ...(point.cancels ?? [])]) assert.ok(points.some(({ id }) => id === other), `${point.id} names ${other}`);
        for (const [id, want] of Object.entries(point.if ?? {})) {
          const value = sheet.values?.find((value) => value.id === id);
          assert.ok(value, `${point.id} waits for ${id}`);
          assert.equal(Array.isArray(want), value.stages !== undefined);
          if (Array.isArray(want)) stages.push([point.id, id, want.map((stage) => value.stages!.indexOf(stage))]);
        }
      }
      assert.doesNotMatch(JSON.stringify(stages), /-1/, "every stage exists");
      return stages;
    });
    assert.deepEqual(waits[0], waits[1]);
    const { cover, theme, style } = await describeWorld(folder, "en");
    const pictures = [...JSON.stringify(en!.start.settings).matchAll(/"image":"([^"]+)"/g)].map((match) => match[1]!);
    for (const picture of [`${world}/${cover}`, ...pictures]) await access(join(worldsFolder, picture));
    if (theme) {
      await access(join(themesFolder, theme, "theme.json"));
      await access(join(themesFolder, theme, "theme.css"));
    }
    if (style) await access(join(folder, style));

    const game = await kernel.create({ id: world, ...en!.start });
    await kernel.create({ id: `${world}-zh`, ...zh!.start });
    assert.deepEqual(await game.resume(), { ok: true, value: null });
    for (let turn = 0; turn < 10; turn++) {
      const [option] = (await game.views()).flatMap(({ block }) => (block.type === "choices" ? block.options : []));
      if (option) assert.ok((await game.call(option.call, option.input)).ok);
    }
    const told = game.steps().flatMap(({ changes }) => changes.filter(({ plugin, key }) => plugin === "official.narrator" && key === "talk"));
    assert.match(JSON.stringify(told), /\[facts\].*"assistant"/, "the story has begun");
    assert.doesNotMatch(JSON.stringify(game.steps().map((step) => step.shows)), /\[facts\]/, "secrets are only for the narrator");
  }
});

test("every game plugin's settings schema converts to JSON Schema", () => {
  const declared: string[] = [];
  for (const plugin of gamePlugins) {
    if (!plugin.settings) continue;
    const schema = z.toJSONSchema(plugin.settings, { io: "input" });
    assert.equal(schema.type, "object", plugin.id);
    declared.push(plugin.id);
  }
  assert.deepEqual(
    declared.sort(),
    ["official.character", "official.items", "official.lore", "official.narrator", "official.plot", "official.sheet"],
  );
});

test("a world with bad settings is refused at creation and stores nothing", async () => {
  const { kernel } = createProgram({ games: ":memory:" });
  const { start } = await loadWorld(join(worldsFolder, "mist-harbour"), "en");
  const badSheet = { ...start.settings, "official.sheet": { values: [{ id: "hp", name: "HP", rule: "r", start: 99, min: 0, max: 10 }] } };
  await assert.rejects(
    kernel.create({ id: "bad", ...start, settings: badSheet }),
    { code: "invalid_input", message: /official\.sheet.*values\.0.*start must lie between min and max/ },
  );
  assert.deepEqual(await kernel.list(), []);
});
