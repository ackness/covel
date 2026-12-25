import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, fail } from "#kernel";
import { model } from "#contracts/model";
import { createProgram, loadWorld } from "../cli/program.ts";
import { readTexts } from "../cli/texts.ts";
import { createDebugStore, debugPlugin } from "../plugins/debug-jsonl/index.ts";
import { estimateCost } from "../plugins/models/index.ts";
import narrator from "../plugins/narrator/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { findModuleSpecifiers, isAiSdkSpecifier } from "../scripts/check.ts";
import { createWeb } from "../web/server.ts";
import { closeHttp } from "./cleanup.ts";
import { createPublicVisitors } from "../web/visitors.ts";

test("debug store records model calls with cache share, cost, retention pruning, JSONL persistence, and zero secret leakage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-a9-store-"));
  try {
    let clock = Date.parse("2026-12-25T12:00:00.000Z");
    const jsonl = join(dir, "debug.jsonl");
    const store = createDebugStore({ path: jsonl, now: () => clock });
    const fakeSecret = "test-secret-never-appear-1234567890";

    const fakeModel = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async text({ purpose }) {
        if (purpose === "fail-me") throw fail("unavailable", `upstream failed ${fakeSecret}`);
        return {
          model: "main/story-pro",
          text: `secret prose ${fakeSecret}`,
          toolCalls: [],
          usage: { input: 1000, cached: 625, output: 200 },
        };
      },
    });
    const kernel = createKernel({
      plugins: [storageMemory(), debugPlugin(store), fakeModel, narrator],
      texts: { "official.narrator": readTexts(join(import.meta.dirname, "../plugins/narrator/texts")) },
    });
    const game = await kernel.create({
      id: "g1",
      language: "en",
      main: "official.narrator",
      plugins: ["official.narrator"],
      settings: { "official.narrator": { world: `hidden world ${fakeSecret}` } },
    });
    assert.ok((await game.call("main@1/respond", { text: "Open the door" })).ok);

    // Non-model calls are written to JSONL, while report() returns only compact key-free model-call summaries.
    const prices = { prices: { "main/story-pro": { input: 2, cached: 0.5, output: 8 } } };
    const rep = store.report({ game: "g1", costOf: (m, u) => estimateCost(prices, m, u) });
    assert.equal(rep.file, true);
    assert.equal(rep.calls.length, 2);
    assert.equal(rep.totals.calls, 2);
    assert.equal(rep.totals.failed, 0);
    assert.equal(rep.totals.input, 2000);
    assert.equal(rep.totals.cached, 1250);
    assert.equal(rep.totals.output, 400);
    assert.equal(rep.totals.cacheShare, 62.5);
    // Each call: (375 * 2 + 625 * 0.5 + 200 * 8) / 1e6 = (750 + 312.5 + 1600) / 1e6 = 0.0026625
    assert.ok(Math.abs((rep.calls[0]!.cost ?? 0) - 0.0026625) < 1e-9);
    assert.ok(Math.abs((rep.totals.cost ?? 0) - 0.005325) < 1e-9);
    assert.equal(JSON.stringify(rep).includes(fakeSecret), false, "report must never contain prompts, prose, or secrets");
    assert.equal(JSON.stringify(rep).includes(dir), false, "report must never leak host file paths");

    // Failed calls record only error code, never raw message/secret.
    store.record({
      time: new Date(clock).toISOString(),
      game: "g2",
      step: 1,
      id: 99,
      parent: null,
      plugin: "official.models",
      name: "model@1/text",
      input: { purpose: "judge", messages: [{ role: "user", text: fakeSecret }], tools: [], preview: false },
      result: { ok: false, error: { code: "unavailable", message: `bad key ${fakeSecret}`, retryable: true } },
      ms: 42,
    });
    const g2Rep = store.report({ game: "g2" });
    assert.equal(g2Rep.calls.length, 1);
    assert.equal(g2Rep.calls[0]!.ok, false);
    assert.equal(g2Rep.calls[0]!.error, "unavailable");
    assert.equal(g2Rep.totals.failed, 1);
    assert.equal(JSON.stringify(g2Rep).includes(fakeSecret), false);

    // Retention pruning drops expired entries by days and excess entries by maxRecords, and persists to JSONL.
    store.record({
      time: new Date(clock - 10 * 86_400_000).toISOString(),
      game: "old-game",
      step: 0,
      id: 100,
      parent: null,
      plugin: "official.models",
      name: "model@1/text",
      input: { purpose: "narrate" },
      result: { ok: true, value: { model: "main/old", text: "", toolCalls: [], usage: { input: 10, cached: 0, output: 5 } } },
      ms: 5,
    });
    assert.equal(store.report({ game: "old-game" }).calls.length, 0, "record older than default 7 days is pruned");
    store.setRetention({ days: 1, maxRecords: 10 });
    assert.deepEqual(store.getRetention(), { days: 1, maxRecords: 10 });

    // Reopening from persisted summary without passing retention restores saved policy and retained calls.
    const reopened = createDebugStore({ path: jsonl, now: () => clock });
    assert.deepEqual(reopened.getRetention(), { days: 1, maxRecords: 10 });
    assert.equal(reopened.report({ game: "g1" }).calls.length, 2);
    assert.equal(reopened.report({ game: "old-game" }).calls.length, 0);

    // Clearing one game leaves other games intact; clearing all keeps persisted retention with 0 calls.
    reopened.clear("g2");
    assert.equal(reopened.report({ game: "g2" }).calls.length, 0);
    assert.equal(reopened.report({ game: "g1" }).calls.length, 2);
    reopened.clear();
    assert.equal(reopened.report().calls.length, 0);
    const afterClearReopen = createDebugStore({ path: jsonl, now: () => clock });
    assert.deepEqual(afterClearReopen.getRetention(), { days: 1, maxRecords: 10 });
    assert.equal(afterClearReopen.report().calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("debug store sanitizes free-text purpose & path-like model, isolates raw trace, persists maxRecords/days, and preserves memory on rename failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-a9-r1-"));
  try {
    const clock = Date.parse("2026-12-25T12:00:00.000Z");
    const summaryPath = join(dir, "debug.summary.json");
    const tracePath = join(dir, "debug.trace.jsonl");
    let failRename = false;
    const store = createDebugStore({
      path: summaryPath,
      tracePath,
      now: () => clock,
      rename: (a, b) => {
        if (failRename) throw new Error("EACCES");
        return renameSync(a, b);
      },
    });

    // #9: Free-text purpose and path-like model with "//" are replaced with safe placeholders on live AND replayed reads!
    for (let i = 1; i <= 12; i++) {
      store.record({
        time: new Date(clock + i * 1000).toISOString(),
        game: "g1",
        step: i,
        id: i,
        parent: null,
        plugin: "official.models",
        name: "model@1/text",
        input: { purpose: i === 12 ? "A story sentence with spaces" : "narrate" },
        result: { ok: true, value: { model: i === 12 ? "local//example/model.gguf" : "main/story-1", text: "prose", toolCalls: [], usage: { input: 10, cached: 0, output: 5 } } },
        ms: 10,
      });
    }
    const latest = store.report().calls[0]!;
    assert.equal(latest.purpose, "[custom]");
    assert.equal(latest.model, "[model]");

    // #10: Setting maxRecords=10 trims BOTH memory and summary file immediately, persists across default reopen, and NEVER touches raw tracePath!
    store.setRetention({ days: 7, maxRecords: 10 });
    assert.equal(store.report().calls.length, 10);
    const reopened = createDebugStore({ path: summaryPath, now: () => clock });
    assert.deepEqual(reopened.getRetention(), { days: 7, maxRecords: 10 });
    assert.equal(reopened.report().calls.length, 10);
    assert.equal(readFileSync(tracePath, "utf8").trim().split("\n").length, 12, "raw trace file must remain untouched by setRetention");

    // Failed rename during clear() or setRetention() leaves memory unchanged!
    failRename = true;
    assert.throws(() => store.clear(), /EACCES/);
    assert.equal(store.report().calls.length, 10, "memory must stay intact when rename fails");
    assert.throws(() => store.setRetention({ days: 1, maxRecords: 20 }), /EACCES/);
    assert.deepEqual(store.getRetention(), { days: 7, maxRecords: 10 });

    // Succeeding clear() clears summary store while raw tracePath stays intact!
    failRename = false;
    store.clear();
    assert.equal(store.report().calls.length, 0);
    assert.equal(readFileSync(tracePath, "utf8").trim().split("\n").length, 12, "raw trace file must remain untouched by clear()");

    // #15 & #16: AI SDK boundary catches parenthesized/concatenated/template dynamic imports, require, and createRequire while ignoring strings/comments/regexes.
    const hits = (code: string) => findModuleSpecifiers(code).filter(isAiSdkSpecifier);
    assert.deepEqual(
      hits(
        'import("ai"); import(("ai")); import((("ai/rsc"))); import(/* c */ (`@ai-sdk/openai`)); ' +
        'import((`@ai-sdk/${p}`)); import(("a") + ("i")); require(("ai/rsc")); require(`@ai-sdk/google`); ' +
        'createRequire(import.meta.url)(("@ai-sdk/anthropic"));',
      ),
      ["ai", "ai", "ai/rsc", "@ai-sdk/openai", "@ai-sdk/", "ai", "ai/rsc", "@ai-sdk/google", "@ai-sdk/anthropic"],
    );
    assert.deepEqual(
      hits(
        '// import(("ai"))\n/* require(("ai")) */\nconst s = \'import(("ai"))\';\n' +
        'const r = /import\\(\\("ai"\\)\\)/;\nconst fn = (x: string) => x; fn(("ai"));\nimport { z } from "zod"; import(("zod"));',
      ),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("debug store redacts Windows drive & traversal paths while preserving multi-segment names and pricing, and persists idle expiry", () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-a9-r2-"));
  try {
    let clock = Date.parse("2026-12-25T12:00:00.000Z");
    const summaryPath = join(dir, "debug.summary.json");
    const store = createDebugStore({ path: summaryPath, retention: { days: 1, maxRecords: 50 }, now: () => clock });
    const recordModel = (id: number, modelName: string) =>
      store.record({
        time: new Date(clock + id * 1000).toISOString(),
        game: "g-path",
        step: id,
        id,
        parent: null,
        plugin: "official.models",
        name: "model@1/text",
        input: { purpose: "narrate" },
        result: { ok: true, value: { model: modelName, text: "ok", toolCalls: [], usage: { input: 1_000_000, cached: 0, output: 0 } } },
        ms: 10,
      });

    // #9: Windows drive letters, ".." traversal, and "//" paths are redacted in report, while multi-segment names and tags stay intact.
    recordModel(1, "local/C:/models/voice.gguf");
    recordModel(2, "local/../models/example.gguf");
    recordModel(3, "local//example/model.gguf");
    recordModel(4, "openrouter/anthropic/claude-3.5-sonnet");
    recordModel(5, "ollama/llama3:8b");

    const prices = {
      prices: {
        "local/C:/models/voice.gguf": { input: 1, output: 0 },
        "local//example/model.gguf": { input: 2, output: 0 },
        "openrouter/anthropic/claude-3.5-sonnet": { input: 3, output: 0 },
      },
    };
    const rep = store.report({ costOf: (m, u) => estimateCost(prices, m, u) });
    const byId = new Map(rep.calls.map((c) => [c.id, c]));
    assert.equal(byId.get(1)!.model, "[model]");
    assert.equal(byId.get(2)!.model, "[model]");
    assert.equal(byId.get(3)!.model, "[model]");
    assert.equal(byId.get(4)!.model, "openrouter/anthropic/claude-3.5-sonnet");
    assert.equal(byId.get(5)!.model, "ollama/llama3:8b");
    assert.equal(JSON.stringify(rep).includes("C:/models"), false);
    assert.equal(JSON.stringify(rep).includes(".."), false);
    assert.equal(JSON.stringify(rep).includes("model.gguf"), false);
    // Pricing STILL works for redacted display aliases via server-side priceModel (including after reopen)!
    assert.equal(byId.get(1)!.cost, 1);
    assert.equal(byId.get(3)!.cost, 2);
    assert.equal(byId.get(4)!.cost, 3);
    assert.equal(rep.totals.cost, 6);
    const reopenedPriced = createDebugStore({ path: summaryPath, now: () => clock });
    assert.equal(reopenedPriced.report({ costOf: (m, u) => estimateCost(prices, m, u) }).totals.cost, 6);

    // #10a: Idle expiration on report() persists pruned state to summary file on disk.
    clock += 2 * 86_400_000;
    const afterExpiry = store.report();
    assert.equal(afterExpiry.calls.length, 0);
    const diskAfterReport = JSON.parse(readFileSync(summaryPath, "utf8")) as { calls: unknown[] };
    assert.equal(diskAfterReport.calls.length, 0, "report() must persist idle expiry to disk");

    // #10b: Extending retention days AFTER records have already expired under the old policy must NOT resurrect them!
    recordModel(6, "main/fresh");
    assert.equal(store.report().calls.length, 1);
    clock += 2 * 86_400_000;
    store.setRetention({ days: 30, maxRecords: 500 });
    assert.equal(store.report().calls.length, 0, "expired record must not be resurrected by extending retention days");
    const diskAfterExtend = JSON.parse(readFileSync(summaryPath, "utf8")) as { calls: unknown[]; retention: { days: number } };
    assert.equal(diskAfterExtend.calls.length, 0);
    assert.equal(diskAfterExtend.retention.days, 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in-memory debug store works without --debug file and leaves undo/restart unaffected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-a9-prog-"));
  let prog1: Awaited<ReturnType<typeof createProgram>> | undefined;
  let prog2: Awaited<ReturnType<typeof createProgram>> | undefined;
  try {
    const db = join(dir, "games.db");
    prog1 = await createProgram({ games: db, models: join(dir, "missing.json") });
    const world = await loadWorld(prog1.packs.worlds.get("mistport")!.folder, "en");
    const game = await prog1.kernel.create({ id: "mp1", ...world.start, first: undefined });
    assert.ok((await game.call("main@1/respond", { text: "Walk to the harbour" })).ok);

    const rep1 = prog1.debug.report({ game: "mp1" });
    assert.equal(rep1.file, false);
    assert.ok(rep1.calls.length >= 1, "in-memory debug store captures demo model calls without --debug");
    assert.equal(rep1.calls[0]!.model, "demo");
    assert.equal(existsSync(join(dir, "debug.jsonl")), false);

    // Undo works normally without breaking debug records.
    assert.ok((await game.call("kernel@1/undo", null)).ok);
    assert.equal(game.steps().at(-1)!.call.name, "kernel@1/undo");
    assert.equal(prog1.debug.report({ game: "mp1" }).calls.length, rep1.calls.length);

    // Restarting opens the saved game cleanly.
    prog2 = await createProgram({ games: db, models: join(dir, "missing.json") });
    const reopened = await prog2.kernel.open("mp1");
    assert.equal(reopened.steps().at(-1)!.call.name, "kernel@1/undo");
  } finally {
    await prog2?.close();
    await prog1?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("web /debug endpoints enforce auth, CSRF, publicMode 403, live pricing, retention, clear, and zero leaks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-a9-web-"));
  const modelsPath = join(dir, "models.json");
  const keysPath = join(dir, "keys.json");
  const fakeKey = "test-live-secret-token-9876543210";
  writeFileSync(modelsPath, JSON.stringify({
    providers: { main: { url: "https://api.example.test/v1" } },
    text: { default: "main/story" },
    prices: { "main/story": { input: 3, cached: 0.75, output: 12 } },
  }));
  writeFileSync(keysPath, JSON.stringify({ main: { url: "https://api.example.test/v1", key: fakeKey } }));

  const prog = await createProgram({ games: join(dir, "games.db"), models: modelsPath });
  prog.debug.record({
    time: new Date().toISOString(),
    game: "g-priced",
    step: 1,
    id: 1,
    parent: null,
    plugin: "official.models",
    name: "model@1/text",
    input: { purpose: "narrate", messages: [{ role: "user", text: fakeKey }] },
    result: { ok: true, value: { model: "main/story", text: fakeKey, toolCalls: [], usage: { input: 1000, cached: 500, output: 100 } } },
    ms: 123,
  });

  const privServer = createWeb({ ...prog, password: "secret" });
  const pubServer = createWeb({ public: await createPublicVisitors({}) });
  await new Promise<void>((r) => privServer.listen(0, "127.0.0.1", () => r()));
  await new Promise<void>((r) => pubServer.listen(0, "127.0.0.1", () => r()));
  try {
    const privUrl = `http://127.0.0.1:${(privServer.address() as AddressInfo).port}`;
    const pubUrl = `http://127.0.0.1:${(pubServer.address() as AddressInfo).port}`;
    const auth = { authorization: `Basic ${Buffer.from(":secret").toString("base64")}` };

    // Auth & CSRF protection on /debug endpoints.
    assert.equal((await fetch(`${privUrl}/debug`)).status, 401);
    assert.equal((await fetch(`${privUrl}/debug`, { headers: { ...auth, "sec-fetch-site": "cross-site" } })).status, 403);
    assert.equal((await fetch(`${privUrl}/debug/clear`, { method: "POST", headers: { ...auth, "sec-fetch-site": "cross-site", "content-type": "application/json" }, body: "{}" })).status, 403);

    // /start advertises canDebug in private mode and computes live cost with zero key/path leaks.
    const startRes = await (await fetch(`${privUrl}/start`, { headers: auth })).json() as { canDebug?: boolean };
    assert.equal(startRes.canDebug, true);
    const rep = await (await fetch(`${privUrl}/debug?game=g-priced`, { headers: auth })).json() as {
      calls: { cost?: number; cacheShare: number; ms: number }[];
      totals: { cost?: number; cacheShare: number };
      retention: { days: number; maxRecords: number };
    };
    assert.equal(rep.calls.length, 1);
    assert.equal(rep.calls[0]!.cacheShare, 50);
    assert.equal(rep.calls[0]!.ms, 123);
    // (500 * 3 + 500 * 0.75 + 100 * 12) / 1e6 = (1500 + 375 + 1200) / 1e6 = 0.003075
    assert.ok(Math.abs((rep.calls[0]!.cost ?? 0) - 0.003075) < 1e-9);
    assert.ok(Math.abs((rep.totals.cost ?? 0) - 0.003075) < 1e-9);
    assert.equal(JSON.stringify(rep).includes(fakeKey), false);
    assert.equal(JSON.stringify(rep).includes(dir), false);

    // Retention validation & update, plus clear.
    const badRet = await fetch(`${privUrl}/debug/retention`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ days: 0, maxRecords: 50 }),
    });
    assert.equal(badRet.status, 400);
    const okRet = await fetch(`${privUrl}/debug/retention`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ days: 30, maxRecords: 200 }),
    });
    assert.equal(okRet.status, 200);
    assert.deepEqual((await okRet.json() as { retention: { days: number; maxRecords: number } }).retention, { days: 30, maxRecords: 200 });

    // Corrupt models.json does not crash GET /debug (gracefully falls back to unpriced).
    writeFileSync(modelsPath, "{not valid json");
    const unpriced = await (await fetch(`${privUrl}/debug?game=g-priced`, { headers: auth })).json() as { calls: { cost?: number }[] };
    assert.equal(unpriced.calls.length, 1);
    assert.equal(unpriced.calls[0]!.cost, undefined);

    const cleared = await fetch(`${privUrl}/debug/clear`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ game: "g-priced" }),
    });
    assert.equal(cleared.status, 200);
    const afterClear = await (await fetch(`${privUrl}/debug?game=g-priced`, { headers: auth })).json() as { calls: unknown[] };
    assert.equal(afterClear.calls.length, 0);

    // Public mode hides canDebug and blocks all /debug* endpoints with 403.
    const pubStart = await (await fetch(`${pubUrl}/start`)).json() as { canDebug?: boolean; publicMode?: boolean };
    assert.equal(pubStart.publicMode, true);
    assert.equal(pubStart.canDebug, undefined);
    assert.equal((await fetch(`${pubUrl}/debug`)).status, 403);
    assert.equal((await fetch(`${pubUrl}/debug/retention`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ days: 7, maxRecords: 100 }) })).status, 403);
    assert.equal((await fetch(`${pubUrl}/debug/clear`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 403);
  } finally {
    await closeHttp(privServer);
    await closeHttp(pubServer);
    await prog.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("debug detail exposes scrubbed messages, tools, reasoning, and output while redacting secrets and hidden world state", () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-detail-"));
  try {
    const summaryPath = join(dir, "debug.summary.json");
    const store = createDebugStore({ path: summaryPath });
    const now = new Date().toISOString();
    const synthKey = ["sk", "live", "secret", "1234567890"].join("-");
    const synthPath = ["", "Users", "alice", "private", "key.pem"].join("/");
    store.record({
      time: now, game: "g1", step: 1, id: 1, parent: null, plugin: "official.models", name: "model@1/text",
      input: {
        purpose: "narrate",
        messages: [
          { role: "system", text: "WORLD_SECRET_BACKSTORY_DO_NOT_LEAK" },
          { role: "user", text: `[player] I inspect the seal with ${synthKey}\n\n[facts]\nSecret Debt: 42\nHidden Lore: CRYPT_SECRET` },
        ],
        tools: [],
      },
      result: {
        ok: true,
        value: {
          model: "main/story",
          reasoning: `Thinking about Bearer abcdefghij123456 and ${synthPath}`,
          text: "The wax seal is cracked.",
          toolCalls: [],
          usage: { input: 200, cached: 50, output: 30 },
        },
      },
      ms: 88,
    });
    store.record({
      time: now, game: "g1", step: 1, id: 2, parent: null, plugin: "official.models", name: "model@1/text",
      input: {
        purpose: "judge",
        messages: [
          { role: "system", text: "JUDGE_SYSTEM_RULES" },
          { role: "user", text: "HIDDEN_PLOT_SECRET_CONDITION and locked lore crypt" },
        ],
        tools: [{ name: "plot@1/happened", description: "mark", input: {} }, { name: "sheet@1/change", description: "chg", input: {} }],
      },
      result: {
        ok: true,
        value: {
          model: "main/judge",
          reasoning: "HIDDEN_JUDGE_REASONING_SECRET",
          text: "none",
          toolCalls: [{ name: "plot@1/happened", input: { id: "secret-node" } }],
          usage: { input: 100, cached: 0, output: 10 },
        },
      },
      ms: 41,
    });

    // Default report() stays summary-only; summary.json on disk stays summary-only too.
    const summaryOnly = store.report({ game: "g1" });
    assert.equal(summaryOnly.calls[0]!.detail, undefined);
    assert.equal(summaryOnly.calls[1]!.detail, undefined);
    const onDisk = readFileSync(summaryPath, "utf8");
    assert.equal(onDisk.includes("The wax seal is cracked"), false);
    assert.equal(onDisk.includes("WORLD_SECRET"), false);

    // includeDetail exposes scrubbed trace detail with zero hidden world or credential leaks.
    const detailed = store.report({ game: "g1", includeDetail: true });
    const narrateCall = detailed.calls.find((c) => c.purpose === "narrate")!;
    const judgeCall = detailed.calls.find((c) => c.purpose === "judge")!;
    assert.ok(narrateCall.detail);
    assert.match(narrateCall.detail.messages![0]!.text, /\[system prompt redacted/);
    assert.match(narrateCall.detail.messages![1]!.text, /\[player\] I inspect the seal with \*\*\*/);
    assert.match(narrateCall.detail.messages![1]!.text, /\[facts redacted\]/);
    assert.match(narrateCall.detail.reasoning!, /Bearer \*\*\* and \[path\]/);
    assert.equal(narrateCall.detail.output, "The wax seal is cracked.");

    assert.ok(judgeCall.detail);
    assert.deepEqual(judgeCall.detail.tools, ["plot@1/happened", "sheet@1/change"]);
    assert.equal(judgeCall.detail.reasoning, undefined);
    assert.equal(judgeCall.detail.output, "Tools: plot@1/happened");
    assert.match(judgeCall.detail.messages![1]!.text, /\[judge context redacted/);

    const serialized = JSON.stringify(detailed);
    for (const forbidden of [
      "WORLD_SECRET_BACKSTORY_DO_NOT_LEAK", "Secret Debt", "CRYPT_SECRET", synthKey,
      "abcdefghij123456", synthPath, "HIDDEN_PLOT_SECRET_CONDITION",
      "HIDDEN_JUDGE_REASONING_SECRET", "secret-node",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `detail leaked forbidden token: ${forbidden}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
