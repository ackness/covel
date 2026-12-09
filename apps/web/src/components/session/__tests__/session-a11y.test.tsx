import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BookOpen, Sparkles, Wrench } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPlugin } from "@covel/shared";
import i18n from "@/i18n/index.js";
import { SessionBreadcrumb } from "../session-breadcrumb.js";
import { ComposerModeBar } from "../game-view/composer-mode-bar.js";
import type { ComposerMode } from "../game-view/composer-modes.js";
import type { ComposerModes } from "../game-view/use-composer-modes.js";
import { PanelTabMenu } from "../panel-tab-menu.js";
import { SessionPluginItem } from "../plugin-list-panel/session-plugin-item.js";
import { RawJsonBlock } from "../chat-messages/message-primitives.js";
import { RuntimeChip } from "../execution-runtime-status.js";
import { DimensionActions } from "../session-prep/dimension-actions.js";

const PLUGIN: SessionPlugin = {
  id: "probe",
  displayName: "Probe",
  description: "Inspects scene state.",
  source: "community",
  kind: "plugin",
  executionMode: "code",
  hostState: "loaded",
  runtimeCount: 0,
  provides: [],
  requires: [],
  optional: [],
  conflicts: [],
  extensions: [],
  eventTopics: [],
  tags: [],
  runtimes: [],
  tools: [],
  userSettings: [],
  languages: { text: ["en"], instructions: ["en"] },
  active: true,
  locked: false,
  serverCodeApproved: true,
  sessionState: "active",
};

beforeEach(async () => {
  await i18n.changeLanguage("en-US");
});
afterEach(cleanup);

describe("Session accessibility semantics and keyboard controls", () => {
  it("labels SessionBreadcrumb navigation, buttons, and current page", () => {
    render(
      <SessionBreadcrumb
        step="prep"
        worldName="Lantern Bay"
        onGoWorldSelect={vi.fn()}
      />,
    );
    const nav = screen.getByRole("navigation", {
      name: i18n.t("session.breadcrumb"),
    });
    expect(nav).toBeTruthy();
    const back = screen.getByRole("button", {
      name: i18n.t("session.breadcrumbWorldSelect"),
    });
    expect(back.getAttribute("type")).toBe("button");
    const current = screen.getByText("Lantern Bay");
    expect(current.getAttribute("aria-current")).toBe("page");
  });

  it("navigates ComposerModeBar radios with Arrow, Home, and End keys", () => {
    const selectKind = vi.fn();
    const modes: ComposerMode[] = [
      { kind: "say", label: "Say", text: "required", actor: true, fields: [] },
      { kind: "act", label: "Act", text: "required", actor: true, fields: [] },
      {
        kind: "direct",
        label: "Direct",
        text: "required",
        actor: false,
        fields: [],
      },
    ];
    const composerModes: ComposerModes = {
      modes,
      mode: modes[0]!,
      selectKind,
      fieldValues: {},
      setFieldValue: vi.fn(),
      fieldsKey: "say",
      restore: vi.fn(),
      switcher: null,
      switchCharacter: vi.fn(async () => {}),
      acceptsInput: () => true,
      submit: () => true,
    };

    render(
      <ComposerModeBar
        t={i18n.t}
        composerModes={composerModes}
        executing={false}
      />,
    );
    const radios = screen.getAllByRole("radio");
    radios[0]!.focus();
    fireEvent.keyDown(radios[0]!, { key: "ArrowRight" });
    expect(selectKind).toHaveBeenCalledWith("act");
    expect(document.activeElement).toBe(radios[1]);

    fireEvent.keyDown(radios[1]!, { key: "End" });
    expect(selectKind).toHaveBeenCalledWith("direct");
    expect(document.activeElement).toBe(radios[2]);

    fireEvent.keyDown(radios[2]!, { key: "Home" });
    expect(selectKind).toHaveBeenCalledWith("say");
    expect(document.activeElement).toBe(radios[0]);
  });

  it("opens PanelTabMenu via keyboard and moves focus across menuitemradio buttons", () => {
    const onSelect = vi.fn();
    render(
      <PanelTabMenu
        label="All panels"
        active="world"
        onSelect={onSelect}
        items={[
          { value: "world", label: "World", icon: BookOpen },
          { value: "memory", label: "Memory", icon: Sparkles },
          { value: "tools", label: "Tools", icon: Wrench },
        ]}
      />,
    );

    const trigger = screen.getByRole("button", { name: "All panels" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const items = screen.getAllByRole("menuitemradio");
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1]!, { key: "End" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2]!, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
  });

  it("uses shared Switch and aria-expanded on SessionPluginItem", () => {
    const onToggle = vi.fn();
    render(
      <SessionPluginItem plugin={PLUGIN} sessionId="s" onToggle={onToggle} />,
    );
    const disclosure = screen.getByRole("button", { name: /Probe/ });
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(disclosure);
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");

    const toggle = screen.getByRole("switch");
    expect(toggle.getAttribute("data-slot")).toBe("switch");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledWith("probe", false);
  });

  it("keeps compact action buttons at least 24x24px via size-6", () => {
    render(
      <>
        <RawJsonBlock content='{"ok":true}' />
        <RuntimeChip
          rt={{
            pluginId: "p",
            runtimeId: "r",
            label: "Narrator",
            status: "completed",
          }}
          canRetry
          onRetry={vi.fn()}
          retryFromLabel="Retry Narrator"
        />
      </>,
    );
    expect(
      screen.getByRole("button", { name: i18n.t("common.copy") }).className,
    ).toContain("size-6");
    expect(
      screen.getByRole("button", { name: "Retry Narrator" }).className,
    ).toContain("size-6");
  });

  it("renders DimensionActions export link without nested buttons", () => {
    render(<DimensionActions worldId="haruka-academy" enabled />);
    const downloadLink = screen.getByRole("link", {
      name: i18n.t("session.exportDimensions"),
    });
    expect(downloadLink.getAttribute("download")).toBe("");
    expect(downloadLink.querySelector("button")).toBeNull();
  });
});
