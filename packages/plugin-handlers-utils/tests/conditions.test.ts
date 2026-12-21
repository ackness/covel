import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  CONDITION_OPERATORS,
  CONDITION_PATH_MAX_DEPTH,
  NUMERIC_CONDITION_OPERATORS,
  compareCondition,
  compareCondition3,
  conditionFingerprint,
  outcomeConditionFingerprint,
  conditionOperatorOf,
  evalAnd3,
  evalNot3,
  evalOr3,
  evaluateConditionTree3,
  parseConditionPath,
  readConditionPath,
  readConditionPathStrict,
  type ConditionOperator,
  type ConditionStatus3,
} from "../src/conditions.js";

describe("readConditionPath", () => {
  const value = { items: [{ "dot.key": { score: 3 } }], absent: null };

  it.each([
    ["items.0", { "dot.key": { score: 3 } }],
    [["items", 0, "dot.key", "score"], 3],
    [["items", "0", "dot.key"], { score: 3 }],
    ["", value],
    [[], value],
    [undefined, value],
    ["items.9", undefined],
    ["items.bad", undefined],
    ["missing.score", undefined],
    ["absent.score", undefined],
    [["items", 0, "dot.key", "score", "more"], undefined],
  ] as const)("reads %j", (path, expected) => {
    expect(readConditionPath(value, path)).toEqual(expected);
  });

  it.each([null, undefined, false, 0, "text"])(
    "cannot traverse the primitive %j",
    (value) => {
      expect(readConditionPath(value, "field")).toBeUndefined();
      expect(readConditionPath(value, [])).toBe(value);
    },
  );
});

describe("parseConditionPath", () => {
  it("accepts undefined, dot paths, and segment arrays up to max depth", () => {
    expect(parseConditionPath(undefined)).toEqual({ ok: true, segments: [] });
    expect(parseConditionPath([])).toEqual({ ok: true, segments: [] });
    expect(parseConditionPath("a.b.c")).toEqual({
      ok: true,
      segments: ["a", "b", "c"],
    });
    expect(parseConditionPath(["items", 0, "dot.key"])).toEqual({
      ok: true,
      segments: ["items", 0, "dot.key"],
    });
    const maxSegments = Array.from(
      { length: CONDITION_PATH_MAX_DEPTH },
      (_, i) => `k${i}`,
    );
    expect(parseConditionPath(maxSegments)).toEqual({
      ok: true,
      segments: maxSegments,
    });
  });

  it.each([
    ["empty string", ""],
    ["leading dot", ".a"],
    ["trailing dot", "position."],
    ["double dot", "a..b"],
    ["empty array segment", ["a", ""]],
    ["negative index", ["items", -1]],
    ["float index", ["items", 1.5]],
    ["NaN index", ["items", Number.NaN]],
    ["non-string/number segment", ["items", null as unknown as string]],
    ["__proto__ string", "__proto__.polluted"],
    ["prototype string", "a.prototype.b"],
    ["constructor string", "constructor"],
    ["__proto__ array", ["a", "__proto__"]],
    ["exceeds depth string", Array(CONDITION_PATH_MAX_DEPTH + 1).fill("a").join(".")],
    ["exceeds depth array", Array(CONDITION_PATH_MAX_DEPTH + 1).fill("a")],
  ])("rejects invalid path (%s)", (_label, invalidPath) => {
    const parsed = parseConditionPath(invalidPath as never);
    expect(parsed.ok).toBe(false);
  });
});

describe("readConditionPathStrict", () => {
  it("distinguishes unavailable container, invalid path, missing property, and explicit null", () => {
    expect(readConditionPathStrict(undefined, "a")).toMatchObject({
      containerAvailable: false,
    });
    expect(readConditionPathStrict({ a: 1 }, "a..b")).toMatchObject({
      containerAvailable: false,
    });
    expect(readConditionPathStrict({ a: 1 }, "__proto__")).toMatchObject({
      containerAvailable: false,
    });
    expect(readConditionPathStrict({ a: null }, "a")).toEqual({
      containerAvailable: true,
      found: true,
      value: null,
    });
    expect(readConditionPathStrict({ a: null }, "a.b")).toEqual({
      containerAvailable: true,
      found: false,
    });
    expect(readConditionPathStrict({ a: 1 }, "missing")).toEqual({
      containerAvailable: true,
      found: false,
    });
  });

  it("uses Object.hasOwn only and validates array bounds strictly", () => {
    const proto = { inherited: "secret" };
    const child = Object.create(proto) as Record<string, unknown>;
    child.own = "ok";
    expect(readConditionPathStrict(child, "own")).toEqual({
      containerAvailable: true,
      found: true,
      value: "ok",
    });
    expect(readConditionPathStrict(child, "inherited")).toEqual({
      containerAvailable: true,
      found: false,
    });
    expect(readConditionPathStrict(child, "toString")).toEqual({
      containerAvailable: true,
      found: false,
    });

    const arr = ["zero", "one"];
    expect(readConditionPathStrict(arr, "0")).toEqual({
      containerAvailable: true,
      found: true,
      value: "zero",
    });
    expect(readConditionPathStrict(arr, [1])).toEqual({
      containerAvailable: true,
      found: true,
      value: "one",
    });
    expect(readConditionPathStrict(arr, "01")).toEqual({
      containerAvailable: true,
      found: false,
    });
    expect(readConditionPathStrict(arr, "2")).toEqual({
      containerAvailable: true,
      found: false,
    });
    expect(readConditionPathStrict(arr, "length")).toEqual({
      containerAvailable: true,
      found: false,
    });
  });
});

describe("compareCondition3", () => {
  const unavailable = { containerAvailable: false as const, reason: "missing" };
  const missing = { containerAvailable: true as const, found: false as const };
  const undef = {
    containerAvailable: true as const,
    found: true as const,
    value: undefined,
  };
  const explicitNull = {
    containerAvailable: true as const,
    found: true as const,
    value: null,
  };
  const val = (value: unknown) => ({
    containerAvailable: true as const,
    found: true as const,
    value,
  });

  it("returns undecided for every operator when container is unavailable", () => {
    for (const op of CONDITION_OPERATORS) {
      expect(compareCondition3(op, unavailable, op === "exists" ? false : 1)).toBe(
        "undecided",
      );
    }
  });

  it("never lets missing or undefined values satisfy notEquals, equals, in, or numeric ops", () => {
    for (const lookup of [missing, undef]) {
      expect(compareCondition3("notEquals", lookup, "walking")).toBe("undecided");
      expect(compareCondition3("equals", lookup, "walking")).toBe("undecided");
      expect(compareCondition3("in", lookup, ["walking"])).toBe("undecided");
      expect(compareCondition3("gte", lookup, 0)).toBe("undecided");
      expect(compareCondition3("gt", lookup, 0)).toBe("undecided");
      expect(compareCondition3("lte", lookup, 10)).toBe("undecided");
      expect(compareCondition3("lt", lookup, 10)).toBe("undecided");
      expect(compareCondition3("exists", lookup, true)).toBe("false");
      expect(compareCondition3("exists", lookup, false)).toBe("true");
    }
  });

  it("compares explicit null via JSON equality and treats it as absent for exists and numeric ops", () => {
    expect(compareCondition3("equals", explicitNull, null)).toBe("true");
    expect(compareCondition3("notEquals", explicitNull, null)).toBe("false");
    expect(compareCondition3("notEquals", explicitNull, "x")).toBe("true");
    expect(compareCondition3("in", explicitNull, [null, "a"])).toBe("true");
    expect(compareCondition3("in", explicitNull, ["a"])).toBe("false");
    expect(compareCondition3("exists", explicitNull, true)).toBe("false");
    expect(compareCondition3("exists", explicitNull, false)).toBe("true");
    expect(compareCondition3("gte", explicitNull, 0)).toBe("undecided");
  });

  it("rejects non-finite numbers and non-array `in` operands as undecided", () => {
    expect(compareCondition3("in", val("a"), "a")).toBe("undecided");
    for (const op of NUMERIC_CONDITION_OPERATORS) {
      expect(compareCondition3(op, val(Number.NaN), 1)).toBe("undecided");
      expect(compareCondition3(op, val(1), Number.POSITIVE_INFINITY)).toBe(
        "undecided",
      );
      expect(compareCondition3(op, val("3"), 2)).toBe("undecided");
      expect(compareCondition3(op, val(3), "2")).toBe("undecided");
    }
    expect(compareCondition3("gte", val(3), 3)).toBe("true");
    expect(compareCondition3("gt", val(3), 3)).toBe("false");
    expect(compareCondition3("lte", val(3), 3)).toBe("true");
    expect(compareCondition3("lt", val(2), 3)).toBe("true");
  });
});

describe("Kleene 3-valued logic and evaluateConditionTree3", () => {
  const values: ConditionStatus3[] = ["true", "false", "undecided"];

  it("implements the full Kleene truth tables for not, and, or", () => {
    expect(evalNot3("true")).toBe("false");
    expect(evalNot3("false")).toBe("true");
    expect(evalNot3("undecided")).toBe("undecided");

    const expectedAnd: Record<ConditionStatus3, Record<ConditionStatus3, ConditionStatus3>> = {
      true: { true: "true", false: "false", undecided: "undecided" },
      false: { true: "false", false: "false", undecided: "false" },
      undecided: { true: "undecided", false: "false", undecided: "undecided" },
    };
    const expectedOr: Record<ConditionStatus3, Record<ConditionStatus3, ConditionStatus3>> = {
      true: { true: "true", false: "true", undecided: "true" },
      false: { true: "true", false: "false", undecided: "undecided" },
      undecided: { true: "true", false: "undecided", undecided: "undecided" },
    };
    for (const a of values) {
      for (const b of values) {
        expect(evalAnd3([a, b])).toBe(expectedAnd[a][b]);
        expect(evalOr3([a, b])).toBe(expectedOr[a][b]);
      }
    }
  });

  it("short-circuits `all` on false and `any` on true without invoking later leaves", () => {
    const resolver = vi.fn((leaf: Readonly<Record<string, unknown>>) => leaf.s as ConditionStatus3);
    expect(
      evaluateConditionTree3({ all: [{ s: "false" }, { s: "true" }] }, resolver).status,
    ).toBe("false");
    expect(resolver).toHaveBeenCalledTimes(1);

    resolver.mockClear();
    expect(
      evaluateConditionTree3({ any: [{ s: "true" }, { s: "false" }] }, resolver).status,
    ).toBe("true");
    expect(resolver).toHaveBeenCalledTimes(1);

    resolver.mockClear();
    expect(
      evaluateConditionTree3({ all: [{ s: "undecided" }, { s: "false" }] }, resolver).status,
    ).toBe("false");
    expect(resolver).toHaveBeenCalledTimes(2);
  });

  it("enforces maxDepth and maxNodes bounds", () => {
    let deep: Record<string, unknown> = { s: "true" };
    for (let i = 0; i < 6; i++) deep = { not: deep };
    const depthRes = evaluateConditionTree3(
      deep,
      (leaf) => leaf.s as ConditionStatus3,
      { maxDepth: 4 },
    );
    expect(depthRes.status).toBe("undecided");
    expect(depthRes.issues[0]).toContain("maximum depth");

    const wide = { all: Array.from({ length: 10 }, () => ({ s: "true" })) };
    const nodesRes = evaluateConditionTree3(
      wide,
      (leaf) => leaf.s as ConditionStatus3,
      { maxNodes: 5 },
    );
    expect(nodesRes.status).toBe("undecided");
    expect(nodesRes.issues[0]).toContain("maximum node count");
  });
});

describe("conditionFingerprint", () => {
  it("binds outcomes to the localized question, including its default action and label", () => {
    const option = { text: "Take", when: { turnGte: 2 } };
    const reward = {
      title: "Coin",
      outcome: { "en-US": "Taken?", "ja-JP": "受け取った？" },
    };
    const fingerprint = (target: Record<string, unknown>, action = option) =>
      outcomeConditionFingerprint("Ready?", action, target, "ja-JP");
    expect(fingerprint(reward)).toBe(fingerprint({ outcome: "受け取った？" }));
    expect(fingerprint(reward)).not.toBe(fingerprint({ outcome: "売った？" }));
    expect(fingerprint(reward)).not.toBe(
      fingerprint(reward, { ...option, when: { turnGte: 3 } }),
    );
    const implicit = { title: "Coin" };
    expect(fingerprint(implicit)).not.toBe(fingerprint({ title: "Key" }));
    expect(fingerprint(implicit)).not.toBe(
      fingerprint(implicit, { ...option, text: "Sell" }),
    );
  });

  it("matches standard SHA-256 over canonical JSON and is invariant to object key order", () => {
    const a = { dimension: "walkers", path: "position", notEquals: "walking" };
    const b = { notEquals: "walking", dimension: "walkers", path: "position" };
    const fpA = conditionFingerprint(a, "en-US");
    const fpB = conditionFingerprint(b, "en-US");
    expect(fpA).toBe(fpB);
    expect(fpA).toMatch(/^[0-9a-f]{64}$/);
    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          dimension: "walkers",
          notEquals: "walking",
          path: "position",
        }),
      )
      .digest("hex");
    expect(fpA).toBe(expected);
  });

  it("changes when condition logic or localized judge text changes", () => {
    const base = {
      all: [
        { dimension: "caseBoard", path: "letter.status", equals: "corroborated" },
        {
          id: "hesitates",
          judge: {
            "en-US": "Su Yao hesitates about the archive.",
            "zh-CN": "苏瑶谈到档案馆时犹豫了。",
          },
        },
      ],
    };
    const editedZh = {
      ...base,
      all: [
        base.all[0],
        {
          id: "hesitates",
          judge: {
            "en-US": "Su Yao hesitates about the archive.",
            "zh-CN": "苏瑶在被问及档案馆时回避了视线。",
          },
        },
      ],
    };
    // Editing Chinese text changes zh-CN fingerprint, while en-US stays unchanged.
    expect(conditionFingerprint(base, "zh-CN")).not.toBe(
      conditionFingerprint(editedZh, "zh-CN"),
    );
    expect(conditionFingerprint(base, "en-US")).toBe(
      conditionFingerprint(editedZh, "en-US"),
    );
    // Different locales resolve to different fingerprints.
    expect(conditionFingerprint(base, "en-US")).not.toBe(
      conditionFingerprint(base, "zh-CN"),
    );
    // Shorthand locale map judge leaf also resolves per locale.
    const shorthand = {
      "en-US": "The captain lies.",
      "zh-CN": "船长说了谎。",
    };
    const shorthandEdited = {
      "en-US": "The captain lies.",
      "zh-CN": "船长隐瞒了真相。",
    };
    expect(conditionFingerprint(shorthand, "zh-CN")).not.toBe(
      conditionFingerprint(shorthandEdited, "zh-CN"),
    );
    expect(conditionFingerprint(shorthand, "en-US")).toBe(
      conditionFingerprint(shorthandEdited, "en-US"),
    );
  });
});

describe("compareCondition", () => {
  it.each<[ConditionOperator, unknown, unknown, boolean]>([
    ["equals", { a: 1, b: [2] }, { b: [2], a: 1 }, true],
    ["equals", [1, 2], [2, 1], false],
    ["equals", 1, "1", false],
    ["notEquals", { a: 1 }, { a: 1 }, false],
    ["notEquals", { a: 1 }, { a: 2 }, true],
    ["in", { a: [1] }, [0, { a: [1] }], true],
    ["in", 1, ["1"], false],
    ["in", 1, "1", false],
    ["gte", 3, 3, true],
    ["gte", 2, 3, false],
    ["gt", 4, 3, true],
    ["gt", 3, 3, false],
    ["lte", 3, 3, true],
    ["lte", 4, 3, false],
    ["lt", 2, 3, true],
    ["lt", 3, 3, false],
    ["exists", false, true, true],
    ["exists", 0, true, true],
    ["exists", "", true, true],
    ["exists", undefined, true, false],
    ["exists", null, true, false],
    ["exists", undefined, false, true],
    ["exists", null, false, true],
    ["exists", 0, false, false],
    ["exists", 1, undefined, true],
  ])("%s(%j, %j) is %j", (operator, actual, expected, result) => {
    expect(compareCondition(operator, actual, expected)).toBe(result);
  });

  it.each(NUMERIC_CONDITION_OPERATORS)(
    "%s requires a numeric actual and preserves bound coercion",
    (operator) => {
      for (const value of ["3", null, undefined, false, {}, NaN])
        expect(compareCondition(operator, value, 3)).toBe(false);
      expect(compareCondition(operator, 3, "2")).toBe(
        compareCondition(operator, 3, 2),
      );
    },
  );

  it("rejects an unknown operator at runtime and in TypeScript", () => {
    // @ts-expect-error Unknown operators are not part of the public type.
    expect(compareCondition("unknown", 1, 1)).toBe(false);
  });
});

describe("conditionOperatorOf", () => {
  it.each(CONDITION_OPERATORS)(
    "recognizes %s even with an undefined operand",
    (operator) => {
      expect(
        conditionOperatorOf({ source: "example", [operator]: undefined }),
      ).toBe(operator);
    },
  );

  it.each([{}, { unknown: true }, { equals: 1, gt: 0 }])(
    "rejects a leaf without exactly one operator: %j",
    (leaf) => expect(conditionOperatorOf(leaf)).toBeNull(),
  );

  it("ignores inherited operators", () => {
    const leaf: Record<string, unknown> = Object.create({ equals: 1 });
    expect(conditionOperatorOf(leaf)).toBeNull();
    leaf.exists = false;
    expect(conditionOperatorOf(leaf)).toBe("exists");
  });
});
