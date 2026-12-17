// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ExecutionStep } from "@/stores/session-store/types.js";
import {
  resolveTurnEnding,
  resolveTurnStage,
  type TurnActivity,
} from "../use-document-session-state.js";

const step = (
  stage: ExecutionStep["stage"],
  status: ExecutionStep["status"],
): ExecutionStep => ({ runtimeId: "r", pluginId: "p", stage, status });

describe("resolveTurnStage", () => {
  it("names the stage of the latest active runtime", () => {
    const steps = [
      step("pre-turn", "completed"),
      step("pre-turn", "running"),
      step("narrative", "llm"),
    ];
    expect(resolveTurnStage(true, steps)).toBe("narrative");
  });

  it("skips settled rows and is absent when idle or unknown", () => {
    const steps = [
      step("narrative", "running"),
      step("post-turn", "completed"),
    ];
    expect(resolveTurnStage(true, steps)).toBe("narrative");
    expect(resolveTurnStage(false, steps)).toBeNull();
    expect(resolveTurnStage(true, [step(undefined, "running")])).toBeNull();
  });
});

describe("resolveTurnEnding", () => {
  it.each<[TurnActivity, TurnActivity, "ok" | "error" | null | undefined]>([
    ["executing", "idle", "ok"],
    ["waiting", "idle", "ok"],
    ["executing", "error", "error"],
    ["idle", "executing", null],
    ["idle", "waiting", null],
    // Nothing ran: keep whatever the last turn left.
    ["idle", "idle", undefined],
    ["error", "idle", undefined],
  ])("%s → %s gives %s", (previous, next, expected) => {
    expect(resolveTurnEnding(previous, next)).toBe(expected);
  });
});
