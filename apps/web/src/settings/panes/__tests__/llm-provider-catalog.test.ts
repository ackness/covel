// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  bindFirstProviderModel,
  buildProviderCatalog,
  parseProviderImport,
  normalizeProviderId,
  normalizeProviderProfiles,
  parseModelIds,
  sanitizeImportedProfile,
  sanitizeImportedProfiles,
} from "../llm-provider-catalog.js";

describe("provider catalogue", () => {
  it("preserves native Gemini protocols during import and infers Google connection defaults", () => {
    const profile = {
      id: "google",
      name: "Gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      protocol: "google-generative-ai-v1",
      models: [
        {
          ref: "gemini",
          modelId: "gemini-3.1-pro-preview",
          protocol: "google-generative-ai-v1",
        },
      ],
    };
    expect(sanitizeImportedProfile(profile)).toEqual(profile);
    expect(
      buildProviderCatalog([], [{ ...profile, protocol: undefined }])[0],
    ).toMatchObject({ protocol: "google-generative-ai-v1" });
  });

  it("preserves same-model configurations with distinct references across export/import", () => {
    const profile = {
      id: "fixture",
      name: "Fixture",
      baseUrl: "https://fixture.invalid",
      models: [
        {
          ref: "off",
          protocol: "vercel-evaluation-v4",
          name: "Quick",
          modelId: "qwen3.8-flash",
          reasoningEffort: "disabled",
        },
        {
          ref: "on",
          protocol: "openrouter-decisions-v1",
          name: "Story",
          modelId: "qwen3.8-flash",
          reasoningEffort: "automatic",
        },
      ],
    };
    const exported = JSON.parse(JSON.stringify(profile));
    expect(parseProviderImport({ version: 2, providers: [exported] })).toEqual([
      profile,
    ]);
  });

  it.each([
    "within one connection",
    "across connections",
    "connection identity",
  ])(
    "rejects conflicting import references %s instead of silently merging them",
    (collision) => {
      const profile = {
        id: "fixture",
        name: "Fixture",
        baseUrl: "https://fixture.example/v1",
        models: [{ ref: "model", modelId: "opaque-model" }],
      };
      const profiles =
        collision === "within one connection"
          ? [{ ...profile, models: [...profile.models, ...profile.models] }]
          : [
              profile,
              {
                ...profile,
                id: collision === "connection identity" ? profile.id : "other",
                models: [
                  {
                    ref:
                      collision === "connection identity"
                        ? "other-model"
                        : "model",
                    modelId: "different-model",
                  },
                ],
              },
            ];
      expect(() =>
        parseProviderImport({ version: 2, providers: profiles }),
      ).toThrow();
    },
  );

  it("preserves per-model reasoning defaults and drops invalid imported values", () => {
    const imported = sanitizeImportedProfile({
      id: "fixture",
      name: "Fixture",
      baseUrl: "https://provider.example/v1",
      models: [
        { ref: "a", modelId: "qwen3.8-flash", reasoningEffort: "disabled" },
        { ref: "b", modelId: "deepseek-v4-flash", reasoningEffort: "high" },
        {
          ref: "c",
          modelId: "custom-model",
          reasoningEffort: "provider-default",
        },
        {
          ref: "d",
          modelId: "custom-model-2",
          reasoningEffort: { injected: true },
        },
      ],
    });
    expect(imported?.models.map((model) => model.reasoningEffort)).toEqual([
      "disabled",
      "high",
      "provider-default",
      undefined,
    ]);
  });
  it.each([[], { version: 1, providers: [] }, { providers: [] }])(
    "rejects an unsupported provider import envelope: %j",
    (value) => {
      expect(() => parseProviderImport(value)).toThrow();
    },
  );

  it("imports only usable current profiles from a current export", () => {
    const current = {
      id: "current",
      name: "Current",
      baseUrl: "",
      models: [{ ref: "model", modelId: "opaque-model" }],
    };
    expect(
      parseProviderImport({
        version: 2,
        providers: [
          null,
          { id: "old", name: "Old", provider: "old", model: "old" },
          current,
        ],
      }),
    ).toEqual([current]);
    expect(() =>
      parseProviderImport({ version: 2, providers: [{ id: "broken" }] }),
    ).toThrow();
    expect(parseProviderImport({ version: 2, providers: [] })).toEqual([]);
  });

  it("binds the first manually created model to story and plugin", () => {
    expect(bindFirstProviderModel({}, [], "model_first", [], {})).toEqual({
      story: { modelRef: "model_first" },
      plugin: { modelRef: "model_first" },
    });
  });

  it("replaces an unkeyed built-in story default, including its preset assignment", () => {
    const serverPreset = {
      id: "server-story",
      name: "Server story",
      provider: "custom",
      model: "default-model",
      enabled: true,
      isDefault: true,
      scope: "server" as const,
      slotBindings: ["story"],
    };
    const slots = {
      story: { builtinDefault: true, serverKeyConfigured: false },
    };
    for (const presets of [[], [serverPreset]]) {
      expect(
        bindFirstProviderModel({}, [], "model_first", presets, slots),
      ).toEqual({
        story: { modelRef: "model_first" },
        plugin: { modelRef: "model_first" },
      });
    }
    expect(
      bindFirstProviderModel(
        { story: { presetId: serverPreset.id } },
        [],
        "model_first",
        [serverPreset],
        slots,
      ),
    ).toEqual({
      story: { presetId: serverPreset.id },
      plugin: { modelRef: "model_first" },
    });
  });

  it.each([
    { builtinDefault: false, serverKeyConfigured: false },
    { builtinDefault: true, serverKeyConfigured: true },
    { builtinDefault: true },
  ])("preserves a configured or potentially usable story role: %j", (story) => {
    expect(
      bindFirstProviderModel({}, [], "model_first", [], { story }),
    ).toEqual({ plugin: { modelRef: "model_first" } });
  });

  it("preserves explicit bindings and skips later provider models", () => {
    expect(
      bindFirstProviderModel(
        { story: { modelRef: "existing" } },
        [],
        "model_first",
        [],
        {},
      ),
    ).toEqual({
      story: { modelRef: "existing" },
      plugin: { modelRef: "model_first" },
    });
    expect(
      bindFirstProviderModel(
        {},
        [
          {
            id: "existing",
            name: "Existing",
            baseUrl: "https://example.com",
            models: [{ ref: "old", modelId: "old" }],
          },
        ],
        "model_second",
        [],
        {},
      ),
    ).toEqual({});
  });

  it("auto-binds the first text model even when a non-text model already exists", () => {
    expect(
      bindFirstProviderModel(
        {},
        [
          {
            id: "evaluator",
            name: "Evaluator",
            baseUrl: "https://eval.example/v1",
            protocol: "openai-decisions-v1",
            models: [{ ref: "eval", modelId: "decision-model" }],
          },
        ],
        "model_text",
        [],
        { story: { builtinDefault: true, serverKeyConfigured: false } },
      ),
    ).toEqual({
      story: { modelRef: "model_text" },
      plugin: { modelRef: "model_text" },
    });
  });

  it("preserves explicit server assignments for each core slot", () => {
    const serverPreset = {
      id: "server-story",
      name: "Server story",
      provider: "openai",
      model: "gpt-5",
      enabled: true,
      isDefault: true,
      scope: "server" as const,
      slotBindings: ["story", "plugin"],
    };

    expect(
      bindFirstProviderModel({}, [], "model_first", [serverPreset], {}),
    ).toEqual({});
    expect(
      bindFirstProviderModel({}, [], "model_first", [], { story: {} }),
    ).toEqual({ plugin: { modelRef: "model_first" } });
  });

  it("auto-binds core slots when server config only covers other roles", () => {
    const imagePreset = {
      id: "server-image",
      name: "Server image",
      provider: "openai",
      model: "gpt-image-1",
      enabled: true,
      isDefault: true,
      scope: "server" as const,
      slotBindings: ["image"],
    };

    expect(
      bindFirstProviderModel({}, [], "model_first", [imagePreset], {
        image: {},
      }),
    ).toEqual({
      story: { modelRef: "model_first" },
      plugin: { modelRef: "model_first" },
    });
  });

  it("uses the persisted provider-id normalization for catalogue identity", () => {
    expect(normalizeProviderId(" OpenAI_API ")).toBe("openai-api");

    const profiles = normalizeProviderProfiles([
      {
        id: "openai",
        name: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        models: [{ ref: "gpt", modelId: "gpt-5" }],
      },
      {
        id: "OpenAI",
        name: "Duplicate spelling",
        baseUrl: "https://duplicate.example/v1",
        models: [{ ref: "mini", modelId: "gpt-5-mini" }],
      },
    ]);

    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      id: "openai",
      baseUrl: "https://api.openai.com/v1",
      models: [
        { ref: "gpt", modelId: "gpt-5" },
        { ref: "mini", modelId: "gpt-5-mini" },
      ],
    });
    expect(
      buildProviderCatalog(
        [
          {
            id: "slot-story",
            name: "Story",
            provider: "OpenAI",
            model: "gpt-5",
            enabled: true,
            isDefault: true,
            scope: "server",
          },
        ],
        profiles,
      ),
    ).toHaveLength(1);
  });

  it("keeps a migrated connection id separate from its key namespace", () => {
    const catalog = buildProviderCatalog(
      [],
      [
        {
          id: "openai-second-connection",
          provider: "OpenAI",
          name: "OpenAI proxy",
          baseUrl: "https://proxy.example/v1",
          models: [{ ref: "proxy-gpt", modelId: "gpt-5" }],
        },
      ],
    );

    expect(catalog[0]).toMatchObject({
      id: "openai-second-connection",
      provider: "openai",
      localProfile: {
        id: "openai-second-connection",
        provider: "openai",
      },
    });
  });

  it("merges llm.toml and local models under one provider", () => {
    const catalog = buildProviderCatalog(
      [
        {
          id: "slot-story",
          name: "Story",
          provider: "openai",
          model: "openai/gpt-5.6-sol",
          enabled: true,
          isDefault: true,
          scope: "server",
          baseUrl: "https://openai.example/v1",
          protocol: "openai-chat-v1",
        },
      ],
      [
        {
          id: "openai",
          name: "OpenAI",
          baseUrl: "https://openai.example/v1",
          protocol: "openai-chat-v1",
          models: [
            {
              ref: "model-deepseek",
              modelId: "deepseek/deepseek-v4-flash",
            },
          ],
        },
      ],
    );

    expect(catalog).toHaveLength(1);
    expect(catalog[0]?.serverModels[0]?.model).toBe("openai/gpt-5.6-sol");
    expect(catalog[0]?.localProfile?.models[0]?.modelId).toBe(
      "deepseek/deepseek-v4-flash",
    );
  });

  it("parses bulk model IDs without rewriting and removes duplicates", () => {
    expect(
      parseModelIds(
        "openai/gpt-5.6-sol\ndeepseek/deepseek-v4-flash, openai/gpt-5.6-sol",
      ),
    ).toEqual(["openai/gpt-5.6-sol", "deepseek/deepseek-v4-flash"]);
  });

  it("clamps untrusted imported profiles to http(s) URLs and bounded lengths", () => {
    expect(
      sanitizeImportedProfile({
        id: " openai ",
        name: "x".repeat(500),
        baseUrl: "file:///etc/passwd",
        models: [{ ref: " m1 ", modelId: " gpt-5.6-sol " }],
      }),
    ).toEqual({
      id: "openai",
      name: "x".repeat(100),
      baseUrl: "",
      models: [{ ref: "m1", modelId: "gpt-5.6-sol" }],
    });
  });

  it("truncates over-long import fields and drops unusable models", () => {
    const sanitized = sanitizeImportedProfile({
      id: "openai",
      name: "OpenAI",
      baseUrl: "https://openai.example/v1",
      models: [
        { ref: "y".repeat(300), modelId: "m".repeat(500) },
        { ref: "blank", modelId: "   " },
      ],
    });
    expect(sanitized?.models).toEqual([
      { ref: "y".repeat(100), modelId: "m".repeat(200) },
    ]);
  });

  it("rejects imports without an id or with no surviving models", () => {
    expect(
      sanitizeImportedProfile({ id: "  ", name: "", baseUrl: "", models: [] }),
    ).toBeNull();
    expect(
      sanitizeImportedProfile({
        id: "openai",
        name: "OpenAI",
        baseUrl: "",
        models: [{ ref: "  ", modelId: "" }],
      }),
    ).toBeNull();
  });

  it("keeps valid v2 profiles when neighbouring entries or models are malformed", () => {
    expect(
      sanitizeImportedProfiles([
        {
          id: "openai",
          name: "OpenAI",
          baseUrl: "https://openai.example/v1",
          models: [
            { ref: "gpt", modelId: "gpt-5.6-sol" },
            { ref: 42, modelId: "invalid" },
          ],
        },
        { invalid: true },
      ]),
    ).toEqual([
      {
        id: "openai",
        name: "OpenAI",
        baseUrl: "https://openai.example/v1",
        models: [{ ref: "gpt", modelId: "gpt-5.6-sol" }],
      },
    ]);
  });

  it("drops unsupported or non-string protocol values from imports", () => {
    const base = {
      id: "openai",
      name: "OpenAI",
      baseUrl: "https://openai.example/v1",
      models: [{ ref: "gpt", modelId: "gpt-5.6-sol" }],
    };

    expect(
      sanitizeImportedProfile({ ...base, protocol: "unknown-wire" }),
    ).toEqual(base);
    expect(
      sanitizeImportedProfile({ ...base, protocol: { arbitrary: true } }),
    ).toEqual(base);
  });
});

it("round-trips an empty connection without inventing or deleting models", () => {
  const empty = {
    id: "empty",
    name: "Empty",
    baseUrl: "https://empty.example/v1",
    models: [],
  };
  expect(
    parseProviderImport(
      JSON.parse(JSON.stringify({ version: 2, providers: [empty] })),
    ),
  ).toEqual([empty]);
});
