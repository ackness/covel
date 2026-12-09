import type { ReactNode } from "react";
import { requestConfirm } from "@/lib/confirm-channel.js";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  SettingsStore,
  type SettingsStoreApi,
  type SettingsBackendAdapter,
} from "@covel/settings";
import {
  pingPreset,
  type LlmConfigResponse,
  type PresetSummary,
  type ProviderModelProfile,
} from "@/services/api.js";
import i18n from "@/i18n";
import { registerLlmSettings } from "../../registry/llm.js";
import { LlmPresetsPane } from "../LlmPresetsPane.js";

function openModels() {
  fireEvent.keyDown(screen.getByRole("tab", { name: /^Models\b/ }), {
    key: "Enter",
  });
}

function openModelSettings() {
  openModels();
  fireEvent.click(screen.getByText("Model settings", { selector: "summary" }));
}

const mocks = vi.hoisted(() => ({
  store: null as unknown as SettingsStoreApi,
  lookup: vi.fn(),
  slots: {} as LlmConfigResponse["slots"],
  presets: [
    {
      id: "configured",
      name: "Example",
      provider: "example",
      model: "opaque-model",
      protocol: "anthropic-v1",
      baseUrl: "https://example.invalid",
      enabled: true,
      isDefault: true,
      scope: "global",
    },
  ] as PresetSummary[],
}));
vi.mock("@/lib/confirm-channel.js", () => ({ requestConfirm: vi.fn() }));
vi.mock("@/settings/store", () => ({
  getSettings: () => mocks.store,
  registerKnownProviders: vi.fn(),
}));
vi.mock("@/stores/session-store.js", () => ({
  useSession: () => ({
    state: {
      presets: mocks.presets,
      llmConfig: { configured: true, slots: mocks.slots },
    },
  }),
}));
vi.mock("@/components/shared/ping-button.js", () => ({
  PingButton: ({ children }: { children?: ReactNode }) => (
    <>
      <button>Test model</button>
      {children}
    </>
  ),
  invalidateAllPingResults: vi.fn(),
}));
vi.mock("@/services/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/api.js")>()),
  lookupModelCapabilityDetails: mocks.lookup,
}));

let persistedEntries: Record<string, unknown>;
let adapter: SettingsBackendAdapter;

afterEach(() => vi.unstubAllGlobals());

beforeEach(async () => {
  vi.mocked(requestConfirm).mockReset().mockResolvedValue(true);
  await i18n.changeLanguage("en-US");
  persistedEntries = {};
  adapter = {
    load: async () => persistedEntries,
    save: vi.fn(async (next) => {
      persistedEntries = structuredClone(next);
    }),
    loadSecrets: async () => ({ example: "test-secret" }),
    saveSecrets: async () => undefined,
  };
  const store = new SettingsStore(adapter);
  registerLlmSettings(store);
  store.register({
    key: "keys.example",
    schema: z.string(),
    default: "",
    group: "llm",
    label: "Example key",
    backend: "keys",
  });
  await store.init();
  mocks.store = store;
  mocks.slots = {};
  delete mocks.presets[0]!.slotBindings;
  delete mocks.presets[0]!.capability;
  mocks.lookup.mockReset().mockResolvedValue({
    found: false,
    source: "protocol-default",
    pricingKind: "unknown",
    candidates: [],
    reasoning: null,
    capability: {
      input: ["text"],
      output: ["text"],
      contextWindow: 8192,
      maxOutputTokens: 4096,
    },
  });
});

describe("provider configuration flow", () => {
  it("replaces the unkeyed built-in story default when saving the first provider and reports the bound roles", async () => {
    const story = {
      provider: "example",
      model: "opaque-model",
      protocol: "openai-chat-v1",
      tag: "text",
      builtinDefault: true,
      serverKeyConfigured: false,
    };
    mocks.slots = { story };
    mocks.presets[0]!.slotBindings = ["story"];
    render(<LlmPresetsPane />);
    fireEvent.click(
      screen.getAllByRole("button", { name: "Add provider" })[0]!,
    );
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox", { name: "Provider ID" }), {
      target: { value: "relay" },
    });
    fireEvent.change(dialog.getByRole("textbox", { name: "API endpoint" }), {
      target: { value: "https://relay.example/v1" },
    });
    fireEvent.change(dialog.getByRole("textbox", { name: /Model IDs/ }), {
      target: { value: "custom-text-model" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Add provider" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const profiles = mocks.store.get<ProviderModelProfile[]>("llm.providers");
    const modelRef = profiles?.[0]?.models[0]?.ref;
    expect(modelRef).toEqual(expect.any(String));
    expect(persistedEntries["llm.slotConfig"]).toEqual({
      story: { modelRef },
      plugin: { modelRef },
    });
    expect(screen.getByRole("status").textContent).toBe(
      "AI roles assigned: Story, Plugin tasks",
    );
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ok: true, latencyMs: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    await pingPreset({ slot: "story" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(JSON.parse(atob(headers.get("X-Slot-Config")!))).toMatchObject({
      slotBindings: {
        story: { modelRef },
        plugin: { modelRef },
      },
      customPresets: [
        {
          id: modelRef,
          provider: "relay",
          model: "custom-text-model",
          baseUrl: "https://relay.example/v1",
          protocol: "openai-chat-v1",
        },
      ],
    });
  });

  it("saves separate reasoning defaults when adding several models", async () => {
    mocks.lookup.mockImplementation(async (model: string) => ({
      found: true,
      source: "known",
      pricingKind: "unknown",
      candidates: [],
      capability: { input: ["text"], output: ["text"] },
      reasoning: model.startsWith("qwen")
        ? {
            family: "qwen",
            options: [{ value: "disabled" }, { value: "automatic" }],
          }
        : {
            family: "deepseek",
            options: [
              { value: "disabled" },
              { value: "high" },
              { value: "max" },
            ],
          },
    }));
    render(<LlmPresetsPane />);
    expect(
      screen.getByRole("textbox", { name: i18n.t("settings.searchProviders") }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getAllByRole("button", { name: "Add provider" })[0]!,
    );
    const dialog = within(screen.getByRole("dialog"));
    expect(
      dialog.getByRole("textbox", { name: i18n.t("settings.baseUrl") }),
    ).toBeTruthy();
    expect(screen.queryByRole("main")).toBeNull();
    fireEvent.change(dialog.getByRole("textbox", { name: "Provider ID" }), {
      target: { value: "fixture" },
    });
    fireEvent.change(dialog.getByRole("textbox", { name: /Model IDs/ }), {
      target: { value: "qwen3.8-flash\ndeepseek-v4-flash" },
    });
    fireEvent.click(
      dialog.getByText("Model reasoning default", { selector: "summary" }),
    );
    const qwen = within(dialog.getByRole("group", { name: "qwen3.8-flash" }));
    const deepseek = within(
      dialog.getByRole("group", { name: "deepseek-v4-flash" }),
    );
    await waitFor(() => expect(qwen.getAllByRole("option")).toHaveLength(4));
    expect(qwen.queryByRole("option", { name: /high/ })).toBeNull();
    fireEvent.change(qwen.getByRole("combobox"), {
      target: { value: "disabled" },
    });
    fireEvent.change(deepseek.getByRole("combobox"), {
      target: { value: "high" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Add provider" }));
    await waitFor(() =>
      expect(mocks.store.get("llm.providers")).toEqual([
        expect.objectContaining({
          id: "fixture",
          models: [
            expect.objectContaining({
              modelId: "qwen3.8-flash",
              reasoningEffort: "disabled",
            }),
            expect.objectContaining({
              modelId: "deepseek-v4-flash",
              reasoningEffort: "high",
            }),
          ],
        }),
      ]),
    );
  });
  it("has one model test and queries capabilities with the configured protocol", async () => {
    render(<LlmPresetsPane />);
    openModels();
    expect(screen.getAllByRole("button", { name: "Test model" })).toHaveLength(
      1,
    );
    await waitFor(() =>
      expect(mocks.lookup).toHaveBeenCalledWith(
        "opaque-model",
        "example",
        "anthropic-v1",
        undefined,
      ),
    );
    expect(await screen.findByText("Model limits unknown")).toBeTruthy();
    expect(screen.queryByText(/8,192 ctx/)).toBeNull();
  });

  it("keeps explicit provider model limits when the catalog has no match", async () => {
    mocks.presets[0]!.capability = {
      input: ["text"],
      output: ["text"],
      contextWindow: 65536,
      maxOutputTokens: 8192,
    };
    render(<LlmPresetsPane />);
    openModels();
    expect(await screen.findByText("65,536 ctx")).toBeTruthy();
    expect(screen.queryByText("Model limits unknown")).toBeNull();
  });

  it("switches between a full-width provider list and details on narrow screens", async () => {
    const { container } = render(<LlmPresetsPane />);
    await act(async () => {});
    const aside = container.querySelector("aside")!;
    const main = screen.getByRole("region", {
      name: i18n.t("settings.providerConnections"),
    });
    expect(aside.parentElement?.className).toContain("grid-cols-1");
    expect(main.className).toContain("hidden @2xl:block");
    fireEvent.click(screen.getByRole("button", { name: /example.*1 model/ }));
    expect(aside.className).toContain("hidden @2xl:flex");
    expect(main.className).not.toContain("hidden");
    fireEvent.click(screen.getByRole("button", { name: "All providers" }));
    expect(aside.className).not.toContain("hidden");
    expect(main.className).toContain("hidden @2xl:block");
  });
});

const importedProfile = {
  id: "fixture",
  name: "Fixture",
  baseUrl: "https://fixture.example/v1",
  models: [{ ref: "model", modelId: "original" }],
};

it("searches a large provider model list by display name without changing saved models", async () => {
  const profile = {
    ...importedProfile,
    models: Array.from({ length: 7 }, (_, index) => ({
      ref: `model-${index}`,
      modelId: `opaque-${index}`,
      name: `Test model ${index}`,
    })),
  };
  await mocks.store.set("llm.providers", [profile]);
  render(<LlmPresetsPane />);
  fireEvent.click(screen.getByRole("button", { name: /fixture.*7 models/ }));
  openModels();
  await act(async () => {});
  const search = screen.getByRole("searchbox", {
    name: /Search models by name/,
  });
  fireEvent.change(search, { target: { value: "TEST MODEL 6" } });
  expect(screen.getByText("Test model 6")).toBeTruthy();
  expect(screen.queryByText("Test model 0")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^Clear$/ }));
  await act(async () => {});
  expect(screen.getByText("Test model 0")).toBeTruthy();
  expect(mocks.store.get<ProviderModelProfile[]>("llm.providers")).toEqual([
    profile,
  ]);
});

function chooseImport(text: Promise<string>) {
  const file = new File([], "synthetic-providers.json", {
    type: "application/json",
  });
  Object.defineProperty(file, "text", { value: () => text });
  fireEvent.change(screen.getByLabelText("Import", { exact: true }), {
    target: { files: [file] },
  });
}

function exportProfiles(profiles: unknown[]) {
  return JSON.stringify({ version: 2, providers: profiles });
}

it("keeps the provider draft open after failed persistence and saves it on retry", async () => {
  render(<LlmPresetsPane />);
  fireEvent.click(screen.getAllByRole("button", { name: "Add provider" })[0]!);
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByRole("textbox", { name: "Provider ID" }), {
    target: { value: "fixture" },
  });
  const input = dialog.getByRole("textbox", { name: /Model IDs/ });
  fireEvent.change(input, { target: { value: "opaque-model" } });
  const gate = deferred<void>();
  vi.mocked(adapter.save).mockImplementationOnce(() => gate.promise);
  const submit = dialog.getByRole("button", { name: "Add provider" });
  fireEvent.click(submit);
  expect(input.matches(":disabled")).toBe(true);
  expect(screen.getByRole("dialog")).toBeTruthy();
  await act(async () => gate.reject(new Error("synthetic failure")));
  await waitFor(() =>
    expect(dialog.getByRole("alert").textContent).toContain(
      "Could not save setting",
    ),
  );
  expect((input as HTMLTextAreaElement).value).toBe("opaque-model");
  expect(persistedEntries["llm.providers"]).toBeUndefined();
  expect(persistedEntries["llm.slotConfig"]).toBeUndefined();
  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(persistedEntries["llm.providers"]).toEqual([
    expect.objectContaining({
      id: "fixture",
      models: [expect.objectContaining({ modelId: "opaque-model" })],
    }),
  ]);
  expect(persistedEntries["llm.slotConfig"]).toMatchObject({
    story: { modelRef: expect.any(String) },
    plugin: { modelRef: expect.any(String) },
  });
});

it("discards a superseded import when an older read completes last", async () => {
  render(<LlmPresetsPane />);
  const oldRead = deferred<string>();
  chooseImport(oldRead.promise);
  chooseImport(Promise.resolve(exportProfiles([importedProfile])));
  await waitFor(() =>
    expect(persistedEntries["llm.providers"]).toEqual([importedProfile]),
  );
  await act(async () =>
    oldRead.resolve(exportProfiles([{ ...importedProfile, name: "Stale" }])),
  );
  expect(persistedEntries["llm.providers"]).toEqual([importedProfile]);
  expect(screen.getByRole("status").textContent).toBe(
    i18n.t("settings.providerImportSucceeded"),
  );
});

it.each([
  { field: "endpoint", draft: "https://edited.example/v1" },
  { field: "model name", draft: "Edited model name" },
])(
  "keeps an existing $field draft after a delayed save failure",
  async ({ field, draft }) => {
    const profile = {
      ...importedProfile,
      models: [{ ...importedProfile.models[0]!, name: "Original model name" }],
    };
    await mocks.store.set("llm.providers", [profile]);
    render(<LlmPresetsPane />);
    fireEvent.click(screen.getByRole("button", { name: /fixture.*1 model/ }));
    if (field === "model name") openModelSettings();
    const input = screen.getByRole("textbox", {
      name:
        field === "endpoint"
          ? "API endpoint"
          : i18n.t("settings.modelConfigurationName"),
    }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: draft } });
    const gate = deferred<void>();
    vi.mocked(adapter.save)
      .mockClear()
      .mockImplementationOnce(() => gate.promise);
    fireEvent.blur(input);
    await waitFor(() => expect(adapter.save).toHaveBeenCalledTimes(1));
    expect(input.matches(":disabled")).toBe(false);
    await act(async () => gate.reject(new Error("synthetic delayed failure")));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "Could not save setting",
      ),
    );
    expect(persistedEntries["llm.providers"]).toEqual([profile]);
    expect(input.value).toBe(draft);

    fireEvent.blur(input);
    await waitFor(() =>
      expect(persistedEntries["llm.providers"]).toEqual([
        field === "endpoint"
          ? { ...profile, baseUrl: draft }
          : { ...profile, models: [{ ...profile.models[0], name: draft }] },
      ]),
    );
  },
);

it("does not apply a pending import after the pane unmounts", async () => {
  const view = render(<LlmPresetsPane />);
  const read = deferred<string>();
  chooseImport(read.promise);
  view.unmount();
  await act(async () => read.resolve(exportProfiles([importedProfile])));
  expect(adapter.save).not.toHaveBeenCalled();
});

it.each([
  { field: "endpoint", draft: "https://edited.example/v1" },
  { field: "model name", draft: "Edited model name" },
])(
  "keeps a newer $field draft when the previous normalized save finishes",
  async ({ field, draft }) => {
    const profile = {
      ...importedProfile,
      models: [{ ...importedProfile.models[0]!, name: "Original model name" }],
    };
    await mocks.store.set("llm.providers", [profile]);
    render(<LlmPresetsPane />);
    fireEvent.click(screen.getByRole("button", { name: /fixture.*1 model/ }));
    if (field === "model name") openModelSettings();
    const input = screen.getByRole("textbox", {
      name:
        field === "endpoint"
          ? "API endpoint"
          : i18n.t("settings.modelConfigurationName"),
    }) as HTMLInputElement;
    const expected = (value: string) => [
      field === "endpoint"
        ? { ...profile, baseUrl: value }
        : { ...profile, models: [{ ...profile.models[0], name: value }] },
    ];
    const gate = deferred<void>();
    vi.mocked(adapter.save)
      .mockClear()
      .mockImplementationOnce(async (entries) => {
        await gate.promise;
        persistedEntries = structuredClone(entries);
      });
    fireEvent.change(input, { target: { value: `  ${draft}  ` } });
    fireEvent.blur(input);
    await waitFor(() =>
      expect(adapter.save).toHaveBeenCalledWith(
        expect.objectContaining({ "llm.providers": expected(draft) }),
      ),
    );
    expect(input.value).toBe(draft);
    expect(persistedEntries["llm.providers"]).toEqual([profile]);

    const next = `${draft}-next`;
    fireEvent.change(input, { target: { value: next } });
    await act(async () => gate.resolve());
    expect(persistedEntries["llm.providers"]).toEqual(expected(draft));
    expect(input.value).toBe(next);
    expect(screen.queryByText(i18n.t("settings.draftConflict"))).toBeNull();

    await act(async () => fireEvent.blur(input));
    expect(persistedEntries["llm.providers"]).toEqual(expected(next));
  },
);

it.each(["before", "after"])(
  "restores the original endpoint when the second blur occurs %s the first save finishes",
  async (timing) => {
    await mocks.store.set("llm.providers", [importedProfile]);
    render(<LlmPresetsPane />);
    fireEvent.click(screen.getByRole("button", { name: /fixture.*1 model/ }));
    const input = screen.getByRole("textbox", {
      name: "API endpoint",
    }) as HTMLInputElement;
    const gate = deferred<void>();
    const save = vi.mocked(adapter.save);
    save.mockClear().mockImplementationOnce(async (entries) => {
      await gate.promise;
      persistedEntries = structuredClone(entries);
    });
    const baseUrl = "https://edited.example/v1";
    fireEvent.change(input, { target: { value: baseUrl } });
    await act(async () => fireEvent.blur(input));
    expect(save).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: importedProfile.baseUrl } });
    if (timing === "before") fireEvent.blur(input);
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => gate.resolve());

    expect(input.value).toBe(importedProfile.baseUrl);
    expect(screen.queryByText(i18n.t("settings.draftConflict"))).toBeNull();
    if (timing === "after") {
      expect(persistedEntries["llm.providers"]).toEqual([
        { ...importedProfile, baseUrl },
      ]);
      await act(async () => fireEvent.blur(input));
    }
    expect(
      save.mock.calls.map(([entries]) => entries["llm.providers"]),
    ).toEqual([[{ ...importedProfile, baseUrl }], [importedProfile]]);
    expect(persistedEntries["llm.providers"]).toEqual([importedProfile]);
  },
);

it("does not mistake an external change for a failed endpoint save", async () => {
  await mocks.store.set("llm.providers", [importedProfile]);
  render(<LlmPresetsPane />);
  fireEvent.click(screen.getByRole("button", { name: /fixture.*1 model/ }));
  const input = screen.getByRole("textbox", {
    name: "API endpoint",
  }) as HTMLInputElement;
  const external = { ...importedProfile, baseUrl: "https://other.example/v1" };
  const draft = "https://latest.example/v1";
  vi.mocked(adapter.save).mockRejectedValueOnce(new Error("synthetic failure"));
  fireEvent.change(input, { target: { value: external.baseUrl } });
  await act(async () => fireEvent.blur(input));
  expect(persistedEntries["llm.providers"]).toEqual([importedProfile]);

  fireEvent.change(input, { target: { value: draft } });
  await act(async () => mocks.store.set("llm.providers", [external]));
  expect(screen.getByText(i18n.t("settings.draftConflict"))).toBeTruthy();
  expect(input.value).toBe(draft);
  vi.mocked(adapter.save).mockClear();
  await act(async () => fireEvent.blur(input));
  expect(adapter.save).not.toHaveBeenCalled();
  expect(persistedEntries["llm.providers"]).toEqual([external]);

  fireEvent.click(screen.getByRole("button", { name: "Reload saved value" }));
  expect(input.value).toBe(external.baseUrl);
  expect(screen.queryByText(i18n.t("settings.draftConflict"))).toBeNull();
});

it("preserves an edited connection instead of applying an import read from an older base", async () => {
  await mocks.store.set("llm.providers", [importedProfile]);
  render(<LlmPresetsPane />);
  const read = deferred<string>();
  chooseImport(read.promise);
  const edited = { ...importedProfile, baseUrl: "https://edited.example/v1" };
  await act(async () => mocks.store.set("llm.providers", [edited]));
  await act(async () => read.resolve(exportProfiles([importedProfile])));
  expect(persistedEntries["llm.providers"]).toEqual([edited]);
  expect(screen.getByRole("alert").textContent).toContain(
    "Model settings changed while reading the file",
  );
});

it("merges unrelated edits made while an import is being read", async () => {
  render(<LlmPresetsPane />);
  const read = deferred<string>();
  chooseImport(read.promise);
  const unrelated = {
    ...importedProfile,
    id: "independent",
    models: [{ ref: "independent", modelId: "independent" }],
  };
  await act(async () => mocks.store.set("llm.providers", [unrelated]));
  await act(async () => read.resolve(exportProfiles([importedProfile])));
  await waitFor(() =>
    expect(persistedEntries["llm.providers"]).toEqual([
      unrelated,
      importedProfile,
    ]),
  );
});

it("rejects an imported model reference owned by an existing connection without changing bindings", async () => {
  const before = {
    "llm.providers": [importedProfile],
    "llm.slotConfig": { story: { modelRef: importedProfile.models[0]!.ref } },
  };
  await mocks.store.setMany(before);
  render(<LlmPresetsPane />);
  vi.mocked(adapter.save).mockClear();
  await act(async () =>
    chooseImport(
      Promise.resolve(
        exportProfiles([
          {
            ...importedProfile,
            id: "different-connection",
            baseUrl: "https://different.example/v1",
          },
        ]),
      ),
    ),
  );
  expect(persistedEntries).toEqual(before);
  expect(adapter.save).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toBeTruthy();
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

it.each(["provider", "model"])(
  "F-191 cancels %s deletion without changing profiles, bindings or keys",
  async (kind) => {
    await mocks.store.set("llm.providers", [importedProfile]);
    await mocks.store.set("llm.slotConfig", {
      story: { modelRef: importedProfile.models[0]!.ref },
    });
    mocks.store.register({
      key: "keys.fixture",
      schema: z.string(),
      default: "",
      group: "llm",
      label: "Fixture key",
      backend: "keys",
    });
    await mocks.store.set("keys.fixture", "saved-secret");
    render(<LlmPresetsPane />);
    fireEvent.click(screen.getByRole("button", { name: /fixture.*1 model/ }));
    if (kind === "model") openModels();
    const profileBefore = mocks.store.get("llm.providers");
    const slotsBefore = mocks.store.get("llm.slotConfig");
    vi.mocked(adapter.save).mockClear();
    vi.mocked(requestConfirm).mockResolvedValueOnce(false);
    const buttons = screen.getAllByRole("button", { name: "Delete" });
    fireEvent.click(buttons[kind === "provider" ? 0 : 1]!);
    await waitFor(() => expect(requestConfirm).toHaveBeenCalledTimes(1));
    expect(requestConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        destructive: true,
        message: i18n.t(
          kind === "provider"
            ? "settings.deleteProviderConfirm"
            : "settings.deleteModelConfirm",
        ),
      }),
    );
    expect(adapter.save).not.toHaveBeenCalled();
    expect(mocks.store.get("llm.providers")).toEqual(profileBefore);
    expect(mocks.store.get("llm.slotConfig")).toEqual(slotsBefore);
    expect(mocks.store.get("keys.fixture")).toBe("saved-secret");
    fireEvent.click(buttons[kind === "provider" ? 0 : 1]!);
    await waitFor(() => expect(mocks.store.get("llm.slotConfig")).toEqual({}));
    expect(mocks.store.get("keys.fixture")).toBe(
      kind === "provider" ? "" : "saved-secret",
    );
  },
);

it("F-037 queues connection edits and keeps the next field focused", async () => {
  await mocks.store.set("llm.providers", [importedProfile]);
  render(<LlmPresetsPane />);
  fireEvent.click(screen.getByRole("button", { name: /fixture.*1 model/ }));
  const endpoint = screen.getByRole("textbox", { name: "API endpoint" });
  const protocol = screen.getAllByRole("combobox", {
    name: /^API protocol$/,
  })[0]!;
  const gate = deferred<void>();
  vi.mocked(adapter.save).mockImplementationOnce(() => gate.promise);
  fireEvent.change(endpoint, {
    target: { value: "https://edited.example/v1" },
  });
  fireEvent.blur(endpoint);
  protocol.focus();
  await act(async () => undefined);
  expect(protocol.matches(":disabled")).toBe(false);
  expect(document.activeElement).toBe(protocol);
  fireEvent.change(protocol, { target: { value: "anthropic-messages-v1" } });
  await act(async () => undefined);
  expect(
    mocks.store.get<ProviderModelProfile[]>("llm.providers")[0]?.protocol,
  ).not.toBe("anthropic-messages-v1");
  await act(async () => gate.resolve());
  await waitFor(() =>
    expect(mocks.store.get("llm.providers")).toEqual([
      {
        ...importedProfile,
        baseUrl: "https://edited.example/v1",
        protocol: "anthropic-messages-v1",
      },
    ]),
  );
});

it("auto-binds when adding the first text model to an existing provider and guides to AI roles on later additions", async () => {
  const onOpenAiRoles = vi.fn();
  mocks.slots = {
    story: {
      provider: "deepseek",
      model: "deepseek-flash",
      protocol: "openai-chat-v1",
      tag: "text",
      builtinDefault: true,
      serverKeyConfigured: false,
    },
  };
  await mocks.store.set("llm.providers", [
    {
      id: "relay",
      name: "Relay",
      baseUrl: "https://relay.example/v1",
      protocol: "openai-chat-v1",
      models: [],
    },
  ]);
  render(<LlmPresetsPane onOpenAiRoles={onOpenAiRoles} />);
  fireEvent.click(screen.getByRole("button", { name: /relay/i }));
  openModels();
  fireEvent.click(screen.getByRole("button", { name: /Add models?/i }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByRole("textbox", { name: /Model IDs/ }), {
    target: { value: "first-text-model" },
  });
  fireEvent.click(dialog.getByRole("button", { name: /Add 1 model/i }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  const firstRef =
    mocks.store.get<ProviderModelProfile[]>("llm.providers")?.[0]?.models[0]
      ?.ref;
  expect(firstRef).toEqual(expect.any(String));
  expect(persistedEntries["llm.slotConfig"]).toEqual({
    story: { modelRef: firstRef },
    plugin: { modelRef: firstRef },
  });

  fireEvent.click(screen.getByRole("button", { name: /Add models?/i }));
  const secondDialog = within(screen.getByRole("dialog"));
  fireEvent.change(secondDialog.getByRole("textbox", { name: /Model IDs/ }), {
    target: { value: "second-text-model" },
  });
  fireEvent.click(secondDialog.getByRole("button", { name: /Add 1 model/i }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  const status = screen.getByRole("status");
  expect(status.textContent).toContain(
    "Model added. Assign it in AI roles to use it for gameplay.",
  );
  fireEvent.click(
    within(status).getByRole("button", { name: "Open AI roles" }),
  );
  expect(onOpenAiRoles).toHaveBeenCalledTimes(1);
});

it("shows a persistent AI roles banner when a configured text model is unassigned while a text role lacks credentials", async () => {
  const onOpenAiRoles = vi.fn();
  mocks.slots = {
    story: {
      provider: "deepseek",
      model: "deepseek-flash",
      protocol: "openai-chat-v1",
      tag: "text",
      builtinDefault: true,
      serverKeyConfigured: false,
    },
  };
  await mocks.store.set("llm.providers", [
    {
      id: "example",
      name: "Example",
      baseUrl: "https://example.invalid/v1",
      protocol: "openai-chat-v1",
      models: [{ ref: "ready-model", modelId: "ready-text-model" }],
    },
  ]);
  render(<LlmPresetsPane onOpenAiRoles={onOpenAiRoles} />);
  const banner = await screen.findByTestId("unassigned-model-banner");
  expect(banner.textContent).toContain(
    "A model you configured still needs an AI role assignment.",
  );
  fireEvent.click(
    within(banner).getByRole("button", { name: "Open AI roles" }),
  );
  expect(onOpenAiRoles).toHaveBeenCalledTimes(1);
});
