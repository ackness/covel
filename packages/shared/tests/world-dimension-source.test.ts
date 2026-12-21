import { describe, expect, it } from "vitest";
import { Ajv } from "ajv";
import {
  validateWorldManifest,
  worldDimensionsSchema,
  DIMENSION_MAX_NODES,
} from "../src/index.js";
import { buildManifestJsonSchemas } from "../scripts/generate-json-schemas.js";

const manifest = {
  id: "harbor",
  name: "Harbor",
  summary: "A harbor.",
  defaultLocale: "en-US",
};
const dimensions = {
  alarm: {
    name: "Alarm",
    schema: { type: "integer" as const, minimum: 0 },
    initialValue: 7,
  },
};

describe("one authored dimension source", () => {
  it("rejects inline authoring with a canonical-file hint while tolerant loading diagnoses and omits it", () => {
    expect(validateWorldManifest(manifest).valid).toBe(true);
    const raw = { ...manifest, dimensions };
    const strict = validateWorldManifest(raw);
    expect(strict.valid).toBe(false);
    expect(strict.errors).toContainEqual(
      expect.objectContaining({
        path: "dimensions",
        message: expect.stringContaining("world.dimensions@1"),
      }),
    );
    const tolerant = validateWorldManifest(raw, {
      ignoreUnknownRootFields: true,
    });
    expect(tolerant.valid).toBe(true);
    expect(tolerant.ignoredFields).toContain("dimensions");
    expect(tolerant.data).not.toHaveProperty("dimensions");
    expect(raw.dimensions).toEqual(dimensions);
  });

  it("emits a strict manifest JSON schema without dimension data", () => {
    const schemas = buildManifestJsonSchemas();
    const schema = schemas.world;
    const check = new Ajv({ strict: false }).compile(schema);
    expect(check(manifest)).toBe(true);
    expect(check({ ...manifest, dimensions })).toBe(false);
    expect(schema.properties).not.toHaveProperty("dimensions");
    expect(schemas.worldDimensions).toBeDefined();
  });

  it("retains full validation of external and portable dimension definitions", () => {
    expect(worldDimensionsSchema.safeParse(dimensions).success).toBe(true);
    for (const definition of [
      { ...dimensions.alarm, schema: { type: "integer", pattern: ".*" } },
      { ...dimensions.alarm, initialValue: -1 },
      {
        ...dimensions.alarm,
        schema: {},
        initialValue: Array.from({ length: DIMENSION_MAX_NODES + 1 }, () => 0),
      },
    ])
      expect(
        worldDimensionsSchema.safeParse({ alarm: definition }).success,
      ).toBe(false);
  });
});
