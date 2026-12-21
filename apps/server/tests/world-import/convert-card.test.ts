import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import { worldManifestSchema, ST_IMPORT_CODES } from "@covel/shared";
import { convertStImport } from "../../src/world-import/st/convert.js";
import { stripPngTextChunks } from "../../src/world-import/st/png-chunks.js";
import {
  convert,
  makePng,
  pngChunk,
  v1Card,
  v2Card,
  v3Card,
  worldInfo,
} from "../helpers/st-card-fixtures.js";
function file(
  result: Awaited<ReturnType<typeof convert>>,
  name: string,
): string {
  return (
    result.entries
      .find((entry) => entry.relativePath === name)
      ?.content.toString() ?? ""
  );
}
function records<T = Record<string, unknown>>(
  result: Awaited<ReturnType<typeof convert>>,
  name: string,
): { contract: string; key: string; order?: number; value: T }[] {
  const raw = file(result, name);
  return raw
    ? (parse(raw) as {
        contract: string;
        key: string;
        order?: number;
        value: T;
      }[])
    : [];
}
it("maps V2 text, metadata, notes and examples into a valid world bundle", async () => {
  const result = await convert([
    v2Card({
      system_prompt: "Stay kind to {{user}}, {{char}}. {{original}}",
      post_history_instructions: "Remember the beacon.",
      alternate_greetings: ["SECRET ALTERNATE"],
      extensions: { regex_scripts: ["EVIL SCRIPT"], world: "Other" },
      group_only_greetings: ["GROUP SECRET"],
    }),
  ]);
  const manifest = worldManifestSchema.parse(parse(file(result, "world.yaml")));
  expect(manifest).toMatchObject({
    schemaVersion: 2,
    id: "mira",
    name: "Mira",
    version: "1.0.0",
    defaultLocale: "en-US",
    author: { name: "Covel contributors" },
    tags: ["island", "quiet-adventure"],
    plugins: ["pack:dialogue-mode"],
  });
  expect(manifest.license).toBeUndefined();
  expect(manifest.characterSchema).toBeUndefined();
  const characters = records(result, "content/characters.yaml");
  expect(characters[0]).toMatchObject({
    contract: "world.characters@1",
    key: "npc-mira",
    order: 0,
    value: {
      id: "npc-mira",
      name: "Mira",
      type: "npc",
      description: "Mira tends the island beacon.",
    },
  });
  expect(characters[0]?.value).not.toHaveProperty("blueprint");
  const blueprints = records(result, "content/blueprints.yaml");
  expect(blueprints[0]).toMatchObject({
    contract: "character.blueprints@1",
    key: "npc-mira",
    order: 0,
    value: {
      persona: { summary: "Patient and curious." },
      scenarioDefaults: { opening: "Welcome, the player." },
      dialogueExamples: [
        {
          user: "Is the beacon safe?",
          character: "As long as the blue light holds.",
        },
      ],
    },
  });
  const md = file(result, "WORLD.md");
  for (const heading of ["## Scenario", "## Opening"])
    expect(md).toContain(heading);
  expect(md.indexOf("## Scenario")).toBeLessThan(md.indexOf("## Opening"));
  expect(md).toContain("the player arrives at Mira's beacon.");
  expect(md).toContain("Welcome, the player.");
  expect(md).not.toContain("## Narration notes");
  expect(md).not.toContain("Stay kind to the player, Mira.");
  const narratorMd = file(result, "narrator.md");
  expect(narratorMd).toContain("## Narration notes");
  expect(narratorMd).toContain("Stay kind to the player, Mira.");
  expect(narratorMd).not.toContain("{{original}}");
  expect(narratorMd).toContain("Reminder:\nRemember the beacon.");
  expect(narratorMd).not.toContain("original sample");
  const all = result.entries
    .map((entry) => entry.content.toString())
    .join("\n");
  for (const secret of ["SECRET ALTERNATE", "EVIL SCRIPT", "GROUP SECRET"])
    expect(all).not.toContain(secret);
  expect(result.report.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "alternate-greetings-unsupported",
        count: 1,
      }),
      expect.objectContaining({
        code: "extensions-ignored",
        message: expect.stringContaining("regex_scripts"),
      }),
    ]),
  );
  for (const item of result.report.items)
    expect(ST_IMPORT_CODES).toContain(item.code);
});
it("accepts V3 extras, V1, and top-level fallback", async () => {
  const result = await convert([
    v3Card(),
    v1Card(),
    {
      spec: "chara_card_v2",
      data: { name: "Other" },
      description: "Top-level fallback",
    },
  ]);
  expect(result.report.sources.map((source) => source.kind)).toEqual([
    "card-v3",
    "card-v1",
    "card-v2",
  ]);
  expect(result.report.items.some((item) => item.code === "v1-card")).toBe(
    true,
  );
  expect(
    result.report.items
      .filter((item) => item.code === "field-ignored")
      .map((item) => item.field),
  ).toEqual(
    expect.arrayContaining([
      "assets",
      "source",
      "creator_notes_multilingual",
      "character_version",
    ]),
  );
  expect(file(result, "content/characters.yaml")).toContain(
    "Top-level fallback",
  );
  const characters = records<{ aliases?: string[] }>(
    result,
    "content/characters.yaml",
  );
  expect(characters[0]?.value.aliases).toEqual(["Keeper"]);
});
it("parses two dialogue blocks and warns for unparsed examples", async () => {
  const result = await convert([
    v2Card({
      mes_example:
        "<START>\n<USER>: One\n<BOT>: Reply\ncontinued\n<start>\n{{user}}: Two\n{{char}}: Second",
    }),
    v2Card({ mes_example: "unparsed" }),
  ]);
  const blueprints = records<{
    dialogueExamples?: { user?: string; character: string }[];
  }>(result, "content/blueprints.yaml");
  expect(blueprints[0]?.value.dialogueExamples).toEqual([
    { user: "One", character: "Reply\ncontinued" },
    { user: "Two", character: "Second" },
  ]);
  expect(result.report.items).toContainEqual(
    expect.objectContaining({ code: "mes-example-unparsed" }),
  );
});
it("truncates at a paragraph boundary and generates unique ids", async () => {
  const result = await convert(
    [
      v2Card({ description: "x".repeat(11900) + "\n\n" + "y".repeat(500) }),
      v2Card(),
      v2Card({ name: "明灯" }),
    ],
    "zh-CN",
  );
  const characters = records<{ id: string; description: string }>(
    result,
    "content/characters.yaml",
  );
  const blueprints = records<{ scenarioDefaults?: { opening?: string } }>(
    result,
    "content/blueprints.yaml",
  );
  expect(characters[0]?.value.description).toHaveLength(11900);
  expect(characters.map((c) => c.key)).toEqual([
    "npc-mira",
    "npc-mira-2",
    expect.stringMatching(/^npc-[a-f0-9]{8}$/),
  ]);
  expect(blueprints[0]?.value.scenarioDefaults?.opening).toContain("玩家");
  expect(result.report.items).toContainEqual(
    expect.objectContaining({ code: "text-truncated", field: "description" }),
  );
});
it.each([
  [v2Card({ name: "<script>x</script>" }), "card-no-name"],
  [{ spec: "chara_card_v9" }, "card-spec-unsupported"],
  [v2Card({ tags: [1] }), "card-invalid"],
])("rejects invalid card", async (card, code) => {
  await expect(convert([card])).rejects.toMatchObject({ code });
});
it("caps file/card counts and detects content instead of suffix", async () => {
  await expect(
    convert(Array.from({ length: 7 }, () => v2Card())),
  ).rejects.toMatchObject({ code: "cards-limit" });
  await expect(
    convert(Array.from({ length: 9 }, () => v2Card())),
  ).rejects.toMatchObject({ code: "files-limit" });
  const result = await convertStImport({
    files: [
      {
        name: "../../not-a-card.txt",
        bytes: Buffer.from(JSON.stringify(v2Card())),
      },
    ],
    locale: "en-us",
    isIdTaken: async () => false,
  });
  expect(result.report.sources[0]?.file).toBe("not-a-card.txt");
  expect(result.report.world.locale).toBe("en-US");
});
it("reports each card even when uploaded base names match", async () => {
  const result = await convertStImport({
    files: [
      v2Card({ extensions: { one: "discard" } }),
      v2Card({ extensions: { two: "discard" } }),
    ].map((card) => ({
      name: "card.json",
      bytes: Buffer.from(JSON.stringify(card)),
    })),
    locale: "en-US",
    isIdTaken: async () => false,
  });
  const warnings = result.report.items.filter(
    (item) => item.code === "extensions-ignored",
  );
  expect(warnings).toHaveLength(2);
  expect(warnings.map((item) => item.message)).toEqual([
    "Extensions were omitted: one",
    "Extensions were omitted: two",
  ]);
});
it("caps extension and macro names, without exposing discarded values", async () => {
  const extensions = Object.fromEntries(
    Array.from({ length: 30 }, (_, index) => [`key${index}`, "SECRET SCRIPT"]),
  );
  extensions["<bad key>"] = "SECRET SCRIPT";
  const result = await convert([
    v2Card({
      extensions,
      scenario: "{{getvar::SECRET VARIABLE}}{{setvar::SECRET VARIABLE}}",
    }),
  ]);
  const warning = result.report.items.find(
    (item) => item.code === "extensions-ignored",
  );
  expect(warning?.count).toBe(31);
  expect(warning?.message).toContain("key19");
  expect(warning?.message).not.toContain("key20");
  expect(JSON.stringify(result.report)).not.toContain("SECRET");
  expect(result.report.items).toContainEqual(
    expect.objectContaining({ code: "macros-removed", count: 2 }),
  );
});
it("omits creator notes and handles Unicode truncation in the description summary", async () => {
  const result = await convert([
    v2Card({
      creator_notes: "PRIVATE FIRST PARAGRAPH\n\nPRIVATE SECOND PARAGRAPH",
      description: "x".repeat(199) + "😀",
      tags: ["x".repeat(40)],
    }),
  ]);
  expect(result.report.world.summary).toBe("x".repeat(199));
  expect(parse(file(result, "world.yaml")).summary).toBe("x".repeat(199));
  expect(
    result.entries.every(
      (entry) => !entry.content.toString().includes("PRIVATE"),
    ),
  ).toBe(true);
  expect(result.report.items).toContainEqual(
    expect.objectContaining({ code: "field-ignored", field: "creator_notes" }),
  );
  expect(result.report.items).toContainEqual(
    expect.objectContaining({ code: "text-truncated", field: "tags" }),
  );
});
it("reports each additional PNG image and keeps only the first as the cover", async () => {
  const first = makePng(v2Card(), "chara", [
    pngChunk("pHYs", Buffer.from("00000b1300000b1301", "hex")),
  ]);
  const second = makePng(v3Card({ name: "Lena" }), "ccv3");
  const result = await convertStImport({
    files: [
      { name: "first.png", bytes: first },
      { name: "second.png", bytes: second },
    ],
    locale: "en-US",
    isIdTaken: async () => false,
  });
  expect(result.report.counts).toMatchObject({ characters: 2, hasCover: true });
  expect(result.report.items.filter((item) => item.field === "image")).toEqual([
    expect.objectContaining({
      level: "info",
      code: "field-ignored",
      source: "second.png",
      count: 1,
      message: expect.stringContaining("Additional PNG image was omitted"),
    }),
  ]);
  const images = result.entries.filter((entry) =>
    entry.relativePath.startsWith("assets/"),
  );
  expect(images).toHaveLength(1);
  expect(images[0]?.relativePath).toBe("assets/gallery/cover.png");
  expect(images[0]?.content).toEqual(Buffer.from(stripPngTextChunks(first)));
});
it("detects JSON after long whitespace and a BOM", async () => {
  const result = await convertStImport({
    files: [
      {
        name: "odd.txt",
        bytes: Buffer.from(
          "\uFEFF" + " ".repeat(2000) + JSON.stringify(v2Card()),
        ),
      },
    ],
    locale: "en-US",
    isIdTaken: async () => false,
  });
  expect(result.report.world.id).toBe("mira");
});
it("sanitizes a shared card name once and never expands replacement text again", async () => {
  const result = await convert([
    worldInfo([
      {
        key: ["{{char}}", "<BOT>"],
        comment: "{{char}}",
        content: "{{char}} / <BOT> {{getvar::PRIVATE}}<b>safe</b>",
      },
    ]),
    v2Card({
      name: "<b>Mira</b> & [Keeper](javascript:alert(1)) {<i>{user}</i>} {{setvar::PRIVATE}}",
    }),
  ]);
  const name = "Mira & Keeper {{user}}";
  expect(result.report.sources[1]?.name).toBe(name);
  expect(records(result, "content/lorebook.yaml")[0]?.value).toMatchObject({
    title: name,
    keys: [name],
    content: `${name} / ${name} safe`,
  });
  expect(
    result.report.items.filter((item) => item.code === "html-removed"),
  ).toEqual([
    expect.objectContaining({ source: "card0.json", count: 2 }),
    expect.objectContaining({ source: "card1.json", count: 5 }),
  ]);
  expect(
    result.report.items.filter((item) => item.code === "macros-removed"),
  ).toEqual([
    expect.objectContaining({ source: "card0.json", count: 1 }),
    expect.objectContaining({ source: "card1.json", count: 1 }),
  ]);
  expect(JSON.stringify(result.report)).not.toContain("PRIVATE");
  for (const entry of result.entries)
    expect(entry.content.toString()).not.toMatch(/<b>|<i>|javascript:/);
});
it("bounds the accepted name and each standalone lore destination after substitution", async () => {
  const result = await convert([
    worldInfo([
      {
        content: "{{char}}".repeat(300),
        comment: "<BOT>".repeat(2),
        key: ["{{char}}".repeat(4)],
      },
    ]),
    v2Card({ name: "Q".repeat(90) }),
  ]);
  expect(result.report.sources[1]?.name).toBe("Q".repeat(80));
  expect(records(result, "content/lorebook.yaml")[0]?.value).toMatchObject({
    content: "Q".repeat(20000),
    title: "Q".repeat(120),
    keys: ["Q".repeat(200)],
  });
  expect(
    result.report.items.filter((item) => item.code === "text-truncated"),
  ).toEqual([
    expect.objectContaining({
      source: "card0.json",
      field: "content",
      count: 1,
    }),
    expect.objectContaining({ source: "card0.json", field: "keys", count: 1 }),
    expect.objectContaining({ source: "card0.json", field: "title", count: 1 }),
    expect.objectContaining({ source: "card1.json", field: "name", count: 1 }),
  ]);
  expect(
    result.report.items.some((item) => item.code === "macros-removed"),
  ).toBe(false);
});
it.each([
  [v2Card({ name: "<script>bad</script>" }), "card-no-name"],
  [v2Card({ name: "{{char}}" }), "card-no-name"],
  [v2Card({ tags: [1] }), "card-invalid"],
])(
  "rejects an invalid later card instead of using the earlier name",
  async (invalid, code) => {
    await expect(
      convert([
        v2Card(),
        worldInfo([{ content: "{{char}} keeps the key.", constant: true }]),
        invalid,
      ]),
    ).rejects.toMatchObject({ code });
  },
);
it.each([
  [Buffer.from('{"name":'), "json-invalid"],
  [
    Buffer.from(
      JSON.stringify(v2Card({ description: "x".repeat(3 * 1024 * 1024) })),
    ),
    "json-too-large",
  ],
  [Buffer.alloc(8 * 1024 * 1024 + 1), "file-too-large"],
  [makePng(v2Card()).subarray(0, -2), "png-invalid"],
  [
    makePng(v2Card({ description: "x".repeat(3 * 1024 * 1024) })),
    "json-too-large",
  ],
])(
  "rejects malformed or oversized later inputs before allocating a world id",
  async (bytes, code) => {
    const isIdTaken = vi.fn(async () => false);
    await expect(
      convertStImport({
        files: [
          {
            name: "book.json",
            bytes: Buffer.from(JSON.stringify(worldInfo())),
          },
          { name: "card.json", bytes },
        ],
        locale: "en-US",
        isIdTaken,
      }),
    ).rejects.toMatchObject({ code });
    expect(isIdTaken).not.toHaveBeenCalled();
  },
);

it("disambiguates duplicate character names and drops colliding nicknames across cards", async () => {
  const result = await convert([
    v2Card({ name: "Mira" }),
    v2Card({ name: "Mira" }),
    v3Card({ name: "Sera", nickname: "mira" }),
  ]);
  const characters = records<{ name: string; aliases?: string[] }>(
    result,
    "content/characters.yaml",
  );
  expect(characters.map((c) => c.value.name)).toEqual([
    "Mira",
    "Mira (2)",
    "Sera",
  ]);
  expect(characters[2]?.value.aliases).toBeUndefined();
  expect(result.report.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "id-conflict", field: "name" }),
      expect.objectContaining({ code: "field-ignored", field: "nickname" }),
    ]),
  );
  for (const item of result.report.items) {
    expect(ST_IMPORT_CODES).toContain(item.code);
  }
});

it("imports a card PNG missing IEND without emitting a broken cover image", async () => {
  const truncatedPng = makePng(v2Card()).subarray(0, -12);
  const result = await convertStImport({
    files: [{ name: "mira.png", bytes: truncatedPng }],
    locale: "en-US",
    isIdTaken: async () => false,
  });
  expect(
    result.entries.some((entry) => entry.relativePath.startsWith("assets/")),
  ).toBe(false);
  expect(parse(file(result, "world.yaml")).cover).toBeUndefined();
  expect(result.report.items).toContainEqual(
    expect.objectContaining({ code: "png-invalid", field: "image" }),
  );
  for (const item of result.report.items) {
    expect(ST_IMPORT_CODES).toContain(item.code);
  }
});
