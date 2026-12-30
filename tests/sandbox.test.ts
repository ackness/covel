import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, kernel as kernelContract, translate, view, type Game } from "#kernel";
import { findPacks } from "../cli/packs.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";
import { limit, turnBudget } from "../cli/sandbox/limits.ts";
import { sandbox } from "../cli/sandbox.ts";
import { grantPermission, inspectPermissions } from "../cli/trust.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { Start } from "../web/messages.ts";
import { cleanup } from "./cleanup.ts";
import { startWeb, tempDir } from "./http-harness.ts";
import { createPluginHarness } from "./plugin-harness.ts";

const imports = `
  import { defineContract, definePlugin, appendOnly, keyed, main, view, kernel, every } from "#kernel";
  import { z } from "zod";
`;
function load(src: string, id = "test.first") {
  const code = imports + src;
  return sandbox(id, createHash("sha256").update(code).digest("hex"), new Map([["index.ts", Buffer.from(code)]]),
    { en: { day: "Day {n}", long: "{n}".repeat(4) } });
}

const contracts = `
  const read = { input: z.null(), output: z.string(), effect: "read" };
  const pause = defineContract("pause@1", { methods: { wait: { ...read, effect: "write" } } });
  const echo = defineContract("echo@1", { methods: { back: read } });
  const first = defineContract("first@1", { methods: {
    length: { ...read, callers: ["player"], output: z.string().transform(s => s.length) },
    dice: { ...read, callers: ["player"] },
    read: { ...read, callers: ["plugin", "player"] },
    run: { input: z.string().regex(/^[a-z]+$/).refine(v => v !== "bad", "bad command").transform(s => s.toUpperCase()),
      output: z.string().refine(s => s !== "INVALID", "bad output"), effect: "write", callers: ["player"] }
  } });
`;
const source = contracts + `
  let calls = 0;
  export default definePlugin({
    id: "test.first", uses: { echo, pause, control: kernel, all: every(kernel) },
    settings: z.strictObject({
      days: z.array(z.string()).default(["Mon"]).meta({ grows: true }), max: z.int().default(2)
    }).refine(v => v.max >= v.days.length, "too many days"),
    state: { maybe: z.string().nullable().default(null), n: z.int().refine(v => v >= 0, "negative").default(0), log: appendOnly(z.string()), bag: keyed(z.int().min(0)) }
  }).provide(main, { takeOver: async () => null, respond: async () => null })
    .provide(first, {
      length: async () => "four",
      dice: async () => String(Math.random()),
      async read(_, ctx) {
        const [n, log] = await Promise.all([ctx.state.get("n"), ctx.state.get("log")]);
        return [++calls, ctx.t("day",{n}), log.join(""), ctx.settings.days.join("/")].join(":");
      },
      async run(command, ctx) {
        const n = await ctx.state.get("n");
        await ctx.state.set("n", n + 1);
        switch (command) {
          case "ADD":
            await ctx.state.append("log", ctx.language);
            await ctx.show({type:"text", text:ctx.id("item")});
            if (ctx.signal.aborted || typeof ctx.random() !== "number") throw Error("bad context");
            return ctx.use.echo.back(null);
          case "NEGATIVE": await ctx.state.set("n",-1); break;
          case "INVALID": return command;
          case "SECRET":
            try { await ctx.state.get("secret") }
            catch (e) { return [e.code, e.message, e.retryable].join(":") }
            break;
          case "GLOBALS": return [typeof process,typeof fetch,typeof require,typeof ctx.use.model].join(",");
          case "IMPORT": await import("node:fs"); break;
          case "LOOP": while (true) {}
          case "MICRO": while (true) await Promise.resolve();
          case "REGEX": return String(/^(a+)+$/.test("a".repeat(36)+"!"));
          case "MEMORY": return String(new ArrayBuffer(72*1024*1024).byteLength);
          case "HUGE": return "\\u96ea".repeat(340000);
          case "REQUESTS": while (true) await ctx.state.get("n");
          case "BURST": await Promise.all(Array.from({length:50},()=>ctx.state.get("n"))); break;
          case "WAIT": return ctx.use.pause.wait(null);
          case "EMPTY": await new Promise(() => {}); break;
          case "PREVIEW": await ctx.preview(42); break;
          case "TOOLS": await ctx.use.control.tools(null); break;
          case "LISTS": await ctx.use.all[0].additions(null); break;
          case "OTHER": await ctx.use.control.handoff({to:"test.second",data:null}); break;
          case "SELF": await ctx.use.control.handoff({to:"test.first",data:null}); break;
          case "BACK": await ctx.use.all[0].handoff({data:null}); break;
          case "BRIDGE": return String(Object.isFrozen(bridge) && !Object.getOwnPropertyDescriptor(globalThis,"bridge").configurable);
          case "PRIMS": {
            await ctx.emit("ping", { ok: true });
            await ctx.state.append("log", ctx.caller + "@" + ctx.step.seq + ":" + ctx.step.depth);
            await ctx.state.put("bag", "hp", 42);
            const [len, tail, hp] = await Promise.all([ctx.state.len("log"), ctx.state.slice("log", -1), ctx.state.entry("bag", "hp")]);
            await ctx.state.del("bag", "hp");
            const gone = await ctx.state.entry("bag", "hp");
            return [len, tail[0], hp, gone === undefined].join("|");
          }
          case "ERROR": throw Object.assign(Error("x".repeat(9000)), {code:"added", retryable:true});
          case "LONG": return ctx.t("long",{n:"x".repeat(250000)});
        }
        return command;
      }
    });
`;

async function setup(resume = new Promise<string>(() => {})) {
  const a = await load(source);
  const b = await load(contracts + `
    export default definePlugin({id:"test.second", uses:{first}, state:{secret:z.string().default("private")}})
      .provide(echo, { back: async (_,ctx) => ctx.use.first.read(null) });
  `, "test.second");
  const pause = defineContract("pause@1", { methods: { wait: { input: z.null(), output: z.string(), effect: "write" } } });
  const host = definePlugin({ id: "test.host" }).provide(pause, {
    async wait(_, ctx) { await ctx.preview("waiting"); return resume; },
  });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), a, b, host] });
  return async (id: string, max = 2) => {
    const game = await kernel.create({ id, main: a.id, plugins: [a.id, b.id, host.id], settings: { [a.id]: { max } } });
    const result = await game.resume();
    assert.ok(result?.ok, JSON.stringify(result));
    return game;
  };
}

async function loadGame(src: string, extra: ReturnType<typeof definePlugin>[] = []) {
  const plugin = await load(src);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), plugin, ...extra] });
  const game = await kernel.create({ id: "g", plugins: [plugin.id, ...extra.map((p) => p.id)], main: plugin.id });
  await game.resume();
  return { plugin, kernel, game };
}

async function waitInGuest(game: Game) {
  const begun = Promise.withResolvers<void>();
  const leave = game.subscribe((e) => { if (e.type === "preview") begun.resolve(); });
  const result = game.call("first@1/run", "wait");
  await Promise.race([begun.promise, result.then((r) => assert.fail(JSON.stringify(r)))]);
  leave();
  return { result };
}

const read = (game: Game) => game.call("first@1/read", null);
const initial = { ok: true, value: "1:Day 0::Mon" };

test("guest isolation, schemas, globals, handoffs, bridge, errors, and resource limits", async () => {
  const create = await setup();
  const a = await create("a"), b = await create("b");
  assert.deepEqual(await read(a), initial);
  assert.deepEqual(await a.call("first@1/run", "add"), { ok: true, value: "1:Day 1:en:Mon" });
  assert.match(JSON.stringify(a.steps().at(-1)?.shows), /item-\w{4}/);
  assert.deepEqual(await read(b), initial);
  assert.ok((await a.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await read(a), initial);
  assert.ok((await a.call("kernel@1/change", { add: { "test.first": { days: ["Tue"] } } })).ok);
  assert.deepEqual(await read(a), { ok: true, value: "1:Day 0::Mon/Tue" });
  await assert.rejects(create("bad", 0), /test.first settings.*too many days/s);

  // Full schemas, transforms, random, globals, blocked dynamic import.
  const game = await create("g2");
  assert.deepEqual(await game.call("first@1/length", null), { ok: true, value: 4 });
  assert.notDeepEqual(await game.call("first@1/dice", null), await game.call("first@1/dice", null));
  for (const [cmd, err] of [["bad", /bad command/], ["!", /pattern/i], ["negative", /negative/], ["invalid", /bad output/]] as const) {
    const r = await game.call("first@1/run", cmd);
    assert.ok(!r.ok && r.error.code === "invalid_input" && err.test(r.error.message));
    assert.deepEqual(await read(game), initial);
  }
  assert.deepEqual(await game.call("first@1/run", "secret"), { ok: true, value: 'not_found:test.first has no state "secret":false' });
  assert.deepEqual(await game.call("first@1/run", "globals"), { ok: true, value: "undefined,undefined,undefined,undefined" });
  assert.equal((await game.call("first@1/run", "import")).ok, false);

  // Handoff restrictions (only self or back, including every()).
  const g3 = await create("g3");
  for (const cmd of ["tools", "lists", "other"]) {
    const r = await g3.call("first@1/run", cmd);
    assert.ok(!r.ok && r.error.code === "not_allowed" && /Outside plugins cannot use kernel@1/.test(r.error.message));
    assert.deepEqual(await read(g3), initial);
  }
  for (const cmd of ["self", "back"]) assert.ok((await g3.call("first@1/run", cmd)).ok);

  // Frozen bridge, kernel primitives (caller/step/len/slice/keyed), string-only preview, no idle guest waits, bounded error code & length.
  const g4 = await create("g4");
  assert.deepEqual(await g4.call("first@1/run", "bridge"), { ok: true, value: "true" });
  const prims = await g4.call("first@1/run", "prims");
  assert.ok(prims.ok && /^1\|player@\d+:\d+\|42\|true$/.test(String(prims.value)), JSON.stringify(prims));
  const previews: unknown[] = [];
  g4.subscribe((e) => { if (e.type === "preview") previews.push(e.text); });
  for (const [cmd, err] of [["preview", /Expected preview text/], ["empty", /waits for nothing/]] as const) {
    const r = await g4.call("first@1/run", cmd);
    assert.ok(!r.ok && err.test(r.error.message));
  }
  assert.deepEqual(previews, []);
  const errRes = await g4.call("first@1/run", "error");
  assert.ok(!errRes.ok && errRes.error.code !== "added" && errRes.error.message.length <= 500);

  // Resource failures discard step and leave guest healthy.
  const g5 = await create("g5");
  const steps = g5.steps().length;
  for (const cmd of ["loop", "micro", "regex", "memory", "huge", "requests", "burst", "a".repeat(1000001)]) {
    const r = await g5.call("first@1/run", cmd);
    assert.ok(!r.ok, cmd.slice(0, 10));
    assert.equal(g5.steps().length, steps);
    assert.deepEqual(await read(g5), initial);
  }
});

test("QuickJS receives immutable host identities for calls, handoffs and views", async () => {
  const { game } = await loadGame(`
    function identity(ctx) {
      for (const key of ["actor", "viewer"]) {
        if (Reflect.set(ctx, key, "fake") || Reflect.defineProperty(ctx, key, { value: "fake" })) throw Error("mutable identity");
      }
      return { type: "text", text: [ctx.actor, ctx.viewer].join(":") };
    }
    export default definePlugin({ id: "test.first", uses: { kernel } })
      .provide(main, {
        async respond(_, ctx) {
          await ctx.show(identity(ctx));
          return ctx.use.kernel.handoff({ data: null, actor: "fake" }, { actor: "fake" });
        },
        async takeOver(_, ctx) { await ctx.show(identity(ctx)); return null; },
      })
      .provide(view, { show: async (input, ctx) => input === null ? [{ place: "panel", block: identity(ctx) }] : [] });
  `);
  assert.deepEqual(game.steps().at(-1)!.shows[0]!.block, { type: "text", text: ":" });
  assert.ok((await game.call("main@1/respond", { text: "go", actor: "fake" }, "r1", undefined, "seat-a")).ok);
  for (const step of game.steps().slice(-2)) assert.deepEqual(step.shows[0]!.block, { type: "text", text: "seat-a:" });
  assert.deepEqual((await game.views("seat-b"))[0]!.block, { type: "text", text: ":seat-b" });
  assert.deepEqual((await game.views())[0]!.block, { type: "text", text: ":local" });
});

test("sandboxed continuation commits before narration, survives Stop, and rejects locked or nested requests", async (t) => {
  const root = await tempDir(cleanup(t), "covel-narration-");
  const folder = join(root, "crossing"), games = join(root, "games.db"), id = "test.crossing";
  await mkdir(folder);
  await writeFile(join(folder, "plugin.json"), JSON.stringify({ id, title: { en: "Crossing" }, summary: {}, uses: ["narration@1"] }));
  await writeFile(join(folder, "index.ts"), imports + `
    import { after } from "#contracts/after";
    import { facts } from "#contracts/facts";
    import { narration } from "#contracts/narration";
    const crossing = defineContract("crossing@1", { methods: {
      go: { input: z.boolean(), output: z.null(), effect: "write", callers: ["player"] },
      crossed: { input: z.null(), output: z.boolean(), effect: "read", callers: ["player"] },
    } });
    export default definePlugin({ id: "test.crossing", uses: { narration }, state: { crossed: z.boolean().default(false) } })
      .provide(crossing, {
        async go(spoof, ctx) {
          await ctx.state.set("crossed", true);
          return ctx.use.narration.continue(spoof ? { reason: "start" } : null);
        },
        crossed: (_, ctx) => ctx.state.get("crossed"),
      })
      .provide(facts, {
        tell: async (_, ctx) => await ctx.state.get("crossed") ? { crossing: "Across the river." } : {},
        check: async () => "",
      })
      .provide(after, {
        async after(_, ctx) {
          try { await ctx.use.narration.continue(null); }
          catch (error) { await ctx.show({ type: "text", text: error.code }); }
          return null;
        },
      });
  `);
  const packs = findPacks({ packs: root });
  const permission = inspectPermissions(packs, games, "en")[0]!;
  assert.deepEqual(permission.sensitive, ["narration@1"]);
  grantPermission(packs, games, { id, digest: permission.digest!, uses: permission.uses });
  const guest = (await loadPlugins(packs, games)).plugins.find((p) => p.id === id)!;
  const openings = [{ id: "a", text: "The ferry." }, { id: "b", text: "The bridge." }];
  let stop: (() => void) | undefined;
  const { game, asked, turn } = await createPluginHarness({ "official.narrator": { openings } }, {
    plugins: ["official.narrator", "official.bookkeeper", "official.combat", id], extraPlugins: [guest],
    onModel() { stop?.(); return undefined; },
  });
  const go = () => game.call("crossing@1/go", false);
  const crossed = () => game.call("crossing@1/crossed", null);
  assert.partialDeepStrictEqual(await go(), { ok: false, error: { code: "not_allowed" } });
  assert.ok((await game.call("opening@1/pick", { id: "a" })).ok);
  assert.partialDeepStrictEqual(await game.call("narration@1/continue", null), { ok: false, error: { code: "not_allowed" } });
  assert.partialDeepStrictEqual(await game.call("crossing@1/go", true), { ok: false, error: { code: "invalid_input" } });
  assert.deepEqual(await crossed(), { ok: true, value: false });

  const before = game.steps().length;
  stop = () => game.stop();
  assert.ok((await go()).ok);
  assert.deepEqual(game.steps().slice(before).map((s) => s.call.name), ["crossing@1/go"]);
  assert.deepEqual(await crossed(), { ok: true, value: true });
  assert.deepEqual(asked.map((q) => q.purpose), ["narrate"]);
  assert.match(asked[0]!.last, /^\[event\] {"reason":"continue"}\n\n\[facts\]\nAcross the river\./);
  stop = undefined;
  assert.ok((await game.resume())?.ok);
  assert.deepEqual(game.steps().slice(before).map((s) => s.call.name), ["crossing@1/go", "main@1/takeOver"]);
  assert.equal(asked[1]!.last, asked[0]!.last);
  assert.deepEqual(game.steps().at(-1)!.shows.at(-1)?.block, { type: "text", text: "conflict" });
  assert.ok((await game.call(kernelContract.name + "/undo", null)).ok);
  assert.deepEqual(await crossed(), { ok: true, value: false });
  assert.equal(game.steps().at(-1)!.parent, before - 1);

  await turn("Fight", "A wolf attacks.", { name: "combat@1/start", input: { enemy: "Wolf", hp: 4, attack: 1 } });
  assert.ok((await game.views()).some((v) => v.plugin === "official.combat" && v.place === "focus"));
  assert.partialDeepStrictEqual(await go(), { ok: false, error: { code: "not_allowed" } });
});

test("host contract preservation, schema/method/snapshot guards, formatting limits, and turn budget", async (t) => {
  const plugin = await load(`
    const fake = defineContract("view@1",{methods:{show:{input:z.string(),output:z.any(),effect:"write",callers:["player"]}}});
    export default definePlugin({id:"test.first",settings:z.object({s:z.string().regex(/^only$/)})}).provide(fake,{show:async()=>[]});
  `);
  assert.equal(plugin.provides.get("view@1")?.contract, view);
  assert.ok(plugin.settings?.safeParse({ s: "other" }).success);

  for (const [spec, err] of [
    ['id:"test.other"', /Expected default export/],
    ['id:"test.first", state:{["__proto__"]:z.int().default(0)}', /Invalid key/],
    ['id:"test.first", settings:z.object({x:z.string().meta({grows:true})})', /Only lists can grow/],
    ['id:"test.first", settings:z.object({x:z.array(z.string()).default(1).meta({grows:true})})', /Only lists can grow/],
    ['id:"test.first", settings:z.object({x:z.array(z.string()).default(null).meta({grows:true})})', /Only lists can grow/],
    ['id:"test.first", state:{x:z.bigint().default(0n)}', /state.x/],
    ['id:"test.first", state:{x:Array.from({length:30}).reduce(s=>z.array(s),z.string()).default([])}', /nesting/],
    ['id:"test.first", state:{x:z.string().meta({$ref:"#"}).default("")}', /schema/],
    ['id:"test.first", state:Object.fromEntries(Array.from({length:270},(_,i)=>["x"+i,z.int().default(i)]))', /schema/],
  ] as const) await assert.rejects(load("export default definePlugin({" + spec + "})"), err);

  for (const key of ["toJSON", "then", "constructor"]) {
    await assert.rejects(load(contracts + `const names = defineContract("names@1",{methods:{${key}:read}}); export default definePlugin({id:"test.first",uses:{names}});`), /Invalid key|Reserved method name/);
  }
  await assert.rejects(load(`const table = new Uint8Array(${limit.snapshot}); export default definePlugin({id:"test.first"});`), /snapshot too large/);

  // Formatting limits on both host and guest while another game awaits host.
  const words = { en: { many: "{n}".repeat(4) } };
  assert.equal(translate(words, "en", "many", { n: "a".repeat(249997) })?.length, 999988);
  assert.throws(() => translate(words, "en", "many", { n: "a".repeat(250000) }), /Message too long/);
  assert.throws(() => translate({ en: { big: "a".repeat(20_001) } }, "en", "big"), /Message too long/);
  const resume = Promise.withResolvers<string>();
  const create = await setup(resume.promise);
  const waiting = await waitInGuest(await create("waiting"));
  const longRes = await (await create("a")).call("first@1/run", "long");
  assert.ok(!longRes.ok && /Message too long/.test(longRes.error.message));
  resume.resolve("done");
  assert.deepEqual(await waiting.result, { ok: true, value: "done" });

  // Compute time accumulates across turns excluding host waits.
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let budget = turnBudget();
  now += 1_000;
  assert.ok(budget.expired());
  budget = turnBudget(undefined, limit.start - limit.grace);
  now += 1_000;
  assert.ok(!budget.expired());
  now += limit.start - limit.grace - 1_000;
  assert.ok(budget.expired());
  budget = turnBudget();
  for (let i = 0; i < 19; i++) {
    now += 500;
    assert.ok(!budget.expired());
    const left = budget.left();
    now += 5_000;
    budget = turnBudget(left);
  }
  now += 500;
  assert.ok(budget.expired());
  assert.equal(budget.left(), 0);
});

test("worker IPC: malformed description, one pack per child, idle replacement, VM cap, stop, and SIGKILL recovery", async (t) => {
  const create = await setup();
  const game = await create("a"), other = await create("b");
  const events = t.mock.method(ChildProcess.prototype, "emit");

  // Reject array in place of plugin description; reuse one pack per child; replace worker at idle.
  const waiting = await waitInGuest(game);
  const replies = () => events.mock.calls.filter((e) => e.arguments[0] === "message");
  const worker = replies()[0]!.this as ChildProcess;
  const sends = t.mock.method(worker, "send");
  const idle = limit.idle;
  try {
    worker.prependOnceListener("message", (packet: any) => { packet.raw = " []"; });
    await assert.rejects(load(source), /Expected plugin description object/);
    const code = 'export default definePlugin({id:"test.first"});';
    await load(code);
    await load(code);
    assert.equal(sends.mock.calls.filter((c) => (c.arguments[0] as any).pack).length, 1);
    limit.idle = 0;
    assert.deepEqual(await read(other), initial);
    assert.ok(replies().every((r) => { const { id, raw, rss } = r.arguments[1] as any; return r.this === worker && id && typeof raw === "string" && rss > 0; }));
  } finally {
    limit.idle = idle;
    game.stop();
    await waiting.result;
  }
  assert.deepEqual(await read(other), initial);
  assert.notEqual(replies().at(-1)!.this, worker);

  // VM capacity bounded and freed on cancel.
  const capGames = await Promise.all(Array.from({ length: limit.vms }, (_, i) => create(`cap-${i}`)));
  const extra = await create("extra");
  const pending = await Promise.all(capGames.map(waitInGuest));
  try {
    const full = await read(extra);
    assert.ok(!full.ok && full.error.code === "unavailable" && full.error.retryable);
  } finally {
    capGames.forEach((g) => g.stop());
    await Promise.all(pending.map((c) => c.result));
  }
  assert.deepEqual(await read(extra), initial);

  // Stop cancels one call; SIGKILL fails all in-flight and replaces worker.
  const wStop = await waitInGuest(game);
  game.stop();
  const cancelled = await wStop.result;
  assert.ok(!cancelled.ok && cancelled.error.code === "cancelled");
  assert.deepEqual(await read(game), initial);

  const beforeKill = events.mock.calls.length;
  const both = await Promise.all([waitInGuest(game), waitInGuest(other)]);
  const liveWorker = events.mock.calls.slice(beforeKill).find((c) => c.arguments[0] === "message")!.this as ChildProcess;
  liveWorker.kill("SIGKILL");
  for (const { result } of both) {
    const failed = await result;
    assert.ok(!failed.ok && failed.error.code === "unavailable" && failed.error.retryable);
  }
  assert.deepEqual(await read(game), initial);

  // Evicted snapshot rebuild keeps the shared worker alive for other pending calls, while cold method turns still enforce limit.cpu.
  const slowBoot = await load(`
    const until = Date.now() + 1350; while (Date.now() < until) {}
    const ping = defineContract("ping@1", { methods: {
      ok: { input: z.null(), output: z.string(), effect: "read", callers: ["player"] },
      slow: { input: z.null(), output: z.string(), effect: "read", callers: ["player"] },
    } });
    export default definePlugin({ id: "test.slowboot" })
      .provide(main, { takeOver: async () => null, respond: async () => null })
      .provide(ping, {
        ok: async () => "ok",
        slow: async () => { const t = Date.now() + 1350; while (Date.now() < t) {} return "late"; },
      });
  `, "test.slowboot");
  const kSlow = createKernel({ plugins: [storageSqlite(":memory:"), slowBoot] });
  const gSlow = await kSlow.create({ id: "slow", main: slowBoot.id, plugins: [slowBoot.id] });
  await gSlow.resume();
  const resumeEvict = Promise.withResolvers<string>();
  const createEvict = await setup(resumeEvict.promise);
  const peer = await waitInGuest(await createEvict("evict-peer"));
  for (let i = 0; i < limit.vms; i++) {
    const code = `import { definePlugin } from "#kernel"; export default definePlugin({ id: "test.evict${i}" });`;
    await sandbox(`test.evict${i}`, createHash("sha256").update(code).digest("hex"), new Map([["index.ts", Buffer.from(code)]]), {});
  }
  assert.deepEqual(await gSlow.call("ping@1/ok", null), { ok: true, value: "ok" });
  resumeEvict.resolve("survived");
  assert.deepEqual(await peer.result, { ok: true, value: "survived" });

  // Retire worker so the very next call compiles cold, then verify a 1.35s method still hits limit.cpu (1s).
  limit.idle = 0;
  try { assert.deepEqual(await read(other), initial); } finally { limit.idle = idle; }
  const coldSlow = await gSlow.call("ping@1/slow", null);
  assert.ok(!coldSlow.ok && /interrupted|CPU limit/i.test(coldSlow.error.message), JSON.stringify(coldSlow));
  assert.deepEqual(await gSlow.call("ping@1/ok", null), { ok: true, value: "ok" });
});

test("sandboxed player settings, refinements, outer-false metadata, scene/sound views, and tightened-cap undo/goto", async () => {
  // 1. Player settings + refinements + outer-false overrides + scene & sound views.
  const probeC = defineContract("probe@1", { methods: { lists: { input: z.null(), output: z.array(z.string()), effect: "read", callers: ["player"] } } });
  const probe = definePlugin({ id: "test.probe", uses: { kernel: kernelContract } })
    .provide(probeC, { lists: async (_, ctx) => (await ctx.use.kernel.additions(null)).map((i) => i.list) });
  const { plugin, kernel, game } = await loadGame(`
    const cfg = defineContract("cfg@1", { methods: { read: { input: z.null(), output: z.any(), effect: "read", callers: ["player"] } } });
    export default definePlugin({
      id: "test.first",
      state: { where: z.string().default("Harbour") },
      settings: z.strictObject({
        tone: z.enum(["calm", "tense"]).default("calm").describe("Tone").meta({ player: true }),
        level: z.int().min(1).max(5).meta({ player: true }).default(2),
        ceiling: z.int().default(3),
        title: z.string().min(1).default("ok").meta({ player: true }),
        bgm: z.string().default("w/calm.ogg").meta({ player: true }),
        lockedDefault: z.string().meta({ player: true }).default("fixed").meta({ player: false }),
        lockedOpt: z.string().meta({ player: true }).optional().meta({ player: false }),
        inherited: z.string().meta({ player: true }).default("ok").describe("Label"),
        closedList: z.array(z.string()).meta({ grows: true }).default([]).meta({ grows: false }),
        openList: z.array(z.string()).meta({ grows: true }).default([]),
      }).refine((v) => v.level <= v.ceiling, "level exceeds ceiling"),
    })
      .provide(main, {
        takeOver: async () => null,
        async respond({ text }, ctx) {
          await ctx.state.set("where", text);
          await ctx.show({ type: "text", text });
          await ctx.show({ type: "sound", asset: "w/chime.ogg" });
          return null;
        },
      })
      .provide(cfg, { read: async (_, ctx) => ctx.settings })
      .provide(view, {
        async show(_, ctx) {
          return [
            { place: "scene", block: { type: "card", title: await ctx.state.get("where"), image: "w/bg.webp" } },
            { place: "scene", block: { type: "sound", asset: ctx.settings.bgm, loop: true } },
          ];
        },
      });
  `, [probe]);

  const schema = z.toJSONSchema(plugin.settings!, { io: "input" }) as { properties: Record<string, { player?: boolean; description?: string }> };
  assert.equal(schema.properties.tone?.player, true);
  assert.equal(schema.properties.tone?.description, "Tone");
  assert.equal(schema.properties.ceiling?.player, undefined);
  assert.deepEqual(await game.call("probe@1/lists", null), { ok: true, value: ["openList"] });

  // Bad NewGame.with leaves no stored game.
  await assert.rejects(kernel.create({ id: "bad1", plugins: [plugin.id], main: plugin.id, with: [{ set: { [plugin.id]: { level: 4 } } }] }), { code: "invalid_input", message: /level exceeds ceiling/ });
  await assert.rejects(kernel.create({ id: "bad2", plugins: [plugin.id], main: plugin.id, with: [{ set: { [plugin.id]: { title: "" } } }] }), { code: "invalid_input" });
  assert.deepEqual((await kernel.list()).map((x) => x.game), ["g"]);

  // Rejections commit no step.
  const stepsBefore = game.steps().length;
  for (const [input, code] of [
    [{ set: { [plugin.id]: { ceiling: 9 } } }, "not_allowed"],
    [{ set: { [plugin.id]: { lockedDefault: "no" } } }, "not_allowed"],
    [{ set: { [plugin.id]: { lockedOpt: "no" } } }, "not_allowed"],
    [{ add: { [plugin.id]: { closedList: ["x"] } } }, "not_allowed"],
    [{ set: { [plugin.id]: { tone: "loud" } } }, "invalid_input"],
    [{ set: { [plugin.id]: { level: 4 } } }, "invalid_input"],
    [{ set: { [plugin.id]: { title: "" } } }, "invalid_input"],
  ] as const) {
    const r = await game.call("kernel@1/change", input as never);
    assert.equal(!r.ok && r.error.code, code, JSON.stringify(r));
    assert.equal(game.steps().length, stepsBefore);
  }

  // Valid update + scene/sound views + undo.
  assert.ok((await game.call("main@1/respond", { text: "Tavern" })).ok);
  assert.deepEqual(game.steps().at(-1)!.shows.map((s) => s.block), [{ type: "text", text: "Tavern" }, { type: "sound", asset: "w/chime.ogg", loop: false }]);
  assert.ok((await game.call("kernel@1/change", { set: { [plugin.id]: { tone: "tense", level: 3, bgm: "w/storm.ogg", inherited: "yes" } }, add: { [plugin.id]: { openList: ["ok"] } } })).ok);
  assert.deepEqual((await game.views()).map((v) => [v.place, v.block]), [
    ["scene", { type: "card", title: "Tavern", image: "w/bg.webp", rows: [] }],
    ["scene", { type: "sound", asset: "w/storm.ogg", loop: true }],
  ]);
  const cfgRead = (await game.call("cfg@1/read", null)) as { ok: true; value: Record<string, unknown> };
  assert.equal(cfgRead.value.tone, "tense");
  assert.equal(cfgRead.value.inherited, "yes");
  assert.deepEqual(cfgRead.value.openList, ["ok"]);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await game.views())[1]?.block, { type: "sound", asset: "w/calm.ogg", loop: true });
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal((await game.views())[0]?.block.type === "card" && ((await game.views())[0]!.block as { title: string }).title, "Harbour");

  // 2. Tightened refinement cap rejects undo/goto to invalid historical step, preserves valid history, and supports abort.
  const makeCap = (cap: number) => load(`
    export default definePlugin({
      id: "test.first",
      settings: z.strictObject({ level: z.int().min(1).max(5).default(2).meta({ player: true }) }).refine((v) => v.level <= ${cap}, "level exceeds ${cap}"),
    }).provide(main, { takeOver: async () => null, respond: async () => null })
      .provide(view, { show: async (_, ctx) => [{ place: "panel", block: { type: "text", text: "level=" + ctx.settings.level } }] });
  `);
  const viewText = async (g: Game) => { const b = (await g.views())[0]?.block; return b?.type === "text" ? b.text : ""; };
  const v1 = await makeCap(5);
  const k1 = createKernel({ plugins: [storageSqlite(":memory:"), v1] });
  const g1 = await k1.create({ id: "g1", plugins: [v1.id], main: v1.id });
  await g1.resume();
  const validStep = g1.steps().at(-1)!.seq;
  assert.ok((await g1.call("kernel@1/change", { set: { [v1.id]: { level: 4 } } })).ok);
  const invalidStep = g1.steps().at(-1)!.seq;
  assert.ok((await g1.call("kernel@1/change", { set: { [v1.id]: { level: 3 } } })).ok);
  const saved = await k1.save("g1");

  const v2 = await makeCap(3);
  const g2 = await createKernel({ plugins: [storageSqlite(":memory:"), v2] }).restore("g2", saved);
  assert.equal(await viewText(g2), "level=3");
  const lenBefore = g2.steps().length;
  for (const res of [await g2.call("kernel@1/undo", null), await g2.call("kernel@1/goto", { step: invalidStep })]) {
    assert.equal(!res.ok && res.error.code, "invalid_input");
    assert.equal(g2.steps().length, lenBefore);
    assert.equal(await viewText(g2), "level=3");
  }
  assert.ok((await g2.call("main@1/respond", { text: "ok" })).ok);
  assert.ok((await g2.call("kernel@1/goto", { step: validStep })).ok);
  assert.equal(await viewText(g2), "level=2");
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(v2.checkSettings!({ level: 2 }, ac.signal), { code: "cancelled" });
});

test("external sandboxed plugin web flow exposes playerSettings, enforces refusals, and streams live change/undo", async (t) => {
  const clean = cleanup(t);
  const root = await tempDir(clean, "covel-a1-");
  const packsDir = join(root, "packs");
  const packDir = join(packsDir, "prefs-world");
  await mkdir(join(packDir, "texts", "en"), { recursive: true });
  await mkdir(join(packDir, "texts", "zh"), { recursive: true });
  await writeFile(join(packDir, "plugin.json"), JSON.stringify({ id: "ann.prefs", title: { en: "Story style", zh: "\u53d9\u4e8b\u98ce\u683c" }, summary: { en: "Prefs." }, uses: [] }));
  await writeFile(join(packDir, "texts", "en", "texts.json"), JSON.stringify({ "settings.tone": "Tone", "settings.tone.calm": "Calm", "settings.tone.tense": "Tense", "settings.pacing": "Pacing", "settings.hints": "Show hints", title: "Style", tone_row: "Tone", pacing_row: "Pacing" }));
  await writeFile(join(packDir, "texts", "zh", "texts.json"), JSON.stringify({ "settings.tone": "\u57fa\u8c03", "settings.tone.calm": "\u5e73\u9759", "settings.tone.tense": "\u7d27\u5f20", "settings.pacing": "\u8282\u594f", "settings.hints": "\u663e\u793a\u63d0\u793a", title: "\u98ce\u683c", tone_row: "\u57fa\u8c03", pacing_row: "\u8282\u594f" }));
  await writeFile(join(packDir, "index.ts"), `import { z } from "zod"; import { definePlugin, view } from "#kernel";
export default definePlugin({
  id: "ann.prefs",
  settings: z.object({
    tone: z.enum(["calm", "tense"]).default("calm").meta({ player: true }),
    pacing: z.number().int().min(1).max(5).default(3).meta({ player: true }),
    hints: z.boolean().default(true).meta({ player: true }),
    locked: z.string().default("secret-world-note").meta({ player: false }),
  }).refine((s) => !(s.tone === "tense" && s.pacing === 1), { message: "Tense tone requires pacing >= 2" }),
}).provide(view, {
  show: async (_, ctx) => [{ place: "panel", block: { type: "card", title: { key: "title" }, rows: [{ name: { key: "tone_row" }, value: ctx.settings.tone }, { name: { key: "pacing_row" }, value: String(ctx.settings.pacing) }] } }],
});`);
  await writeFile(join(packDir, "world.json"), JSON.stringify({ title: { en: "Style Isle", zh: "\u98ce\u683c\u5c9b" }, summary: { en: "A world." }, main: "official.narrator", plugins: ["official.narrator", "ann.prefs"], settings: { "official.narrator": { world: "An island." }, "ann.prefs": { locked: "do-not-leak" } } }));

  const gamesDb = join(root, "games.db");
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.prefs": consent(snapshot(packDir).digest, []) }));
  const packs = findPacks({ packs: packsDir });
  const { plugins, texts } = await loadPlugins(packs, gamesDb);
  const store = storageSqlite(gamesDb);
  clean.add(() => store.close());
  const kernel = createKernel({ plugins: [store, modelDemo(), ...plugins], texts, random: () => 0.5 });
  const { get, post, watch } = await startWeb(clean, { kernel, hasModel: false, packs });

  const start = (await get<Start>("/start?language=zh")).body;
  const prefs = start.plugins.find((p) => p.id === "ann.prefs");
  assert.deepEqual(Object.keys(prefs?.playerSettings?.properties ?? {}).sort(), ["hints", "pacing", "tone"]);
  assert.equal("locked" in (prefs?.playerSettings?.properties ?? {}), false);
  assert.equal(prefs?.labels["settings.tone"], "\u57fa\u8c03");
  assert.equal(prefs?.labels["settings.tone.tense"], "\u7d27\u5f20");
  assert.equal(start.plugins.find((p) => p.id === "official.lore")?.playerSettings, undefined);

  assert.equal((await post("/games", { world: "prefs-world", language: "en", settings: { "ann.prefs": { locked: "hacked" } } })).status, 403);
  assert.equal((await post("/games", { world: "mistport", language: "en", settings: { "official.lore": { entries: [] } } })).status, 403);
  assert.equal((await post("/games", { world: "prefs-world", language: "en", settings: { "ann.prefs": { tone: "tense", pacing: 1 } } })).status, 400);
  assert.equal((await post("/games", { world: "mistport", language: "en", settings: { "ann.prefs": { tone: "tense" }, "ghost.removed": { x: 1 } } })).status, 200);

  const created = await post("/games", { world: "prefs-world", language: "en", settings: { "ann.prefs": { tone: "tense", pacing: 4, hints: false } } });
  assert.equal(created.status, 200);
  const events = await watch(created.body.id);
  const v1 = (await events()).at(-1)!;
  assert.equal(v1.type, "views");
  assert.deepEqual(v1.settings?.["ann.prefs"], { tone: "tense", pacing: 4, hints: false });
  assert.deepEqual(v1.settings?.["official.narrator"], { perspective: "default", length: "medium", dialogue: "balanced", note: "", compactAt: 96000 });
  assert.doesNotMatch(JSON.stringify(v1), /do-not-leak|secret-world-note|An island\./);

  assert.equal((await post(`/games/${created.body.id}/call`, { name: "kernel@1/change", input: { set: { "ann.prefs": { tone: "calm", pacing: 2 } } }, request: "set-1", seen: v1.seen })).body.ok, true);
  const v2 = (await events()).at(-1)!;
  assert.equal(v2.type, "views");
  assert.deepEqual(v2.settings?.["ann.prefs"], { tone: "calm", pacing: 2, hints: false });
  assert.match(JSON.stringify(v2.panel), /"calm"/);

  assert.equal((await post(`/games/${created.body.id}/call`, { name: "kernel@1/undo", input: null, request: "undo-1", seen: v2.seen })).body.ok, true);
  const v3 = (await events()).at(-1)!;
  assert.equal(v3.type, "views");
  assert.deepEqual(v3.settings?.["ann.prefs"], { tone: "tense", pacing: 4, hints: false });
});
