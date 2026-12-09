import { describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { parseDiceNotation } from "../rpc/dice.js";
import roll from "../rpc/roll.js";
import registerDiceCheck from "../server/index.js";
import { loadPluginMessages, makeRandom } from "@covel/plugin-test-utils";

// What the host gives a handler as `ctx.messages`: this plugin's
// `locales/*.yaml` translations for the session's language.
const pluginRoot = new URL("..", import.meta.url);
const session = async (locale) => ({
  locale,
  messages: await loadPluginMessages(pluginRoot, locale),
});

describe("dice-check roll command", () => {
  it("binds JSON-render quick-roll buttons to the canonical roll command", async () => {
    const panel = JSON.parse(
      await readFile(
        new URL("../runtimes/recorder/ui/checks-panel.json", import.meta.url),
        "utf8",
      ),
    );
    const quickRollCard = panel.view.children[0];
    const buttons = quickRollCard.children[1].children;

    expect(panel.alwaysRender).toBe(true);
    expect(buttons.map((button) => button.on.click)).toEqual([
      {
        action: "invokeCommand",
        params: { command: "roll", args: { notation: "1d20" } },
      },
      {
        action: "invokeCommand",
        params: { command: "roll", args: { notation: "2d6" } },
      },
    ]);
  });

  it("registers the roll RPC and the receipt guard from the package entry", () => {
    const registerRpc = vi.fn();
    const on = vi.fn();
    registerDiceCheck({ registerRpc, on });

    expect(registerRpc).toHaveBeenCalledWith(
      "roll",
      roll,
      expect.objectContaining({ description: expect.any(String) }),
    );
    expect(on).toHaveBeenCalledWith("PreToolUse", expect.any(Function));
  });

  it("rolls 1d20 by default and reads the SDK's bounded notation", () => {
    expect(parseDiceNotation(undefined)).toMatchObject({
      ok: true,
      notation: "1d20",
      spec: { count: 1, sides: 20 },
    });
    expect(parseDiceNotation(" 2D20KH1 ")).toMatchObject({
      ok: true,
      notation: "2d20kh1",
    });
    expect(parseDiceNotation("101d6")).toEqual({
      ok: false,
      code: "invalid-count",
    });
  });

  it("reads notation from command args and returns a host-safe result", async () => {
    const result = await roll(
      {
        command: "roll",
        raw: "/roll 4d8",
        argv: ["4d8"],
        args: { notation: "4d8" },
      },
      { locale: "en-US", store: {}, random: makeRandom() },
    );

    expect(result.ok).toBe(true);
    expect(result.message).toContain("4d8");
    expect(result.data.notation).toBe("4d8");
    expect(result.data.rolls).toHaveLength(4);
    expect(result.data.total).toBe(
      result.data.rolls.reduce((sum, value) => sum + value, 0),
    );
    for (const value of result.data.rolls) {
      expect(value).toBeGreaterThanOrEqual(1);
      expect(value).toBeLessThanOrEqual(8);
    }
    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it("localizes validation errors from the session locale", async () => {
    const zh = await roll(
      { args: { notation: "0d6" } },
      await session("zh-CN"),
    );
    const en = await roll(
      { args: { notation: "2d1001" } },
      await session("en-US"),
    );

    expect(zh).toMatchObject({ ok: false, data: { code: "invalid-count" } });
    expect(zh.message).toContain("骰子数量");
    expect(en).toMatchObject({ ok: false, data: { code: "invalid-sides" } });
    expect(en.message).toContain("Die sides");
  });

  it("uses English fallback for non-default and Traditional Chinese locales", async () => {
    for (const locale of ["ja-JP", "zh-Hant-TW", "zh-TW"]) {
      const result = await roll(
        { args: { notation: "bad" } },
        await session(locale),
      );
      expect(result.message).toContain("Enter dice like 2d6");
      expect(result.message).not.toContain("请这样输入");
    }

    const simplified = await roll(
      { args: { notation: "bad" } },
      await session("zh-Hans"),
    );
    expect(simplified.message).toContain("请这样输入");
  });
});
