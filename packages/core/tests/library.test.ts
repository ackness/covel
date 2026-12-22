import { describe, expect, it } from "vitest";
import {
  buildLibrary,
  extendLibrary,
  loadPackage,
  locate,
  parseCreated,
  restrictLibrary,
} from "../src/items/index.js";
import type { LoadedPackage, PackageCode, TriggerItem } from "../src/types.js";

function pack(entries: Record<string, string>): LoadedPackage {
  return loadPackage(new Map(Object.entries(entries)));
}

const worldA = pack({
  "package.yaml": "id: harbor\nstart: arrival\n",
  "arrival.md": "---\nid: arrival\n---\nFog settles over the pier.",
  "mara.md":
    "---\ntype: character\nid: mara\nname: Old Mara\nplayable: false\n---\nKeeper of the light.",
  "secret.md":
    "---\ntype: character\nid: ghost\nname: Fog Ghost\nsecret: true\n---\nHides in the fog.",
  "states.yaml": [
    "type: state",
    "items:",
    "  - id: lamp-oil",
    "    value: 40",
    "    min: 0",
    "    max: 100",
    "  - id: trust",
    "    each: character",
    "    value: 0",
    "    min: -5",
    "    max: 5",
    "  - id: health",
    "    each: character",
    "    value: { hp: 10, wounds: [] }",
    "    fields: { hp: { min: 0, max: 10 } }",
    "    by: code",
  ].join("\n"),
});

const weatherPkg = pack({
  "package.yaml": "id: covel/weather\n",
  "weather.yaml": [
    "type: type",
    "items:",
    "  - id: weather",
    "    fields:",
    "      effect: text",
    "      danger: { kind: number, min: 0, max: 3, optional: true }",
    "---",
    "type: state",
    "items:",
    "  - id: sky",
    "    value: clear",
    "    options: [clear, rain, fog]",
  ].join("\n"),
  "fog.md":
    "---\ntype: weather\nid: heavy-fog\neffect: Low visibility.\n---\nThick fog.",
});

const gluePkg = pack({
  "package.yaml": "id: harbor-weather\nneeds: [harbor, covel/weather]\n",
  "about-mara.md":
    "---\nid: mara-rain\nabout: harbor#mara\n---\nMara watches the barometer.",
  "triggers.yaml": [
    "type: trigger",
    "items:",
    "  - id: fog-drain",
    '    when: { "covel/weather#sky": fog, "harbor#trust[*]": { max: 0 } }',
    "    do:",
    '      - add: { "harbor#lamp-oil": -5 }',
    "      - tell: The fog swallows the beam.",
  ].join("\n"),
});

describe("buildLibrary: packages, needs, start and order independence", () => {
  it("produces the same library regardless of package order", () => {
    const a = buildLibrary([worldA, weatherPkg, gluePkg]);
    const b = buildLibrary([gluePkg, weatherPkg, worldA]);
    expect(a.problems).toEqual([]);
    expect(b.problems).toEqual([]);
    expect(a.start).toBe("harbor#arrival");
    expect(b.start).toBe("harbor#arrival");
    expect([...a.items.keys()].sort()).toEqual([...b.items.keys()].sort());
    expect(a.about("harbor#mara").map((i) => i.ref)).toEqual([
      "harbor-weather#mara-rain",
    ]);
    expect(b.about("harbor#mara").map((i) => i.ref)).toEqual([
      "harbor-weather#mara-rain",
    ]);
  });

  it("drops neither duplicate package and emits one error", () => {
    const dup = pack({ "package.yaml": "id: harbor\n" });
    const lib = buildLibrary([worldA, dup]);
    expect(lib.packages).toEqual([]);
    expect(lib.items.size).toBe(0);
    expect(lib.problems).toHaveLength(1);
    expect(lib.problems[0]?.message).toContain("duplicate package id");
  });

  it("cascades missing needs while allowing cycles", () => {
    const mid = pack({
      "package.yaml": "id: mid\nneeds: [missing]\n",
      "oil.yaml": "items:\n  - { type: state, id: oil, min: 0, max: -1 }\n",
    });
    const top = pack({ "package.yaml": "id: top\nneeds: [mid]\n" });
    const cycA = pack({ "package.yaml": "id: cyc-a\nneeds: [cyc-b]\n" });
    const cycB = pack({ "package.yaml": "id: cyc-b\nneeds: [cyc-a]\n" });

    const lib = buildLibrary([top, mid, cycA, cycB]);
    expect(lib.packages.map((p) => p.id).sort()).toEqual(["cyc-a", "cyc-b"]);
    expect(
      lib.problems
        .filter((p) => p.field === "needs")
        .map((p) => p.package)
        .sort(),
    ).toEqual(["mid", "top"]);
    // Its author still learns what else is wrong with the inactive package.
    expect(lib.problems.map((p) => p.item)).toContain("oil");
  });

  it("means the same whatever order packages with broken items come in", () => {
    const a = pack({
      "package.yaml": "id: a\nneeds: [b, harbor]\n",
      "t.yaml":
        "items:\n  - { type: trigger, id: t, when: { b#bad: 1 }, do: [{ tell: x }] }\n",
      "n.md": "---\nabout: harbor#mara\n---\nOne.",
    });
    const b = pack({
      "package.yaml": "id: b\nneeds: [harbor]\n",
      "t.yaml":
        "items:\n  - { type: trigger, id: bad, when: { none: 1 }, do: [{ tell: x }] }\n",
      "n.md": "---\nabout: harbor#mara\n---\nTwo.",
    });
    const orders = [
      buildLibrary([worldA, a, b]),
      buildLibrary([b, a, worldA]),
    ].map((lib) => ({
      about: lib.about("harbor#mara").map((i) => i.ref),
      messages: lib.problems.map((p) => p.message).sort(),
    }));
    expect(orders[0]?.about).toEqual(["a#n", "b#n"]);
    expect(orders[1]).toEqual(orders[0]);
  });

  it("survives a package with more problems than a function takes arguments", () => {
    const list = "  - 1\n".repeat(130_000);
    const flood = pack({ "package.yaml": `id: flood\nitems:\n${list}` });
    const lib = buildLibrary([flood, worldA]);
    expect(lib.start).toBe("harbor#arrival");
    expect(lib.problems.length).toBe(130_000);
  });

  it("errors when start is missing or multiple packages define start", () => {
    const badStart = pack({
      "package.yaml": "id: broken-start\nstart: arival\n",
      "arrival.md": "Hi",
    });
    const lib1 = buildLibrary([badStart]);
    expect(lib1.start).toBeUndefined();
    expect(lib1.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        field: "start",
        line: 2,
        hint: 'did you mean "broken-start#arrival"?',
      }),
    );

    const worldB = pack({
      "package.yaml": "id: second\nstart: intro\n",
      "intro.md": "Hello",
    });
    const lib2 = buildLibrary([worldA, worldB]);
    expect(lib2.start).toBeUndefined();
    expect(lib2.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        field: "start",
        message: 'several active packages define "start": harbor, second',
      }),
    );
  });

  it("keeps an item with unknown about as ordinary material with a notice", () => {
    const dangling = pack({
      "package.yaml": "id: ext\nneeds: [harbor]\n",
      "note.md": "---\nid: stray\nabout: harbor#mraa\n---\nStill readable.",
    });
    const lib = buildLibrary([worldA, dangling]);
    const item = lib.items.get("ext#stray");
    expect(item).toBeDefined();
    expect(item?.about).toBeUndefined();
    expect(lib.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        item: "stray",
        field: "about",
        hint: 'did you mean "harbor#mara"?',
      }),
    );
  });
});

describe("buildLibrary, extendLibrary, restrictLibrary and locate", () => {
  it("resolves same-package bare IDs with from, and ID or display name without from", () => {
    const otherMara = pack({
      "package.yaml": "id: other\n",
      "mara.md":
        "---\ntype: character\nid: mara\nname: Young Mara\n---\nAnother Mara.",
    });
    const created = parseCreated(
      { type: "note", id: "clue", name: "Wet Boot", text: "by the door" },
      () => false,
    );
    expect(created.ok).toBe(true);
    const base = buildLibrary([worldA, weatherPkg, otherMara]);
    const lib = extendLibrary(base, created.ok ? [created.item] : []);

    // With `from`: bare name resolves only in `from`.
    expect(lib.resolve("lamp-oil", "harbor")).toEqual({
      ok: true,
      ref: "harbor#lamp-oil",
    });
    expect(lib.resolve("sky", "harbor")).toEqual({
      ok: false,
      reason: "unknown",
      candidates: ["covel/weather#sky"],
    });
    expect(lib.resolve("Old Mara", "harbor").ok).toBe(false);

    // Without `from` (agents): unique ID, else unique display name (case-insensitive).
    expect(lib.resolve("sky")).toEqual({ ok: true, ref: "covel/weather#sky" });
    expect(lib.resolve("clue")).toEqual({ ok: true, ref: "session#clue" });
    expect(lib.resolve("old mara")).toEqual({ ok: true, ref: "harbor#mara" });
    expect(lib.resolve("mara")).toEqual({
      ok: false,
      reason: "ambiguous",
      candidates: ["harbor#mara", "other#mara"],
    });
    expect(lib.resolve("lamp-oli")).toEqual({
      ok: false,
      reason: "unknown",
      candidates: ["harbor#lamp-oil"],
    });
  });

  it("hides filtered items completely in restrictLibrary (lookups, candidates and about)", () => {
    const secretAbout = pack({
      "package.yaml": "id: secrets\nneeds: [harbor]\n",
      "note.md":
        "---\nid: secret-note\nsecret: true\nabout: harbor#mara\n---\nHidden.",
    });
    const full = buildLibrary([worldA, weatherPkg, gluePkg, secretAbout]);
    expect(
      full
        .about("harbor#mara")
        .map((i) => i.ref)
        .sort(),
    ).toEqual(["harbor-weather#mara-rain", "secrets#secret-note"]);

    const pub = restrictLibrary(full, (item) => !item.secret);
    expect(pub.items.has("harbor#ghost")).toBe(false);
    expect(pub.resolve("ghost")).toEqual({
      ok: false,
      reason: "unknown",
      candidates: [],
    });
    expect(pub.resolve("Fog Ghost")).toEqual({
      ok: false,
      reason: "unknown",
      candidates: [],
    });
    expect(pub.about("harbor#mara").map((i) => i.ref)).toEqual([
      "harbor-weather#mara-rain",
    ]);
    expect(locate(pub, "trust[Fog Ghost]")).toEqual({
      ok: false,
      reason: 'unknown character "Fog Ghost"',
    });
  });

  it("leaves no name of a hidden item in what stays visible", () => {
    const world = pack({
      "package.yaml": "id: w\nstart: arrival\n",
      "arrival.md": "---\nid: arrival\nabout: ghost\n---\nFog.",
      "ghost.md": "---\ntype: character\nid: ghost\nsecret: true\n---\nCold.",
      "rest.yaml": [
        "items:",
        "  - { type: state, id: hoard, secret: true, value: 1 }",
        "  - { type: trigger, id: poor, when: { hoard: 0 }, do: [{ tell: x }] }",
        "  - id: seen",
        "    type: trigger",
        "    when: Somebody sees the light.",
        "    do: [{ add: { hoard: 1 } }]",
        "  - { id: typo, about: gohst }",
        "  - { id: remark, about: poor }",
      ].join("\n"),
    });
    const other = pack({
      "package.yaml": "id: o\nstart: poor\n",
      "t.yaml":
        "items:\n  - { type: trigger, id: poor, when: { turn: 1 }, do: [{ tell: x }] }",
    });
    const pub = restrictLibrary(
      buildLibrary([world, other]),
      (item) => !item.secret,
    );
    const text = JSON.stringify([[...pub.items.values()], pub.problems]);
    expect(text).toContain("Somebody sees the light.");
    expect(text).not.toMatch(/ghost|hoard|poor/);
    // Each package keeps its own start as it was written, if it can be seen.
    expect(pub.packages.map((info) => info.start)).toEqual([
      "arrival",
      undefined,
    ]);
  });

  it("locates states, character keys (by ID or agent display name), wildcards and paths", () => {
    const lib = buildLibrary([worldA, weatherPkg]);
    const health = lib.items.get("harbor#health")!;
    const trust = lib.items.get("harbor#trust")!;

    expect(locate(lib, "health[Old Mara].hp")).toEqual({
      ok: true,
      state: health,
      key: "harbor#mara",
      path: ["hp"],
    });
    expect(locate(lib, "trust[*]")).toEqual({
      ok: true,
      state: trust,
      key: "*",
      path: [],
    });
    expect(locate(lib, "harbor#trust[harbor#mara]", "other")).toEqual({
      ok: true,
      state: trust,
      key: "harbor#mara",
      path: [],
    });
    expect(locate(lib, "trust")).toMatchObject({
      reason: expect.stringContaining("say whose"),
    });
    expect(locate(lib, "lamp-oil[mara]")).toMatchObject({
      reason: expect.stringContaining("not per character"),
    });
    expect(locate(lib, "lamp-oli")).toEqual({
      ok: false,
      reason: 'unknown state "lamp-oli"',
      hint: 'did you mean "harbor#lamp-oil"?',
    });
  });

  it("matches custom types, notices misfits and ambiguous short names", () => {
    const secondWeather = pack({
      "package.yaml": "id: alt/weather\n",
      "t.yaml":
        "type: type\nitems:\n  - id: weather\n    fields: { effect: text }\n",
    });
    const consumer = pack({
      "package.yaml": "id: consumer\n",
      "items.yaml": [
        "items:",
        "  - type: weather",
        "    id: w-short",
        "    effect: Windy.",
        "  - type: covel/weather#weather",
        "    id: w-full",
        "    effect: Calm.",
        "  - type: covel/weather#weather",
        "    id: w-bad",
        "    efect: Typo.",
        "  - type: folklore",
        "    id: myth",
        "    text: Undefined types stay clean.",
      ].join("\n"),
    });

    const lib = buildLibrary([weatherPkg, secondWeather, consumer]);
    const wShort = lib.items.get("consumer#w-short");
    const wFull = lib.items.get("consumer#w-full");
    const wBad = lib.items.get("consumer#w-bad");
    const myth = lib.items.get("consumer#myth");

    expect(wShort?.type === "other" && wShort.definedBy).toBeUndefined();
    expect(wFull?.type === "other" && wFull.definedBy).toBe(
      "covel/weather#weather",
    );
    expect(wBad?.type === "other" && wBad.definedBy).toBeUndefined();
    expect(myth?.type === "other" && myth.definedBy).toBeUndefined();

    expect(lib.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        item: "w-short",
        field: "type",
      }),
    );
    expect(lib.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        item: "w-bad",
        field: "efect",
        hint: 'did you mean "effect"?',
      }),
    );
    expect(
      lib.problems.filter((p) => p.item === "w-bad").map((p) => p.field),
    ).toEqual(["efect", "effect"]);
    expect(lib.problems.some((p) => p.item === "myth")).toBe(false);
  });

  it("asks about a type that nobody defines only when it looks misspelt", () => {
    const lib = buildLibrary([
      weatherPkg,
      pack({
        "package.yaml": [
          "id: consumer",
          "items:",
          "  - { type: charcter, id: mara }",
          "  - { type: wether, id: gale }",
          "  - { type: covel/wether#weather, id: calm }",
          "  - { type: folklore, id: myth }",
        ].join("\n"),
      }),
    ]);
    expect(lib.problems.map((p) => [p.level, p.item, p.field, p.hint])).toEqual(
      [
        ["notice", "mara", "type", 'did you mean "character"?'],
        ["notice", "gale", "type", 'did you mean "weather"?'],
        ["notice", "calm", "type", 'did you mean "covel/weather#weather"?'],
      ],
    );
    expect(lib.items.get("consumer#mara")?.type).toBe("other");
  });

  it("handles code Map when playing (dropping missing code + dependents) vs unchecked mode", () => {
    const dice = pack({
      "package.yaml": "id: covel/dice\n",
      "code/index.js": "",
    });
    const usesDice = pack({
      "package.yaml": "id: uses-dice\nneeds: [covel/dice]\n",
      "t.yaml": [
        "type: trigger",
        "items:",
        "  - id: roll-on-turn-2",
        "    when: { turn: 2 }",
        "    do:",
        '      - call: { ability: "covel/dice#check", input: { action: "jump" } }',
      ].join("\n"),
    });

    const missing = buildLibrary([dice, usesDice]);
    expect(missing.packages).toEqual([]);
    expect(missing.problems.map((p) => [p.package, p.file])).toEqual([
      ["covel/dice", "code/index.js"],
      ["uses-dice", "package.yaml"],
    ]);

    // A package whose guard cannot run must not play without it.
    let reads = 0;
    const changing = {
      get guard() {
        return reads++ ? undefined : () => "no";
      },
    };
    const throwing = {
      get guard(): undefined {
        throw new Error("hidden");
      },
    };
    const once = buildLibrary([dice], {
      code: new Map([["covel/dice", changing]]),
    });
    expect(once.guards.get("covel/dice")?.({} as never)).toBe("no");
    for (const broken of [null, "code", { guard: false }, throwing]) {
      const lib = buildLibrary([dice, usesDice], {
        code: new Map([["covel/dice", broken as unknown as PackageCode]]),
      });
      expect(lib.packages).toEqual([]);
      expect(lib.abilities.size).toBe(0);
    }

    const unchecked = buildLibrary([dice, usesDice], { code: "unchecked" });
    expect(unchecked.problems).toEqual([]);
    const trig = unchecked.items.get("uses-dice#roll-on-turn-2") as TriggerItem;
    expect(trig.do).toEqual([
      { kind: "call", ability: "covel/dice#check", input: { action: "jump" } },
    ]);

    const diceCode: PackageCode = {
      abilities: {
        check: {
          description: "Roll 1d20.",
          input: { action: "text" },
          run: () => ({ ok: true }),
        },
        BadName: { description: "Invalid uppercase name.", run: () => null },
      },
      guard: () => undefined,
    };
    const playing = buildLibrary([dice, usesDice], {
      code: new Map([["covel/dice", diceCode]]),
    });
    expect(playing.abilities.has("covel/dice#check")).toBe(true);
    expect(playing.abilities.has("covel/dice#BadName")).toBe(false);
    expect(playing.guards.has("covel/dice")).toBe(true);
    expect(playing.problems).toContainEqual(
      expect.objectContaining({ level: "error", item: "BadName" }),
    );
  });
});

describe("buildLibrary: triggers", () => {
  it("expands valid trigger refs and resolves character keys and paths", () => {
    const local = pack({
      "package.yaml": "id: harbor\nstart: arrival\n",
      "arrival.md": "Hi",
      "mara.md": "---\ntype: character\nid: mara\n---\nKeeper.",
      "data.yaml": [
        "type: state",
        "items:",
        "  - id: health",
        "    each: character",
        "    value: { hp: 10, wounds: [] }",
        "    fields: { hp: { min: 0, max: 10 } }",
        "    by: code",
        "---",
        "type: trigger",
        "items:",
        "  - id: hurt-mara",
        '    when: { turn: { min: 2 }, "health[mara].hp": { max: 5 } }',
        "    do:",
        '      - add: { "health[mara].hp": -1 }',
      ].join("\n"),
    });
    const lib = buildLibrary([local]);
    expect(lib.problems).toEqual([]);
    const trig = lib.items.get("harbor#hurt-mara") as TriggerItem;
    expect(trig.when).toEqual({
      all: [
        { state: "turn", test: { min: 2 } },
        { state: "harbor#health[harbor#mara].hp", test: { max: 5 } },
      ],
    });
    expect(trig.do).toEqual([
      { kind: "add", state: "harbor#health[harbor#mara].hp", value: -1 },
    ]);
  });

  it("points at the written field, also where entries were taken apart", () => {
    const lib = buildLibrary([
      pack({
        "package.yaml": "id: p\n",
        "s.yaml": [
          "items:",
          "  - { type: state, id: oil, value: 1 }",
          "  - { type: state, id: bag, value: {} }",
          "  - type: trigger",
          "    id: t",
          "    when:",
          "      oil: 1",
          "      other: 2",
          "    do:",
          "      - set:",
          "          oil: 2",
          "          missing: 3",
          "      - tell: x",
          "  - type: trigger",
          "    id: deep",
          "    when: { oil: 1 }",
          "    do:",
          "      - tell: x",
          "      - set: { bag.a.b.c.d.e.f.g: 1 }",
        ].join("\n"),
      }),
    ]);
    // The path of the last one is deeper than any value may be.
    expect(lib.problems.map((p) => [p.item, p.line, p.field])).toEqual([
      ["deep", 19, "do[1].set.bag.a.b.c.d.e.f.g"],
      ["t", 8, "when.other"],
      ["t", 12, "do[0].set.missing"],
    ]);
  });

  it.each<[string, string, string]>([
    [
      "min on text state",
      'when: { "covel/weather#sky": { min: 1 } }\n    do: [{ tell: x }]',
      "cannot compare text",
    ],
    [
      "value outside options",
      'when: { "covel/weather#sky": snow }\n    do: [{ tell: x }]',
      "must be one of",
    ],
    [
      "missing character key on each: character",
      'when: { "harbor#trust": { min: 1 } }\n    do: [{ tell: x }]',
      "say whose",
    ],
    [
      "wildcard [*] in set",
      'when: { turn: 2 }\n    do: [{ set: { "harbor#trust[*]": 1 } }]',
      "cannot use [*]",
    ],
    [
      "wildcard [*] in add",
      'when: { turn: 2 }\n    do: [{ add: { "harbor#trust[*]": 1 } }]',
      "cannot use [*]",
    ],
    [
      "set on another package's by: code state",
      'when: { turn: 2 }\n    do: [{ set: { "harbor#health[harbor#mara].hp": 5 } }]',
      "by: code",
    ],
    [
      "bare cross-package state ref",
      "when: { sky: fog }\n    do: [{ tell: x }]",
      'unknown state "sky"',
    ],
  ])("drops trigger on %s", (_, body, snippet) => {
    const bad = pack({
      "package.yaml": "id: ext\nneeds: [harbor, covel/weather]\n",
      "t.yaml": `type: trigger\nitems:\n  - id: bad-t\n    ${body}\n`,
    });
    const lib = buildLibrary([worldA, weatherPkg, bad]);
    expect(lib.items.has("ext#bad-t")).toBe(false);
    expect(lib.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "bad-t",
        message: expect.stringContaining(snippet),
      }),
    );
  });
});
