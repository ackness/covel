import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createKernel, view, type Game } from "#kernel";
import { limit } from "../cli/sandbox/limits.ts";
import { sandbox } from "../cli/sandbox.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const imports = `
  import { defineContract, definePlugin, appendOnly, main, view } from "#kernel";
  import { z } from "zod";
`;
function load(source: string, id = "test.first") {
  const code = imports + source;
  return sandbox(id, createHash("sha256").update(code).digest("hex"), new Map([["index.ts", Buffer.from(code)]]),
    { en: { day: "Day {n}" } });
}

const contracts = `
  const read = { input: z.null(), output: z.string(), effect: "read" };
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
    id: "test.first", uses: { echo },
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
          case "WAIT": await ctx.preview("waiting"); await new Promise(() => {}); break;
        }
        return command;
      }
    });
`;

async function setup() {
  const a = await load(source);
  const b = await load(contracts + `
    export default definePlugin({id:"test.second", uses:{first}, state:{secret:z.string().default("private")}})
      .provide(echo, { back: async (_,ctx) => ctx.use.first.read(null) });
  `, "test.second");
  const kernel = createKernel({plugins:[storageSqlite(":memory:"),a,b]});
  return async (id: string, max = 2) => {
    const game = await kernel.create({id, main:a.id, plugins:[a.id,b.id], settings:{[a.id]:{max}}});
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
    ['id:"test.first", state:{x:z.bigint().default(0n)}', /state.x/],
    ['id:"test.first", state:{x:Array.from({length:30}).reduce(s=>z.array(s),z.string()).default([])}', /nesting/],
    ['id:"test.first", state:{x:z.string().meta({$ref:"#"}).default("")}', /schema/],
    ['id:"test.first", state:Object.fromEntries(Array.from({length:270},(_,i)=>["x"+i,z.int().default(i)]))', /schema/],
  ] as const) await assert.rejects(load("export default definePlugin({" + spec + "})"), error);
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
