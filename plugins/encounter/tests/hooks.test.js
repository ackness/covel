import { describe, expect, it } from "vitest";
import requireRound from "../hooks/require-round.js";
import roundResult from "../hooks/round-result.js";
import { rememberPlan } from "../lib/turn-pool.js";
import { fightPlan } from "./fixtures.js";

const ctx = (turnId) => ({
  sessionId: "sess-h",
  turnId,
  runtimeId: "narrator/story",
  locale: "en-US",
});
const story = { output: { segments: [{ kind: "narration", text: "..." }] } };
const emitted = (data) => ({
  toolCall: {
    id: "c1",
    name: "emit-event",
    arguments: JSON.stringify({ topic: "combat.round", data }),
  },
  result: {
    success: true,
    result: JSON.stringify({ ok: true }),
    emittedEvents: [{ topic: "combat.round", data }],
  },
});

describe("encounter story hooks", () => {
  it("sends a story without the round's receipt back once", () => {
    rememberPlan("sess-h", "t1", fightPlan());
    const first = requireRound(ctx("t1"), story);
    expect(first.replace.correction).toMatch(/sent no `combat.round`/);
    expect(requireRound(ctx("t1"), story)).toEqual({ action: "continue" });
  });

  it("does not send back a story that sent the receipt, or without a fight", () => {
    rememberPlan("sess-h", "t2", fightPlan());
    roundResult(
      ctx("t2"),
      emitted({
        attack: { target: "barrow-hound", attribute: "might", hit: true },
      }),
    );
    expect(requireRound(ctx("t2"), story)).toEqual({ action: "continue" });
    rememberPlan("sess-h", "t3", { ...fightPlan(), active: false });
    expect(requireRound(ctx("t3"), story)).toEqual({ action: "continue" });
    // Not a story: another agent's output is not judged.
    rememberPlan("sess-h", "t4", fightPlan());
    expect(requireRound(ctx("t4"), { output: { facts: [] } })).toEqual({
      action: "continue",
    });
  });

  it("tells the story what the recorded round comes to", () => {
    rememberPlan("sess-h", "t5", fightPlan({ attack: [20, 4] }));
    const { replace } = roundResult(
      ctx("t5"),
      emitted({
        attack: { target: "barrow-hound", attribute: "might", hit: true },
      }),
    );
    const envelope = JSON.parse(replace.result.result);
    expect(envelope.ok).toBe(true);
    // 4 + 6 (critical) + 3 = 13 takes all 11: the hound falls and never bites.
    expect(envelope.combatResult).toContain(
      "You land a critical hit on Barrow hound for 13",
    );
    expect(envelope.combatResult).toContain("and it falls");
    expect(envelope.combatResult).not.toContain("Barrow hound: hits");
    expect(envelope.combatResult).toContain("The fight is won.");
  });
});
