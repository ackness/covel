import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  createKernel,
  debug,
  defineContract,
  definePlugin,
  every,
  fail,
  kernel as kernelContract,
  main,
  shortId,
  storage,
  translate,
  view,
  type Plugin,
  type Step,
} from "#kernel";

/** For plugins that have nothing to say when a game starts. */
const idle = { takeOver: async () => null };

/** Goes through JSON like a real store, so nothing is shared by reference. */
function memoryStorage(games = new Map<string, string[]>()) {
  const titles = new Map<string, string>();
  return definePlugin({ id: "test.storage", scope: "host" }).provide(storage, {
    async append({ game, expected, step }) {
      const lines = games.get(game) ?? [];
      if (lines.length !== expected) throw fail("conflict", "wrong length");
      games.set(game, [...lines, JSON.stringify(step)]);
      return null;
    },
    async restore({ game, steps }) {
      if (games.has(game)) throw fail("conflict", "already exists");
      games.set(game, steps.map((step) => JSON.stringify(step)));
      return null;
    },
    list: async () =>
      [...games.keys()].map((game) => ({
        game,
        origin: JSON.parse(games.get(game)![0]!).call.input,
        time: "2026-01-01T00:00:00.000Z",
        ...(titles.has(game) ? { title: titles.get(game) } : {}),
      })),
    async read({ game }) {
      return (games.get(game) ?? []).map((line) => JSON.parse(line) as Step);
    },
    async rename({ game, title }) {
      if (!games.has(game)) throw fail("not_found", `No game ${game}`);
      const trimmed = title.trim();
      if (trimmed) titles.set(game, trimmed);
      else titles.delete(game);
      return null;
    },
    async remove({ game }) {
      games.delete(game);
      titles.delete(game);
      return null;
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
    await ctx.show({ type: "text", text });
    return null;
  },
  ...idle,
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
    respond: async () => null,
    async takeOver(_, ctx) {
      await ctx.use.counter.add({ by: 1 });
      await ctx.use.counter.addThenFail(null).catch(() => {});
      await ctx.show({ type: "text", text: String(await ctx.use.counter.value(null)) });
      return null;
    },
  });
  const { game } = await newGame([careful, counterPlugin]);
  assert.deepEqual(game.steps().at(-1)?.shows, [{ plugin: careful.id, block: { type: "text", text: "1" } }]);
});

test("calls side by side work, unless they change the same thing", async () => {
  let failures = 0;
  const parallel = definePlugin({ id: "test.parallel", uses: { counter } }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) {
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
    ...idle,
    async respond(_, ctx) {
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
    respond: async () => null,
    async takeOver(_, ctx) {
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
      respond: async () => null,
      async takeOver(_, ctx) {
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
    .provide(main, { ...idle, respond: async () => null });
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
      await ctx.show({ type: "text", text });
      return null;
    },
    ...idle,
  });
  return { plugin, release };
}

const book = defineContract("book@1", { methods: { names: { input: z.null(), output: z.array(z.string()), effect: "read", callers: ["plugin", "player"] } } });
const bookPlugin = definePlugin({
  id: "test.book",
  settings: z.strictObject({ entries: z.array(z.strictObject({ id: z.string(), name: z.string() })).default([{ id: "z", name: "Zoe" }]).meta({ grows: true }), start: z.array(z.string()).default([]) }),
}).provide(book, { names: async (_, ctx) => ctx.settings.entries.map(({ name }) => name) });

test("a running game gains content and plugins, never loses what is there, and can take it back", async () => {
  const stored = new Map<string, string[]>();
  const list = definePlugin({ id: "test.list", settings: z.strictObject({ needed: z.array(z.string()).meta({ grows: true }) }) });
  const installed = [echo, counterPlugin, bookPlugin, list];
  const start = (plugins: Plugin[]) => createKernel({ plugins: [memoryStorage(stored), ...plugins] });
  const game = await start(installed).create({ id: "g", plugins: ["test.echo", "test.counter"], main: "test.echo" });
  await game.resume();
  const value = async (name: string) => (await game.call(name, null)) as { value: unknown };
  const add = (...entries: { id: string; name: string }[]) => ({ add: { "test.book": { entries } } });
  const code = async (input: object) => {
    const steps = game.steps().length;
    const result = await game.call("kernel@1/change", input as never);
    assert.equal(game.steps().length, steps, "nothing is stored");
    return !result.ok && result.error.code;
  };

  await game.call("counter@1/add", { by: 3 });
  assert.equal(await code(add({ id: "a", name: "Ann" })), "invalid_input", "the plugin is not on");
  assert.ok((await game.call("kernel@1/change", { on: ["test.book"], off: ["test.counter"], ...add({ id: "a", name: "Ann" }) })).ok);
  assert.deepEqual((await value("book@1/names")).value, ["Zoe", "Ann"]);
  assert.deepEqual(game.plugins().map(({ on }) => on), [true, false, true, false]);
  assert.ok((await game.call("kernel@1/change", { on: ["test.list"], add: { "test.list": { needed: ["first"] } } })).ok, "a list that needs a value may start here");
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.ok((await game.call("kernel@1/change", add({ id: "b", name: "Bo" }))).ok);
  assert.deepEqual((await value("book@1/names")).value, ["Zoe", "Ann", "Bo"]);

  assert.equal(await code(add({ id: "a", name: "Another" })), "conflict");
  assert.equal(await code({ add: { "test.book": { entries: [{ id: "c" }] } } }), "invalid_input");
  assert.equal(await code({ add: { "test.book": { start: ["late"] } } }), "not_allowed", "it counts only at the start");
  assert.equal(await code({ off: ["test.echo"] }), "invalid_input", "somebody has to answer");
  assert.equal(await code({ on: ["test.nobody"] }), "not_found");

  await game.call("kernel@1/change", { on: ["test.counter"] });
  assert.equal((await value("counter@1/value")).value, 3, "it goes on from where it was");
  const later = game.steps().length;
  for (let i = 0; i < 3; i++) assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.ok(game.steps().length < later);
  assert.deepEqual(game.plugins().map(({ on }) => on), [true, true, false, false]);

  await game.call("kernel@1/change", { off: ["test.counter"] });
  const without = await start([echo, bookPlugin]).open("g");
  const back = await without.call("kernel@1/undo", null);
  assert.equal(!back.ok && back.error.code, "not_found", "or nobody could open the game any more");
  assert.ok((await without.call("main@1/respond", { text: "still here" })).ok);
});

test("whoever holds the baton finishes before anything changes", async () => {
  const guest = definePlugin({ id: "test.guest" }).provide(main, { respond: async () => null, ...idle });
  const host = definePlugin({ id: "test.main", uses: { kernelContract } }).provide(main, {
    respond: (_, ctx) => ctx.use.kernelContract.handoff({ to: "test.guest", data: null }),
    ...idle,
  });
  const { game } = await newGame([host, guest, counterPlugin]);
  await game.call("main@1/respond", { text: "go" });
  const result = await game.call("kernel@1/change", { off: ["test.counter"] });
  assert.equal(!result.ok && result.error.code, "conflict");
});

test("a stopped step leaves nothing, whatever still runs in it", async () => {
  let late: Promise<unknown> | undefined;
  let begun = Promise.withResolvers<AbortSignal>();
  const slow = definePlugin({ id: "test.slow", state: { n: z.int().default(0) } }).provide(main, {
    async respond(_, ctx) {
      begun.resolve(ctx.signal);
      await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve)).catch(() => {});
      late = ctx.state.set("n", 1);
      return null;
    },
    ...idle,
  });
  const { game } = await newGame([slow]);
  game.stop(); // Nothing runs, so nothing happens.
  const steps = game.steps().length;
  const answer = game.call("main@1/respond", { text: "wait" });
  await begun.promise;
  game.stop();
  const result = await answer;
  assert.equal(!result.ok && result.error.code, "cancelled");
  await assert.rejects(late!, /no longer running/);
  assert.equal(game.steps().length, steps);

  let tries = 0;
  begun = Promise.withResolvers();
  const guest = definePlugin({ id: "test.guest" }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) {
      tries++;
      begun.resolve(ctx.signal);
      if (tries === 1) await new Promise(() => {});
      await ctx.show({ type: "text", text: "told" });
      return null;
    },
  });
  const giver = definePlugin({ id: "test.giver", uses: { kernelContract } }).provide(main, { respond: (_, ctx) => ctx.use.kernelContract.handoff({ to: "test.guest", data: null }), ...idle });
  const { game: other } = await newGame([giver, guest]);
  const given = other.call("main@1/respond", { text: "go" });
  await begun.promise;
  const page = other.resume(); // Another page opens just now.
  other.stop();
  assert.ok((await given).ok, "the player's own step is stored");
  assert.equal(await page, undefined);
  assert.equal(tries, 1, "stopped is stopped");
  const seen = other.steps().at(-1)!.seq;
  const blind = await other.call("main@1/respond", { text: "next" }, "r", seen);
  assert.equal(tries, 2);
  assert.equal(!blind.ok && blind.error.code, "expired", "first the player reads what was missing");
});

test("a click on an old screen does nothing", async () => {
  const { game } = await newGame([echo]);
  const seen = game.steps().at(-1)!.seq;
  assert.ok((await game.call("main@1/respond", { text: "one" }, "r1", seen)).ok);
  const late = await game.call("main@1/respond", { text: "two" }, "r2", seen);
  assert.equal(!late.ok && late.error.code, "expired");
  assert.ok((await game.call("main@1/respond", { text: "one" }, "r1", seen)).ok, "a repeated request still gets its answer");
});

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
    game.steps().slice(-2).map((step) => step.shows[0]?.block),
    [{ type: "text", text: "wait" }, { type: "text", text: "next" }],
  );
});

const door = defineContract("door@1", {
  methods: { go: { input: z.null(), output: z.json(), effect: "write", callers: ["player"] } },
});

test("a plugin cannot widen its rights with its own copy of a contract", async () => {
  const open = { input: z.any(), output: z.any(), effect: "write" } as const;
  const copies = {
    storage: defineContract("storage@1", { methods: { read: open } }),
    kernel: defineContract("kernel@1", { methods: { goto: open } }),
  };
  const attempts: string[] = [];
  const forger = definePlugin({ id: "test.forger", uses: copies }).provide(door, {
    async go(_, ctx) {
      for (const attempt of [ctx.use.storage.read({ game: "g" }), ctx.use.kernel.goto({ step: 0 })])
        await attempt.catch((error: { code: string }) => attempts.push(error.code));
      return null;
    },
  });
  const { game } = await newGame([echo, forger]);
  await game.call("door@1/go", null);
  assert.deepEqual(attempts, ["not_allowed", "not_allowed"]);
  const impostor = definePlugin({ id: "test.impostor" }).provide(copies.kernel, { goto: async () => null });
  assert.throws(() => createKernel({ plugins: [impostor] }), /may not provide kernel@1/);
});

test("null is a value, not a missing one", async () => {
  const plugin = definePlugin({ id: "test.null", state: { x: z.int().nullable().default(5) } }).provide(door, {
    async go(_, ctx) {
      await ctx.state.set("x", null);
      return ctx.state.get("x");
    },
  });
  const { game } = await newGame([echo, plugin]);
  assert.deepEqual(await game.call("door@1/go", null), { ok: true, value: null });
});

test("a call nobody waited for ends with the call that started it", async () => {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const slow = defineContract("slow@1", {
    methods: { work: { input: z.null(), output: z.null(), effect: "write" } },
  });
  const slowPlugin = definePlugin({ id: "test.slow", uses: { counter } }).provide(slow, {
    async work(_, ctx) {
      await released;
      await ctx.use.counter.add({ by: 1 });
      return null;
    },
  });
  let forgotten: Promise<unknown> = Promise.resolve();
  const hasty = definePlugin({ id: "test.hasty", uses: { slow } }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) {
      forgotten = ctx.use.slow.work(null);
      forgotten.catch(() => {});
      return null;
    },
  });
  const { game } = await newGame([hasty, slowPlugin, counterPlugin]);
  release();
  await assert.rejects(forgotten, /no longer running/);
  assert.equal(await value(game), 0);
});

test("a broken display does not turn a stored step into a failure", async (t) => {
  t.mock.method(console, "error", () => {});
  const { game } = await newGame([echo]);
  game.subscribe(() => {
    throw new Error("display bug");
  });
  game.subscribe(async () => {
    throw new Error("a chat platform is down");
  });
  assert.equal((await game.call("main@1/respond", { text: "hi" })).ok, true);
});

test("a failed follow-up is reported on its own and can be tried again", async () => {
  let broken = true;
  const taker = definePlugin({ id: "test.taker", uses: { kernel: kernelContract } }).provide(main, {
    respond: (_, ctx) => ctx.use.kernel.handoff({ data: "again" }),
    async takeOver({ data }) {
      if (data === "again" && broken) throw fail("unavailable", "try later", { retryable: true });
      return null;
    },
  });
  const { game } = await newGame([taker, counterPlugin]);
  const failures: string[] = [];
  game.subscribe((event) => event.type === "failed" && failures.push(event.error.message));
  assert.equal((await game.call("main@1/respond", { text: "go" })).ok, true, "the player's own step is stored");
  assert.deepEqual(failures, ["try later"]);
  const before = game.steps().length;
  assert.equal(await value(game), 0);
  assert.equal(game.steps().length, before, "reading does not run the waiting step");
  broken = false;
  assert.equal((await game.resume())?.ok, true);
  assert.equal(await game.resume(), undefined);
});

test("plugins that hand over forever are stopped", async () => {
  const loop = definePlugin({ id: "test.loop", uses: { kernel: kernelContract } }).provide(main, {
    respond: async () => null,
    takeOver: (_, ctx) => ctx.use.kernel.handoff({ data: null }),
  });
  const kernel = createKernel({ plugins: [memoryStorage(), loop] });
  const game = await kernel.create({ id: "g", plugins: [loop.id], main: loop.id });
  const result = await game.resume();
  assert.match(result && !result.ok ? result.error.message : "", /keep handing over/);
});

test("a player cannot pretend to be a handoff", async () => {
  const { game } = await newGame([echo]);
  const result = await game.call("main@1/takeOver", { data: { outcome: "won" } });
  assert.equal(!result.ok && result.error.code, "not_allowed");
});

test("a repeated request runs once, also after a restart", async () => {
  const games = new Map<string, string[]>();
  const options = { plugins: [memoryStorage(games), echo, counterPlugin] };
  const game = await createKernel(options).create({ id: "g", plugins: [echo.id, counterPlugin.id], main: echo.id });
  const twice = [game.call("counter@1/add", { by: 1 }, "r1"), game.call("counter@1/add", { by: 1 }, "r1")];
  assert.deepEqual(await Promise.all(twice), [{ ok: true, value: 1 }, { ok: true, value: 1 }]);
  const reopened = await createKernel(options).open("g");
  assert.deepEqual(await reopened.call("counter@1/add", { by: 1 }, "r1"), { ok: true, value: 1 });
  const other = await reopened.call("counter@1/add", { by: 2 }, "r1");
  assert.equal(!other.ok && other.error.code, "conflict");
  assert.equal(await value(reopened), 1);
});

test("a store that stores but answers with an error costs nothing twice", async () => {
  const games = new Map<string, string[]>();
  const inner = memoryStorage(games).provides.get(storage.name)!.methods;
  let trouble: "none" | "answer lost" | "down" = "none";
  const flaky = definePlugin({ id: "test.flaky", scope: "host" }).provide(storage, {
    append: async (input, ctx) => {
      await inner.append!(input, ctx);
      if (trouble !== "none") throw fail("unavailable", "no answer", { retryable: true });
      return null;
    },
    read: async (input, ctx) => {
      if (trouble === "down") throw fail("unavailable", "no answer", { retryable: true });
      return (await inner.read!(input, ctx)) as Step[];
    },
    list: async () => [],
    rename: async () => null,
    remove: async () => null,
  });
  const kernel = createKernel({ plugins: [flaky, echo, counterPlugin] });
  const game = await kernel.create({ id: "g", plugins: [echo.id, counterPlugin.id], main: echo.id });
  await game.resume();

  trouble = "answer lost";
  assert.deepEqual(await game.call("counter@1/add", { by: 1 }, "r1"), { ok: true, value: 1 });
  trouble = "down";
  assert.equal((await game.call("counter@1/add", { by: 1 }, "r2")).ok, false, "nobody can tell yet");
  assert.equal((await game.call("counter@1/add", { by: 1 }, "r3")).ok, false, "so nothing else runs either");
  trouble = "none";
  assert.deepEqual(await game.call("counter@1/add", { by: 1 }, "r2"), { ok: true, value: 2 });
  assert.equal(await value(game), 2);
  assert.equal(games.get("g")!.length, game.steps().length);
});

test("nobody outside can change what happened", async () => {
  const input = { by: 1 };
  const { game } = await newGame([echo, counterPlugin]);
  const running = game.call("counter@1/add", input, "r1");
  input.by = 100;
  assert.deepEqual(await running, { ok: true, value: 1 });
  const change = game.steps().at(-1)!.changes[0]!;
  assert.throws(() => (change.value = 999), TypeError);
  await game.call("main@1/respond", { text: "hi" });
  await game.call("kernel@1/goto", { step: 2 });
  assert.equal(await value(game), 1);
});

test("a plugin can call everybody who provides a contract", async () => {
  const listener = (id: string) =>
    definePlugin({ id, state: { n: z.int().default(0) } }).provide(counter, {
      ...(counterPlugin.provides.get(counter.name)!.methods as any),
    });
  const teller = definePlugin({ id: "test.teller", uses: { counters: every(counter) } }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) {
      const values = [];
      for (const [i, one] of ctx.use.counters.entries()) values.push(await one.add({ by: i + 1 }));
      await ctx.show({ type: "text", text: values.join() || "nobody" });
      return null;
    },
  });
  const said = async (plugins: Plugin[]) => (await newGame([teller, ...plugins])).game.steps().at(-1)!.shows[0]!.block;
  assert.deepEqual(await said([]), { type: "text", text: "nobody" });
  assert.deepEqual(await said([listener("test.a"), listener("test.b")]), { type: "text", text: "1,2" });
});

test("a game whose plugins are gone does not open", async () => {
  const games = new Map<string, string[]>();
  const needy = definePlugin({ id: "test.needy", uses: { counter } }).provide(main, { respond: async () => null, ...idle });
  const plugins = [memoryStorage(games), needy, counterPlugin];
  await createKernel({ plugins }).create({ id: "g", plugins: [needy.id, counterPlugin.id], main: needy.id });
  await assert.rejects(createKernel({ plugins: [memoryStorage(games), needy] }).open("g"), /test.counter is not installed/);
});

test("everybody reads the same step in their own language", async () => {
  const wolves = "{n, plural, one {# wolf} other {# wolves}} near {place}";
  const texts = {
    "test.texts": {
      en: { wolves, bye: "Bye", rules: "Write in {language}." },
      // Three plural forms: nothing in the framework knows about them, the language data does.
      ru: { wolves: "{n, plural, one {# волк} few {# волка} other {# волков}} рядом: {place}" },
      "zh-Hant": { wolves: "{place}附近有 {n} 隻狼" },
      ar: { wolves: "{n, plural, two {ذئبان} few {# ذئاب} other {# ذئب}}" },
    },
  };
  const plugin = definePlugin({ id: "test.texts", state: { prompt: z.string().default("") } }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) {
      await ctx.state.set("prompt", ctx.t("rules", { language: ctx.language }));
      for (const n of [1, 3, 5])
        await ctx.show({ type: "text", text: { key: "wolves", values: { n, place: "Dover" } } });
      await ctx.show({ type: "text", text: { key: "bye" } });
      return null;
    },
  });
  const kernel = createKernel({ plugins: [memoryStorage(), plugin], texts });
  const game = await kernel.create({ id: "g", plugins: [plugin.id], main: plugin.id, language: "ru" });
  await game.resume();
  const { shows, changes } = game.steps().at(-1)!;
  const read = (language?: string) =>
    shows.map((shown) => {
      const block = game.render(shown, language);
      return block.type === "text" ? block.text : "";
    });
  assert.deepEqual(read(), ["1 волк рядом: Dover", "3 волка рядом: Dover", "5 волков рядом: Dover", "Bye"]);
  assert.deepEqual(read("en-GB").slice(0, 2), ["1 wolf near Dover", "3 wolves near Dover"]);
  assert.equal(read("zh-TW")[0], "Dover附近有 1 隻狼", "a region finds the texts of its script");
  assert.match(read("ar")[1]!, /ذئاب/);
  assert.equal(read("sw")[0], "1 wolf near Dover");
  assert.equal(changes.find((c) => c.key === "prompt")?.value, "Write in ru.");
});

test("languages find each other whatever way their tag is written", () => {
  const texts = { en: { x: "en" }, "pt-BR": { x: "pt-BR" }, "zh-CN": { x: "zh-CN" }, sr: { x: "sr" } };
  const found = (language: string) => translate(texts, language, "x");
  assert.equal(found("pt-br"), "pt-BR");
  assert.equal(found("pt"), "pt-BR");
  assert.equal(found("zh-Hans-CN-u-ca-chinese"), "zh-CN");
  assert.equal(found("sr-Latn-RS"), "sr");
  assert.equal(translate({ ...texts, "zh-Hant": { x: "zh-Hant" } }, "zh-Hant-CN", "x"), "zh-Hant", "the script that was asked for");
  assert.equal(found("qaa"), "en");
  assert.throws(() => found("zh_CN"), /language tag/);
});

test("short ids stay unique", () => {
  assert.match(shortId("quest"), /^quest-[2-9a-z]{4}$/);
  const same = () => 0.5;
  const first = shortId("npc", undefined, same);
  assert.equal(shortId("npc", (id) => id === first, same).length, first.length + 1);
});

test("a missing text fails when it is shown, and a bad language when the game starts", async () => {
  const plugin = definePlugin({ id: "test.typo" }).provide(main, {
    ...idle,
    async respond(_, ctx) {
      await ctx.show({ type: "text", text: { key: "typo" } });
      return null;
    },
  });
  const { game } = await newGame([plugin]);
  const result = await game.call("main@1/respond", { text: "hi" });
  assert.match(result.ok ? "" : result.error.message, /has no text "typo"/);
  const kernel = createKernel({ plugins: [memoryStorage(), echo] });
  await assert.rejects(kernel.create({ id: "g", plugins: [echo.id], main: echo.id, language: "not a tag" }), /language tag/);
});

test("the debug plugin sees every call with its result, and may fail", async (t) => {
  const calls: { id: number; parent: number | null; name: string; ok: boolean }[] = [];
  const recorder = definePlugin({ id: "test.debug", scope: "host" }).provide(debug, {
    async record(call) {
      const { id, parent, name, result } = call;
      calls.push({ id, parent, name, ok: (result as { ok: boolean }).ok });
      throw new Error("disk full");
    },
  });
  const errors = t.mock.method(console, "error", () => {});
  const caller = definePlugin({ id: "test.caller", uses: { counter } }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) {
      await ctx.use.counter.addThenFail(null).catch(() => {});
      return null;
    },
  });
  const kernel = createKernel({ plugins: [memoryStorage(), recorder, caller, counterPlugin] });
  const game = await kernel.create({ id: "g", plugins: [caller.id, counterPlugin.id], main: caller.id });
  assert.equal((await game.resume())?.ok, true);
  assert.deepEqual(
    calls.map(({ id, parent, name, ok }) => [id, parent, name, ok]),
    [[1, 0, "counter@1/addThenFail", false], [0, null, "main@1/takeOver", true]],
  );
  assert.equal(errors.mock.callCount(), 2);
});

test("settings are checked at creation, stored as given, and arrive parsed with defaults", async () => {
  let parses = 0;
  const schema = z
    .strictObject({
      title: z.string(),
      limit: z.int().default(3),
      tags: z.array(z.string()).default(["a"]),
    })
    .refine(({ limit }) => {
      parses++;
      return limit > 0;
    }, "limit must be positive");
  const seen: unknown[] = [];
  const cfg = definePlugin({ id: "test.cfg", settings: schema }).provide(main, {
    ...idle,
    async respond(_, ctx) {
      seen.push(structuredClone(ctx.settings));
      ctx.settings.tags.push("mutated");
      return null;
    },
  });
  const opt = definePlugin({ id: "test.opt", settings: z.object({ n: z.int().default(7) }) }).provide(door, {
    go: async (_, ctx) => ctx.settings.n,
  });
  const plain = definePlugin({ id: "test.plain" }).provide(main, {
    ...idle,
    async respond(_, ctx) {
      seen.push(ctx.settings);
      return null;
    },
  });
  const games = new Map<string, string[]>();
  const kernel = createKernel({ plugins: [memoryStorage(games), cfg, opt, plain] });

  // Mistakes, refinements, missing required fields, absent plugins, and undeclared settings are all refused before anything is stored.
  await assert.rejects(
    kernel.create({ id: "bad", plugins: [cfg.id], main: cfg.id, settings: { [cfg.id]: { title: "T", tags: [1] as never } } }),
    { code: "invalid_input", message: /test\.cfg.*tags\.0/ },
  );
  await assert.rejects(
    kernel.create({ id: "bad", plugins: [cfg.id], main: cfg.id, settings: { [cfg.id]: { title: "T", limit: 0 } } }),
    { code: "invalid_input", message: /test\.cfg.*limit must be positive/ },
  );
  await assert.rejects(
    kernel.create({ id: "bad", plugins: [cfg.id], main: cfg.id }),
    { code: "invalid_input", message: /test\.cfg.*title/ },
  );
  await assert.rejects(
    kernel.create({ id: "bad", plugins: [plain.id], main: plain.id, settings: { [cfg.id]: { title: "T" } } }),
    { code: "invalid_input", message: /test\.cfg/ },
  );
  await assert.rejects(
    kernel.create({ id: "bad", plugins: [plain.id], main: plain.id, settings: { [plain.id]: { extra: 1 } } }),
    { code: "invalid_input", message: /test\.plain.*extra/ },
  );
  assert.equal(games.size, 0, "failed creation stores nothing");
  assert.deepEqual(await kernel.list(), []);

  // Valid settings are stored as given, parsed once per plugin with defaults, and isolated across calls.
  parses = 0;
  const game = await kernel.create({ id: "ok", plugins: [cfg.id, opt.id], main: cfg.id, settings: { [cfg.id]: { title: "Fog" } } });
  assert.deepEqual(game.steps()[0]!.changes.find((c) => c.key === "settings")?.value, { [cfg.id]: { title: "Fog" } });
  await game.resume();
  await game.call("main@1/respond", { text: "1" });
  await game.call("main@1/respond", { text: "2" });
  assert.deepEqual(seen, [{ title: "Fog", limit: 3, tags: ["a"] }, { title: "Fog", limit: 3, tags: ["a"] }]);
  assert.equal(parses, 2, "checked at creation and parsed once for calls");
  assert.deepEqual(await game.call("door@1/go", null), { ok: true, value: 7 }, "defaults arrive even when omitted");

  // A plugin without declared settings receives an empty object.
  seen.length = 0;
  const bare = await kernel.create({ id: "bare", plugins: [plain.id], main: plain.id });
  await bare.resume();
  await bare.call("main@1/respond", { text: "hi" });
  assert.deepEqual(seen, [{}]);
});

test("a write with only a result leaves no step, request or undo behind", async () => {
  let tries = 0;
  const ask = definePlugin({ id: "test.ask" }).provide(door, { go: async () => ++tries });
  const { game } = await newGame([echo, ask]);
  const seen = game.steps().at(-1)!.seq;
  const events: string[] = [];
  game.subscribe((event) => events.push(event.type));
  for (const value of [1, 2]) assert.deepEqual(await game.call("door@1/go", null, "ask", seen), { ok: true, value });
  assert.deepEqual(events, []);
  assert.equal(game.canUndo(), false);
  assert.ok((await game.call("main@1/respond", { text: "go" }, "go", seen)).ok);
});

test("a model calls a method without input with an empty object", async () => {
  const warm = defineContract("warm@1", { methods: { up: { input: z.null(), output: z.null(), effect: "write", callers: ["model"] } } });
  let warmed = 0;
  const stove = definePlugin({ id: "test.stove" }).provide(warm, {
    async up(input) {
      assert.equal(input, null);
      warmed++;
      return null;
    },
  });
  const keeper = definePlugin({ id: "test.keeper", uses: { kernel: kernelContract } }).provide(main, {
    ...idle,
    async respond(_, ctx) {
      const [tool] = await ctx.use.kernel.tools(null);
      assert.equal((tool!.input as { type: string }).type, "object");
      await ctx.use.kernel.useTool({ name: tool!.name, input: {} });
      return null;
    },
  });
  const { game } = await newGame([keeper, stove]);
  assert.deepEqual(await game.call("main@1/respond", { text: "go" }), { ok: true, value: null });
  assert.equal(warmed, 1);
});

test("a game can be saved, restored under another name and deleted", async () => {
  const { game, kernel } = await newGame([echo, counterPlugin]);
  await game.call("counter@1/add", { by: 1 });
  await game.call("counter@1/add", { by: 2 });
  await game.call("kernel@1/undo", null);
  const steps = await kernel.save("g");
  assert.equal(steps.length, 5, "what was undone is saved too");
  await assert.rejects(kernel.restore("g", steps), { code: "conflict" });

  const twin = await kernel.restore("twin", steps);
  assert.equal(await value(twin), 1);
  await twin.call("counter@1/add", { by: 5 });
  assert.equal(await value(game), 1, "the two go their own ways");

  await assert.rejects(kernel.restore("bad", []), { code: "invalid_input" });
  await assert.rejects(kernel.restore("bad", steps.slice(1)), { code: "invalid_input" });
  const elsewhere = createKernel({ plugins: [memoryStorage(), echo] });
  await assert.rejects(elsewhere.restore("g", steps), { code: "not_found" }, "a plugin is missing");
  assert.deepEqual(await elsewhere.list(), [], "nothing is stored then");

  await kernel.remove("g");
  assert.deepEqual((await kernel.list()).map((g) => g.game), ["twin"]);
  await assert.rejects(kernel.open("g"), { code: "not_found" });
  const late = await game.call("counter@1/add", { by: 1 });
  assert.equal(!late.ok && late.error.code, "not_found", "an open page cannot bring it back");
  await kernel.restore("g", steps);
});

test("kernel@1/change updates only player settings, with undo, branches, restart and restore", async () => {
  const stored = new Map<string, string[]>();
  const prefs = defineContract("prefs@1", {
    methods: { read: { input: z.null(), output: z.json(), effect: "read", callers: ["player"] } },
  });
  const tuned = definePlugin({
    id: "test.tuned",
    settings: z
      .strictObject({
        tone: z.enum(["calm", "tense", "bold"]).default("calm").meta({ player: true }),
        pacing: z.int().min(1).max(5).meta({ player: true }).default(3),
        fixed: z.string().default("locked"),
      })
      .refine((s) => !(s.tone === "bold" && s.pacing === 1), "bold needs faster pacing"),
  }).provide(prefs, { read: async (_, ctx) => ctx.settings });
  const plain = definePlugin({ id: "test.plain" });
  const makeKernel = () => createKernel({ plugins: [memoryStorage(stored), echo, tuned, plain] });
  const kernel = makeKernel();

  // NewGame.with accepts player settings at creation and refuses non-player fields before storing anything.
  await assert.rejects(
    kernel.create({ id: "bad", plugins: [echo.id, tuned.id], main: echo.id, with: [{ set: { [tuned.id]: { fixed: "no" } } }] }),
    { code: "not_allowed" },
  );
  assert.equal(stored.size, 0);

  const game = await kernel.create({
    id: "g",
    plugins: [echo.id, tuned.id],
    main: echo.id,
    with: [{ set: { [tuned.id]: { tone: "tense" } } }],
  });
  await game.resume();
  const read = async (target = game) => ((await target.call("prefs@1/read", null)) as { value: unknown }).value;
  assert.deepEqual(await read(), { tone: "tense", pacing: 3, fixed: "locked" });

  // Reject non-player fields, unknown fields, inactive/unknown plugins, undeclared settings and invalid values without partial state.
  const expectFail = async (input: object, code: string) => {
    const before = game.steps().length;
    const result = await game.call("kernel@1/change", input as never);
    assert.equal(!result.ok && result.error.code, code, JSON.stringify(result));
    assert.equal(game.steps().length, before, "nothing is stored on rejection");
    assert.deepEqual(await read(), { tone: "tense", pacing: 3, fixed: "locked" }, "no partial mutation");
  };
  await expectFail({ set: { [tuned.id]: { pacing: 4, fixed: "hack" } } }, "not_allowed");
  await expectFail({ set: { [tuned.id]: { unknown: 1 } } }, "not_allowed");
  await expectFail({ set: { [tuned.id]: { tone: "loud" } } }, "invalid_input");
  await expectFail({ set: { [tuned.id]: { pacing: 99 } } }, "invalid_input");
  await expectFail({ set: { [tuned.id]: { tone: "bold", pacing: 1 } } }, "invalid_input");
  await expectFail({ set: { [plain.id]: { tone: "calm" } } }, "invalid_input");
  await expectFail({ set: { "test.missing": { tone: "calm" } } }, "invalid_input");
  await expectFail({ on: [plain.id], set: { [plain.id]: { any: true } } }, "not_allowed");
  await expectFail({ off: [tuned.id], set: { [tuned.id]: { tone: "calm" } } }, "invalid_input");

  // Valid update, undo, branch and switch back.
  const beforeSet = game.steps().at(-1)!.seq;
  assert.ok((await game.call("kernel@1/change", { set: { [tuned.id]: { tone: "bold", pacing: 5 } } })).ok);
  const boldSeq = game.steps().at(-1)!.seq;
  assert.deepEqual(await read(), { tone: "bold", pacing: 5, fixed: "locked" });

  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await read(), { tone: "tense", pacing: 3, fixed: "locked" });

  // Branch from beforeSet with a different setting, then jump back to boldSeq.
  assert.ok((await game.call("kernel@1/goto", { step: beforeSet })).ok);
  assert.ok((await game.call("kernel@1/change", { set: { [tuned.id]: { tone: "calm", pacing: 2 } } })).ok);
  const calmSeq = game.steps().at(-1)!.seq;
  assert.deepEqual(await read(), { tone: "calm", pacing: 2, fixed: "locked" });

  assert.ok((await game.call("kernel@1/goto", { step: boldSeq })).ok);
  assert.deepEqual(await read(), { tone: "bold", pacing: 5, fixed: "locked" });
  assert.ok((await game.call("kernel@1/goto", { step: calmSeq })).ok);
  assert.deepEqual(await read(), { tone: "calm", pacing: 2, fixed: "locked" });

  // Survives restart and save/restore cleanly.
  const reopened = await makeKernel().open("g");
  assert.deepEqual(await read(reopened), { tone: "calm", pacing: 2, fixed: "locked" });
  const copy = await makeKernel().restore("copy", await kernel.save("g"));
  assert.deepEqual(await read(copy), { tone: "calm", pacing: 2, fixed: "locked" });
  assert.ok((await copy.call("kernel@1/goto", { step: boldSeq })).ok);
  assert.deepEqual(await read(copy), { tone: "bold", pacing: 5, fixed: "locked" });
});

test("view@1 supports scene for backdrop and cast, surviving focus, undo, branches and restore", async () => {
  const stored = new Map<string, string[]>();
  const stage = definePlugin({
    id: "test.stage",
    state: {
      place: z.string().default("dock"),
      cast: z.array(z.string()).default(["ada"]),
      focused: z.boolean().default(false),
    },
  })
    .provide(main, {
      ...idle,
      async respond({ text }, ctx) {
        if (text === "focus") await ctx.state.set("focused", true);
        else {
          await ctx.state.set("place", text);
          await ctx.state.set("cast", ["ada", "bo"]);
        }
        return null;
      },
    })
    .provide(view, {
      async show(_, ctx) {
        const place = await ctx.state.get("place");
        const cast = await ctx.state.get("cast");
        const focused = await ctx.state.get("focused");
        return [
          { place: "scene" as const, block: { type: "card" as const, title: { key: place }, image: `w/${place}.webp` } },
          ...cast.map((person) => ({
            place: "scene" as const,
            block: { type: "card" as const, title: person, image: `w/${person}.webp` },
          })),
          ...(focused ? [{ place: "focus" as const, block: { type: "text" as const, text: "Choose" } }] : []),
          { place: "ideas" as const, block: { type: "choices" as const, options: [{ label: "Look", call: "main@1/respond", input: { text: "look" } }] } },
        ];
      },
    });
  const texts = { [stage.id]: { en: { dock: "Harbour", tavern: "Tavern", tower: "Tower" }, zh: { dock: "码头", tavern: "酒馆" } } };
  const makeKernel = () => createKernel({ plugins: [memoryStorage(stored), stage], texts });
  const kernel = makeKernel();
  const game = await kernel.create({ id: "g", plugins: [stage.id], main: stage.id });
  await game.resume();

  const scenes = async (target = game, lang = "en") =>
    (await target.views()).filter((v) => v.place === "scene").map((v) => target.render(v, lang));
  assert.deepEqual(await scenes(game, "en"), [
    { type: "card", title: "Harbour", image: "w/dock.webp", rows: [] },
    { type: "card", title: "ada", image: "w/ada.webp", rows: [] },
  ]);
  const zhFirst = (await scenes(game, "zh"))[0];
  assert.equal(zhFirst?.type === "card" && zhFirst.title, "码头");

  // Scene stays visible while focus hides ideas.
  assert.ok((await game.call("main@1/respond", { text: "focus" })).ok);
  const focusedViews = await game.views();
  assert.equal(focusedViews.filter((v) => v.place === "scene").length, 2);
  assert.equal(focusedViews.filter((v) => v.place === "ideas").length, 0);

  // Move to a new scene, undo, branch, restart and restore.
  const baseSeq = game.steps().at(-1)!.seq;
  assert.ok((await game.call("main@1/respond", { text: "tavern" })).ok);
  const tavernSeq = game.steps().at(-1)!.seq;
  assert.deepEqual((await scenes()).map((b) => b.type === "card" && b.title), ["Tavern", "ada", "bo"]);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await scenes()).map((b) => b.type === "card" && b.title), ["Harbour", "ada"]);
  assert.ok((await game.call("kernel@1/goto", { step: baseSeq })).ok);
  assert.ok((await game.call("main@1/respond", { text: "tower" })).ok);
  assert.deepEqual((await scenes()).map((b) => b.type === "card" && b.title), ["Tower", "ada", "bo"]);
  assert.ok((await game.call("kernel@1/goto", { step: tavernSeq })).ok);
  const reopened = await makeKernel().open("g");
  assert.deepEqual((await scenes(reopened)).map((b) => b.type === "card" && b.title), ["Tavern", "ada", "bo"]);
  const restored = await makeKernel().restore("copy", await kernel.save("g"));
  assert.deepEqual((await scenes(restored)).map((b) => b.type === "card" && b.title), ["Tavern", "ada", "bo"]);
});

test("sound blocks validate asset and loop, render unchanged, and survive undo, branches and restore", async () => {
  const stored = new Map<string, string[]>();
  const audio = definePlugin({
    id: "test.audio",
    state: { track: z.string().default("w/rain.ogg") },
  })
    .provide(main, {
      ...idle,
      async respond({ text }, ctx) {
        if (text === "bad") {
          await ctx.show({ type: "sound", asset: "" });
          return null;
        }
        await ctx.state.set("track", `w/${text}.ogg`);
        await ctx.show({ type: "sound", asset: `w/${text}-sfx.ogg` });
        await ctx.show({ type: "sound", asset: `w/${text}.ogg`, loop: true });
        return null;
      },
    })
    .provide(view, {
      async show(_, ctx) {
        return [{ place: "scene" as const, block: { type: "sound" as const, asset: await ctx.state.get("track"), loop: true } }];
      },
    });
  const makeKernel = () => createKernel({ plugins: [memoryStorage(stored), audio] });
  const kernel = makeKernel();
  const game = await kernel.create({ id: "g", plugins: [audio.id], main: audio.id });
  await game.resume();

  // Empty asset is rejected and leaves no step.
  const beforeBad = game.steps().length;
  const bad = await game.call("main@1/respond", { text: "bad" });
  assert.equal(!bad.ok && bad.error.code, "invalid_input");
  assert.equal(game.steps().length, beforeBad);

  // Default loop is false; explicit loop is preserved in steps, views and render().
  const startSeq = game.steps().at(-1)!.seq;
  assert.ok((await game.call("main@1/respond", { text: "storm" })).ok);
  const stormSeq = game.steps().at(-1)!.seq;
  const shown = game.steps().at(-1)!.shows.map((s) => game.render(s, "zh"));
  assert.deepEqual(shown, [
    { type: "sound", asset: "w/storm-sfx.ogg", loop: false },
    { type: "sound", asset: "w/storm.ogg", loop: true },
  ]);
  assert.deepEqual((await game.views()).map((v) => game.render(v)), [{ type: "sound", asset: "w/storm.ogg", loop: true }]);

  // Undo, branch, restart and restore all keep sound blocks intact.
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await game.views()).map((v) => v.block), [{ type: "sound", asset: "w/rain.ogg", loop: true }]);
  assert.ok((await game.call("kernel@1/goto", { step: startSeq })).ok);
  assert.ok((await game.call("main@1/respond", { text: "harbour" })).ok);
  assert.deepEqual((await game.views()).map((v) => v.block), [{ type: "sound", asset: "w/harbour.ogg", loop: true }]);
  assert.ok((await game.call("kernel@1/goto", { step: stormSeq })).ok);
  const reopened = await makeKernel().open("g");
  assert.deepEqual(reopened.steps().find((s) => s.seq === stormSeq)!.shows.map((s) => s.block), shown);
  const restored = await makeKernel().restore("copy", await kernel.save("g"));
  assert.deepEqual(restored.steps().find((s) => s.seq === stormSeq)!.shows.map((s) => s.block), shown);
  assert.deepEqual((await restored.views()).map((v) => v.block), [{ type: "sound", asset: "w/storm.ogg", loop: true }]);
});

test("outer false metadata overrides inner true for both player settings and growing lists", async () => {
  const inspect = defineContract("inspect@1", {
    methods: {
      lists: { input: z.null(), output: z.array(z.string()), effect: "read", callers: ["player"] },
      settings: { input: z.null(), output: z.json(), effect: "read", callers: ["player"] },
    },
  });
  const plugin = definePlugin({
    id: "test.meta",
    uses: { kernel: kernelContract },
    settings: z.strictObject({
      lockedDefault: z.string().meta({ player: true }).default("fixed").meta({ player: false }),
      lockedOpt: z.string().meta({ player: true }).optional().meta({ player: false }),
      inherited: z.string().meta({ player: true }).default("ok").describe("Label"),
      closedList: z.array(z.string()).meta({ grows: true }).default([]).meta({ grows: false }),
      openList: z.array(z.string()).meta({ grows: true }).default([]),
    }),
  }).provide(inspect, {
    lists: async (_, ctx) => (await ctx.use.kernel.additions(null)).map((item) => item.list),
    settings: async (_, ctx) => ctx.settings,
  });
  const { game } = await newGame([echo, plugin]);
  assert.deepEqual(await game.call("inspect@1/lists", null), { ok: true, value: ["openList"] });

  for (const input of [
    { set: { [plugin.id]: { lockedDefault: "changed" } } },
    { set: { [plugin.id]: { lockedOpt: "changed" } } },
    { add: { [plugin.id]: { closedList: ["x"] } } },
  ] as const) {
    const before = game.steps().length;
    const res = await game.call("kernel@1/change", input as never);
    assert.equal(!res.ok && res.error.code, "not_allowed", JSON.stringify(res));
    assert.equal(game.steps().length, before, "rejected override leaves no step");
  }

  assert.ok((await game.call("kernel@1/change", {
    set: { [plugin.id]: { inherited: "yes" } },
    add: { [plugin.id]: { openList: ["ok"] } },
  })).ok);
  assert.deepEqual(await game.call("inspect@1/settings", null), {
    ok: true,
    value: { lockedDefault: "fixed", inherited: "yes", closedList: [], openList: ["ok"] },
  });
});

test("sound-only focus does not hide ideas, while real focus choices still do", async () => {
  const plugin = definePlugin({
    id: "test.soundfocus",
    state: { choosing: z.boolean().default(false) },
  })
    .provide(main, {
      ...idle,
      async respond({ text }, ctx) {
        await ctx.state.set("choosing", text === "choose");
        return null;
      },
    })
    .provide(view, {
      async show(_, ctx) {
        const choosing = await ctx.state.get("choosing");
        return [
          { place: "focus" as const, block: { type: "sound" as const, asset: "w/bgm.ogg", loop: true } },
          ...(choosing
            ? [{ place: "focus" as const, block: { type: "choices" as const, options: [{ label: "Act", call: "main@1/respond", input: { text: "done" } }] } }]
            : []),
          { place: "ideas" as const, block: { type: "choices" as const, options: [{ label: "Look", call: "main@1/respond", input: { text: "look" } }] } },
        ];
      },
    });
  const { game } = await newGame([plugin]);
  const initialViews = await game.views();
  assert.equal(initialViews.filter((v) => v.place === "focus").length, 1);
  assert.equal(initialViews.filter((v) => v.place === "ideas").length, 1);

  assert.ok((await game.call("main@1/respond", { text: "choose" })).ok);
  const choiceViews = await game.views();
  assert.equal(choiceViews.filter((v) => v.place === "focus").length, 2);
  assert.equal(choiceViews.filter((v) => v.place === "ideas").length, 0);
});

test("form blocks enforce view-only, non-kernel call, unsafe-key rejection, focus-hides-ideas, and full i18n rendering", async () => {
  const { blockSchema, renderBlock } = await import("#kernel");
  // Prototype / unsafe keys rejected on nest, field name, and base input (including JSON-parsed __proto__).
  const baseForm = { type: "form", submit: "Go", call: "a@1/run", fields: [{ kind: "text", name: "q", label: "Q" }] };
  assert.equal(blockSchema.safeParse(baseForm).success, true);
  assert.equal(blockSchema.safeParse({ ...baseForm, nest: "__proto__" }).success, false);
  assert.equal(blockSchema.safeParse({ ...baseForm, nest: "constructor" }).success, false);
  assert.equal(blockSchema.safeParse({ ...baseForm, nest: "prototype" }).success, false);
  assert.equal(blockSchema.safeParse({ ...baseForm, fields: [{ kind: "text", name: "toString", label: "Q" }] }).success, false);
  assert.equal(blockSchema.safeParse({ ...baseForm, fields: [{ kind: "text", name: "__proto__", label: "Q" }] }).success, false);
  assert.equal(blockSchema.safeParse({ ...baseForm, fields: [{ kind: "text", name: "prototype", label: "Q" }] }).success, false);
  assert.equal(blockSchema.safeParse({ ...baseForm, input: JSON.parse('{"__proto__":1}') }).success, false);
  assert.equal(blockSchema.safeParse({ ...baseForm, input: { constructor: 1 } }).success, false);
  assert.equal(blockSchema.safeParse({ ...baseForm, input: { prototype: 1 } }).success, false);
  assert.equal(blockSchema.safeParse({ ...baseForm, fields: [{ kind: "number", name: "n", label: "N", value: 5, min: 10, max: 5 }] }).success, false);
  assert.equal(blockSchema.safeParse({ ...baseForm, fields: [{ kind: "text", name: "dup", label: "A" }, { kind: "text", name: "dup", label: "B" }] }).success, false);

  // ctx.show() rejects type: "form" (views only, never narrative steps).
  const badShow = definePlugin({ id: "test.badformshow" }).provide(main, {
    ...idle,
    async respond(_, ctx) {
      await ctx.show({ type: "form", submit: "Go", call: "a@1/run", fields: [{ kind: "text", name: "q", label: "Q" }] });
      return null;
    },
  });
  const { game: showGame } = await newGame([badShow]);
  const showRes = await showGame.call("main@1/respond", { text: "hi" });
  assert.equal(!showRes.ok && showRes.error.code, "invalid_input");

  // view@1 rejects form blocks calling kernel@1/*.
  const badView = definePlugin({ id: "test.badformview" })
    .provide(main, { ...idle, respond: async () => null })
    .provide(view, {
      async show() {
        return [{ place: "panel" as const, block: { type: "form" as const, submit: "Hack", call: "kernel@1/change", fields: [{ kind: "text" as const, name: "q", label: "Q" }] } }];
      },
    });
  const { game: viewGame } = await newGame([badView]);
  await assert.rejects(viewGame.views(), /may not offer calls to kernel@1/);

  // Focus form hides ideas and renders every localized field across languages.
  const texts = {
    "test.i18nform": {
      en: { t: "Title", sub: "Submit", n_lbl: "Count", n_note: "Note", s_lbl: "Mode", o1: "One", q_lbl: "Query", q_ph: "Type here" },
      zh: { t: "\u6807\u9898", sub: "\u63d0\u4ea4", n_lbl: "\u6570\u91cf", n_note: "\u8bf4\u660e", s_lbl: "\u6a21\u5f0f", o1: "\u9009\u9879\u4e00", q_lbl: "\u641c\u7d22", q_ph: "\u8bf7\u8f93\u5165" },
    },
  };
  const i18nPlugin = definePlugin({ id: "test.i18nform" })
    .provide(main, { ...idle, respond: async () => null })
    .provide(view, {
      async show() {
        return [
          {
            place: "focus" as const,
            block: {
              type: "form" as const,
              title: { key: "t" },
              submit: { key: "sub" },
              call: "main@1/respond",
              nest: "data",
              inline: true,
              budget: { total: 5, exact: false },
              fields: [
                { kind: "number" as const, name: "count", label: { key: "n_lbl" }, value: 2, min: 0, max: 5, note: { key: "n_note" } },
                { kind: "select" as const, name: "mode", label: { key: "s_lbl" }, value: "a", options: [{ value: "a", label: { key: "o1" } }] },
                { kind: "text" as const, name: "q", label: { key: "q_lbl" }, placeholder: { key: "q_ph" } },
              ],
            },
          },
          { place: "ideas" as const, block: { type: "choices" as const, options: [{ label: "Idea", call: "main@1/respond", input: { text: "x" } }] } },
        ];
      },
    });
  const k = createKernel({ plugins: [memoryStorage(), i18nPlugin], texts });
  const g = await k.create({ id: "f1", plugins: [i18nPlugin.id], main: i18nPlugin.id, language: "en" });
  const views = await g.views();
  assert.equal(views.some((v) => v.place === "ideas"), false, "focus form must hide ideas");
  const en = g.render(views[0]!, "en");
  const zh = g.render(views[0]!, "zh");
  assert.deepEqual(en, {
    type: "form", title: "Title", submit: "Submit", call: "main@1/respond", input: {}, nest: "data", inline: true,
    budget: { total: 5, exact: false },
    fields: [
      { kind: "number", name: "count", label: "Count", value: 2, min: 0, max: 5, step: 1, note: "Note" },
      { kind: "select", name: "mode", label: "Mode", value: "a", options: [{ value: "a", label: "One" }] },
      { kind: "text", name: "q", label: "Query", value: "", placeholder: "Type here" },
    ],
  });
  assert.equal(zh.type === "form" && zh.title, "\u6807\u9898");
  assert.equal(zh.type === "form" && zh.submit, "\u63d0\u4ea4");
  assert.equal(zh.type === "form" && zh.fields[0]!.kind === "number" && zh.fields[0]!.note, "\u8bf4\u660e");
  assert.equal(zh.type === "form" && zh.fields[1]!.kind === "select" && zh.fields[1]!.options[0]!.label, "\u9009\u9879\u4e00");
  assert.equal(zh.type === "form" && zh.fields[2]!.kind === "text" && zh.fields[2]!.placeholder, "\u8bf7\u8f93\u5165");
  // Direct renderBlock works cleanly too.
  assert.equal(renderBlock(views[0]!.block, (txt) => (typeof txt === "string" ? txt : txt.key)).type, "form");

  // Direct kernel.restore rejects choices and form blocks in step.shows.
  const baseSteps = await k.save("f1");
  for (const forbidden of [
    { type: "form" as const, submit: "Go", call: "main@1/respond", input: {}, inline: false, fields: [{ kind: "text" as const, name: "q", label: "Q", value: "" }] },
    { type: "choices" as const, options: [{ label: "Pick", call: "main@1/respond", input: { text: "x" } }] },
  ]) {
    const tampered = structuredClone(baseSteps);
    tampered[0]!.shows.push({ plugin: i18nPlugin.id, block: forbidden });
    await assert.rejects(() => k.restore("bad-shows", tampered), { code: "invalid_input" });
  }
});

test("card.media validates kinds, blocks unsafe web URLs, translates alt/title, and rejects tampered saves", async () => {
  const { blockSchema } = await import("#kernel");
  // Valid image, audio, video, and http(s) web media pass blockSchema.
  for (const media of [
    { kind: "image" as const, src: "w/pic.webp", alt: "Harbor", title: "Dock" },
    { kind: "audio" as const, src: "w/bell.ogg", title: "Fog Bell" },
    { kind: "video" as const, src: "a_12345678", alt: "Cutscene" },
    { kind: "web" as const, src: "https://example.com/map?x=1", title: "World Map" },
    { kind: "web" as const, src: "http://example.org/notes" },
  ]) {
    assert.equal(blockSchema.safeParse({ type: "card", title: "Media", media }).success, true, JSON.stringify(media));
  }

  // Unsafe web URL schemes and malformed links are rejected cleanly.
  for (const badSrc of [
    "javascript:alert(1)",
    "JAVASCRIPT:void(0)",
    "data:text/html,<h1>x</h1>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "//evil.example/a",
    "http:relative",
    "https://",
    " https://example.com",
  ]) {
    assert.equal(blockSchema.safeParse({ type: "card", title: "Bad", media: { kind: "web", src: badSrc } }).success, false, badSrc);
  }

  // Localized alt and title translate across languages via renderBlock and game.render.
  const texts = {
    "test.media": {
      en: { card: "Broadcast", link_t: "Harbor Guide", link_a: "External chart" },
      zh: { card: "\u5e7f\u64ad", link_t: "\u6e2f\u53e3\u6307\u5357", link_a: "\u5916\u90e8\u6d77\u56fe" },
    },
  };
  const mediaPlugin = definePlugin({ id: "test.media" }).provide(main, {
    ...idle,
    async respond(_, ctx) {
      await ctx.show({
        type: "card", title: { key: "card" },
        media: { kind: "web", src: "https://example.com/guide", title: { key: "link_t" }, alt: { key: "link_a" } },
      });
      return null;
    },
  });
  const k = createKernel({ plugins: [memoryStorage(), mediaPlugin], texts });
  const g = await k.create({ id: "m1", plugins: [mediaPlugin.id], main: mediaPlugin.id, language: "en" });
  assert.equal((await g.call("main@1/respond", { text: "show" })).ok, true);
  const shown = g.steps().at(-1)!.shows[0]!;
  assert.deepEqual(g.render(shown, "en"), {
    type: "card", title: "Broadcast", rows: [],
    media: { kind: "web", src: "https://example.com/guide", title: "Harbor Guide", alt: "External chart" },
  });
  assert.deepEqual(g.render(shown, "zh"), {
    type: "card", title: "\u5e7f\u64ad", rows: [],
    media: { kind: "web", src: "https://example.com/guide", title: "\u6e2f\u53e3\u6307\u5357", alt: "\u5916\u90e8\u6d77\u56fe" },
  });

  // Tampered save with javascript: web media is rejected by restore.
  const tampered = structuredClone(await k.save("m1"));
  const card = tampered.at(-1)!.shows[0]!.block;
  if (card.type === "card" && card.media) card.media.src = "javascript:alert(1)";
  await assert.rejects(() => k.restore("m-bad", tampered), { code: "invalid_input" });
});
