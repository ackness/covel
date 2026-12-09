// @vitest-environment node
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SettingsStoreApi } from "@covel/settings";
import i18n, { i18nReady } from "@/i18n";
import {
  buildNavTree,
  filterNav,
  OPERATOR_ACCESS_NODE_ID,
} from "../navigation.js";

const emptyStore = {
  listEntries: () => [],
} as unknown as SettingsStoreApi;

describe("operator access settings navigation", () => {
  beforeAll(async () => {
    await i18nReady;
    await i18n.changeLanguage("zh-CN");
  });

  afterEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("exposes the browser credential pane in every locale", () => {
    const english = buildNavTree(emptyStore, { locale: "en-US" });
    const chinese = buildNavTree(emptyStore, { locale: "zh-CN" });

    expect(
      english.find((node) => node.id === OPERATOR_ACCESS_NODE_ID)?.label,
    ).toBe("Operator Access");
    expect(
      chinese.find((node) => node.id === OPERATOR_ACCESS_NODE_ID)?.label,
    ).toBe("运维访问");
  });

  it("leaves the pane out where the server checks no operator token", () => {
    const nodes = buildNavTree(emptyStore, {
      locale: "en-US",
      includeOperatorAccess: false,
    });

    expect(nodes.some((node) => node.id === OPERATOR_ACCESS_NODE_ID)).toBe(
      false,
    );
  });

  it("is discoverable through settings search", () => {
    const nodes = buildNavTree(emptyStore, { locale: "en-US" });

    // The pane and the Advanced group that holds it.
    expect(filterNav(nodes, "operator", "en-US")).toEqual([
      expect.objectContaining({ id: "group.advanced", kind: "header" }),
      expect.objectContaining({ id: OPERATOR_ACCESS_NODE_ID }),
    ]);
  });

  it("derives fixed navigation labels from the selected catalog", async () => {
    await i18n.changeLanguage("ru-RU");
    const nodes = buildNavTree(emptyStore, { locale: "ru-RU" });

    expect(nodes.find((node) => node.id === "appearance")?.label).toBe(
      "Оформление",
    );
    expect(
      nodes.find((node) => node.id === OPERATOR_ACCESS_NODE_ID)?.label,
    ).toBe("Доступ оператора");
    expect(nodes.find((node) => node.id === "packages")?.label).toBe(
      "Установка и управление",
    );
  });

  it("lists stored media next to the data pane, except on a hosted server", () => {
    const ids = (includeMediaLibrary?: boolean) =>
      buildNavTree(emptyStore, { locale: "en-US", includeMediaLibrary }).map(
        (node) => node.id,
      );

    expect(ids().indexOf("media-library")).toBe(ids().indexOf("data") + 1);
    expect(
      buildNavTree(emptyStore, { locale: "en-US" }).find(
        (node) => node.id === "media-library",
      )?.label,
    ).toBe("Stored media");
    expect(ids(false)).not.toContain("media-library");
  });

  it("uses localized plugin names while keeping plugin ids stable", () => {
    const pluginStore = {
      listEntries: () => [
        {
          key: "plugin.chat-mode-narrator.enabled",
          group: "plugin",
          pluginId: "chat-mode-narrator",
        },
      ],
    } as unknown as SettingsStoreApi;

    const english = buildNavTree(pluginStore, {
      locale: "en-US",
      pluginDisplayNames: {
        "chat-mode-narrator": {
          zh: "对话叙事",
          en: "Dialogue Narrator",
        },
      },
    });

    expect(
      english.find((node) => node.id === "plugin.chat-mode-narrator"),
    ).toEqual(expect.objectContaining({ label: "Dialogue Narrator" }));
  });
});
