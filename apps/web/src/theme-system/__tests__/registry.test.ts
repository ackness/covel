import { THEME_SCHEME_KEY } from "@/lib/appearance.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsStore, type SettingsBackendAdapter } from "@covel/settings";
import { applyAppearance } from "@/lib/appearance.js";
import {
  deleteCustomTheme,
  getRegisteredThemes,
  getThemeLayout,
  primeThemeRegistry,
  saveCustomTheme,
  syncThemeRegistry,
} from "../registry.js";
import { CUSTOM_THEMES_KEY } from "../storage.js";

class MemorySettingsAdapter implements SettingsBackendAdapter {
  private entries: Record<string, unknown> = {};
  private secrets: Record<string, string> = {};

  async load(): Promise<Record<string, unknown>> {
    return { ...this.entries };
  }

  async save(entries: Record<string, unknown>): Promise<void> {
    this.entries = { ...entries };
  }

  async loadSecrets(): Promise<Record<string, string>> {
    return { ...this.secrets };
  }

  async saveSecrets(keys: Record<string, string | null>): Promise<void> {
    for (const [provider, value] of Object.entries(keys)) {
      if (value === null) delete this.secrets[provider];
      else this.secrets[provider] = value;
    }
  }
}

async function createStore(): Promise<SettingsStore> {
  const store = new SettingsStore(new MemorySettingsAdapter());
  await store.init();
  primeThemeRegistry(store);
  return store;
}

describe("theme registry", () => {
  beforeEach(() => {
    document.head
      .querySelectorAll("style[data-theme-style]")
      .forEach((node) => node.remove());
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-scheme");
    document.documentElement.classList.remove("dark");
    document.documentElement.style.colorScheme = "";
  });

  it("hydrates builtin themes and mounts their css", async () => {
    const store = await createStore();
    const themes = syncThemeRegistry(store);

    expect(themes.map((theme) => theme.id)).toEqual([
      "panel",
      "book",
      "stage",
      "nocturne",
      "paper",
      "modern",
      "abyss",
      "aurora",
    ]);
    expect(
      document.head.querySelector('style[data-theme-style="paper"]'),
    ).toBeTruthy();
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.getAttribute("data-scheme")).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("registers imported custom themes and removes them cleanly", async () => {
    const store = await createStore();

    await saveCustomTheme(
      store,
      {
        id: "ember",
        label: "Ember",
        source: "custom",
        schemes: ["light", "dark"],
        cssText: 'html[data-theme="ember"] { --color-background: #1f1512; }',
      },
      "ember.css",
    );

    expect(getRegisteredThemes().some((theme) => theme.id === "ember")).toBe(
      true,
    );
    expect(store.get(CUSTOM_THEMES_KEY)).toBeTruthy();
    // Registered but not selected → not mounted. Mounting every imported theme
    // let an unselected pack's unscoped rules apply globally.
    expect(
      document.head.querySelector('style[data-theme-style="ember"]'),
    ).toBeNull();

    await store.set("ui.appearance", "ember");
    syncThemeRegistry(store);
    expect(
      document.head.querySelector('style[data-theme-style="ember"]'),
    ).toBeTruthy();

    applyAppearance("ember");
    expect(document.documentElement.getAttribute("data-theme")).toBe("ember");

    await deleteCustomTheme(store, "ember");

    expect(getRegisteredThemes().some((theme) => theme.id === "ember")).toBe(
      false,
    );
    expect(
      document.head.querySelector('style[data-theme-style="ember"]'),
    ).toBeNull();
  });

  it("applies the selected package's layout and keeps it through import", async () => {
    const store = await createStore();
    syncThemeRegistry(store);
    const root = document.documentElement;
    // A new profile opens in the stage style.
    expect(root.getAttribute("data-layout")).toBe("stage");
    expect(root.getAttribute("data-nav")).toBe("top");
    expect(root.getAttribute("data-backdrop")).toBe("scene");

    await store.set("ui.appearance", "paper");
    syncThemeRegistry(store);
    expect(root.getAttribute("data-layout")).toBe("classic");
    expect(root.getAttribute("data-panel-tabs")).toBe("rail");

    await saveCustomTheme(store, {
      id: "ember",
      label: "Ember",
      source: "custom",
      schemes: ["dark"],
      layout: { preset: "book", nav: "rail" },
      cssText: 'html[data-theme="ember"] { --color-background: #1f1512; }',
    });
    expect(getThemeLayout(store, "ember")).toMatchObject({
      preset: "book",
      nav: "rail",
      panelTabs: "rail",
    });

    await store.set("ui.appearance", "ember");
    syncThemeRegistry(store);
    expect(root.getAttribute("data-layout")).toBe("book");
    expect(root.getAttribute("data-nav")).toBe("rail");
  });

  it("isolates malformed theme labels in settings backups", async () => {
    const store = await createStore();
    await store.import(
      {
        schemaVersion: 1,
        exportedAt: "2026-09-12T00:00:00Z",
        entries: {
          [CUSTOM_THEMES_KEY]: [
            {
              id: "valid",
              label: { "en-US": "Valid" },
              description: null,
              cssText: "",
            },
            null,
            ...[null, [], { "en-US": 42 }].map((label, index) => ({
              id: `invalid-${index}`,
              label,
              cssText: "",
            })),
          ],
        },
      },
      { keys: [CUSTOM_THEMES_KEY] },
    );

    const customThemes = syncThemeRegistry(store).filter(
      (theme) => theme.source === "custom",
    );
    expect(customThemes.map((theme) => theme.id)).toEqual(["valid"]);
    expect(customThemes[0]?.label).toEqual({ "en-US": "Valid" });
    expect(customThemes[0]?.description).toBeUndefined();
  });

  it("locks the color scheme to the selected theme support", async () => {
    const store = await createStore();
    await store.set(THEME_SCHEME_KEY, "light");
    await store.set("ui.appearance", "abyss");

    syncThemeRegistry(store);

    expect(store.get(THEME_SCHEME_KEY)).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.getAttribute("data-theme")).toBe("abyss");
  });
});

it("F-036 never writes corrections, even when persistence cannot save", async () => {
  const save = vi.fn().mockRejectedValue(new Error("read only"));
  const store = new SettingsStore({
    load: async () => ({
      "ui.appearance": "missing-theme",
      "ui.scheme": "light",
      "ui.appearanceTokens": {
        shared: {},
        light: { "--story-color": "#aaaaaa" },
        dark: { "--story-color": "#bbbbbb" },
      },
    }),
    save,
    loadSecrets: async () => ({}),
    saveSecrets: async () => undefined,
  });
  await store.init();
  primeThemeRegistry(store);
  const unsubscribe = store.subscribeAll(() => syncThemeRegistry(store));
  syncThemeRegistry(store);
  await Promise.resolve();
  await Promise.resolve();
  expect(save).not.toHaveBeenCalled();
  expect(store.get("ui.appearance")).toBe("missing-theme");
  expect(store.get(THEME_SCHEME_KEY)).toBe("light");
  expect(document.documentElement.dataset.theme).toBe("stage");
  expect(document.documentElement.dataset.scheme).toBe("dark");
  expect(document.documentElement.style.getPropertyValue("--story-color")).toBe(
    "#bbbbbb",
  );
  unsubscribe();
});
