import { describe, expect, it } from "vitest";
import {
  applyJudgeVerdicts,
  createCallBudget,
  runJudgeForStory,
  splitParagraphs,
} from "../src/agents/index.js";
import { oneLine, uniqueForbids } from "../src/context/index.js";
import { openGame } from "../src/game.js";
import { Draft, foldLog } from "../src/state/index.js";
import {
  memoryStore,
  scriptedDecisionModel,
  scriptedModel,
} from "../src/testing.js";
import {
  PLAYER,
  type Condition,
  type DecisionModel,
  type TriggerItem,
} from "../src/types.js";
import {
  buildTestLibrary,
  makeTestPackages,
  keep,
  makeChar,
  makeNote,
  makePlace,
  makeState,
  makeThing,
  makeTrigger,
} from "./helpers.js";

const verdictCall = (verdicts: readonly Record<string, unknown>[]) => ({
  toolCalls: [{ name: "verdict", input: { verdicts } }],
});

describe("post-story judge (LLM and DecisionModel)", () => {
  it("catches missed events for both LLM and DecisionModel, puts tells in next-turn Must happen, blocks keeper double-recording, and defaults judge to keeper", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier", { name: "Pier" }),
          makeChar("w", "mara", { name: "Mara", at: "pier" }),
          makeThing("w", "coin", { name: "Coin", stock: { "w#mara": 2 } }),
          makeState("w", "bell", { kind: "flag" }, false, {
            rule: "True once rung.",
          }),
          makeState("w", "echo", { kind: "flag" }, false),
          makeTrigger("w", "a-ring", {
            event: "Someone rings the harbor bell",
            do: [
              { kind: "set", state: "w#bell", value: true },
              {
                kind: "give",
                thing: "w#coin",
                from: "w#mara",
                to: PLAYER,
                count: 1,
              },
              { kind: "tell", text: "Seagulls scatter from the tower." },
            ],
          }),
          makeTrigger("w", "b-echo", {
            when: { state: "w#bell", test: { is: true } },
            do: [{ kind: "set", state: "w#echo", value: true }],
          }),
        ],
      },
    ]);

    // Case A: omitting `models.judge` uses `models.keeper` (verdict first, then record!).
    // Keeper sees judge's bell=true and coin transfer under `# Already recorded` and is blocked from duplicating them.
    const hostA = scriptedModel([
      "First paragraph on the pier.\n\nYou pull the rope and the harbor bell rings across the water.",
      { toolCalls: [{ name: "settle", input: {} }] },
      "Birds wheel overhead.",
    ]);
    const keeperAsJudge = scriptedModel([
      // Turn 1 judge call (verdict)
      verdictCall([{ event: 1, answer: "yes", paragraph: 2 }]),
      // Turn 1 keeper call tries to duplicate bell & coin -> refused!
      keep("Bell rang.", {
        changes: [
          { state: "bell", set: true, why: "duplicate" },
          { set: 1, why: "no state named, so worth a correction" },
        ],
        gives: [
          { thing: "coin", from: "mara", to: "player", count: 1, why: "dup" },
        ],
      }),
      keep("Bell rang."),
      // Turn 2 judge is skipped for w#a-ring (fired late on Turn 1), so only Turn 2 keeper runs!
      keep("Birds wheeled."),
    ]);

    const gameA = await openGame({
      id: "default-keeper-judge",
      ...library,
      store: memoryStore(),
      models: { host: hostA, keeper: keeperAsJudge },
    });

    const t1 = await gameA.start();
    expect((await t1.settled).ok).toBe(true);
    expect(gameA.view().values["w#bell"]).toBe(true);
    expect(gameA.view().values["w#echo"]).toBe(true);
    expect(gameA.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#coin", 1],
    ]);

    // Keeper prompt on Turn 1 saw judge's recorded writes and refused duplicates!
    const keeperPrompt = keeperAsJudge.requests[1]!.messages.at(-1)!.text;
    expect(keeperPrompt).toContain("# Already recorded");
    expect(keeperPrompt).toContain("w#bell false -> true");
    expect(keeperPrompt).toContain("give w#coin x1 (w#mara -> player)");
    const keeperCorr = keeperAsJudge.requests[2]!.messages.at(-1)!.text;
    expect(keeperCorr).toContain("already recorded by another actor");

    // Turn 2 host prompt receives judge's tell and coin transfer under `# Must happen`,
    // notes in `# Events` that w#a-ring already took effect after the previous story,
    // and Turn 2 keeper sees Turn 1's late trigger effects under `# Already recorded`.
    const t2 = await gameA.play([{ text: "Look up" }]);
    expect((await t2.settled).ok).toBe(true);
    const t2Sys = hostA.requests[1]!.messages[0]!.text;
    expect(t2Sys).toContain(
      '"Must happen" lines have already happened and are already recorded; do not record them again.',
    );
    const t2User = hostA.requests[1]!.messages.at(-1)!.text;
    expect(t2User).toContain("# Must happen");
    expect(t2User).toContain("Seagulls scatter from the tower.");
    expect(t2User).toContain("Mara (w#mara) gave Coin (w#coin) x1 to player.");
    expect(t2User).toContain(
      "already took effect after the previous story — only narrate it this turn",
    );
    const t2KeeperUser = keeperAsJudge.requests[3]!.messages.at(-1)!.text;
    expect(t2KeeperUser).toContain("# Already recorded");
    expect(t2KeeperUser).toContain("Turn 1: w#bell false -> true");
    expect(t2KeeperUser).toContain("Turn 1: give w#coin x1 (w#mara -> player)");
    keeperAsJudge.assertDone();

    // Case B: DecisionModel catches the same event with probability basis (Turn 2 skips asking again)!
    const hostB = scriptedModel([
      "The harbor bell tolls loudly.",
      { toolCalls: [{ name: "settle", input: {} }] },
      "Next turn.",
    ]);
    const judgeB = scriptedDecisionModel([
      { answers: { e0: { kind: "boolean", probability: 0.94 } } },
    ]);
    const storeB = memoryStore();
    const gameB = await openGame({
      id: "decision-judge",
      ...library,
      store: storeB,
      models: {
        host: hostB,
        keeper: scriptedModel([keep("T1."), keep("T2.")]),
        judge: judgeB,
      },
    });
    await (
      await gameB.start()
    ).settled;
    await (
      await gameB.play([{ text: "Wait" }])
    ).settled;
    expect(hostB.requests[1]!.messages.at(-1)!.text).toContain(
      "Seagulls scatter from the tower.",
    );
    const firedEv = (await storeB.read("decision-judge")).entries.find(
      (e) =>
        e.event.type === "trigger" &&
        e.event.trigger === "w#a-ring" &&
        e.event.status === "fired",
    );
    expect(firedEv?.event).toMatchObject({
      basis: { by: "judge", probability: 0.94 },
    });
    judgeB.assertDone();
  });

  it("holds an event of a place that only the story has reached, and lets the host confirm it", async () => {
    const at = (place: string) => ({ at: { who: PLAYER, place } });
    const world = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier"),
          makePlace("w", "tower", { name: "Tower" }),
          makeState("w", "rings", { kind: "number" }, 0),
          makeState("w", "heard-at-pier", { kind: "flag" }, false),
          makeTrigger("w", "bell", {
            event: "The player rings the bell",
            when: at("w#tower"),
            do: [{ kind: "add", state: "w#rings", value: 1 }],
          }),
          makeTrigger("w", "echo", {
            when: {
              all: [at("w#pier"), { state: "w#rings", test: { min: 1 } }],
            },
            do: [{ kind: "set", state: "w#heard-at-pier", value: true }],
          }),
        ],
      },
    ]);
    const store = memoryStore();
    const judge = scriptedDecisionModel([
      { answers: { e0: { kind: "boolean", probability: 1 } } },
    ]);
    const game = await openGame({
      id: "arrival",
      ...world,
      store,
      models: {
        host: scriptedModel([
          "You climb the tower and ring the bell.",
          {
            toolCalls: [
              {
                name: "settle",
                input: {
                  held: [{ event: "bell", happened: true }],
                  events: [],
                },
              },
            ],
          },
          "The last note fades.",
        ]),
        judge,
        keeper: scriptedModel([
          keep("Rang the bell.", { moves: [{ who: PLAYER, to: "tower" }] }),
          keep("Listened."),
        ]),
      },
    });
    expect((await (await game.start()).settled).ok).toBe(true);
    expect(judge.requests[0]!.questions.e0!.text).toBe(
      "Did this happen in story_of_this_turn (must happen at Tower (w#tower))? The player rings the bell",
    );
    // The records still had the player at the pier, where nobody rang anything.
    expect(game.view().values["w#rings"]).toBe(0);
    expect(game.view().place?.ref).toBe("w#tower");

    expect((await (await game.play([{ text: "I listen" }])).settled).ok).toBe(
      true,
    );
    expect(game.view().values).toMatchObject({
      "w#rings": 1,
      "w#heard-at-pier": false,
    });
    const statuses = (await store.read("arrival")).entries.flatMap(
      ({ event: e }) => (e.type === "trigger" ? [[e.trigger, e.status]] : []),
    );
    expect(statuses).toEqual([
      ["w#bell", "held"],
      ["w#bell", "fired"],
    ]);
  });

  it("never calls the judge when no event triggers are eligible or when catching up older stories", async () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s", { text: "Pier." }),
          makeState("w", "flag", { kind: "flag" }, false),
          makeTrigger("w", "e-when-false", {
            event: "Flag event",
            when: { state: "w#flag", test: { is: true } },
            do: [{ kind: "tell", text: "Flag." }],
          }),
          makeTrigger("w", "e-once", {
            event: "Once event",
            repeat: "once",
            do: [{ kind: "tell", text: "Once." }],
          }),
          makeTrigger("w", "e-held", {
            event: "Held event",
            do: [{ kind: "tell", text: "Held." }],
          }),
          makeTrigger("w", "e-end", {
            event: "End event",
            do: [{ kind: "end", text: "Done." }],
          }),
        ],
      },
    ]);

    // Seed state where every event trigger is ineligible: when false, once spent, held, and ending reached.
    const seed = foldLog([
      {
        seq: 1,
        turn: 1,
        event: {
          type: "trigger",
          trigger: "w#e-once",
          status: "fired",
          basis: { by: "host" },
        },
      },
      {
        seq: 2,
        turn: 1,
        event: { type: "trigger", trigger: "w#e-held", status: "held" },
      },
      {
        seq: 3,
        turn: 1,
        event: {
          type: "end",
          by: { kind: "trigger", ref: "w#other" },
          text: "Ended.",
        },
      },
    ]);
    const judgeUnused = scriptedDecisionModel([]);
    const draft = new Draft(library, seed, 2);
    const res = await runJudgeForStory({
      turnDraft: draft,
      story: { turn: 2, actions: [], text: "Quiet.", choices: [] },
      model: judgeUnused,
      random: () => 0.5,
      budget: createCallBudget(5),
      signal: new AbortController().signal,
    });
    expect(res.ok).toBe(true);
    expect(judgeUnused.requests).toHaveLength(0);

    // Also zero calls in a world without any event triggers, and zero judge calls for catch-up stories.
    const catchLib = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeTrigger("w", "ev", {
            event: "Something happens",
            repeat: "once",
            do: [{ kind: "tell", text: "Happened." }],
          }),
        ],
      },
    ]);
    const judgeCalls: string[] = [];
    const judgeCatch: DecisionModel = {
      async decide(req) {
        judgeCalls.push(req.state.story_of_this_turn!);
        return { answers: { e0: { kind: "boolean", probability: 0.1 } } };
      },
    };
    const catchGame = await openGame({
      id: "catch-no-rejudge",
      ...catchLib,
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "Turn 1 story.",
          { toolCalls: [{ name: "settle", input: {} }] },
          "Turn 2 story.",
        ]),
        keeper: scriptedModel([
          // Turn 1 keeper fails twice -> Turn 1 is caught up during Turn 2 settle!
          () => {
            throw new Error("k1 fail 1");
          },
          () => {
            throw new Error("k1 fail 2");
          },
          keep("Turn 1 caught up."),
          keep("Turn 2 kept."),
        ]),
        judge: judgeCatch,
      },
    });
    await (
      await catchGame.start()
    ).settled;
    await (
      await catchGame.play([{ text: "Next" }])
    ).settled;
    // Turn 1 was judged on T1 try 1 & T1 lastTry (before T2); during T2 settle ONLY Turn 2 story was judged (not T1 catch-up)!
    expect(judgeCalls).toEqual([
      "Turn 1 story.",
      "Turn 1 story.",
      "Turn 2 story.",
    ]);
  });

  it("handles LLM yes/no/unsure/omitted, out-of-range paragraphs, bad cases, unreadable input retry, and strict prompt isolation", async () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "hp", { kind: "number" }, 99, {
            name: "SECRET_HP_VALUE_99",
          }),
          makeTrigger("w", "e1-yes", {
            event: "Event one happens",
            do: [{ kind: "tell", text: "One." }],
          }),
          makeTrigger("w", "e2-no", {
            event: "Event two happens",
            do: [{ kind: "tell", text: "Two." }],
          }),
          makeTrigger("w", "e3-unsure", {
            event: "Event three happens",
            do: [{ kind: "tell", text: "Three." }],
          }),
          makeTrigger("w", "e4-bad-para", {
            event: "Event four bad paragraph",
            do: [{ kind: "tell", text: "Four." }],
          }),
          makeTrigger("w", "e5-bad-case", {
            event: "Event five bad case",
            outcomes: [
              { if: "kindly", do: [{ kind: "tell", text: "Kind." }] },
              { if: "harshly", do: [{ kind: "tell", text: "Harsh." }] },
            ],
          }),
          makeTrigger("w", "e6-omitted", {
            event: "Event six omitted",
            do: [{ kind: "tell", text: "Six." }],
          }),
        ],
      },
    ]);

    const prevState = foldLog([
      {
        seq: 1,
        turn: 1,
        event: {
          type: "change",
          by: { kind: "host" },
          change: {
            state: "w#hp",
            path: [],
            before: 99,
            after: 42,
            why: "RECORDED_CHANGE_MARKER",
          },
        },
      },
      {
        seq: 2,
        turn: 1,
        event: {
          type: "story",
          actions: [{ text: "Earlier action" }],
          text: "Earlier story.",
          choices: [],
        },
      },
      {
        seq: 3,
        turn: 1,
        event: { type: "kept", turn: 1, summary: "Turn 1 summary marker." },
      },
    ]);

    expect(splitParagraphs("Para one.\n\nPara two.")).toEqual([
      "Para one.",
      "Para two.",
    ]);
    expect(splitParagraphs("Line one.\nLine two.")).toEqual([
      "Line one.",
      "Line two.",
    ]);

    // First attempt sends unreadable `verdicts` string -> retried once -> second attempt succeeds!
    const llm = scriptedModel([
      { toolCalls: [{ name: "verdict", input: { verdicts: "not a list" } }] },
      verdictCall([
        { event: 1, answer: "yes", paragraph: 2 },
        { event: 2, answer: "no" },
        { event: 3, answer: "unsure" },
        { event: 4, answer: "yes", paragraph: 5 }, // out of range (only 2 paragraphs!)
        { event: 5, answer: "yes", paragraph: 1, case: 9 }, // invalid case!
        // event 6 omitted -> unsure!
      ]),
    ]);
    const draft = new Draft(library, prevState, 2);
    const res = await runJudgeForStory({
      turnDraft: draft,
      story: {
        turn: 2,
        actions: [{ text: "I try to ring the bell." }],
        text: "First paragraph.\n\nSecond paragraph proves event one.",
        choices: [],
      },
      model: llm,
      random: () => 0.5,
      budget: createCallBudget(5),
      signal: new AbortController().signal,
    });

    expect(res.ok).toBe(true);
    expect(llm.requests).toHaveLength(2);
    expect(llm.requests[0]!.toolChoice).toEqual({ tool: "verdict" });
    expect(llm.requests[1]!.toolChoice).toEqual({ tool: "verdict" });

    // Prompt contains earlier summary, player words, numbered story & events,
    // and contains ZERO state values or recorded changes!
    const sys = llm.requests[0]!.messages[0]!.text;
    const usr = llm.requests[0]!.messages[1]!.text;
    expect(sys).toContain("plan, intention, wish");
    expect(sys).toContain("metaphor");
    expect(sys).toContain("only intent, never proof");
    expect(usr).toContain("Turn 1: Turn 1 summary marker.");
    expect(usr).toContain("I try to ring the bell.");
    expect(usr).toContain("[1] First paragraph.");
    expect(usr).toContain("[2] Second paragraph proves event one.");
    expect(usr).not.toContain("SECRET_HP_VALUE_99");
    expect(usr).not.toContain("RECORDED_CHANGE_MARKER");
    expect(usr).not.toContain("42");

    const triggerEvents = draft.events.filter((e) => e.type === "trigger");
    expect(triggerEvents).toEqual([
      {
        type: "trigger",
        trigger: "w#e3-unsure",
        status: "unsure",
        basis: { by: "judge" },
      },
      {
        type: "trigger",
        trigger: "w#e4-bad-para",
        status: "unsure",
        basis: { by: "judge" },
      },
      {
        type: "trigger",
        trigger: "w#e5-bad-case",
        status: "unsure",
        basis: { by: "judge" },
      },
      {
        type: "trigger",
        trigger: "w#e6-omitted",
        status: "unsure",
        basis: { by: "judge" },
      },
      {
        type: "trigger",
        trigger: "w#e1-yes",
        status: "fired",
        basis: { by: "judge", paragraph: 2 },
      },
    ]);
    // e2-no logged nothing!
    expect(triggerEvents.some((e) => e.trigger === "w#e2-no")).toBe(false);

    // Unreadable twice -> fails cleanly after 2 attempts!
    const badLlm = scriptedModel([
      { toolCalls: [{ name: "verdict", input: "{broken" }] },
      { toolCalls: [{ name: "verdict", input: { verdicts: "still broken" } }] },
    ]);
    const badDraft = new Draft(library, prevState, 2);
    const badRes = await runJudgeForStory({
      turnDraft: badDraft,
      story: { turn: 2, actions: [], text: "Story.", choices: [] },
      model: badLlm,
      random: () => 0.5,
      budget: createCallBudget(5),
      signal: new AbortController().signal,
    });
    expect(badRes.ok).toBe(false);
    expect(badLlm.requests).toHaveLength(2);
    expect(badDraft.problems).toContainEqual(
      expect.objectContaining({ level: "error" }),
    );
  });

  it("handles DecisionModel thresholds, missing/refused answers, cases agreement/disagreement, and state isolation", async () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "secret-val", { kind: "number" }, 777),
          makeTrigger("w", "a-yes", {
            event: "Alpha happens",
            do: [{ kind: "tell", text: "Alpha." }],
          }),
          makeTrigger("w", "b-mid-unsure", {
            event: "Beta is borderline",
            do: [{ kind: "tell", text: "Beta." }],
          }),
          makeTrigger("w", "c-low-no", {
            event: "Gamma does not happen",
            do: [{ kind: "tell", text: "Gamma." }],
          }),
          makeTrigger("w", "d-missing", {
            event: "Delta is refused",
            do: [{ kind: "tell", text: "Delta." }],
          }),
          makeTrigger("w", "e-cases-ok", {
            event: "Epsilon choice agrees",
            outcomes: [
              { if: "softly", do: [{ kind: "tell", text: "Soft." }] },
              { if: "loudly", do: [{ kind: "tell", text: "Loud." }] },
            ],
          }),
          makeTrigger("w", "f-cases-disagree-yes", {
            event: "Zeta choice says case 1 but bool is low",
            outcomes: [
              { if: "left", do: [{ kind: "tell", text: "Left." }] },
              { if: "right", do: [{ kind: "tell", text: "Right." }] },
            ],
          }),
          makeTrigger("w", "g-cases-disagree-none", {
            event: "Eta choice says none but bool is high",
            outcomes: [
              { if: "north", do: [{ kind: "tell", text: "North." }] },
              { if: "south", do: [{ kind: "tell", text: "South." }] },
            ],
          }),
          makeTrigger("w", "h-cases-no", {
            event: "Theta choice and bools all say no",
            outcomes: [
              { if: "east", do: [{ kind: "tell", text: "East." }] },
              { if: "west", do: [{ kind: "tell", text: "West." }] },
            ],
          }),
        ],
      },
    ]);

    const dm = scriptedDecisionModel(
      [
        {
          answers: {
            e0: { kind: "boolean", probability: 0.76 }, // >= custom 0.75 -> yes
            e1: { kind: "boolean", probability: 0.65 }, // 0.5..0.75 -> unsure
            e2: { kind: "boolean", probability: 0.49 }, // < 0.5 -> no
            // e3 missing -> unsure
            e4_c0: { kind: "boolean", probability: 0.1 },
            e4_c1: { kind: "boolean", probability: 0.91 },
            e4_pick: { kind: "choice", choice: "case_2" }, // agrees -> case 2!
            e5_c0: { kind: "boolean", probability: 0.3 },
            e5_c1: { kind: "boolean", probability: 0.1 },
            e5_pick: { kind: "choice", choice: "case_1" }, // disagrees -> unsure!
            e6_c0: { kind: "boolean", probability: 0.95 },
            e6_c1: { kind: "boolean", probability: 0.05 },
            e6_pick: { kind: "choice", choice: "none" }, // disagrees -> unsure!
            e7_c0: { kind: "boolean", probability: 0.2 },
            e7_c1: { kind: "boolean", probability: 0.1 },
            e7_pick: { kind: "choice", choice: "none" }, // agrees -> no!
          },
        },
      ],
      0.75,
    );

    const draft = new Draft(library, foldLog([]), 1);
    const res = await runJudgeForStory({
      turnDraft: draft,
      story: {
        turn: 1,
        actions: [{ text: "Speak loudly." }],
        text: "You shout across the dock.",
        choices: [],
      },
      model: dm,
      random: () => 0.5,
      budget: createCallBudget(5),
      signal: new AbortController().signal,
    });
    expect(res.ok).toBe(true);

    // State contains ONLY earlier, player_words, story_of_this_turn (no state values!).
    const req = dm.requests[0]!;
    expect(req.state).toEqual({
      earlier: "(the game begins)",
      player_words: "Speak loudly.",
      story_of_this_turn: "You shout across the dock.",
    });
    expect(JSON.stringify(req)).not.toContain("777");
    expect(req.questions.e0).toEqual({
      kind: "boolean",
      text: "Did this happen in story_of_this_turn? Alpha happens",
    });
    expect(req.questions.e4_pick).toMatchObject({
      kind: "choice",
      options: {
        none: "It did not happen in story_of_this_turn",
        case_1: "softly",
        case_2: "loudly",
      },
    });

    const trigEvents = draft.events.filter((e) => e.type === "trigger");
    expect(trigEvents).toEqual([
      {
        type: "trigger",
        trigger: "w#b-mid-unsure",
        status: "unsure",
        basis: { by: "judge", probability: 0.65 },
      },
      {
        type: "trigger",
        trigger: "w#d-missing",
        status: "unsure",
        basis: { by: "judge" },
      },
      {
        type: "trigger",
        trigger: "w#f-cases-disagree-yes",
        status: "unsure",
        basis: { by: "judge", probability: 0.3 },
      },
      {
        type: "trigger",
        trigger: "w#g-cases-disagree-none",
        status: "unsure",
        basis: { by: "judge", probability: 0.95 },
      },
      {
        type: "trigger",
        trigger: "w#a-yes",
        status: "fired",
        basis: { by: "judge", probability: 0.76 },
      },
      {
        type: "trigger",
        trigger: "w#e-cases-ok",
        status: "fired",
        outcome: 1,
        basis: { by: "judge", probability: 0.91 },
      },
    ]);
    // Only Alpha and Loud fired; neither disagreeing case nor no-events executed!
    expect(
      draft.events.filter((e) => e.type === "tell").map((e) => e.text),
    ).toEqual(["Alpha.", "Loud."]);
  });

  it("runs give verdicts before non-give verdicts and holds non-give verdicts whenever any give verdict is refused", () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeChar("w", "mara"),
          makeThing("w", "lamp", { stock: { "w#mara": 1 } }), // player has 0 lamps -> shortage!
          makeState("w", "quest-done", { kind: "flag" }, false),
          makeTrigger("w", "a-quest", {
            event: "Quest finishes",
            do: [{ kind: "set", state: "w#quest-done", value: true }],
          }),
          makeTrigger("w", "z-handover", {
            event: "Player hands lamp to Mara",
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
        ],
      },
    ]);

    const draft = new Draft(library, foldLog([]), 1);
    applyJudgeVerdicts(
      [
        {
          trigger: library.items.get("w#a-quest") as TriggerItem,
          kind: "yes",
          outcome: 0,
          basis: { by: "judge", paragraph: 1 },
        },
        {
          trigger: library.items.get("w#z-handover") as TriggerItem,
          kind: "yes",
          outcome: 0,
          basis: { by: "judge", paragraph: 1 },
        },
      ],
      draft,
      () => 0.5,
    );

    // Even though `a-quest` sorts before `z-handover`, `z-handover` ran first, was refused,
    // and therefore `a-quest` was turned into `held` instead of completing!
    expect(draft.value({ kind: "host" }, "w#quest-done")).toBe(false);
    expect(draft.triggerStatus("w#z-handover").handled).toEqual({
      turn: 1,
      status: "refused",
    });
    expect(draft.triggerStatus("w#a-quest").held).toEqual({
      turn: 1,
      basis: { by: "judge", paragraph: 1 },
    });
  });

  it("holds spoiling verdicts (reveal, end, secret thing) for host confirm/deny next turn and hides secret events from keeper and player", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier", { name: "Pier" }),
          makeChar("w", "mara", { name: "Mara", at: "pier" }),
          makeNote("w", "truth", {
            name: "Cracked Lens",
            secret: true,
            text: "SECRET_LENS_TEXT",
          }),
          makeThing("w", "hidden-map", {
            name: "Hidden Map",
            secret: true,
            stock: { "w#mara": 1 },
          }),
          makeTrigger("w", "a-secret-reveal", {
            event: "SECRET_EVENT_SENTENCE",
            secret: true,
            do: [{ kind: "reveal", item: "w#truth" }],
          }),
          makeTrigger("w", "b-ending", {
            event: "The ferry reaches the far shore",
            do: [{ kind: "end", text: "Safe landing." }],
          }),
          makeTrigger("w", "c-secret-gift", {
            event: "Mara slips a map into your pocket",
            do: [
              {
                kind: "give",
                thing: "w#hidden-map",
                from: "w#mara",
                to: PLAYER,
                count: 1,
              },
            ],
          }),
        ],
      },
    ]);

    const store = memoryStore();
    const host = scriptedModel([
      "Turn 1 story where all three seem to happen.",
      // Turn 2: confirm a-secret-reveal and c-secret-gift, DENY b-ending!
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              held: [
                { event: "a-secret-reveal", happened: true },
                { event: "b-ending", happened: false },
                { event: "c-secret-gift", happened: true },
              ],
            },
          },
        ],
      },
      "Turn 2 story confirms the lens and map, and you are still at sea.",
    ]);
    const keeper = scriptedModel([keep("Turn 1."), keep("Turn 2.")]);
    const judge = scriptedDecisionModel([
      {
        answers: {
          e0: { kind: "boolean", probability: 0.96 },
          e1: { kind: "boolean", probability: 0.88 },
          e2: { kind: "boolean", probability: 0.91 },
        },
      },
      // Turn 2: b-ending was denied (dropped from T1 held), so it is eligible again; judge says no.
      {
        answers: {
          e0: { kind: "boolean", probability: 0.1 },
          e1: { kind: "boolean", probability: 0.1 },
        },
      },
    ]);

    const game = await openGame({
      id: "spoil-hold",
      ...library,
      store,
      models: { host, keeper, judge },
    });

    await (
      await game.start()
    ).settled;
    // After Turn 1: NOTHING spoiled in view, and keeper NEVER saw the secret event or secret items!
    expect(game.view().revealed).toEqual([]);
    expect(game.view().ending).toBeUndefined();
    expect(game.view().things).toEqual([]);
    const k1Dump = JSON.stringify(keeper.requests[0]!.messages);
    expect(k1Dump).not.toContain("SECRET_EVENT_SENTENCE");
    expect(k1Dump).not.toContain("SECRET_LENS_TEXT");
    expect(k1Dump).not.toContain("Hidden Map");

    // Turn 2: host confirms reveal + secret gift and denies ending!
    await (
      await game.play([{ text: "Check pocket" }])
    ).settled;
    expect(game.view().revealed.map((i) => i.ref)).toEqual(["w#truth"]);
    expect(game.view().things.map((t) => t.thing.ref)).toEqual([
      "w#hidden-map",
    ]);
    expect(game.view().ending).toBeUndefined();

    // Confirmed held events preserve judge basis; denied held event logs host dropped!
    const entries = (await store.read("spoil-hold")).entries;
    expect(
      entries.some(
        (e) =>
          e.turn === 2 &&
          e.event.type === "trigger" &&
          e.event.trigger === "w#a-secret-reveal" &&
          e.event.status === "fired" &&
          e.event.basis?.by === "judge" &&
          e.event.basis.probability === 0.96,
      ),
    ).toBe(true);
    expect(
      entries.some(
        (e) =>
          e.turn === 2 &&
          e.event.type === "trigger" &&
          e.event.trigger === "w#b-ending" &&
          e.event.status === "dropped" &&
          e.event.basis?.by === "host",
      ),
    ).toBe(true);
  });

  it("retries atomically on judge failure or keeper-after-judge failure leaving an identical log, continues without judge on lastTry, and gives judge and keeper separate timeouts", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeState("w", "count", { kind: "number" }, 0),
          makeTrigger("w", "ev", {
            event: "Bell tolls",
            do: [
              { kind: "add", state: "w#count", value: 1 },
              { kind: "tell", text: "Tolled." },
            ],
          }),
        ],
      },
    ]);

    const runScenario = async (
      mode: "clean" | "judge-fail-once" | "keeper-fail-once",
    ) => {
      const store = memoryStore();
      let jFails = mode === "judge-fail-once" ? 1 : 0;
      let kFails = mode === "keeper-fail-once" ? 1 : 0;
      let judgeCalls = 0;

      const game = await openGame({
        id: mode,
        ...library,
        store,
        models: {
          host: scriptedModel([
            "Turn 1 bell tolls.",
            { toolCalls: [{ name: "settle", input: {} }] },
            "Turn 2 quiet.",
          ]),
          keeper: scriptedModel([
            ...(kFails > 0
              ? [
                  () => {
                    throw new Error("keeper down");
                  },
                ]
              : []),
            keep("T1."),
            keep("T2."),
          ]),
          judge: {
            async decide(req) {
              judgeCalls++;
              if (jFails-- > 0) throw new Error("judge down");
              const p = req.state.story_of_this_turn?.includes("Turn 1")
                ? 0.95
                : 0.05;
              return { answers: { e0: { kind: "boolean", probability: p } } };
            },
          },
        },
      });

      const t1 = await game.start();
      const s1 = await t1.settled;
      if (mode === "clean") {
        expect(s1.ok).toBe(true);
      } else {
        expect(s1.ok).toBe(false);
        // Nothing from settle (including judge results!) was written on failed try 1!
        const mid = (await store.read(mode)).entries;
        expect(
          mid.every(
            (e) => e.event.type === "packages" || e.event.type === "story",
          ),
        ).toBe(true);
      }

      const t2 = await game.play([{ text: "Next" }]);
      expect((await t2.settled).ok).toBe(true);
      return { entries: (await store.read(mode)).entries, judgeCalls };
    };

    const clean = await runScenario("clean");
    const afterJudgeFail = await runScenario("judge-fail-once");
    const afterKeeperFail = await runScenario("keeper-fail-once");

    // Exact same log as never failing!
    expect(afterJudgeFail.entries).toEqual(clean.entries);
    expect(afterKeeperFail.entries).toEqual(clean.entries);
    // When keeper failed on try 1, judge was discarded and re-ran cleanly on retry (2 calls for T1; T2 skips prev-turn late-fired event)!
    expect(afterKeeperFail.judgeCalls).toBe(2);

    // Judge fails on BOTH try 1 and lastTry -> game still settles without judge and event remains available on T2!
    const lastTryStore = memoryStore();
    let failCount = 2;
    const lastTryGame = await openGame({
      id: "judge-last-try",
      ...library,
      store: lastTryStore,
      models: {
        host: scriptedModel([
          "Turn 1 story.",
          { toolCalls: [{ name: "settle", input: {} }] },
          "Turn 2 story.",
        ]),
        keeper: scriptedModel([
          keep("T1 kept without judge."),
          keep("T2 kept."),
        ]),
        judge: {
          async decide() {
            if (failCount-- > 0) throw new Error("judge offline");
            return { answers: { e0: { kind: "boolean", probability: 0.92 } } };
          },
        },
      },
    });
    expect((await (await lastTryGame.start()).settled).ok).toBe(false);
    const t2Res = await (await lastTryGame.play([{ text: "Next" }])).settled;
    expect(t2Res.ok).toBe(true);
    expect(
      t2Res.problems.some((p) => p.message.includes("judge offline")),
    ).toBe(true);
    expect(lastTryGame.view().values["w#count"]).toBe(1);

    // Separate timeouts: judge takes 40 ms + keeper takes 40 ms = 80 ms > settleMs (60 ms), yet BOTH succeed!
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const timeoutGame = await openGame({
      id: "separate-timeouts",
      ...library,
      store: memoryStore(),
      limits: { settleMs: 60 },
      models: {
        host: scriptedModel(["Bell tolls."]),
        keeper: scriptedModel([
          async () => {
            await sleep(40);
            return keep("Kept after slow judge.");
          },
        ]),
        judge: {
          async decide() {
            await sleep(40);
            return { answers: { e0: { kind: "boolean", probability: 0.95 } } };
          },
        },
      },
    });
    const slowRes = await (await timeoutGame.start()).settled;
    expect(slowRes.ok).toBe(true);
    expect(timeoutGame.view().values["w#count"]).toBe(1);
  });

  it("prevents re-recording previous-turn late trigger transfers across keeper, host, and judge without blocking unrelated transfers or state changes", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier", { name: "Pier" }),
          makeChar("w", "mara", { name: "Mara", at: "pier" }),
          makeThing("w", "lamp", { name: "Lamp", stock: { [PLAYER]: 4 } }),
          makeThing("w", "key", { name: "Key", stock: { "w#mara": 4 } }),
          makeThing("w", "ration", { name: "Ration", stock: { [PLAYER]: 4 } }),
          makeState("w", "fatigue", { kind: "number" }, 0),
          makeState("w", "hidden-clock", { kind: "number" }, 0, {
            secret: true,
          }),
          makeTrigger("w", "swap-once", {
            event: "Player trades a lamp to Mara for a key",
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
          makeTrigger("w", "eat-ration", {
            repeat: "every-turn",
            do: [
              {
                kind: "give",
                thing: "w#ration",
                from: PLAYER,
                to: "none",
                count: 1,
              },
              { kind: "add", state: "w#fatigue", value: 1 },
              { kind: "add", state: "w#hidden-clock", value: 1 },
            ],
          }),
        ],
      },
    ]);

    // Case 1: repeat: once swap + every-turn ration consumption & state change.
    const host1 = scriptedModel([
      "You hand Mara a lamp and take her key.",
      // Turn 2: host tries to give lamp to Mara again (even though swap-once is spent!) -> refused!
      {
        toolCalls: [
          {
            name: "give",
            input: {
              gives: [{ thing: "lamp", from: "player", to: "mara", count: 1 }],
              why: "narrating must happen",
            },
          },
        ],
      },
      "Mara pockets the lamp and hands over the key; you also share a ration with her and grow tired.",
    ]);
    const keeper1 = scriptedModel([
      keep("Traded lamp for key."),
      // Turn 2 keeper sends unrelated exchanges in separate record calls:
      // re-recording exact (lamp, player->mara) [refused],
      // giving ration to Mara (player->mara != player->none) [allowed!],
      // and adding fatigue (late state changes are listed, not blocked!) [allowed!].
      {
        toolCalls: [
          {
            name: "record",
            input: {
              summary: "Narrated swap and shared ration.",
              changes: [
                { state: "fatigue", add: 1, why: "long walk" },
                { set: 1, why: "no state named, so worth a correction" },
              ],
              gives: [
                {
                  thing: "lamp",
                  from: "player",
                  to: "mara",
                  count: 1,
                  why: "dup",
                },
              ],
            },
          },
          {
            name: "record",
            input: {
              summary: "Narrated swap and shared ration.",
              gives: [
                {
                  thing: "ration",
                  from: "player",
                  to: "mara",
                  count: 1,
                  why: "shared",
                },
              ],
            },
          },
        ],
      },
      keep("Narrated swap and shared ration."),
    ]);
    const judge1 = scriptedDecisionModel([
      { answers: { e0: { kind: "boolean", probability: 0.95 } } },
    ]);

    const game1 = await openGame({
      id: "late-once",
      ...library,
      store: memoryStore(),
      models: { host: host1, keeper: keeper1, judge: judge1 },
    });

    await (
      await game1.start()
    ).settled;
    // After Turn 1: 3 lamps, 1 key, 3 rations (1 eaten), fatigue 1.
    expect(game1.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#key", 1],
      ["w#lamp", 3],
      ["w#ration", 3],
    ]);
    expect(game1.view().values["w#fatigue"]).toBe(1);

    await (
      await game1.play([{ text: "Wait and share food" }])
    ).settled;
    // Host give was refused with the prev-turn-late-fired message!
    const hostGiveToolReply = host1.requests[2]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(hostGiveToolReply).toContain(
      "already took effect after the previous story",
    );
    // Keeper saw Turn 1's late gives and public state change, NEVER the secret state!
    const k2Prompt = keeper1.requests[1]!.messages.at(-1)!.text;
    expect(k2Prompt).toContain("Turn 1: w#fatigue 0 -> 1");
    expect(k2Prompt).toContain("Turn 1: give w#lamp x1 (player -> w#mara)");
    expect(k2Prompt).toContain("Turn 1: give w#ration x1 (player -> none)");
    expect(k2Prompt).not.toContain("hidden-clock");
    // Exact (lamp, player->mara) was refused; (ration, player->mara) and fatigue +1 succeeded!
    const k2Correction = keeper1.requests[2]!.messages.filter(
      (m) => m.role === "tool",
    )
      .map((m) => m.text)
      .join("\n");
    expect(k2Correction).toContain(
      "w#lamp: already recorded after the previous story",
    );
    // After Turn 2 (including Turn 2's every-turn eat-ration): 3 lamps, 1 key, 1 ration (3 - 1 to Mara - 1 eaten), fatigue 3 (1 + 1 keeper + 1 every-turn).
    expect(game1.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#key", 1],
      ["w#lamp", 3],
      ["w#ration", 1],
    ]);
    expect(game1.view().values["w#fatigue"]).toBe(3);
    judge1.assertDone();
    keeper1.assertDone();

    // Case 2: repeatable swap late-fired on Turn 1 -> Turn 2 judge does not re-ask,
    // while host apart: true still works and explicit host settle can still fire a genuine 2nd swap!
    const repeatLib = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier", { name: "Pier" }),
          makeChar("w", "mara", { name: "Mara", at: "pier" }),
          makeThing("w", "lamp", { name: "Lamp", stock: { [PLAYER]: 4 } }),
          makeThing("w", "key", { name: "Key", stock: { "w#mara": 4 } }),
          makeTrigger("w", "swap", {
            event: "Player trades a lamp to Mara for a key",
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
        ],
      },
    ]);

    const judgeRep = scriptedDecisionModel([
      { answers: { e0: { kind: "boolean", probability: 0.95 } } },
    ]);
    const gameRep = await openGame({
      id: "late-repeat",
      ...repeatLib,
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "Turn 1 swap.",
          { toolCalls: [{ name: "settle", input: {} }] },
          "Turn 2 narrates the swap.",
          // Turn 3: host explicitly settles a genuine 2nd swap (now Turn 3 is 2 turns after Turn 1, and host can report it anytime).
          {
            toolCalls: [
              { name: "settle", input: { events: [{ event: "swap" }] } },
            ],
          },
          "Turn 3 swaps a second lamp.",
        ]),
        keeper: scriptedModel([keep("T1."), keep("T2."), keep("T3.")]),
        judge: judgeRep,
      },
    });
    await (
      await gameRep.start()
    ).settled;
    await (
      await gameRep.play([{ text: "Wait" }])
    ).settled;
    // Turn 2 did NOT double-fire swap! Still 3 lamps, 1 key!
    expect(gameRep.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#key", 1],
      ["w#lamp", 3],
    ]);
    judgeRep.assertDone();

    // And host can explicitly settle a second swap on Turn 2 itself when it genuinely happens again!
    const gameRep2 = await openGame({
      id: "late-repeat-settle-t2",
      ...repeatLib,
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "Turn 1 swap.",
          {
            toolCalls: [
              { name: "settle", input: { events: [{ event: "swap" }] } },
            ],
          },
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    { thing: "lamp", from: "player", to: "mara", count: 1 },
                  ],
                  why: "extra gift",
                  apart: true,
                },
              },
            ],
          },
          "Turn 2 separate gift plus second swap.",
        ]),
        keeper: scriptedModel([keep("T1."), keep("T2.")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.95 } } },
        ]),
      },
    });
    await (
      await gameRep2.start()
    ).settled;
    await (
      await gameRep2.play([{ text: "Trade again and gift another" }])
    ).settled;
    // 4 - 1 (T1) - 1 (apart gift) - 1 (T2 settle swap) = 1 lamp; 2 keys!
    expect(gameRep2.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#key", 2],
      ["w#lamp", 1],
    ]);
  });

  it("prevents split handovers when conditions change mid-turn across host, judge, and keeper", async () => {
    const xIs = (is: number): Condition => ({ state: "w#x", test: { is } });
    const makeSwapLib = (when: Condition) =>
      makeTestPackages([
        {
          id: "w",
          start: "pier",
          items: [
            makePlace("w", "pier", { name: "Pier" }),
            makePlace("w", "cabin", { name: "Cabin" }),
            makeChar("w", "mara", { name: "Mara", at: "pier" }),
            makeThing("w", "lamp", { name: "Lamp", stock: { [PLAYER]: 4 } }),
            makeThing("w", "key", { name: "Key", stock: { "w#mara": 1 } }),
            makeState("w", "x", { kind: "number" }, 0),
            makeTrigger("w", "swap", {
              event: "Player trades a lamp to Mara for a key",
              when,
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
          ],
        },
      ]);

    // 2A: swap requires x=1 (starts x=0). Host gives lamp first, then sets x=1;
    // the lone give is sent back although swap cannot happen yet, so the judge's yes hands over both!
    const storeA = memoryStore();
    const gameA = await openGame({
      id: "split-host-first",
      ...makeSwapLib(xIs(1)),
      store: storeA,
      models: {
        host: scriptedModel([
          {
            toolCalls: [
              {
                name: "give",
                input: {
                  gives: [
                    { thing: "lamp", from: "player", to: "mara", count: 1 },
                  ],
                  why: "handed over",
                },
              },
            ],
          },
          {
            toolCalls: [
              {
                name: "change",
                input: { changes: [{ state: "x", set: 1, why: "unlock" }] },
              },
            ],
          },
          "You hand Mara a lamp and she gives you her key.",
        ]),
        keeper: scriptedModel([keep("Swapped lamp for key.")]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.96 } } },
        ]),
      },
    });
    const settledA = await (await gameA.start()).settled;
    expect(settledA.ok).toBe(true);
    expect(gameA.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#key", 1],
      ["w#lamp", 3],
    ]);
    const swapGives = (await storeA.read("split-host-first")).entries
      .map((e) => e.event)
      .filter((e) => e.type === "give" && e.by.kind === "trigger");
    expect(swapGives).toEqual([
      expect.objectContaining({
        gives: [
          { thing: "w#lamp", from: PLAYER, to: "w#mara", count: 1 },
          { thing: "w#key", from: "w#mara", to: PLAYER, count: 1 },
        ],
      }),
    ]);

    // 2B: Two judge yes verdicts in one turn: earlier-ref `a-drop` chains a condition
    // trigger setting x=1, invalidating `b-swap`'s `when: x == 0` -> `b-swap` STILL runs!
    const libB = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier", { name: "Pier" }),
          makeChar("w", "mara", { name: "Mara", at: "pier" }),
          makeThing("w", "lamp", { name: "Lamp", stock: { [PLAYER]: 4 } }),
          makeThing("w", "key", { name: "Key", stock: { "w#mara": 1 } }),
          makeState("w", "x", { kind: "number" }, 0),
          makeTrigger("w", "a-drop", {
            event: "Player leaves a lamp at the pier",
            do: [
              {
                kind: "give",
                thing: "w#lamp",
                from: PLAYER,
                to: "w#pier",
                count: 1,
              },
            ],
          }),
          makeTrigger("w", "a-mark", {
            when: {
              has: { who: "w#pier", thing: "w#lamp", min: 1 },
            },
            do: [{ kind: "set", state: "w#x", value: 1 }],
          }),
          makeTrigger("w", "b-swap", {
            event: "Player trades a lamp to Mara for a key",
            when: { state: "w#x", test: { is: 0 } },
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
        ],
      },
    ]);
    const gameB = await openGame({
      id: "judge-no-when-recheck",
      ...libB,
      store: memoryStore(),
      models: {
        host: scriptedModel([
          "You leave one lamp on the pier and trade another to Mara for her key.",
        ]),
        keeper: scriptedModel([keep("Left a lamp and traded another.")]),
        judge: scriptedDecisionModel([
          {
            answers: {
              e0: { kind: "boolean", probability: 0.95 },
              e1: { kind: "boolean", probability: 0.95 },
            },
          },
        ]),
      },
    });
    expect((await (await gameB.start()).settled).ok).toBe(true);
    expect(gameB.view().values["w#x"]).toBe(1);
    // Both a-drop (1 lamp to pier) and b-swap (1 lamp to Mara, 1 key to player) ran!
    expect(gameB.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#key", 1],
      ["w#lamp", 2],
    ]);

    // 2C: swap requires x=0. Judge is unsure (0.65). Keeper sets x=1 AND gives lamp
    // in the same record call -> swap was eligible when keeper started, so lamp is deferred & held!
    const storeC = memoryStore();
    const gameC = await openGame({
      id: "keeper-initial-eligible",
      ...makeSwapLib(xIs(0)),
      store: storeC,
      models: {
        host: scriptedModel(["You hand Mara a lamp as the bell tolls."]),
        keeper: scriptedModel([
          keep("Handed lamp and x became 1.", {
            changes: [{ state: "x", set: 1, why: "bell" }],
            gives: [
              {
                thing: "lamp",
                from: "player",
                to: "mara",
                count: 1,
                why: "swap",
              },
            ],
          }),
        ]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.65 } } },
        ]),
      },
    });
    expect((await (await gameC.start()).settled).ok).toBe(true);
    expect(gameC.view().values["w#x"]).toBe(1);
    // Lamp was NOT deducted half-way (still 4 lamps, 0 keys) and w#swap is held!
    expect(gameC.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#lamp", 4],
    ]);
    const finalStateC = foldLog(
      (await storeC.read("keeper-initial-eligible")).entries,
    );
    expect(finalStateC.triggers.get("w#swap")?.held).toBeDefined();

    // 2D: a lamp given apart from the swap lets neither the next lamp nor the
    // lone key through: the host is asked about the whole swap next turn.
    const lamp = { thing: "lamp", from: "player", to: "mara", count: 1 };
    const giveLamp = (extra = {}) => ({
      toolCalls: [
        { name: "give", input: { gives: [lamp], why: "gift", ...extra } },
      ],
    });
    const storeD = memoryStore();
    const gameD = await openGame({
      id: "after-apart",
      ...makeSwapLib(xIs(1)),
      store: storeD,
      models: {
        host: scriptedModel([
          giveLamp({ apart: true }),
          giveLamp(),
          {
            toolCalls: [
              {
                name: "change",
                input: { changes: [{ state: "x", set: 1, why: "unlock" }] },
              },
            ],
          },
          "A lamp as a gift, then another one for the key.",
        ]),
        keeper: scriptedModel([
          keep("Got the key.", {
            gives: [
              {
                thing: "key",
                from: "mara",
                to: "player",
                count: 1,
                why: "swap",
              },
            ],
          }),
        ]),
        judge: scriptedDecisionModel([]),
      },
    });
    expect((await (await gameD.start()).settled).ok).toBe(true);
    expect(gameD.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#lamp", 3],
    ]);
    const finalStateD = foldLog((await storeD.read("after-apart")).entries);
    expect(finalStateD.triggers.get("w#swap")?.held).toBeDefined();

    // 2E: the judge is not sure, and the move that makes the swap possible comes in the same record as the lamp.
    const storeE = memoryStore();
    const gameE = await openGame({
      id: "keeper-move-first",
      ...makeSwapLib({ at: { who: PLAYER, place: "w#cabin" } }),
      store: storeE,
      models: {
        host: scriptedModel(["In the cabin you trade a lamp for the key."]),
        keeper: scriptedModel([
          keep("Traded in the cabin.", {
            gives: [{ ...lamp, why: "swap" }],
            moves: [{ who: "player", to: "cabin", why: "walked in" }],
          }),
        ]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0.65 } } },
        ]),
      },
    });
    expect((await (await gameE.start()).settled).ok).toBe(true);
    expect(gameE.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#lamp", 4],
    ]);
    const finalStateE = foldLog(
      (await storeE.read("keeper-move-first")).entries,
    );
    expect(finalStateE.triggers.get("w#swap")?.held).toBeDefined();

    // 2F: the same lamp given where the swap cannot happen is an ordinary gift.
    const gameF = await openGame({
      id: "gift-elsewhere",
      ...makeSwapLib({ at: { who: PLAYER, place: "w#cabin" } }),
      store: memoryStore(),
      models: {
        host: scriptedModel(["On the pier you hand Mara a lamp."]),
        keeper: scriptedModel([
          keep("Gave a lamp away.", { gives: [{ ...lamp, why: "gift" }] }),
        ]),
        judge: scriptedDecisionModel([
          { answers: { e0: { kind: "boolean", probability: 0 } } },
        ]),
      },
    });
    expect((await (await gameF.start()).settled).ok).toBe(true);
    expect(gameF.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#lamp", 3],
    ]);
  });

  it("refuses switching cases on a held event that already recorded an outcome, while allowing deny + re-report or picking a case for an undecided held event", async () => {
    const library = makeTestPackages([
      {
        id: "w",
        start: "pier",
        items: [
          makePlace("w", "pier", { name: "Pier" }),
          makeChar("w", "mara", { name: "Mara", at: "pier" }),
          makeThing("w", "lamp", { name: "Lamp", stock: { [PLAYER]: 4 } }),
          makeThing("w", "key", { name: "Key", stock: { "w#mara": 1 } }),
          makeThing("w", "secret-map", {
            name: "Secret Map",
            secret: true,
            stock: { "w#mara": 1 },
          }),
          makeTrigger("w", "deal", {
            event: "Player makes a deal with Mara",
            outcomes: [
              {
                if: "secret map",
                do: [
                  {
                    kind: "give",
                    thing: "w#secret-map",
                    from: "w#mara",
                    to: PLAYER,
                    count: 1,
                  },
                ],
              },
              {
                if: "lamp for key",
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
              },
            ],
          }),
        ],
      },
    ]);

    const store = memoryStore();
    const host = scriptedModel([
      "Turn 1 deal with Mara.",
      // Turn 2: try to confirm judge-held case 1 as case 2 -> REFUSED!
      {
        toolCalls: [
          {
            name: "settle",
            input: { held: [{ event: "deal", happened: true, case: 2 }] },
          },
        ],
      },
      // Then deny held case 1 and report case 2 under events -> executes case 2 with host basis!
      {
        toolCalls: [
          {
            name: "settle",
            input: {
              held: [{ event: "deal", happened: false }],
              events: [{ event: "deal", case: 2 }],
            },
          },
        ],
      },
      "Turn 2 completes the lamp-for-key swap.",
    ]);
    const game = await openGame({
      id: "held-case-lock",
      ...library,
      store,
      models: {
        host,
        keeper: scriptedModel([keep("T1."), keep("T2.")]),
        judge: scriptedDecisionModel([
          // Turn 1: judge picks case 1 (secret map -> spoils -> held with outcome: 0)
          {
            answers: {
              e0_c0: { kind: "boolean", probability: 0.95 },
              e0_c1: { kind: "boolean", probability: 0.1 },
              e0_pick: { kind: "choice", choice: "case_1" },
            },
          },
        ]),
      },
    });
    await (
      await game.start()
    ).settled;
    await (
      await game.play([{ text: "Trade instead" }])
    ).settled;

    const refusedTool = host.requests[2]!.messages.find(
      (m) => m.role === "tool",
    )!.text;
    expect(refusedTool).toContain("Refused held w#deal");
    expect(refusedTool).toContain(
      'deny it (happened: false) and report the other case under "events"',
    );

    // Case 2 fired with host basis (NOT judge basis!), secret map was not given.
    expect(game.view().things.map((t) => [t.thing.ref, t.count])).toEqual([
      ["w#key", 1],
      ["w#lamp", 3],
    ]);
    const fired = (await store.read("held-case-lock")).entries.find(
      (e) =>
        e.turn === 2 &&
        e.event.type === "trigger" &&
        e.event.trigger === "w#deal" &&
        e.event.status === "fired",
    );
    expect(fired?.event).toMatchObject({
      outcome: 1,
      basis: { by: "host" },
    });
  });

  it("merges multiple verdict calls in one reply, skips unreadable entries, validates probability bounds and exact option names, and cuts oneLine before escaping", async () => {
    const library = buildTestLibrary([
      {
        id: "w",
        start: "s",
        items: [
          makeNote("w", "s"),
          makeTrigger("w", "e1", {
            event: "First event",
            do: [{ kind: "tell", text: "One." }],
          }),
          makeTrigger("w", "e2", {
            event: "Second event",
            do: [{ kind: "tell", text: "Two." }],
          }),
          makeTrigger("w", "e3", {
            event: "Third multi-case event",
            outcomes: [
              { if: "left", do: [{ kind: "tell", text: "Left." }] },
              { if: "right", do: [{ kind: "tell", text: "Right." }] },
            ],
          }),
        ],
      },
    ]);

    // 1. Multiple verdict calls in ONE reply: conflicting answers for e1 (no + yes) -> unsure;
    // split answers across two calls preserve e2 = yes; unreadable entry `null` is skipped!
    const multiDraft = new Draft(library, foldLog([]), 1);
    const multiLlm = scriptedModel([
      {
        toolCalls: [
          {
            name: "verdict",
            input: {
              verdicts: [{ event: 1, answer: "no" }, null, "junk"],
            },
          },
          {
            name: "verdict",
            input: {
              verdicts: [
                { event: 1, answer: "yes", paragraph: 1 },
                { event: 2, answer: "yes", paragraph: 1 },
                { event: 3, answer: "no" },
              ],
            },
          },
        ],
      },
    ]);
    const multiRes = await runJudgeForStory({
      turnDraft: multiDraft,
      story: { turn: 1, actions: [], text: "Paragraph one.", choices: [] },
      model: multiLlm,
      random: () => 0.5,
      budget: createCallBudget(8),
      signal: new AbortController().signal,
    });
    expect(multiRes.ok).toBe(true);
    expect(multiLlm.requests).toHaveLength(1);
    expect(multiDraft.events.filter((e) => e.type === "trigger")).toEqual([
      {
        type: "trigger",
        trigger: "w#e1",
        status: "unsure",
        basis: { by: "judge" },
      },
      {
        type: "trigger",
        trigger: "w#e2",
        status: "fired",
        basis: { by: "judge", paragraph: 1 },
      },
    ]);

    // 2. Reply 1 with TWO completely unreadable verdict calls counts as 1 attempt, so reply 2 succeeds;
    // an array of only unreadable items (`[null, "bad"]`) asks for retry.
    const retryDraft = new Draft(library, foldLog([]), 1);
    const retryLlm = scriptedModel([
      {
        toolCalls: [
          { name: "verdict", input: { verdicts: [null, "bad"] } },
          { name: "verdict", input: { verdicts: [{ junk: true }] } },
        ],
      },
      verdictCall([
        { event: 1, answer: "yes", paragraph: 1 },
        { event: 2, answer: "no" },
        { event: 3, answer: "no" },
      ]),
    ]);
    const retryRes = await runJudgeForStory({
      turnDraft: retryDraft,
      story: { turn: 1, actions: [], text: "Paragraph one.", choices: [] },
      model: retryLlm,
      random: () => 0.5,
      budget: createCallBudget(8),
      signal: new AbortController().signal,
    });
    expect(retryRes.ok).toBe(true);
    expect(retryLlm.requests).toHaveLength(2);

    // 3. DecisionModel: out-of-range probabilities (1.1, -0.1) and non-exact option ("case_02") -> unsure!
    const boundsDraft = new Draft(library, foldLog([]), 1);
    const boundsDm = scriptedDecisionModel([
      {
        answers: {
          e0: { kind: "boolean", probability: 1.1 },
          e1: { kind: "boolean", probability: -0.1 },
          e2_c0: { kind: "boolean", probability: 0.05 },
          e2_c1: { kind: "boolean", probability: 0.99 },
          e2_pick: { kind: "choice", choice: "case_02" },
        },
      },
    ]);
    const boundsRes = await runJudgeForStory({
      turnDraft: boundsDraft,
      story: { turn: 1, actions: [], text: "Paragraph one.", choices: [] },
      model: boundsDm,
      random: () => 0.5,
      budget: createCallBudget(5),
      signal: new AbortController().signal,
    });
    expect(boundsRes.ok).toBe(true);
    expect(boundsDraft.events.filter((e) => e.type === "trigger")).toEqual([
      {
        type: "trigger",
        trigger: "w#e1",
        status: "unsure",
        basis: { by: "judge" },
      },
      {
        type: "trigger",
        trigger: "w#e2",
        status: "unsure",
        basis: { by: "judge" },
      },
      {
        type: "trigger",
        trigger: "w#e3",
        status: "unsure",
        basis: { by: "judge" },
      },
    ]);

    // 4. oneLine truncates raw text before neutralizing tags so 300-char events/forbids and 120-char cases stay distinct.
    const evA = `<X>${"天".repeat(296)}甲`;
    const evB = `<X>${"天".repeat(296)}乙`;
    expect(oneLine(evA, 300)).toBe(`&lt;X>${"天".repeat(296)}甲`);
    expect(oneLine(evB, 300)).toBe(`&lt;X>${"天".repeat(296)}乙`);
    expect(oneLine(evA, 300)).not.toBe(oneLine(evB, 300));

    const ifA = `<A>${"宫".repeat(116)}甲`;
    const ifB = `<A>${"宫".repeat(116)}乙`;
    expect(oneLine(ifA, 120)).toBe(`&lt;A>${"宫".repeat(116)}甲`);
    expect(oneLine(ifB, 120)).toBe(`&lt;A>${"宫".repeat(116)}乙`);

    const forbids = uniqueForbids([
      makeTrigger("w", "f1", {
        forbid: evA,
        when: { state: "w#x", test: { is: 0 } },
      }),
      makeTrigger("w", "f2", {
        forbid: evB,
        when: { state: "w#x", test: { is: 0 } },
      }),
    ]);
    expect(forbids).toHaveLength(2);
    expect(forbids.map((f) => f.text)).toEqual([
      `&lt;X>${"天".repeat(296)}甲`,
      `&lt;X>${"天".repeat(296)}乙`,
    ]);
  });
});
