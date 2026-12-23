/** Entries a plugin's code writes into another table, and the questions it may ask. */
import { describe, expect, it } from "vitest";
import { openGame } from "../src/game.js";
import { loadPackage } from "../src/items/index.js";
import {
  memoryStore,
  scriptedDecisionModel,
  scriptedModel,
  silentJudge,
  type ScriptedReply,
} from "../src/testing.js";
import type {
  DecisionModel,
  GameStore,
  Json,
  LoadedPackage,
  Model,
  RuntimeContext,
} from "../src/types.js";
import { keep } from "./helpers.js";

const plugin = (id: string, items: readonly string[], more = "") =>
  loadPackage(
    new Map([
      [
        "package.yaml",
        `kind: plugin\nid: ${id}\n${more}\nitems:\n${items.map((i) => `  - ${i}`).join("\n")}`,
      ],
      ...(items.some((i) => i.includes("function:"))
        ? [["code/index.js", ""] as const]
        : []),
    ]),
  );

const world = loadPackage(
  new Map([
    [
      "package.yaml",
      `kind: world
id: w
language: en
start: inn
items:
  - { type: place, id: inn, name: Inn }
  - { type: character, id: mara, name: Mara, at: inn, playable: true }
  - { type: thing, id: coin, name: Coin, stock: { mara: 10 } }`,
    ],
  ]),
);

const questTable = (field = "steps", kind = "[event]") =>
  plugin("quests", [
    `{ type: type, id: quest, fields: { ${field}: ${kind}, reward: effect } }`,
    `{ type: trigger, id: finish, each: quest, event: ${field}, do: [{ apply: reward }] }`,
    "{ type: view, id: board, name: Quests, list: quest, show: [name, reward], button: { text: Claim, apply: reward } }",
  ]);

const giverWith = (fame: string) =>
  plugin(
    "giver",
    [
      "{ type: thing, id: gem, name: Hidden Gem, secret: true, stock: { 'w#mara': 1 } }",
      `{ type: state, id: fame, name: Fame, value: 8, min: 0, ${fame}, by: owner }`,
      "{ type: state, id: debt, name: Debt, value: 0, min: 0, by: owner }",
      "{ type: state, id: record, name: Record, value: { wins: 1 }, fields: { wins: { kind: number, max: 3 } }, by: owner }",
      "{ type: state, id: mood, name: Dark Mood, value: 0, max: 4, secret: true }",
      "{ type: runtime, id: offer, description: Offer a job., function: offer, input: { do: list }, creates: ['quests#quest'], read: [gem], writes: [thing, fame, debt, record, mood] }",
    ],
    "needs: [w, quests]",
  );
const giver = giverWith("max: 10");

const offerCode = {
  offer: (
    { do: actions }: Readonly<Record<string, Json>>,
    ctx: RuntimeContext,
  ) =>
    ctx.create({
      type: "quests#quest",
      id: "job",
      name: "The Job",
      steps: ["The box is found", "The box is opened"],
      reward: { do: actions! },
    }),
};

const call = (name: string, input: Json): ScriptedReply => ({
  toolCalls: [{ name, input }],
});
const settled = (step: number) =>
  call("settle", {
    held: [],
    events: [{ event: `session#job.steps.${step}`, because: "It happened." }],
  });
const settledTurn = async <T>(
  turn: Promise<{ readonly settled: Promise<T> }>,
) => (await turn).settled;
const claim = { view: "quests#board", item: "session#job" };

async function play(
  replies: readonly (ScriptedReply | string)[],
  opts: {
    readonly packages?: readonly LoadedPackage[];
    readonly store?: GameStore;
    readonly judge?: DecisionModel;
    readonly character?: string;
  } = {},
) {
  const host = scriptedModel(replies);
  const game = await openGame({
    id: "g",
    packages: opts.packages ?? [world, questTable(), giver],
    code: new Map([["giver", offerCode]]),
    store: opts.store ?? memoryStore(),
    models: {
      host,
      keeper: scriptedModel([keep("One."), keep("Two."), keep("Three.")]),
      judge: opts.judge ?? silentJudge,
    },
  });
  expect(game.library.problems).toEqual([]);
  await game.agree(game.pending());
  return { game, host };
}

const lastPrompt = (host: {
  readonly requests: readonly {
    readonly messages: readonly { readonly text: string }[];
  }[];
}) => host.requests.at(-1)!.messages.at(-1)!.text;

describe("entries created by a runtime", () => {
  it("tells of a reward that fell short without naming what is secret", async () => {
    const yes = { kind: "boolean", probability: 0.99 } as const;
    const { game, host } = await play(
      [
        call("offer", {
          do: [
            { give: { thing: "gem", from: "w#mara", to: "none", count: 3 } },
          ],
        }),
        "One.",
        "Two.",
      ],
      {
        judge: scriptedDecisionModel([
          { answers: { e0: yes } },
          { answers: { e0: yes } },
        ]),
      },
    );
    await settledTurn(game.start());
    await settledTurn(game.play([{ text: "Go on." }]));
    expect(lastPrompt(host)).toContain(
      'session#job.reward (The Job: "transfer a secret item"): change was refused',
    );
    expect(lastPrompt(host)).not.toContain("is short");
  });

  it("says where a reward stops at a limit, unless the state is secret", async () => {
    const { game } = await play([
      call("offer", {
        do: [
          { add: { fame: 5 } },
          { add: { debt: -5 } },
          { add: { "record.wins": 1 } },
          { add: { mood: 1 } },
        ],
      }),
      "One.",
    ]);
    await settledTurn(game.start());
    expect(game.view().panels[0]!.rows[0]!.cells.at(-1)).toMatchObject({
      sentence:
        "Fame +5 (at most 10); Debt -5 (at least 0); Record.wins +1 (at most 3); change a secret item",
    });
  });

  it("tells what a reward does by how things stand now, not when it was made", async () => {
    const store = memoryStore();
    const { game } = await play(
      [call("offer", { do: [{ add: { fame: 5 } }] }), "One."],
      { store },
    );
    await settledTurn(game.start());
    for (const [fame, sentence] of [
      ["max: 20", "Fame +5 (at most 20)"],
      ["max: 20, secret: true", "change a secret item"],
      ["max: 10", "Fame +5 (at most 10)"],
    ] as const) {
      const { game: changed } = await play([], {
        store,
        packages: [world, questTable(), giverWith(fame)],
      });
      expect(changed.view().panels[0]!.rows[0]!.cells.at(-1)).toEqual({
        field: "reward",
        kind: "effect",
        sentence,
      });
    }
  });

  it("refuses a reward that hands a thing to whoever has it", async () => {
    const { game, host } = await play([
      call("offer", {
        do: [{ give: { thing: "w#coin", from: "w#mara", to: "player" } }],
      }),
      "One.",
    ]);
    const { problems } = await settledTurn(game.start({ character: "w#mara" }));
    expect(lastPrompt(host)).toContain("the runtime failed");
    expect(problems).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining('"from" and "to" are the same person'),
      }),
    );
  });

  it("stays frozen while its table no longer fits it", async () => {
    const store = memoryStore();
    const reward = { do: [{ add: { fame: 1 } }] };
    const { game } = await play([call("offer", reward), settled(1), "One."], {
      store,
    });
    await settledTurn(game.start());
    for (const table of [questTable("targets"), questTable("steps", "event")]) {
      const { game: changed } = await play([], {
        store,
        packages: [world, table, giver],
      });
      expect(changed.view().panels[0]!.rows).toEqual([]);
      await expect(changed.press(claim)).rejects.toThrow();
    }
    // A field that means something else now: a list is no steps, a text no reward.
    for (const [fields, more] of [
      [
        "steps: list, reward: effect",
        ", button: { text: Claim, apply: reward }",
      ],
      ["steps: [event], reward: text", ""],
      ["steps: list, reward: event", ""],
    ] as const) {
      const { game: changed } = await play([], {
        store,
        packages: [
          world,
          plugin("quests", [
            `{ type: type, id: quest, fields: { ${fields} } }`,
            `{ type: view, id: board, name: Quests, list: quest, show: [name, steps, reward]${more} }`,
          ]),
          giver,
        ],
      });
      expect(changed.view().panels[0]!.rows).toEqual([]);
    }
    const yes = { kind: "boolean", probability: 0.99 } as const;
    const { game: back } = await play(
      [call("settle", { held: [], events: [] }), "Two."],
      {
        store,
        judge: scriptedDecisionModel([{ answers: { e0: yes } }]),
      },
    );
    expect(await back.press(claim)).toEqual({
      ok: false,
      refusal: "unfinished",
    });
    await settledTurn(back.play([{ text: "Go on." }]));
    expect(back.view().values["giver#fame"]).toBe(9);

    // What became of the reward has still to be told of when its giver is gone.
    const { game: without, host } = await play(["Three."], {
      store,
      packages: [world, questTable()],
    });
    await settledTurn(without.play([{ text: "Go on." }]));
    expect(lastPrompt(host)).not.toContain("session#job");
  });
});

describe("ctx.ask", () => {
  /** One question to the judge, and what the code and the log got from it. */
  async function ask(
    code: (ctx: RuntimeContext) => Json | Promise<Json>,
    judge: Model | DecisionModel,
    codeMs?: number,
  ) {
    const store = memoryStore();
    const host = scriptedModel([call("q", {}), "One."]);
    const game = await openGame({
      id: "g",
      packages: [
        world,
        plugin("p", [
          "{ type: runtime, id: q, description: Ask., function: q, asks: 1 }",
        ]),
      ],
      code: new Map([
        ["p", { q: (_input: unknown, ctx: RuntimeContext) => code(ctx) }],
      ]),
      store,
      models: { host, keeper: scriptedModel([keep("One.")]), judge },
      ...(codeMs === undefined ? {} : { limits: { codeMs } }),
    });
    await game.agree(game.pending());
    await settledTurn(game.start());
    return {
      reply: lastPrompt(host),
      asked: (await store.read("g")).entries
        .map((e) => e.event)
        .filter((e) => e.type === "asked"),
    };
  }
  const answer = (input: Json, name = "answer") => ({ name, input });

  it.each([
    ["one answer", [answer({ answer: "2" })], '"cold"'],
    ["a number", [answer({ answer: 2 })], '"cold"'],
    [
      "the same answer twice",
      [answer({ answer: "2" }), answer({ answer: 2 })],
      '"cold"',
    ],
    ["two answers", [answer({ answer: "2" }), answer({ answer: "1" })], "null"],
    ["another call", [answer({ answer: "2" }), answer({}, "look")], "null"],
    ["another field", [answer({ answer: "2", why: "it is" })], "null"],
    ["the text of an option", [answer({ answer: "cold" })], "null"],
    ["a list", [answer({ answer: ["2"] })], "null"],
    ["no option", [answer({ answer: "3" })], "null"],
    ["no call", [], "null"],
  ])(
    "takes %s from a writing model for what it is",
    async (_name, toolCalls, expected) => {
      const { reply } = await ask(
        (ctx) =>
          ctx.ask({
            question: "Tone?",
            about: "Hm.",
            options: ["hot", "cold"],
          }),
        scriptedModel([{ toolCalls }]),
      );
      expect(reply).toBe(expected);
    },
  );

  it("names a misspelled field before anything is spent", async () => {
    const { reply, asked } = await ask(
      async (ctx) => {
        const typo = {
          question: "Tone?",
          about: "Hm.",
          option: ["hot", "cold"],
        };
        const said = await ctx.ask(typo).catch((err: Error) => err.message);
        return [
          said as string,
          await ctx.ask({ question: "Rude?", about: "Hm." }),
        ];
      },
      scriptedDecisionModel([
        { answers: { q: { kind: "boolean", probability: 0.9 } } },
      ]),
    );
    expect(JSON.parse(reply)).toEqual([
      'ask has no field "option"; it has: question, about, options, scale',
      true,
    ]);
    expect(asked).toHaveLength(1);
  });

  it.each([
    [
      "the code runs out of time",
      (ctx: RuntimeContext) => ctx.ask({ question: "Rude?", about: "Hm." }),
      20,
    ],
    [
      "the code does not wait",
      (ctx: RuntimeContext) => {
        void ctx.ask({ question: "Rude?", about: "Hm." });
        return "done";
      },
      undefined,
    ],
  ])("keeps a question in the log when %s", async (_name, code, codeMs) => {
    const { asked } = await ask(
      code,
      {
        async decide() {
          await new Promise((done) => setTimeout(done, 60));
          return { answers: { q: { kind: "boolean", probability: 0.9 } } };
        },
      },
      codeMs,
    );
    expect(asked).toEqual([
      { type: "asked", runtime: "p#q", question: "Rude?", answer: null },
    ]);
  });
});
