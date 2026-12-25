import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, main, view } from "#kernel";
import { decision, type DecisionAnswer } from "#contracts/decision";
import { saveModels, testModelConnection } from "../cli/models.ts";
import { createProgram } from "../cli/program.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { defaultProviderUrls, models, testConnection } from "../plugins/models/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { cleanup } from "./cleanup.ts";
import { startWeb, tempDir } from "./http-harness.ts";

const SAMPLE_QUESTIONS = {
  route: { type: "choice" as const, instructions: "Pick the next branch", criteria: { harbor: "Go to harbor", roof: "Climb roof" } },
  tension: { type: "score" as const, instructions: "Rate scene tension", criteria: ["calm", "uneasy", "urgent"] },
  spotted: { type: "boolean" as const, instructions: "Was the player spotted?", criteria: { true: "Seen clearly", false: "Remained hidden" } },
};

test("decision@1 supports Vercel v4 and OpenAI /decisions, isolates ambient keys, refuses compat/default/view@1, and falls back to modelDemo", async (t) => {
  const vcKey = "vck-secret-decision-123456", oaKey = "oa-decision-secret-778899";
  process.env.TEST_VERCEL_DECISION_KEY = vcKey;
  process.env.AI_GATEWAY_API_KEY = "ambient-vercel-must-not-leak";
  process.env.TEST_OA_DECISION_KEY = oaKey;
  t.after(() => { delete process.env.TEST_VERCEL_DECISION_KEY; delete process.env.AI_GATEWAY_API_KEY; delete process.env.TEST_OA_DECISION_KEY; });

  // 1. Vercel AI Gateway v4 + ambient key/OIDC isolation.
  const vcSeen: { url: string; headers: Headers }[] = [];
  const vcPlugin = models(
    { providers: { vc: { type: "vercel", key: "TEST_VERCEL_DECISION_KEY" }, noKey: { type: "vercel" } }, text: { default: "vc/openai/gpt-4o", decision: "vc/typesafe-ai/jev", noKeyDecision: "noKey/typesafe-ai/jev" }, params: { decision: { maxOutputTokens: 128, reasoningEffort: "low" } } },
    {
      fetch: async (url, init) => {
        vcSeen.push({ url: String(url), headers: new Headers(init?.headers) });
        return new Response(JSON.stringify({
          answers: { route: { type: "choice", choice: "harbor", probabilities: { harbor: 0.85, roof: 0.15 } }, tension: { type: "score", score: 1.5, probabilities: { "0": 0.1, "1": 0.3, "2": 0.6 } }, spotted: { type: "boolean", probability: 0.2 } },
          usage: { inputTokens: 90, outputTokens: 12 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  );
  let recorded: { model: string; answers: Record<string, DecisionAnswer>; usage: { input: number; cached: number; output: number } } | undefined;
  let tryView = false;
  const caller = definePlugin({ id: "test.caller", uses: { decision } })
    .provide(main, {
      takeOver: async () => null,
      async respond({ text }, ctx) {
        recorded = await ctx.use.decision.decide({ purpose: text, state: { turn: text }, questions: SAMPLE_QUESTIONS });
        return null;
      },
    })
    .provide(view, { async show(_, ctx) { if (tryView) await ctx.use.decision.decide({ state: "x", questions: { q: { type: "boolean", instructions: "ok?" } } }); return []; } });

  const vcGame = await createKernel({ plugins: [storageMemory(), vcPlugin, caller] }).create({ id: "vc", main: "test.caller", plugins: ["test.caller"] });
  assert.equal((await vcGame.call("main@1/respond", { text: "custom-unconfigured-role" })).ok, true);
  assert.deepEqual([vcSeen[0]!.url, vcSeen[0]!.headers.get("authorization"), vcSeen[0]!.headers.get("ai-model-id")], [`${defaultProviderUrls.vercel}/decision-model`, `Bearer ${vcKey}`, "typesafe-ai/jev"]);
  assert.equal(recorded?.model, "vc/typesafe-ai/jev");
  assert.equal(recorded?.answers.route?.type === "choice" && recorded.answers.route.choice, "harbor");
  assert.equal(recorded?.answers.tension?.type === "score" && recorded.answers.tension.score, 1.5);
  assert.equal(recorded?.answers.spotted?.type === "boolean" && recorded.answers.spotted.probability, 0.2);
  assert.deepEqual(recorded?.usage, { input: 90, cached: 0, output: 12 });

  const nkRes = await vcGame.call("main@1/respond", { text: "noKeyDecision" });
  assert.equal(!nkRes.ok && nkRes.error.code === "unavailable" && /authentication failed/.test(nkRes.error.message) && !nkRes.error.message.includes("ambient-vercel"), true);
  assert.equal(vcSeen.length, 1);

  // 2. OpenAI /decisions, compat refusal, view@1 refusal, never fallback to text.default, invalid <2 criteria.
  const oaUrls: string[] = [];
  const oaPlugin = models(
    { providers: { oa: { type: "openai", key: "TEST_OA_DECISION_KEY" }, compat: { url: "http://compat.test/v1" } }, text: { default: "oa/gpt-4o", decision: "oa/gpt-6-luna", bad: "compat/m" } },
    {
      fetch: async (url) => {
        oaUrls.push(String(url));
        return new Response(JSON.stringify({
          answers: [{ type: "choice", name: "route", choice: "roof", probabilities: [{ value: "harbor", probability: 0.2 }, { value: "roof", probability: 0.8 }] }, { type: "score", name: "tension", score: 2, probabilities: [{ value: 0, probability: 0 }, { value: 1, probability: 0 }, { value: 2, probability: 1 }] }, { type: "predicate", name: "spotted", probability: 0.9 }],
          usage: { input_tokens: 40, output_tokens: 8 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  );
  const oaGame = await createKernel({ plugins: [storageMemory(), oaPlugin, caller] }).create({ id: "oa", main: "test.caller", plugins: ["test.caller"] });
  assert.equal((await oaGame.call("main@1/respond", { text: "decision" })).ok, true);
  assert.equal(oaUrls[0], `${defaultProviderUrls.openai}/decisions`);
  assert.equal(recorded?.answers.route?.type === "choice" && recorded.answers.route.choice, "roof");
  const compatRes = await oaGame.call("main@1/respond", { text: "bad" });
  assert.equal(!compatRes.ok && compatRes.error.code, "not_allowed");

  tryView = true;
  await assert.rejects(() => oaGame.views(), /cannot be called while reading/);
  tryView = false;

  const noDecGame = await createKernel({ plugins: [storageMemory(), models({ providers: { oa: { type: "openai", key: "TEST_OA_DECISION_KEY" } }, text: { default: "oa/gpt-4o" } }), caller] }).create({ id: "nd", main: "test.caller", plugins: ["test.caller"] });
  for (const purpose of ["decision", "default"]) {
    const r = await noDecGame.call("main@1/respond", { text: purpose });
    assert.equal(!r.ok && r.error.code, "unavailable", purpose);
  }

  const badIn = definePlugin({ id: "test.badin", uses: { decision } }).provide(main, {
    takeOver: async () => null, async respond(_, ctx) { await ctx.use.decision.decide({ state: "s", questions: { q: { type: "score", instructions: "rate", criteria: ["only-one"] } } }); return null; },
  });
  const badRes = await (await createKernel({ plugins: [storageMemory(), modelDemo(), badIn] }).create({ id: "b", main: "test.badin", plugins: ["test.badin"] })).call("main@1/respond", { text: "x" });
  assert.equal(!badRes.ok && badRes.error.code, "invalid_input");

  // 3. Offline modelDemo fallback.
  const demoGame = await createKernel({ plugins: [storageMemory(), models(() => ({}), { fallback: modelDemo() }), caller] }).create({ id: "d1", main: "test.caller", plugins: ["test.caller"] });
  assert.equal((await demoGame.call("main@1/respond", { text: "decision" })).ok, true);
  assert.equal(recorded?.model, "demo");
  assert.deepEqual(recorded?.answers.route, { type: "choice", choice: "harbor", probabilities: { harbor: 1, roof: 0 } });
  assert.deepEqual(recorded?.answers.tension, { type: "score", score: 1 });
  assert.deepEqual(recorded?.answers.spotted, { type: "boolean", probability: 0.5 });
});

test("testConnection(kind: decision), saveModels with vercel + decision, and POST /models/test", async (t) => {
  const clean = cleanup(t);
  const dir = await tempDir(clean, "covel-dec-web-");
  const modelsPath = join(dir, "models.json");

  const compatErr = await testConnection({ provider: "c", model: "m", type: "openai-compatible", url: "http://c.test/v1", kind: "decision" });
  assert.equal(!compatErr.ok && /does not support decision models/.test(compatErr.error), true);

  const seenUrls: string[] = [];
  const mockFetch: typeof fetch = async (url) => {
    seenUrls.push(String(url));
    if (String(url).endsWith("/decision-model")) {
      return new Response(JSON.stringify({ answers: { ok: { type: "boolean", probability: 0.99 } }, usage: { inputTokens: 5, outputTokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: { message: "bad key secret-vck-999" } }), { status: 401, headers: { "content-type": "application/json" } });
  };

  const saved = saveModels(modelsPath, { providers: [{ name: "gw", type: "vercel", apiKey: "secret-vck-999" }], text: { default: "gw/openai/gpt-4o", decision: "gw/typesafe-ai/jev" } });
  assert.deepEqual([saved.providers[0]?.type, saved.providers[0]?.hasKey, saved.text.decision], ["vercel", true, "gw/typesafe-ai/jev"]);

  assert.deepEqual(await testModelConnection(modelsPath, { provider: "gw", model: "typesafe-ai/jev", type: "vercel", kind: "decision" }, { fetch: mockFetch }), { ok: true });
  assert.equal(seenUrls.at(-1), `${defaultProviderUrls.vercel}/decision-model`);

  const prog = await createProgram({ games: join(dir, "games.db"), models: modelsPath });
  clean.add(() => prog.close());
  const { post } = await startWeb(clean, { ...prog, testFetch: mockFetch });
  assert.deepEqual((await post("/models/test", { provider: "gw", model: "typesafe-ai/jev", type: "vercel", kind: "decision" })).body, { ok: true });
  const failRes = (await post("/models/test", { provider: "gw", model: "openai/gpt-4o", type: "vercel", kind: "text" })).body;
  assert.equal(failRes.ok === false && !failRes.error?.includes("secret-vck-999"), true);
});
