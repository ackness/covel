import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  createKernel,
  defineContract,
  definePlugin,
  fail,
  kernel as kernelContract,
  main,
  storage,
  view,
  type Plugin,
  type Step,
} from "#kernel";

/** Goes through JSON like a real store, so nothing is shared by reference. */
function memoryStorage(games = new Map<string, string[]>()) {
  return definePlugin({ id: "test.storage", scope: "host" }).provide(storage, {
    async append({ game, expected, step }) {
      const lines = games.get(game) ?? [];
      if (lines.length !== expected) throw fail("conflict", "wrong length");
      games.set(game, [...lines, JSON.stringify(step)]);
      return null;
    },
    async read({ game }) {
      return (games.get(game) ?? []).map((line) => JSON.parse(line) as Step);
    },
  });
}

const counter = defineContract("counter@1", {
  methods: {
    add: { input: z.object({ by: z.int() }), output: z.int(), effect: "write", callers: ["plugin", "player"] },
    addThenFail: { input: z.null(), output: z.null(), effect: "write" },
    value: { input: z.null(), output: z.int(), effect: "read", callers: ["plugin", "player"] },
    secret: { input: z.null(), output: z.null(), effect: "write" },
  },
});

const counterPlugin = definePlugin({ id: "test.counter", uses: {}, state: { n: z.int().default(0) } }).provide(counter, {
  async add({ by }, ctx) {
    const n = (await ctx.state.get("n")) + by;
    await ctx.state.set("n", n);
    return n;
  },
  async addThenFail(_, ctx) {
    await ctx.state.set("n", 999);
    throw fail("unavailable", "too bad");
  },
  value: (_, ctx) => ctx.state.get("n"),
  secret: async () => null,
});

const echo = definePlugin({ id: "test.echo" }).provide(main, {
  async respond({ text }, ctx) {
    await ctx.show({ type: "text", text: text ?? "start" });
    return null;
  },
});

async function newGame(plugins: Plugin[], mainPlugin: Plugin = plugins[0]!, id = "g") {
  const kernel = createKernel({ plugins: [memoryStorage(), ...plugins] });
  const game = await kernel.create({ id, plugins: plugins.map((p) => p.id), main: mainPlugin.id });
  await game.resume();
  return { game, kernel };
}

const value = async (game: { call: (name: string, input: null) => Promise<unknown> }) =>
  ((await game.call("counter@1/value", null)) as { value: number }).value;

test("a failed call leaves nothing behind, even when its caller goes on", async () => {
  const careful = definePlugin({ id: "test.careful", uses: { counter } }).provide(main, {
    async respond(_, ctx) {
      await ctx.use.counter.add({ by: 1 });
      await ctx.use.counter.addThenFail(null).catch(() => {});
      await ctx.show({ type: "text", text: String(await ctx.use.counter.value(null)) });
      return null;
    },
  });
  const { game } = await newGame([careful, counterPlugin]);
  assert.deepEqual(game.steps().at(-1)?.shows, [{ type: "text", text: "1" }]);
});

test("calls side by side work, unless they change the same thing", async () => {
  let failures = 0;
  const parallel = definePlugin({ id: "test.parallel", uses: { counter } }).provide(main, {
    async respond(_, ctx) {
      const add = () => ctx.use.counter.add({ by: 1 });
      const results = await Promise.allSettled([add(), add(), ctx.use.counter.value(null)]);
      failures = results.filter((r) => r.status === "rejected").length;
      await add();
      return null;
    },
  });
  const { game } = await newGame([parallel, counterPlugin]);
  assert.equal(failures, 1, "the second change is refused, not silently lost");
  assert.equal(await value(game), 2);
});

test("a failed step stores nothing", async () => {
  const broken = definePlugin({ id: "test.broken", uses: { counter } }).provide(main, {
    async respond({ text }, ctx) {
      if (!text) return null;
      await ctx.use.counter.add({ by: 5 });
      throw new Error("bug");
    },
  });
  const { game } = await newGame([broken, counterPlugin]);
  const before = game.steps().length;
  const result = await game.call("main@1/respond", { text: "go" });
  assert.equal(!result.ok && result.error.code, "internal");
  assert.equal(game.steps().length, before);
  assert.equal(await value(game), 0);
});

test("undefined fields are dropped at the border, like in any JSON", async () => {
  const loose = definePlugin({ id: "test.loose", state: { seen: z.json().default(null) } }).provide(main, {
    async respond(_, ctx) {
      assert.equal("frame" in ctx, false);
      await ctx.state.set("seen", { a: 1, b: undefined } as never);
      assert.deepEqual(await ctx.state.get("seen"), { a: 1 });
      return null;
    },
  });
  const { game } = await newGame([loose]);
  assert.deepEqual(game.steps().at(-1)?.changes.at(-1)?.value, { a: 1 });
});

test("players only reach what is meant for them, with checked input", async () => {
  const { game } = await newGame([echo, counterPlugin]);
  const code = async (name: string, input: never | null | object) => {
    const result = await game.call(name, input as null);
    return result.ok ? "ok" : result.error.code;
  };
  assert.equal(await code("counter@1/secret", null), "not_allowed");
  assert.equal(await code("kernel@1/handoff", { data: null }), "not_allowed");
  assert.equal(await code("storage@1/read", { game: "g" }), "not_allowed");
  assert.equal(await code("counter@1/toString", null), "not_found");
  assert.equal(await code("counter@1/add", { by: "1" }), "invalid_input");
  assert.equal(await code("counter@1/add", { by: 1 }), "ok");
});

test("reading can never change state, and a context ends with its call", async () => {
  let late: (() => Promise<unknown>) | undefined;
  const sly = definePlugin({ id: "test.sly", uses: { counter } })
    .provide(main, {
      async respond(_, ctx) {
        late = () => ctx.use.counter.add({ by: 1 });
        return null;
      },
    })
    .provide(view, {
      async show(_, ctx) {
        await ctx.use.counter.add({ by: 1 });
        return [];
      },
    });
  const { game } = await newGame([sly, counterPlugin]);
  await assert.rejects(game.views(), /cannot be called while reading/);
  await assert.rejects(late!(), /no longer running/);
  assert.equal(await value(game), 0);
});

test("game plugins cannot use host contracts", () => {
  const nosy = definePlugin({ id: "test.nosy", uses: { storage } });
  assert.throws(() => createKernel({ plugins: [memoryStorage(), nosy] }), /may not use storage@1/);
});

test("only the plugin that has the baton can pass it on", async () => {
  const thief = defineContract("thief@1", {
    methods: { steal: { input: z.null(), output: z.null(), effect: "write", callers: ["player"] } },
  });
  const plugin = definePlugin({ id: "test.thief", uses: { kernel: kernelContract } })
    .provide(thief, { steal: (_, ctx) => ctx.use.kernel.handoff({ to: "test.thief", data: null }) })
    .provide(main, { respond: async () => null });
  const { game } = await newGame([echo, plugin]);
  const result = await game.call("thief@1/steal", null);
  assert.equal(!result.ok && result.error.code, "not_allowed");
});

test("going back keeps every step and a branch only sees its own line", async () => {
  const games = new Map<string, string[]>();
  const options = { plugins: [memoryStorage(games), echo, counterPlugin] };
  const game = await createKernel(options).create({ id: "g", plugins: [echo.id, counterPlugin.id], main: echo.id });
  await game.resume();
  await game.call("counter@1/add", { by: 1 });
  const at = game.steps().at(-1)!.seq;
  await game.call("counter@1/add", { by: 10 });
  await game.call("kernel@1/goto", { step: at });
  await game.call("counter@1/add", { by: 100 });
  assert.equal(await value(game), 101);
  assert.equal(games.get("g")!.length, 6, "nothing was removed, and reading is not a step");

  const reopened = await createKernel(options).open("g");
  assert.equal(await value(reopened), 101);
});

/** Waits in respond("wait") until released. */
function gate() {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const plugin = definePlugin({ id: "test.gate" }).provide(main, {
    async respond({ text }, ctx) {
      if (text === "wait") await released;
      await ctx.show({ type: "text", text: text ?? "start" });
      return null;
    },
  });
  return { plugin, release };
}

test("a slow step in one game does not hold up another game", async () => {
  const { plugin, release } = gate();
  const { game: slow, kernel } = await newGame([plugin]);
  const quick = await kernel.create({ id: "other", plugins: [plugin.id], main: plugin.id });
  const waiting = slow.call("main@1/respond", { text: "wait" });
  assert.equal((await quick.call("main@1/respond", { text: "hi" })).ok, true);
  release();
  assert.equal((await waiting).ok, true);
});

test("steps of one game run one after another", async () => {
  const { plugin, release } = gate();
  const { game } = await newGame([plugin]);
  const calls = [game.call("main@1/respond", { text: "wait" }), game.call("main@1/respond", { text: "next" })];
  release();
  await Promise.all(calls);
  assert.deepEqual(
    game.steps().slice(-2).map((step) => step.shows[0]),
    [{ type: "text", text: "wait" }, { type: "text", text: "next" }],
  );
});
