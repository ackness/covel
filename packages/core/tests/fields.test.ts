import { describe, expect, it } from "vitest";
import { fieldsToJsonSchema, readFields } from "../src/items/index.js";
import type { Json } from "../src/types.js";

describe("readFields", () => {
  it("reads kind shorthands, limits, optionals and nested records", () => {
    const res = readFields({
      action: "text",
      difficulty: { options: ["easy", "normal", "hard"], optional: true },
      bonus: { min: -5, max: 5, optional: true },
      loud: "flag",
      tags: { kind: "list", max: 4 },
      meta: {
        fields: {
          note: "text",
          weight: { kind: "number", min: 0 },
        },
      },
    });
    expect(res).toEqual({
      ok: true,
      fields: {
        action: { spec: { kind: "text" }, optional: false },
        difficulty: {
          spec: { kind: "text", options: ["easy", "normal", "hard"] },
          optional: true,
        },
        bonus: {
          spec: { kind: "number", min: -5, max: 5 },
          optional: true,
        },
        loud: { spec: { kind: "flag" }, optional: false },
        tags: { spec: { kind: "list", max: 4 }, optional: false },
        meta: {
          spec: {
            kind: "record",
            fields: {
              note: { spec: { kind: "text" }, optional: false },
              weight: { spec: { kind: "number", min: 0 }, optional: false },
            },
          },
          optional: false,
        },
      },
    });
  });

  it.each<[string, Json, string, string?]>([
    ["non-record root", "text", "must be a record", undefined],
    [
      "unknown kind with near-miss hint",
      { x: "numbre" },
      'did you mean "number"?',
      "x",
    ],
    [
      "unknown option with near-miss hint",
      { x: { kind: "number", mni: 0 } },
      'did you mean "min"?',
      "x.mni",
    ],
    [
      "min greater than max",
      { x: { kind: "number", min: 10, max: 5 } },
      "cannot exceed max",
      "x.min",
    ],
    [
      "min on text",
      { x: { kind: "text", min: 1 } },
      'cannot be used with kind "text"',
      "x.min",
    ],
    [
      "empty options",
      { x: { kind: "text", options: [] } },
      "non-empty list",
      "x.options",
    ],
    ["only max without kind", { x: { max: 5 } }, 'needs "kind"', "x.kind"],
    [
      "negative list max",
      { x: { kind: "list", max: -1 } },
      "at least 0",
      "x.max",
    ],
    [
      "fractional list max",
      { x: { kind: "list", max: 1.5 } },
      "whole number",
      "x.max",
    ],
    [
      "invalid field name",
      { "bad name": "text" },
      "invalid field name",
      "bad name",
    ],
  ])("refuses %s", (_, input, snippet, field) => {
    const res = readFields(input);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain(snippet);
      expect(res.field).toBe(field);
    }
  });

  it("copies external input and rejects non-JSON values", () => {
    const opts = ["a", "b"];
    const res = readFields({ pick: { options: opts } });
    opts.push("mutated");
    expect(res.ok && res.fields.pick?.spec).toEqual({
      kind: "text",
      options: ["a", "b"],
    });
    expect(readFields({ bad: { kind: "number", min: Infinity } }).ok).toBe(
      false,
    );
  });
});

describe("fieldsToJsonSchema", () => {
  it("produces an object schema with required and nested constraints", () => {
    const parsed = readFields({
      action: "text",
      difficulty: { options: ["easy", "hard"], optional: true },
      bonus: { kind: "number", min: -5, max: 5, optional: true },
      flags: "flag",
      tags: { kind: "list", max: 3 },
      open: "record",
      closed: { fields: { hp: { kind: "number", min: 0, max: 10 } } },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(fieldsToJsonSchema(parsed.fields)).toEqual({
      type: "object",
      properties: {
        action: { type: "string" },
        difficulty: { type: "string", enum: ["easy", "hard"] },
        bonus: { type: "number", minimum: -5, maximum: 5 },
        flags: { type: "boolean" },
        tags: { type: "array", maxItems: 3 },
        open: { type: "object", additionalProperties: true },
        closed: {
          type: "object",
          properties: { hp: { type: "number", minimum: 0, maximum: 10 } },
          required: ["hp"],
          additionalProperties: false,
        },
      },
      required: ["action", "flags", "tags", "open", "closed"],
      additionalProperties: false,
    });
  });
});
