import { describe, expect, it } from "vitest";
import { loadPackage, parseCreated } from "../src/items/index.js";
import { SESSION, type StateItem } from "../src/types.js";
import { applyChange } from "../src/values.js";

function files(entries: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(entries));
}

describe("loadPackage", () => {
  it.each([
    ["missing package.yaml", { "note.md": "hello" }, "missing"],
    [
      "broken YAML in package.yaml",
      { "package.yaml": "id: [unclosed\n" },
      "Flow",
    ],
    ["non-mapping package.yaml", { "package.yaml": "- a\n- b\n" }, "mapping"],
    ["missing id", { "package.yaml": "name: Fog\n" }, 'needs "id"'],
    ["reserved session id", { "package.yaml": "id: session\n" }, "reserved"],
    ["invalid package id", { "package.yaml": "id: Bad/Id\n" }, "lowercase"],
  ])("returns no info or items for %s", (_, input, snippet) => {
    const pkg = loadPackage(files(input));
    expect(pkg.info).toBeUndefined();
    expect(pkg.items).toEqual([]);
    expect(
      pkg.problems.some(
        (p) => p.level === "error" && p.message.includes(snippet),
      ),
    ).toBe(true);
  });

  it("applies defaults, coerces numeric text fields, and treats other bad manifest fields as notices", () => {
    const pkg = loadPackage(
      files({
        "package.yaml": [
          "id: fog-town",
          "name: 1984",
          "version: 1.0",
          "langauge: zh-CN",
          "needs: not-a-list",
        ].join("\n"),
        "a.md": "---\nid: note-1\nname: 404\ntext: 99\n---\n",
      }),
    );
    expect(pkg.info).toEqual(
      expect.objectContaining({
        id: "fog-town",
        name: "1984",
        version: "1",
        needs: [],
        suggests: [],
      }),
    );
    expect(pkg.items).toHaveLength(1);
    expect(pkg.items[0]?.name).toBe("404");
    expect(pkg.items[0]?.text).toBe("99");
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        file: "package.yaml",
        line: 4,
        field: "langauge",
        hint: 'did you mean "language"?',
      }),
    );
    expect(pkg.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        file: "package.yaml",
        line: 5,
        field: "needs",
      }),
    );
    expect(pkg.problems.filter((p) => p.level === "error")).toEqual([]);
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
    expect(pkg.info?.source?.fields?.start).toBe(3);
    expect(pkg.items.map((i) => i.ref)).toEqual([
      "night-train#departure",
      "night-train#conductor",
    ]);
    expect(pkg.items[0]?.name).toBe("departure");
    expect(pkg.items[0]?.data).toEqual({});
    expect(pkg.items[0]?.source?.fields?.id).toBe(6);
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
    expect(mara.source?.fields?.nmae).toBe(4);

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
        file: "empty.md",
        item: "empty-note",
        message: expect.stringContaining("empty body"),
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
      expect.objectContaining({ level: "error", file: "broken.yaml" }),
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
    expect(
      applyChange(health.spec, health.initial, ["mp"], { set: 5 }).ok,
    ).toBe(false);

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
        file: "notes.txt",
        message: expect.stringContaining("not read"),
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
    expect(pkg.problems.map((p) => p.field)).toEqual([
      "id",
      "fields.name",
      "id",
    ]);
    expect(pkg.problems[0]?.message).toContain("reserved");
    expect(pkg.problems[1]?.message).toContain("common");
    expect(pkg.problems[2]?.message).toContain('explicit "id"');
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
