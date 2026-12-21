import { describe, expect, it } from "vitest";
import { worldManifestSchema, validateWorldManifest } from "../src/index.js";

describe("world data schemas", () => {
  it("accepts v2 assets and rejects retired descriptors and unsafe paths", () => {
    const world = {
      name: "Harbor",
      summary: "At sea",
      defaultLocale: "en-US",
      schemaVersion: 2,
    };
    expect(
      worldManifestSchema.safeParse({
        ...world,
        cover: "assets/cove.jpg",
        themeMusic: "music/theme",
      }).success,
    ).toBe(true);
    for (const invalid of [
      { worldData: "data/world.data.yaml" },
      { cover: "media/a.png" },
      { cover: "assets/../a.jpg" },
      { themeMusic: "https://example.test/a.mp3" },
    ])
      expect(
        worldManifestSchema.safeParse({ ...world, ...invalid }).success,
      ).toBe(false);
  });

  it("canonicalizes locale fields and rejects path-like locale input", () => {
    const canonical = worldManifestSchema.safeParse({
      id: "locale-world",
      name: "Locale World",
      summary: "Locale test",
      defaultLocale: " ru_ru ",
    });
    expect(canonical.success).toBe(true);
    if (canonical.success) expect(canonical.data.defaultLocale).toBe("ru-RU");

    const traversal = worldManifestSchema.safeParse({
      id: "unsafe-world",
      name: "Unsafe World",
      summary: "Unsafe locale",
      defaultLocale: "x/../../../docs/reference/i18n",
    });
    expect(traversal.success).toBe(false);
  });

  it("allows world.yaml to name a built-in pack, its own plugins and a pitch", () => {
    const world = {
      id: "policy-world",
      name: "Policy World",
      summary: "World with plugin policy",
      defaultLocale: "zh-CN",
      tags: ["school"],
    };
    const result = worldManifestSchema.safeParse({
      ...world,
      plugins: [
        "pack:dialogue-mode",
        "plugin:affinity",
        "plugin:story-events",
        "contract:narrative-engine@2",
        "pack:low-cost",
      ],
      pluginPitch: {
        label: "Campus",
        description: "Dialogue with a route board.",
        reason: "Relationships drive the story.",
      },
    });
    expect(result.success).toBe(true);

    // A pack is named, not copied into the world.
    expect(
      worldManifestSchema.safeParse({
        ...world,
        pluginPolicy: {
          packs: [{ id: "custom-dialogue", requested: ["narrator"] }],
        },
      }).success,
    ).toBe(false);
  });

  it("keeps removed format fields outside the authoring contract", () => {
    expect(
      worldManifestSchema.safeParse({
        schemaVersion: "1.0",
        id: "old-world",
        name: "Old World",
        summary: "A world with an unused field",
        defaultLocale: "en-US",
      }).success,
    ).toBe(false);
  });

  it("keeps known fields strict when loading ignores unknown root fields", () => {
    const manifest = {
      id: "sample-world",
      name: "Sample",
      summary: "A small world",
      defaultLocale: "en-US",
      obsoleteField: "1.0",
    };
    const options = { ignoreUnknownRootFields: true };
    const result = validateWorldManifest(manifest, options);
    expect(
      validateWorldManifest({ ...manifest, schemaVersion: 1 }, options).valid,
    ).toBe(false);
    expect(result.valid).toBe(true);
    expect(result.ignoredFields).toEqual(["obsoleteField"]);
    expect(result.data).not.toHaveProperty("obsoleteField");
    expect(validateWorldManifest({ ...manifest, id: 1 }, options).valid).toBe(
      false,
    );
    const removed = validateWorldManifest(
      { ...manifest, pluginPolicy: { plus: ["affinity"] } },
      options,
    );
    expect(removed.valid).toBe(true);
    expect(removed.ignoredFields).toEqual(["obsoleteField", "pluginPolicy"]);
    expect(removed.data).not.toHaveProperty("pluginPolicy");
    const wrong = validateWorldManifest(
      { ...manifest, plugins: "plugin:affinity" },
      options,
    );
    expect(wrong.valid).toBe(true);
    expect(wrong.data).not.toHaveProperty("plugins");
    expect(wrong.droppedSections).toEqual([
      expect.objectContaining({ path: "plugins" }),
    ]);
  });
});
