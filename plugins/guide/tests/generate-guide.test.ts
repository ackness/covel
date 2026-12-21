import {
  getToolContent,
  getPendingProposals,
} from "@covel/plugin-handlers-utils";

import { tool, z } from "@covel/tools";
import { describe, expect, it } from "vitest";
import createGenerateGuide from "../tools/generate-guide.js";

describe("generate-guide", () => {
  const prompts = [
    { kind: "observe" as const, text: "我先观察破庙梁上的影子有没有呼吸声" },
    { kind: "ask" as const, text: "我低声问苏婉有没有认出这道符纹" },
    { kind: "act" as const, text: "我握紧短刀，绕到供桌侧面查看灰痕" },
  ];
  const context = {
    sessionId: "session-1",
    turnId: "turn-7",
    pluginId: "guide",
    runtimeId: "guide",
  };

  it("writes fixed-slot message data for the plugin-message UI", async () => {
    const guideTool = createGenerateGuide({ tool, z });
    const result = await guideTool.execute(
      {
        scene: "破庙暗影",
        recap:
          "你和苏婉已经追踪符纹来到破庙，并约定先确认暗影身份再继续深入。梁上传来的动静让原定调查出现了新的风险。",
        decision: "你现在要先确认梁上暗影，还是继续检查供桌旁的符纹？",
        prompts,
      },
      context,
    );

    expect(getToolContent(result).scene).toBe("破庙暗影");
    expect(getToolContent(result).recap).toBe(
      "你和苏婉已经追踪符纹来到破庙，并约定先确认暗影身份再继续深入。梁上传来的动静让原定调查出现了新的风险。",
    );
    expect(getToolContent(result).decision).toBe(
      "你现在要先确认梁上暗影，还是继续检查供桌旁的符纹？",
    );
    expect(getToolContent(result).prompts).toHaveLength(3);

    const proposals = getPendingProposals(result);
    expect(proposals).toHaveLength(1);
    const [proposal] = proposals;
    expect(proposal).toMatchObject({
      type: "plugin.data.batch",
      sessionId: "session-1",
      turnId: "turn-7",
      source: { pluginId: "guide", runtimeId: "guide" },
    });

    const items = proposal.payload.items as Array<{
      namespace: string;
      key: string;
      value: unknown;
    }>;
    expect(items).toContainEqual({
      namespace: "message",
      key: "__turnId",
      value: "turn-7",
    });
    expect(items).toContainEqual({
      namespace: "message",
      key: "scene",
      value: "破庙暗影",
    });
    expect(items).toContainEqual({
      namespace: "message",
      key: "recap",
      value:
        "你和苏婉已经追踪符纹来到破庙，并约定先确认暗影身份再继续深入。梁上传来的动静让原定调查出现了新的风险。",
    });
    expect(items).toContainEqual({
      namespace: "message",
      key: "decision",
      value: "你现在要先确认梁上暗影，还是继续检查供桌旁的符纹？",
    });
    expect(items).toContainEqual({
      namespace: "message",
      key: "prompt2Text",
      value: "我低声问苏婉有没有认出这道符纹",
    });
    expect(items).toContainEqual({
      namespace: "message",
      key: "prompt3Icon",
      value: "zap",
    });
    expect(items).toContainEqual({
      namespace: "message",
      key: "prompt6Text",
      value: "",
    });
  });

  it("accepts a short Chinese recap and decision and the maximum lengths", async () => {
    const guideTool = createGenerateGuide({ tool, z });
    const minimumResult = await guideTool.execute(
      {
        scene: "边界场景",
        recap: "前".repeat(5),
        decision: "进去吗？",
        prompts,
      },
      context,
    );
    const maximumResult = await guideTool.execute(
      {
        scene: "边界场景",
        recap: "前".repeat(600),
        decision: "问".repeat(300),
        prompts,
      },
      context,
    );
    // The bounds are sized for every language: a three-sentence English
    // recap is about twice as long in characters as the same in Chinese.
    const english = await guideTool.execute(
      {
        scene: "The Flooded Stair",
        recap:
          "You followed Su Yao down the ferry stair after the third bell. The rope at the iron post was cut within the hour, and black tide-salt marks the same edge as Qi's letter. You promised the clerk that you would report back before the curfew horn.",
        decision:
          "Do you go down to the dry riverbed now, or report to the clerk first as you promised?",
        prompts: [
          {
            kind: "observe",
            text: "I study the cut end of the rope before touching anything else.",
          },
          {
            kind: "ask",
            text: "I ask Su Yao who had the watch here an hour ago.",
          },
          {
            kind: "act",
            text: "I go down the stair, lamp shuttered, one step at a time.",
          },
        ],
      },
      context,
    );
    expect(getToolContent(english).recap.length).toBeGreaterThan(240);

    expect(getToolContent(minimumResult).recap).toHaveLength(5);
    expect(getToolContent(minimumResult).decision).toHaveLength(4);
    expect(getToolContent(maximumResult).recap).toHaveLength(600);
    expect(getToolContent(maximumResult).decision).toHaveLength(300);
  });

  it("takes a reply written as plain text and shows it without a tag", async () => {
    const guideTool = createGenerateGuide({ tool, z });
    const result = await guideTool.execute(
      {
        scene: "石屋门外的问话",
        recap: "屋里的人已经知道门外有人，布兰诺克刚踩响一块松石板。",
        decision: "接下来是答话、绕路还是硬闯？",
        prompts: [
          "隔着门喊话，问他是不是科尔文",
          { kind: "act", text: "绕到石屋侧面找窗或后门" },
          "低声说自己是送灯油来的",
        ],
      },
      context,
    );
    expect(getToolContent(result).prompts).toEqual([
      { text: "隔着门喊话，问他是不是科尔文" },
      expect.objectContaining({ kind: "act", icon: "zap" }),
      { text: "低声说自己是送灯油来的" },
    ]);
    const items = getPendingProposals(result)[0]!.payload.items as Array<{
      key: string;
      value: unknown;
    }>;
    const value = (key: string) =>
      items.find((item) => item.key === key)?.value;
    expect(value("prompt1Text")).toBe("隔着门喊话，问他是不是科尔文");
    expect(value("prompt1Label")).toBe("");
    expect(value("prompt1Color")).toBe("");
    expect(value("prompt2Color")).toBe("green");
  });

  it("stores the session-language kind label instead of a multilingual model value", async () => {
    const guideTool = createGenerateGuide({ tool, z });
    const result = await guideTool.execute(
      {
        scene: "The Flooded Stair",
        recap: "The water is rising.",
        decision: "Which system do you keep running?",
        prompts: [
          { kind: "act", text: "Keep the radio on." },
          { kind: "ask", text: "Ask Dara." },
          { kind: "observe", text: "Watch the gauge." },
        ],
      },
      {
        ...context,
        messages: {
          translations: { Act: "Act now" },
          labels: { Act: { en: "Act", zh: "行动" } },
        },
      },
    );

    const items = getPendingProposals(result)[0]!.payload.items as Array<{
      key: string;
      value: unknown;
    }>;
    expect(items.find((item) => item.key === "prompt1Label")?.value).toBe(
      "Act now",
    );
  });

  it("rejects an empty recap or decision and one over the maximum", async () => {
    const guideTool = createGenerateGuide({ tool, z });
    const baseParams = {
      scene: "边界场景",
      recap: "前".repeat(20),
      decision: "问".repeat(8),
      prompts,
    };

    await expect(
      guideTool.execute({ ...baseParams, recap: "  ", decision: "" }, context),
    ).rejects.toMatchObject({
      name: "ToolValidationError",
      details: expect.arrayContaining([
        expect.objectContaining({ path: "recap" }),
        expect.objectContaining({ path: "decision" }),
      ]),
    });

    await expect(
      guideTool.execute(
        {
          ...baseParams,
          recap: "长".repeat(601),
          decision: "长".repeat(301),
        },
        context,
      ),
    ).rejects.toMatchObject({
      name: "ToolValidationError",
      details: expect.arrayContaining([
        expect.objectContaining({ path: "recap" }),
        expect.objectContaining({ path: "decision" }),
      ]),
    });
  });
});
