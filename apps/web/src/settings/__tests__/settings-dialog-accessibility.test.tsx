import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsStoreApi } from "@covel/settings";
import i18n from "@/i18n";
import { SettingsDialog } from "../SettingsDialog.js";

const settingsMocks = vi.hoisted(() => ({
  store: {
    isHydrated: () => true,
    subscribePersistenceErrors: () => () => undefined,
    listEntries: () => [],
    subscribeAll: () => () => undefined,
    listBackups: async () => ["original.json"],
    readBackup: vi.fn(async () => '{"saved": true}'),
    export: vi.fn(async () => ({ schemaVersion: 1, entries: {} })),
  } as unknown as SettingsStoreApi,
}));

vi.mock("../use-settings.js", () => ({
  useSettingsStore: () => settingsMocks.store,
  useSetting: () => [false, vi.fn()],
}));

vi.mock("@/lib/desktop-bridge.js", () => ({
  isDesktopApp: () => false,
}));

vi.mock("../DesktopPane.js", () => ({
  DesktopPane: () => <div>Desktop pane</div>,
}));
vi.mock("../panes/AppearancePane.js", () => ({
  AppearancePane: () => <div>Appearance pane</div>,
}));
vi.mock("../panes/LlmAdvancedPane.js", () => ({
  LlmAdvancedPane: () => <div>Advanced pane</div>,
}));
vi.mock("../panes/LlmPresetsPane.js", () => ({
  LlmPresetsPane: () => <div>Presets pane</div>,
}));
vi.mock("../panes/LlmSlotsPane.js", () => ({
  LlmSlotsPane: () => <div>Slots pane</div>,
}));
vi.mock("../panes/OperatorAccessPane.js", () => ({
  OperatorAccessPane: () => <div>Operator pane</div>,
}));
vi.mock("../panes/PermissionsPane.js", () => ({
  PermissionsPane: () => <div>Permissions pane</div>,
}));
vi.mock("../panes/PackagesPane.js", () => ({
  PackagesPane: () => <div>Packages pane</div>,
}));

describe("SettingsDialog navigation", () => {
  beforeEach(async () => {
    settingsMocks.store.isHydrated = () => true;
    await i18n.changeLanguage("en-US");
  });

  afterEach(() => cleanup());

  it("F-199 keeps export and backup tools available in read-only mode", async () => {
    settingsMocks.store.isHydrated = () => false;
    render(<SettingsDialog open initialKey="data" onOpenChange={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toBe(
      i18n.t("settings.loadFailedReadOnly"),
    );
    const exportButton = screen.getByRole("button", {
      name: i18n.t("settings.exportDownload"),
    });
    expect(exportButton.matches(":disabled")).toBe(false);
    expect(
      screen
        .getByRole("button", { name: i18n.t("settings.resetAll") })
        .matches(":disabled"),
    ).toBe(true);
    expect(
      (
        screen.getByRole("checkbox", {
          name: i18n.t("settings.exportIncludeKeys"),
        }) as HTMLInputElement
      ).checked,
    ).toBe(false);
    const view = await screen.findByRole("button", {
      name: i18n.t("settings.backupView"),
    });
    expect(view.matches(":disabled")).toBe(false);
    expect(
      screen
        .getByRole("button", { name: i18n.t("settings.backupDownload") })
        .matches(":disabled"),
    ).toBe(false);
    fireEvent.click(view);
    expect(await screen.findByText(/"saved": true/)).toBeTruthy();
  });

  it("uses a compact mobile section picker and full-width content", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    expect(
      screen.getByRole("dialog", {
        name: i18n.t("settings.title"),
      }),
    ).toBeTruthy();
    const sectionPicker = screen.getByRole("combobox", { name: "Settings" });
    const desktopNav = screen.getByRole("navigation", { name: "Settings" });
    expect(
      within(sectionPicker).getByRole("group", { name: "General" }),
    ).toBeTruthy();
    fireEvent.change(sectionPicker, { target: { value: "appearance" } });
    expect(await screen.findByText("Appearance pane")).toBeTruthy();
    expect(
      within(desktopNav).getByRole("button", {
        name: "Appearance",
        current: "page",
      }),
    ).toBeTruthy();
  });

  it("renders group labels as headings and marks the selected page", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    expect(screen.getByRole("heading", { name: "Models" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Models" })).toBeNull();

    const modelRoles = screen.getByRole("button", { name: "AI roles" });
    fireEvent.click(modelRoles);

    await waitFor(() =>
      expect(modelRoles.getAttribute("aria-current")).toBe("page"),
    );
  });

  it("offers the five groups in order, each with its panes", () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);
    const nav = screen.getByRole("navigation", { name: "Settings" });
    expect(
      Array.from(nav.querySelectorAll("h3")).map((h) => h.textContent),
    ).toEqual(["General", "Models", "Plugins", "Saves & data", "Advanced"]);
    const buttons = Array.from(nav.querySelectorAll("button")).map(
      (button) => button.textContent,
    );
    expect(buttons).toEqual(
      expect.arrayContaining([
        "Preferences",
        "Appearance",
        "AI roles",
        "Providers & keys",
        "Install & manage",
        "Import, backup & reset",
        "Stored media",
        "Options",
        "Configuration file",
        "Operator Access",
      ]),
    );
  });

  it("applies a provider deep link once and allows subsequent navigation", async () => {
    const view = render(
      <SettingsDialog open initialKey="llm.providers" onOpenChange={vi.fn()} />,
    );
    expect(await screen.findByText("Presets pane")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "AI roles" }));
    expect(await screen.findByText("Slots pane")).toBeTruthy();
    view.rerender(
      <SettingsDialog
        open={false}
        initialKey="llm.providers"
        onOpenChange={vi.fn()}
      />,
    );
    view.rerender(
      <SettingsDialog open initialKey="llm.providers" onOpenChange={vi.fn()} />,
    );
    expect(await screen.findByText("Presets pane")).toBeTruthy();
  });

  it("retains a model role deep link when mount effects are replayed", async () => {
    render(
      <StrictMode>
        <SettingsDialog open initialKey="llm.slots" onOpenChange={vi.fn()} />
      </StrictMode>,
    );
    expect(await screen.findByText("Slots pane")).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "AI roles" })
        .getAttribute("aria-current"),
    ).toBe("page");
  });

  it("labels search and clears a stale query after a locale change", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    const search = screen.getByRole("textbox", { name: "Search settings..." });
    fireEvent.change(search, { target: { value: "operator" } });
    expect((search as HTMLInputElement).value).toBe("operator");

    await act(async () => {
      await i18n.changeLanguage("zh-CN");
    });

    const localizedSearch = screen.getByRole("textbox", {
      name: "搜索设置...",
    });
    await waitFor(() =>
      expect((localizedSearch as HTMLInputElement).value).toBe(""),
    );
  });
});

it("keeps a visible focus ring around the settings search", () => {
  render(<SettingsDialog open onOpenChange={vi.fn()} />);
  const search = screen.getByRole("textbox", {
    name: i18n.t("settings.searchPlaceholder"),
  });
  expect(search.parentElement?.className).toContain("focus-within:ring-1");
});

it("avoids auto-focusing the search box on coarse-pointer devices and shows sidebar scroll fade", () => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(pointer: coarse)",
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  try {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);
    const search = screen.getByRole("textbox", {
      name: i18n.t("settings.searchPlaceholder"),
    });
    expect(document.activeElement).not.toBe(search);
    const nav = screen.getByRole("navigation", {
      name: i18n.t("settings.title"),
    });
    expect(nav.parentElement?.querySelector(".bg-linear-to-t")).toBeTruthy();
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});
