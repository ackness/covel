import { describe, expect, it } from "vitest";
import {
  getPendingProposals,
  getToolContent,
} from "@covel/plugin-handlers-utils";
import handler from "../runtimes/recorder/handler.js";
import verifyRound from "../hooks/verify-round.js";
import { rememberPlan } from "../lib/turn-pool.js";
import { fightPlan } from "./fixtures.js";

function record(plan, data, extra = {}) {
  return handler({
    ...extra,
    pluginId: "encounter",
    runtimeId: "encounter/recorder",
    sessionId: "sess-1",
    turnId: "turn-9",
    logicalTurn: 4,
    locale: "en-US",
    inputs: {
      plan: { value: plan },
      ...(extra.operations
        ? { operations: { value: { operations: extra.operations } } }
        : {}),
    },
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
    expect(message.value.lines.map(({ text }) => text)).toEqual([
      "A fight begins: Barrow hound 1, Barrow hound 2.",
      // Without initiative dice everyone rolls 10; the player adds 2.
      "Initiative: you 12, Barrow hound 1 10, Barrow hound 2 10.",
    ]);
    expect(state.value.initiative).toBe(12);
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

  it("keeps the player's conditions in the fight and clears them when it ends", async () => {
    const biter = {
      ...fightPlan().foes[0],
      onHit: { condition: "poisoned", save: "might", dc: 14 },
    };
    const result = await record(fightPlan({ standing: [biter] }), {});
    const [state, message] = writes(result);
    expect(state.value).toMatchObject({
      conditions: ["poisoned"],
      conditionsText: "Poisoned",
    });
    expect(message.value.lines.map(({ text }) => text)).toContain(
      "You are Poisoned (10 + 3 = 13 vs DC 14).",
    );
    const fled = await record(
      fightPlan({ player: { conditions: ["poisoned"] } }),
      { end: "fled" },
    );
    expect(writes(fled)[0].value).toMatchObject({
      active: false,
      conditions: [],
    });
  });

  it("rests out of a fight: hit points and the hit dice left", async () => {
    const plan = {
      ...fightPlan({ hp: 0 }),
      active: false,
      foes: [],
      dice: { hitDice: [5, 6], heals: {} },
    };
    const result = await record(plan, { rest: "short" });
    const [vigor, message] = writes(result);
    expect(vigor).toEqual({
      namespace: "vigor",
      key: "p1",
      value: { hitDice: 0 },
    });
    expect(message.value).toMatchObject({ title: "Short rest" });
    expect(message.value.lines.map(({ text }) => text)).toEqual([
      "You come to.",
      "You take a short rest and spend 2 hit dice (5, 6).",
      "Your hit points: 0 → 12.",
    ]);
    expect(getPendingProposals(result)[0].payload.fields).toEqual({ hp: 12 });
  });

  it("takes a used healing item from the bag, and records nothing when it cannot", async () => {
    const plan = {
      ...fightPlan({
        hp: 3,
        player: { heals: [{ name: "Potion", heal: "2d4+2", quantity: 1 }] },
        heals: { Potion: [1, 2] },
      }),
      active: false,
      foes: [],
    };
    const calls = [];
    const services = (ok) => ({
      call: async (request) => {
        calls.push(request);
        if (!ok) throw new Error("not enough");
        return { results: [] };
      },
    });
    const result = await record(
      plan,
      { use: "Potion" },
      { services: services(true) },
    );
    expect(calls[0]).toMatchObject({
      contract: "inventory.change@1",
      input: { changes: [{ op: "remove", item: "Potion", quantity: 1 }] },
    });
    expect(writes(result)[0].value.lines.map(({ text }) => text)).toEqual([
      "You use Potion and heal 5.",
      "Your hit points: 3 → 8.",
    ]);
    const refused = await record(
      plan,
      { use: "Potion" },
      { services: services(false) },
    );
    expect(refused).toMatchObject({ outcome: "failed" });
    expect(refused.effects).toBeUndefined();

    // The story already took it with an inventory tool this turn: not twice.
    calls.length = 0;
    const paid = await record(
      plan,
      { use: "Potion" },
      {
        services: services(true),
        operations: [
          {
            contract: "inventory.change@1",
            summary: "",
            request: { changes: [{ op: "remove", item: "potion" }] },
          },
        ],
      },
    );
    expect(writes(paid)[0].value.lines[0].text).toBe(
      "You use Potion and heal 5.",
    );
    expect(calls).toEqual([]);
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
