import { describe, expect, it } from "vitest";
import {
  getPendingProposals,
  getToolContent,
} from "@covel/plugin-handlers-utils";
import handler from "../runtimes/recorder/handler.js";
import verifyRound from "../hooks/verify-round.js";
import { rememberPlan } from "../lib/turn-pool.js";
import { fightPlan } from "./fixtures.js";

function record(plan, data) {
  return handler({
    pluginId: "encounter",
    runtimeId: "encounter/recorder",
    sessionId: "sess-1",
    turnId: "turn-9",
    logicalTurn: 4,
    locale: "en-US",
    inputs: { plan: { value: plan } },
    triggerEvent: { topic: "combat.round", data },
  });
}

const writes = (result) => getToolContent(result).effects.pluginData;

describe("encounter recorder", () => {
  it("opens a fight with the foes the story named", async () => {
    const plan = { ...fightPlan(), active: false, round: 0, foes: [] };
    const result = await record(plan, {
      start: ["barrow-hound", "barrow-hound"],
    });
    const [state, message] = writes(result);
    expect(state).toMatchObject({
      namespace: "encounter",
      key: "current",
      value: {
        active: true,
        round: 0,
        startedTurn: 4,
        player: { hp: 12, maxHp: 12 },
      },
    });
    expect(
      state.value.foes.map(({ key, statusLabel }) => [key, statusLabel]),
    ).toEqual([
      ["barrow-hound-1", expect.anything()],
      ["barrow-hound-2", expect.anything()],
    ]);
    expect(message.value.lines[0].text).toBe(
      "A fight begins: Barrow hound 1, Barrow hound 2.",
    );
    expect(getPendingProposals(result)).toEqual([]);
  });

  it("applies a round and patches the player's hit points", async () => {
    const result = await record(fightPlan(), {
      attack: { target: "barrow-hound", attribute: "might", hit: true },
    });
    const [state, message] = writes(result);
    expect(state.value).toMatchObject({
      active: true,
      round: 1,
      player: { hp: 7 },
    });
    expect(state.value.foes[0]).toMatchObject({
      hp: 4,
      status: "active",
      statusColor: "red",
    });
    expect(message.value.__turnId).toBe("turn-9");
    expect(message.value.lines.map(({ text }) => text)).toEqual([
      "You hit Barrow hound for 7 (15 + 5 = 20 vs AC 12).",
      "Barrow hound hits you for 5 (10 + 4 = 14 vs AC 12).",
      "Your hit points: 12 → 7.",
    ]);
    expect(getPendingProposals(result)).toEqual([
      expect.objectContaining({
        type: "character.upsert",
        payload: {
          id: "p1",
          name: "Ada",
          fields: { hp: 7 },
          expectedVersion: 3,
        },
      }),
    ]);
  });

  it("keeps a won fight, inactive, with its result", async () => {
    const result = await record(fightPlan({ attack: [20, 2] }), {
      attack: { target: "barrow-hound", attribute: "might", hit: true },
    });
    expect(writes(result)[0].value).toMatchObject({
      active: false,
      result: "victory",
      resultText: "The fight is won.",
    });
    expect(getPendingProposals(result)).toEqual([]);
  });

  it("writes nothing for a receipt the dice or the fight do not support", async () => {
    for (const data of [
      { attack: { target: "barrow-hound", attribute: "might", hit: false } },
      { attack: { target: "ghost", attribute: "might", hit: true } },
      { start: ["barrow-hound"] },
    ]) {
      const result = await record(fightPlan(), data);
      expect(result.outcome).toBe("failed");
      expect(result.effects).toBeUndefined();
    }
    expect((await record(undefined, {})).outcome).toBe("skipped");
  });
});

describe("combat.round guard", () => {
  const send = (data, name = "emit-event") =>
    verifyRound(
      { sessionId: "sess-g", turnId: "turn-g", runtimeId: "narrator/narrate" },
      {
        toolCall: {
          name,
          arguments: JSON.stringify({ topic: "combat.round", data }),
        },
      },
    );

  it("sends back a wrong hit with what the dice give, and lets a right one through", () => {
    expect(
      send({
        attack: { target: "barrow-hound", attribute: "might", hit: true },
      }).action,
    ).toBe("continue");
    rememberPlan("sess-g", "turn-g", fightPlan());
    const wrong = send({
      attack: {
        target: "barrow-hound",
        attribute: "might",
        edge: "disadvantage",
        hit: true,
      },
    });
    expect(wrong.action).toBe("abort");
    expect(wrong.reason).toContain(
      "misses (4 + 5 = 9 vs AC 12), so hit is false",
    );
    expect(
      send({
        attack: { target: "barrow-hound", attribute: "might", hit: true },
      }).action,
    ).toBe("continue");
    expect(send({ start: ["barrow-hound"] }).reason).toMatch(/already on/);
    expect(send({}, "other-tool").action).toBe("continue");
  });
});
