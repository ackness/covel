import { describe, expect, it } from "vitest";
import {
  buildLibrary,
  extendLibrary,
  loadPackage,
  locate,
  parseCreated,
  resolveHolder,
  resolvePlace,
  restrictLibrary,
} from "../src/items/index.js";
import {
  NONE,
  PLAYER,
  type LoadedPackage,
  type PackageCode,
  type ThingItem,
  type TriggerItem,
} from "../src/types.js";

function pack(entries: Record<string, string>): LoadedPackage {
  return loadPackage(new Map(Object.entries(entries)));
}

const worldA = pack({
  "package.yaml": "kind: world\nid: harbor\nstart: arrival\n",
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
    "    by: owner",
  ].join("\n"),
});

const weatherPkg = pack({
  "package.yaml": "kind: plugin\nid: covel/weather\n",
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
  "package.yaml":
    "kind: plugin\nid: harbor-weather\nneeds: [harbor, covel/weather]\n",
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
    const dup = pack({ "package.yaml": "kind: plugin\nid: harbor\n" });
    const lib = buildLibrary([worldA, dup]);
    expect(lib.packages).toEqual([]);
    expect(lib.items.size).toBe(0);
    expect(lib.problems).toHaveLength(1);
    expect(lib.problems[0]?.message).toContain("duplicate package id");
  });

  it("cascades missing needs while allowing cycles", () => {
    const mid = pack({
      "package.yaml": "kind: plugin\nid: mid\nneeds: [missing]\n",
      "oil.yaml": "items:\n  - { type: state, id: oil, min: 0, max: -1 }\n",
    });
    const top = pack({
      "package.yaml": "kind: plugin\nid: top\nneeds: [mid]\n",
    });
    const cycA = pack({
      "package.yaml": "kind: plugin\nid: cyc-a\nneeds: [cyc-b]\n",
    });
    const cycB = pack({
      "package.yaml": "kind: plugin\nid: cyc-b\nneeds: [cyc-a]\n",
    });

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
      "package.yaml": "kind: plugin\nid: a\nneeds: [b, harbor]\n",
      "t.yaml":
        "items:\n  - { type: trigger, id: t, when: { b#bad: 1 }, do: [{ tell: x }] }\n",
      "n.md": "---\nabout: harbor#mara\n---\nOne.",
    });
    const b = pack({
      "package.yaml": "kind: plugin\nid: b\nneeds: [harbor]\n",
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
    const flood = pack({
      "package.yaml": `kind: plugin\nid: flood\nitems:\n${list}`,
    });
    const lib = buildLibrary([flood, worldA]);
    expect(lib.start).toBe("harbor#arrival");
    expect(lib.problems.length).toBe(130_000);
  });

  it("errors when start is missing or multiple packages define start", () => {
    const badStart = pack({
      "package.yaml": "id: broken-start\nstart: arival\nkind: world\n",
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
      "package.yaml": "kind: world\nid: second\nstart: intro\n",
      "intro.md": "Hello",
    });
    const lib2 = buildLibrary([worldA, worldB]);
    expect(lib2.start).toBeUndefined();
    expect(lib2.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        field: "kind",
        message: "several active worlds: harbor, second",
      }),
    );
  });

  it("keeps an item with unknown about as ordinary material with a notice", () => {
    const dangling = pack({
      "package.yaml": "kind: plugin\nid: ext\nneeds: [harbor]\n",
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
      "package.yaml": "kind: plugin\nid: other\n",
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
      "package.yaml": "kind: plugin\nid: secrets\nneeds: [harbor]\n",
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
      "package.yaml": "kind: world\nid: w\nstart: arrival\n",
      "arrival.md": "---\nid: arrival\nabout: ghost\n---\nFog.",
      "ghost.md": "---\ntype: character\nid: ghost\nsecret: true\n---\nCold.",
      "rest.yaml": [
        "items:",
        "  - { type: state, id: hoard, secret: true, value: 1 }",
        "  - { type: trigger, id: poor, when: { hoard: 0 }, do: [{ tell: x }] }",
        "  - id: seen",
        "    type: trigger",
        "    event: Somebody sees the light.",
        "    do: [{ add: { hoard: 1 } }]",
        "  - { id: typo, about: gohst }",
        "  - { id: remark, about: poor }",
      ].join("\n"),
    });
    const other = pack({
      "package.yaml": "kind: world\nid: o\nstart: poor\n",
      "t.yaml":
        "items:\n  - { type: trigger, id: poor, when: { turn: 1 }, do: [{ tell: x }] }",
    });
    const pub = restrictLibrary(
      buildLibrary([world, other]),
      (item) => !item.secret,
    );
    const text = JSON.stringify([[...pub.items.values()], pub.problems]);
    expect(text).not.toMatch(/ghost|hoard|poor|seen/);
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
      "package.yaml": "kind: plugin\nid: alt/weather\n",
      "t.yaml":
        "type: type\nitems:\n  - id: weather\n    fields: { effect: text }\n",
    });
    const consumer = pack({
      "package.yaml": "kind: plugin\nid: consumer\n",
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
          "kind: plugin",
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

  it("handles code Map when playing (dropping missing code or broken check + dependents) vs unchecked mode", () => {
    const dice = pack({
      "package.yaml": [
        "kind: plugin",
        "id: covel/dice",
        "items:",
        "  - { type: state, id: limit, value: 0 }",
        "  - { type: runtime, id: limit-check, at: check, on: limit, function: checkLimit }",
        "  - { type: runtime, id: check, description: Roll 1d20., input: { action: text }, function: check }",
        "  - { type: runtime, id: broken-call, description: Missing export., function: missingFn }",
      ].join("\n"),
      "code/index.js": "",
    });
    const usesDice = pack({
      "package.yaml": "kind: plugin\nid: uses-dice\nneeds: [covel/dice]\n",
      "t.yaml": [
        "type: note",
        "items:",
        "  - id: uses-note",
        "    text: Relies on dice.",
      ].join("\n"),
    });

    const missing = buildLibrary([dice, usesDice]);
    expect(missing.packages).toEqual([]);
    expect(missing.problems.map((p) => [p.package, p.file])).toEqual([
      ["covel/dice", "code/index.js"],
      ["uses-dice", "package.yaml"],
    ]);

    // A package whose check runtime cannot run must not play without it; getters are read once.
    let reads = 0;
    const changing = {
      get checkLimit() {
        return reads++ ? undefined : () => "no";
      },
      check: () => ({ ok: true }),
    };
    const throwing = {
      get checkLimit(): undefined {
        throw new Error("hidden");
      },
    };
    const once = buildLibrary([dice], {
      code: new Map([["covel/dice", changing]]),
    });
    expect(
      (
        once.runtimes.get("covel/dice#limit-check")?.fn as (
          c: unknown,
        ) => unknown
      )?.({}),
    ).toBe("no");
    // BuiltLibrary / only are no longer public on Library.
    expect(once).not.toHaveProperty("only");
    expect(restrictLibrary(once, () => true)).not.toHaveProperty("only");
    expect(extendLibrary(once, [])).not.toHaveProperty("only");
    for (const broken of [null, "code", { checkLimit: false }, {}, throwing]) {
      const lib = buildLibrary([dice, usesDice], {
        code: new Map([["covel/dice", broken as unknown as PackageCode]]),
      });
      expect(lib.packages).toEqual([]);
      expect(lib.runtimes.size).toBe(0);
    }

    const unchecked = buildLibrary([dice, usesDice], { code: "unchecked" });
    expect(unchecked.problems).toEqual([]);
    expect(unchecked.items.has("uses-dice#uses-note")).toBe(true);

    const diceCode: PackageCode = {
      check: () => ({ ok: true }),
      checkLimit: () => undefined,
      unusedHelper: () => 42,
    };
    const playing = buildLibrary([dice, usesDice], {
      code: new Map([["covel/dice", diceCode]]),
    });
    expect(playing.runtimes.has("covel/dice#check")).toBe(true);
    expect(playing.runtimes.has("covel/dice#limit-check")).toBe(true);
    expect(playing.runtimes.has("covel/dice#broken-call")).toBe(false);
    expect(playing.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "broken-call",
        field: "function",
      }),
    );
    expect(playing.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        file: "code/index.js",
        field: "unusedHelper",
      }),
    );
  });
});

describe("buildLibrary: triggers", () => {
  it("expands valid trigger refs and resolves character keys and paths", () => {
    const local = pack({
      "package.yaml": "kind: world\nid: harbor\nstart: arrival\n",
      "arrival.md": "Hi",
      "mara.md": "---\ntype: character\nid: mara\n---\nKeeper.",
      "data.yaml": [
        "type: state",
        "items:",
        "  - id: health",
        "    each: character",
        "    value: { hp: 10, wounds: [] }",
        "    fields: { hp: { min: 0, max: 10 } }",
        "    by: owner",
        "---",
        "type: trigger",
        "items:",
        "  - id: hurt-mara",
        '    when: { turn: { min: 2 }, "health[mara].hp": { max: 10 } }',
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
        { state: "harbor#health[harbor#mara].hp", test: { max: 10 } },
      ],
    });
    expect(trig.outcomes).toEqual([
      {
        do: [
          { kind: "add", state: "harbor#health[harbor#mara].hp", value: -1 },
        ],
      },
    ]);
  });

  it("notices a when that waits for a value of a locked state which nothing sets, unless code could", () => {
    const states = [
      "type: state",
      "by: owner",
      "items:",
      "  - { id: read, value: false }",
      "  - { id: told, value: false }",
      "  - { id: stage, value: 1 }",
      "  - { id: count, value: 0 }",
      "  - { id: log, value: { open: false, notes: [] } }",
      "---",
      "type: state",
      "items: [{ id: free, value: false }]",
      "---",
      "type: trigger",
      "items:",
    ];
    const stuckIn = (triggers: readonly string[], extra = {}) => {
      const lib = buildLibrary(
        [
          pack({
            "package.yaml": "kind: plugin\nid: letters\n",
            "all.yaml": [...states, ...triggers.map((t) => `  - ${t}`)].join(
              "\n",
            ),
            ...extra,
          }),
        ],
        { code: "unchecked" },
      );
      expect(lib.problems.filter((p) => p.level === "error")).toEqual([]);
      return lib.problems.map((p) => `${p.item}.${p.field} ${p.message}`);
    };
    const waits =
      "{ id: ask, event: Somebody asks, when: { read: true }, do: [{ set: { told: true } }] }";
    const after =
      "{ id: end, when: { told: true }, do: [{ tell: So it is. }] }";
    const reads =
      "{ id: open, event: A letter is read, do: [{ set: { read: true } }] }";

    // One that can never happen makes nothing possible for the next.
    expect(stuckIn([waits, after])).toEqual([
      'ask.when "when" can never hold: nothing ever gives "letters#read" such a value',
      'end.when "when" can never hold: nothing ever gives "letters#told" such a value',
    ]);
    expect(stuckIn([after, waits, reads])).toEqual([]);
    expect(stuckIn([waits], { "code/index.js": "" })).toEqual([]);

    expect(
      stuckIn([
        "{ id: self, when: { read: true }, do: [{ set: { read: true } }] }",
        "{ id: both, when: { free: true, stage: 3 }, do: [{ set: { stage: 2 } }] }",
        "{ id: neither, when: { not: { any: [{ stage: 1 }, { free: true }] } }, do: [{ tell: No. }] }",
        "{ id: inner, when: { log.open: true }, do: [{ tell: No. }] }",
      ]).map((line) => line.split(".")[0]),
    ).toEqual(["self", "both", "neither", "inner"]);

    expect(
      stuckIn([
        "{ id: grow, event: Something grows, do: [{ add: { count: 1 } }, { set: { log.open: true } }] }",
        "{ id: many, when: { count: { min: 3 } }, do: [{ tell: Many. }] }",
        "{ id: inner, when: { log.open: true }, do: [{ tell: Open. }] }",
        "{ id: whole, when: { log: { has: open } }, do: [{ tell: Yes. }] }",
        "{ id: either, when: { any: [{ read: true }, { free: true }] }, do: [{ tell: Yes. }] }",
        "{ id: not-yet, when: { not: { read: true } }, do: [{ tell: Yes. }] }",
      ]),
    ).toEqual([]);
  });

  it("points at the written field, also where entries were taken apart", () => {
    const lib = buildLibrary([
      pack({
        "package.yaml": "kind: plugin\nid: p\n",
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
      "bare cross-package state ref",
      "when: { sky: fog }\n    do: [{ tell: x }]",
      'unknown state "sky"',
    ],
  ])("drops trigger on %s", (_, body, snippet) => {
    const bad = pack({
      "package.yaml": "kind: plugin\nid: ext\nneeds: [harbor, covel/weather]\n",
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

  it("resolves place/thing refs, notices bad at and secret-at-player, and scrubs hidden refs in restrictLibrary", () => {
    const world = pack({
      "package.yaml": "kind: world\nid: w\nstart: pier\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: pier, name: Pier }",
        "  - { type: place, id: vault, name: Vault, secret: true }",
        "  - { type: character, id: mara, name: Mara, at: pier }",
        "  - { type: character, id: ghost, name: Ghost, secret: true, at: vault }",
        "  - { type: character, id: hiker, name: Hiker, at: vault }",
        "  - { type: character, id: lost, name: Lost, at: nowhere }",
        "  - { type: thing, id: lamp, stock: { player: 1, mara: 2, pier: 3 } }",
        "  - { type: thing, id: diary, secret: true, stock: { player: 1 } }",
        "  - { type: thing, id: stash, stock: { ghost: 1, pier: 2 } }",
        "  - { type: thing, id: broken, stock: { nobody: 1 } }",
        "  - { type: thing, id: wrong-kind, stock: { lamp: 1 } }",
      ].join("\n"),
    });
    const ext = pack({
      "package.yaml": "kind: plugin\nid: ext\nneeds: [w]\n",
      "items.yaml": [
        "items:",
        '  - { type: thing, id: arrow, stock: { "w#pier": 10 } }',
        '  - { type: thing, id: leak, stock: { "w#ghost": 1 } }',
      ].join("\n"),
    });

    const lib = buildLibrary([world, ext]);
    expect(lib.items.get("w#mara")).toMatchObject({ at: "w#pier" });
    expect(lib.items.get("w#lost")).toMatchObject({ at: undefined });
    expect((lib.items.get("w#lamp") as ThingItem).stock).toEqual({
      player: 1,
      "w#mara": 2,
      "w#pier": 3,
    });
    expect((lib.items.get("ext#arrow") as ThingItem).stock).toEqual({
      "w#pier": 10,
    });
    expect(lib.items.has("w#broken")).toBe(false);
    expect(lib.items.has("w#wrong-kind")).toBe(false);
    expect(lib.items.has("ext#leak")).toBe(false);

    expect(lib.problems).toContainEqual(
      expect.objectContaining({ level: "notice", item: "lost", field: "at" }),
    );
    expect(lib.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        item: "diary",
        field: "secret",
        message: expect.stringContaining("not be secret"),
      }),
    );
    expect(lib.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "broken",
        field: "stock.nobody",
      }),
    );
    expect(lib.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "leak",
        field: "stock.w#ghost",
        message: 'unknown holder "w#ghost"',
      }),
    );

    // restrictLibrary removes hidden places/characters from character.at and thing.stock.
    const pub = restrictLibrary(lib, (i) => !i.secret);
    expect(pub.items.get("w#hiker")).toMatchObject({ at: undefined });
    expect((pub.items.get("w#stash") as ThingItem).stock).toEqual({
      "w#pier": 2,
    });

    // Shared resolvePlace and resolveHolder work for both author refs and agent names.
    expect(resolvePlace(lib, "Pier")).toEqual({ ok: true, ref: "w#pier" });
    expect(resolvePlace(lib, "none", { allowNone: true })).toEqual({
      ok: true,
      ref: NONE,
    });
    expect(resolvePlace(lib, "none").ok).toBe(false);
    expect(resolvePlace(lib, "Mara").ok).toBe(false);
    expect(resolveHolder(lib, "Mara", { players: ["w#mara"] })).toEqual({
      ok: true,
      ref: PLAYER,
    });
    expect(resolveHolder(lib, "Pier", { places: false }).ok).toBe(false);
    expect(resolveHolder(lib, "Pier").ok).toBe(true);
  });

  it("enforces trigger package scope, secret opacity, by: owner read/write, has/at holder types, and reveal restrictions", () => {
    const world = pack({
      "package.yaml": "kind: world\nid: w\nstart: pier\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: pier }",
        "  - { type: place, id: vault, secret: true }",
        "  - { type: character, id: mara }",
        "  - { type: character, id: spy, secret: true }",
        "  - { type: note, id: truth, secret: true, text: Real story. }",
        "  - { type: note, id: public-note, text: Everyone knows. }",
        "  - { type: state, id: oil, value: 10 }",
        "  - { type: state, id: locked-s, value: 5, by: owner }",
        "  - { type: state, id: secret-s, value: 1, secret: true }",
        "  - { type: thing, id: rope, stock: { mara: 1, pier: 2 } }",
        "  - { type: thing, id: crown, stock: { mara: 1 }, by: owner }",
        "  - { type: thing, id: secret-t, stock: { mara: 1 }, secret: true }",
        "  - type: trigger",
        "    id: ok-world",
        "    when:",
        "      all:",
        "        - has: { who: pier, thing: rope, min: 1 }",
        "        - at: { who: mara, place: pier }",
        "    do: [{ reveal: truth }]",
        "  - type: trigger",
        "    id: world-peeks",
        '    when: { "other#flag": true }',
        "    do: [{ tell: x }]",
        "  - type: trigger",
        "    id: at-place-who",
        "    when: { at: { who: pier, place: pier } }",
        "    do: [{ tell: x }]",
        "  - type: trigger",
        "    id: has-none-who",
        "    when: { has: { who: none, thing: rope } }",
        "    do: [{ tell: x }]",
        "  - type: trigger",
        "    id: reveal-public",
        "    when: { turn: 1 }",
        "    do: [{ reveal: public-note }]",
        "  - type: trigger",
        "    id: reveal-trigger",
        "    secret: true",
        "    when: { turn: 1 }",
        "    do: [{ reveal: reveal-trigger }]",
      ].join("\n"),
    });
    const other = pack({
      "package.yaml": "kind: plugin\nid: other\n",
      "items.yaml": [
        "items:",
        "  - { type: state, id: flag, value: true }",
        "  - { type: note, id: other-sec, secret: true, text: hidden }",
      ].join("\n"),
    });
    const ext = pack({
      "package.yaml": "kind: plugin\nid: ext\nneeds: [w]\n",
      "items.yaml": [
        "items:",
        "  - { type: type, id: custom, fields: { note: text } }",
        "  - { type: note, id: ext-sec, secret: true, text: own secret }",
        // Allowed: read locked state/thing, check has on place, check at on character, reveal own secret.
        "  - type: trigger",
        "    id: ok",
        "    when:",
        "      all:",
        '        - "w#locked-s": 5',
        '        - has: { who: "w#pier", thing: "w#crown" }',
        '        - at: { who: "w#mara", place: "w#pier" }',
        "    do:",
        '      - give: { thing: "w#rope", from: "w#mara", to: player }',
        "      - reveal: ext-sec",
        // Forbidden: outside needs.
        "  - type: trigger",
        "    id: no-need-state",
        '    when: { "other#flag": true }',
        "    do: [{ tell: x }]",
        // Forbidden: secret items of needs package report as unknown (no leak).
        "  - type: trigger",
        "    id: secret-state",
        '    when: { "w#secret-s": 1 }',
        "    do: [{ tell: x }]",
        "  - type: trigger",
        "    id: secret-thing",
        "    when: { turn: 1 }",
        '    do: [{ give: { thing: "w#secret-t", from: "w#mara", to: player } }]',
        "  - type: trigger",
        "    id: secret-has",
        '    when: { has: { who: "w#spy", thing: "w#secret-t" } }',
        "    do: [{ tell: x }]",
        "  - type: trigger",
        "    id: secret-at",
        '    when: { at: { who: "w#spy", place: "w#vault" } }',
        "    do: [{ tell: x }]",
        // Allowed: locked thing and locked state of needs package in plugin triggers.
        "  - type: trigger",
        "    id: locked-thing",
        "    when: { turn: 1 }",
        '    do: [{ give: { thing: "w#crown", from: "w#mara", to: player } }, { set: { "w#locked-s": 9 } }]',
        // Forbidden: reveal another package's item or a type.
        "  - type: trigger",
        "    id: reveal-foreign",
        "    when: { turn: 1 }",
        '    do: [{ reveal: "w#truth" }]',
        "  - type: trigger",
        "    id: reveal-type",
        "    when: { turn: 1 }",
        "    do: [{ reveal: custom }]",
      ].join("\n"),
    });

    const lib = buildLibrary([world, other, ext], { code: "unchecked" });
    expect(lib.items.has("w#ok-world")).toBe(true);
    expect(lib.items.has("ext#ok")).toBe(true);
    expect(lib.items.has("ext#locked-thing")).toBe(true);
    for (const bad of [
      "w#world-peeks",
      "w#at-place-who",
      "w#has-none-who",
      "w#reveal-public",
      "w#reveal-trigger",
      "ext#no-need-state",
      "ext#secret-state",
      "ext#secret-thing",
      "ext#secret-has",
      "ext#secret-at",
      "ext#reveal-foreign",
      "ext#reveal-type",
    ]) {
      expect(lib.items.has(bad), `expected ${bad} dropped`).toBe(false);
    }

    const msgOf = (item: string) =>
      lib.problems.find((p) => p.item === item)?.message ?? "";
    expect(msgOf("world-peeks")).toContain("world trigger cannot reference");
    expect(msgOf("at-place-who")).toContain("not a character");
    expect(msgOf("has-none-who")).toContain('"none" is not a holder');
    expect(msgOf("reveal-public")).toContain("not secret");
    expect(msgOf("reveal-trigger")).toContain("cannot target a trigger");
    expect(msgOf("no-need-state")).toContain('not in "needs"');
    expect(msgOf("secret-state")).toBe('unknown state "w#secret-s"');
    expect(msgOf("secret-thing")).toBe('unknown thing "w#secret-t"');
    expect(
      lib.problems.filter((p) => p.item === "secret-has").map((p) => p.message),
    ).toEqual(['unknown thing "w#secret-t"', 'unknown holder "w#spy"']);
    expect(
      lib.problems.filter((p) => p.item === "secret-at").map((p) => p.message),
    ).toEqual(['unknown character "w#spy"', 'unknown place "w#vault"']);
    expect(msgOf("reveal-foreign")).toContain('only target an item of "ext"');
    expect(msgOf("reveal-type")).toContain("cannot target a type");
  });

  it("keeps start within its own world, hides foreign secrets from about hints, and rejects multiple active worlds even without start", () => {
    const ext = pack({
      "package.yaml": "kind: plugin\nid: ext\nlanguage: German\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: hidden, secret: true }",
      ].join("\n"),
    });
    const worldForeignStart = pack({
      "package.yaml":
        "kind: world\nid: w\nlanguage: French\nstart: ext#hidden\n",
    });
    const lib1 = buildLibrary([worldForeignStart, ext]);
    expect(lib1.start).toBeUndefined();
    expect(lib1.problems).toContainEqual(
      expect.objectContaining({ level: "error", package: "w", field: "start" }),
    );

    const worldTypoStart = pack({
      "package.yaml": "kind: world\nid: w\nstart: ext#hideut\n",
    });
    const lib2 = buildLibrary([worldTypoStart, ext]);
    expect(lib2.start).toBeUndefined();
    expect(JSON.stringify(lib2.problems)).not.toContain("ext#hidden");

    // Foreign `about` typo must never hint a secret item of another package, while own package still hints.
    const worldSecret = pack({
      "package.yaml": "kind: world\nid: w\nstart: pier\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: pier }",
        "  - { type: thing, id: ledger, secret: true }",
        "  - { type: note, id: own-typo, about: ledgr }",
      ].join("\n"),
    });
    const snoopPlugin = pack({
      "package.yaml": "kind: plugin\nid: snoop\nneeds: [w]\n",
      "items.yaml": [
        "items:",
        '  - { type: note, id: peek, about: "w#ledgr" }',
      ].join("\n"),
    });
    const lib3 = buildLibrary([worldSecret, snoopPlugin]);
    const peekProblem = lib3.problems.find((p) => p.item === "peek");
    expect(peekProblem?.hint).toBeUndefined();
    const ownProblem = lib3.problems.find((p) => p.item === "own-typo");
    expect(ownProblem?.hint).toContain("w#ledger");

    // Two active worlds: error and no start even if one world lacks `start`.
    const wMissingStart = pack({
      "package.yaml": "kind: world\nid: w2\n",
      "a.md": "---\nid: a\n---\nHi.",
    });
    const wValid = pack({
      "package.yaml": "kind: world\nid: w1\nstart: s\n",
      "s.md": "---\nid: s\n---\nStart.",
    });
    const lib4 = buildLibrary([wMissingStart, wValid]);
    expect(lib4.start).toBeUndefined();
    expect(
      lib4.problems.some(
        (p) =>
          p.level === "error" &&
          p.message.includes("w1") &&
          p.message.includes("w2"),
      ),
    ).toBe(true);
  });

  it("resolves __proto__ holder in stock and makes secret things starting with player public for plugin triggers", () => {
    const worldWithProto = pack({
      "package.yaml": "kind: world\nid: w\nstart: pier\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: pier }",
        "  - { type: character, id: __proto__ }",
        "  - { type: thing, id: badge, stock: { __proto__: 3 } }",
        "  - { type: thing, id: diary, secret: true, stock: { player: 1 } }",
      ].join("\n"),
    });
    const ext = pack({
      "package.yaml": "kind: plugin\nid: ext\nneeds: [w]\n",
      "items.yaml": [
        "items:",
        "  - type: trigger",
        "    id: take-diary",
        "    when: { turn: 2 }",
        '    do: [{ give: { thing: "w#diary", from: player, to: "w#pier" } }]',
      ].join("\n"),
    });
    const lib = buildLibrary([worldWithProto, ext]);
    expect((lib.items.get("w#badge") as ThingItem).stock).toEqual({
      "w#__proto__": 3,
    });
    expect(lib.items.get("w#diary")?.secret).toBe(false);
    expect(lib.items.has("ext#take-diary")).toBe(true);
    expect(lib.problems.filter((p) => p.level === "error")).toEqual([]);
    expect(lib.problems).toContainEqual(
      expect.objectContaining({
        level: "notice",
        item: "diary",
        field: "secret",
      }),
    );

    // Without the `__proto__` character, `stock: { __proto__: 3 }` must error instead of vanishing!
    const missingProto = pack({
      "package.yaml": "kind: world\nid: w\nstart: pier\n",
      "items.yaml": [
        "items:",
        "  - { type: place, id: pier }",
        "  - { type: thing, id: badge, stock: { __proto__: 3 } }",
      ].join("\n"),
    });
    const libMissing = buildLibrary([missingProto]);
    expect(libMissing.items.has("w#badge")).toBe(false);
    expect(libMissing.problems).toContainEqual(
      expect.objectContaining({
        level: "error",
        item: "badge",
        field: "stock.__proto__",
      }),
    );
  });
});
