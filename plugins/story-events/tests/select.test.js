import { describe, expect, it } from "vitest";
import { conditionFingerprint } from "@covel/plugin-handlers-utils/conditions";
import { selectEvent } from "../lib/select.js";

const state = {
  dimensions: { alarm: { value: 4, version: 2 } },
  time: { phase: 3 },
};
const loud = {
  id: "choir",
  when: { dimension: "alarm", gte: 3 },
  payload: "x",
};
const louder = {
  id: "king",
  when: { dimension: "alarm", gte: 4 },
  payload: "y",
  priority: 5,
};

describe("selectEvent", () => {
  it("picks the highest-priority met event, breaking ties by ID", () => {
    expect(
      selectEvent({ events: [loud, louder], revealed: {}, state, turn: 3 })
        .event?.id,
    ).toBe("king");
    const tie = { ...loud, id: "a-first" };
    expect(
      selectEvent({ events: [loud, tie], revealed: {}, state, turn: 3 }).event
        ?.id,
    ).toBe("a-first");
  });

  it("fires once by default and respects cooldown for repeatable events", () => {
    const revealed = { choir: { lastTurn: 2 } };
    expect(
      selectEvent({ events: [loud], revealed, state, turn: 9 }).event,
    ).toBeNull();
    const repeat = { ...loud, once: false, cooldownTurns: 2 };
    expect(
      selectEvent({ events: [repeat], revealed, state, turn: 4 }).event,
    ).toBeNull();
    expect(
      selectEvent({ events: [repeat], revealed, state, turn: 5 }).event?.id,
    ).toBe("choir");
  });

  it("unlocks a follow-up event only after its predecessor and the delay", () => {
    const first = {
      id: "first",
      when: { dimension: "alarm", gte: 1 },
      payload: "a",
    };
    const second = {
      id: "second",
      when: { revealed: "first", turnsSinceGte: 2 },
      payload: "b",
      priority: 9,
    };
    const events = [first, second];
    expect(
      selectEvent({ events, revealed: {}, state, turn: 1 }).event?.id,
    ).toBe("first");
    const afterFirst = { first: { firstTurn: 1, lastTurn: 1 } };
    expect(
      selectEvent({ events, revealed: afterFirst, state, turn: 2 }).event,
    ).toBeNull();
    expect(
      selectEvent({ events, revealed: afterFirst, state, turn: 3 }).event?.id,
    ).toBe("second");
  });

  it("skips disabled events and reports unresolved references without payloads", () => {
    const disabled = { ...loud, enabled: false };
    const broken = {
      id: "broken",
      when: { dimension: "renown", gte: 1 },
      payload: "secret",
    };
    const result = selectEvent({
      events: [disabled, broken],
      revealed: {},
      state,
      turn: 1,
    });
    expect(result.event).toBeNull();
    expect(result.diagnostics).toEqual(["broken: unknown dimension: renown"]);
    expect(JSON.stringify(result.diagnostics)).not.toContain("secret");
  });

  it("honors armed events only when their condition fingerprint matches the current event.when", () => {
    const semantic = {
      id: "hidden-door",
      when: { judge: "The protagonist notices the brass latch.", id: "latch" },
      payload: "A narrow passage opens behind the paneling.",
    };
    const matchingArmed = {
      "hidden-door": {
        eventId: "hidden-door",
        armedTurn: 1,
        fingerprint: conditionFingerprint(semantic.when, "en-US"),
      },
    };
    expect(
      selectEvent({
        events: [semantic],
        revealed: {},
        state: { ...state, locale: "en-US" },
        turn: 2,
        armed: matchingArmed,
        evalOptions: { deferSemantic: true },
      }).event?.id,
    ).toBe("hidden-door");

    // Edited event.when changes fingerprint -> stale armed entry is ignored.
    const edited = {
      ...semantic,
      when: { judge: "The protagonist pries open the brass latch.", id: "latch" },
    };
    expect(
      selectEvent({
        events: [edited],
        revealed: {},
        state: { ...state, locale: "en-US" },
        turn: 2,
        armed: matchingArmed,
        evalOptions: { deferSemantic: true },
      }).event,
    ).toBeNull();

    // Armed entry missing fingerprint is also ignored.
    expect(
      selectEvent({
        events: [semantic],
        revealed: {},
        state: { ...state, locale: "en-US" },
        turn: 2,
        armed: { "hidden-door": { eventId: "hidden-door", armedTurn: 1 } },
        evalOptions: { deferSemantic: true },
      }).event,
    ).toBeNull();
  });
});
