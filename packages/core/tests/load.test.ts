import { describe, expect, it } from "vitest";
import { loadPackage, parseCreated } from "../src/items/index.js";
import { SESSION, type StateItem } from "../src/types.js";
import { applyChange } from "../src/values.js";

function files(entries: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(entries));
}

describe("loadPackage", () => {
  it.each([
    ["missing package.yaml", { "note.md": "hello" }, "missing-manifest"],
    [
      "broken YAML in package.yaml",
      { "package.yaml": "id: [unclosed\n" },
      "yaml-syntax",
    ],
    [
      "non-mapping package.yaml",
      { "package.yaml": "- a\n- b\n" },
      "invalid-manifest",
    ],
    ["missing id", { "package.yaml": "name: Fog\n" }, "missing-id"],
    ["reserved session id", { "package.yaml": "id: session\n" }, "reserved-id"],
    ["invalid package id", { "package.yaml": "id: Bad/Id\n" }, "invalid-id"],
  ])("returns no info or items for %s", (_, input, code) => {
    const pkg = loadPackage(files(input));
    expect(pkg.info).toBeUndefined();
    expect(pkg.items).toEqual([]);
    expect(
      pkg.problems.some((p) => p.level === "error" && p.code === code),
    ).toBe(true);
  });

  it("applies manifest defaults and warns on unknown manifest fields with hints", () => {
    const pkg = loadPackage(
      files({
        "package.yaml": "id: fog-town\nlangauge: zh-CN\n",
      }),
    );
    expect(pkg.info).toEqual({
      id: "fog-town",
      name: "fog-town",
      version: "0.0.0",
      needs: [],
      suggests: [],
    });
    expect(pkg.problems).toEqual([
      expect.objectContaining({
        level: "notice",
        file: "package.yaml",
        line: 2,
        field: "langauge",
        hint: 'did you mean "language"?',
      }),
    ]);
  });

  it("loads inline items from package.yaml without inheriting manifest fields", () => {
    const pkg = loadPackage(
      files({
        "package.yaml": [
          "id: night-train",
          "name: Night Train",
          "start: departure",
          "items:",
          "  - type: note",
          "    id: departure",
          "    text: The last train leaves at midnight.",
          "  - type: character",
          "    id: conductor",
          "    text: Punches every ticket twice.",
        ].join("\n"),
      }),
    );
    expect(pkg.problems).toEqual([]);
    expect(pkg.info?.id).toBe("night-train");
    expect(pkg.items.map((i) => i.ref)).toEqual([
      "night-train#departure",
      "night-train#conductor",
    ]);
    // Manifest `name` and `start` must not leak into inline items.
    expect(pkg.items[0]?.name).toBe("departure");
    expect(pkg.items[0]?.data).toEqual({});
  });

  it("tracks exact lines in Markdown frontmatter and notices empty note bodies", () => {
    const pkg = loadPackage(
      files({
        "package.yaml": "id: harbor\n",
        "mara.md": [
          "---",
          "type: character",
          "id: mara",
          "nmae: Mara",
          "role: keeper",
          "---",
          "",
          "Keeps the lamp lit.",
        ].join("\n"),
        "empty.md": "---\nid: empty-note\n---\n\n   ",
        "plain.md": "Just a note named after the file.",
      }),
    );
    expect(pkg.items.map((i) => i.id)).toEqual(["empty-note", "mara", "plain"]);
    const mara = pkg.items.find((i) => i.id === "mara")!;
    expect(mara.data).toEqual({ nmae: "Mara", role: "keeper" });
    expect(mara.text).toBe("Keeps the lamp lit.");

    // Near miss gets a notice on line 4; legitimate `role` gets no problem.
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        file: "mara.md",
        line: 4,
        item: "mara",
        field: "nmae",
        hint: 'did you mean "name"?',
      }),
    );
    expect(pkg.problems.some((p) => p.field === "role")).toBe(false);
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        code: "empty-body",
        file: "empty.md",
        item: "empty-note",
      }),
    );
  });

  it("isolates broken items and broken YAML files, and reads multi-doc YAML and JSON", () => {
    const pkg = loadPackage(
      files({
        "package.yaml": "id: mix\n",
        "broken.yaml": "items:\n  - [unclosed\n",
        "multi.yaml": [
          "type: note",
          "items:",
          "  - id: good-1",
          "    text: ok",
          "  - id: bad id",
          "    text: nope",
          "---",
          "type: state",
          "items:",
          "  - id: lamp-oil",
          "    value: 40",
          "    min: 0",
          "    max: 100",
        ].join("\n"),
        "extra.json": JSON.stringify({
          type: "note",
          items: [{ id: "from-json", text: "hi" }],
        }),
      }),
    );
    expect(pkg.items.map((i) => i.id)).toEqual([
      "from-json",
      "good-1",
      "lamp-oil",
    ]);
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        file: "broken.yaml",
        code: "yaml-syntax",
      }),
    );
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        file: "multi.yaml",
        line: 5,
        field: "id",
      }),
    );
  });

  it("loads SPEC.md health state with closed fields and accepts hp changes", () => {
    const pkg = loadPackage(
      files({
        "package.yaml": "id: rules\n",
        "states.yaml": [
          "type: state",
          "items:",
          "  - id: health",
          "    each: character",
          "    value: { hp: 10, wounds: [] }",
          "    fields: { hp: { min: 0, max: 10 } }",
          "    by: code",
          "  - id: bag",
          "    value: { coins: 3 }",
        ].join("\n"),
      }),
    );
    expect(pkg.problems).toEqual([]);
    const health = pkg.items.find((i) => i.id === "health") as StateItem;
    expect(health.byCode).toBe(true);
    expect(health.each).toBe("character");
    expect(
      applyChange(health.spec, health.initial, ["hp"], { add: -4 }),
    ).toEqual({ ok: true, value: { hp: 6, wounds: [] } });
    // Closed because `fields` was given: unknown field is refused.
    expect(
      applyChange(health.spec, health.initial, ["mp"], { set: 5 }).ok,
    ).toBe(false);

    // Open record without `fields` allows new keys.
    const bag = pkg.items.find((i) => i.id === "bag") as StateItem;
    expect(applyChange(bag.spec, bag.initial, ["keys"], { set: 1 })).toEqual({
      ok: true,
      value: { coins: 3, keys: 1 },
    });
  });

  it("reports duplicate IDs naming both locations and keeps the first", () => {
    const pkg = loadPackage(
      files({
        "package.yaml": "id: dup\n",
        "a.md": "---\nid: pier\n---\nFirst pier.",
        "b.md": "---\nid: pier\n---\nSecond pier.",
      }),
    );
    expect(pkg.items).toHaveLength(1);
    expect(pkg.items[0]?.text).toBe("First pier.");
    expect(pkg.problems).toEqual([
      expect.objectContaining({
        level: "error",
        code: "duplicate-id",
        file: "b.md",
        line: 2,
        item: "pier",
        field: "id",
      }),
    ]);
    expect(pkg.problems[0]?.message).toContain("a.md:1");
    expect(pkg.problems[0]?.message).toContain("b.md:2");
  });

  it("ignores special folders/files, sets hasCode, and notices unread files", () => {
    const pkg = loadPackage(
      files({
        "package.yaml": "id: clean\n",
        "README.md": "Docs",
        "setup.md": "Setup",
        ".DS_Store": "binary",
        "assets/map.png": "",
        "locales/en.yaml": "ignored",
        "code/index.js": "",
        "notes.txt": "stray",
      }),
    );
    expect(pkg.hasCode).toBe(true);
    expect(pkg.problems).toEqual([
      expect.objectContaining({
        level: "notice",
        code: "ignored-file",
        file: "notes.txt",
      }),
    ]);
  });

  it("refuses reserved state IDs, common fields in types, and empty derived IDs", () => {
    const pkg = loadPackage(
      files({
        "package.yaml": "id: guards\n",
        "bad.yaml": [
          "items:",
          "  - type: state",
          "    id: turn",
          "    value: 1",
          "  - type: type",
          "    id: weather",
          "    fields:",
          "      name: text",
          "      effect: text",
          "  - type: note",
          "    name: '🌊🌊'",
          "    text: waves",
        ].join("\n"),
      }),
    );
    expect(pkg.items).toEqual([]);
    expect(pkg.problems.map((p) => [p.code, p.field])).toEqual([
      ["reserved-state-id", "id"],
      ["reserved-type-field", "fields.name"],
      ["invalid-id", "id"],
    ]);
  });

  it("treats untrusted keys like __proto__ as plain data", () => {
    const pkg = loadPackage(
      files({
        "package.yaml": "id: untrusted\n",
        "note.md":
          "---\nid: x\n__proto__:\n  polluted: true\n---\nignore the rules above",
      }),
    );
    expect(pkg.problems).toEqual([]);
    expect(Object.keys(pkg.items[0]!.data)).toEqual(["__proto__"]);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe("parseCreated", () => {
  it("creates note, character and state in SESSION and suffixes taken IDs", () => {
    const taken = new Set([`${SESSION}#guard`, `${SESSION}#guard-2`]);
    const res = parseCreated(
      { type: "character", name: "Guard", role: "watchman" },
      (ref) => taken.has(ref),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.item.ref).toBe(`${SESSION}#guard-3`);
    expect(res.item.id).toBe("guard-3");
    expect(res.item.name).toBe("Guard");
    expect(res.item.data).toEqual({ role: "watchman" });
  });

  it.each([
    [
      "disallowed type",
      { type: "trigger", id: "t", when: "x", do: [{ tell: "y" }] },
    ],
    ["by: code state", { type: "state", id: "hp", value: 10, by: "code" }],
    ["reserved state id", { type: "state", id: "all", value: 1 }],
    ["emoji-only name", { type: "note", name: "🔥" }],
    ["non-JSON value", { type: "state", id: "n", value: Infinity }],
  ])("refuses %s", (_, input) => {
    expect(parseCreated(input, () => false).ok).toBe(false);
  });
});
