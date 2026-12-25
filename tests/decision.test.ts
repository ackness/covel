import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, main, view } from "#kernel";
import { decision, type DecisionAnswer } from "#contracts/decision";
import { createProgram } from "../cli/program.ts";
import { saveModels, testModelConnection } from "../cli/models.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { defaultProviderUrls, models, testConnection } from "../plugins/models/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { createWeb } from "../web/server.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

const SAMPLE_QUESTIONS = {
  route: { type: "choice" as const, instructions: "Pick the next branch", criteria: { harbor: "Go to harbor", roof: "Climb roof" } },
  tension: { type: "score" as const, instructions: "Rate scene tension", criteria: ["calm", "uneasy", "urgent"] },
  spotted: { type: "boolean" as const, instructions: "Was the player spotted?", criteria: { true: "Seen clearly", false: "Remained hidden" } },
};

test("decision@1 runs through Vercel AI Gateway with v4 URL, ambient key isolation, and typed answers", async (t) => {
  const key = "vck-secret-decision-123456";
  process.env.TEST_VERCEL_DECISION_KEY = key;
  process.env.AI_GATEWAY_API_KEY = "ambient-vercel-must-not-leak";
  t.after(() => {
    delete process.env.TEST_VERCEL_DECISION_KEY;
    delete process.env.AI_GATEWAY_API_KEY;
  });

  const seen: { url: string; headers: Headers; body: unknown }[] = [];
  const plugin = models(
    {
      providers: {
        vc: { type: "vercel", key: "TEST_VERCEL_DECISION_KEY" },
        noKey: { type: "vercel" },
      },
      text: { default: "vc/openai/gpt-4o", decision: "vc/typesafe-ai/jev", noKeyDecision: "noKey/typesafe-ai/jev" },
      params: { decision: { maxOutputTokens: 128, reasoningEffort: "low" } },
    },
    {
      fetch: async (url, init) => {
        seen.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
        return new Response(
          JSON.stringify({
            answers: {
              route: { type: "choice", choice: "harbor", probabilities: { harbor: 0.85, roof: 0.15 } },
              tension: { type: "score", score: 1.5, probabilities: { "0": 0.1, "1": 0.3, "2": 0.6 } },
              spotted: { type: "boolean", probability: 0.2 },
            },
            usage: { inputTokens: 90, outputTokens: 12 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );

  let recorded: { model: string; answers: Record<string, DecisionAnswer>; usage: { input: number; cached: number; output: number } } | undefined;
  const judgePlugin = definePlugin({ id: "test.decider", uses: { decision } }).provide(main, {
    takeOver: async () => null,
    async respond({ text }, ctx) {
      recorded = await ctx.use.decision.decide({
        purpose: "custom-unconfigured-role",
        state: { turn: text, fog: true },
        questions: SAMPLE_QUESTIONS,
      });
      return null;
    },
  });

  const kernel = createKernel({ plugins: [storageMemory(), plugin, judgePlugin] });
  const game = await kernel.create({ id: "dec-vc", main: "test.decider", plugins: ["test.decider"] });
  const res = await game.call("main@1/respond", { text: "Slip behind the crates" });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(seen[0]!.url, `${defaultProviderUrls.vercel}/decision-model`);
  assert.equal(seen[0]!.headers.get("authorization"), `Bearer ${key}`);
  assert.equal(seen[0]!.headers.get("ai-model-id"), "typesafe-ai/jev");
  assert.equal(recorded?.model, "vc/typesafe-ai/jev");
  assert.equal(recorded?.answers.route?.type === "choice" && recorded.answers.route.choice, "harbor");
  assert.equal(recorded?.answers.tension?.type === "score" && recorded.answers.tension.score, 1.5);
  assert.equal(recorded?.answers.spotted?.type === "boolean" && recorded.answers.spotted.probability, 0.2);
  assert.deepEqual(recorded?.usage, { input: 90, cached: 0, output: 12 });

  // Provider without key must NOT fall back to ambient AI_GATEWAY_API_KEY or Vercel OIDC.
  const noKeyDecider = definePlugin({ id: "test.nokey", uses: { decision } }).provide(main, {
    takeOver: async () => null,
    async respond(_, ctx) {
      await ctx.use.decision.decide({ purpose: "noKeyDecision", state: "check", questions: { ok: { type: "boolean", instructions: "ok?" } } });
      return null;
    },
  });
  const noKeyKernel = createKernel({ plugins: [storageMemory(), plugin, noKeyDecider] });
  const noKeyGame = await noKeyKernel.create({ id: "dec-nk", main: "test.nokey", plugins: ["test.nokey"] });
  const nkRes = await noKeyGame.call("main@1/respond", { text: "go" });
  assert.equal(nkRes.ok, false);
  if (!nkRes.ok) {
    assert.equal(nkRes.error.code, "unavailable");
    assert.match(nkRes.error.message, /authentication failed/);
    assert.equal(nkRes.error.message.includes("ambient-vercel"), false);
  }
  assert.equal(seen.length, 1, "unauthenticated vercel provider must fail before sending ambient token");
});

test("decision@1 supports OpenAI /decisions, refuses openai-compatible, never falls back to default, and blocks view@1", async (t) => {
  const key = "oa-decision-secret-778899";
  process.env.TEST_OA_DECISION_KEY = key;
  t.after(() => { delete process.env.TEST_OA_DECISION_KEY; });

  const urls: string[] = [];
  const oaPlugin = models(
    {
      providers: {
        oa: { type: "openai", key: "TEST_OA_DECISION_KEY" },
        compat: { url: "http://compat.test/v1" },
      },
      text: { default: "oa/gpt-4o", decision: "oa/gpt-6-luna", bad: "compat/m" },
    },
    {
      fetch: async (url) => {
        urls.push(String(url));
        return new Response(
          JSON.stringify({
            answers: [
              { type: "choice", name: "route", choice: "roof", probabilities: [{ value: "harbor", probability: 0.2 }, { value: "roof", probability: 0.8 }] },
              { type: "score", name: "tension", score: 2, probabilities: [{ value: 0, probability: 0 }, { value: 1, probability: 0 }, { value: 2, probability: 1 }] },
              { type: "predicate", name: "spotted", probability: 0.9 },
            ],
            usage: { input_tokens: 40, output_tokens: 8 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );

  let got: unknown;
  const caller = definePlugin({ id: "test.caller", uses: { decision } })
    .provide(main, {
      takeOver: async () => null,
      async respond({ text }, ctx) {
        got = await ctx.use.decision.decide({ purpose: text, state: "Player climbs the drainpipe.", questions: SAMPLE_QUESTIONS });
        return null;
      },
    })
    .provide(view, {
      async show(_, ctx) {
        if (got === "try-view") await ctx.use.decision.decide({ state: "x", questions: { q: { type: "boolean", instructions: "ok?" } } });
        return [];
      },
    });

  const k = createKernel({ plugins: [storageMemory(), oaPlugin, caller] });
  const g = await k.create({ id: "oa-g", main: "test.caller", plugins: ["test.caller"] });
  assert.equal((await g.call("main@1/respond", { text: "decision" })).ok, true);
  assert.equal(urls[0], `${defaultProviderUrls.openai}/decisions`);
  assert.equal((got as { answers: { route: { choice: string } } }).answers.route.choice, "roof");

  // openai-compatible is refused with not_allowed.
  const compatRes = await g.call("main@1/respond", { text: "bad" });
  assert.equal(compatRes.ok, false);
  assert.equal(!compatRes.ok && compatRes.error.code, "not_allowed");

  // Calling decision@1 inside view@1 is refused (effect: "write").
  got = "try-view";
  await assert.rejects(() => g.views(), /cannot be called while reading/);
  got = undefined;

  // Missing decision config NEVER silently falls back to text.default (even when purpose === "default").
  const noDec = models({ providers: { oa: { type: "openai", key: "TEST_OA_DECISION_KEY" } }, text: { default: "oa/gpt-4o" } });
  const kNoDec = createKernel({ plugins: [storageMemory(), noDec, caller] });
  const gNoDec = await kNoDec.create({ id: "no-dec", main: "test.caller", plugins: ["test.caller"] });
  for (const purpose of ["decision", "default"]) {
    const noDecRes = await gNoDec.call("main@1/respond", { text: purpose });
    assert.equal(noDecRes.ok, false, purpose);
    assert.equal(!noDecRes.ok && noDecRes.error.code, "unavailable", purpose);
  }

  // Unsafe keys & empty questions / <2 score criteria are rejected by contract validation.
  const badInput = definePlugin({ id: "test.badin", uses: { decision } }).provide(main, {
    takeOver: async () => null,
    async respond(_, ctx) {
      await ctx.use.decision.decide({ state: "s", questions: { q: { type: "score", instructions: "rate", criteria: ["only-one"] } } });
      return null;
    },
  });
  const kBad = createKernel({ plugins: [storageMemory(), modelDemo(), badInput] });
  const gBad = await kBad.create({ id: "bad-in", main: "test.badin", plugins: ["test.badin"] });
  const badRes = await gBad.call("main@1/respond", { text: "x" });
  assert.equal(badRes.ok, false);
  assert.equal(!badRes.ok && badRes.error.code, "invalid_input");
});

test("modelDemo provides deterministic offline decision@1 answers and fallback works when unconfigured", async () => {
  const host = models(() => ({}), { fallback: modelDemo() });
  let ans: { model: string; answers: Record<string, DecisionAnswer> } | undefined;
  const decider = definePlugin({ id: "test.demo-dec", uses: { decision } }).provide(main, {
    takeOver: async () => null,
    async respond(_, ctx) {
      ans = await ctx.use.decision.decide({ state: "calm dock", questions: SAMPLE_QUESTIONS });
      return null;
    },
  });
  const k = createKernel({ plugins: [storageMemory(), host, decider] });
  const g = await k.create({ id: "d1", main: "test.demo-dec", plugins: ["test.demo-dec"] });
  assert.equal((await g.call("main@1/respond", { text: "go" })).ok, true);
  assert.equal(ans?.model, "demo");
  assert.deepEqual(ans?.answers.route, { type: "choice", choice: "harbor", probabilities: { harbor: 1, roof: 0 } });
  assert.deepEqual(ans?.answers.tension, { type: "score", score: 1 });
  assert.deepEqual(ans?.answers.spotted, { type: "boolean", probability: 0.5 });
});

test("testConnection(kind: decision), saveModels with vercel + decision, and POST /models/test work cleanly", async (t) => {
  const clean = cleanup(t);
  const dir = mkdtempSync(join(tmpdir(), "covel-dec-web-"));
  clean.dir(dir);
  const modelsPath = join(dir, "models.json");

  // Direct testConnection with kind: "decision" rejects openai-compatible and succeeds on vercel.
  const compatErr = await testConnection({ provider: "c", model: "m", type: "openai-compatible", url: "http://c.test/v1", kind: "decision" });
  assert.equal(compatErr.ok, false);
  if (!compatErr.ok) assert.match(compatErr.error, /does not support decision models/);

  const seenUrls: string[] = [];
  const mockFetch: typeof fetch = async (url) => {
    seenUrls.push(String(url));
    if (String(url).endsWith("/decision-model")) {
      return new Response(JSON.stringify({ answers: { ok: { type: "boolean", probability: 0.99 } }, usage: { inputTokens: 5, outputTokens: 1 } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: { message: "bad key secret-vck-999" } }), { status: 401, headers: { "content-type": "application/json" } });
  };

  // saveModels persists vercel provider (no custom url needed) and decision role cleanly.
  const saved = saveModels(modelsPath, {
    providers: [{ name: "gw", type: "vercel", apiKey: "secret-vck-999" }],
    text: { default: "gw/openai/gpt-4o", decision: "gw/typesafe-ai/jev" },
  });
  assert.equal(saved.providers[0]?.type, "vercel");
  assert.equal(saved.providers[0]?.hasKey, true);
  assert.equal(saved.text.decision, "gw/typesafe-ai/jev");

  // testModelConnection forwards kind: "decision" cleanly.
  const direct = await testModelConnection(modelsPath, { provider: "gw", model: "typesafe-ai/jev", type: "vercel", kind: "decision" }, { fetch: mockFetch });
  assert.deepEqual(direct, { ok: true });
  assert.equal(seenUrls.at(-1), `${defaultProviderUrls.vercel}/decision-model`);

  // HTTP POST /models/test accepts vercel + kind: "decision" and scrubs key on error.
  const prog = await createProgram({ games: join(dir, "games.db"), models: modelsPath });
  clean.add(() => prog.close());
  const server = createWeb({ ...prog, testFetch: mockFetch }).listen(0, "127.0.0.1");
  await once(server, "listening");
  clean.add(() => closeHttp(server));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;

  const okRes = await (await fetch(`${base}/models/test`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "gw", model: "typesafe-ai/jev", type: "vercel", kind: "decision" }),
  })).json() as { ok: boolean };
  assert.deepEqual(okRes, { ok: true });

  const failRes = await (await fetch(`${base}/models/test`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "gw", model: "openai/gpt-4o", type: "vercel", kind: "text" }),
  })).json() as { ok: boolean; error?: string };
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error?.includes("secret-vck-999"), false);
});
