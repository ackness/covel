import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, fail, main } from "#kernel";
import { decision } from "#contracts/decision";
import { model } from "#contracts/model";
import { createProgram, loadWorld } from "../cli/program.ts";
import { readTexts } from "../cli/texts.ts";
import { createDebugStore, debugPlugin } from "../plugins/debug-jsonl/index.ts";
import { estimateCost, models } from "../plugins/models/index.ts";
import narrator from "../plugins/narrator/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { checkTestHygiene, extractCodeDataSlots, extractDocDataSlots, findModuleSpecifiers, isAiSdkSpecifier, isAllowedContractImport, isAllowedPluginImport, isHostPluginSource } from "../scripts/check.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { cleanup } from "./cleanup.ts";
import { startWeb, tempDir } from "./http-harness.ts";

test("debug store records model & decision calls, sanitizes paths/purposes, enforces retention/expiry, isolates trace, and checks AI SDK boundary", async (t) => {
  const dir = await tempDir(t, "covel-a9-store-");
  let clock = Date.now();
  const summaryPath = join(dir, "debug.summary.json");
  const tracePath = join(dir, "debug.trace.jsonl");
  let failRename = false;
  const store = createDebugStore({
    path: summaryPath, tracePath, now: () => clock,
    rename: (a, b) => { if (failRename) throw new Error("EACCES"); return renameSync(a, b); },
  });
  const fakeSecret = "test-secret-never-appear-1234567890";

  const fakeModel = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose }) {
      if (purpose === "fail-me") throw fail("unavailable", `upstream failed ${fakeSecret}`);
      return { model: "main/story-pro", text: `secret prose ${fakeSecret}`, toolCalls: [], usage: { input: 1000, cached: 625, output: 200 } };
    },
  });
  const kernel = createKernel({
    plugins: [storageMemory(), debugPlugin(store), fakeModel, narrator],
    texts: { "official.narrator": readTexts(join(import.meta.dirname, "../plugins/narrator/texts")) },
  });
  const game = await kernel.create({ id: "g1", language: "en", main: "official.narrator", plugins: ["official.narrator"], settings: { "official.narrator": { world: `hidden world ${fakeSecret}` } } });
  assert.ok((await game.call("main@1/respond", { text: "Open the door" })).ok);

  const prices = { prices: { "main/story-pro": { input: 2, cached: 0.5, output: 8 }, "local/C:/models/voice.gguf": { input: 1, output: 0 }, "local//example/model.gguf": { input: 2, output: 0 }, "openrouter/anthropic/claude-3.5-sonnet": { input: 3, output: 0 } } };
  const rep = store.report({ game: "g1", costOf: (m, u) => estimateCost(prices, m, u) });
  assert.deepEqual([rep.file, rep.calls.length, rep.totals.input, rep.totals.cached, rep.totals.output, rep.totals.cacheShare], [true, 2, 2000, 1250, 400, 62.5]);
  assert.ok(Math.abs((rep.calls[0]!.cost ?? 0) - 0.0026625) < 1e-9 && Math.abs((rep.totals.cost ?? 0) - 0.005325) < 1e-9);
  assert.equal(JSON.stringify(rep).includes(fakeSecret) || JSON.stringify(rep).includes(dir), false);

  // Capability probes belong in the raw trace only, even when the optional method is missing.
  for (const ok of [true, false]) store.record({
    time: new Date(clock).toISOString(), game: "g1", step: 2, id: 33, parent: null, plugin: "official.models",
    name: "model@1/supportsParallelText", input: null, ms: 1,
    result: ok ? { ok, value: true } : { ok, error: { code: "unavailable", message: "not implemented", retryable: false } },
  });
  assert.deepEqual(store.report({ game: "g1", costOf: (m, u) => estimateCost(prices, m, u) }), rep);
  assert.equal(readFileSync(tracePath, "utf8").match(/model@1\/supportsParallelText/g)?.length, 2);

  // Failed call records error code only; expired record (>7d) pruned; path/free-text redacted while preserving pricing.
  const rec = (id: number, g: string, purpose: string, modelName: string, offsetMs = 0, ok = true) => store.record({
    time: new Date(clock + offsetMs).toISOString(), game: g, step: id, id, parent: null, plugin: "official.models", name: "model@1/text",
    input: { purpose, messages: [{ role: "user", text: fakeSecret }], tools: [], preview: false },
    result: ok
      ? { ok: true, value: { model: modelName, text: "ok", toolCalls: [], usage: { input: 1_000_000, cached: 0, output: 0 } } }
      : { ok: false, error: { code: "unavailable", message: `bad key ${fakeSecret}`, retryable: true } },
    ms: 10,
  });
  rec(99, "g2", "judge", "main/story-pro", 0, false);
  const g2Rep = store.report({ game: "g2" });
  assert.deepEqual([g2Rep.calls[0]!.ok, g2Rep.calls[0]!.error, g2Rep.totals.failed, JSON.stringify(g2Rep).includes(fakeSecret)], [false, "unavailable", 1, false]);
  rec(100, "old-game", "narrate", "main/old", -10 * 86_400_000);
  assert.equal(store.report({ game: "old-game" }).calls.length, 0);

  rec(101, "g-path", "A story sentence with spaces", "local/C:/models/voice.gguf", 1000);
  rec(102, "g-path", "narrate", "local/../models/example.gguf", 2000);
  rec(103, "g-path", "narrate", "local//example/model.gguf", 3000);
  rec(104, "g-path", "narrate", "openrouter/anthropic/claude-3.5-sonnet", 4000);
  rec(105, "g-path", "narrate", "ollama/llama3:8b", 5000);
  const pRep = store.report({ game: "g-path", costOf: (m, u) => estimateCost(prices, m, u) });
  const byId = new Map(pRep.calls.map((c) => [c.id, c]));
  assert.deepEqual([byId.get(101)!.purpose, byId.get(101)!.model, byId.get(102)!.model, byId.get(103)!.model, byId.get(104)!.model, byId.get(105)!.model],
    ["[custom]", "[model]", "[model]", "[model]", "openrouter/anthropic/claude-3.5-sonnet", "ollama/llama3:8b"]);
  assert.equal(JSON.stringify(pRep).includes("C:/models") || JSON.stringify(pRep).includes("..") || JSON.stringify(pRep).includes("model.gguf"), false);
  assert.equal(pRep.totals.cost, 6);
  assert.equal(createDebugStore({ path: summaryPath, now: () => clock }).report({ game: "g-path", costOf: (m, u) => estimateCost(prices, m, u) }).totals.cost, 6);

  // Retention trim persists, rename failure preserves memory, clear leaves raw trace untouched, idle expiry never resurrects.
  const traceCount = readFileSync(tracePath, "utf8").trim().split("\n").length;
  store.setRetention({ days: 1, maxRecords: 10 });
  assert.deepEqual(createDebugStore({ path: summaryPath, now: () => clock }).getRetention(), { days: 1, maxRecords: 10 });
  failRename = true;
  assert.throws(() => store.clear(), /EACCES/);
  assert.throws(() => store.setRetention({ days: 30, maxRecords: 20 }), /EACCES/);
  assert.deepEqual(store.getRetention(), { days: 1, maxRecords: 10 });
  failRename = false;
  store.clear("g2");
  assert.equal(store.report({ game: "g2" }).calls.length, 0);
  assert.equal(store.report({ game: "g1" }).calls.length, 2);

  clock += 2 * 86_400_000;
  assert.equal(store.report().calls.length, 0);
  assert.equal((JSON.parse(readFileSync(summaryPath, "utf8")) as { calls: unknown[] }).calls.length, 0);
  rec(106, "g-exp", "narrate", "main/fresh");
  clock += 2 * 86_400_000;
  store.setRetention({ days: 30, maxRecords: 500 });
  assert.equal(store.report().calls.length, 0);
  store.clear();
  assert.equal(readFileSync(tracePath, "utf8").trim().split("\n").length, traceCount + 1);

  // decision@1/decide usage, cost, and failures recorded without leaking decision state.
  process.env.TEST_VC_DBG_KEY = "vck-debug-test-key";
  t.after(() => { delete process.env.TEST_VC_DBG_KEY; });
  const decStore = createDebugStore();
  let mode: "ok" | "fail" = "ok";
  const decCfg = { providers: { vc: { type: "vercel" as const, key: "TEST_VC_DBG_KEY" } }, text: { default: "vc/openai/gpt-4o", decision: "vc/typesafe-ai/jev" }, prices: { "vc/typesafe-ai/jev": { input: 2, output: 10 } } };
  const decModels = models(decCfg, {
    fetch: async () => mode === "ok"
      ? new Response(JSON.stringify({ answers: { ok: { type: "boolean", probability: 0.8 } }, usage: { inputTokens: 80, outputTokens: 15 } }), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ error: { message: "down", type: "internal_server_error" } }), { status: 503, headers: { "content-type": "application/json" } }),
  });
  const decCaller = definePlugin({ id: "test.dbg-dec", uses: { decision } }).provide(main, {
    takeOver: async () => null, async respond(_, ctx) { await ctx.use.decision.decide({ state: "SECRET_PLOT_STATE_XYZ", questions: { ok: { type: "boolean", instructions: "ok?" } } }); return null; },
  });
  const decGame = await createKernel({ plugins: [storageMemory(), debugPlugin(decStore), decModels, decCaller] }).create({ id: "dbg-dec", main: "test.dbg-dec", plugins: ["test.dbg-dec"] });
  assert.equal((await decGame.call("main@1/respond", { text: "1" })).ok, true);
  mode = "fail";
  assert.equal((await decGame.call("main@1/respond", { text: "2" })).ok, false);
  const decRep = decStore.report({ includeDetail: true, costOf: (m, u) => estimateCost(decCfg, m, u) });
  assert.deepEqual([decRep.totals.calls, decRep.totals.failed, decRep.totals.input, decRep.totals.output], [2, 1, 80, 15]);
  assert.deepEqual([decRep.calls[0]!.purpose, decRep.calls[0]!.ok, decRep.calls[0]!.error, decRep.calls[1]!.model, decRep.calls[1]!.detail], ["decision", false, "unavailable", "vc/typesafe-ai/jev", undefined]);
  assert.ok(Math.abs((decRep.totals.cost ?? 0) - ((80 * 2 + 15 * 10) / 1_000_000)) < 1e-12);
  assert.equal(JSON.stringify(decRep).includes("SECRET_PLOT_STATE_XYZ"), false);

  // AI SDK static boundary parser & mechanical anti-bloat helpers.
  const hits = (code: string) => findModuleSpecifiers(code).filter(isAiSdkSpecifier);
  assert.deepEqual(hits('import("ai"); import(("ai")); import((("ai/rsc"))); import(/* c */ (`@ai-sdk/openai`)); import((`@ai-sdk/${p}`)); import(("a") + ("i")); require(("ai/rsc")); require(`@ai-sdk/google`); createRequire(import.meta.url)(("@ai-sdk/anthropic"));'),
    ["ai", "ai", "ai/rsc", "@ai-sdk/openai", "@ai-sdk/", "ai", "ai/rsc", "@ai-sdk/google", "@ai-sdk/anthropic"]);
  assert.deepEqual(hits('// import(("ai"))\n/* require(("ai")) */\nconst s = \'import(("ai"))\';\nconst r = /import\\(\\("ai"\\)\\)/;\nconst fn = (x: string) => x; fn(("ai"));\nimport { z } from "zod"; import(("zod"));'), []);

  assert.deepEqual([...extractCodeDataSlots(['<div data-slot="shell" /><span data-slot={ok ? "a-1" : \'b-2\'} />'])].sort(), ["a-1", "b-2", "shell"]);
  assert.deepEqual([...(extractDocDataSlots('| Area | `data-slot` Hooks |\n| --- | --- |\n| **X** | `shell`, `a-1` |\n## Next\n`ignored`') ?? [])].sort(), ["a-1", "shell"]);
  assert.equal(extractDocDataSlots("# No table"), null);
  const rawWeb = ["create", "Web({})"].join(""), rawPlay = ["cli", "play.ts"].join("/"), rawAsyncWait = ["waitFor", "Function(async () => true)"].join("");
  const hygiene = checkTestHygiene([
    { path: "tests/foo-fixes.test.ts", src: "" },
    { path: "tests/new.test.ts", src: `${rawWeb}; "${rawPlay}"` },
    { path: "tests/http-harness.ts", src: rawWeb },
    { path: "tests/browser/sample.spec.ts", src: rawAsyncWait },
  ]);
  assert.deepEqual([hygiene.problems.length, hygiene.alarms.length], [3, 1]);
  // Plugin/contract border predicates: reject cross-plugin imports (including ../models/index.ts), allow host cli shared modules only for host plugins.
  assert.equal(isAllowedPluginImport("../models/index.ts", true), false);
  assert.equal(isAllowedPluginImport("../models/index.ts", false), false);
  assert.equal(isAllowedPluginImport("./../models/index.ts", true), false);
  assert.equal(isAllowedPluginImport("../../cli/model-shared.ts", true), true);
  assert.equal(isAllowedPluginImport("../../cli/texts.ts", true), true);
  assert.equal(isAllowedPluginImport("../../cli/server.ts", true), false);
  assert.equal(isAllowedPluginImport("../../cli/model-shared.ts", false), false);
  assert.equal(isAllowedContractImport("#kernel"), true);
  assert.equal(isAllowedContractImport("./model.ts"), true);
  assert.equal(isAllowedContractImport("./../plugins/models/index.ts"), false);
  assert.equal(isAllowedContractImport("../plugins/models/index.ts"), false);
  assert.equal(isAllowedContractImport("node:fs"), false);
  assert.equal(isHostPluginSource('definePlugin({ id: "official.models", scope: "host" })'), true);
  assert.equal(isHostPluginSource('const u = "https://example.com"; definePlugin({ id: "official.models", uses: { a: b }, scope: "host" })'), true);
  assert.equal(isHostPluginSource('// scope: "host"\ndefinePlugin({ id: "official.guide" })'), false);
  assert.equal(isHostPluginSource('definePlugin({ id: "x", uses: { scope: "host" }, desc: \'scope: "host"\' })'), false);
  assert.equal(isHostPluginSource('const ex = \'definePlugin({ id: "x", scope: "host" })\';'), false);
  assert.equal(isHostPluginSource('const re = /"[^"]*\'/; definePlugin({ id: "official.pg", uses: { a: b }, scope: "host" })'), true);
});

test("in-memory debug store leaves undo/restart unaffected and web /debug enforces auth, CSRF, publicMode 403, pricing, and clear", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-a9-web-");
  const db = join(dir, "games.db");

  // In-memory store without --debug file + undo/reopen.
  const prog1 = await createProgram({ games: db, models: join(dir, "missing.json") });
  clean.add(() => prog1.close());
  const world = await loadWorld(prog1.packs.worlds.get("mistport")!.folder, "en");
  const g = await prog1.kernel.create({ id: "mp1", ...world.start, first: undefined });
  assert.ok((await g.call("main@1/respond", { text: "Walk to the harbour" })).ok);
  const rep1 = prog1.debug.report({ game: "mp1" });
  assert.equal(rep1.file === false && rep1.calls.length >= 1 && rep1.calls[0]!.model === "demo" && !existsSync(join(dir, "debug.jsonl")), true);
  assert.ok((await g.call("kernel@1/undo", null)).ok);
  assert.equal(prog1.debug.report({ game: "mp1" }).calls.length, rep1.calls.length);
  const prog2 = await createProgram({ games: db, models: join(dir, "missing.json") });
  clean.add(() => prog2.close());
  assert.equal((await prog2.kernel.open("mp1")).steps().at(-1)!.call.name, "kernel@1/undo");

  // Web /debug private vs public.
  const modelsPath = join(dir, "models.json");
  const fakeKey = "test-live-secret-token-9876543210";
  writeFileSync(modelsPath, JSON.stringify({ providers: { main: { url: "https://api.example.test/v1" } }, text: { default: "main/story" }, prices: { "main/story": { input: 3, cached: 0.75, output: 12 } } }));
  writeFileSync(join(dir, "keys.json"), JSON.stringify({ main: { url: "https://api.example.test/v1", key: fakeKey } }));
  const prog = await createProgram({ games: join(dir, "web.db"), models: modelsPath });
  clean.add(() => prog.close());
  prog.debug.record({
    time: new Date().toISOString(), game: "g-priced", step: 1, id: 1, parent: null, plugin: "official.models", name: "model@1/text",
    input: { purpose: "narrate", messages: [{ role: "user", text: fakeKey }] },
    result: { ok: true, value: { model: "main/story", text: fakeKey, toolCalls: [], usage: { input: 1000, cached: 500, output: 100 } } }, ms: 123,
  });
  const priv = await startWeb(clean, { ...prog, password: "secret" });
  const pub = await startWeb(clean, { public: await createPublicVisitors({}) });
  const auth = { authorization: `Basic ${Buffer.from(":secret").toString("base64")}` };

  assert.equal((await priv.get("/debug")).status, 401);
  assert.equal((await priv.get("/debug", { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await priv.post("/debug/clear", {}, { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await priv.get("/start", auth)).body.canDebug, true);

  const webRep = (await priv.get("/debug?game=g-priced", auth)).body;
  assert.deepEqual([webRep.calls.length, webRep.calls[0].cacheShare, webRep.calls[0].ms], [1, 50, 123]);
  assert.ok(Math.abs((webRep.totals.cost ?? 0) - 0.003075) < 1e-9);
  assert.equal(JSON.stringify(webRep).includes(fakeKey) || JSON.stringify(webRep).includes(dir), false);

  // Unreported usage is tracked separately from real zeros, excluded from pricing and token totals, and ?summary=1 omits per-call payloads.
  prog.debug.record({
    time: new Date().toISOString(), game: "g-priced", step: 2, id: 2, parent: null, plugin: "official.models", name: "model@1/text",
    input: { purpose: "narrate", messages: [{ role: "user", text: "second" }] },
    result: { ok: true, value: { model: "main/story", text: "ok", toolCalls: [], usage: { input: 999, cached: 100, output: 111, reported: false } } }, ms: 50,
  });
  const sumRep = (await priv.get("/debug?game=g-priced&summary=1", auth)).body;
  assert.deepEqual([sumRep.calls.length, sumRep.totals.calls, sumRep.totals.reportedCalls, sumRep.totals.pricedCalls, sumRep.totals.input, sumRep.totals.output], [0, 2, 1, 1, 1000, 100]);
  assert.ok(Math.abs((sumRep.totals.cost ?? 0) - 0.003075) < 1e-9);

  // Real AI SDK openai-compatible usage matrix: empty {} and partial usage stay unreported while real 0/0 counts as reported across persistence.
  const usagePath = join(dir, "usage-sdk.json");
  const uStore = createDebugStore({ path: usagePath });
  const usages: Record<string, unknown>[] = [{}, { prompt_tokens: 10 }, { prompt_tokens: 0, completion_tokens: 0 }];
  let uIdx = 0;
  const uCfg = { providers: { p: { type: "openai-compatible" as const, url: "http://127.0.0.1:1/v1" } }, text: { default: "p/m" }, prices: { "p/m": { input: 1, output: 2 } } };
  const uModels = models(uCfg, {
    fetch: async () => {
      const u = usages[uIdx++]!;
      const body = [
        `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: u })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  const uCaller = definePlugin({ id: "test.u-sdk", uses: { model } }).provide(main, {
    takeOver: async () => null, async respond(_, ctx) { await ctx.use.model.text({ purpose: "narrate", messages: [{ role: "user", text: "hi" }] }); return null; },
  });
  const uGame = await createKernel({ plugins: [storageMemory(), debugPlugin(uStore), uModels, uCaller] }).create({ id: "u-sdk", main: "test.u-sdk", plugins: ["test.u-sdk"] });
  for (let i = 0; i < 3; i++) assert.equal((await uGame.call("main@1/respond", { text: String(i) })).ok, true);
  for (const rep of [uStore, createDebugStore({ path: usagePath })].map((s) => s.report({ game: "u-sdk", costOf: (m, u) => estimateCost(uCfg, m, u) }))) {
    assert.deepEqual([rep.totals.calls, rep.totals.reportedCalls, rep.totals.pricedCalls, rep.totals.input, rep.totals.output, rep.totals.cost], [3, 1, 1, 0, 0, 0]);
  }

  assert.equal((await priv.post("/debug/retention", { days: 0, maxRecords: 50 }, auth)).status, 400);
  assert.deepEqual((await priv.post("/debug/retention", { days: 30, maxRecords: 200 }, auth)).body.retention, { days: 30, maxRecords: 200 });
  writeFileSync(modelsPath, "{not valid json");
  assert.equal((await priv.get("/debug?game=g-priced", auth)).body.calls[0].cost, undefined);
  assert.equal((await priv.post("/debug/clear", { game: "g-priced" }, auth)).status, 200);
  assert.equal((await priv.get("/debug?game=g-priced", auth)).body.calls.length, 0);

  const pubStart = (await pub.get("/start")).body;
  assert.deepEqual([pubStart.publicMode, pubStart.canDebug], [true, undefined]);
  assert.equal((await pub.get("/debug")).status, 403);
  assert.equal((await pub.post("/debug/retention", { days: 7, maxRecords: 100 })).status, 403);
  assert.equal((await pub.post("/debug/clear", {})).status, 403);
});

test("debug detail exposes scrubbed messages, tools, reasoning, and output while redacting secrets and hidden world state", async (t) => {
  const dir = await tempDir(t, "covel-detail-");
  const summaryPath = join(dir, "debug.summary.json");
  const store = createDebugStore({ path: summaryPath });
  const now = new Date().toISOString();
  const synthKey = ["sk", "live", "secret", "1234567890"].join("-");
  const synthPath = ["", "Users", "alice", "private", "key.pem"].join("/");
  store.record({
    time: now, game: "g1", step: 1, id: 1, parent: null, plugin: "official.models", name: "model@1/text",
    input: { purpose: "narrate", messages: [
      { role: "system", text: "WORLD_SECRET_BACKSTORY_DO_NOT_LEAK" },
      { role: "user", text: `[player] I inspect the seal with ${synthKey}\n\n[facts]\nSecret Debt: 42\nHidden Lore: CRYPT_SECRET` },
      { role: "user", text: "[player] Read it.\n\n[ruling]\nPRIVATE_RULING" },
    ], tools: [] },
    result: { ok: true, value: { model: "main/story", reasoning: `Thinking about Bearer abcdefghij123456 and ${synthPath}`, text: "The wax seal is cracked.", toolCalls: [], usage: { input: 200, cached: 50, output: 30 } } }, ms: 88,
  });
  store.record({
    time: now, game: "g1", step: 1, id: 2, parent: null, plugin: "official.models", name: "model@1/text",
    input: { purpose: "judge", messages: [{ role: "system", text: "JUDGE_SYSTEM_RULES" }, { role: "user", text: "HIDDEN_PLOT_SECRET_CONDITION and locked lore crypt" }], tools: [{ name: "plot@1/happened", description: "mark", input: {} }, { name: "sheet@1/change", description: "chg", input: {} }] },
    result: { ok: true, value: { model: "main/judge", reasoning: "HIDDEN_JUDGE_REASONING_SECRET", text: "none", toolCalls: [{ name: "plot@1/happened", input: { id: "secret-node" } }], usage: { input: 100, cached: 0, output: 10 } } }, ms: 41,
  });

  const summaryOnly = store.report({ game: "g1" });
  assert.deepEqual([summaryOnly.calls[0]!.detail, summaryOnly.calls[1]!.detail], [undefined, undefined]);
  assert.equal(readFileSync(summaryPath, "utf8").includes("The wax seal is cracked") || readFileSync(summaryPath, "utf8").includes("WORLD_SECRET"), false);

  const detailed = store.report({ game: "g1", includeDetail: true });
  const narrateCall = detailed.calls.find((c) => c.purpose === "narrate")!;
  const judgeCall = detailed.calls.find((c) => c.purpose === "judge")!;
  assert.match(narrateCall.detail!.messages![0]!.text, /\[system prompt redacted/);
  assert.match(narrateCall.detail!.messages![1]!.text, /\[player\] I inspect the seal with \*\*\*/);
  assert.match(narrateCall.detail!.messages![1]!.text, /\[facts redacted\]/);
  assert.match(narrateCall.detail!.reasoning!, /Bearer \*\*\* and \[path\]/);
  assert.equal(narrateCall.detail!.output, "The wax seal is cracked.");
  assert.deepEqual([judgeCall.detail!.tools, judgeCall.detail!.reasoning, judgeCall.detail!.output], [["plot@1/happened", "sheet@1/change"], undefined, "Tools: plot@1/happened"]);
  assert.match(judgeCall.detail!.messages![1]!.text, /\[judge context redacted/);

  const serialized = JSON.stringify(detailed);
  for (const forbidden of ["WORLD_SECRET_BACKSTORY_DO_NOT_LEAK", "Secret Debt", "CRYPT_SECRET", "PRIVATE_RULING", synthKey, "abcdefghij123456", synthPath, "HIDDEN_PLOT_SECRET_CONDITION", "HIDDEN_JUDGE_REASONING_SECRET", "secret-node"]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }

  // cacheWrite & cacheReported persist cleanly, feed costOf with tiered/cacheWrite pricing, and preserve v1 backward compatibility.
  const cwPath = join(dir, "debug-cache-write.json");
  writeFileSync(cwPath, JSON.stringify({
    version: 1,
    retention: { days: 7, maxRecords: 500 },
    calls: [{ id: 1, time: now, game: "g-cw", step: 1, purpose: "narrate", model: "ant/claude-sonnet-5-6", ok: true, input: 100, cached: 20, output: 10, cacheShare: 20, ms: 40 }],
  }));
  const cwStore = createDebugStore({ path: cwPath });
  cwStore.record({
    time: now, game: "g-cw", step: 2, id: 2, parent: null, plugin: "official.models", name: "model@1/text",
    input: { purpose: "narrate", messages: [{ role: "user", text: "hi" }] },
    result: { ok: true, value: { model: "ant/claude-sonnet-5-6", text: "ok", toolCalls: [], usage: { input: 250_000, cached: 100_000, cacheWrite: 50_000, output: 10_000, cacheReported: true } } },
    ms: 100,
  });
  cwStore.record({
    time: now, game: "g-cw", step: 3, id: 3, parent: null, plugin: "official.models", name: "model@1/text",
    input: { purpose: "judge", messages: [{ role: "user", text: "ok" }] },
    result: { ok: true, value: { model: "relay/m1", text: "ok", toolCalls: [], usage: { input: 500, cached: 0, output: 50, cacheReported: false } } },
    ms: 30,
  });
  const cwCfg = { providers: { ant: { type: "anthropic" as const }, relay: { url: "http://relay.local/v1" } }, text: { default: "ant/claude-sonnet-5-6" } };
  for (const rep of [cwStore, createDebugStore({ path: cwPath })].map((s) => s.report({ game: "g-cw", costOf: (m, u) => estimateCost(cwCfg, m, u) }))) {
    const c1 = rep.calls.find((c) => c.id === 1)!;
    const c2 = rep.calls.find((c) => c.id === 2)!;
    const c3 = rep.calls.find((c) => c.id === 3)!;
    assert.deepEqual([c1.cacheWrite, c1.cacheReported], [undefined, undefined]);
    assert.deepEqual([c2.cacheWrite, c2.cacheReported], [50_000, true]);
    assert.deepEqual([c3.cacheWrite, c3.cacheReported, c3.cost], [undefined, false, undefined]);
    assert.equal(rep.totals.cacheWrite, 50_000);
    const expectedC2 = (100_000 * 6 + 100_000 * 0.6 + 50_000 * 7.5 + 10_000 * 22.5) / 1_000_000;
    assert.ok(Math.abs((c2.cost ?? 0) - expectedC2) < 1e-12);
  }
});
