import { describe, expect, it } from "vitest";
import { applyChange, misfit, sameJson, toJson } from "../src/values.js";
import { formatRef, idFromName, parseRef } from "../src/refs.js";
import type { ValueSpec } from "../src/types.js";

const oil: ValueSpec = { kind: "number", min: 0, max: 100 };
const health: ValueSpec = {
  kind: "record",
  fields: {
    hp: { spec: { kind: "number", min: 0, max: 10 }, optional: false },
    wounds: { spec: { kind: "list" }, optional: false },
  },
};

describe("applyChange", () => {
  it("stops an addition at the limit and says so", () => {
    expect(applyChange(oil, 3, [], { add: -5 })).toEqual({
      ok: true,
      value: 0,
      note: "stopped at the limit 0",
    });
  });

  it("refuses to set past a limit", () => {
    expect(applyChange(oil, 3, [], { set: 101 })).toEqual({
      ok: false,
      reason: "must be at most 100",
    });
  });

  it("changes one field and keeps the others", () => {
    expect(
      applyChange(health, { hp: 9, wounds: ["cut"] }, ["hp"], { add: -4 }),
    ).toEqual({ ok: true, value: { hp: 5, wounds: ["cut"] } });
  });

  it.each([
    [["mp"], { set: 1 }, 'has no field "mp"; it has: hp, wounds'],
    [
      ["hp"],
      { push: 1 },
      'field "hp" is a number; push and remove work on lists',
    ],
    [
      ["hp"],
      { set: 1, add: 1 },
      'field "hp" needs exactly one of set, add, push, remove',
    ],
    [["wounds"], { remove: "burn" }, 'field "wounds" does not hold "burn"'],
  ])("explains why %j %j is refused", (path, operation, reason) => {
    expect(applyChange(health, { hp: 9, wounds: [] }, path, operation)).toEqual(
      {
        ok: false,
        reason,
      },
    );
  });

  it("removes a record from a list by name", () => {
    expect(
      applyChange({ kind: "list" }, [{ name: "rope" }, "lamp"], [], {
        remove: "rope",
      }),
    ).toEqual({ ok: true, value: ["lamp"] });
  });

  it("grows an open record, and keeps odd keys as plain data", () => {
    const open: ValueSpec = { kind: "record" };
    expect(applyChange(open, {}, ["visits"], { set: 1 })).toEqual({
      ok: true,
      value: { visits: 1 },
    });
    const odd = applyChange(open, {}, ["__proto__"], { set: { admin: true } });
    expect(odd.ok && Object.keys(odd.value as object)).toEqual(["__proto__"]);
    expect(({} as { admin?: boolean }).admin).toBeUndefined();
  });
});

describe("applyChange on incomplete or unexpected values", () => {
  it("does not start a record with fields missing", () => {
    expect(applyChange(health, null, ["hp"], { set: 4 })).toEqual({
      ok: false,
      reason: 'field "wounds" is missing',
    });
  });

  it("does not replace a list by reaching into it", () => {
    expect(
      applyChange({ kind: "record" }, { bag: ["gem"] }, ["bag", "tag"], {
        set: true,
      }),
    ).toEqual({
      ok: false,
      reason: 'field "bag" is not a record, so it has no "tag"',
    });
  });

  it("refuses a path that no value could have", () => {
    const path = Array.from({ length: 6000 }, () => "x");
    expect(applyChange({ kind: "record" }, {}, path, { set: 1 }).ok).toBe(
      false,
    );
  });

  it("prefers an id over a name when it removes", () => {
    const key = { id: "key", name: "rope" };
    const rope = { id: "rope", name: "Red cord" };
    expect(
      applyChange({ kind: "list" }, [key, rope], [], { remove: "rope" }),
    ).toEqual({ ok: true, value: [key] });
  });
});

describe("toJson", () => {
  it("copies, so that later edits outside change nothing", () => {
    const outside = { hp: 1, wounds: ["cut"] };
    const inside = toJson(outside);
    outside.wounds.push("burn");
    expect(inside).toEqual({ ok: true, value: { hp: 1, wounds: ["cut"] } });
  });

  const circular: unknown[] = [];
  circular.push(circular);
  it.each([
    ["an endless number", { n: [Infinity] }],
    ["a date", { at: new Date(0) }],
    ["a big integer", [1n]],
    ["a function", { run: () => 1 }],
    ["a circle", circular],
  ])("refuses %s", (_, value) => {
    expect(toJson(value).ok).toBe(false);
  });
});

describe("misfit", () => {
  it("accepts optional fields that are absent", () => {
    const spec: ValueSpec = {
      kind: "record",
      fields: { note: { spec: { kind: "text" }, optional: true } },
    };
    expect(misfit(spec, {})).toBeUndefined();
    expect(misfit(spec, { note: 1 })).toBe('field "note" must be text');
  });

  it("does not take inherited properties for fields", () => {
    const text = { kind: "text" } as const;
    const needed: ValueSpec = {
      kind: "record",
      fields: Object.fromEntries([
        ["__proto__", { spec: { kind: "record" }, optional: false }],
      ]),
    };
    expect(misfit(needed, {})).toBe('field "__proto__" is missing');
    const optional: ValueSpec = {
      kind: "record",
      fields: { constructor: { spec: text, optional: true } } as never,
    };
    expect(misfit(optional, {})).toBeUndefined();
  });

  it("limits what nobody described", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 9; i++) deep = [deep];
    expect(misfit({ kind: "list" }, deep as never)).toContain("nested deeper");
  });
});

describe("sameJson", () => {
  it("ignores the order of keys, not of entries", () => {
    expect(sameJson({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(sameJson([1, 2], [2, 1])).toBe(false);
  });
});

describe("refs", () => {
  it.each([
    "灯油",
    "mist-harbor#lamp-oil",
    "covel/weather#sky",
    "trust[mist-harbor#mara]",
    "health[mara].hp",
    "trust[*]",
    "trust[Old Tom]",
  ])("reads and writes %s", (text) => {
    expect(formatRef(parseRef(text)!)).toBe(text);
  });

  it.each([
    "",
    "a b",
    "#x",
    "Team/pack#x",
    "a.b[c]",
    "a[]",
    "a[  ]",
    "a[b[c]",
    "a[b#c#d]",
    "a" + ".x".repeat(6000),
    "a." + "x".repeat(129),
  ])("refuses %j", (text) => {
    expect(parseRef(text)).toBeUndefined();
  });

  it("makes an ID from a name", () => {
    expect(idFromName("  Old Lighthouse! ")).toBe("old-lighthouse");
    expect(idFromName("雾 港")).toBe("雾-港");
  });
});
