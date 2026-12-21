// @vitest-environment node
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, onTestFinished } from "vitest";
import {
  validateWorldPackage,
  loadPluginCatalogue,
  type WorldPackageDiagnostic,
} from "../../src/world-data/validate-world-package.js";

const repoRoot = path.resolve(
  fileURLToPath(new URL("../../../..", import.meta.url)),
);
const pluginsDirs = [path.join(repoRoot, "plugins")];

const MANIFEST = `id: sample-world
name: Sample World
summary: A world for validator tests.
defaultLocale: en-US
`;

/** A world directory inside its own parent, so the preflight finds only it. */
async function makeWorld(
  files: Record<string, string>,
  manifest = MANIFEST,
): Promise<string> {
  const parent = await mkdtemp(
    path.join(tmpdir(), "covel-world-fixture-world-"),
  );
  onTestFinished(() => rm(parent, { recursive: true, force: true }));
  const worldDir = path.join(parent, "sample-world");
  for (const [name, content] of Object.entries({
    "world.yaml": manifest,
    "WORLD.md": "Lore.",
    ...files,
  })) {
    await mkdir(path.dirname(path.join(worldDir, name)), { recursive: true });
    await writeFile(path.join(worldDir, name), content);
  }
  return worldDir;
}

let builtinCatalogue: Awaited<ReturnType<typeof loadPluginCatalogue>>;

async function getBuiltinCatalogue() {
  builtinCatalogue ??= await loadPluginCatalogue(pluginsDirs);
  return builtinCatalogue;
}

async function validate(
  worldDir: string,
  strict = false,
): Promise<readonly WorldPackageDiagnostic[]> {
  return (
    await validateWorldPackage({
      worldDir,
      catalogue: await getBuiltinCatalogue(),
      strict,
    })
  ).diagnostics;
}

describe("validateWorldPackage", () => {
  beforeAll(async () => {
    await getBuiltinCatalogue();
  });

  it("accepts a minimal world", async () => {
    expect(await validate(await makeWorld({}))).toEqual([]);
  });

  it("names a world without id by its directory", async () => {
    const worldDir = await makeWorld(
      {},
      "name: Sample World\nsummary: A world.\ndefaultLocale: en-US\n",
    );
    const result = await validateWorldPackage({
      worldDir,
      catalogue: await getBuiltinCatalogue(),
    });
    expect(result.worldId).toBe("sample-world");
    expect(result.diagnostics).toEqual([]);
  });

  it("reports unknown packs and invalid values of declared settings", async () => {
    const worldDir = await makeWorld(
      {},
      `${MANIFEST}plugins:\n  - pack:missing-pack\npluginSettings:\n  story-events:\n    planner: "yes"\n`,
    );
    const diagnostics = await validate(worldDir);
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: "warning",
          code: "unknown-pack",
          pointer: "plugins[0]",
        }),
        expect.objectContaining({
          level: "error",
          code: "invalid-setting",
          pointer: "pluginSettings.story-events.planner",
        }),
      ]),
    );
  });

  it("reports unavailable packs without disabling other host packs", async () => {
    expect(
      await validate(
        await makeWorld(
          {},
          `${MANIFEST}plugins: [pack:dialogue-mode, pack:missing]\n`,
        ),
      ),
    ).toEqual([
      expect.objectContaining({
        level: "warning",
        code: "unknown-pack",
        pointer: "plugins[1]",
      }),
    ]);
  });

  it("treats a near-miss plugin ID as a typo and suggests the real one", async () => {
    const worldDir = await makeWorld(
      {},
      `${MANIFEST}plugins: [plugin:inventory, plugin:dice-chek]\n`,
    );
    const diagnostics = await validate(worldDir);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        level: "error",
        code: "unknown-plugin",
        pointer: "plugins[1]",
        hint: 'Did you mean "dice-check"?',
      }),
    ]);
  });

  it("only warns about an unrelated unknown plugin unless strict", async () => {
    const worldDir = await makeWorld(
      {},
      `${MANIFEST}plugins: [plugin:some-community-plugin]\n`,
    );
    expect(await validate(worldDir)).toEqual([
      expect.objectContaining({ level: "warning", code: "unknown-plugin" }),
    ]);
    expect(await validate(worldDir, true)).toEqual([
      expect.objectContaining({ level: "error", code: "unknown-plugin" }),
    ]);
  });

  it("flags a preset for a setting the plugin does not declare", async () => {
    const worldDir = await makeWorld(
      {},
      `${MANIFEST}pluginSettings:\n  story-events:\n    planer: true\n`,
    );
    expect(await validate(worldDir)).toEqual([
      expect.objectContaining({
        level: "warning",
        code: "unknown-setting",
        pointer: "pluginSettings.story-events.planer",
        hint: 'Did you mean "planner"?',
      }),
    ]);
  });

  it.each(["last-train", "mistport", "haruka-academy", "lantern-barrow"])(
    "strictly validates %s",
    async (id) => {
      expect(await validate(path.join(repoRoot, "worlds", id), true)).toEqual(
        [],
      );
    },
  );
});
