import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { SettingEntry } from "@covel/settings";
import i18n from "@/i18n";
import { SettingWidget } from "../widgets/index.js";

const settings = vi.hoisted(() => ({
  value: 120 as unknown,
  writable: true,
  overridden: false,
  set: vi.fn(),
  restoreDefault: vi.fn(),
}));
vi.mock("../use-settings-save.js", () => ({
  useSettingsWritable: () => settings.writable,
}));

vi.mock("../use-settings.js", () => ({
  useSetting: () => [settings.value, settings.set],
  useSettingOverride: () => [settings.overridden, settings.restoreDefault],
  useServerSettingState: () => undefined,
}));

const wait: SettingEntry = {
  key: "demo.wait",
  label: "Wait",
  widget: "number",
  group: "general",
  default: 120,
  min: 15,
  max: 1800,
  schema: z.number().int().min(15).max(1800),
};

describe("SettingWidget editing", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en-US");
    settings.value = 120;
    settings.writable = true;
    settings.overridden = false;
    settings.set.mockReset();
    settings.restoreDefault.mockReset();
  });
  afterEach(() => cleanup());

  it("writes a number when the field is left, not on each key press", () => {
    render(<SettingWidget entry={wait} />);
    const input = screen.getByLabelText("Wait") as HTMLInputElement;
    // "3" and "" are outside the range; the old per-key write refused them
    // and put the stored value back, so "300" could not be typed.
    for (const text of ["", "3", "30", "300"]) {
      fireEvent.change(input, { target: { value: text } });
      expect(input.value).toBe(text);
    }
    expect(settings.set).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(settings.set).toHaveBeenCalledExactlyOnceWith(300);
  });

  it("marks out-of-range values as aria-invalid with inline validation instead of silently clamping", () => {
    render(<SettingWidget entry={wait} />);
    const input = screen.getByLabelText("Wait") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.blur(input);
    expect(input.value).toBe("5");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("15");
    expect(settings.set).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "99999.6" } });
    fireEvent.blur(input);
    expect(input.value).toBe("99999.6");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("1,800");
    expect(settings.set).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "60" } });
    expect(input.getAttribute("aria-invalid")).toBeNull();
    fireEvent.blur(input);
    expect(settings.set).toHaveBeenCalledExactlyOnceWith(60);
  });

  it("shows inline validation when left empty and preserves unchanged values", () => {
    render(<SettingWidget entry={wait} />);
    const input = screen.getByLabelText("Wait") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(input.value).toBe("");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe(
      i18n.t("settings.numberRequired"),
    );

    fireEvent.change(input, { target: { value: "120" } });
    fireEvent.blur(input);
    expect(settings.set).not.toHaveBeenCalled();
  });

  it("writes a draft that is still open when the field unmounts", () => {
    const view = render(<SettingWidget entry={wait} />);
    fireEvent.change(screen.getByLabelText("Wait"), {
      target: { value: "240" },
    });
    view.unmount();
    expect(settings.set).toHaveBeenCalledExactlyOnceWith(240);
  });

  it("offers the default only for a value the player set", () => {
    const view = render(<SettingWidget entry={wait} />);
    expect(screen.queryByRole("button", { name: "Use default" })).toBeNull();
    settings.overridden = true;
    view.rerender(<SettingWidget entry={wait} />);
    fireEvent.click(screen.getByRole("button", { name: "Use default" }));
    expect(settings.restoreDefault).toHaveBeenCalledTimes(1);
  });

  it("shows a framework description that only the catalog holds", () => {
    settings.value = false;
    render(
      <SettingWidget
        entry={{
          key: "ui.expandTurnUpdates",
          label: "Expand turn updates",
          widget: "toggle",
          group: "general",
          default: false,
          schema: z.boolean(),
        }}
      />,
    );
    expect(screen.getByText(/instead of folded into one line/)).toBeTruthy();
  });
});

it("F-199 disables setting writes while allowing secret visibility", async () => {
  await i18n.changeLanguage("en-US");
  settings.value = 120;
  settings.writable = false;
  settings.overridden = true;
  render(
    <>
      <SettingWidget entry={wait} />
      <SettingWidget
        entry={{
          ...wait,
          key: "demo.secret",
          label: "Secret",
          widget: "secret",
          default: "",
          schema: z.string(),
        }}
      />
    </>,
  );
  expect(screen.getByLabelText("Wait").matches(":disabled")).toBe(true);
  expect(screen.queryByRole("button", { name: "Use default" })).toBeNull();
  expect(screen.getByLabelText("Secret").matches(":disabled")).toBe(true);
  expect(
    screen.getByRole("button", { name: "Show" }).matches(":disabled"),
  ).toBe(false);
});
