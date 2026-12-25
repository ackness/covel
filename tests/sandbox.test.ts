import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";
import { createKernel, definePlugin, defineContract, translate, view, type Game } from "#kernel";
import { limit, turnBudget } from "../cli/sandbox/limits.ts";
import { sandbox } from "../cli/sandbox.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const imports = `
  import { defineContract, definePlugin, appendOnly, main, view, kernel, every } from "#kernel";
  import { z } from "zod";
`;
function load(source: string, id = "test.first") {
  const code = imports + source;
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
    state: { maybe: z.string().nullable().default(null), n: z.int().refine(v => v >= 0, "negative").default(0), log: appendOnly(z.string()) }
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
          case "HUGE": return "雪".repeat(340000);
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
  const pause = defineContract("pause@1", { methods: { wait: { input:z.null(), output:z.string(), effect:"write" } } });
  const host = definePlugin({id:"test.host"}).provide(pause, {
    async wait(_, ctx) { await ctx.preview("waiting"); return resume; },
  });
  const kernel = createKernel({plugins:[storageSqlite(":memory:"),a,b,host]});
  return async (id: string, max = 2) => {
    const game = await kernel.create({id, main:a.id, plugins:[a.id,b.id,host.id], settings:{[a.id]:{max}}});
    const result = await game.resume();
    assert.ok(result?.ok, JSON.stringify(result));
    return game;
  };
}
const read = (game: Game) => game.call("first@1/read", null);
const initial = {ok:true, value:"1:Day 0::Mon"};

test("each nested call, other game and undo sees a clean module and only its draft", async () => {
  const create = await setup();
  const a = await create("a"), b = await create("b");
  assert.deepEqual(await read(a), initial);
  assert.deepEqual(await a.call("first@1/run", "add"), {ok:true,value:"1:Day 1:en:Mon"});
  assert.match(JSON.stringify(a.steps().at(-1)?.shows), /item-\w{4}/);
  assert.deepEqual(await read(b), initial);
  assert.ok((await a.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await read(a), initial);
  assert.ok((await a.call("kernel@1/change", {add:{"test.first":{days:["Tue"]}}})).ok);
  assert.deepEqual(await read(a), {ok:true,value:"1:Day 0::Mon/Tue"});
  await assert.rejects(create("bad",0), /test.first settings.*too many days/s);
});

test("full schemas run inside the guest, including input and output checks", async () => {
  const game = await (await setup())("a");
  assert.deepEqual(await game.call("first@1/length",null), {ok:true,value:4});
  assert.notDeepEqual(await game.call("first@1/dice",null), await game.call("first@1/dice",null));
  for (const [command, error] of [["bad",/bad command/],["!",/pattern/i],["negative",/negative/],["invalid",/bad output/]] as const) {
    const result = await game.call("first@1/run",command);
    assert.ok(!result.ok);
    assert.equal(result.error.code,"invalid_input");
    assert.match(result.error.message,error);
    assert.deepEqual(await read(game), initial);
  }
  assert.deepEqual(await game.call("first@1/run","secret"),{ok:true,value:'not_found:test.first has no state "secret":false'});
  assert.deepEqual(await game.call("first@1/run","globals"),{ok:true,value:"undefined,undefined,undefined,undefined"});
  assert.equal((await game.call("first@1/run","import")).ok,false);
});

test("the host keeps its own contracts and never compiles a guest pattern", async () => {
  const plugin = await load(`
    const fake = defineContract("view@1",{methods:{show:{input:z.string(),output:z.any(),effect:"write",callers:["player"]}}});
    export default definePlugin({id:"test.first",settings:z.object({s:z.string().regex(/^only$/)})})
      .provide(fake,{show:async()=>[]});
  `);
  assert.equal(plugin.provides.get("view@1")?.contract,view);
  assert.ok(plugin.settings?.safeParse({s:"other"}).success);
  for (const [spec, error] of [
    ['id:"test.other"', /Expected default export/],
    ['id:"test.first", state:{["__proto__"]:z.int().default(0)}', /Invalid key/],
    ['id:"test.first", settings:z.object({x:z.string().meta({grows:true})})', /Only lists can grow/],
    ['id:"test.first", settings:z.object({x:z.array(z.string()).default(1).meta({grows:true})})', /Only lists can grow/],
    ['id:"test.first", settings:z.object({x:z.array(z.string()).default(null).meta({grows:true})})', /Only lists can grow/],
    ['id:"test.first", state:{x:z.bigint().default(0n)}', /state.x/],
    ['id:"test.first", state:{x:Array.from({length:30}).reduce(s=>z.array(s),z.string()).default([])}', /nesting/],
    ['id:"test.first", state:{x:z.string().meta({$ref:"#"}).default("")}', /schema/],
    ['id:"test.first", state:Object.fromEntries(Array.from({length:270},(_,i)=>["x"+i,z.int().default(i)]))', /schema/],
  ] as const) await assert.rejects(load("export default definePlugin({" + spec + "})"), error);
});

test("outside plugins may hand off only to themselves or back, including every()", async () => {
  const game = await (await setup())("a");
  for (const command of ["tools","lists","other"]) {
    const result = await game.call("first@1/run",command);
    assert.ok(!result.ok && result.error.code === "not_allowed", JSON.stringify(result));
    assert.match(result.error.message,/Outside plugins cannot use kernel@1/);
    assert.deepEqual(await read(game), initial);
  }
  for (const command of ["self","back"]) assert.ok((await game.call("first@1/run",command)).ok);
});

test("method names cannot trigger implicit calls on clients", async () => {
  for (const key of ["toJSON","then","constructor"]) {
    await assert.rejects(load(contracts + `
      const names = defineContract("names@1",{methods:{${key}:read}});
      export default definePlugin({id:"test.first",uses:{names}});
    `), /Invalid key|Reserved method name/);
  }
});

test("the bridge is fixed and only publishes strings, with no idle guest waits", async () => {
  const game = await (await setup())("a");
  assert.deepEqual(await game.call("first@1/run","bridge"), {ok:true,value:"true"});
  const previews: unknown[] = [];
  game.subscribe(event => { if (event.type === "preview") previews.push(event.text); });
  for (const [command, error] of [["preview", /Expected preview text/], ["empty", /waits for nothing/]] as const) {
    const result = await game.call("first@1/run",command);
    assert.ok(!result.ok);
    assert.match(result.error.message, error);
  }
  assert.deepEqual(previews, []);
});

test("a guest chooses neither the code nor the length of an error freely", async () => {
  const result = await (await (await setup())("a")).call("first@1/run", "error");
  assert.ok(!result.ok);
  assert.notEqual(result.error.code, "added");
  assert.ok(result.error.message.length <= 500);
});

test("formatting limits apply on both sides while another game awaits the host", async () => {
  const words = { en: { many: "{n}".repeat(4) } };
  assert.equal(translate(words,"en","many",{n:"a".repeat(249997)})?.length, 999988);
  assert.throws(() => translate(words,"en","many",{n:"a".repeat(250000)}), /Message too long/);
  assert.throws(() => translate({ en: { big: "a".repeat(20_001) } },"en","big"), /Message too long/);
  const resume = Promise.withResolvers<string>();
  const create = await setup(resume.promise);
  const waiting = await waitInGuest(await create("waiting"));
  const game = await create("a");
  const result = await game.call("first@1/run","long");
  assert.ok(!result.ok && /Message too long/.test(result.error.message), JSON.stringify(result).slice(0,200));
  resume.resolve("done");
  assert.deepEqual(await waiting.result, {ok:true,value:"done"});
});

test("resource failures discard the whole step and leave the next call usable", async () => {
  const game = await (await setup())("a");
  const steps = game.steps().length;
  for (const command of ["loop","micro","regex","memory","huge","requests","burst","a".repeat(1000001)]) {
    const result = await game.call("first@1/run",command);
    assert.ok(!result.ok,command.slice(0,10));
    assert.equal(game.steps().length,steps);
    assert.deepEqual(await read(game),initial);
  }
});

async function waitInGuest(game: Game) {
  const begun = Promise.withResolvers<void>();
  const leave = game.subscribe(event => { if (event.type === "preview") begun.resolve(); });
  const result = game.call("first@1/run","wait");
  await Promise.race([begun.promise,result.then(r => assert.fail(JSON.stringify(r)))]);
  leave();
  return {result};
}

test("computing time accumulates over turns but excludes host waits", t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let budget = turnBudget();
  now += 1_000;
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

test("oversized linear memory is refused before snapshotting", async () => {
  await assert.rejects(load(`
    const table = new Uint8Array(${limit.snapshot});
    export default definePlugin({id:"test.first"});
  `), /snapshot too large/);
});

test("the host rejects a request list in place of a description", async t => {
  const events = t.mock.method(ChildProcess.prototype,"emit");
  const create = await setup();
  const game = await create("a");
  const waiting = await waitInGuest(game);
  try {
    const reply = events.mock.calls.findLast(e => e.arguments[0] === "message")!;
    const worker = reply.this as ChildProcess;
    worker.prependOnceListener("message", (packet: any) => { packet.raw = " []"; });
    await assert.rejects(load(source), /Expected plugin description object/);
  } finally {
    game.stop();
    await waiting.result;
  }
});

test("one reply per turn, one pack per child, and immediate replacement at idle", async t => {
  const create = await setup();
  const game = await create("a"), other = await create("b");
  const events = t.mock.method(ChildProcess.prototype,"emit");
  const waiting = await waitInGuest(game);
  const replies = () => events.mock.calls.filter(e => e.arguments[0] === "message");
  const worker = replies()[0]!.this as ChildProcess;
  const sends = t.mock.method(worker, "send");
  const code = 'export default definePlugin({id:"test.first"});';
  await load(code);
  await load(code);
  assert.equal(sends.mock.calls.filter(c => (c.arguments[0] as any).pack).length, 1);
  const idle = limit.idle;
  try {
    limit.idle = 0;
    assert.deepEqual(await read(other), initial);
    assert.ok(replies().every(r => {
      const { id, raw, rss } = r.arguments[1] as any;
      return r.this === worker && id && typeof raw === "string" && rss > 0;
    }));
  } finally {
    limit.idle = idle;
    game.stop();
    await waiting.result;
  }
  assert.deepEqual(await read(other), initial);
  assert.notEqual(replies().at(-1)!.this, worker);
});

test("VM capacity is bounded and returned on cancellation", async () => {
  const create = await setup();
  const games = await Promise.all(Array.from({ length: limit.vms }, (_, i) => create(String(i))));
  const extra = await create("extra");
  const pending = await Promise.all(games.map(waitInGuest));
  try {
    const full = await read(extra);
    assert.ok(!full.ok && full.error.code === "unavailable" && full.error.retryable);
  } finally {
    games.forEach(game => game.stop());
    await Promise.all(pending.map(call => call.result));
  }
  assert.deepEqual(await read(extra), initial);
});

test("stop cancels one call, a lost child fails all in flight and is replaced", async t => {
  const create = await setup();
  const game = await create("a"), other = await create("b");
  const waiting = await waitInGuest(game);
  game.stop();
  const cancelled = await waiting.result;
  assert.ok(!cancelled.ok && cancelled.error.code === "cancelled");
  assert.deepEqual(await read(game),initial);
  const events = t.mock.method(ChildProcess.prototype,"emit");
  const both = await Promise.all([waitInGuest(game),waitInGuest(other)]);
  const worker = events.mock.calls.find(c => c.arguments[0] === "message")!.this as ChildProcess;
  worker.kill("SIGKILL");
  for (const {result} of both) {
    const failed = await result;
    assert.ok(!failed.ok && failed.error.code === "unavailable" && failed.error.retryable);
  }
  assert.deepEqual(await read(game),initial);
});

test("sandboxed plugins support player settings through kernel@1/change and undo", async () => {
  const plugin = await load(`
    const cfg = defineContract("cfg@1", {
      methods: {
        read: {
          input: z.null(),
          output: z.object({ tone: z.string(), level: z.int(), locked: z.string() }),
          effect: "read",
          callers: ["player"],
        },
      },
    });
    export default definePlugin({
      id: "test.first",
      settings: z.strictObject({
        tone: z.enum(["calm", "tense"]).default("calm").describe("Tone").meta({ player: true }),
        level: z.int().min(1).max(3).meta({ player: true }).default(2),
        locked: z.string().default("fixed"),
      }),
    })
      .provide(main, { takeOver: async () => null, respond: async () => null })
      .provide(cfg, { read: async (_, ctx) => ctx.settings });
  `);
  const schema = z.toJSONSchema(plugin.settings!, { io: "input" }) as { properties: Record<string, { player?: boolean; description?: string }> };
  assert.equal(schema.properties.tone?.player, true);
  assert.equal(schema.properties.tone?.description, "Tone");
  assert.equal(schema.properties.level?.player, true);
  assert.equal(schema.properties.locked?.player, undefined);

  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), plugin] });
  const game = await kernel.create({ id: "s", plugins: [plugin.id], main: plugin.id });
  await game.resume();
  const current = () => game.call("cfg@1/read", null);
  assert.deepEqual(await current(), { ok: true, value: { tone: "calm", level: 2, locked: "fixed" } });

  const denied = await game.call("kernel@1/change", { set: { [plugin.id]: { locked: "nope" } } });
  assert.equal(!denied.ok && denied.error.code, "not_allowed");
  const bad = await game.call("kernel@1/change", { set: { [plugin.id]: { tone: "loud" } } });
  assert.equal(!bad.ok && bad.error.code, "invalid_input");
  const outOfRange = await game.call("kernel@1/change", { set: { [plugin.id]: { level: 9 } } });
  assert.equal(!outOfRange.ok && outOfRange.error.code, "invalid_input");
  assert.deepEqual(await current(), { ok: true, value: { tone: "calm", level: 2, locked: "fixed" } });

  assert.ok((await game.call("kernel@1/change", { set: { [plugin.id]: { tone: "tense", level: 3 } } })).ok);
  assert.deepEqual(await current(), { ok: true, value: { tone: "tense", level: 3, locked: "fixed" } });
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await current(), { ok: true, value: { tone: "calm", level: 2, locked: "fixed" } });
});

test("sandboxed plugins can return scene views", async () => {
  const plugin = await load(`
    export default definePlugin({
      id: "test.first",
      state: { where: z.string().default("Harbour") },
    })
      .provide(main, {
        takeOver: async () => null,
        async respond({ text }, ctx) { await ctx.state.set("where", text); return null; },
      })
      .provide(view, {
        async show(_, ctx) {
          const where = await ctx.state.get("where");
          return [
            { place: "scene", block: { type: "card", title: where, image: "w/bg.webp" } },
            { place: "scene", block: { type: "card", title: "Ada", image: "w/ada.webp" } },
          ];
        },
      });
  `);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), plugin] });
  const game = await kernel.create({ id: "sc", plugins: [plugin.id], main: plugin.id });
  await game.resume();
  assert.deepEqual(
    (await game.views()).map((v) => [v.place, v.block]),
    [
      ["scene", { type: "card", title: "Harbour", image: "w/bg.webp", rows: [] }],
      ["scene", { type: "card", title: "Ada", image: "w/ada.webp", rows: [] }],
    ],
  );
  assert.ok((await game.call("main@1/respond", { text: "Tavern" })).ok);
  const moved = (await game.views())[0]?.block;
  assert.equal(moved?.type === "card" && moved.title, "Tavern");
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  const back = (await game.views())[0]?.block;
  assert.equal(back?.type === "card" && back.title, "Harbour");
});

test("sandboxed plugins can combine player settings, scene views and sound blocks", async () => {
  const plugin = await load(`
    export default definePlugin({
      id: "test.first",
      settings: z.strictObject({
        bgm: z.string().default("w/calm.ogg").meta({ player: true }),
      }),
    })
      .provide(main, {
        takeOver: async () => null,
        async respond({ text }, ctx) {
          await ctx.show({ type: "text", text });
          await ctx.show({ type: "sound", asset: "w/chime.ogg" });
          return null;
        },
      })
      .provide(view, {
        async show(_, ctx) {
          return [
            { place: "scene", block: { type: "card", title: "Dock", image: "w/dock.webp" } },
            { place: "scene", block: { type: "sound", asset: ctx.settings.bgm, loop: true } },
          ];
        },
      });
  `);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), plugin] });
  const game = await kernel.create({ id: "all", plugins: [plugin.id], main: plugin.id });
  await game.resume();
  assert.ok((await game.call("main@1/respond", { text: "Listen" })).ok);
  assert.deepEqual(game.steps().at(-1)!.shows.map((s) => s.block), [
    { type: "text", text: "Listen" },
    { type: "sound", asset: "w/chime.ogg", loop: false },
  ]);
  assert.ok((await game.call("kernel@1/change", { set: { [plugin.id]: { bgm: "w/storm.ogg" } } })).ok);
  assert.deepEqual((await game.views()).map((v) => [v.place, v.block]), [
    ["scene", { type: "card", title: "Dock", image: "w/dock.webp", rows: [] }],
    ["scene", { type: "sound", asset: "w/storm.ogg", loop: true }],
  ]);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.deepEqual((await game.views())[1]?.block, { type: "sound", asset: "w/calm.ogg", loop: true });
});

test("sandboxed settings refinements and string rules reject before committing change.set or NewGame.with", async () => {
  const plugin = await load(`
    export default definePlugin({
      id: "test.first",
      settings: z.strictObject({
        level: z.int().min(1).max(5).default(2).meta({ player: true }),
        ceiling: z.int().default(3),
        title: z.string().min(1).default("ok").meta({ player: true }),
      }).refine((v) => v.level <= v.ceiling, "level exceeds ceiling"),
    })
      .provide(main, { takeOver: async () => null, respond: async () => null })
      .provide(view, {
        show: async (_, ctx) => [{ place: "panel", block: { type: "text", text: ctx.settings.level + ":" + ctx.settings.title } }],
      });
  `);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), plugin] });

  // Invalid NewGame.with and initial settings leave no saved game.
  await assert.rejects(
    kernel.create({ id: "bad-with", plugins: [plugin.id], main: plugin.id, with: [{ set: { [plugin.id]: { level: 4 } } }] }),
    { code: "invalid_input", message: /level exceeds ceiling/ },
  );
  await assert.rejects(
    kernel.create({ id: "bad-title", plugins: [plugin.id], main: plugin.id, with: [{ set: { [plugin.id]: { title: "" } } }] }),
    { code: "invalid_input" },
  );
  assert.deepEqual(await kernel.list(), [], "failed creation leaves no stored game");

  const game = await kernel.create({ id: "ok", plugins: [plugin.id], main: plugin.id });
  await game.resume();
  const initialSteps = game.steps().length;
  const viewText = async () => {
    const first = (await game.views())[0]?.block;
    return first?.type === "text" ? first.text : "";
  };
  assert.equal(await viewText(), "2:ok");

  // Refined and min-length failures commit no step and leave views & subsequent calls healthy.
  const tooHigh = await game.call("kernel@1/change", { set: { [plugin.id]: { level: 4 } } });
  assert.equal(!tooHigh.ok && tooHigh.error.code, "invalid_input");
  assert.match(!tooHigh.ok ? tooHigh.error.message : "", /level exceeds ceiling/);
  assert.equal(game.steps().length, initialSteps);
  assert.equal(await viewText(), "2:ok");

  const emptyTitle = await game.call("kernel@1/change", { set: { [plugin.id]: { title: "" } } });
  assert.equal(!emptyTitle.ok && emptyTitle.error.code, "invalid_input");
  assert.equal(game.steps().length, initialSteps);
  assert.equal(await viewText(), "2:ok");

  assert.ok((await game.call("kernel@1/change", { set: { [plugin.id]: { level: 3, title: "good" } } })).ok);
  assert.equal(game.steps().length, initialSteps + 1);
  assert.equal(await viewText(), "3:good");
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal(await viewText(), "2:ok");
});

test("sandboxed plugins also respect outer false metadata overrides and inherited inner true", async () => {
  const plugin = await load(`
    const read = defineContract("meta@1", {
      methods: {
        settings: {
          input: z.null(),
          output: z.object({
            lockedDefault: z.string(),
            inherited: z.string(),
            closedList: z.array(z.string()),
            openList: z.array(z.string()),
          }),
          effect: "read",
          callers: ["player"],
        },
      },
    });
    export default definePlugin({
      id: "test.first",
      settings: z.strictObject({
        lockedDefault: z.string().meta({ player: true }).default("fixed").meta({ player: false }),
        lockedOpt: z.string().meta({ player: true }).optional().meta({ player: false }),
        inherited: z.string().meta({ player: true }).default("ok").describe("Label"),
        closedList: z.array(z.string()).meta({ grows: true }).default([]).meta({ grows: false }),
        openList: z.array(z.string()).meta({ grows: true }).default([]),
      }),
    })
      .provide(main, { takeOver: async () => null, respond: async () => null })
      .provide(read, {
        settings: async (_, ctx) => ({
          lockedDefault: ctx.settings.lockedDefault,
          inherited: ctx.settings.inherited,
          closedList: ctx.settings.closedList,
          openList: ctx.settings.openList,
        }),
      });
  `);
  const probeContract = defineContract("probe@1", {
    methods: { lists: { input: z.null(), output: z.array(z.string()), effect: "read", callers: ["player"] } },
  });
  const probe = definePlugin({ id: "test.probe", uses: { kernel: (await import("#kernel")).kernel } })
    .provide(probeContract, { lists: async (_, ctx) => (await ctx.use.kernel.additions(null)).map((item) => item.list) });
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), plugin, probe] });
  const game = await kernel.create({ id: "m", plugins: [plugin.id, probe.id], main: plugin.id });
  await game.resume();
  assert.deepEqual(await game.call("probe@1/lists", null), { ok: true, value: ["openList"] });

  for (const input of [
    { set: { [plugin.id]: { lockedDefault: "changed" } } },
    { set: { [plugin.id]: { lockedOpt: "changed" } } },
    { add: { [plugin.id]: { closedList: ["x"] } } },
  ] as const) {
    const before = game.steps().length;
    const res = await game.call("kernel@1/change", input as never);
    assert.equal(!res.ok && res.error.code, "not_allowed", JSON.stringify(res));
    assert.equal(game.steps().length, before);
  }

  assert.ok((await game.call("kernel@1/change", {
    set: { [plugin.id]: { inherited: "yes" } },
    add: { [plugin.id]: { openList: ["ok"] } },
  })).ok);
  assert.deepEqual(await game.call("meta@1/settings", null), {
    ok: true,
    value: { lockedDefault: "fixed", inherited: "yes", closedList: [], openList: ["ok"] },
  });
});

test("undo and goto reject tightened sandboxed settings before committing and still allow valid history", async () => {
  const makePlugin = (cap: number) => load(`
    export default definePlugin({
      id: "test.first",
      settings: z.strictObject({
        level: z.int().min(1).max(5).default(2).meta({ player: true }),
      }).refine((v) => v.level <= ${cap}, "level exceeds ${cap}"),
    })
      .provide(main, { takeOver: async () => null, respond: async () => null })
      .provide(view, {
        show: async (_, ctx) => [{ place: "panel", block: { type: "text", text: "level=" + ctx.settings.level } }],
      });
  `);
  const viewText = async (game: Game) => {
    const first = (await game.views())[0]?.block;
    return first?.type === "text" ? first.text : "";
  };

  // Save created under v1 (cap 5): 2 -> 4 -> 3.
  const v1 = await makePlugin(5);
  const k1 = createKernel({ plugins: [storageSqlite(":memory:"), v1] });
  const g1 = await k1.create({ id: "g1", plugins: [v1.id], main: v1.id });
  await g1.resume();
  const validStep = g1.steps().at(-1)!.seq;
  assert.ok((await g1.call("kernel@1/change", { set: { [v1.id]: { level: 4 } } })).ok);
  const invalidStep = g1.steps().at(-1)!.seq;
  assert.ok((await g1.call("kernel@1/change", { set: { [v1.id]: { level: 3 } } })).ok);
  const saved = await k1.save("g1");

  // Restored under v2 (cap 3): head (3) opens cleanly, undo and goto(invalidStep) reject without committing.
  const v2 = await makePlugin(3);
  const k2 = createKernel({ plugins: [storageSqlite(":memory:"), v2] });
  const g2 = await k2.restore("g2", saved);
  assert.equal(await viewText(g2), "level=3");
  const stepsBefore = g2.steps().length;

  const undone = await g2.call("kernel@1/undo", null);
  assert.equal(!undone.ok && undone.error.code, "invalid_input");
  assert.match(!undone.ok ? undone.error.message : "", /level exceeds 3/);
  assert.equal(g2.steps().length, stepsBefore);
  assert.equal(await viewText(g2), "level=3");

  const jumpedBad = await g2.call("kernel@1/goto", { step: invalidStep });
  assert.equal(!jumpedBad.ok && jumpedBad.error.code, "invalid_input");
  assert.equal(g2.steps().length, stepsBefore);
  assert.equal(await viewText(g2), "level=3");

  // Game remains playable and jumping to a valid historical step (level=2) still succeeds.
  assert.ok((await g2.call("main@1/respond", { text: "still works" })).ok);
  assert.ok((await g2.call("kernel@1/goto", { step: validStep })).ok);
  assert.equal(await viewText(g2), "level=2");

  // Aborted signal cancels checkSettings immediately.
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(v2.checkSettings!({ level: 2 }, ac.signal), { code: "cancelled" });
});
