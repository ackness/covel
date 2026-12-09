import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { nestedToFlat } from "@json-render/core";
import { JSONUIProvider, Renderer } from "@json-render/react";
import i18n from "@/i18n";
import { covelRegistry } from "../../catalog.js";
import { PluginPanel } from "@/components/session/plugin-panel.js";

vi.mock("react-force-graph-2d", () => ({ default: () => null }));
vi.mock("@/stores/session-store.js", () => ({
  useSession: () => ({
    state: { gameState: { characters: [] }, pendingInteractionDrafts: [] },
  }),
}));
afterEach(cleanup);

function renderControls(type: string, valueProp = "value") {
  const changed = vi.fn();
  const spec = nestedToFlat({
    type: "Stack",
    children: ["first", "second"].map((key) => ({
      type,
      props: {
        label: { "en-US": "Control", "ru-RU": "Поле" },
        [valueProp]: { $bindState: `/${key}` },
        options: [
          {
            value: "initial",
            label: { "en-US": "Initial", "ru-RU": "Исходное" },
          },
          { value: "edited", label: "Edited" },
        ],
      },
    })),
  });
  const view = render(
    <JSONUIProvider
      registry={covelRegistry}
      initialState={{
        first: valueProp === "checked" ? false : "initial",
        second: valueProp === "checked" ? false : "initial",
      }}
      handlers={{}}
      onStateChange={changed}
    >
      <Renderer spec={spec} registry={covelRegistry} />
    </JSONUIProvider>,
  );
  return { ...view, changed };
}

describe("catalog interactive accessibility through the real registry and state provider", () => {
  it("names native switch buttons, preserves independent checked bindings, and does not submit forms", async () => {
    await i18n.changeLanguage("en-US");
    const { changed } = renderControls("Switch", "checked");
    const switches = screen.getAllByRole("switch", { name: "Control" });
    const first = switches[0]!;
    const second = switches[1]!;
    expect(first.tagName).toBe("BUTTON");
    expect(first.getAttribute("type")).toBe("button");
    expect(first.getAttribute("aria-checked")).toBe("false");
    first.focus();
    expect(document.activeElement).toBe(first);
    fireEvent.click(first);
    expect(first.getAttribute("aria-checked")).toBe("true");
    expect(second.getAttribute("aria-checked")).toBe("false");
    expect(changed).toHaveBeenLastCalledWith([{ path: "/first", value: true }]);
    fireEvent.click(screen.getAllByText("Control")[1]!);
    expect(second.getAttribute("aria-checked")).toBe("true");
    expect(changed).toHaveBeenLastCalledWith([
      { path: "/second", value: true },
    ]);
  });

  it.each(["Input", "Textarea", "Select"])(
    "associates duplicate %s labels with stable unique IDs and preserves localized bindings",
    async (type) => {
      await i18n.changeLanguage("en-US");
      const { container, changed } = renderControls(type);
      const controls = screen.getAllByLabelText("Control") as Array<
        HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
      >;
      const first = controls[0]!;
      const second = controls[1]!;
      expect(first.id).not.toBe("");
      expect(first.id).not.toBe(second.id);
      const ids = [first.id, second.id];
      const labels = [...container.querySelectorAll("label")];
      expect(labels.map((label) => label.control)).toEqual([first, second]);
      expect(labels.map((label) => label.htmlFor)).toEqual(ids);
      fireEvent.change(first, { target: { value: "edited" } });
      expect(first.value).toBe("edited");
      expect(second.value).toBe("initial");
      expect(changed).toHaveBeenLastCalledWith([
        { path: "/first", value: "edited" },
      ]);
      await act(async () => {
        await i18n.changeLanguage("ru-RU");
      });
      expect(
        screen.getAllByLabelText("Поле").map((control) => control.id),
      ).toEqual(ids);
      if (type === "Select")
        expect(
          screen.getAllByRole("option", { name: "Исходное" }),
        ).toHaveLength(2);
      // jsdom resolves label.control but does not implement browser label-focus
      // or native keyboard activation/inert. Those require the browser probe.
    },
  );

  it("retains the existing panel inert boundary for every newly labelable control", () => {
    const spec = {
      alwaysRender: true,
      view: {
        component: "Stack",
        children: ["Input", "Textarea", "Select", "Switch"].map(
          (component) => ({
            component,
            props: {
              label: component,
              value: { $bindState: "/text" },
              checked: { $bindState: "/checked" },
              options: [{ value: "initial", label: "Initial" }],
            },
          }),
        ),
      },
    };
    const props = {
      pluginId: "synthetic-owner",
      spec,
      stateOverride: { text: "initial", checked: false },
    };
    const { rerender } = render(<PluginPanel {...props} interactionLocked />);
    const controls = [
      screen.getByRole("textbox", { name: "Input" }),
      screen.getByRole("textbox", { name: "Textarea" }),
      screen.getByRole("combobox", { name: "Select" }),
      screen.getByRole("switch", { name: "Switch" }),
    ];
    for (const control of controls) {
      expect(control.closest("[inert]")?.getAttribute("aria-disabled")).toBe(
        "true",
      );
    }
    rerender(<PluginPanel {...props} />);
    for (const control of controls)
      expect(control.closest("[inert]")).toBeNull();
  });

  it("supports arrow/Home/End keyboard navigation on Tabs, aria-describedby and i18n options on FormField, and progressbar roles on StatBar/Progress", async () => {
    await i18n.changeLanguage("zh-CN");
    const spec = nestedToFlat({
      type: "Stack",
      children: [
        {
          type: "Tabs",
          props: {
            value: { $bindState: "/tab" },
            tabs: [
              { value: "one", label: "First" },
              { value: "two", label: "Second" },
              { value: "three", label: "Third" },
            ],
          },
        },
        {
          type: "FormField",
          props: {
            label: "Faction",
            fieldType: "select",
            description: "Pick your starting faction",
            value: { $bindState: "/faction" },
            options: [
              { value: "guild", label: { "en-US": "Guild", "zh-CN": "公会" } },
            ],
          },
        },
        {
          type: "FormField",
          props: {
            label: "Power",
            fieldType: "number",
            control: "slider",
            min: 0,
            max: 10,
            step: 1,
            value: { $bindState: "/power" },
          },
        },
        {
          type: "StatBar",
          props: { label: "HP", value: 3, max: 0 },
        },
        {
          type: "Progress",
          props: { label: "Quest", value: 4, max: 8 },
        },
        {
          type: "SearchInput",
          props: { value: { $bindState: "/q" } },
        },
        {
          type: "Card",
          props: { collapsible: true, defaultExpanded: false },
          children: [
            { type: "Text", props: { content: "Card header" } },
            { type: "Text", props: { content: "Card details" } },
          ],
        },
      ],
    });

    render(
      <JSONUIProvider
        registry={covelRegistry}
        initialState={{ tab: "one", faction: "", power: 5, q: "" }}
        handlers={{}}
      >
        <Renderer spec={spec} registry={covelRegistry} />
      </JSONUIProvider>,
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(tabs[1]!, { key: "End" });
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(tabs[2]!, { key: "Home" });
    expect(document.activeElement).toBe(tabs[0]);

    const select = screen.getByRole("combobox", { name: "Faction" });
    expect(select.getAttribute("aria-describedby")).toBeTruthy();
    expect(screen.getByRole("option", { name: "公会" })).toBeTruthy();

    expect(screen.getByRole("slider", { name: "Power" })).toBeTruthy();
    expect(screen.getByRole("spinbutton", { name: "Power数值" })).toBeTruthy();

    const hpBar = screen.getByRole("progressbar", { name: "HP" });
    expect(hpBar.getAttribute("aria-valuemax")).toBe("0");
    const questBar = screen.getByRole("progressbar", { name: "Quest" });
    expect(questBar.getAttribute("aria-valuenow")).toBe("4");

    expect(screen.getByRole("textbox", { name: "搜索" })).toBeTruthy();
    const cardToggle = screen.getByRole("button", { name: "展开" });
    expect(cardToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(cardToggle);
    expect(screen.getByText("Card details")).toBeTruthy();
  });
});
