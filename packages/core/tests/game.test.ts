import { describe, expect, it } from "vitest";
import { openGame } from "../src/game.js";
import { foldLog, thingCount } from "../src/state/index.js";
import { memoryStore, scriptedModel, silentJudge } from "../src/testing.js";
import {
  PLAYER,
  StaleGameError,
  type Json,
  type LogEntry,
  type ThingItem,
} from "../src/types.js";
import {
  makeTestPackages,
  keep,
  makeChar,
  makeNote,
  makePlace,
  makeRuntime,
  makeState,
  makeThing,
  makeTrigger,
} from "./helpers.js";

function makeWorldPackages(
  opts: {
    readonly throwAbility?: boolean;
    readonly throwGuard?: boolean;
    readonly throwTurnEnd?: boolean;
  } = {},
) {
  return makeTestPackages([
    {
      id: "harbor",
      name: "Mist Harbor",
      language: "English",
      start: "arrival",
      suggests: ["dice"],
      items: [
        makeNote("harbor", "arrival", {
          text: "The fog horn echoes across the pier.",
        }),
        makeNote("harbor", "rules-note", {
          always: true,
          text: "Fog makes sailors lose their way.",
        }),
        makeNote("harbor", "secret-clue", {
          secret: true,
          text: "SECRET_NOTE_TOKEN: Mara sank the ferry.",
        }),
        makeChar("harbor", "hero", {
          name: "Traveler",
          playable: true,
          text: "A stranger on the pier.",
        }),
        makeChar("harbor", "mara", {
          name: "Mara",
          playable: false,
          text: "Lighthouse keeper.",
        }),
        makeChar("harbor", "spy", {
          name: "SECRET_SPY_NAME",
          secret: true,
          playable: true,
          text: "SECRET_SPY_BIO",
        }),
        makeState("harbor", "oil", { kind: "number", min: 0, max: 100 }, 3, {
          name: "Lamp Oil",
          rule: "Drops by 5 per hour.",
        }),
        makeState("harbor", "trust", { kind: "number", min: -5, max: 5 }, 0, {
          name: "Trust",
          each: "character",
          rule: "Changes by 1 when trust is earned or broken.",
        }),
        makeState(
          "harbor",
          "health",
          {
            kind: "record",
            fields: {
              hp: {
                spec: { kind: "number", min: 0, max: 10 },
                optional: false,
              },
              wounds: { spec: { kind: "list" }, optional: false },
            },
          },
          { hp: 10, wounds: [] },
          { each: "character" },
        ),
        makeState(
          "harbor",
          "secret-dread",
          { kind: "number", min: 0, max: 10 },
          1,
          { name: "SECRET_STATE_NAME", secret: true },
        ),
        makeState("harbor", "bell-rung", { kind: "flag" }, false),
        makeTrigger("harbor", "lamp-out", {
          when: { state: "harbor#oil", test: { max: 0 } },
          do: [{ kind: "tell", text: "The lighthouse lamp goes dark." }],
        }),
        makeTrigger("harbor", "secret-omen", {
          event: "The traveler steps inside alone.",
          secret: true,
          repeat: "once",
          do: [
            { kind: "set", state: "harbor#secret-dread", value: 5 },
            { kind: "tell", text: "Footsteps echo upstairs." },
          ],
        }),
        makeTrigger("harbor", "public-bell", {
          event: "Someone rings the harbor bell.",
          do: [{ kind: "set", state: "harbor#bell-rung", value: true }],
        }),
      ],
    },
    {
      id: "dice",
      name: "Dice",
      // Note sharing bare id with trigger harbor#public-bell to verify matchAllowedTrigger ignores notes.
      items: [
        makeNote("dice", "public-bell", {
          name: "Bell Lore",
          text: "An unrelated note sharing the trigger's bare id.",
        }),
        makeRuntime("dice", "check", {
          description: "Roll 1d20 for an uncertain action.",
          input: { action: "text" },
        }),
        ...(opts.throwTurnEnd
          ? [
              makeRuntime("dice", "after-turn", {
                at: "after",
                fn: "afterTurn",
              }),
            ]
          : []),
        ...(opts.throwGuard
          ? [
              makeState("dice", "luck", { kind: "number", min: 0, max: 10 }, 3),
              makeRuntime("dice", "chk-luck", {
                at: "check",
                on: "luck",
                fn: "checkLuck",
              }),
            ]
          : []),
      ],
      code: {
        ...(opts.throwGuard
          ? {
              checkLuck() {
                throw new Error("check crashed on luck");
              },
            }
          : {}),
        ...(opts.throwTurnEnd
          ? {
              afterTurn() {
                throw new Error("after exploded");
              },
            }
          : {}),
        check(
          input: Readonly<Record<string, Json>>,
          ctx: import("../src/types.js").RuntimeContext,
        ) {
          if (opts.throwAbility) throw new Error("dice jammed");
          const roll = ctx.random(20);
          return {
            action: input.action ?? null,
            roll,
            success: roll >= 10,
          };
        },
      },
    },
  ]);
}

const writePlan = (text: string) => ({
  toolCalls: [{ name: "plan", input: { text } }],
});

describe("openGame and full turn lifecycle", () => {
  it("runs a whole turn with ability, clamped change, same-turn created character, secret trigger, keeper, and identical system message over three turns", async () => {
    const library = makeWorldPackages();
    const store = memoryStore();

    const host = scriptedModel([
      // Turn 1 (start): ability check, clamped change, create two guards & update guard-2, plan, secret happened.
      {
        toolCalls: [
          { name: "check", input: { action: "climb the wet ladder" } },
          {
            name: "change",
            input: {
              changes: [
                {
                  state: "oil",
                  add: -5,
                  why: "SECRET_REASON_SHOULD_NOT_LEAK",
                },
              ],
            },
          },
          {
            name: "create",
            input: { type: "character", name: "Guard", text: "At the gate" },
          },
          {
            name: "create",
            input: { type: "character", name: "Guard", text: "On the roof" },
          },
          {
            name: "change",
            input: {
              changes: [
                {
                  state: "trust[session#guard-2]",
                  add: 1,
                  why: "nodded politely",
                },
                { state: "trust[harbor#spy]", add: 1, why: "secret spy trust" },
              ],
            },
          },
          { name: "plan", input: {} },
          // Bare trigger id resolves to harbor#secret-omen; invalid entry is rejected.
          {
            name: "settle",
            input: { events: [{ event: "harbor#no-such" }] },
          },
          {
            name: "settle",
            input: {
              events: [{ event: "secret-omen" }, { event: "public-bell" }],
            },
          },
        ],
      },
      "You step onto the fog-wrapped pier.\n<choices>\n1. Call out\n2. Climb the stairs\n</choices>",
      // It asked to update its notes, so it writes them once the story is told.
      writePlan("SECRET_PLAN_TOKEN: ambush at dawn"),
      // Turn 2: settle step (public-bell is repeatable!) then story.
      { toolCalls: [{ name: "settle", input: {} }] },
      "Footsteps fade upstairs as the dark lighthouse looms.",
      // Turn 3: settle step then story.
      { toolCalls: [{ name: "settle", input: {} }] },
      "Dawn breaks weakly through the mist.",
    ]);

    const keeper = scriptedModel([
      keep("Traveler arrived at Mist Harbor."),
      keep("Darkness settled over the pier."),
      keep("Morning arrived."),
    ]);

    const game = await openGame({
      id: "g1",
      ...library,
      store,
      models: { host, keeper, judge: silentJudge },
      random: () => 0.75, // floor(0.75 * 20) + 1 = 16
    });

    const t1 = await game.start({ character: "harbor#hero" });
    expect(t1.turn).toBe(1);
    expect(t1.story).toBe("You step onto the fog-wrapped pier.");
    expect(t1.choices).toEqual(["Call out", "Climb the stairs"]);
    const s1 = await t1.settled;
    expect(s1).toEqual({ ok: true, problems: [] });

    // Clamped addition was reported back to the host.
    const hostToolResults = host.requests[1]!.messages.filter(
      (m) => m.role === "tool",
    ).map((m) => m.text);
    expect(hostToolResults[0]).toBe(
      '{"action":"climb the wet ladder","roll":16,"success":true}',
    );
    expect(hostToolResults[1]).toContain("stopped at the limit 0");
    expect(hostToolResults[3]).toContain("session#guard-2");
    expect(hostToolResults[6]).toContain('unknown event "harbor#no-such"');
    expect(hostToolResults[7]).toContain("Settled harbor#secret-omen.");
    expect(hostToolResults[7]).toContain("Settled harbor#public-bell.");
    expect(hostToolResults[7]).toContain("Footsteps echo upstairs.");
    // Chained lamp-out trigger ran right after host's oil -> 0 change!
    expect(hostToolResults[1]).toContain("The lighthouse lamp goes dark.");

    // View reflects public state and created guards, with ZERO secrets and NO problems field.
    const view = game.view();
    expect(view.values["harbor#oil"]).toBe(0);
    expect(view.values["harbor#bell-rung"]).toBe(true);
    expect(
      (view.values["harbor#trust"] as Record<string, number>)[
        "session#guard-2"
      ],
    ).toBe(1);
    expect("problems" in view).toBe(false);
    const viewJson = JSON.stringify(view);
    for (const secret of [
      "SECRET_NOTE_TOKEN",
      "SECRET_SPY_NAME",
      "SECRET_SPY_BIO",
      "SECRET_STATE_NAME",
      "harbor#secret-dread",
      "harbor#spy",
      "SECRET_PLAN_TOKEN",
    ]) {
      expect(viewJson).not.toContain(secret);
    }

    // Opening stored the chosen player character with empty text; keeper marked [player].
    expect(view.stories[0]!.actions).toEqual([
      { character: "harbor#hero", text: "" },
    ]);
    const t1User = host.requests[0]!.messages.at(-1)!.text;
    expect(t1User).toContain(
      "# Player characters\n- harbor#hero (Traveler): A stranger on the pier.",
    );
    const k1User = keeper.requests[0]!.messages.at(-1)!.text;
    expect(k1User).toContain("- harbor#hero (Traveler) [player]:");
    expect(k1User).toContain("- harbor#mara (Mara):");
    expect(k1User).not.toContain("- harbor#mara (Mara) [player]");

    // Turn 2 omits character -> single player is filled in automatically;
    // turn 1's empty-text opening action does not show "Traveler (harbor#hero): " in history.
    const t2 = await game.play([{ text: "Wait" }]);
    await t2.settled;
    expect(game.view().stories[1]!.actions).toEqual([
      { character: "harbor#hero", text: "Wait" },
    ]);
    const t2HistUser = host.requests[3]!.messages[1]!.text;
    expect(t2HistUser).toBe("(no player action)");
    const t2User = host.requests[3]!.messages.at(-1)!.text;
    expect(t2User).toContain("SECRET_PLAN_TOKEN: ambush at dawn");
    expect(t2User).toContain(
      "# Player characters\n- harbor#hero (Traveler): A stranger on the pier.",
    );
    expect(t2User).toContain(
      "# Players' actions\nTraveler (harbor#hero): Wait",
    );
    // Turn 1 tells were already reported in Turn 1's tool returns and cleared when Turn 1's story was written.
    expect(t2User).not.toContain("# Must happen");
    expect(t2User).not.toContain("harbor#secret-omen");
    expect(t2User).toContain("harbor#public-bell");
    expect(t2User).toContain("# Created during play");
    const createdBlock = t2User.slice(t2User.indexOf("# Created during play"));
    expect(createdBlock.indexOf("session#guard-2")).toBeGreaterThan(-1);
    expect(createdBlock.indexOf("session#guard-2")).toBeLessThan(
      createdBlock.indexOf("- session#guard ["),
    );

    // Turn 3
    const t3 = await game.play([
      { character: "harbor#hero", text: "Look east" },
    ]);
    await t3.settled;

    // System message is byte-for-byte identical across all three turns!
    const sys1 = host.requests[0]!.messages[0]!.text;
    const sys2 = host.requests[3]!.messages[0]!.text;
    const sys3 = host.requests[5]!.messages[0]!.text;
    expect(sys1).toBe(sys2);
    expect(sys2).toBe(sys3);
    expect(sys1).toContain("[world]");

    // Secrets AND change reasons are absent from every keeper request!
    for (const req of keeper.requests) {
      const dump = JSON.stringify(req.messages);
      for (const secret of [
        "SECRET_NOTE_TOKEN",
        "SECRET_SPY_NAME",
        "SECRET_SPY_BIO",
        "SECRET_STATE_NAME",
        "harbor#secret-dread",
        "harbor#spy",
        "harbor#secret-omen",
        "SECRET_PLAN_TOKEN",
        "SECRET_REASON_SHOULD_NOT_LEAK",
      ]) {
        expect(dump).not.toContain(secret);
      }
    }
  });

  it("catches up keeper one story at a time (oldest first, max 3) after failures while code triggers still run", async () => {
    const library = makeWorldPackages();
    const store = memoryStore();

    const noEvents = { toolCalls: [{ name: "settle", input: {} }] };
    const host = scriptedModel([
      {
        toolCalls: [
          {
            name: "change",
            input: { changes: [{ state: "oil", set: 0, why: "spilled" }] },
          },
        ],
      },
      "Turn 1 story.",
      noEvents,
      "Turn 2 story.",
      noEvents,
      "Turn 3 story.",
      noEvents,
      "Turn 4 story.",
      noEvents,
      "Turn 5 story.",
    ]);

    const keeper = scriptedModel([
      // Story 1 fails after turns 1, 2, 3 and again before turns 2, 3, 4.
      ...Array.from({ length: 6 }, (_, i) => () => {
        throw new Error(`keeper outage ${i + 1}`);
      }),
      // Turn 4 settle: catches up stories 1, 2, 3 (max 3!), leaving story 4 unkept.
      keep("Summary 1."),
      keep("Summary 2."),
      keep("Summary 3."),
      // Before turn 5: story 4. Turn 5 settle: story 5.
      keep("Summary 4."),
      keep("Summary 5."),
    ]);

    const game = await openGame({
      id: "catchup",
      ...library,
      store,
      models: { host, keeper, judge: silentJudge },
    });

    const t1 = await game.start();
    const s1 = await t1.settled;
    expect(s1.ok).toBe(false);
    // Code trigger lamp-out chained immediately on Turn 1's host write!
    expect(
      host.requests[1]!.messages.find((m) => m.role === "tool")!.text,
    ).toContain("The lighthouse lamp goes dark.");
    const t2 = await game.play([{ text: "a2" }]);
    await t2.settled;

    const t3 = await game.play([{ text: "a3" }]);
    await t3.settled;

    const t4 = await game.play([{ text: "a4" }]);
    const s4 = await t4.settled;
    expect(s4.ok).toBe(true);
    expect(JSON.stringify(s4.problems)).toContain("keeper outage 6");

    // After turn 4 settle, turns 1, 2, 3 are kept, turn 4 is NOT yet skipped/kept.
    const after4 = await store.read("catchup");
    const keptAfter4 = after4.entries
      .filter((e) => e.event.type === "kept")
      .map((e) => (e.event as { type: "kept"; turn: number }).turn);
    expect(keptAfter4).toEqual([1, 2, 3]);

    const t5 = await game.play([{ text: "a5" }]);
    const s5 = await t5.settled;
    expect(s5.ok).toBe(true);

    const after5 = await store.read("catchup");
    const keptAfter5 = after5.entries
      .filter((e) => e.event.type === "kept")
      .map((e) => (e.event as { type: "kept"; turn: number }).turn);
    expect(keptAfter5).toEqual([1, 2, 3, 4, 5]);
    keeper.assertDone();
  });

  it("prevents double recording, rejects forged keeper secrets, deduplicates correction resends, and keeps accepted entries if correction fails", async () => {
    const library = makeWorldPackages();
    const store = memoryStore();

    const host = scriptedModel([
      // Turn 1: host changes health[mara].hp -> keeper cannot overwrite health[mara].hp or health[mara],
      // CAN change sibling field health[mara].wounds and health[hero].hp.
      {
        toolCalls: [
          {
            name: "change",
            input: {
              changes: [
                { state: "health[mara].hp", add: -2, why: "scraped knee" },
              ],
            },
          },
        ],
      },
      "Mara scrapes her knee while the traveler gets a bruise.",
      // Turn 2: correction round throws after round 1 accepted oil -1.
      { toolCalls: [{ name: "settle", input: {} }] },
      "Oil burns low while the wind howls.",
    ]);

    const keeper = scriptedModel([
      // Turn 1 round 1: accepts oil -1 & wounds push; refuses overlapping health[mara].hp
      // and forged secret state.
      keep("First summary.", {
        changes: [
          { state: "oil", add: -1, why: "time passed" },
          { state: "health[mara].wounds", push: "scrape", why: "scraped" },
          { state: "health[mara].hp", add: -2, why: "duplicate" },
          { state: "harbor#secret-dread", set: 9, why: "forged secret" },
          { add: -1, why: "no state named, so worth a correction" },
        ],
      }),
      // Turn 1 round 2 (correction): mistakenly resends oil -1 AND sends valid hero hp + new summary.
      keep("Corrected summary.", {
        changes: [
          { state: "oil", add: -1, why: "resent by mistake" },
          { state: "health[hero].hp", add: -1, why: "bruise" },
        ],
      }),
      // Turn 2 round 1: accepts oil -1 and refuses a bad state, triggering correction round.
      keep("Turn 2 initial.", {
        changes: [
          { state: "oil", add: -1, why: "more time" },
          { set: 1, why: "typo" },
        ],
      }),
      // Turn 2 round 2 (correction) throws! Accepted oil -1 and kept must STILL be stored together.
      () => {
        throw new Error("correction timed out");
      },
    ]);

    const game = await openGame({
      id: "dedupe",
      ...library,
      store,
      models: { host, keeper, judge: silentJudge },
    });

    const t1 = await game.start();
    const s1 = await t1.settled;
    expect(s1.ok).toBe(true);

    // Correction round did not leak any secret hints or candidates.
    const corrMsg = keeper.requests[1]!.messages.at(-1)!.text;
    expect(corrMsg).toContain('unknown state "harbor#secret-dread"');
    expect(corrMsg).not.toContain("did you mean");

    // oil went 3 -> 2 (ONLY subtracted once despite being resent in correction round!).
    expect(game.view().values["harbor#oil"]).toBe(2);
    expect(game.view().values["harbor#health"]).toEqual({
      "harbor#hero": { hp: 9, wounds: [] },
      "harbor#mara": { hp: 8, wounds: ["scrape"] },
    });

    // The correction's summary does not replace the one of the story.
    const log1 = await store.read("dedupe");
    const kept1 = log1.entries.find((e) => e.event.type === "kept");
    expect(kept1?.event).toEqual({
      type: "kept",
      turn: 1,
      summary: "First summary.",
    });

    // Turn 2: correction threw, but round 1's oil -1 and kept WERE stored together!
    const t2 = await game.play([{ text: "Listen to the wind" }]);
    const s2 = await t2.settled;
    expect(s2.ok).toBe(false);
    expect(game.view().values["harbor#oil"]).toBe(1);
    const log2 = await store.read("dedupe");
    expect(
      log2.entries.some((e) => e.event.type === "kept" && e.event.turn === 2),
    ).toBe(true);
  });

  it("handles undo (waiting for settle, keeping target turn's second append), playing on, stale revisions, and crash recovery", async () => {
    const library = makeWorldPackages();
    const store = memoryStore();

    let releaseTurn2Keeper!: () => void;
    const turn2KeeperGate = new Promise<void>((r) => {
      releaseTurn2Keeper = r;
    });

    const noEvents = { toolCalls: [{ name: "settle", input: {} }] };
    const host = scriptedModel([
      "Turn 1.",
      noEvents,
      "Turn 2.",
      noEvents,
      "Turn 2 rewritten.",
      noEvents,
      "Should fail as stale on append.",
    ]);
    const keeper = scriptedModel([
      keep("Keep 1.", { changes: [{ state: "oil", set: 10, why: "refill" }] }),
      async () => {
        await turn2KeeperGate;
        return keep("Keep 2.", {
          changes: [{ state: "oil", set: 20, why: "more" }],
        });
      },
      keep("Keep 2 rewritten.", {
        changes: [{ state: "oil", set: 15, why: "alt" }],
      }),
    ]);

    const game = await openGame({
      id: "undo-test",
      ...library,
      store,
      models: { host, keeper, judge: silentJudge },
    });

    const t1 = await game.start();
    await t1.settled;
    expect(game.view().values["harbor#oil"]).toBe(10);

    const t2 = await game.play([{ text: "go" }]);
    // Start undo(1) while turn 2's settle is still running; undo must wait for it.
    let undoDone = false;
    const undoPromise = game.undo(1).then(() => {
      undoDone = true;
    });
    await Promise.resolve();
    expect(undoDone).toBe(false);

    releaseTurn2Keeper();
    await undoPromise;
    await t2.settled;

    // Turn 1 (including its keeper oil=10) is completely intact; turn 2 is completely gone.
    expect(game.view().turn).toBe(1);
    expect(game.view().values["harbor#oil"]).toBe(10);
    expect(game.view().stories).toHaveLength(1);

    // Playing on produces a fresh turn 2.
    const t2b = await game.play([{ text: "other way" }]);
    expect(t2b.turn).toBe(2);
    await t2b.settled;
    expect(game.view().values["harbor#oil"]).toBe(15);

    // Another writer modifies the store -> stale instance rejects with StaleGameError.
    const raw = await store.read("undo-test");
    await store.append("undo-test", raw.revision, [
      {
        seq: raw.entries.at(-1)!.seq + 1,
        turn: 2,
        event: { type: "plan", text: "external write" },
      },
    ]);
    await expect(game.play([{ text: "stale" }])).rejects.toBeInstanceOf(
      StaleGameError,
    );
    await expect(game.undo(1)).rejects.toBeInstanceOf(StaleGameError);
  });

  it("recovers an unsettled crashed turn on the next play without calling any model during openGame", async () => {
    const library = makeWorldPackages();
    const store = memoryStore();
    const { revision } = await store.read("crash");

    // Simulate process stopping right after append #1 (story present, no settled event).
    const crashedEntries: LogEntry[] = [
      {
        seq: 1,
        turn: 1,
        event: {
          type: "story",
          actions: [{ text: "arrive" }],
          text: "The boat docks.",
          choices: [],
        },
      },
    ];
    await store.append("crash", revision, crashedEntries);

    const host = scriptedModel([
      { toolCalls: [{ name: "settle", input: {} }] },
      "Turn 2 after recovery.",
    ]);
    const keeper = scriptedModel([
      keep("Recovered turn 1.", {
        changes: [{ state: "oil", set: 25, why: "recovered" }],
      }),
      keep("Turn 2 kept."),
    ]);

    // openGame must NOT call any model.
    const game = await openGame({
      id: "crash",
      ...library,
      store,
      models: { host, keeper, judge: silentJudge },
    });
    expect(host.requests).toHaveLength(0);
    expect(keeper.requests).toHaveLength(0);

    // Next play first settles turn 1, then runs turn 2 seeing oil=25.
    const t2 = await game.play([{ text: "walk" }]);
    expect(t2.turn).toBe(2);
    expect(host.requests[0]!.messages.at(-1)!.text).toContain("25");
    await t2.settled;
    keeper.assertDone();

    // Undo settles nothing: reopening an unsettled turn and calling undo calls ZERO models;
    // the next play then settles the target turn before running turn 2.
    const store2 = memoryStore();
    const { revision: rev2 } = await store2.read("crash-undo");
    await store2.append("crash-undo", rev2, crashedEntries);
    const host2 = scriptedModel([
      { toolCalls: [{ name: "settle", input: {} }] },
      "Turn 2 after undo.",
    ]);
    const keeper2 = scriptedModel([
      keep("Settled on next play.", {
        changes: [{ state: "oil", set: 42, why: "recovered" }],
      }),
      keep("Turn 2 kept."),
    ]);
    const game2 = await openGame({
      id: "crash-undo",
      ...library,
      store: store2,
      models: { host: host2, keeper: keeper2, judge: silentJudge },
    });
    await game2.undo(1);
    expect(host2.requests).toHaveLength(0);
    expect(keeper2.requests).toHaveLength(0);
    expect(game2.view().values["harbor#oil"]).toBe(3);

    const afterUndo = await game2.play([{ text: "continue" }]);
    expect(afterUndo.turn).toBe(2);
    expect(host2.requests[0]!.messages.at(-1)!.text).toContain("42");
    await afterUndo.settled;
    keeper2.assertDone();

    // Undoing to 0 on an unsettled game also calls ZERO models.
    const store3 = memoryStore();
    const { revision: rev3 } = await store3.read("crash-undo-zero");
    await store3.append("crash-undo-zero", rev3, crashedEntries);
    const game3 = await openGame({
      id: "crash-undo-zero",
      ...library,
      store: store3,
      models: { host: scriptedModel([]), keeper: scriptedModel([]) },
    });
    await game3.undo(0);
    expect(game3.view().turn).toBe(0);
    expect((await store3.read("crash-undo-zero")).entries).toEqual([]);
  });

  it("deduplicates identical ability calls with different key order within one turn", async () => {
    let rollCalls = 0;
    const lib = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [makeNote("w", "s", { text: "Start." })],
      },
      {
        id: "d",
        needs: ["w"],
        items: [
          makeRuntime("d", "roll", {
            description: "roll once",
            input: { a: "number", b: "number" },
          }),
        ],
        code: {
          roll(input: Readonly<Record<string, Json>>) {
            rollCalls++;
            return {
              total: (input.a as number) + (input.b as number),
              rollCalls,
            };
          },
        },
      },
    ]);

    const host = scriptedModel([
      {
        toolCalls: [{ name: "roll", input: { a: 1, b: 2 } }],
      },
      {
        toolCalls: [{ name: "roll", input: { b: 2, a: 1 } }],
      },
      "Rolled once.",
    ]);
    const keeper = scriptedModel([keep("Kept.")]);
    const store = memoryStore();
    const game = await openGame({
      id: "same-turn",
      ...lib,
      store,
      models: { host, keeper },
    });
    const t1 = await game.start();
    const s1 = await t1.settled;
    expect(s1).toEqual({ ok: true, problems: [] });
    expect(rollCalls).toBe(1);
    const loggedCalls = (await store.read("same-turn")).entries.filter(
      (e) => e.event.type === "call",
    );
    expect(loggedCalls).toHaveLength(1);
    expect(host.requests[2]!.messages.at(-1)!.text).toBe(
      '{"total":3,"rollCalls":1}',
    );
  });

  it("aborts cleanly in the middle of a tool call leaving the log untouched", async () => {
    const store = memoryStore();
    const ac = new AbortController();

    const library = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [makeNote("w", "s"), makeState("w", "x", { kind: "number" }, 0)],
      },
      {
        id: "p",
        items: [
          makeState("p", "x", { kind: "number" }, 0),
          makeRuntime("p", "waitForAbort", {
            description: "waits until aborted",
            writes: ["x"],
          }),
        ],
        code: {
          async waitForAbort(
            _input: unknown,
            ctx: import("../src/types.js").RuntimeContext,
          ) {
            ctx.change({ state: "x", set: 9, why: "in progress" });
            ac.abort(new Error("player cancelled"));
            await new Promise((_, reject) => {
              ctx.signal.addEventListener("abort", () =>
                reject(new Error("aborted")),
              );
            });
            return null;
          },
        },
      },
    ]);

    const host = scriptedModel([
      { toolCalls: [{ name: "waitForAbort", input: {} }] },
    ]);
    const keeper = scriptedModel([]);
    const game = await openGame({
      id: "abort-test",
      ...library,
      store,
      models: { host, keeper },
    });

    await expect(
      game.play([{ text: "go" }], { signal: ac.signal }),
    ).rejects.toThrow("player cancelled");

    // Log is 100% untouched.
    const stored = await store.read("abort-test");
    expect(stored.entries).toEqual([]);
    expect(game.view().values["p#x"]).toBe(0);
  });

  it("reports throwing ability, throwing guard, and throwing onTurnEnd as problems without crashing the turn", async () => {
    const library = makeWorldPackages({
      throwAbility: true,
      throwGuard: true,
      throwTurnEnd: true,
    });
    const store = memoryStore();

    const host = scriptedModel([
      {
        toolCalls: [
          { name: "check", input: { action: "jump" } },
          {
            name: "change",
            input: { changes: [{ state: "luck", set: 1, why: "try" }] },
          },
        ],
      },
      "The turn continues despite broken code.",
    ]);
    const keeper = scriptedModel([keep("Everything survived.")]);

    const game = await openGame({
      id: "faults",
      ...library,
      store,
      models: { host, keeper, judge: silentJudge },
    });

    const t1 = await game.start();
    expect(t1.story).toBe("The turn continues despite broken code.");
    const settled = await t1.settled;
    expect(settled.ok).toBe(false);
    const msgs = settled.problems.map((p) => p.message).join("\n");
    expect(msgs).toContain("dice jammed");
    expect(msgs).toContain("check crashed on luck");
    expect(msgs).toContain("after exploded");
    // Check threw -> luck change was refused (stays 3).
    expect(game.view().values["dice#luck"]).toBe(3);
  });

  it("retries once on an empty story with provider-valid history, accepts toolChoice none text with stray tool calls, and fails with nothing stored if still empty", async () => {
    const library = makeWorldPackages();
    const store = memoryStore();

    const host = scriptedModel([
      // Turn 1: step 1 calls plan (using the 1 hostCall), step 2 has toolChoice "none" and returns
      // empty text with a stray tool call; retry gets clean messages (no unanswered tool call or
      // empty assistant reply) and returns text alongside another stray tool call which still counts.
      { toolCalls: [{ name: "plan", input: {} }] },
      {
        text: "   ",
        toolCalls: [{ name: "plan", input: { text: "stray-must-not-run" } }],
      },
      {
        text: "Recovered story.",
        toolCalls: [{ name: "plan", input: { text: "stray2-must-not-run" } }],
      },
      writePlan("initial plan"),
      // Turn 2: settle once (uses the 1 hostCall), then empty twice -> fails, nothing stored.
      { toolCalls: [{ name: "settle", input: {} }] },
      "<choices>\nOnly markup\n</choices>",
      "   ",
    ]);
    const keeper = scriptedModel([keep("Turn 1 kept.")]);

    const game = await openGame({
      id: "empty",
      ...library,
      store,
      limits: { hostCalls: 1 },
      models: { host, keeper, judge: silentJudge },
    });

    const t1 = await game.start();
    expect(t1.story).toBe("Recovered story.");
    await t1.settled;

    // Retry message history has no empty assistant message and no unanswered tool calls.
    const retryMsgs = host.requests[2]!.messages;
    expect(retryMsgs.at(-2)?.role).toBe("tool");
    expect(retryMsgs.at(-1)).toEqual({
      role: "user",
      text: "Please write the story for this turn now.",
    });
    for (let i = 0; i < retryMsgs.length; i++) {
      const m = retryMsgs[i]!;
      if (m.role === "assistant") {
        expect(m.text.trim().length > 0 || m.toolCalls.length > 0).toBe(true);
        if (m.toolCalls.length > 0) {
          expect(retryMsgs[i + 1]?.role).toBe("tool");
        }
      }
    }
    const loggedPlans = (await store.read("empty")).entries
      .filter((e) => e.event.type === "plan")
      .map((e) => (e.event as { type: "plan"; text: string }).text);
    expect(loggedPlans).toEqual(["initial plan"]);

    const beforeFail = await store.read("empty");
    await expect(game.play([{ text: "next" }])).rejects.toThrow("empty story");
    const afterFail = await store.read("empty");
    expect(afterFail).toEqual(beforeFail);
  });

  it("creates nobody twice, and answers the same for a hidden character", async () => {
    const library = makeWorldPackages();
    const store = memoryStore();

    const host = scriptedModel(["A shadowy figure slips past the dockhand."]);
    const keeper = scriptedModel([
      // Round 1: tries to create a real new character, a hidden character by name,
      // a hidden character by the id its name makes, a known one by full name and by display name,
      // and one bad state so we can inspect the tool reply.
      keep("Dockhand and shadows spotted.", {
        characters: [
          { name: "Dockhand", text: "Ties ropes on the quay." },
          { name: "SECRET_SPY_NAME", text: "A figure in the fog." },
          { name: "Spy", text: "Another sighting." },
          { name: "harbor#mara", text: "Trims the lamp." },
          { name: "MARA", text: "Trims the lamp." },
        ],
        changes: [{ set: 1, why: "trigger correction" }],
      }),
      // Round 2 (correction): resends hidden character -> deduplicated silently.
      keep("Dockhand and shadows spotted.", {
        characters: [{ name: "SECRET_SPY_NAME", text: "Resent" }],
      }),
    ]);

    const game = await openGame({
      id: "hidden-char",
      ...library,
      store,
      models: { host, keeper, judge: silentJudge },
    });

    const t1 = await game.start();
    const s1 = await t1.settled;
    expect(s1).toEqual({ ok: true, problems: [] });

    // Accepted lines name what the keeper wrote (no refs), so new and hidden are indistinguishable.
    const toolReply = keeper.requests[1]!.messages.at(-1)!.text;
    expect(toolReply).toContain(
      "Recorded: character Dockhand, character SECRET_SPY_NAME, character Spy, character harbor#mara, character MARA.",
    );
    expect(toolReply).not.toContain("session#");
    expect(toolReply).not.toContain("harbor#spy");

    // Only Dockhand was created; hidden characters were NOT duplicated.
    const createdChars = (await store.read("hidden-char")).entries
      .filter((e) => e.event.type === "create")
      .map(
        (e) =>
          (e.event as { type: "create"; item: { name: string } }).item.name,
      );
    expect(createdChars).toEqual(["Dockhand"]);
    expect(game.view().characters.map((c) => c.name)).toContain("Dockhand");
    expect(game.view().characters.map((c) => c.name)).not.toContain(
      "SECRET_SPY_NAME",
    );
    expect(game.view().characters.map((c) => c.name)).not.toContain("Spy");
  });

  it("takes tool calls the way models write them", async () => {
    const store = memoryStore();
    const call = (name: string, input: Json) => ({
      toolCalls: [{ name, input }],
    });
    const host = scriptedModel([
      call("change", {
        changes: [
          { state: "harbor#trust", character: "Mara", add: 1, why: "helped" },
          { state: "health.hp", character: "harbor#mara", add: -1, why: "cut" },
          { state: "oil", character: "Mara", add: -1, why: "an hour passed" },
          { state: "bell-rung", set: false, why: "still silent" },
          { state: "trust", add: 1, why: "whose?" },
        ],
      }),
      // A list as JSON text, and an ID that looks like a full name.
      call("change", {
        changes: JSON.stringify([{ state: "oil", add: -1, why: "again" }]),
      }),
      call("create", {
        type: "state",
        id: "session#tide",
        name: "Tide",
        kind: "number",
        value: 2,
      }),
      "The tide creeps up while Mara binds her hand.",
    ]);
    const keeper = scriptedModel([
      call("record", {
        summary: "The tide rose.",
        changes: JSON.stringify([
          { state: "session#tide", add: 1, why: "it rose" },
          { state: "trust", character: "Traveler", add: 1, why: "kept faith" },
        ]),
      }),
    ]);
    const game = await openGame({
      id: "as-written",
      ...makeWorldPackages(),
      store,
      models: { host, keeper, judge: silentJudge },
    });
    const { problems } = await (await game.start()).settled;

    const replies = host.requests
      .at(-1)!
      .messages.flatMap((m) => (m.role === "tool" ? [m.text] : []));
    expect(replies[0]!.split("\n")).toEqual([
      "Changed harbor#trust[harbor#mara]: 0 -> 1",
      expect.stringContaining("Changed harbor#health[harbor#mara]: "),
      "Changed harbor#oil: 3 -> 2",
      "Changed harbor#bell-rung: false -> false (no change)",
      'Refused trust: state "harbor#trust" is per character: say whose, as in "harbor#trust[name]"',
    ]);
    expect(replies.slice(1)).toEqual([
      "Changed harbor#oil: 2 -> 1",
      "Created state session#tide (Tide).",
    ]);

    // What the host made in this turn is not counted a second time.
    const prompt = keeper.requests[0]!.messages.at(-1)!.text;
    expect(prompt).toContain("# World\nMist Harbor");
    expect(prompt).toContain("- Turn 1: session#tide is new");
    expect(prompt).not.toContain("bell-rung false ->");
    expect(game.view().values).toMatchObject({
      "session#tide": 2,
      "harbor#trust": { "harbor#mara": 1, "harbor#hero": 1 },
    });
    // Nothing it could correct, so it is not asked again.
    expect(problems).toEqual([]);

    const { entries } = await store.read("as-written");
    const changed = entries.flatMap((e) =>
      e.event.type === "change" ? [e.event.change.state] : [],
    );
    expect(changed).not.toContain("harbor#bell-rung");
  });

  it("rejects libraries without start and rejects non-playable or secret player characters", async () => {
    const noStart = makeTestPackages([
      { id: "plugin", items: [makeNote("plugin", "n")] },
    ]);
    await expect(
      openGame({
        id: "no-start",
        ...noStart,
        store: memoryStore(),
        models: { host: scriptedModel([]), keeper: scriptedModel([]) },
      }),
    ).rejects.toThrow("no valid start");

    const library = makeWorldPackages();
    const game = await openGame({
      id: "char-check",
      ...library,
      store: memoryStore(),
      models: {
        host: scriptedModel(["Opened."]),
        keeper: scriptedModel([keep("Ok.")]),
      },
    });

    await expect(game.start({ character: "harbor#mara" })).rejects.toThrow(
      "playable",
    );
    await expect(game.start({ character: "harbor#spy" })).rejects.toThrow(
      "Unknown or unavailable",
    );
    await expect(
      game.play([{ character: "harbor#mara", text: "act" }]),
    ).rejects.toThrow("playable");
    await expect(
      game.play([{ character: "harbor#spy", text: "act" }]),
    ).rejects.toThrow("Unknown or unavailable");

    // Creating a player from name and text works and produces a public playable character.
    const t1 = await game.start({ name: "Rowan", text: "A curious sailor." });
    await t1.settled;
    expect(
      game.view().characters.some((c) => c.name === "Rowan" && c.playable),
    ).toBe(true);
  });

  it("serializes concurrent play calls so the second waits for the first turn's settle", async () => {
    const library = makeWorldPackages();
    const store = memoryStore();
    const order: string[] = [];

    const host = scriptedModel([
      () => {
        order.push("host-1");
        return { toolCalls: [{ name: "settle", input: {} }] };
      },
      "Story 1.",
      () => {
        order.push("host-2");
        return { toolCalls: [{ name: "settle", input: {} }] };
      },
      "Story 2.",
    ]);
    const keeper = scriptedModel([
      async () => {
        await new Promise((r) => setTimeout(r, 15));
        order.push("keeper-1");
        return keep("Kept 1.");
      },
      () => {
        order.push("keeper-2");
        return keep("Kept 2.");
      },
    ]);

    const game = await openGame({
      id: "serial",
      ...library,
      store,
      models: { host, keeper, judge: silentJudge },
    });

    const [r1, r2] = await Promise.all([
      game.play([{ text: "first" }]),
      game.play([{ text: "second" }]),
    ]);
    await r1.settled;
    await r2.settled;

    expect(r1.turn).toBe(1);
    expect(r2.turn).toBe(2);
    expect(order).toEqual(["host-1", "keeper-1", "host-2", "keeper-2"]);
  });

  const askPlan = { toolCalls: [{ name: "plan", input: {} }] };
  it.each([
    [
      "model failure",
      () => {
        throw new Error("model is down");
      },
      "model is down",
    ],
    ["plain text", "Discard these notes.", "plan"],
    ["missing text", askPlan, "plan"],
    ["explicit clear", writePlan(""), undefined],
  ] as const)("handles private notes (%s)", async (_, reply, error) => {
    const store = memoryStore();
    const host = scriptedModel([
      askPlan,
      "The fog comes in.",
      writePlan("Mara will ask about the lamp."),
      { toolCalls: [{ name: "settle", input: {} }, ...askPlan.toolCalls] },
      "The fog stays.",
      reply,
    ]);
    const game = await openGame({
      id: "notes",
      ...makeWorldPackages(),
      store,
      models: {
        host,
        keeper: scriptedModel([keep("Fog."), keep("More fog.")]),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;
    // It is asked with the story in view, and told to write rather than to ask.
    const asked = host.requests[2]!;
    expect(asked.toolChoice).toEqual({ tool: "plan" });
    expect(asked.messages.at(-2)!.text).toBe("The fog comes in.");
    expect(asked.tools.map((t) => t.name)).toEqual(
      host.requests[0]!.tools.map((t) => t.name),
    );
    expect(asked.tools.find((t) => t.name === "plan")!.input).toMatchObject({
      required: ["text"],
    });

    const { settled } = await game.play([{ text: "Wait" }]);
    expect(await settled).toMatchObject({
      ok: true,
      problems: error
        ? [{ level: "notice", message: expect.stringContaining(error) }]
        : [],
    });
    const plans = (await store.read("notes")).entries.filter(
      (e) => e.event.type === "plan",
    );
    expect(plans.map((e) => [e.turn, e.event])).toEqual([
      [1, { type: "plan", text: "Mara will ask about the lamp." }],
      ...(error ? [] : [[2, { type: "plan", text: "" }]]),
    ]);
    host.assertDone();
  });

  it("enforces per-half limits and cuts off a hanging model without storing anything", async () => {
    const library = makeWorldPackages();

    // Hanging host model ignores signal -> hostMs cuts it off with nothing stored.
    const hangStore = memoryStore();
    const hangGame = await openGame({
      id: "hang",
      ...library,
      store: hangStore,
      limits: { hostMs: 40 },
      models: {
        host: scriptedModel([() => new Promise(() => {})]),
        keeper: scriptedModel([]),
      },
    });
    await expect(hangGame.start()).rejects.toThrow();
    expect((await hangStore.read("hang")).entries).toEqual([]);

    // Host exhausting hostCalls still leaves settle its own settleCalls for keeper.
    const budgetStore = memoryStore();
    const host = scriptedModel([
      {
        toolCalls: [
          { name: "look", input: { search: "oil" } },
          { name: "look", input: { search: "lamp" } },
        ],
      },
      "Story written after host budget hit zero.",
    ]);
    const keeper = scriptedModel([
      keep("Keeper had its own calls.", {
        changes: [{ state: "oil", set: 7, why: "recorded in settle half" }],
      }),
    ]);
    const budgetGame = await openGame({
      id: "per-half",
      ...library,
      store: budgetStore,
      limits: { hostCalls: 2, settleCalls: 2 },
      models: { host, keeper, judge: silentJudge },
    });

    const t1 = await budgetGame.start();
    const s1 = await t1.settled;
    expect(s1).toEqual({ ok: true, problems: [] });
    expect(host.requests[1]!.toolChoice).toBe("none");
    expect(budgetGame.view().values["harbor#oil"]).toBe(7);
    keeper.assertDone();
  });

  it("handles real settle timeout without losing accepted records or leaving an unsettled tail", async () => {
    let hookCalls = 0;
    const library = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "x", { kind: "number" }, 0),
          makeState("w", "flag", { kind: "flag" }, false),
          makeTrigger("w", "on-x", {
            when: { state: "w#x", test: { min: 1 } },
            do: [
              { kind: "set", state: "w#flag", value: true },
              { kind: "tell", text: "Trigger still ran after timeout." },
            ],
          }),
        ],
      },
      {
        id: "p",
        items: [makeRuntime("p", "tick", { at: "after" })],
        code: {
          tick() {
            hookCalls++;
          },
        },
      },
    ]);

    // Case A: keeper accepts x += 1 on round 1, correction hangs past settleMs=35 ->
    // x += 1, kept, trigger set/tell, after runtime (independent timeout!), and settled are all stored.
    const storeA = memoryStore();
    const gameA = await openGame({
      id: "settle-to-a",
      ...library,
      store: storeA,
      limits: { settleMs: 35, codeMs: 1_000 },
      models: {
        host: scriptedModel(["Story 1.", "Story 2."]),
        keeper: scriptedModel([
          keep("Round 1 kept.", {
            changes: [
              { state: "x", add: 1, why: "gained" },
              { set: 1, why: "trigger correction" },
            ],
          }),
          () => new Promise(() => {}),
          keep("Turn 2 kept."),
        ]),
      },
    });

    const t1 = await gameA.start();
    const s1 = await t1.settled;
    expect(s1.ok).toBe(false);
    expect(hookCalls).toBe(1);
    expect(gameA.view().values["w#x"]).toBe(1);
    expect(gameA.view().values["w#flag"]).toBe(true);
    expect(
      (await storeA.read("settle-to-a")).entries.some(
        (e) => e.event.type === "settled",
      ),
    ).toBe(true);

    // Case B: hanging `after` runtime cut off by its own codeMs=30 (even with settleMs=1000); settled is stored so next play works!
    const hangLib = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [makeNote("w", "s")],
      },
      {
        id: "p",
        items: [makeRuntime("p", "hang", { at: "after" })],
        code: {
          async hang() {
            await new Promise(() => {});
          },
        },
      },
    ]);
    const storeB = memoryStore();
    const hostB = scriptedModel(["Turn 1.", "Turn 2."]);
    const gameB = await openGame({
      id: "settle-to-b",
      ...hangLib,
      store: storeB,
      limits: { settleMs: 1_000, codeMs: 30 },
      models: {
        host: hostB,
        keeper: scriptedModel([keep("K1."), keep("K2.")]),
      },
    });
    const b1 = await gameB.start();
    const bs1 = await b1.settled;
    expect(bs1.ok).toBe(false);
    expect(bs1.problems.some((p) => p.message.includes("timed out"))).toBe(
      true,
    );
    const b2 = await gameB.play([{ text: "next" }]);
    expect(b2.turn).toBe(2);
    expect(hostB.requests).toHaveLength(2);
    await b2.settled;
  });

  it("processes catch-up condition triggers per story so failure or false-after-true does not drop resets", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "bell", { kind: "flag" }, false),
          makeState("w", "rings", { kind: "number" }, 0),
          makeTrigger("w", "on-bell", {
            when: { state: "w#bell", test: { is: true } },
            do: [{ kind: "add", state: "w#rings", value: 1 }],
          }),
        ],
      },
    ]);
    const store = memoryStore();

    const host = scriptedModel(["Turn 1.", "Turn 2.", "Turn 3."]);
    const keeper = scriptedModel([
      // Turn 1 fails, and once more before turn 2.
      () => {
        throw new Error("outage 1");
      },
      () => {
        throw new Error("outage 1 again");
      },
      // Turn 2 settle: story 1 sets bell=true (fires on-bell!), story 2 fails.
      keep("K1.", { changes: [{ state: "bell", set: true, why: "rang" }] }),
      () => {
        throw new Error("outage 2");
      },
      // Before turn 3: story 2 sets bell=false (resets on-bell!). Story 3 sets bell=true (fires again!).
      keep("K2.", { changes: [{ state: "bell", set: false, why: "quiet" }] }),
      keep("K3.", {
        changes: [{ state: "bell", set: true, why: "rang again" }],
      }),
    ]);

    const game = await openGame({
      id: "per-story-catchup",
      ...library,
      store,
      models: { host, keeper },
    });

    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ text: "t2" }])
    ).settled;
    expect(game.view().values["w#rings"]).toBe(1);

    await (
      await game.play([{ text: "t3" }])
    ).settled;
    expect(game.view().values["w#rings"]).toBe(2);
    const bellEvents = (await store.read("per-story-catchup")).entries
      .filter(
        (e) => e.event.type === "trigger" && e.event.trigger === "w#on-bell",
      )
      .map((e) => (e.event as { status: string }).status);
    expect(bellEvents).toEqual(["fired", "reset", "fired"]);
  });

  it("keeps push/remove distinct during keeper correction and treats multiple record calls in one reply as one round", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "bag", { kind: "list" }, []),
        ],
      },
    ]);
    const store = memoryStore();

    const plum = { changes: [{ state: "bag", push: "plum", why: "taken" }] };
    const fig = { changes: [{ state: "bag", push: "fig", why: "taken" }] };
    const host = scriptedModel(["Turn 1.", "Turn 2.", "Turn 3.", "Turn 4."]);
    const keeper = scriptedModel([
      // Turn 1 round 1: pushes apple + invalid >4000-char entry.
      keep("Initial.", {
        changes: [
          { state: "bag", push: "apple", why: "picked" },
          { state: "bag", push: "x".repeat(4_001), why: "too long" },
        ],
      }),
      // Turn 1 round 2 (correction): resends push apple (deduped) + pushes pear (accepted!).
      keep("Corrected.", {
        changes: [
          { state: "bag", push: "apple", why: "resent" },
          { state: "bag", push: "pear", why: "also picked" },
        ],
      }),
      // Turn 2: one reply split across three calls, the first without a summary: one round, summaries joined.
      {
        toolCalls: [
          {
            name: "record",
            input: {
              characters: [{ name: "Alice", text: "A" }],
            },
          },
          {
            name: "record",
            input: {
              summary: "two",
              characters: [{ name: "Bob", text: "B" }],
            },
          },
          {
            name: "record",
            input: {
              summary: "three",
              characters: [{ name: "Cara", text: "C" }],
            },
          },
        ],
      },
      { toolCalls: [{ name: "record", input: plum }] },
      keep("A plum was taken.", plum),
      // Turn 4: one call twice, and one whose list is not a list.
      {
        toolCalls: [
          { name: "record", input: { summary: "More fruit.", ...fig } },
          { name: "record", input: { summary: "More fruit.", ...fig } },
          { name: "record", input: { changes: fig.changes[0] } },
        ],
      },
      keep("Corrected."),
    ]);

    const game = await openGame({
      id: "keeper-batch",
      ...library,
      store,
      models: { host, keeper },
    });

    await (
      await game.start()
    ).settled;
    expect(game.view().values["w#bag"]).toEqual(["apple", "pear"]);

    await (
      await game.play([{ text: "meet three people" }])
    ).settled;
    const names = game.view().characters.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(["Alice", "Bob", "Cara"]));
    const kept2 = (await store.read("keeper-batch")).entries.find(
      (e) => e.event.type === "kept" && e.event.turn === 2,
    );
    expect(kept2?.event).toEqual({
      type: "kept",
      turn: 2,
      summary: "two three",
    });

    // Turn 3: the changes came without a summary; asked for it, the keeper sends them again.
    await (
      await game.play([{ text: "take a plum" }])
    ).settled;
    expect(keeper.requests.at(-1)!.messages.at(-1)!.text).toBe(
      "Recorded: bag.\nThe summary is missing: call record once more with it.",
    );
    expect(keeper.requests.at(-1)!.toolChoice).toEqual({ tool: "record" });
    expect(game.view().values["w#bag"]).toEqual(["apple", "pear", "plum"]);

    await (
      await game.play([{ text: "take a fig" }])
    ).settled;
    expect(
      keeper.requests
        .at(-1)!
        .messages.slice(-3)
        .map((m) => m.text),
    ).toEqual([
      "Recorded: bag.",
      "Recorded: bag.",
      expect.stringContaining("- changes: must be a list"),
    ]);
    expect(game.view().values["w#bag"]).toEqual([
      "apple",
      "pear",
      "plum",
      "fig",
    ]);
    keeper.assertDone();
  });

  it("shows the keeper the characters that matter first and omits triggers from keeper prompts", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          ...Array.from({ length: 150 }, (_, i) =>
            makeChar("w", `c${i}`, { name: `Extra ${i} of many` }),
          ),
          makeChar("w", "smith", { name: "Mara", text: "x".repeat(200) }),
          makeChar("w", "hero", {
            name: "Hero",
            playable: true,
          }),
          makeTrigger("w", "z-cut", {
            event: "Not shown to keeper.",
            do: [{ kind: "tell", text: "never" }],
          }),
        ],
      },
    ]);
    const store = memoryStore();
    const keeper = scriptedModel([keep("Mara waves.")]);
    const game = await openGame({
      id: "cut",
      ...library,
      store,
      models: {
        host: scriptedModel(["Mara waves at you."]),
        keeper,
        judge: silentJudge,
      },
    });
    await (
      await game.start({ character: "w#hero" })
    ).settled;

    const prompt = keeper.requests[0]!.messages.at(-1)!.text;
    const known = prompt.split("# Known characters\n")[1]!.split("\n");
    expect(known[0]).toBe("- w#hero (Hero) [player]");
    expect(known[1]).toContain("- w#smith (Mara): xxx");
    expect(prompt).toContain("more characters omitted");
    expect(prompt).not.toContain("# Did this happen?");
    expect(prompt).not.toContain("z-cut");
  });

  it("shows both agents every state of many packages, and says so when some do not fit", async () => {
    const play = async (packages: number) => {
      const library = makeTestPackages([
        {
          id: "world",
          start: "s",
          items: [
            makeNote("world", "s"),
            ...Array.from({ length: 20 }, (_, i) =>
              makeChar("world", `c${i}`, { name: `Person ${i}` }),
            ),
          ],
        },
        ...Array.from({ length: packages }, (_, i) => ({
          id: `p${i}`,
          items: [
            makeState(`p${i}`, "count", { kind: "number" as const }, 0, {
              rule: "Goes up by one whenever something of this kind happens.",
            }),
            makeState(`p${i}`, "bond", { kind: "number" as const }, 0, {
              each: "character" as const,
              rule: "Changes by one when they are helped or hurt in person.",
            }),
          ],
        })),
      ]);
      const host = scriptedModel([
        {
          toolCalls: [
            {
              name: "change",
              input: {
                changes: [
                  { state: "p0#bond", character: "c7", add: 2, why: "helped" },
                ],
              },
            },
          ],
        },
        "One.",
        "Two.",
      ]);
      const keeper = scriptedModel([keep("One."), keep("Two.")]);
      const game = await openGame({
        id: "g",
        ...library,
        store: memoryStore(),
        models: { host, keeper },
      });
      await (
        await game.start()
      ).settled;
      const turn = await game.play([{ text: "Go on." }]);
      const { problems } = await turn.settled;
      const seen = [host, keeper].map((model) => {
        const text = model.requests.at(-1)!.messages.at(-1)!.text;
        return new Set(text.match(/^- p\d+#(count|bond)(?= \()/gm)).size;
      });
      return {
        seen,
        problems: problems.map((p) => p.message),
        user: keeper.requests.at(-1)!.messages.at(-1)!.text,
      };
    };

    const many = await play(20);
    expect(many.seen).toEqual([40, 40]);
    expect(many.problems).toEqual([]);
    expect(many.user).toContain("Person 7 (world#c7): 2, everyone else: 0 —");
    expect(many.user).toContain(
      "p1#bond (bond) [number, each character]: everyone: 0 —",
    );

    const tooMany = await play(80);
    expect(tooMany.seen[0]).toBe(160);
    expect(tooMany.seen[1]).toBeGreaterThan(80);
    expect(tooMany.problems).toEqual([
      `${160 - tooMany.seen[1]!} states did not fit into the keeper's prompt on turn 2, so it cannot record changes of them`,
    ]);
  });

  it("validates limits and language before reading store, isolates choices, rejects start on non-empty log without settling, and survives null-proto throws", async () => {
    const library = makeWorldPackages();

    // Invalid limits and invalid language throw BEFORE store.read is ever called.
    let reads = 0;
    const countingStore: typeof memoryStore extends () => infer S ? S : never =
      {
        ...memoryStore(),
        async read() {
          reads++;
          return { revision: "0", entries: [] };
        },
      };
    for (const [label, opts] of [
      ["limits.settleMs", { limits: { settleMs: -1 } }],
      ["limits.hostCalls", { limits: { hostCalls: Number.NaN } }],
      ["limits.hostCalls", { limits: { hostCalls: -1 } }],
      ["limits.hostCalls", { limits: { hostCalls: 1.5 } }],
      ["limits.hostMs", { limits: { hostMs: 0 } }],
      ["limits.codeMs", { limits: { codeMs: 2 ** 31 } }],
      ["language", { language: "English\n</package>" }],
    ] as const) {
      await expect(
        openGame({
          id: "bad-opts",
          ...library,
          store: countingStore,
          models: { host: scriptedModel([]), keeper: scriptedModel([]) },
          ...opts,
        }),
      ).rejects.toThrow(label);
    }
    expect(reads).toBe(0);

    // Explicit undefined in limits uses defaults.
    const okGame = await openGame({
      id: "undef-limits",
      ...library,
      store: memoryStore(),
      limits: { hostCalls: undefined, settleMs: undefined },
      models: {
        host: scriptedModel(["Opened.\n<choices>\nStay\n</choices>"]),
        keeper: scriptedModel([keep("Ok.")]),
      },
    });
    const res = await okGame.start();
    await res.settled;
    // Mutating returned choices does not affect view() or stored entries.
    (res.choices as string[]).push("UP");
    expect(okGame.view().choices).toEqual(["Stay"]);

    // start() on a non-empty unsettled log refuses without calling keeper or modifying store.
    const crashStore = memoryStore();
    const { revision } = await crashStore.read("unsettled-start");
    await crashStore.append("unsettled-start", revision, [
      {
        seq: 1,
        turn: 1,
        event: {
          type: "story",
          actions: [{ text: "go" }],
          text: "First.",
          choices: [],
        },
      },
    ]);
    const keeperUnused = scriptedModel([]);
    const crashGame = await openGame({
      id: "unsettled-start",
      ...library,
      store: crashStore,
      models: { host: scriptedModel([]), keeper: keeperUnused },
    });
    await expect(crashGame.start()).rejects.toThrow("already started");
    expect(keeperUnused.requests).toHaveLength(0);
    expect((await crashStore.read("unsettled-start")).entries).toHaveLength(1);

    // Null-prototype thrown by onTurnEnd still settles; null-prototype rejected by store.append keeps settled non-rejecting & undo working.
    const nullErrLib = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [makeNote("w", "s")],
      },
      {
        id: "p",
        items: [makeRuntime("p", "boom", { at: "after" })],
        code: {
          boom() {
            throw Object.create(null);
          },
        },
      },
    ]);
    const baseStore = memoryStore();
    let appendCount = 0;
    const flakyStore = {
      ...baseStore,
      async append(gameId: string, rev: string, added: readonly LogEntry[]) {
        appendCount++;
        if (appendCount === 2) throw Object.create(null);
        return baseStore.append(gameId, rev, added);
      },
    };
    const nullGame = await openGame({
      id: "null-err",
      ...nullErrLib,
      store: flakyStore,
      models: {
        host: scriptedModel(["Story."]),
        keeper: scriptedModel([keep("Kept.")]),
      },
    });
    const nr = await nullGame.start();
    const ns = await nr.settled;
    expect(ns.ok).toBe(false);
    expect(ns.problems.length).toBeGreaterThanOrEqual(2);
    await nullGame.undo(0);
    expect(nullGame.view().turn).toBe(0);
  });

  it("strips hidden about links from both loaded and newly created public characters in view() and other packages' ctx.items", async () => {
    let seenByOther: (string | undefined)[] = [];
    const library = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeNote("w", "secret-note", {
            name: "Ledger",
            secret: true,
            text: "Secret",
          }),
          makeChar("w", "person", {
            name: "Person",
            about: "w#secret-note",
          }),
        ],
      },
      {
        id: "other",
        items: [
          makeRuntime("other", "inspect", {
            description: "reads characters",
            read: ["character"],
          }),
        ],
        code: {
          inspect(
            _input: unknown,
            ctx: import("../src/types.js").RuntimeContext,
          ) {
            seenByOther = ctx
              .items("character")
              .map((c) => c.about as string | undefined);
            return seenByOther.length;
          },
        },
      },
    ]);

    const host = scriptedModel([
      {
        toolCalls: [
          {
            name: "create",
            input: {
              type: "character",
              name: "Witness",
              about: "Ledger",
              text: "Saw something.",
            },
          },
          { name: "inspect", input: {} },
        ],
      },
      "A witness appears.",
    ]);

    const game = await openGame({
      id: "strip-about",
      ...library,
      store: memoryStore(),
      models: { host, keeper: scriptedModel([keep("Ok.")]) },
    });

    await (
      await game.start()
    ).settled;
    expect(game.view().characters).toHaveLength(2);
    expect(game.view().characters.every((c) => c.about === undefined)).toBe(
      true,
    );
    expect(seenByOther).toHaveLength(2);
    expect(seenByOther.every((a) => a === undefined)).toBe(true);
  });

  it("applies played character stock & at on the opening turn, preserves counts across undo/reopen, and activates mid-game plugin stock", async () => {
    const baseWorld = {
      id: "w",
      start: "intro",
      items: [
        makeNote("w", "intro", { text: "The boat arrives." }),
        makePlace("w", "pier", { name: "Pier" }),
        makePlace("w", "tower", { name: "Tower" }),
        makePlace("w", "vault", { name: "Secret Vault", secret: true }),
        makeChar("w", "mara", {
          name: "Mara",
          playable: true,
          at: "tower",
        }),
        makeChar("w", "lin", { name: "Lin", at: "pier" }),
        makeThing("w", "coin", {
          name: "Coin",
          stock: { "w#mara": 3 },
        }),
      ],
    };
    const lib1 = makeTestPackages([baseWorld]);
    const store = memoryStore();

    const host1 = scriptedModel([
      // Opening turn: player plays Mara (3 coins, at Tower) -> give 1 coin to Lin & move to Pier RIGHT ON TURN 1!
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "Coin", from: "player", to: "Lin", count: 1 }],
              why: "ferry fare",
            },
          },
          { name: "move", input: { who: "player", to: "Pier" } },
        ],
      },
      "You pay Lin a coin on the pier.",
      // Turn 2: move to secret vault and give another coin.
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "Coin", from: "player", to: "Lin", count: 1 }],
              why: "bribe",
            },
          },
          { name: "move", input: { who: "player", to: "Secret Vault" } },
        ],
      },
      "You slip into the hidden vault.",
    ]);
    const keeper1 = scriptedModel([keep("Opening."), keep("Bribed.")]);

    const game1 = await openGame({
      id: "stock-reopen",
      ...lib1,
      store,
      models: { host: host1, keeper: keeper1 },
    });
    const t1 = await game1.start({ character: "mara" });
    await t1.settled;

    // Opening turn prompt already saw Mara's stock under player and Mara's starting place Tower!
    expect(host1.requests[0]!.messages.at(-1)!.text).toContain(
      "player (Mara, w#mara): Tower (w#tower)",
    );
    expect(host1.requests[0]!.messages.at(-1)!.text).toContain(
      "player (Mara, w#mara): Coin (w#coin) x3",
    );
    // Log starts with `packages`, then `player` before the opening turn's give/move.
    const logAfter1 = (await store.read("stock-reopen")).entries;
    expect(logAfter1[0]!.event.type).toBe("packages");
    expect(logAfter1[1]!.event).toEqual({
      type: "player",
      character: "w#mara",
    });
    expect(game1.view().place?.ref).toBe("w#pier");
    expect(game1.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#coin", 2],
    ]);

    const t2 = await game1.play([{ text: "Bribe Lin and enter." }]);
    await t2.settled;
    // Secret place is hidden from GameView!
    expect(game1.view().place).toBeUndefined();
    expect(game1.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#coin", 1],
    ]);

    // Undo back to Turn 1 -> back at Pier with 2 coins.
    await game1.undo(1);
    expect(game1.view().place?.ref).toBe("w#pier");
    expect(game1.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#coin", 2],
    ]);

    // Reopen the same store with an extra plugin added mid-game -> its opening stock appears from the next story!
    const lib2 = makeTestPackages([
      baseWorld,
      {
        id: "gear",
        needs: ["w"],
        items: [
          makeThing("gear", "arrow", {
            name: "Signal Arrow",
            stock: { player: 4 },
          }),
        ],
      },
    ]);
    const game2 = await openGame({
      id: "stock-reopen",
      ...lib2,
      store,
      models: {
        host: scriptedModel([
          "You sling the quiver of arrows over your shoulder.",
        ]),
        keeper: scriptedModel([keep("Packed arrows.")]),
      },
    });
    expect(game2.view().place?.ref).toBe("w#pier");
    expect(game2.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#coin", 2],
    ]);
    await (
      await game2.play([{ text: "Check gear." }])
    ).settled;
    expect(game2.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["gear#arrow", 4],
      ["w#coin", 2],
    ]);
  });

  it("reveals a secret thing uniformly across host prompt, look, keeper prompt, and GameView once held by player and stays public afterwards", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier", { name: "Pier" }),
          makeChar("w", "lin", { name: "Lin", at: "pier", playable: true }),
          makeThing("w", "ledger", {
            name: "Half Ledger",
            secret: true,
            stock: { "w#lin": 1 },
          }),
        ],
      },
    ]);
    const store = memoryStore();
    const host = scriptedModel([
      // Turn 1 (before player owns it): host looks at Half Ledger -> tagged [secret].
      { toolCalls: [{ name: "look", input: { ref: "Half Ledger" } }] },
      "Lin clutches something beneath his coat.",
      // Turn 2: host gives Half Ledger to player, then looks at it -> no longer [secret]!
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [
                { thing: "Half Ledger", from: "Lin", to: "player", count: 1 },
              ],
              why: "handed over",
            },
          },
          { name: "look", input: { ref: "Half Ledger" } },
        ],
      },
      "Lin hands you the soggy half ledger.",
      // Turn 3: player returns Half Ledger to Lin -> stays public everywhere!
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [
                { thing: "Half Ledger", from: "player", to: "Lin", count: 1 },
              ],
              why: "returned",
            },
          },
          { name: "look", input: { ref: "Half Ledger" } },
        ],
      },
      "You hand the ledger back to Lin.",
      // Turn 4: inspect host prompt after player no longer holds it.
      "Lin tucks it away.",
    ]);
    const keeper = scriptedModel([
      keep("Turn 1."),
      keep("Turn 2."),
      keep("Turn 3."),
      keep("Turn 4."),
    ]);

    const game = await openGame({
      id: "secret-thing-visibility",
      ...library,
      store,
      models: { host, keeper },
    });

    // Turn 1: secret before player holds it (system message, user message, look, keeper, GameView).
    await (
      await game.start()
    ).settled;
    expect(host.requests[0]!.messages[0]!.text).toContain(
      "Half Ledger [secret]",
    );
    expect(host.requests[0]!.messages.at(-1)!.text).toContain(
      "Half Ledger (w#ledger) x1 [secret]",
    );
    const lookBefore = host.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(lookBefore).toContain("[secret]");
    expect(keeper.requests[0]!.messages[1]!.text).not.toContain("Half Ledger");
    expect(game.view().things).toEqual([]);

    // Turn 2: player receives it -> immediately public in look, keeper, GameView!
    await (
      await game.play([{ text: "Take it." }])
    ).settled;
    const lookAfterGet = host.requests[3]!.messages.filter(
      (m) => m.role === "tool",
    ).at(-1)!.text;
    expect(lookAfterGet).toContain("Half Ledger");
    expect(lookAfterGet).not.toContain("[secret]");
    expect(keeper.requests[1]!.messages[1]!.text).toContain("Half Ledger");
    expect(game.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#ledger", 1],
    ]);

    // Turn 3 & 4: player returns it -> STILL public in look, host prompt, and keeper prompt!
    await (
      await game.play([{ text: "Give it back." }])
    ).settled;
    const lookAfterReturn = host.requests[5]!.messages.filter(
      (m) => m.role === "tool",
    ).at(-1)!.text;
    expect(lookAfterReturn).toContain("Half Ledger");
    expect(lookAfterReturn).not.toContain("[secret]");
    expect(keeper.requests[2]!.messages[1]!.text).toContain("Half Ledger");
    expect(game.view().things).toEqual([]);

    await (
      await game.play([{ text: "Wait." }])
    ).settled;
    const hostTurn4User = host.requests[6]!.messages.at(-1)!.text;
    expect(hostTurn4User).toContain("Half Ledger (w#ledger) x1");
    expect(hostTurn4User).not.toContain("Half Ledger (w#ledger) x1 [secret]");
    // System message also drops [secret] once the thing is public!
    expect(host.requests[6]!.messages[0]!.text).toContain("Half Ledger");
    expect(host.requests[6]!.messages[0]!.text).not.toContain(
      "Half Ledger [secret]",
    );

    // Undo back to Turn 1 -> reverts to secret in host system message AND hidden from keeper again!
    await game.undo(1);
    expect(game.view().things).toEqual([]);
    const replayHost = scriptedModel(["Nothing happens."]);
    const replayKeeper = scriptedModel([keep("Quiet.")]);
    const reopened = await openGame({
      id: "secret-thing-visibility",
      ...library,
      store,
      models: { host: replayHost, keeper: replayKeeper },
    });
    await (
      await reopened.play([{ text: "Look around." }])
    ).settled;
    expect(replayHost.requests[0]!.messages[0]!.text).toContain(
      "Half Ledger [secret]",
    );
    expect(replayKeeper.requests[0]!.messages[1]!.text).not.toContain(
      "Half Ledger",
    );

    // Opening directly as a character who starts with the secret thing: Turn 1 system message already omits [secret]!
    const openingHost = scriptedModel(["You pat your coat pocket."]);
    const openingKeeper = scriptedModel([keep("Opening.")]);
    const openedAsLin = await openGame({
      id: "secret-opening-as-holder",
      ...library,
      store: memoryStore(),
      models: { host: openingHost, keeper: openingKeeper },
    });
    await (
      await openedAsLin.start({ character: "lin" })
    ).settled;
    expect(openingHost.requests[0]!.messages[0]!.text).toContain("Half Ledger");
    expect(openingHost.requests[0]!.messages[0]!.text).not.toContain(
      "Half Ledger [secret]",
    );
  });

  it("uses live settleDraft state during catch-up so keeper sees and blocks trigger gives/changes", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeChar("w", "a", { name: "A" }),
          makeState("w", "paid", { kind: "flag" }, false),
          makeState("w", "gold", { kind: "number" }, 0),
          makeThing("w", "coin", { name: "Coin", stock: { "w#a": 3 } }),
          makeTrigger("w", "t2", {
            when: { state: "w#paid", test: { is: true } },
            do: [
              {
                kind: "give",
                thing: "w#coin",
                from: "w#a",
                to: "player",
                count: 1,
              },
              { kind: "set", state: "w#gold", value: 5 },
            ],
          }),
        ],
      },
    ]);
    const store = memoryStore();
    const keeper = scriptedModel([
      // Turn 1 keeper crashes, and again before turn 2.
      () => {
        throw new Error("keeper down");
      },
      () => {
        throw new Error("keeper still down");
      },
      // Turn 2 catch-up of Turn 1 sets paid=true -> trigger t2 runs inside settleDraft!
      keep("Turn 1 caught up.", {
        changes: [{ state: "paid", set: true, why: "paid" }],
      }),
      // Turn 2 keeper tries to re-record the exact give and state change t2 already did!
      keep("One payment.", {
        gives: [
          { thing: "coin", from: "a", to: "player", count: 1, why: "pay" },
        ],
        changes: [{ state: "gold", set: 5, why: "gold" }],
      }),
      keep("Fixed."),
    ]);
    const game = await openGame({
      id: "catchup-trigger-dedupe",
      ...library,
      store,
      models: { host: scriptedModel(["Turn 1.", "Turn 2."]), keeper },
    });
    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ text: "Pay." }])
    ).settled;

    // Turn 2 keeper prompt (request index 3) must list t2's give & change under Already recorded!
    const t2KeeperUser = keeper.requests[3]!.messages[1]!.text;
    expect(t2KeeperUser).toContain("give w#coin x1 (w#a -> player)");
    expect(t2KeeperUser).toContain("w#gold 0 -> 5");
    // Player received 1 coin (NOT 2) and gold is 5.
    expect(game.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#coin", 1],
    ]);
    expect(game.view().values["w#gold"]).toBe(5);
  });

  it("writes player event before host runs when first character is chosen on a later play() turn", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "intro",
        items: [
          makeNote("w", "intro"),
          makePlace("w", "pier", { name: "Pier" }),
          makeChar("w", "a", { name: "A", playable: true }),
          makeChar("w", "b", { name: "B" }),
          makeThing("w", "coin", { name: "Coin", stock: { "w#a": 3 } }),
          makeThing("w", "diary", {
            name: "Secret Diary",
            secret: true,
            stock: { "w#a": 1 },
          }),
        ],
      },
    ]);
    const store = memoryStore();
    const host = scriptedModel([
      // Turn 1 (no player yet): A gives secret diary to B before anyone plays A.
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "diary", from: "a", to: "b", count: 1 }],
              why: "secret drop",
            },
          },
        ],
      },
      "A hides something with B.",
      // Turn 2: first time playing A -> host sees A's 3 coins under player, spends 1 and moves to pier.
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "coin", from: "a", to: "none", count: 1 }],
              why: "toll",
            },
          },
          { name: "move", input: { who: "a", to: "pier" } },
        ],
      },
      "You pay the toll and reach the pier.",
    ]);
    const keeper = scriptedModel([
      keep("T1."),
      // Turn 2 keeper tries duplicate give using "player" -> MUST be blocked!
      keep("T2.", {
        gives: [
          { thing: "coin", from: "player", to: "b", count: 1, why: "dup" },
        ],
      }),
      keep("T2 clean."),
    ]);

    const game = await openGame({
      id: "late-player",
      ...library,
      store,
      models: { host, keeper },
    });
    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ character: "a", text: "pay" }])
    ).settled;

    // Host on Turn 2 saw A's coins under player already!
    expect(host.requests[2]!.messages.at(-1)!.text).toContain(
      "player (A, w#a): Coin (w#coin) x3",
    );
    // Keeper on Turn 2 must NOT see Secret Diary (it was given away before A became player)!
    expect(keeper.requests[1]!.messages[1]!.text).not.toContain("Secret Diary");
    // Player has 2 coins left (not 1) and is at Pier!
    expect(game.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#coin", 2],
    ]);
    expect(game.view().place?.ref).toBe("w#pier");
  });

  it.each([
    {
      name: "the player then takes over the character it is about",
      turn1: [
        { name: "give", input: { thing: "coin", from: "a", to: "none" } },
        { name: "move", input: { who: "a", to: "x" } },
      ],
      record: {
        gives: [{ thing: "coin", from: "a", to: "b", why: "fare" }],
        moves: [{ who: "a", to: "y" }],
      },
      character: "a",
      turn2: [],
      expected: { player: 2, b: 0, c: 0, place: "w#y" },
    },
    {
      name: "the host then records another payment like it",
      turn1: [],
      record: { gives: [{ thing: "coin", from: "player", to: "b", why: "f" }] },
      turn2: [
        { name: "give", input: { thing: "coin", from: "player", to: "b" } },
      ],
      expected: { player: 0, b: 2, c: 0, place: undefined },
    },
    {
      name: "the host then passes on what was received",
      turn1: [],
      record: { gives: [{ thing: "coin", from: "player", to: "b", why: "f" }] },
      turn2: [{ name: "give", input: { thing: "coin", from: "b", to: "c" } }],
      expected: { player: 1, b: 0, c: 1, place: undefined },
    },
  ])(
    "settles a turn again before the next one when the keeper failed, leaving the same log: $name",
    async ({ turn1, record, character, turn2, expected }) => {
      const library = makeTestPackages([
        {
          id: "w",
          start: "intro",
          items: [
            makeNote("w", "intro"),
            makePlace("w", "x"),
            makePlace("w", "y"),
            makeChar("w", "a", { playable: true }),
            makeChar("w", "b"),
            makeChar("w", "c"),
            makeThing("w", "coin", { stock: { player: 2, "w#a": 1 } }),
          ],
        },
        {
          // Both build on the records: tired after the keeper's -3, not before it.
          id: "p",
          items: [
            makeState("p", "energy", { kind: "number" }, 10),
            makeTrigger("p", "tired", {
              when: { state: "p#energy", test: { is: 7 } },
              do: [{ kind: "tell", text: "The player needs rest." }],
            }),
            makeRuntime("p", "drain", { at: "after", writes: ["energy"] }),
          ],
          code: {
            drain(
              _input: unknown,
              ctx: import("../src/types.js").RuntimeContext,
            ) {
              ctx.change({ state: "energy", add: -1, why: "time" });
            },
          },
        },
      ]);
      const coin = library.packages[0]!.items.find(
        (i) => i.ref === "w#coin",
      ) as ThingItem;
      const run = { state: "energy", add: -3, why: "ran" };
      const logs: LogEntry[][] = [];
      const hostTurn = (
        calls: readonly { readonly name: string; readonly input: object }[],
      ) => ({
        toolCalls: calls.map(({ name, input }) => ({
          name,
          input: { ...input, why: "fare" },
        })),
        text: "The fare is paid.",
      });

      for (const failures of [0, 1]) {
        let left = failures;
        const store = memoryStore();
        const game = await openGame({
          id: "made-up",
          ...library,
          store,
          models: {
            host: scriptedModel(
              [turn1, turn2].flatMap((calls) =>
                calls.length > 0
                  ? [hostTurn(calls), "The fare is paid."]
                  : ["The fare is paid."],
              ),
            ),
            keeper: scriptedModel(
              Array.from({ length: 6 }, () => ({ messages }) => {
                if (left-- > 0) throw new Error("keeper down");
                return messages.length === 2 &&
                  messages[1]!.text.includes("# Story (turn 1)")
                  ? keep("Fare.", { ...record, changes: [run] })
                  : keep("Nothing to add.");
              }),
            ),
          },
        });
        const first = await (await game.start()).settled;
        expect(first.ok).toBe(failures === 0);
        await (
          await game.play([{ character, text: "Go on." }])
        ).settled;

        const { entries } = await store.read("made-up");
        logs.push([...entries]);
        const state = foldLog(entries);
        expect(state.values.get("p#energy")).toBe(5);
        expect({
          player: thingCount(coin, PLAYER, state),
          b: thingCount(coin, "w#b", state),
          c: thingCount(coin, "w#c", state),
          place: game.view().place?.ref,
        }).toEqual(expected);
      }
      expect(logs[1]).toEqual(logs[0]);
      expect(logs[0]!.some((e) => e.event.type === "tell")).toBe(true);
    },
  );

  it("chains a character's arrivals on a round trip and settles an event at each stop", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier"),
          makePlace("w", "shop"),
          makePlace("w", "tower"),
          makeChar("w", "mara", { at: "w#pier" }),
          makeState("w", "oil", { kind: "number" }, 0),
          makeState("w", "lit", { kind: "flag" }, false),
          makeTrigger("w", "refill", {
            when: { at: { who: "w#mara", place: "w#shop" } },
            do: [{ kind: "add", state: "w#oil", value: 1 }],
          }),
          makeTrigger("w", "light", {
            event: "Mara lights the lamp.",
            when: {
              all: [
                { at: { who: "w#mara", place: "w#tower" } },
                { state: "w#oil", test: { is: 1 } },
              ],
            },
            do: [
              { kind: "tell", text: "The lantern shines." },
              { kind: "set", state: "w#lit", value: true },
            ],
          }),
          makeTrigger("w", "report", {
            event: "Mara tells the shopkeeper.",
            when: {
              all: [
                { at: { who: "w#mara", place: "w#shop" } },
                { state: "w#lit", test: { is: true } },
              ],
            },
            do: [{ kind: "tell", text: "The shopkeeper nods." }],
          }),
        ],
      },
    ]);
    const shop = { name: "move", input: { who: "mara", to: "shop" } };
    const host = scriptedModel([
      "At the pier.",
      {
        toolCalls: [
          {
            name: "settle",
            input: { events: [{ event: "report" }, { event: "light" }] },
          },
          shop,
          shop,
          { name: "move", input: { who: "mara", to: "tower" } },
          shop,
        ],
      },
      "The lantern shines.",
    ]);
    const store = memoryStore();
    const game = await openGame({
      id: "light",
      ...library,
      store,
      models: {
        host,
        keeper: scriptedModel([keep("Pier."), keep("Light.")]),
        judge: silentJudge,
      },
    });
    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ text: "Send Mara for oil to light the lamp." }])
    ).settled;
    const { entries } = await store.read("light");
    expect(
      entries.flatMap(({ event: e }) => (e.type === "move" ? [e.to] : [])),
    ).toEqual(["w#shop", "w#tower", "w#shop"]);
    // A condition trigger acts once a turn.
    expect(game.view().values["w#oil"]).toBe(1);
    const answers = host.requests[2]!.messages.filter(
      (m) => m.role === "tool",
    ).map((m) => m.text);
    expect(answers).toEqual([
      expect.stringContaining("Settled w#light.\nSettled w#report."),
      "Moved w#mara to w#shop.",
      "Moved w#mara to w#shop.",
      "Moved w#mara to w#tower.",
      "Moved w#mara to w#shop.",
    ]);
    expect(answers[0]!.match(/w#refill changed w#oil/g)).toHaveLength(1);
    expect(answers[0]).toContain("The lantern shines.");
  });

  it("chains condition triggers at turn start (including opening and turn: N), host writes, keeper, onTurnEnd, and every-turn", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier", { name: "Pier" }),
          makePlace("w", "tower", { name: "Tower" }),
          makeChar("w", "mara", { name: "Mara", at: "pier" }),
          makeThing("w", "coin", { name: "Coin", stock: { player: 2 } }),
          makeState("w", "stage", { kind: "number" }, 0),
          makeState("w", "tick", { kind: "number" }, 0),
          makeState("w", "visited", { kind: "flag" }, false),
          makeState("w", "keeper-mark", { kind: "flag" }, false),
          makeState("w", "keeper-chained", { kind: "flag" }, false),
          makeState("w", "end-chained", { kind: "flag" }, false),
          // 1. Opening turn-start trigger (`turn: 1`).
          makeTrigger("w", "t-open", {
            when: { state: "turn", test: { is: 1 } },
            do: [{ kind: "tell", text: "OPENING_MUST_HAPPEN" }],
          }),
          // 2. Turn 2 start trigger (`turn: 2`).
          makeTrigger("w", "t-turn2", {
            when: { state: "turn", test: { is: 2 } },
            do: [{ kind: "tell", text: "TURN2_MUST_HAPPEN" }],
          }),
          // 3. Chains on host `move`!
          makeTrigger("w", "t-on-move", {
            when: { at: { who: PLAYER, place: "w#tower" } },
            do: [{ kind: "set", state: "w#visited", value: true }],
          }),
          // 4. Chains on keeper write (once after whole story)!
          makeTrigger("w", "t-on-keeper", {
            when: { state: "w#keeper-mark", test: { is: true } },
            do: [{ kind: "set", state: "w#keeper-chained", value: true }],
          }),
          // 5. `every-turn` runs after `after` runtimes, then chains into `t-after-every`.
          makeTrigger("w", "t-every", {
            when: { state: "turn", test: { min: 1 } },
            repeat: "every-turn",
            do: [{ kind: "add", state: "w#tick", value: 1 }],
          }),
          makeTrigger("w", "t-after-every", {
            when: { state: "w#tick", test: { is: 1 } },
            do: [{ kind: "set", state: "w#end-chained", value: true }],
          }),
        ],
      },
      {
        id: "p",
        needs: ["w"],
        items: [
          makeState("p", "stage", { kind: "number" }, 0),
          makeState("p", "ptick", { kind: "number" }, 0),
          makeState("p", "p-after-every", { kind: "flag" }, false),
          makeTrigger("p", "p-every", {
            when: { state: "turn", test: { min: 1 } },
            repeat: "every-turn",
            do: [{ kind: "add", state: "p#ptick", value: 1 }],
          }),
          makeTrigger("p", "p-after", {
            when: { state: "p#ptick", test: { is: 2 } },
            do: [{ kind: "set", state: "p#p-after-every", value: true }],
          }),
          makeRuntime("p", "boost", {
            description: "Increment stage by 1.",
            writes: ["stage"],
          }),
          makeRuntime("p", "tick-after", {
            at: "after",
            fn: "tickAfter",
            writes: ["ptick"],
          }),
        ],
        code: {
          boost(
            _input: unknown,
            ctx: import("../src/types.js").RuntimeContext,
          ) {
            const next = ctx.change({
              state: "stage",
              add: 1,
              why: "boosted",
            });
            return { stage: next };
          },
          tickAfter(
            _input: unknown,
            ctx: import("../src/types.js").RuntimeContext,
          ) {
            // Adds 1 to ptick before every-turn adds 1 -> total ptick = 2 on turn 1!
            if (ctx.turn === 1) {
              ctx.change({
                state: "ptick",
                add: 1,
                why: "after tick",
              });
            }
          },
        },
      },
    ]);

    const store = memoryStore();
    const host = scriptedModel([
      // Turn 1: call ability + move to tower -> chains t-on-move immediately!
      {
        toolCalls: [
          { name: "boost", input: {} },
          { name: "move", input: { who: "player", to: "tower" } },
        ],
      },
      "Turn 1 story.",
      // Turn 2: sees TURN2_MUST_HAPPEN right in turn 2's prompt!
      "Turn 2 story.",
    ]);
    const keeper = scriptedModel([
      keep("T1.", {
        changes: [{ state: "keeper-mark", set: true, why: "marked" }],
      }),
      keep("T2."),
    ]);

    const game = await openGame({
      id: "four-chains",
      ...library,
      store,
      models: { host, keeper },
    });

    const t1 = await game.start();
    const s1 = await t1.settled;
    expect(s1).toEqual({ ok: true, problems: [] });

    // Opening prompt already had Turn 1's turn-start trigger under # Must happen!
    expect(host.requests[0]!.messages.at(-1)!.text).toContain(
      "OPENING_MUST_HAPPEN",
    );
    // Host move tool return reported t-on-move's state change immediately!
    const moveReply = host.requests[1]!.messages.filter(
      (m) => m.role === "tool",
    ).at(-1)!.text;
    expect(moveReply).toContain("w#t-on-move changed w#visited: false -> true");

    // Keeper -> condition -> after (+1) -> every-turn (+1 = 2) -> condition!
    expect(game.view().values["w#keeper-chained"]).toBe(true);
    expect(game.view().values["p#stage"]).toBe(1);
    expect(game.view().values["p#ptick"]).toBe(2);
    expect(game.view().values["p#p-after-every"]).toBe(true);
    expect(game.view().values["w#tick"]).toBe(1);
    expect(game.view().values["w#end-chained"]).toBe(true);

    const t2 = await game.play([{ text: "Next" }]);
    await t2.settled;
    expect(host.requests[2]!.messages.at(-1)!.text).toContain(
      "TURN2_MUST_HAPPEN",
    );
    expect(host.requests[2]!.messages.at(-1)!.text).not.toContain(
      "OPENING_MUST_HAPPEN",
    );
  });

  it("defers post-story reveal/end/secret-thing to next turn start Must happen, handles keeper held -> host settle, and restores exact state after undo and reopen", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier", { name: "Pier" }),
          makeChar("w", "mara", { name: "Mara", at: "pier" }),
          makeNote("w", "secret-truth", {
            name: "Cracked Lens",
            secret: true,
            text: "The southwest lens has a crack.",
          }),
          makeThing("w", "lamp", { name: "Lamp", stock: { player: 1 } }),
          makeThing("w", "key", { name: "Key", stock: { "w#mara": 1 } }),
          makeThing("w", "hidden-note", {
            name: "Hidden Map",
            secret: true,
            text: "Marks the secret shoal behind the beacon.",
            stock: { "w#mara": 1 },
          }),
          makeThing("w", "daily-chart", {
            name: "Night Chart",
            secret: true,
            text: "Old harbor depths inked in red.",
            stock: { "w#mara": 1 },
          }),
          makeState("w", "clues", { kind: "number" }, 0),
          makeTrigger("w", "a-reveal-end", {
            // `turn: 1` is false by Turn 2, yet held spoiler still executes at Turn 2 start!
            when: {
              all: [
                { state: "turn", test: { is: 1 } },
                { state: "w#clues", test: { min: 1 } },
              ],
            },
            repeat: "once",
            do: [
              { kind: "reveal", item: "w#secret-truth" },
              {
                kind: "give",
                thing: "w#hidden-note",
                from: "w#mara",
                to: PLAYER,
                count: 1,
              },
              { kind: "end", text: "The ferry docks safely." },
            ],
          }),
          makeTrigger("w", "a2-every-secret", {
            when: { state: "w#clues", test: { min: 1 } },
            repeat: "every-turn",
            do: [
              {
                kind: "give",
                thing: "w#daily-chart",
                from: "w#mara",
                to: PLAYER,
                count: 1,
              },
            ],
          }),
          makeTrigger("w", "b-exchange", {
            event: "Player returns the lamp to Mara",
            repeat: "once",
            do: [
              {
                kind: "give",
                thing: "w#lamp",
                from: PLAYER,
                to: "w#mara",
                count: 1,
              },
              {
                kind: "give",
                thing: "w#key",
                from: "w#mara",
                to: PLAYER,
                count: 1,
              },
            ],
          }),
          // A second event with `end` to verify only one ending can ever happen, and
          // a `when`-only trigger that gets refused to verify it never enters `# Did not take effect`.
          makeTrigger("w", "c-second-end", {
            event: "Player sails away alone",
            do: [{ kind: "end", text: "Second ending must not happen." }],
          }),
          makeTrigger("w", "d-short-when", {
            when: { state: "w#clues", test: { min: 1 } },
            do: [
              {
                kind: "give",
                thing: "w#key",
                from: PLAYER,
                to: "w#mara",
                count: 5,
              },
            ],
          }),
        ],
      },
    ]);

    const store = memoryStore();
    const host = scriptedModel([
      // Turn 1 (opening): does NOT force settle; host omits settle and writes story.
      "You arrive at the pier holding a lamp.",
      // Turn 2: deferred reveal + secret gift + ending ran at Turn 2 start -> in # Must happen!
      // Also b-exchange is held from Turn 1 keeper -> step 0 forces settle!
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              held: [{ event: "b-exchange", happened: true }],
              events: [{ event: "c-second-end" }],
            },
          },
        ],
      },
      "Mara takes the lamp, hands you the key and hidden map, and tells you about the crack.",
    ]);
    const keeper = scriptedModel([
      // Turn 1 keeper sets clues=1 (triggers deferred reveal/end/gift + refused d-short-when!)
      // AND tries to give lamp player->mara (becomes held for b-exchange!).
      keep("Clue found and lamp handed over.", {
        changes: [{ state: "clues", set: 1, why: "found clue" }],
        gives: [
          { thing: "lamp", from: "player", to: "mara", count: 1, why: "gave" },
        ],
      }),
      keep("Exchange confirmed and truth revealed."),
    ]);

    const game = await openGame({
      id: "deferred-and-undo",
      ...library,
      store,
      models: { host, keeper, judge: silentJudge },
    });

    // Turn 1: opening does NOT force settle!
    const t1 = await game.start();
    const s1 = await t1.settled;
    expect(host.requests[0]!.toolChoice).toBe("auto");
    expect(s1.ok).toBe(true);
    // Refused when-only trigger produced a notice (not error).
    expect(s1.problems).toContainEqual(
      expect.objectContaining({ level: "notice", item: "w#d-short-when" }),
    );
    // After Turn 1: NO spoilers leaked into GameView yet! Lamp still with player!
    expect(game.view().revealed).toEqual([]);
    expect(game.view().ending).toBeUndefined();
    expect(game.view().things.map((t) => t.thing.ref)).toEqual(["w#lamp"]);

    // Turn 2: deferred triggers run BEFORE Turn 2 prompt, entering # Must happen!
    const t2 = await game.play([{ text: "Listen to Mara" }]);
    const s2 = await t2.settled;
    expect(s2.ok).toBe(true);
    expect(host.requests[1]!.toolChoice).toBe("required");
    const t2User = host.requests[1]!.messages.at(-1)!.text;
    expect(t2User).toContain("# Must happen");
    expect(t2User).toContain("The southwest lens has a crack.");
    expect(t2User).toContain(
      "Mara (w#mara) gave Hidden Map (w#hidden-note) x1 to player.",
    );
    expect(t2User).toContain("Marks the secret shoal behind the beacon.");
    expect(t2User).toContain(
      "Mara (w#mara) gave Night Chart (w#daily-chart) x1 to player.",
    );
    expect(t2User).toContain("Old harbor depths inked in red.");
    expect(t2User).toContain("Ending reached: The ferry docks safely.");
    expect(t2User).toContain("# Settle first");
    expect(t2User).toContain("w#b-exchange (turn 1):");
    // Held non-event triggers must NEVER appear under `# Settle first`!
    expect(t2User).not.toContain("w#a-reveal-end");
    expect(t2User).not.toContain("w#a2-every-secret");
    // Refused when-only trigger must NOT enter `# Did not take effect`!
    expect(t2User).not.toContain("# Did not take effect");
    // Second ending was refused because the game already has an ending!
    const settleReply = host.requests[2]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(settleReply).toContain(
      "Refused w#c-second-end: the game already has an ending.",
    );

    // View now has revealed item, ending, key, hidden-note, and daily-chart!
    expect(game.view().revealed.map((i) => i.ref)).toEqual(["w#secret-truth"]);
    expect(game.view().ending).toEqual({
      turn: 2,
      text: "The ferry docks safely.",
    });
    expect(
      game
        .view()
        .things.map((t) => t.thing.ref)
        .sort(),
    ).toEqual(["w#daily-chart", "w#hidden-note", "w#key"]);

    // Undo to Turn 1 and reopen from store -> exact Turn 1 state restored!
    await game.undo(1);
    const reopened = await openGame({
      id: "deferred-and-undo",
      ...library,
      store,
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "settle",
                input: { held: [{ event: "b-exchange", happened: false }] },
              },
            ],
          },
          "Replayed Turn 2.",
        ]),
        keeper: scriptedModel([keep("Replayed T2.")]),
        judge: silentJudge,
      },
    });
    expect(reopened.view().revealed).toEqual([]);
    expect(reopened.view().ending).toBeUndefined();
    expect(reopened.view().things.map((t) => t.thing.ref)).toEqual(["w#lamp"]);

    // Playing Turn 2 again on reopened game fires the deferred once-trigger again and still sees held b-exchange!
    const replay2 = await reopened.play([{ text: "Try again" }]);
    await replay2.settled;
    expect(reopened.view().revealed.map((i) => i.ref)).toEqual([
      "w#secret-truth",
    ]);
    expect(reopened.view().ending).toEqual({
      turn: 2,
      text: "The ferry docks safely.",
    });
    // Because we answered happened: false for b-exchange, player kept lamp and didn't get key!
    expect(
      reopened
        .view()
        .things.map((t) => t.thing.ref)
        .sort(),
    ).toEqual(["w#daily-chart", "w#hidden-note", "w#lamp"]);
  });

  it("shows refused event trigger in # Did not take effect after story and preserves held once/ending checks", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeChar("w", "mara"),
          makeThing("w", "lamp", { name: "Lamp", stock: { "w#mara": 1 } }),
          makeTrigger("w", "e-refuse", {
            event: "Player hands over the lamp",
            do: [
              {
                kind: "give",
                thing: "w#lamp",
                from: PLAYER,
                to: "w#mara",
                count: 1,
              },
            ],
          }),
          makeTrigger("w", "e-end", {
            event: "Reach the far shore",
            do: [{ kind: "end", text: "Arrived." }],
          }),
        ],
      },
    ]);

    const store = memoryStore();
    // Seed a Turn 1 log where e-refuse was refused after story (e.g. by judge) and e-end was held while another ending happened.
    const r0 = (await store.read("refuse-check")).revision;
    await store.append("refuse-check", r0, [
      {
        seq: 1,
        turn: 1,
        event: {
          type: "story",
          actions: [],
          text: "Turn 1.",
          choices: [],
        },
      },
      {
        seq: 2,
        turn: 1,
        event: {
          type: "trigger",
          trigger: "w#e-refuse",
          status: "refused",
          basis: { by: "judge", paragraph: 1 },
          reason: "player is short 1 of Lamp (w#lamp)",
        },
      },
      {
        seq: 3,
        turn: 1,
        event: {
          type: "end",
          by: { kind: "trigger", ref: "w#other" },
          text: "Already ended.",
        },
      },
      {
        seq: 4,
        turn: 1,
        event: { type: "trigger", trigger: "w#e-end", status: "held" },
      },
      { seq: 5, turn: 1, event: { type: "settled" } },
    ]);

    const host = scriptedModel([
      {
        toolCalls: [
          {
            name: "settle",
            input: { held: [{ event: "e-end", happened: true }] },
          },
        ],
      },
      "Turn 2 smooths it over.",
    ]);
    const keeper = scriptedModel([keep("Turn 2.")]);
    const game = await openGame({
      id: "refuse-check",
      ...library,
      store,
      models: { host, keeper },
    });

    await (
      await game.play([{ text: "Continue" }])
    ).settled;

    const userMsg = host.requests[0]!.messages.at(-1)!.text;
    expect(userMsg).toContain("# Did not take effect");
    expect(userMsg).toContain("w#e-refuse");
    expect(userMsg).toContain("player is short 1 of Lamp");

    // Held e-end was skipped and cleared because an ending already exists!
    const settleReply = host.requests[1]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(settleReply).toContain(
      "Skipped held event w#e-end: the game already has an ending.",
    );
    expect(game.view().ending).toEqual({ turn: 1, text: "Already ended." });
  });
});
