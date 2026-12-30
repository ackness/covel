import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  appendOnly,
  blockSchema,
  createKernel,
  debug,
  defineContract,
  definePlugin,
  every,
  fail,
  kernel as kernelContract,
  keyed,
  main,
  renderBlock,
  shortId,
  storage,
  stepKey,
  translate,
  view,
  type Plugin,
  type Step,
} from "#kernel";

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
      games.set(game, steps.map((s) => JSON.stringify(s)));
      return null;
    },
    list: async () => [...games.keys()].map((game) => ({
      game, origin: JSON.parse(games.get(game)![0]!).call.input, time: "2026-01-01T00:00:00.000Z",
      ...(titles.has(game) ? { title: titles.get(game) } : {}),
    })),
    read: async ({ game }) => (games.get(game) ?? []).map((line) => JSON.parse(line) as Step),
    async rename({ game, title }) {
      if (!games.has(game)) throw fail("not_found", `No game ${game}`);
      const t = title.trim();
      if (t) titles.set(game, t); else titles.delete(game);
      return null;
    },
    async remove({ game }) { games.delete(game); titles.delete(game); return null; },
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
  async add({ by }, ctx) { const n = (await ctx.state.get("n")) + by; await ctx.state.set("n", n); return n; },
  async addThenFail(_, ctx) { await ctx.state.set("n", 999); throw fail("unavailable", "too bad"); },
  value: (_, ctx) => ctx.state.get("n"),
  secret: async () => null,
});

const echo = definePlugin({ id: "test.echo" }).provide(main, {
  async respond({ text }, ctx) { await ctx.show({ type: "text", text }); return null; },
  ...idle,
});

const door = defineContract("door@1", {
  methods: { go: { input: z.null(), output: z.json(), effect: "write", callers: ["player"] } },
});

async function newGame(plugins: Plugin[], mainPlugin: Plugin = plugins[0]!, id = "g") {
  const kernel = createKernel({ plugins: [memoryStorage(), ...plugins] });
  const game = await kernel.create({ id, plugins: plugins.map((p) => p.id), main: mainPlugin.id });
  await game.resume();
  return { game, kernel };
}

const value = async (game: { call: (name: string, input: null) => Promise<unknown> }) =>
  ((await game.call("counter@1/value", null)) as { value: number }).value;

function gate() {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const plugin = definePlugin({ id: "test.gate" }).provide(main, {
    async respond({ text }, ctx) { if (text === "wait") await released; await ctx.show({ type: "text", text }); return null; },
    ...idle,
  });
  return { plugin, release };
}

test("failed calls, failed steps, undefined stripping, null values, and concurrency conflict isolation", async () => {
  // Failed nested call leaves nothing behind even when caller continues.
  const careful = definePlugin({ id: "test.careful", uses: { counter } }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) {
      await ctx.use.counter.add({ by: 1 });
      await ctx.use.counter.addThenFail(null).catch(() => {});
      await ctx.show({ type: "text", text: String(await ctx.use.counter.value(null)) });
      return null;
    },
  });
  assert.deepEqual((await newGame([careful, counterPlugin])).game.steps().at(-1)?.shows, [{ plugin: careful.id, block: { type: "text", text: "1" } }]);

  // Parallel calls work unless mutating the same state key.
  let failures = 0;
  const parallel = definePlugin({ id: "test.parallel", uses: { counter } }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) {
      const add = () => ctx.use.counter.add({ by: 1 });
      failures = (await Promise.allSettled([add(), add(), ctx.use.counter.value(null)])).filter((r) => r.status === "rejected").length;
      await add();
      return null;
    },
  });
  const p = await newGame([parallel, counterPlugin]);
  assert.equal(failures, 1);
  assert.equal(await value(p.game), 2);

  // Failed step stores nothing; undefined fields strip at border; null is preserved.
  const broken = definePlugin({ id: "test.broken", uses: { counter } }).provide(main, {
    ...idle,
    async respond(_, ctx) { await ctx.use.counter.add({ by: 5 }); throw new Error("bug"); },
  });
  const b = await newGame([broken, counterPlugin]);
  const before = b.game.steps().length;
  const bad = await b.game.call("main@1/respond", { text: "go" });
  assert.equal(!bad.ok && bad.error.code, "internal");
  assert.equal(b.game.steps().length, before);
  assert.equal(await value(b.game), 0);

  const loose = definePlugin({ id: "test.loose", state: { seen: z.json().default(null), x: z.int().nullable().default(5) } })
    .provide(main, {
      respond: async () => null,
      async takeOver(_, ctx) {
        assert.equal("frame" in ctx, false);
        await ctx.state.set("seen", { a: 1, b: undefined } as never);
        assert.deepEqual(await ctx.state.get("seen"), { a: 1 });
        return null;
      },
    })
    .provide(door, { async go(_, ctx) { await ctx.state.set("x", null); return ctx.state.get("x"); } });
  const l = await newGame([loose]);
  assert.deepEqual(l.game.steps().at(-1)?.changes.at(-1)?.value, { a: 1 });
  assert.deepEqual(await l.game.call("door@1/go", null), { ok: true, value: null });
});

test("access control: player boundaries, read-only views, ended contexts, host contracts, forged contracts, and baton", async () => {
  const { game } = await newGame([echo, counterPlugin]);
  const code = async (name: string, input: never | null | object) => {
    const r = await game.call(name, input as null);
    return r.ok ? "ok" : r.error.code;
  };
  assert.equal(await code("counter@1/secret", null), "not_allowed");
  assert.equal(await code("kernel@1/handoff", { data: null }), "not_allowed");
  assert.equal(await code("storage@1/read", { game: "g" }), "not_allowed");
  assert.equal(await code("main@1/takeOver", { data: { outcome: "won" } }), "not_allowed");
  assert.equal(await code("counter@1/toString", null), "not_found");
  assert.equal(await code("counter@1/add", { by: "1" }), "invalid_input");
  assert.equal(await code("counter@1/add", { by: 1 }), "ok");

  // Reading cannot mutate state, and ended context cannot be reused.
  let late: (() => Promise<unknown>) | undefined;
  const sly = definePlugin({ id: "test.sly", uses: { counter } })
    .provide(main, { respond: async () => null, async takeOver(_, ctx) { late = () => ctx.use.counter.add({ by: 1 }); return null; } })
    .provide(view, { async show(_, ctx) { await ctx.use.counter.add({ by: 1 }); return []; } });
  const s = await newGame([sly, counterPlugin]);
  await assert.rejects(s.game.views(), /cannot be called while reading/);
  await assert.rejects(late!(), /no longer running/);
  assert.equal(await value(s.game), 0);

  // Game plugins cannot use host contracts or forge copies of kernel/storage contracts.
  assert.throws(() => createKernel({ plugins: [memoryStorage(), definePlugin({ id: "test.nosy", uses: { storage } })] }), /may not use storage@1/);
  const open = { input: z.any(), output: z.any(), effect: "write" } as const;
  const copies = { storage: defineContract("storage@1", { methods: { read: open } }), kernel: defineContract("kernel@1", { methods: { goto: open } }) };
  const attempts: string[] = [];
  const forger = definePlugin({ id: "test.forger", uses: copies }).provide(door, {
    async go(_, ctx) {
      for (const a of [ctx.use.storage.read({ game: "g" }), ctx.use.kernel.goto({ step: 0 })])
        await a.catch((e: { code: string }) => attempts.push(e.code));
      return null;
    },
  });
  await (await newGame([echo, forger])).game.call("door@1/go", null);
  assert.deepEqual(attempts, ["not_allowed", "not_allowed"]);
  assert.throws(() => createKernel({ plugins: [definePlugin({ id: "test.impostor" }).provide(copies.kernel, { goto: async () => null })] }), /may not provide kernel@1/);

  // Only the baton holder can hand off.
  const thief = defineContract("thief@1", { methods: { steal: { input: z.null(), output: z.null(), effect: "write", callers: ["player"] } } });
  const thiefPlugin = definePlugin({ id: "test.thief", uses: { kernel: kernelContract } })
    .provide(thief, { steal: (_, ctx) => ctx.use.kernel.handoff({ to: "test.thief", data: null }) })
    .provide(main, { ...idle, respond: async () => null });
  const stolen = await (await newGame([echo, thiefPlugin])).game.call("thief@1/steal", null);
  assert.equal(!stolen.ok && stolen.error.code, "not_allowed");
});

test("branching, immutability, stale seen, per-game serialization, and cross-game concurrency", async () => {
  const games = new Map<string, string[]>();
  const options = { plugins: [memoryStorage(games), echo, counterPlugin] };
  const game = await createKernel(options).create({ id: "g", plugins: [echo.id, counterPlugin.id], main: echo.id });
  await game.resume();
  const input = { by: 1 };
  const running = game.call("counter@1/add", input, "r1");
  input.by = 100;
  assert.deepEqual(await running, { ok: true, value: 1 });
  assert.throws(() => (game.steps().at(-1)!.changes[0]!.value = 999), TypeError);

  const at = game.steps().at(-1)!.seq;
  await game.call("counter@1/add", { by: 10 });
  await game.call("kernel@1/goto", { step: at });
  await game.call("counter@1/add", { by: 100 });
  assert.equal(await value(game), 101);
  assert.equal(games.get("g")!.length, 6, "nothing removed, reading is not a step");
  assert.equal(await value(await createKernel(options).open("g")), 101);

  // Stale seen expires new requests while allowing idempotent retries.
  const { game: gSeen } = await newGame([echo]);
  const seen = gSeen.steps().at(-1)!.seq;
  assert.ok((await gSeen.call("main@1/respond", { text: "one" }, "r1", seen)).ok);
  const late = await gSeen.call("main@1/respond", { text: "two" }, "r2", seen);
  assert.equal(!late.ok && late.error.code, "expired");
  assert.ok((await gSeen.call("main@1/respond", { text: "one" }, "r1", seen)).ok);

  // One game runs steps in order without blocking another game.
  const { plugin, release } = gate();
  const { game: slow, kernel } = await newGame([plugin]);
  const quick = await kernel.create({ id: "other", plugins: [plugin.id], main: plugin.id });
  const calls = [slow.call("main@1/respond", { text: "wait" }), slow.call("main@1/respond", { text: "next" })];
  assert.equal((await quick.call("main@1/respond", { text: "hi" })).ok, true);
  release();
  await Promise.all(calls);
  assert.deepEqual(slow.steps().slice(-2).map((s) => s.shows[0]?.block), [{ type: "text", text: "wait" }, { type: "text", text: "next" }]);

  // Queued write after kernel@1/change re-enabling a plugin waits for the enable commit instead of failing eagerly.
  const { game: gOrder } = await newGame([echo, counterPlugin]);
  assert.equal((await gOrder.call("kernel@1/change", { off: [counterPlugin.id] })).ok, true);
  const [enRes, addRes] = await Promise.all([
    gOrder.call("kernel@1/change", { on: [counterPlugin.id] }),
    gOrder.call("counter@1/add", { by: 5 }),
  ]);
  assert.deepEqual([enRes.ok, addRes.ok, await value(gOrder)], [true, true, 5]);
});

test("kernel@1/change grows lists, toggles plugins, respects baton, and preserves undo/reopen invariants", async () => {
  const stored = new Map<string, string[]>();
  const book = defineContract("book@1", { methods: { names: { input: z.null(), output: z.array(z.string()), effect: "read", callers: ["plugin", "player"] } } });
  const bookPlugin = definePlugin({
    id: "test.book",
    settings: z.strictObject({ entries: z.array(z.strictObject({ id: z.string(), name: z.string() })).default([{ id: "z", name: "Zoe" }]).meta({ grows: true }), start: z.array(z.string()).default([]) }),
  }).provide(book, { names: async (_, ctx) => ctx.settings.entries.map(({ name }) => name) });
  const list = definePlugin({ id: "test.list", settings: z.strictObject({ needed: z.array(z.string()).meta({ grows: true }) }) });
  const start = (plugins: Plugin[]) => createKernel({ plugins: [memoryStorage(stored), ...plugins] });
  const game = await start([echo, counterPlugin, bookPlugin, list]).create({ id: "g", plugins: ["test.echo", "test.counter"], main: "test.echo" });
  await game.resume();
  const read = async (name: string) => ((await game.call(name, null)) as { value: unknown }).value;
  const add = (...entries: { id: string; name: string }[]) => ({ add: { "test.book": { entries } } });
  const code = async (input: object) => {
    const steps = game.steps().length;
    const r = await game.call("kernel@1/change", input as never);
    assert.equal(game.steps().length, steps);
    return !r.ok && r.error.code;
  };

  await game.call("counter@1/add", { by: 3 });
  assert.equal(await code(add({ id: "a", name: "Ann" })), "invalid_input");
  assert.ok((await game.call("kernel@1/change", { on: ["test.book"], off: ["test.counter"], ...add({ id: "a", name: "Ann" }) })).ok);
  assert.deepEqual(await read("book@1/names"), ["Zoe", "Ann"]);
  assert.deepEqual(game.plugins().map(({ on }) => on), [true, false, true, false]);
  assert.ok((await game.call("kernel@1/change", { on: ["test.list"], add: { "test.list": { needed: ["first"] } } })).ok);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.ok((await game.call("kernel@1/change", add({ id: "b", name: "Bo" }))).ok);
  assert.deepEqual(await read("book@1/names"), ["Zoe", "Ann", "Bo"]);

  assert.equal(await code(add({ id: "a", name: "Another" })), "conflict");
  assert.equal(await code({ add: { "test.book": { entries: [{ id: "c" }] } } }), "invalid_input");
  assert.equal(await code({ add: { "test.book": { start: ["late"] } } }), "not_allowed");
  assert.equal(await code({ off: ["test.echo"] }), "invalid_input");
  assert.equal(await code({ on: ["test.nobody"] }), "not_found");

  await game.call("kernel@1/change", { on: ["test.counter"] });
  assert.equal(await read("counter@1/value"), 3);
  const later = game.steps().length;
  for (let i = 0; i < 3; i++) assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.ok(game.steps().length < later);
  assert.deepEqual(game.plugins().map(({ on }) => on), [true, true, false, false]);

  await game.call("kernel@1/change", { off: ["test.counter"] });
  const without = await start([echo, bookPlugin]).open("g");
  const back = await without.call("kernel@1/undo", null);
  assert.equal(!back.ok && back.error.code, "not_found");
  assert.ok((await without.call("main@1/respond", { text: "still here" })).ok);

  // Baton holder must finish before kernel@1/change is allowed.
  const guest = definePlugin({ id: "test.guest" }).provide(main, { respond: async () => null, ...idle });
  const host = definePlugin({ id: "test.main", uses: { kernelContract } }).provide(main, {
    respond: (_, ctx) => ctx.use.kernelContract.handoff({ to: "test.guest", data: null }), ...idle,
  });
  const { game: handed } = await newGame([host, guest, counterPlugin]);
  await handed.call("main@1/respond", { text: "go" });
  const blocked = await handed.call("kernel@1/change", { off: ["test.counter"] });
  assert.equal(!blocked.ok && blocked.error.code, "conflict");
});

test("stop, forgotten child calls, follow-up retry, infinite handoff guard, and display errors", async (t) => {
  t.mock.method(console, "error", () => {});

  // Stop cancels running step and invalidates late state writes.
  let late: Promise<unknown> | undefined;
  let begun = Promise.withResolvers<AbortSignal>();
  const slow = definePlugin({ id: "test.slow", state: { n: z.int().default(0) } }).provide(main, {
    async respond(_, ctx) {
      begun.resolve(ctx.signal);
      await new Promise((r) => ctx.signal.addEventListener("abort", r)).catch(() => {});
      late = ctx.state.set("n", 1);
      return null;
    },
    ...idle,
  });
  const { game } = await newGame([slow]);
  game.stop();
  const steps = game.steps().length;
  const answer = game.call("main@1/respond", { text: "wait" });
  await begun.promise;
  game.stop();
  const r = await answer;
  assert.equal(!r.ok && r.error.code, "cancelled");
  await assert.rejects(late!, /no longer running/);
  assert.equal(game.steps().length, steps);

  // Stopping a handed-off follow-up keeps the player's step and forces resume before next seen-checked call.
  let tries = 0;
  begun = Promise.withResolvers();
  const guest = definePlugin({ id: "test.guest" }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) { tries++; begun.resolve(ctx.signal); if (tries === 1) await new Promise(() => {}); await ctx.show({ type: "text", text: "told" }); return null; },
  });
  const giver = definePlugin({ id: "test.giver", uses: { kernelContract } }).provide(main, { respond: (_, ctx) => ctx.use.kernelContract.handoff({ to: "test.guest", data: null }), ...idle });
  const { game: other } = await newGame([giver, guest]);
  const given = other.call("main@1/respond", { text: "go" });
  await begun.promise;
  const page = other.resume();
  other.stop();
  assert.ok((await given).ok);
  assert.equal(await page, undefined);
  assert.equal(tries, 1);
  const blind = await other.call("main@1/respond", { text: "next" }, "r", other.steps().at(-1)!.seq);
  assert.equal(tries, 2);
  assert.equal(!blind.ok && blind.error.code, "expired");

  // Stop after the player step is durable, before its handoff starts.
  const { game: paused } = await newGame([giver, guest]);
  const leave = paused.subscribe((event) => { if (event.type === "step") paused.stop("give"); });
  assert.ok((await paused.call("main@1/respond", { text: "go" }, "give")).ok);
  leave();
  assert.equal(tries, 2);
  assert.ok((await paused.resume())?.ok);
  assert.equal(tries, 3);

  // Unawaited child call dies with parent call.
  let release = () => {};
  const released = new Promise<void>((res) => (release = res));
  const work = defineContract("slow@1", { methods: { work: { input: z.null(), output: z.null(), effect: "write" } } });
  const worker = definePlugin({ id: "test.worker", uses: { counter } }).provide(work, {
    async work(_, ctx) { await released; await ctx.use.counter.add({ by: 1 }); return null; },
  });
  let forgotten: Promise<unknown> = Promise.resolve();
  const hasty = definePlugin({ id: "test.hasty", uses: { work } }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) { forgotten = ctx.use.work.work(null); forgotten.catch(() => {}); return null; },
  });
  const { game: h } = await newGame([hasty, worker, counterPlugin]);
  release();
  await assert.rejects(forgotten, /no longer running/);
  assert.equal(await value(h), 0);

  // Broken subscribers never turn stored steps into failures.
  const { game: disp } = await newGame([echo]);
  disp.subscribe(() => { throw new Error("display bug"); });
  disp.subscribe(async () => { throw new Error("down"); });
  assert.equal((await disp.call("main@1/respond", { text: "hi" })).ok, true);

  // Failed follow-up notifies and can be resumed; infinite handoffs abort.
  let broken = true;
  const attempts: boolean[] = [];
  const taker = definePlugin({ id: "test.taker", uses: { kernel: kernelContract } }).provide(main, {
    respond: (_, ctx) => ctx.use.kernel.handoff({ data: "again" }),
    async takeOver({ data }, ctx) {
      if (data === "again") {
        attempts.push(Boolean(ctx.step.retry));
        if (broken) throw fail("unavailable", "try later", { retryable: true });
      }
      return null;
    },
  });
  const { game: retry } = await newGame([taker, counterPlugin]);
  const failures: string[] = [];
  retry.subscribe((e) => e.type === "failed" && failures.push(e.error.message));
  const response = retry.call("main@1/respond", { text: "go" });
  const joined = retry.resume(); // A reader joins before the player's handoff commits.
  assert.equal((await response).ok, true);
  assert.equal(await joined, undefined, "the reader must not retry a later failed handoff");
  assert.deepEqual(attempts, [false]);
  assert.deepEqual(failures, ["try later"]);
  const beforeRead = retry.steps().length;
  assert.equal(await value(retry), 0);
  assert.equal(retry.steps().length, beforeRead);
  broken = false;
  assert.equal((await retry.resume())?.ok, true);
  assert.equal(await retry.resume(), undefined);
  assert.deepEqual(attempts, [false, true]);

  const loop = definePlugin({ id: "test.loop", uses: { kernel: kernelContract } }).provide(main, {
    respond: async () => null, takeOver: (_, ctx) => ctx.use.kernel.handoff({ data: null }),
  });
  const loopGame = await createKernel({ plugins: [memoryStorage(), loop] }).create({ id: "g", plugins: [loop.id], main: loop.id });
  const loopRes = await loopGame.resume();
  assert.match(loopRes && !loopRes.ok ? loopRes.error.message : "", /keep handing over/);
});

test("actors isolate stored results, cancellations and failed attempts sharing a request id", async () => {
  const attempts: [boolean, object][] = [];
  const probe = definePlugin({ id: "test.turn" }).provide(door, {
    async go(_, ctx) {
      attempts.push([!!ctx.step.retry, stepKey(ctx.signal)]);
      throw fail("unavailable", "try again");
    },
  }).provide(main, {
    ...idle,
    async respond({ text }, ctx) {
      await ctx.preview(text);
      await ctx.show({ type: "text", text: ctx.actor! });
      return null;
    },
  });
  const { game } = await newGame([probe, counterPlugin]);
  const add = (actor: string, seen?: number) => game.call("counter@1/add", { by: 1 }, "r1", seen, actor);
  const seen = game.steps().at(-1)!.seq;
  assert.deepEqual(await add("seat-a", seen), { ok: true, value: 1 });
  const stale = await add("seat-b", seen);
  assert.equal(!stale.ok && stale.error.code, "expired");
  assert.deepEqual(await add("seat-b"), { ok: true, value: 2 });
  assert.deepEqual(await add("seat-a"), { ok: true, value: 1 });
  assert.deepEqual(game.steps().slice(-2).map(s => s.call.from.id), ["seat-a", "seat-b"]);

  // Stop A once with B queued, then again with B running.
  const send = (actor: string) => game.call("main@1/respond", { text: "go" }, "shared", undefined, actor);
  const stopA = game.subscribe(e => { if (e.type === "preview") game.stop("shared", "seat-a"); });
  const [a, b] = await Promise.all([send("seat-a"), send("seat-b")]);
  stopA();
  assert.equal(!a.ok && a.error.code, "cancelled");
  assert.ok(b.ok);
  assert.deepEqual(game.steps().at(-1)!.shows[0]!.block, { type: "text", text: "seat-b" });
  // Actor-scoped stop without request cancels only that actor's queued turn without aborting another running actor.
  const stopB = game.subscribe(e => { if (e.type === "preview") game.stop(undefined, "seat-b"); });
  const [a2, b2] = await Promise.all([
    game.call("main@1/respond", { text: "keep" }, "q1", undefined, "seat-a"),
    game.call("main@1/respond", { text: "drop" }, "q2", undefined, "seat-b"),
  ]);
  stopB();
  assert.ok(a2.ok);
  assert.equal(!b2.ok && b2.error.code, "cancelled");
  assert.deepEqual(game.steps().at(-1)!.shows[0]!.block, { type: "text", text: "seat-a" });
  game.stop("early", "seat-a");
  assert.ok((await game.call("counter@1/add", { by: 1 }, "early", undefined, "seat-b")).ok);

  for (const actor of ["seat-a", "seat-b", "seat-b"]) await game.call("door@1/go", null, "retry", undefined, actor);
  assert.deepEqual(attempts.map(([retry]) => retry), [false, false, true]);
  assert.notEqual(attempts[0]![1], attempts[1]![1]);
  assert.equal(attempts[1]![1], attempts[2]![1]);
});

test("request deduplication, flaky storage recovery, every(), missing plugin, no-op writes, and model null-input tool", async () => {
  // Repeated request runs once across restarts and rejects conflicting input.
  const games = new Map<string, string[]>();
  const options = { plugins: [memoryStorage(games), echo, counterPlugin] };
  const game = await createKernel(options).create({ id: "g", plugins: [echo.id, counterPlugin.id], main: echo.id });
  assert.deepEqual(await Promise.all([game.call("counter@1/add", { by: 1 }, "r1"), game.call("counter@1/add", { by: 1 }, "r1")]), [{ ok: true, value: 1 }, { ok: true, value: 1 }]);
  const reopened = await createKernel(options).open("g");
  assert.deepEqual(reopened.steps().at(-1)!.call.from, { type: "player", id: "local" });
  assert.deepEqual(await reopened.call("counter@1/add", { by: 1 }, "r1"), { ok: true, value: 1 });
  const conflict = await reopened.call("counter@1/add", { by: 2 }, "r1");
  assert.equal(!conflict.ok && conflict.error.code, "conflict");
  assert.equal(await value(reopened), 1);

  // Store that commits then drops answer recovers cleanly without double-running.
  const flakyGames = new Map<string, string[]>();
  const inner = memoryStorage(flakyGames).provides.get(storage.name)!.methods;
  let trouble: "none" | "lost" | "down" = "none";
  const flaky = definePlugin({ id: "test.flaky", scope: "host" }).provide(storage, {
    append: async (input, ctx) => { await inner.append!(input, ctx); if (trouble !== "none") throw fail("unavailable", "no answer", { retryable: true }); return null; },
    read: async (input, ctx) => { if (trouble === "down") throw fail("unavailable", "no answer", { retryable: true }); return (await inner.read!(input, ctx)) as Step[]; },
    list: async () => [], rename: async () => null, remove: async () => null,
  });
  const fg = await createKernel({ plugins: [flaky, echo, counterPlugin] }).create({ id: "g", plugins: [echo.id, counterPlugin.id], main: echo.id });
  await fg.resume();
  trouble = "lost";
  assert.deepEqual(await fg.call("counter@1/add", { by: 1 }, "r1"), { ok: true, value: 1 });
  trouble = "down";
  assert.equal((await fg.call("counter@1/add", { by: 1 }, "r2")).ok, false);
  assert.equal((await fg.call("counter@1/add", { by: 1 }, "r3")).ok, false);
  trouble = "none";
  assert.deepEqual(await fg.call("counter@1/add", { by: 1 }, "r2"), { ok: true, value: 2 });
  assert.equal(await value(fg), 2);
  assert.equal(flakyGames.get("g")!.length, fg.steps().length);

  // every() calls all providers or none.
  const listener = (id: string) => definePlugin({ id, state: { n: z.int().default(0) } }).provide(counter, { ...(counterPlugin.provides.get(counter.name)!.methods as any) });
  const teller = definePlugin({ id: "test.teller", uses: { counters: every(counter) } }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) {
      const vals = [];
      for (const [i, one] of ctx.use.counters.entries()) vals.push(await one.add({ by: i + 1 }));
      await ctx.show({ type: "text", text: vals.join() || "nobody" });
      return null;
    },
  });
  const said = async (ps: Plugin[]) => (await newGame([teller, ...ps])).game.steps().at(-1)!.shows[0]!.block;
  assert.deepEqual(await said([]), { type: "text", text: "nobody" });
  assert.deepEqual(await said([listener("test.a"), listener("test.b")]), { type: "text", text: "1,2" });

  // Missing plugin prevents open.
  const needGames = new Map<string, string[]>();
  const needy = definePlugin({ id: "test.needy", uses: { counter } }).provide(main, { respond: async () => null, ...idle });
  await createKernel({ plugins: [memoryStorage(needGames), needy, counterPlugin] }).create({ id: "g", plugins: [needy.id, counterPlugin.id], main: needy.id });
  await assert.rejects(createKernel({ plugins: [memoryStorage(needGames), needy] }).open("g"), /test.counter is not installed/);

  // Result-only write leaves no step/undo; model calls null-input tool with {}.
  let tries = 0;
  const ask = definePlugin({ id: "test.ask" }).provide(door, {
    async go(_, ctx) {
      if (tries === 2) await ctx.preview("Transient");
      return ++tries;
    },
  });
  const { game: gNoop } = await newGame([echo, ask]);
  const seen = gNoop.steps().at(-1)!.seq;
  const events: string[] = [];
  gNoop.subscribe((e) => events.push(e.type === "event" ? e.kind : e.type));
  for (const v of [1, 2]) assert.deepEqual(await gNoop.call("door@1/go", null, "ask", seen), { ok: true, value: v });
  assert.deepEqual(events, []);
  assert.deepEqual(await gNoop.call("door@1/go", null, "preview", seen), { ok: true, value: 3 });
  assert.deepEqual(events, ["preview", "step_unchanged"]);
  assert.equal(gNoop.steps().at(-1)!.seq, seen);
  assert.equal(gNoop.canUndo(), false);
  assert.ok((await gNoop.call("main@1/respond", { text: "go" }, "go", seen)).ok);

  const warm = defineContract("warm@1", { methods: { up: { input: z.null(), output: z.null(), effect: "write", callers: ["model"] } } });
  let warmed = 0;
  const stove = definePlugin({ id: "test.stove" }).provide(warm, { async up(i) { assert.equal(i, null); warmed++; return null; } });
  const keeper = definePlugin({ id: "test.keeper", uses: { kernel: kernelContract } }).provide(main, {
    ...idle,
    async respond(_, ctx) {
      const [tool] = await ctx.use.kernel.tools(null);
      assert.equal((tool!.input as { type: string }).type, "object");
      await ctx.use.kernel.useTool({ name: tool!.name, input: {} });
      return null;
    },
  });
  assert.deepEqual(await (await newGame([keeper, stove])).game.call("main@1/respond", { text: "go" }), { ok: true, value: null });
  assert.equal(warmed, 1);
});

test("i18n translation, BCP-47 fallback, shortId uniqueness, missing text/bad language, and debug hook", async (t) => {
  const texts = {
    "test.texts": {
      en: { wolves: "{n, plural, one {# wolf} other {# wolves}} near {place}", bye: "Bye", rules: "Write in {language}." },
      ru: { wolves: "{n, plural, one {# \u0432\u043e\u043b\u043a} few {# \u0432\u043e\u043b\u043a\u0430} other {# \u0432\u043e\u043b\u043a\u043e\u0432}} \u0440\u044f\u0434\u043e\u043c: {place}" },
      "zh-Hant": { wolves: "{place}\u9644\u8fd1\u6709 {n} \u96bb\u72fc" },
      ar: { wolves: "{n, plural, two {\u0630\u0626\u0628\u0627\u0646} few {# \u0630\u0626\u0627\u0628} other {# \u0630\u0626\u0628}}" },
    },
  };
  const plugin = definePlugin({ id: "test.texts", state: { prompt: z.string().default("") } }).provide(main, {
    respond: async () => null,
    async takeOver(_, ctx) {
      await ctx.state.set("prompt", ctx.t("rules", { language: ctx.language }));
      for (const n of [1, 3, 5]) await ctx.show({ type: "text", text: { key: "wolves", values: { n, place: "Dover" } } });
      await ctx.show({ type: "text", text: { key: "bye" } });
      return null;
    },
  });
  const game = await createKernel({ plugins: [memoryStorage(), plugin], texts }).create({ id: "g", plugins: [plugin.id], main: plugin.id, language: "ru" });
  await game.resume();
  const { shows, changes } = game.steps().at(-1)!;
  const read = (lang?: string) => shows.map((s) => { const b = game.render(s, lang); return b.type === "text" ? b.text : ""; });
  assert.deepEqual(read(), ["1 \u0432\u043e\u043b\u043a \u0440\u044f\u0434\u043e\u043c: Dover", "3 \u0432\u043e\u043b\u043a\u0430 \u0440\u044f\u0434\u043e\u043c: Dover", "5 \u0432\u043e\u043b\u043a\u043e\u0432 \u0440\u044f\u0434\u043e\u043c: Dover", "Bye"]);
  assert.deepEqual(read("en-GB").slice(0, 2), ["1 wolf near Dover", "3 wolves near Dover"]);
  assert.equal(read("zh-TW")[0], "Dover\u9644\u8fd1\u6709 1 \u96bb\u72fc");
  assert.match(read("ar")[1]!, /\u0630\u0626\u0627\u0628/);
  assert.equal(read("sw")[0], "1 wolf near Dover");
  assert.equal(changes.find((c) => c.key === "prompt")?.value, "Write in ru.");

  const langs = { en: { x: "en" }, "pt-BR": { x: "pt-BR" }, "zh-CN": { x: "zh-CN" }, sr: { x: "sr" } };
  const found = (lang: string) => translate(langs, lang, "x");
  assert.equal(found("pt-br"), "pt-BR");
  assert.equal(found("pt"), "pt-BR");
  assert.equal(found("zh-Hans-CN-u-ca-chinese"), "zh-CN");
  assert.equal(found("sr-Latn-RS"), "sr");
  assert.equal(translate({ ...langs, "zh-Hant": { x: "zh-Hant" } }, "zh-Hant-CN", "x"), "zh-Hant");
  assert.equal(found("qaa"), "en");
  assert.throws(() => found("zh_CN"), /language tag/);

  assert.match(shortId("quest"), /^quest-[2-9a-z]{4}$/);
  const same = () => 0.5;
  const first = shortId("npc", undefined, same);
  assert.equal(shortId("npc", (id) => id === first, same).length, first.length + 1);

  const typo = definePlugin({ id: "test.typo" }).provide(main, { ...idle, async respond(_, ctx) { await ctx.show({ type: "text", text: { key: "typo" } }); return null; } });
  const rTypo = await (await newGame([typo])).game.call("main@1/respond", { text: "hi" });
  assert.match(rTypo.ok ? "" : rTypo.error.message, /has no text "typo"/);
  await assert.rejects(createKernel({ plugins: [memoryStorage(), echo] }).create({ id: "g", plugins: [echo.id], main: echo.id, language: "not a tag" }), /language tag/);

  // Debug plugin sees nested calls even when it throws.
  const calls: [number, number | null, string, boolean][] = [];
  const recorder = definePlugin({ id: "test.debug", scope: "host" }).provide(debug, {
    async record({ id, parent, name, result }) { calls.push([id, parent, name, (result as { ok: boolean }).ok]); throw new Error("disk full"); },
  });
  const errors = t.mock.method(console, "error", () => {});
  const caller = definePlugin({ id: "test.caller", uses: { counter } }).provide(main, {
    respond: async () => null, async takeOver(_, ctx) { await ctx.use.counter.addThenFail(null).catch(() => {}); return null; },
  });
  const dg = await createKernel({ plugins: [memoryStorage(), recorder, caller, counterPlugin] }).create({ id: "g", plugins: [caller.id, counterPlugin.id], main: caller.id });
  assert.equal((await dg.resume())?.ok, true);
  assert.deepEqual(calls, [[1, 0, "counter@1/addThenFail", false], [0, null, "main@1/takeOver", true]]);
  assert.equal(errors.mock.callCount(), 2);
});

test("settings validation, player settings change/undo/branch/restore, and outer-false metadata overrides", async () => {
  let parses = 0;
  const schema = z.strictObject({ title: z.string(), limit: z.int().default(3), tags: z.array(z.string()).default(["a"]) })
    .refine(({ limit }) => { parses++; return limit > 0; }, "limit must be positive");
  const seen: unknown[] = [];
  const cfg = definePlugin({ id: "test.cfg", settings: schema }).provide(main, {
    ...idle, async respond(_, ctx) { seen.push(structuredClone(ctx.settings)); ctx.settings.tags.push("mutated"); return null; },
  });
  const opt = definePlugin({ id: "test.opt", settings: z.object({ n: z.int().default(7) }) }).provide(door, { go: async (_, ctx) => ctx.settings.n });
  const plain = definePlugin({ id: "test.plain" }).provide(main, { ...idle, async respond(_, ctx) { seen.push(ctx.settings); return null; } });
  const games = new Map<string, string[]>();
  const k = createKernel({ plugins: [memoryStorage(games), cfg, opt, plain] });

  const badConfigs: [Omit<Parameters<typeof k.create>[0], "id">, RegExp][] = [
    [{ plugins: [cfg.id], main: cfg.id, settings: { [cfg.id]: { title: "T", tags: [1] as never } } }, /test\.cfg.*tags\.0/],
    [{ plugins: [cfg.id], main: cfg.id, settings: { [cfg.id]: { title: "T", limit: 0 } } }, /limit must be positive/],
    [{ plugins: [cfg.id], main: cfg.id }, /test\.cfg.*title/],
    [{ plugins: [plain.id], main: plain.id, settings: { [cfg.id]: { title: "T" } } }, /test\.cfg/],
    [{ plugins: [plain.id], main: plain.id, settings: { [plain.id]: { extra: 1 } } }, /test\.plain.*extra/],
  ];
  for (const [opts, pattern] of badConfigs) {
    await assert.rejects(k.create({ id: "bad", ...opts }), { code: "invalid_input", message: pattern });
  }
  assert.equal(games.size, 0);

  parses = 0;
  const g = await k.create({ id: "ok", plugins: [cfg.id, opt.id], main: cfg.id, settings: { [cfg.id]: { title: "Fog" } } });
  assert.deepEqual(g.steps()[0]!.changes.find((c) => c.key === "settings")?.value, { [cfg.id]: { title: "Fog" } });
  await g.resume();
  await g.call("main@1/respond", { text: "1" });
  await g.call("main@1/respond", { text: "2" });
  assert.deepEqual(seen, [{ title: "Fog", limit: 3, tags: ["a"] }, { title: "Fog", limit: 3, tags: ["a"] }]);
  assert.equal(parses, 2);
  assert.deepEqual(await g.call("door@1/go", null), { ok: true, value: 7 });
  seen.length = 0;
  const bare = await k.create({ id: "bare", plugins: [plain.id], main: plain.id });
  await bare.resume();
  await bare.call("main@1/respond", { text: "hi" });
  assert.deepEqual(seen, [{}]);

  // Player settings + outer-false metadata overrides + undo/branch/reopen/restore.
  const stored = new Map<string, string[]>();
  const inspect = defineContract("inspect@1", {
    methods: {
      read: { input: z.null(), output: z.json(), effect: "read", callers: ["player"] },
      lists: { input: z.null(), output: z.array(z.string()), effect: "read", callers: ["player"] },
    },
  });
  const tuned = definePlugin({
    id: "test.tuned",
    uses: { kernel: kernelContract },
    settings: z.strictObject({
      tone: z.enum(["calm", "tense", "bold"]).default("calm").meta({ player: true }),
      pacing: z.int().min(1).max(5).meta({ player: true }).default(3),
      fixed: z.string().default("locked"),
      lockedDefault: z.string().meta({ player: true }).default("fixed").meta({ player: false }),
      lockedOpt: z.string().meta({ player: true }).optional().meta({ player: false }),
      inherited: z.string().meta({ player: true }).default("ok").describe("Label"),
      closedList: z.array(z.string()).meta({ grows: true }).default([]).meta({ grows: false }),
      openList: z.array(z.string()).meta({ grows: true }).default([]),
    }).refine((s) => !(s.tone === "bold" && s.pacing === 1), "bold needs faster pacing"),
  }).provide(inspect, {
    read: async (_, ctx) => ctx.settings,
    lists: async (_, ctx) => (await ctx.use.kernel.additions(null)).map((i) => i.list),
  });
  const makeK = () => createKernel({ plugins: [memoryStorage(stored), echo, tuned, plain] });
  const k2 = makeK();
  await assert.rejects(k2.create({ id: "bad", plugins: [echo.id, tuned.id], main: echo.id, with: [{ set: { [tuned.id]: { fixed: "no" } } }] }), { code: "not_allowed" });
  assert.equal(stored.size, 0);

  const gp = await k2.create({ id: "g", plugins: [echo.id, tuned.id], main: echo.id, with: [{ set: { [tuned.id]: { tone: "tense" } } }] });
  await gp.resume();
  const readSettings = async (target = gp) => ((await target.call("inspect@1/read", null)) as { value: Record<string, unknown> }).value;
  assert.deepEqual(await gp.call("inspect@1/lists", null), { ok: true, value: ["openList"] });
  assert.equal((await readSettings()).tone, "tense");

  for (const [input, code] of [
    [{ set: { [tuned.id]: { pacing: 4, fixed: "hack" } } }, "not_allowed"],
    [{ set: { [tuned.id]: { unknown: 1 } } }, "not_allowed"],
    [{ set: { [tuned.id]: { lockedDefault: "changed" } } }, "not_allowed"],
    [{ set: { [tuned.id]: { lockedOpt: "changed" } } }, "not_allowed"],
    [{ add: { [tuned.id]: { closedList: ["x"] } } }, "not_allowed"],
    [{ set: { [tuned.id]: { tone: "loud" } } }, "invalid_input"],
    [{ set: { [tuned.id]: { pacing: 99 } } }, "invalid_input"],
    [{ set: { [tuned.id]: { tone: "bold", pacing: 1 } } }, "invalid_input"],
    [{ set: { [plain.id]: { tone: "calm" } } }, "invalid_input"],
    [{ set: { "test.missing": { tone: "calm" } } }, "invalid_input"],
    [{ on: [plain.id], set: { [plain.id]: { any: true } } }, "not_allowed"],
    [{ off: [tuned.id], set: { [tuned.id]: { tone: "calm" } } }, "invalid_input"],
  ] as const) {
    const stepsBefore = gp.steps().length;
    const res = await gp.call("kernel@1/change", input as never);
    assert.equal(!res.ok && res.error.code, code, JSON.stringify(res));
    assert.equal(gp.steps().length, stepsBefore);
  }

  const baseSeq = gp.steps().at(-1)!.seq;
  assert.ok((await gp.call("kernel@1/change", { set: { [tuned.id]: { tone: "bold", pacing: 5, inherited: "yes" } }, add: { [tuned.id]: { openList: ["ok"] } } })).ok);
  const boldSeq = gp.steps().at(-1)!.seq;
  assert.deepEqual(await readSettings(), { tone: "bold", pacing: 5, fixed: "locked", lockedDefault: "fixed", inherited: "yes", closedList: [], openList: ["ok"] });
  assert.ok((await gp.call("kernel@1/undo", null)).ok);
  assert.equal((await readSettings()).tone, "tense");
  assert.ok((await gp.call("kernel@1/goto", { step: baseSeq })).ok);
  assert.ok((await gp.call("kernel@1/change", { set: { [tuned.id]: { tone: "calm", pacing: 2 } } })).ok);
  const calmSeq = gp.steps().at(-1)!.seq;
  assert.ok((await gp.call("kernel@1/goto", { step: boldSeq })).ok);
  assert.equal((await readSettings()).tone, "bold");
  assert.ok((await gp.call("kernel@1/goto", { step: calmSeq })).ok);
  assert.equal((await readSettings(await makeK().open("g"))).tone, "calm");
  const copy = await makeK().restore("copy", await k2.save("g"));
  assert.ok((await copy.call("kernel@1/goto", { step: boldSeq })).ok);
  assert.equal((await readSettings(copy)).tone, "bold");
});

test("save, restore, delete, and missing-plugin/tampered-save rejections", async () => {
  const { game, kernel } = await newGame([echo, counterPlugin]);
  await game.call("counter@1/add", { by: 1 });
  await game.call("counter@1/add", { by: 2 });
  await game.call("kernel@1/undo", null);
  const steps = await kernel.save("g");
  assert.equal(steps.length, 5);
  await assert.rejects(kernel.restore("g", steps), { code: "conflict" });

  const twin = await kernel.restore("twin", steps);
  assert.equal(await value(twin), 1);
  await twin.call("counter@1/add", { by: 5 });
  assert.equal(await value(game), 1);

  await assert.rejects(kernel.restore("bad", []), { code: "invalid_input" });
  await assert.rejects(kernel.restore("bad", steps.slice(1)), { code: "invalid_input" });
  const elsewhere = createKernel({ plugins: [memoryStorage(), echo] });
  await assert.rejects(elsewhere.restore("g", steps), { code: "not_found" });
  assert.deepEqual(await elsewhere.list(), []);

  await kernel.remove("g");
  assert.deepEqual((await kernel.list()).map((g) => g.game), ["twin"]);
  await assert.rejects(kernel.open("g"), { code: "not_found" });
  const late = await game.call("counter@1/add", { by: 1 });
  assert.equal(!late.ok && late.error.code, "not_found");
  await kernel.restore("g", steps);
});

test("scene views, sound blocks, and sound-only focus vs real focus choices", async () => {
  const stored = new Map<string, string[]>();
  const stage = definePlugin({
    id: "test.stage",
    state: { place: z.string().default("dock"), cast: z.array(z.string()).default(["ada"]), track: z.string().default("w/rain.ogg"), choosing: z.boolean().default(false) },
  })
    .provide(main, {
      ...idle,
      async respond({ text }, ctx) {
        if (text === "bad-sound") { await ctx.show({ type: "sound", asset: "" }); return null; }
        if (text === "choose") { await ctx.state.set("choosing", true); return null; }
        await ctx.state.set("place", text);
        await ctx.state.set("cast", ["ada", "bo"]);
        await ctx.state.set("track", `w/${text}.ogg`);
        await ctx.show({ type: "sound", asset: `w/${text}-sfx.ogg` });
        await ctx.show({ type: "sound", asset: `w/${text}.ogg`, loop: true });
        return null;
      },
    })
    .provide(view, {
      async show(_, ctx) {
        const place = await ctx.state.get("place");
        const cast = await ctx.state.get("cast");
        const choosing = await ctx.state.get("choosing");
        return [
          { place: "scene" as const, block: { type: "card" as const, title: { key: place }, image: `w/${place}.webp` } },
          ...cast.map((p) => ({ place: "scene" as const, block: { type: "card" as const, title: p, image: `w/${p}.webp` } })),
          { place: "focus" as const, block: { type: "sound" as const, asset: await ctx.state.get("track"), loop: true } },
          ...(choosing ? [{ place: "focus" as const, block: { type: "choices" as const, options: [{ label: "Act", call: "main@1/respond", input: { text: "done" } }] } }] : []),
          { place: "ideas" as const, block: { type: "choices" as const, options: [{ label: "Look", call: "main@1/respond", input: { text: "look" } }] } },
        ];
      },
    });
  const texts = { [stage.id]: { en: { dock: "Harbour", tavern: "Tavern", tower: "Tower" }, zh: { dock: "\u7801\u5934", tavern: "\u9152\u9986" } } };
  const makeK = () => createKernel({ plugins: [memoryStorage(stored), stage], texts });
  const kernel = makeK();
  const game = await kernel.create({ id: "g", plugins: [stage.id], main: stage.id });
  await game.resume();

  // Sound-only focus keeps ideas visible; scene localizes across en/zh.
  const initViews = await game.views();
  assert.equal(initViews.filter((v) => v.place === "focus").length, 1);
  assert.equal(initViews.filter((v) => v.place === "ideas").length, 1);
  assert.deepEqual(initViews.filter((v) => v.place === "scene").map((v) => game.render(v, "en")), [
    { type: "card", title: "Harbour", image: "w/dock.webp", rows: [] },
    { type: "card", title: "ada", image: "w/ada.webp", rows: [] },
  ]);
  const zhFirst = game.render(initViews.find((v) => v.place === "scene")!, "zh");
  assert.equal(zhFirst.type === "card" && zhFirst.title, "\u7801\u5934");

  // Empty sound asset rejected with no step stored.
  const beforeBad = game.steps().length;
  const bad = await game.call("main@1/respond", { text: "bad-sound" });
  assert.equal(!bad.ok && bad.error.code, "invalid_input");
  assert.equal(game.steps().length, beforeBad);

  // Real focus choices hide ideas while keeping scene visible.
  assert.ok((await game.call("main@1/respond", { text: "choose" })).ok);
  const fViews = await game.views();
  assert.equal(fViews.filter((v) => v.place === "scene").length, 2);
  assert.equal(fViews.filter((v) => v.place === "ideas").length, 0);

  // Transition, sound default/explicit loop, undo, branch, reopen, restore.
  const baseSeq = game.steps().at(-1)!.seq;
  assert.ok((await game.call("main@1/respond", { text: "tavern" })).ok);
  const tavernSeq = game.steps().at(-1)!.seq;
  const shown = game.steps().at(-1)!.shows.map((s) => game.render(s, "zh"));
  assert.deepEqual(shown, [{ type: "sound", asset: "w/tavern-sfx.ogg", loop: false }, { type: "sound", asset: "w/tavern.ogg", loop: true }]);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal(game.render((await game.views())[0]!).type === "card" && (game.render((await game.views())[0]!) as { title: string }).title, "Harbour");
  assert.ok((await game.call("kernel@1/goto", { step: baseSeq })).ok);
  assert.ok((await game.call("main@1/respond", { text: "tower" })).ok);
  assert.ok((await game.call("kernel@1/goto", { step: tavernSeq })).ok);
  const reopened = await makeK().open("g");
  assert.deepEqual(reopened.steps().find((s) => s.seq === tavernSeq)!.shows.map((s) => s.block), shown);
  const restored = await makeK().restore("copy", await kernel.save("g"));
  assert.deepEqual((await restored.views()).filter((v) => v.place === "scene").map((v) => restored.render(v)), [
    { type: "card", title: "Tavern", image: "w/tavern.webp", rows: [] },
    { type: "card", title: "ada", image: "w/ada.webp", rows: [] },
    { type: "card", title: "bo", image: "w/bo.webp", rows: [] },
  ]);
});

test("choice layouts can only reference existing options and nodes", () => {
  const option = { label: "Go", call: "main@1/respond", input: { text: "go" } };
  const choices = { type: "choices", options: [option] };
  const node = { x: 0, y: 100, label: "Dock", option: 0 };
  const spatial = { kind: "spatial", nodes: [node, { x: 50, y: 50, label: "Here", current: true }] };
  for (const layout of [{ kind: "grid" }, { kind: "grid", columns: 4 }, { kind: "hand" }, { ...spatial, edges: [[0, 1]] }]) {
    assert.ok(blockSchema.safeParse({ ...choices, layout }).success);
  }
  for (const layout of [
    { kind: "grid", columns: 1 }, { kind: "grid", columns: 5 }, { kind: "hand", call: option.call },
    { ...spatial, nodes: [] }, { ...spatial, nodes: Array(41).fill(node) },
    { ...spatial, nodes: [node, { x: 50, y: 50, label: "Dup", option: 0 }] },
    ...[{ x: -1 }, { y: 101 }, { option: -1 }, { option: 1 }, { input: null }, { call: option.call }]
      .map((patch) => ({ ...spatial, nodes: [{ ...node, ...patch }] })),
    ...[[[0, 0]], [[0, 2]], [[2, 0]], [[-1, 0]], Array(81).fill([0, 1])].map((edges) => ({ ...spatial, edges })),
  ]) assert.equal(blockSchema.safeParse({ ...choices, layout }).success, false, JSON.stringify(layout));
  assert.equal(blockSchema.safeParse({ ...choices, options: [{ ...option, image: "" }] }).success, false);
});

test("form blocks and card.media enforce validation, view-only/non-kernel, safe URLs, i18n, and tamper-proof restore", async () => {
  const baseForm = { type: "form", submit: "Go", call: "a@1/run", fields: [{ kind: "text", name: "q", label: "Q" }] };
  assert.equal(blockSchema.safeParse(baseForm).success, true);
  for (const badForm of [
    { ...baseForm, nest: "__proto__" }, { ...baseForm, nest: "constructor" }, { ...baseForm, nest: "prototype" },
    { ...baseForm, fields: [{ kind: "text", name: "toString", label: "Q" }] },
    { ...baseForm, fields: [{ kind: "text", name: "__proto__", label: "Q" }] },
    { ...baseForm, fields: [{ kind: "text", name: "prototype", label: "Q" }] },
    { ...baseForm, input: JSON.parse('{"__proto__":1}') },
    { ...baseForm, input: { constructor: 1 } }, { ...baseForm, input: { prototype: 1 } },
    { ...baseForm, fields: [{ kind: "number", name: "n", label: "N", value: 5, min: 10, max: 5 }] },
    { ...baseForm, fields: [{ kind: "text", name: "dup", label: "A" }, { kind: "text", name: "dup", label: "B" }] },
  ]) assert.equal(blockSchema.safeParse(badForm).success, false);

  for (const media of [
    { kind: "image" as const, src: "w/pic.webp", alt: "Harbor", title: "Dock" },
    { kind: "audio" as const, src: "w/bell.ogg", title: "Fog Bell" },
    { kind: "video" as const, src: "a_12345678", alt: "Cutscene" },
    { kind: "web" as const, src: "https://example.com/map?x=1", title: "World Map" },
    { kind: "web" as const, src: "http://example.org/notes" },
  ]) assert.equal(blockSchema.safeParse({ type: "card", title: "Media", media }).success, true);

  for (const badSrc of [
    "javascript:alert(1)", "JAVASCRIPT:void(0)", "data:text/html,<h1>x</h1>", "vbscript:msgbox(1)",
    "file:///etc/passwd", "//evil.example/a", "http:relative", "https://", " https://example.com",
  ]) assert.equal(blockSchema.safeParse({ type: "card", title: "Bad", media: { kind: "web", src: badSrc } }).success, false, badSrc);

  const choices = {
    type: "choices" as const,
    options: [{ label: { key: "sub" }, description: { key: "n_note" }, image: "w/pic.webp", call: "main@1/respond", input: { text: "x" } }],
    layout: { kind: "spatial" as const, nodes: [{ x: 20, y: 80, label: { key: "t" }, option: 0 }] },
  };
  // Interactive blocks belong only in views.
  const badShow = definePlugin({ id: "test.badformshow" }).provide(main, {
    ...idle, async respond({ text }, ctx) {
      await ctx.show(text === "choices" ? choices : { type: "form", submit: "Go", call: "a@1/run", fields: [{ kind: "text", name: "q", label: "Q" }] });
      return null;
    },
  });
  const { game } = await newGame([badShow]);
  for (const text of ["form", "choices"]) {
    const rShow = await game.call("main@1/respond", { text });
    assert.equal(!rShow.ok && rShow.error.code, "invalid_input");
  }

  const badView = definePlugin({ id: "test.badformview" }).provide(main, { ...idle, respond: async () => null }).provide(view, {
    show: async () => [{ place: "panel" as const, block: { type: "form" as const, submit: "Hack", call: "kernel@1/change", fields: [{ kind: "text" as const, name: "q", label: "Q" }] } }],
  });
  await assert.rejects((await newGame([badView])).game.views(), /may not offer calls to kernel@1/);

  // Focus form hides ideas + localizes all fields; card.media localizes title/alt; tampered saves fail restore.
  const texts = {
    "test.blocks": {
      en: { t: "Title", sub: "Submit", n_lbl: "Count", n_note: "Note", s_lbl: "Mode", o1: "One", q_lbl: "Query", q_ph: "Type here", card: "Broadcast", link_t: "Harbor Guide", link_a: "External chart" },
      zh: { t: "\u6807\u9898", sub: "\u63d0\u4ea4", n_lbl: "\u6570\u91cf", n_note: "\u8bf4\u660e", s_lbl: "\u6a21\u5f0f", o1: "\u9009\u9879\u4e00", q_lbl: "\u641c\u7d22", q_ph: "\u8bf7\u8f93\u5165", card: "\u5e7f\u64ad", link_t: "\u6e2f\u53e3\u6307\u5357", link_a: "\u5916\u90e8\u6d77\u56fe" },
    },
  };
  const blocksPlugin = definePlugin({ id: "test.blocks" })
    .provide(main, {
      ...idle,
      async respond(_, ctx) {
        await ctx.show({ type: "card", title: { key: "card" }, media: { kind: "web", src: "https://example.com/guide", title: { key: "link_t" }, alt: { key: "link_a" } } });
        return null;
      },
    })
    .provide(view, {
      show: async () => [
        {
          place: "focus" as const,
          block: {
            type: "form" as const, title: { key: "t" }, submit: { key: "sub" }, call: "main@1/respond", nest: "data", inline: true, budget: { total: 5, exact: false },
            fields: [
              { kind: "number" as const, name: "count", label: { key: "n_lbl" }, value: 2, min: 0, max: 5, note: { key: "n_note" } },
              { kind: "select" as const, name: "mode", label: { key: "s_lbl" }, value: "a", options: [{ value: "a", label: { key: "o1" } }] },
              { kind: "text" as const, name: "q", label: { key: "q_lbl" }, placeholder: { key: "q_ph" } },
            ],
          },
        },
        { place: "focus" as const, block: choices },
        { place: "ideas" as const, block: { type: "choices" as const, options: [{ label: "Idea", call: "main@1/respond", input: { text: "x" } }] } },
      ],
    });
  const k = createKernel({ plugins: [memoryStorage(), blocksPlugin], texts });
  const g = await k.create({ id: "b1", plugins: [blocksPlugin.id], main: blocksPlugin.id, language: "en" });
  const views = await g.views();
  assert.equal(views.some((v) => v.place === "ideas"), false);
  assert.deepEqual(g.render(views[0]!, "en"), {
    type: "form", title: "Title", submit: "Submit", call: "main@1/respond", input: {}, nest: "data", inline: true, budget: { total: 5, exact: false },
    fields: [
      { kind: "number", name: "count", label: "Count", value: 2, min: 0, max: 5, step: 1, note: "Note" },
      { kind: "select", name: "mode", label: "Mode", value: "a", options: [{ value: "a", label: "One" }] },
      { kind: "text", name: "q", label: "Query", value: "", placeholder: "Type here" },
    ],
  });
  const zhForm = g.render(views[0]!, "zh");
  assert.equal(zhForm.type === "form" && zhForm.title, "\u6807\u9898");
  assert.equal(zhForm.type === "form" && zhForm.submit, "\u63d0\u4ea4");
  assert.equal(zhForm.type === "form" && zhForm.fields[0]!.kind === "number" && zhForm.fields[0]!.note, "\u8bf4\u660e");
  assert.equal(zhForm.type === "form" && zhForm.fields[1]!.kind === "select" && zhForm.fields[1]!.options[0]!.label, "\u9009\u9879\u4e00");
  assert.equal(zhForm.type === "form" && zhForm.fields[2]!.kind === "text" && zhForm.fields[2]!.placeholder, "\u8bf7\u8f93\u5165");
  assert.equal(renderBlock(views[0]!.block, (txt) => (typeof txt === "string" ? txt : txt.key)).type, "form");

  assert.equal((await g.call("main@1/respond", { text: "show" })).ok, true);
  const shown = g.steps().at(-1)!.shows[0]!;
  assert.deepEqual(g.render(shown, "en"), { type: "card", title: "Broadcast", rows: [], media: { kind: "web", src: "https://example.com/guide", title: "Harbor Guide", alt: "External chart" } });
  assert.deepEqual(g.render(shown, "zh"), { type: "card", title: "\u5e7f\u64ad", rows: [], media: { kind: "web", src: "https://example.com/guide", title: "\u6e2f\u53e3\u6307\u5357", alt: "\u5916\u90e8\u6d77\u56fe" } });

  const baseSteps = await k.save("b1");
  const restored = await k.restore("copy", baseSteps);
  const restoredView = (await restored.views())[1]!;
  assert.deepEqual(restoredView.block, choices);
  for (const words of ["en", "zh"] as const) {
    const { sub, n_note, t } = texts["test.blocks"][words];
    assert.deepEqual(restored.render(restoredView, words), {
      type: "choices", options: [{ ...choices.options[0], label: sub, description: n_note }],
      layout: { kind: "spatial", nodes: [{ ...choices.layout.nodes[0], label: t }] },
    });
  }
  for (const forbidden of [
    { type: "form" as const, submit: "Go", call: "main@1/respond", input: {}, inline: false, fields: [{ kind: "text" as const, name: "q", label: "Q", value: "" }] },
    choices,
  ]) {
    const tampered = structuredClone(baseSteps);
    tampered[0]!.shows.push({ plugin: blocksPlugin.id, block: forbidden });
    await assert.rejects(() => k.restore("bad-shows", tampered), { code: "invalid_input" });
  }
  const badMedia = structuredClone(baseSteps);
  const card = badMedia.at(-1)!.shows[0]!.block;
  if (card.type === "card" && card.media) card.media.src = "javascript:alert(1)";
  await assert.rejects(() => k.restore("m-bad", badMedia), { code: "invalid_input" });
});

test("nested calls inherit the actor across saved handoffs, while views use only the viewer", async () => {
  const identity = defineContract("identity@1", { methods: {
    read: { input: z.null(), output: z.string(), effect: "read", callers: ["plugin", "player"] },
  } });
  const reader = definePlugin({ id: "test.reader" }).provide(identity, {
    async read(_, ctx) {
      assert.equal(Reflect.set(ctx, "actor", "fake"), false);
      assert.equal(Reflect.set(ctx, "viewer", "fake"), false);
      return `${ctx.actor ?? "-"}:${ctx.viewer ?? "-"}`;
    },
  });
  const director = definePlugin({ id: "test.director", uses: { identity, kernelContract } })
    .provide(main, {
      respond: (_, ctx) => ctx.use.kernelContract.handoff({ data: { actor: "fake" } }),
      async takeOver(_, ctx) {
        await ctx.preview("taking over");
        await ctx.show({ type: "text", text: await ctx.use.identity.read(null) });
        return null;
      },
    })
    .provide(view, {
      async show(input, ctx) {
        assert.equal(input, null);
        const text = await ctx.use.identity.read(null);
        return [{ place: ctx.viewer === "seat-a" ? "focus" : "panel", block: { type: "text", text } } as const];
      },
    });
  const { game, kernel } = await newGame([director, reader, counterPlugin]);
  assert.deepEqual(game.steps().at(-1)!.shows[0]!.block, { type: "text", text: "-:-" });
  assert.deepEqual(await game.call("identity@1/read", null), { ok: true, value: "local:-" });
  assert.deepEqual(await game.call("identity@1/read", null, undefined, undefined, "seat-b"), { ok: true, value: "seat-b:-" });
  for (const id of ["", " ", " padded", "x".repeat(65), "__proto__", "constructor", "prototype"]) {
    const invalid = await game.call("identity@1/read", null, undefined, undefined, id);
    assert.equal(!invalid.ok && invalid.error.code, "invalid_input");
    assert.throws(() => game.stop("give", id), { code: "invalid_input" });
    await assert.rejects(game.views(id), { code: "invalid_input" });
  }
  for (const viewer of [undefined, "seat-a", "seat-b"]) {
    assert.deepEqual(await game.views(viewer), [{
      plugin: director.id, place: viewer === "seat-a" ? "focus" : "panel", block: { type: "text", text: `-:${viewer ?? "local"}` },
    }]);
  }
  assert.equal(view.methods.show.input.safeParse({ viewer: "seat-b" }).success, false);

  const leave = game.subscribe(e => { if (e.type === "step") game.stop("give", "seat-a"); });
  assert.ok((await game.call("main@1/respond", { text: "go" }, "give", undefined, "seat-a")).ok);
  leave();
  const step = game.steps().at(-1)!;
  assert.deepEqual(step.call.from, { type: "player", id: "seat-a" });
  const saved = await kernel.save(game.id);
  const copy = await kernel.restore("copy", saved);
  assert.ok((await copy.resume())?.ok);
  const handoff = copy.steps().at(-1)!;
  assert.deepEqual(handoff.call.from, { type: "kernel", id: "kernel" });
  assert.deepEqual(handoff.shows[0]!.block, { type: "text", text: "seat-a:-" });
  assert.ok((await copy.call("counter@1/add", { by: 1 }, undefined, undefined, "seat-b")).ok);
  assert.ok((await copy.call("kernel@1/undo", null)).ok);
  assert.deepEqual(copy.steps().at(-2), handoff);
  // Navigation by B must never pair B's request id with the restored handoff's actor A.
  copy.subscribe(e => { if (e.type === "preview") copy.stop("nav", "seat-a"); });
  assert.ok((await copy.call("kernel@1/goto", { step: step.seq }, "nav", undefined, "seat-b")).ok);
  assert.deepEqual(copy.steps().at(-1)!.shows, handoff.shows);

  const waiting = saved.at(-1)!.changes.find(change => change.key === "waiting")!;
  waiting.value = { data: null, actor: " " };
  const invalid = await (await kernel.restore("invalid", saved)).resume();
  assert.equal(invalid && !invalid.ok && invalid.error.code, "invalid_input");
});

test("ctx.caller, ctx.step, appendOnly len/slice, and keyed map put/del/entry/conflict/branch/restore", async () => {
  const probe = defineContract("probe@1", {
    methods: {
      who: { input: z.null(), output: z.object({ caller: z.string(), seq: z.int(), depth: z.int() }), effect: "read", callers: ["player", "plugin", "model"] },
      act: { input: z.object({ tag: z.string(), entry: z.string().optional(), val: z.int().optional(), del: z.string().optional() }), output: z.string(), effect: "write", callers: ["player", "plugin", "model"] },
      query: { input: z.object({ start: z.int().optional(), end: z.int().optional(), entry: z.string().optional() }), output: z.any(), effect: "read", callers: ["player"] },
      parallel: { input: z.object({ a: z.string(), b: z.string() }), output: z.null(), effect: "write", callers: ["player"] },
    },
  });
  const seenView: string[] = [];
  const p = definePlugin({
    id: "test.probe",
    uses: { k: kernelContract, self: probe },
    state: { log: appendOnly(z.string()), bag: keyed(z.int().min(0)) },
  })
    .provide(main, {
      async respond({ text }, ctx) {
        if (text === "model") return (await ctx.use.k.useTool({ name: "probe@1/act", input: { tag: "from-model", entry: "m", val: 7 } }), null);
        if (text === "plugin") return (await ctx.use.self.act({ tag: "from-plugin", entry: "p", val: 3 }), null);
        return null;
      },
      async takeOver(_, ctx) {
        await ctx.state.append("log", `${ctx.caller}@${ctx.step.seq}:${ctx.step.depth}`);
        return null;
      },
    })
    .provide(probe, {
      who: async (_, ctx) => ({ caller: ctx.caller, seq: ctx.step.seq, depth: ctx.step.depth }),
      async act({ tag, entry, val, del }, ctx) {
        await ctx.state.append("log", `${ctx.caller}:${tag}@${ctx.step.seq}:${ctx.step.depth}`);
        if (entry !== undefined && val !== undefined) await ctx.state.put("bag", entry, val);
        if (del !== undefined) await ctx.state.del("bag", del);
        return ctx.caller;
      },
      async query({ start, end, entry }, ctx) {
        return {
          len: await ctx.state.len("log"),
          slice: await ctx.state.slice("log", start, end),
          all: await ctx.state.get("bag"),
          ...(entry ? { entry: await ctx.state.entry("bag", entry) } : {}),
        };
      },
      async parallel({ a, b }, ctx) {
        await Promise.all([
          ctx.use.self.act({ tag: "pa", entry: a, val: 1 }),
          ctx.use.self.act({ tag: "pb", entry: b, val: 2 }),
        ]);
        return null;
      },
    })
    .provide(view, {
      async show(_, ctx) {
        seenView.push(`${ctx.caller}@${ctx.step.seq}:${ctx.step.depth}`);
        return [];
      },
    });
  const options = { plugins: [memoryStorage(), p] };
  const k = createKernel(options);
  const g = await k.create({ id: "k1", plugins: [p.id], main: p.id });
  await g.resume();
  assert.deepEqual((await g.call("probe@1/who", null)), { ok: true, value: { caller: "player", seq: 1, depth: 1 } });
  await g.views();
  assert.equal(seenView.at(-1), "kernel@1:1");

  assert.deepEqual(await g.call("probe@1/act", { tag: "one", entry: "hp", val: 10 }), { ok: true, value: "player" });
  assert.equal((await g.call("main@1/respond", { text: "model" })).ok, true);
  assert.equal((await g.call("main@1/respond", { text: "plugin" })).ok, true);

  const q1 = await g.call("probe@1/query", { start: -2, entry: "hp" });
  assert.ok(q1.ok);
  assert.deepEqual(q1.value, {
    len: 4,
    slice: ["model:from-model@3:3", "plugin:from-plugin@4:4"],
    all: { hp: 10, m: 7, p: 3 },
    entry: 10,
  });

  // Parallel keyed puts succeed on distinct keys and conflict on the same key.
  assert.equal((await g.call("probe@1/parallel", { a: "x", b: "y" })).ok, true);
  const conflict = await g.call("probe@1/parallel", { a: "same", b: "same" });
  assert.equal(!conflict.ok && conflict.error.code, "conflict");
  // Unsafe entry keys and invalid values are rejected cleanly.
  const badKey = await g.call("probe@1/act", { tag: "bad", entry: "__proto__", val: 1 });
  assert.equal(!badKey.ok && badKey.error.code, "invalid_input");
  const badVal = await g.call("probe@1/act", { tag: "badv", entry: "hp", val: -5 });
  assert.equal(!badVal.ok && badVal.error.code, "invalid_input");

  // Delete entry, undo restores it, goto branches reset depth cleanly, and save/restore round-trips keyed deltas.
  assert.equal((await g.call("probe@1/act", { tag: "drop", del: "hp" })).ok, true);
  const afterDel = await g.call("probe@1/query", { entry: "hp" });
  assert.ok(afterDel.ok && (afterDel.value as { entry?: number }).entry === undefined);
  assert.equal((await g.call("kernel@1/undo", null)).ok, true);
  const afterUndo = await g.call("probe@1/query", { entry: "hp" });
  assert.ok(afterUndo.ok && (afterUndo.value as { entry?: number }).entry === 10);
  const restored = await k.restore("k1-copy", await k.save("k1"));
  assert.deepEqual(await restored.call("probe@1/query", { start: 0, end: 2, entry: "m" }), {
    ok: true,
    value: { len: 6, slice: ["kernel@1:1", "player:one@2:2"], all: { hp: 10, m: 7, p: 3, x: 1, y: 2 }, entry: 7 },
  });

  // A prior plugin version stored whole containers. The first delta must leave that step intact.
  for (const [id, input, all] of [
    ["put", { entry: "mp", val: 4 }, { hp: 10, mp: 4 }],
    ["del", { del: "hp" }, {}],
    ["invalid", { del: "hp" }, {}],
  ] as const) {
    const saved = (await k.save("k1")).slice(0, 2);
    saved[1]!.changes.push(
      { plugin: p.id, key: "log", op: "set", value: ["old"] },
      { plugin: p.id, key: "bag", op: "set", value: id === "invalid" ? [] : { hp: 10 } },
    );
    const upgraded = await k.restore(id, saved);
    const result = await upgraded.call("probe@1/act", { tag: "new", ...input });
    const reopened = await createKernel(options).open(id);
    assert.deepEqual(reopened.allSteps().slice(0, 2), saved);
    if (id === "invalid") {
      assert.equal(!result.ok && result.error.code, "invalid_input");
      assert.deepEqual(await k.save(id), saved);
    } else {
      assert.ok(result.ok);
      assert.deepEqual(await reopened.call("probe@1/query", {}), {
        ok: true, value: { len: 2, slice: ["old", "player:new@2:2"], all },
      });
    }
  }

  // Non-blocking snapshot reads complete while a write step is paused in flight, detect concurrent commits, and emit typed events.
  const hold = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const readEntered = Promise.withResolvers<void>();
  const readRelease = Promise.withResolvers<void>();
  const afterEntered = Promise.withResolvers<void>();
  const afterRelease = Promise.withResolvers<void>();
  const live = defineContract("live@1", {
    methods: {
      read: { input: z.null(), output: z.int(), effect: "read", callers: ["player"] },
      slowRead: { input: z.null(), output: z.array(z.int()), effect: "read", callers: ["player"] },
      waitAfterRead: { input: z.null(), output: z.int(), effect: "read", callers: ["player"] },
      badEmit: { input: z.null(), output: z.null(), effect: "read", callers: ["player"] },
    },
  });
  const livePlugin = definePlugin({ id: "test.live", state: { n: z.int().default(1) } })
    .provide(main, {
      async respond({ text }, ctx) {
        if (text === "boom") throw fail("unavailable", "boom");
        if (text === "bump") {
          await ctx.state.set("n", (await ctx.state.get("n")) + 1);
          return null;
        }
        await ctx.state.set("n", 2);
        await ctx.emit("progress", { pct: 50 });
        started.resolve();
        await hold.promise;
        return null;
      },
      takeOver: async () => null,
    })
    .provide(live, {
      read: (_, ctx) => ctx.state.get("n"),
      async slowRead(_, ctx) {
        const before = await ctx.state.get("n");
        readEntered.resolve();
        await readRelease.promise;
        return [before, await ctx.state.get("n")];
      },
      async waitAfterRead(_, ctx) {
        const before = await ctx.state.get("n");
        afterEntered.resolve();
        await afterRelease.promise;
        return before;
      },
      badEmit: async (_, ctx) => (await ctx.emit("oops", null), null),
    });
  const kl = createKernel({ plugins: [memoryStorage(), livePlugin] });
  const gl = await kl.create({ id: "l1", plugins: [livePlugin.id], main: livePlugin.id });
  await gl.resume();
  const emitted: unknown[] = [];
  gl.subscribe((ev) => { if (ev.type === "event") emitted.push(ev); });
  const pendingWrite = gl.call("main@1/respond", { text: "slow" });
  await started.promise;
  // Read sees committed snapshot (1) immediately without waiting for hold.resolve().
  assert.deepEqual(await gl.call("live@1/read", null), { ok: true, value: 1 });
  const readEmit = await gl.call("live@1/badEmit", null);
  assert.equal(!readEmit.ok && readEmit.error.code, "not_allowed");
  hold.resolve();
  assert.equal((await pendingWrite).ok, true);
  assert.deepEqual(await gl.call("live@1/read", null), { ok: true, value: 2 });

  // Concurrent write invalidating a non-blocking read across await (both mid-read and pre-return) expires instead of tearing.
  const torn = gl.call("live@1/slowRead", null);
  await readEntered.promise;
  assert.equal((await gl.call("main@1/respond", { text: "bump" })).ok, true);
  readRelease.resolve();
  const tornRes = await torn;
  assert.equal(!tornRes.ok && tornRes.error.code, "expired");

  const staleAfter = gl.call("live@1/waitAfterRead", null);
  await afterEntered.promise;
  assert.equal((await gl.call("main@1/respond", { text: "bump" })).ok, true);
  afterRelease.resolve();
  const staleAfterRes = await staleAfter;
  assert.equal(!staleAfterRes.ok && staleAfterRes.error.code, "expired");

  // Failed/expired read calls never emit step_aborted; failed write steps do.
  assert.deepEqual(emitted, [{ type: "event", plugin: "test.live", kind: "progress", data: { pct: 50 } }]);
  const failedWrite = await gl.call("main@1/respond", { text: "boom" });
  assert.equal(!failedWrite.ok && failedWrite.error.code, "unavailable");
  assert.deepEqual(emitted.at(-1), { type: "event", plugin: "kernel", kind: "step_aborted", data: null });

  // O(1) game.step(seq) accessor returns exact step or undefined out of range.
  const headSeq = gl.steps().at(-1)!.seq;
  assert.equal(gl.step(0)?.call.name, "kernel@1/create");
  assert.equal(gl.step(headSeq)?.seq, headSeq);
  assert.equal(gl.step(-1), undefined);
  assert.equal(gl.step(headSeq + 10), undefined);
});

test("game.methods() exposes player-callable schemas, tracks baton handoffs, skips optional/private methods, and flags conflicts", async () => {
  const probe = defineContract("probe@1", {
    methods: {
      ping: { description: "Ping", input: z.object({ n: z.int().default(1) }), output: z.int(), effect: "read", callers: ["player"] },
      opt: { input: z.null(), output: z.null(), effect: "read", callers: ["player"], optional: true },
      internal: { input: z.null(), output: z.null(), effect: "read", callers: ["plugin"] },
    },
  });
  const dup = defineContract("dup@1", {
    methods: { act: { input: z.null(), output: z.null(), effect: "write", callers: ["player"] } },
  });
  const hostA = definePlugin({ id: "test.main-a", uses: { kernel: kernelContract } })
    .provide(main, {
      ...idle,
      async respond({ text }, ctx) {
        if (text === "pass") await ctx.use.kernel.handoff({ to: "test.main-b", data: null });
        return null;
      },
    })
    .provide(probe, { ping: async ({ n }) => n, internal: async () => null })
    .provide(dup, { act: async () => null });
  const hostB = definePlugin({ id: "test.main-b" })
    .provide(main, { ...idle, respond: async () => null })
    .provide(dup, { act: async () => null });

  const { game } = await newGame([hostA, hostB]);
  const list = game.methods();
  const byName = new Map(list.map((m) => [m.name, m]));
  assert.equal(byName.get("main@1/respond")?.plugin, "test.main-a");
  assert.equal(byName.get("kernel@1/undo")?.plugin, "kernel");
  assert.equal(byName.get("probe@1/ping")?.effect, "read");
  assert.equal((byName.get("probe@1/ping")?.input as { type?: string }).type, "object");
  assert.equal(byName.has("probe@1/opt"), false);
  assert.equal(byName.has("probe@1/internal"), false);
  assert.equal(byName.has("main@1/takeOver"), false);
  assert.deepEqual(byName.get("dup@1/act")?.conflict, ["test.main-a", "test.main-b"]);

  // Baton handoff updates main@1/respond owner dynamically.
  assert.equal((await game.call("main@1/respond", { text: "pass" })).ok, true);
  assert.equal(game.methods().find((m) => m.name === "main@1/respond")?.plugin, "test.main-b");
});
