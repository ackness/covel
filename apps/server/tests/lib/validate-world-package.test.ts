import { loadSingleWorld } from "../../src/world-seed-loader.js";
import * as conventions from "../../src/world-data/conventions.js";
// @vitest-environment node
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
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

  it("rejects a translation file named with a bare language and gives the edition's name", async () => {
    const bare = await validate(
      await makeWorld({
        "WORLD.zh-CN.md": "世界观。",
        "data/items.zh.yaml": "[]",
      }),
    );
    expect(bare.filter((item) => item.code === "locale-file-name")).toEqual([
      expect.objectContaining({
        level: "error",
        file: "data/items.zh.yaml",
        hint: expect.stringContaining("`data/items.zh-CN.yaml`"),
      }),
    ]);
    // The edition's spelling is accepted.
    const exact = await validate(
      await makeWorld({
        "WORLD.zh-CN.md": "世界观。",
        "data/items.zh-CN.yaml": "[]",
      }),
    );
    expect(exact.filter((item) => item.code === "locale-file-name")).toEqual(
      [],
    );
  });

  it("rejects a cover the app cannot show and accepts one it can", async () => {
    const png = "\u0089PNG";
    const ok = await validate(
      await makeWorld(
        { "media/art/front.png": png },
        `${MANIFEST}cover: media/art/front.png\naccentColor: "#c9a24b"\n`,
      ),
    );
    expect(ok.filter((item) => item.level === "error")).toEqual([]);

    const missing = await validate(
      await makeWorld({}, `${MANIFEST}cover: media/art/absent.png\n`),
    );
    expect(missing).toEqual([
      expect.objectContaining({ level: "error", code: "cover" }),
    ]);

    const badColour = await validate(
      await makeWorld({}, `${MANIFEST}accentColor: red\n`),
    );
    expect(badColour.some((item) => item.level === "error")).toBe(true);
  });

  it("reports an alias that an earlier character of the file has, at the later record", async () => {
    const worldDir = await makeWorld({
      "characters/characters.json": JSON.stringify([
        { id: "ysolde", name: "Keeper Ysolde", aliases: ["the Keeper"] },
        { id: "wren", name: "Sister Wren", aliases: ["Wren"] },
        { id: "maud", name: "Maud", aliases: ["Old Maud", "THE KEEPER"] },
      ]),
    });
    const errors = (await validate(worldDir)).filter(
      (item) => item.level === "error",
    );
    expect(errors).toEqual([
      expect.objectContaining({
        file: "characters/characters.json",
        pointer: "[2]",
        message: expect.stringContaining(
          'Alias "THE KEEPER" of Maud [maud] is already a name of Keeper Ysolde (aka the Keeper) [ysolde]',
        ),
        hint: "Give each name and alias to one character only.",
      }),
    ]);
  });

  it("checks each character and lorebook record before session creation", async () => {
    const worldDir = await makeWorld(
      {
        "characters/characters.json": JSON.stringify([
          { id: "unknown", name: "Unknown", type: "ghost" },
          {
            id: "bad-fields",
            name: "Bad fields",
            type: "npc",
            fields: { health: "full" },
          },
          { id: "valid", name: "Valid", type: "npc", fields: { health: 10 } },
        ]),
        "data/lorebook.yaml": [
          "- id: typo",
          "  text: Wrong content field.",
          "- id: no-keys",
          "  content: Never selected.",
          "  strategy: selective",
          "- id: valid",
          "  content: Valid lore.",
          "  insertionOrder: 410.5",
        ].join("\n"),
      },
      `${MANIFEST}characterSchema:\n  types: [npc]\n  attributes:\n    - id: health\n      name: Health\n      type: number\n      category: stats\n`,
    );
    const errors = (await validate(worldDir)).filter(
      (item) => item.level === "error",
    );
    expect(errors).toHaveLength(4);
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: "characters/characters.json",
          pointer: "[0]",
          message: expect.stringContaining("Unknown character type: ghost"),
          hint: expect.any(String),
        }),
        expect.objectContaining({
          file: "characters/characters.json",
          pointer: "[1]",
          message: expect.stringContaining("fields.health"),
          hint: expect.any(String),
        }),
        expect.objectContaining({
          file: "data/lorebook.yaml",
          pointer: "[0]",
          message: expect.stringContaining("content"),
          hint: expect.any(String),
        }),
        expect.objectContaining({
          file: "data/lorebook.yaml",
          pointer: "[1]",
          message: expect.stringContaining("has no key"),
          hint: expect.any(String),
        }),
      ]),
    );
  });

  it("warns about large permanent prompt contributions without rejecting the package", async () => {
    const worldDir = await makeWorld({
      "WORLD.md": "setting ".repeat(4400),
      "data/dimensions.yaml": `archive:\n  name: Archive\n  schema: {type: string}\n  initialValue: ${"fact ".repeat(6800)}\n`,
      "data/lorebook.yaml": `- id: permanent\n  content: ${"lore ".repeat(2000)}\n  strategy: constant\n`,
    });
    const diagnostics = await validate(worldDir);
    expect(diagnostics.filter((item) => item.code === "prompt-size")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: "warning", file: "WORLD.md" }),
        expect.objectContaining({
          level: "warning",
          file: "data/dimensions.yaml",
          pointer: "dimensions",
        }),
        expect.objectContaining({
          level: "warning",
          file: "data/lorebook.yaml",
        }),
      ]),
    );
    expect(diagnostics.filter((item) => item.level === "error")).toEqual([]);
  });

  it("warns about narrator-only markers that hide more than the author marked", async () => {
    const loreWarnings = async (lore: string) =>
      (await validate(await makeWorld({ "WORLD.md": lore }))).filter(
        (item) => item.code === "lore-narrator-only",
      );
    expect(
      await loreWarnings(
        "Shown.\n\n<!-- narrator-only -->\n\nSecret.\n\n<!-- /narrator-only -->\n\nShown.",
      ),
    ).toEqual([]);
    expect(
      await loreWarnings(
        "Shown.\n\n<!-- narrator-only -->\n\nSecret.\n\n<!-- end narrator-only -->\n\nMeant to be shown.",
      ),
    ).toEqual([
      expect.objectContaining({
        level: "warning",
        file: "WORLD.md",
        pointer: "line 7",
        message: expect.stringContaining("not one of the two marker lines"),
      }),
      expect.objectContaining({
        level: "warning",
        pointer: "line 3",
        message: expect.stringContaining("no closing line"),
      }),
    ]);
  });

  it("measures lore the same in Chinese and in English", async () => {
    const warnsAboutLore = async (lore: string) =>
      (await validate(await makeWorld({ "WORLD.md": lore }, MANIFEST))).some(
        (item) => item.code === "prompt-size" && item.file === "WORLD.md",
      );
    // About 6,000 tokens in either language: both fit the story prompt.
    expect(await warnsAboutLore("雾港的潮钟每日三鸣。\n".repeat(600))).toBe(
      false,
    );
    expect(
      await warnsAboutLore("The tide bell of Mistport rings.\n".repeat(730)),
    ).toBe(false);
    // About 10,000 tokens in either language: both are cut.
    expect(await warnsAboutLore("雾港的潮钟每日三鸣。\n".repeat(1000))).toBe(
      true,
    );
    expect(
      await warnsAboutLore("The tide bell of Mistport rings.\n".repeat(1220)),
    ).toBe(true);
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

  it("counts descriptor-backed dimensions in prompt size diagnostics", async () => {
    const worldDir = await makeWorld(
      {
        "data/world.data.yaml":
          "sources:\n  dimensions:\n    kind: yaml\n    path: data/dimensions.yaml\n    to: world:metadata.dimensions\n",
        "data/dimensions.yaml": JSON.stringify({
          archive: {
            name: "Archive",
            schema: { type: "string" },
            initialValue: "detail ".repeat(5200),
          },
        }),
      },
      `${MANIFEST}worldData: data/world.data.yaml\n`,
    );
    expect(await validate(worldDir)).toContainEqual(
      expect.objectContaining({ code: "prompt-size", pointer: "dimensions" }),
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

  it("warns about a value written that is already the default", async () => {
    const diagnostics = await validate(
      await makeWorld(
        {},
        `${MANIFEST}plugins: [plugin:narrator]\ncharacterSchema:\n  types: [companion, npc]\n  attributes: []\n`,
      ),
    );
    expect(diagnostics).toEqual([
      expect.objectContaining({
        level: "warning",
        code: "default-value",
        pointer: "characterSchema.types",
      }),
      expect.objectContaining({
        level: "warning",
        code: "default-value",
        pointer: "plugins[0]",
      }),
    ]);
  });

  it("omits obsolete selection for players and reports its root field", async () => {
    const worldDir = await makeWorld(
      {},
      `${MANIFEST}pluginPolicy:\n  preset: traditional-story\n`,
    );
    expect(await validate(worldDir)).toContainEqual(
      expect.objectContaining({
        code: "manifest-unknown-field",
        pointer: "pluginPolicy",
      }),
    );
    const world = await loadSingleWorld(worldDir);
    expect(world?.name).toBeDefined();
    expect(world?.metadata).not.toHaveProperty("pluginPolicy");
  });

  it("finds unclaimed structured content without warning about arbitrary assets", async () => {
    const files = {
      "data/nested/forgotten.json": "[]",
      "characters/custom.json": "[]",
      "media/custom/portrait.png": "image",
    };
    const diagnostics = await validate(await makeWorld(files));
    expect(
      diagnostics
        .filter((item) => item.code === "unclaimed-data-source")
        .map((item) => item.file)
        .sort(),
    ).toEqual(["data/nested/forgotten.json"]);
  });

  it("finds undeclared files beside an explicit descriptor without flagging its sources", async () => {
    const worldDir = await makeWorld(
      {
        "data/world.data.yaml":
          "sources:\n  lore:\n    kind: json\n    path: data/known.json\n    to: lorebook\n    key: id\n",
        "data/known.json": JSON.stringify([
          { id: "known", content: "Known lore." },
        ]),
        "data/known.zh-CN.json": JSON.stringify([
          { id: "known", content: "已知设定。" },
        ]),
        "data/nested/forgotten.json": "[]",
        "characters/custom.json": "[]",
      },
      `${MANIFEST}worldData: data/world.data.yaml\n`,
    );
    const unused = (await validate(worldDir)).filter(
      (item) => item.code === "unclaimed-data-source",
    );
    expect(unused.map((item) => item.file).sort()).toEqual([
      "data/nested/forgotten.json",
    ]);
  });

  it("warns about an unknown manifest root field with its field path", async () => {
    const worldDir = await makeWorld({}, `${MANIFEST}unknownField: true\n`);
    const diagnostics = await validate(worldDir);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      level: "warning",
      code: "manifest-unknown-field",
      file: "world.yaml",
      pointer: "unknownField",
    });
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

  it("requires lore for every edition and a fallback for the rest", async () => {
    const parent = await mkdtemp(
      path.join(tmpdir(), "covel-world-fixture-lore-"),
    );
    const worldDir = path.join(parent, "sample-world");
    await mkdir(worldDir, { recursive: true });
    await writeFile(path.join(worldDir, "world.yaml"), MANIFEST);
    // `world.zh-CN.yaml` makes a zh-CN edition.
    await writeFile(
      path.join(worldDir, "world.zh-CN.yaml"),
      "name: 示例世界\n",
    );
    await writeFile(path.join(worldDir, "WORLD.en-US.md"), "Lore.");
    // The manifest's own text has no Chinese either; that is another finding.
    const lore = async () =>
      (await validate(worldDir)).filter((item) =>
        item.code.startsWith("lore-"),
      );
    expect(await lore()).toEqual([
      expect.objectContaining({
        level: "error",
        code: "lore-missing",
        locales: ["zh-CN"],
      }),
    ]);

    await writeFile(path.join(worldDir, "WORLD.zh-CN.md"), "世界观。");
    expect(await lore()).toEqual([
      expect.objectContaining({
        level: "warning",
        code: "lore-fallback-missing",
      }),
    ]);
  });

  it("validates seed records against the receiving plugin's contract schema", async () => {
    const worldDir = await makeWorld(
      {
        "data/world.data.yaml": `sources:
  memory:
    kind: json
    path: data/memory-blocks.json
    schema: contract:memory.blocks@1
    to: contract:memory.blocks@1
    key: id
`,
        "data/memory-blocks.json": JSON.stringify({ id: "world", blocks: 7 }),
      },
      `${MANIFEST}worldData: data/world.data.yaml\n`,
    );
    const diagnostics = await validate(worldDir);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        level: "error",
        code: "world-data",
        file: "data/memory-blocks.json",
        sourceId: "memory",
      }),
    ]);
    expect(diagnostics[0]!.message).toContain("failed schema validation");
  });

  it("reports a data contract no scanned plugin accepts", async () => {
    const worldDir = await makeWorld(
      {
        "data/world.data.yaml": `sources:
  memory:
    kind: json
    path: data/memory-blocks.json
    to: contract:memory.blokcs@1
    key: id
`,
        "data/memory-blocks.json": JSON.stringify({ id: "world", blocks: [] }),
      },
      `${MANIFEST}worldData: data/world.data.yaml\n`,
    );
    expect(await validate(worldDir)).toEqual([
      expect.objectContaining({
        level: "error",
        code: "unresolved-contract",
        sourceId: "memory",
        hint: 'Did you mean "memory.blocks@1"?',
      }),
    ]);
  });

  it.each(["haruka-academy", "lantern-barrow", "mistport"])(
    "still rejects missing plugins in strict author validation of %s",
    async (worldId) => {
      const narratorOnly = await mkdtemp(
        path.join(tmpdir(), "covel-narrator-only-"),
      );
      await cp(
        path.join(repoRoot, "plugins/narrator"),
        path.join(narratorOnly, "narrator"),
        {
          recursive: true,
        },
      );
      const { diagnostics } = await validateWorldPackage({
        worldDir: path.join(repoRoot, "worlds", worldId),
        pluginsDirs: [narratorOnly],
        strict: true,
      });
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          level: "error",
          code: "unknown-plugin",
          message: expect.stringContaining('"pregame"'),
        }),
      );
      // Without its plugin, the roleplay notes in the character records are
      // read by nobody; the records themselves are the kernel's.
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          level: "warning",
          code: "world-data",
          file: "characters/characters.json",
          pointer: "[0].blueprint",
          message: expect.stringContaining("is read by no plugin"),
        }),
      );
    },
  );

  it("checks the plugin data in a character record against the plugin that names its field", async () => {
    const characters = JSON.stringify([
      {
        id: "mara",
        name: "Mara",
        type: "npc",
        blueprint: { persona: { voice: "Short sentences." } },
      },
      {
        id: "rook",
        name: "Rook",
        type: "npc",
        // The record gives the name: the notes may not repeat it.
        blueprint: { name: "Rook", persona: { voice: "Loud." } },
      },
    ]);
    const translation = JSON.stringify([
      {
        id: "mara",
        name: "マラ",
        blueprint: { persona: { voice: { text: "短く話す。" } } },
      },
    ]);
    const files = {
      "characters/characters.json": characters,
      "characters/characters.ja-JP.json": translation,
      "world.ja-JP.yaml": "name: サンプル\n",
      "WORLD.ja-JP.md": "Lore.",
    };
    const diagnostics = await validate(await makeWorld(files));
    expect(diagnostics.filter((item) => item.level === "error")).toContainEqual(
      expect.objectContaining({
        file: "characters/characters.json",
        pointer: "[1].blueprint",
        message: expect.stringContaining(
          'for plugin "character-blueprint" namespace "blueprints", failed schema validation',
        ),
      }),
    );
    expect(
      diagnostics.filter(
        (item) => item.level === "error" && item.pointer === "[0].blueprint",
      ),
    ).toEqual([]);
    // A translation keeps the structure of the notes it translates.
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "locale-overlay",
        file: "characters/characters.ja-JP.json",
        pointer: "[id=mara].blueprint.persona.voice",
      }),
    );
    // A unique accepting receiver is selected from actual character content.
    const unrequested = (items: readonly WorldPackageDiagnostic[]) =>
      items.filter((item) => item.code === "unrequested-receiver");
    expect(unrequested(diagnostics)).toEqual([]);
    expect(
      unrequested(
        await validate(
          await makeWorld(
            files,
            `${MANIFEST}plugins: [plugin:character-blueprint]\n`,
          ),
        ),
      ),
    ).toEqual([]);
  }, 30_000);

  it("reports a translation that the main file has no place for", async () => {
    const worldDir = path.join(
      await mkdtemp(path.join(tmpdir(), "covel-world-fixture-overlay-")),
      "mistport",
    );
    await cp(path.join(repoRoot, "worlds/mistport"), worldDir, {
      recursive: true,
    });
    // An id that the main character file does not have, and a key that
    // `world.yaml` does not have.
    const castPath = path.join(worldDir, "characters/characters.en-US.json");
    const cast = JSON.parse(await readFile(castPath, "utf-8")) as Record<
      string,
      unknown
    >[];
    await writeFile(
      castPath,
      JSON.stringify([...cast, { id: "npc-nobody", name: "Nobody" }]),
    );
    await writeFile(
      path.join(worldDir, "world.en-US.yaml"),
      'name: "Mistport: The Riftide Chronicle"\nsubtitle: A tale\n',
    );

    const overlays = (await validate(worldDir, true)).filter(
      (item) => item.code === "locale-overlay",
    );
    expect(overlays).toEqual([
      expect.objectContaining({
        level: "warning",
        file: "world.en-US.yaml",
        pointer: "subtitle",
      }),
      expect.objectContaining({
        level: "warning",
        file: "characters/characters.en-US.json",
        sourceId: "characters",
        pointer: "[id=npc-nobody]",
      }),
    ]);
  }, 30_000);

  it.each([
    { key: "id", trigger: { strategy: "selective" } },
    { key: "slug", trigger: { kind: "triggered" } },
  ])(
    "warns about inherited trigger words after matching translated entries by $key",
    async ({ key, trigger }) => {
      const main = [
        {
          [key]: "untouched",
          ...trigger,
          keys: ["untouched"],
          content: "Untranslated lore.",
        },
        {
          [key]: "echo",
          ...trigger,
          keys: ["echo", "signal"],
          content: "Echo traffic.",
        },
        {
          [key]: "translated",
          ...trigger,
          keys: ["radio"],
          content: "Radio traffic.",
        },
        { [key]: "constant", keys: ["constant"], content: "Constant lore." },
      ];
      const overlay = [
        { [key]: "translated", keys: ["無線"], content: "無線の通信。" },
        { [key]: "echo", content: "反響の通信。" },
        { [key]: "constant", content: "常時の設定。" },
      ];
      const localeFile = "data/trigger-lore.ja-JP.json";
      const worldDir = await makeWorld(
        {
          "data/world.data.yaml": `sources:\n  trigger-lore:\n    kind: json\n    path: data/trigger-lore.json\n    to: lorebook\n    key: ${key}\n`,
          "data/trigger-lore.json": JSON.stringify(main),
          [localeFile]: JSON.stringify(overlay),
        },
        `${MANIFEST}worldData: data/world.data.yaml\n`,
      );

      // This remains a warning in strict mode, and the sparse/reordered locale
      // list must not be compared to the main list by its raw array positions.
      const diagnostics = await validate(worldDir, true);
      expect(diagnostics.filter((item) => item.level === "error")).toEqual([]);
      expect(
        diagnostics.filter((item) => item.code === "locale-trigger-keys"),
      ).toEqual([
        expect.objectContaining({
          level: "warning",
          file: localeFile,
          sourceId: "trigger-lore",
          pointer: `[${key}=echo].keys`,
          locales: ["ja-JP"],
          hint: expect.stringContaining("Add a translated `keys` list"),
        }),
      ]);

      await writeFile(
        path.join(worldDir, localeFile),
        JSON.stringify(
          overlay.map((entry) =>
            entry[key] === "echo"
              ? { ...entry, keys: ["反響", "信号"] }
              : entry,
          ),
        ),
      );
      expect(
        (await validate(worldDir, true)).filter(
          (item) => item.code === "locale-trigger-keys",
        ),
      ).toEqual([]);
    },
  );

  it("warns about text of another script left in a locale file", async () => {
    const worldDir = path.join(
      await mkdtemp(path.join(tmpdir(), "covel-world-fixture-script-")),
      "lantern-barrow",
    );
    await cp(path.join(repoRoot, "worlds/lantern-barrow"), worldDir, {
      recursive: true,
    });
    // A trigger word copied from the Chinese main file: an English session
    // never matches it, and the model is shown it as the rule's key.
    const rulesPath = path.join(worldDir, "data/rules/barrow-rules.en-US.yaml");
    await writeFile(
      rulesPath,
      (await readFile(rulesPath, "utf-8")).replace(
        "    - Lantern Heart\n",
        "    - 灯心\n    - Lantern Heart\n",
      ),
    );

    expect(
      (await validate(worldDir, true)).filter(
        (item) => item.code === "locale-script",
      ),
    ).toEqual([
      expect.objectContaining({
        level: "warning",
        file: "data/rules/barrow-rules.en-US.yaml",
        pointer: "[3].keys[0]",
      }),
    ]);
    // The shipped worlds have none.
    expect(
      (
        await validate(path.join(repoRoot, "worlds/lantern-barrow"), true)
      ).filter((item) => item.code === "locale-script"),
    ).toEqual([]);
  }, 30_000);

  it("warns when an edition does not translate every text", async () => {
    const worldDir = path.join(
      await mkdtemp(path.join(tmpdir(), "covel-world-fixture-edition-")),
      "lantern-barrow",
    );
    await cp(path.join(repoRoot, "worlds/lantern-barrow"), worldDir, {
      recursive: true,
    });
    // The world has an en-US edition; its quests lose their English file.
    await rm(path.join(worldDir, "data/quests.en-US.yaml"));

    const editions = (await validate(worldDir, true)).filter(
      (item) => item.code === "edition-incomplete",
    );
    expect(editions).toEqual([
      expect.objectContaining({
        level: "warning",
        file: "data/quests.yaml",
        locales: ["en-US"],
        message: expect.stringContaining("a en-US session reads them in zh-CN"),
      }),
    ]);
  }, 60_000);

  it("rejects a main file that still writes translations inline", async () => {
    const worldDir = path.join(
      await mkdtemp(path.join(tmpdir(), "covel-world-fixture-inline-")),
      "mistport",
    );
    await cp(path.join(repoRoot, "worlds/mistport"), worldDir, {
      recursive: true,
    });
    const manifestPath = path.join(worldDir, "world.yaml");
    await writeFile(
      manifestPath,
      (await readFile(manifestPath, "utf-8")).replace(
        /^name: .*$/m,
        'name:\n  zh-CN: 雾港・裂潮纪\n  en-US: "Mistport: The Riftide Chronicle"',
      ),
    );

    expect(
      (await validate(worldDir, true)).filter(
        (item) => item.code === "inline-locale-map",
      ),
    ).toEqual([
      expect.objectContaining({
        level: "error",
        file: "world.yaml",
        pointer: "name",
      }),
    ]);
  }, 30_000);

  it("checks the attributes a plugin's data names against the world's characterSchema", async () => {
    const schema = `${MANIFEST}characterSchema:
  attributes:
    - { id: might, name: Might, type: number, min: 0, max: 5, category: abilities }
    - { id: wits, name: Wits, type: number, min: 0, max: 5, category: abilities }
    - { id: calling, name: Calling, type: string, category: bio }
`;
    const rules = (attributes: unknown[]) => ({
      "data/tabletop-rules.json": JSON.stringify({
        id: "creation",
        budget: 2,
        attributes,
      }),
    });
    const references = async (attributes: unknown[], manifest = schema) =>
      (await validate(await makeWorld(rules(attributes), manifest))).filter(
        (item) => item.code === "attribute-reference",
      );

    expect(
      await references([
        { id: "might", label: "Might", base: 1, max: 4 },
        { id: "wits", label: "Wits", base: 0, max: 5 },
      ]),
    ).toEqual([]);

    expect(
      await references([
        { id: "might", label: "Might", base: 1, max: 4 },
        { id: "wit", label: "Wits", base: 1, max: 4 },
        { id: "calling", label: "Calling", base: 1, max: 4 },
        { id: "wits", label: "Wits", base: -1, max: 6 },
      ]),
    ).toEqual([
      expect.objectContaining({
        level: "error",
        file: "data/tabletop-rules.json",
        pointer: "attributes[1].id",
        message: expect.stringContaining('"wit" is not an attribute'),
        hint: expect.stringContaining("might, wits."),
      }),
      expect.objectContaining({
        level: "error",
        pointer: "attributes[2].id",
        message: expect.stringContaining('"calling" has type string'),
      }),
      expect.objectContaining({
        level: "error",
        pointer: "attributes[3].base",
        message: expect.stringContaining("below the `min` (0)"),
      }),
      expect.objectContaining({
        level: "error",
        pointer: "attributes[3].max",
        message: expect.stringContaining("above the `max` (5)"),
      }),
    ]);

    // Without a characterSchema the attributes are generated in the session.
    expect(
      await references(
        [{ id: "anything", label: "Anything", base: 1, max: 4 }],
        MANIFEST,
      ),
    ).toEqual([]);
  });

  it("checks the dimensions a plugin's data names against the world's dimensions", async () => {
    const withDimensions = `alarm:
  name: Alarm
  schema:
    type: object
    properties:
      level: { type: integer, minimum: 0 }
    required: [level]
    additionalProperties: false
  initialValue: { level: 0 }
rooms:
  name: Rooms
  schema:
    type: object
    additionalProperties:
      type: object
      properties:
        status: { type: string }
      additionalProperties: false
  initialValue: {}
`;
    const events = (when: unknown[]) =>
      when.map((condition, index) => ({
        id: `event-${index}`,
        when: condition,
        payload: "Something happens.",
      }));
    const references = async (when: unknown[], dimensions = withDimensions) =>
      (
        await validate(
          await makeWorld(
            {
              "data/hidden/story-events.yaml": JSON.stringify(events(when)),
              "data/dimensions.yaml": dimensions,
            },
            MANIFEST,
          ),
        )
      ).filter((item) => item.code === "dimension-reference");

    expect(
      await references([
        { dimension: "alarm", path: "level", gte: 3 },
        { all: [{ dimension: "rooms", path: "vault.status", equals: "open" }] },
        { dimension: "rooms", path: ["vault"], exists: true },
        { turnGte: 2 },
      ]),
    ).toEqual([]);

    expect(
      await references([
        // A misspelled ID however deep the condition nests it.
        {
          all: [
            { any: [{ not: { dimension: "alrm", path: "level", gte: 1 } }] },
          ],
        },
        { dimension: "alarm", path: "levl", gte: 1 },
        { dimension: "rooms", path: "vault.statsu", equals: "open" },
        { dimension: "alarm", path: "level.value", gte: 1 },
      ]),
    ).toEqual([
      expect.objectContaining({
        level: "error",
        file: "data/hidden/story-events.yaml",
        pointer: "[0].when.all[0].any[0].not.dimension",
        message: expect.stringContaining(
          '"alrm" is not a dimension this world declares',
        ),
        hint: expect.stringContaining("alarm, rooms."),
      }),
      expect.objectContaining({
        pointer: "[1].when.path",
        message: expect.stringContaining(
          "the value has no `levl`; it has level",
        ),
      }),
      expect.objectContaining({
        pointer: "[2].when.path",
        message: expect.stringContaining("vault has no `statsu`"),
      }),
      expect.objectContaining({
        pointer: "[3].when.path",
        message: expect.stringContaining(
          "level is of type integer and has no fields",
        ),
      }),
    ]);

    // A world that declares no dimensions may have them generated when a
    // session starts: nothing to check against.
    expect(
      await references(
        [{ dimension: "anything", path: "x", gte: 1 }],
        MANIFEST,
      ),
    ).toEqual([]);
  });

  it.each([
    ["an array/object union", { type: ["array", "object"] }],
    ["an unconstrained type", {}],
  ])("allows dimension array paths through %s", async (_, type) => {
    const schema = {
      ...type,
      items: { type: "string" },
      properties: { named: { type: "string" } },
      additionalProperties: false,
    };
    const findings = await validate(
      await makeWorld({
        "data/dimensions.yaml": `mixed:
  name: Mixed
  schema: ${JSON.stringify(schema)}
  initialValue: [open]
`,
        "data/hidden/story-events.yaml": JSON.stringify([
          {
            id: "array-event",
            when: { dimension: "mixed", path: [0], equals: "open" },
            payload: "The room opens.",
          },
        ]),
      }),
    );
    expect(findings.filter((item) => item.level === "error")).toEqual([]);
  });

  it("checks candidate values in a bundled world's nested conditions", async () => {
    const parent = await mkdtemp(
      path.join(tmpdir(), "covel-condition-values-"),
    );
    const worldDir = path.join(parent, "last-train");
    await cp(path.join(repoRoot, "worlds/last-train"), worldDir, {
      recursive: true,
    });
    const file = path.join(worldDir, "data/hidden/story-events.yaml");
    const original = await readFile(file, "utf8");
    expect(
      (await validate(worldDir)).filter(
        (item) => item.code === "dimension-reference",
      ),
    ).toEqual([]);
    await writeFile(
      file,
      original.replace(
        "in: [ankle, knee]",
        "in: [impossible-depth, impossible-depth]",
      ),
    );
    expect(
      (await validate(worldDir)).filter(
        (item) => item.code === "dimension-reference",
      ),
    ).toEqual([
      expect.objectContaining({
        level: "error",
        file: "data/hidden/story-events.yaml",
        pointer: "[0].when.all[0].in[0]",
        message: expect.stringContaining("enum"),
      }),
      expect.objectContaining({
        pointer: "[0].when.all[0].in[1]",
        message: expect.stringContaining("enum"),
      }),
    ]);
  });

  it("warns about a record field that no model reads because it looks like a write time", async () => {
    const schema = `${MANIFEST}characterSchema:
  attributes:
    - { id: diedAt, name: Died, type: string, category: bio }
    - { id: diedOn, name: Died, type: string, category: bio }
    - { id: lookedAt, name: Looked at, type: string, category: bio }
`;
    const character = (id: string, fields: Record<string, string>) => ({
      id,
      name: id,
      type: "npc",
      fields,
    });
    const hidden = async (characters: unknown[]) =>
      (
        await validate(
          await makeWorld(
            { "characters/characters.json": JSON.stringify(characters) },
            schema,
          ),
        )
      ).filter((item) => item.code === "model-hidden-field");

    expect(
      await hidden([
        character("maud", { diedOn: "1943-06-01T08:00:00Z" }),
        character("wren", { diedAt: "the morning of 1 June 1943" }),
        character("ysolde", { lookedAt: "the bronze door" }),
      ]),
    ).toEqual([]);

    expect(
      await hidden([
        character("maud", { diedOn: "1943-06-01T08:00:00Z" }),
        character("wren", { diedAt: "1943-06-01T08:00:00Z" }),
      ]),
    ).toEqual([
      expect.objectContaining({
        level: "warning",
        file: "characters/characters.json",
        pointer: "[1].fields.diedAt",
        message: expect.stringContaining('record [1] (id "wren"): `diedAt`'),
        hint: expect.stringContaining("rename the field"),
      }),
    ]);

    // An ID that is a UUID is left out too; a readable one stays.
    expect(
      await hidden([
        character("maud", {}),
        character("0b9f6c0e-3d1a-4a7e-9c55-1f2e3d4c5b6a", {}),
      ]),
    ).toEqual([
      expect.objectContaining({
        level: "warning",
        file: "characters/characters.json",
        pointer: "[1].id",
        message: expect.stringContaining("`id` holds a UUID"),
        hint: expect.stringContaining("npc-lin-yao"),
      }),
    ]);
  });
});

describe("world validation catalogue ownership", () => {
  it("preserves the live conventions when given a catalogue and matches CLI diagnostics", async () => {
    const worldDir = await makeWorld({
      "data/lorebook.yaml":
        "- id: broken\n  content: Hidden\n  strategy: selective\n",
    });
    const spy = vi.spyOn(conventions, "setWorldDataConventions");
    try {
      const catalogue = await loadPluginCatalogue(pluginsDirs);
      const cli = await validateWorldPackage({ worldDir, pluginsDirs });
      expect(spy).not.toHaveBeenCalled();
      spy.mockClear();
      const app = await validateWorldPackage({ worldDir, catalogue });
      expect(spy).not.toHaveBeenCalled();
      expect(app).toEqual(cli);
    } finally {
      spy.mockRestore();
      await rm(path.dirname(worldDir), { recursive: true, force: true });
    }
  });
  it("requires a catalogue or plugin directories", async () => {
    await expect(validateWorldPackage({ worldDir: "/unused" })).rejects.toThrow(
      "catalogue or pluginsDirs",
    );
  });

  it("validates a dot-prefixed world directory without reading same-id siblings", async () => {
    const parent = await mkdtemp(
      path.join(tmpdir(), "covel-world-root-isolation-"),
    );
    try {
      const sibling = path.join(parent, "a-sibling");
      const target = path.join(parent, ".hidden-world");
      await mkdir(sibling, { recursive: true });
      await mkdir(target, { recursive: true });
      // Sibling has the same world id but an invalid lorebook entry that must
      // never bleed into validating `target`.
      await writeFile(path.join(sibling, "world.yaml"), MANIFEST);
      await writeFile(path.join(sibling, "WORLD.md"), "Sibling lore.");
      await mkdir(path.join(sibling, "data"), { recursive: true });
      await writeFile(
        path.join(sibling, "data/lorebook.yaml"),
        "- id: bad-sibling\n  content: Missing keys\n  strategy: selective\n",
      );

      await writeFile(path.join(target, "world.yaml"), MANIFEST);
      await writeFile(path.join(target, "WORLD.md"), "Target lore.");

      const result = await validateWorldPackage({
        worldDir: target,
        pluginsDirs,
      });
      expect(result.worldId).toBe("sample-world");
      expect(result.diagnostics).toEqual([]);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("rejects dangling faction relation targetIds in data/dimensions.yaml and accepts valid ones", async () => {
    const makeDims = (targetId: string) => `factions:
  name: Factions
  schema:
    type: array
    items:
      type: object
      properties:
        id: { type: string }
        name: { type: string }
        relations:
          type: array
          items:
            type: object
            properties:
              targetId: { type: string }
              stance: { type: string }
            required: [targetId, stance]
      required: [id, name]
  initialValue:
    - id: guild
      name: Guild
      relations:
        - targetId: ${targetId}
          stance: rival
    - id: watch
      name: Watch
      relations: []
`;
    const bad = await validate(
      await makeWorld({ "data/dimensions.yaml": makeDims("ghost-order") }),
    );
    expect(bad).toContainEqual(
      expect.objectContaining({
        level: "error",
        code: "dimension-reference",
        file: "data/dimensions.yaml",
        pointer: "factions.initialValue[0].relations[0].targetId",
        message: expect.stringContaining("ghost-order"),
        hint: expect.stringContaining("watch"),
      }),
    );

    const good = await validate(
      await makeWorld({ "data/dimensions.yaml": makeDims("watch") }),
    );
    expect(good.filter((item) => item.level === "error")).toEqual([]);
  });
});
