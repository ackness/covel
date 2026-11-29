import { describe, expect, it } from "vitest";
import {
  isObjectiveAlias,
  normalizeObjectiveText,
  objectiveTextSimilarity,
} from "../src/objective-matching.js";

describe("objective-matching", () => {
  it("strips punctuation, whitespace, and leading Chinese urgency prefixes", () => {
    expect(normalizeObjectiveText("尽快把信号隔离备份！")).toBe(
      "把信号隔离备份",
    );
    expect(normalizeObjectiveText("赶在午夜前抵达北塔")).toBe("抵达北塔");
    expect(normalizeObjectiveText("在天亮之前检查日志")).toBe("检查日志");
  });

  it("matches equivalent Han objectives while rejecting opposite movement intent", () => {
    expect(
      objectiveTextSimilarity(
        "把这段来自未来的发射单独隔离备份一份",
        "将来自未来的发射隔离备份",
      ),
    ).toBeGreaterThan(0);
    expect(
      objectiveTextSimilarity("进入废弃反应堆核心", "离开废弃反应堆核心"),
    ).toBe(0);
  });

  it("compares non-Han objectives by significant words and detects aliases", () => {
    expect(
      objectiveTextSimilarity(
        "Inspect the relay log carefully",
        "Inspect relay log",
      ),
    ).toBeGreaterThan(0);
    expect(
      objectiveTextSimilarity(
        "Inspect the relay log",
        "Repair the engine core",
      ),
    ).toBe(0);
    expect(
      isObjectiveAlias("Inspect relay log", [
        "Inspect the relay log carefully",
        "Repair the engine core",
      ]),
    ).toBe(true);
    expect(
      isObjectiveAlias("Talk to the harbor master", [
        "Inspect the relay log carefully",
      ]),
    ).toBe(false);
  });
});
