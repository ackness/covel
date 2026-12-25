import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProgram } from "../cli/program.ts";
import { describeModels, keysPathOf, readModelsConfig, readSavedKeys, saveModels, testModelConnection } from "../cli/models.ts";
import { models, parseModelRef, resolveProviderAuth, scrubKey } from "../plugins/models/index.ts";
import { createWeb } from "../web/server.ts";
import { closeHttp } from "./cleanup.ts";

function tempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "covel-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("saveModels writes models.json and 0600 keys.json, never returning keys", (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  const view = saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1", apiKey: "fake-key-1" }],
    text: { default: "main/demo-1", narrate: "main/demo-2" },
  });

  assert.equal(view.providers.length, 1);
  assert.equal(view.providers[0]!.hasKey, true);
  assert.equal(view.providers[0]!.keySource, "file");
  assert.doesNotMatch(JSON.stringify(view), /fake-key-1/);
  assert.doesNotMatch(readFileSync(modelsPath, "utf8"), /fake-key-1/);
  const keysPath = keysPathOf(modelsPath);
  if (process.platform === "win32") {
    const out = execFileSync("icacls", [keysPath], { encoding: "utf8" });
    const aces = out
      .split(/\r?\n/)
      .map((line, i) => (i === 0 && line.toLowerCase().startsWith(keysPath.toLowerCase()) ? line.slice(keysPath.length) : line).trim())
      .filter((line) => /:(?:\([A-Za-z,]+\))+/.test(line));
    assert.equal(aces.length, 1, `expected owner-only ACL:\n${out}`);
    assert.doesNotMatch(aces[0]!, /\(I\)/, `keys file must not inherit ACLs: ${aces[0]}`);
    assert.doesNotMatch(aces[0]!, /(?:^|\\)(?:Everyone|Users|Authenticated Users):/i);
    assert.ok(aces[0]!.toLowerCase().includes(userInfo().username.toLowerCase()), `expected owner ACL:\n${out}`);
  } else {
    assert.equal(statSync(keysPath).mode & 0o777, 0o600);
  }
  assert.equal(readModelsConfig(modelsPath)?.text.narrate, "main/demo-2");
});

test("changing provider url clears saved key and env key reference unless re-entered", (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  const envName = "COVEL_TEST_ENV_URL";
  process.env[envName] = "fake-env-val";
  t.after(() => delete process.env[envName]);

  writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: { main: { url: "https://api.example.test/v1", key: envName } },
      text: { default: "main/demo-1" },
    }),
  );

  // Same url preserves env key reference
  const kept = saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1" }],
    text: { default: "main/demo-1" },
  });
  assert.equal(kept.providers[0]!.keySource, "env");
  assert.equal(readModelsConfig(modelsPath)?.providers.main?.key, envName);

  // Changed url drops env key reference
  const changed = saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://other.example.test/v1" }],
    text: { default: "main/demo-1" },
  });
  assert.equal(changed.providers[0]!.hasKey, false);
  assert.equal(changed.providers[0]!.keySource, "none");
  assert.equal(readModelsConfig(modelsPath)?.providers.main?.key, undefined);
});

test("corrupt keys.json throws fixed error without leaking file content", (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  writeFileSync(modelsPath, JSON.stringify({ providers: { main: { url: "https://api.example.test/v1" } }, text: { default: "main/demo-1" } }));
  writeFileSync(keysPathOf(modelsPath), '{"main": {"url": "https://api.example.test/v1", "key": broken-token-99}}');
  assert.throws(
    () => describeModels(modelsPath),
    (err: unknown) => err instanceof Error && !err.message.includes("broken-token-99"),
  );
});

test("separate config files in the same directory do not overwrite each other's keys", (t) => {
  const dir = tempDir(t);
  const first = join(dir, "models.json");
  const second = join(dir, "other.json");
  saveModels(first, { providers: [{ name: "a", url: "https://a.example.test/v1", apiKey: "fake-a" }], text: { default: "a/m1" } });
  saveModels(second, { providers: [{ name: "b", url: "https://b.example.test/v1", apiKey: "fake-b" }], text: { default: "b/m2" } });
  assert.equal(describeModels(first).providers[0]!.hasKey, true);
  assert.equal(describeModels(second).providers[0]!.hasKey, true);
});

test("saveModels preserves extra roles like author and allows clearing all providers", (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: { main: { url: "https://api.example.test/v1" } },
      text: { default: "main/demo-1", author: "main/author-1", judge: "main/judge-1" },
    }),
  );
  const updated = saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1" }],
    text: { default: "main/demo-2", judge: "" },
  });
  assert.equal(updated.text.default, "main/demo-2");
  assert.equal(updated.text.author, "main/author-1");
  assert.equal(updated.text.judge, undefined);

  // Clearing all providers and roles returns to demo mode
  const empty = saveModels(modelsPath, { providers: [], text: { default: "" } });
  assert.deepEqual(empty, { providers: [], text: {} });
  assert.equal(readModelsConfig(modelsPath), undefined);
  assert.deepEqual(readSavedKeys(modelsPath), {});
});

test("testModelConnection hides raw upstream errors including 4-char key fragments, keeps normal prose intact, and refuses saved key on changed url", async (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  const secret = "harbor-secret-7890";
  saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1", apiKey: secret }],
    text: { default: "main/demo-1" },
  });

  let seenAuth: string | null = null;
  const fakeFetch: typeof fetch = async (_url, init) => {
    seenAuth = new Headers(init?.headers).get("authorization");
    throw new Error(`rejected ${secret.slice(0, 6)}...${secret.slice(-4)} and ${secret}`);
  };

  const sameUrl = await testModelConnection(modelsPath, { provider: "main", model: "demo-1", url: "https://api.example.test/v1" }, { fetch: fakeFetch });
  assert.equal(sameUrl.ok, false);
  assert.equal(seenAuth, `Bearer ${secret}`);
  if (!sameUrl.ok) assert.doesNotMatch(sameUrl.error, /harbor|7890|rejected/);

  const echo401 = await testModelConnection(
    modelsPath,
    { provider: "main", model: "demo-1", url: "https://api.example.test/v1" },
    { fetch: async () => new Response(JSON.stringify({ error: { message: "Invalid key ...7890" } }), { status: 401, headers: { "content-type": "application/json" } }) },
  );
  assert.equal(echo401.ok, false);
  if (!echo401.ok) {
    assert.equal(echo401.error, "authentication failed (HTTP 401)");
    assert.doesNotMatch(echo401.error, /7890|harbor|Invalid key/i);
  }

  // scrubKey scrubs full raw and URL-encoded keys without mangling ordinary words matching the key prefix.
  const encodedKey = "harbor+secret/7890==";
  assert.equal(scrubKey(`The harbor hides ${encodedKey} and ${encodeURIComponent(encodedKey)}`, encodedKey), "The harbor hides *** and ***");
  assert.equal(scrubKey("The harbor lantern burns at 7890.", secret), "The harbor lantern burns at 7890.");

  seenAuth = null;
  const diffUrl = await testModelConnection(modelsPath, { provider: "main", model: "demo-1", url: "https://attacker.example.test/v1" }, { fetch: fakeFetch });
  assert.equal(diffUrl.ok, false);
  assert.equal(seenAuth, null);
});

test("saveModels persists params, prices and single-task overrides while preserving them on partial saves", (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  const saved = saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1" }],
    text: { default: "main/base", combat: "main/tactician" },
    params: {
      default: { reasoningEffort: "low", maxOutputTokens: 2048, temperature: 0.7 },
      combat: { reasoningEffort: "high", temperature: 0.2, stopSequences: ["DONE"] },
    },
    prices: {
      "main/base": { input: 0.5, cached: 0.1, output: 1.5 },
    },
  });
  assert.equal(saved.text.combat, "main/tactician");
  assert.deepEqual(saved.params?.default, { reasoningEffort: "low", maxOutputTokens: 2048, temperature: 0.7 });
  assert.deepEqual(saved.params?.combat, { reasoningEffort: "high", temperature: 0.2, stopSequences: ["DONE"] });
  assert.deepEqual(saved.prices?.["main/base"], { input: 0.5, cached: 0.1, output: 1.5 });

  // Partial save without params/prices preserves them
  const partial = saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1" }],
    text: { default: "main/base" },
  });
  assert.equal(partial.text.combat, "main/tactician");
  assert.equal(partial.params?.combat?.reasoningEffort, "high");
  assert.equal(partial.prices?.["main/base"]?.output, 1.5);

  // Explicit empty params/prices and blank task clear them cleanly
  const cleared = saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1" }],
    text: { default: "main/base", combat: "" },
    params: { default: {}, combat: {} },
    prices: {},
  });
  assert.equal(cleared.text.combat, undefined);
  assert.equal(cleared.params, undefined);
  assert.equal(cleared.prices, undefined);
  assert.throws(() =>
    saveModels(modelsPath, {
      providers: [{ name: "main", url: "https://api.example.test/v1" }],
      text: { default: "main/base" },
      params: { default: { temperature: 5 } },
    }),
  );
});

test("saveModels and testModelConnection support anthropic and google without url and bind keys to type and url", async (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  const view = saveModels(modelsPath, {
    providers: [
      { name: "claude", type: "anthropic", apiKey: "ant-key-123456" },
      { name: "gemini", type: "google", apiKey: "goog-key-123456" },
    ],
    text: { default: "claude/claude-sonnet-4-5", judge: "gemini/gemini-2.5-flash" },
  });

  assert.deepEqual(view.providers.map((p) => [p.name, p.type, p.url, p.hasKey, p.keySource]), [
    ["claude", "anthropic", "", true, "file"],
    ["gemini", "google", "", true, "file"],
  ]);
  const raw = readModelsConfig(modelsPath)!;
  assert.deepEqual(raw.providers.claude, { type: "anthropic" });
  assert.deepEqual(raw.providers.gemini, { type: "google" });

  // OpenAI-compatible still refuses omitted url.
  assert.throws(() =>
    saveModels(modelsPath, {
      providers: [{ name: "main", type: "openai-compatible" }],
      text: { default: "main/m" },
    }),
  );

  // Saved Anthropic key works on default endpoint, but is refused if URL or type changes.
  const seen: { url: string; apiKey: string | null; googKey: string | null }[] = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    const h = new Headers(init?.headers);
    seen.push({ url: String(url), apiKey: h.get("x-api-key"), googKey: h.get("x-goog-api-key") });
    return new Response(
      JSON.stringify({
        type: "message",
        id: "m1",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 2, output_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const okDefault = await testModelConnection(modelsPath, { provider: "claude", type: "anthropic", model: "claude-sonnet-4-5" }, { fetch: fakeFetch });
  assert.deepEqual(okDefault, { ok: true });
  assert.equal(seen[0]!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(seen[0]!.apiKey, "ant-key-123456");

  // Changing URL refuses saved Anthropic key.
  await testModelConnection(modelsPath, { provider: "claude", type: "anthropic", model: "claude-sonnet-4-5", url: "https://other.test/v1" }, { fetch: fakeFetch });
  assert.equal(seen[1]!.url, "https://other.test/v1/messages");
  assert.equal(seen[1]!.apiKey, "");

  // Clearing custom URL on test (url: "") targets official default endpoint and refuses saved custom-URL key.
  saveModels(modelsPath, {
    providers: [{ name: "claude", type: "anthropic", url: "https://proxy.test/v1", apiKey: "proxy-key-123456" }],
    text: { default: "claude/claude-sonnet-4-5", judge: "" },
  });
  await testModelConnection(modelsPath, { provider: "claude", type: "anthropic", url: "", model: "claude-sonnet-4-5" }, { fetch: fakeFetch });
  assert.equal(seen[2]!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(seen[2]!.apiKey, "");

  // Changing type on save (even with same custom URL) drops saved key.
  const switched = saveModels(modelsPath, {
    providers: [{ name: "claude", type: "google", url: "https://proxy.test/v1" }],
    text: { default: "claude/gemini-2.5-flash" },
  });
  assert.equal(switched.providers[0]!.hasKey, false);
  assert.equal(switched.providers[0]!.keySource, "none");

  // Testing with mismatched type on the same URL refuses saved key.
  saveModels(modelsPath, {
    providers: [{ name: "claude", type: "anthropic", url: "https://proxy.test/v1", apiKey: "proxy-key-123456" }],
    text: { default: "claude/claude-sonnet-4-5" },
  });
  let seenAuth: string | null = null;
  await testModelConnection(
    modelsPath,
    { provider: "claude", type: "openai-compatible", url: "https://proxy.test/v1", model: "claude-sonnet-4-5" },
    {
      fetch: async (_u, init) => {
        seenAuth = new Headers(init?.headers).get("authorization");
        return new Response("{}", { status: 401 });
      },
    },
  );
  assert.equal(seenAuth, null);
});

test("empty env var matches runtime & CLI key resolution, credentials/secret URLs and bad refs are rejected, and corrupt models.json degrades safely", async (t) => {
  const dir = tempDir(t);
  const modelsPath = join(dir, "models.json");
  const envName = "COVEL_EMPTY_ENV_TEST";
  process.env[envName] = "";
  t.after(() => delete process.env[envName]);

  // #6: empty env var "" falls back identically to saved file key in BOTH CLI and runtime models plugin!
  const url = "https://api.example.test/v1";
  writeFileSync(modelsPath, JSON.stringify({ providers: { main: { url, key: envName } }, text: { default: "main/demo-1" } }));
  writeFileSync(keysPathOf(modelsPath), JSON.stringify({ main: { url, key: "saved-file-secret" } }));
  assert.deepEqual(resolveProviderAuth("main", { url, key: envName }, readSavedKeys(modelsPath)), { apiKey: "saved-file-secret", source: "file" });
  let runtimeAuth: string | null = null;
  const plugin = models(() => ({ config: readModelsConfig(modelsPath), keys: readSavedKeys(modelsPath) }), {
    fetch: async (_u, init) => {
      runtimeAuth = new Headers(init?.headers).get("authorization");
      return new Response(
        `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const textMethod = plugin.provides.get("model@1")!.methods.text;
  await textMethod!({ purpose: "default", messages: [{ role: "user", text: "hi" }], tools: [], preview: false }, { signal: AbortSignal.timeout(5000), preview: async () => {} } as never);
  assert.equal(runtimeAuth, "Bearer saved-file-secret");

  // #7 & #1: Reject embedded user:pass@ credentials, ANY query string or fragment, and non-http(s) provider URLs across read, save, and test.
  for (const badUrl of [
    "https://user:pass@api.example.test/v1",
    "https://user@api.example.test/v1",
    "https://api.example.test/v1?api_key=sk-123",
    "https://api.example.test/v1?token=secret",
    "https://api.example.test/v1?accessToken=fictional",
    "https://api.example.test/v1?Authorization=Bearer+x",
    "https://api.example.test/v1?clientSecret=s",
    "https://api.example.test/v1?foo=bar",
    "https://api.example.test/v1?",
    "https://api.example.test/v1#frag",
    "ftp://api.example.test/v1",
  ]) {
    assert.throws(() => saveModels(modelsPath, { providers: [{ name: "main", url: badUrl }], text: { default: "main/m" } }), `save must reject ${badUrl}`);
    await assert.rejects(() => testModelConnection(modelsPath, { provider: "main", model: "m", url: badUrl }), `test must reject ${badUrl}`);
    const badPath = join(dir, "bad-url.json");
    writeFileSync(badPath, JSON.stringify({ providers: { main: { url: badUrl } }, text: { default: "main/m" } }));
    assert.throws(() => readModelsConfig(badPath), `read must reject ${badUrl}`);
  }

  // #8: Provider declaring an empty env key with NO saved/entered fallback MUST fail BEFORE making any fetch call!
  const missingEnvName = "COVEL_EMPTY_ENV_NO_FALLBACK";
  process.env[missingEnvName] = "";
  t.after(() => delete process.env[missingEnvName]);
  const missingKeyPath = join(dir, "missing-key-models.json");
  writeFileSync(missingKeyPath, JSON.stringify({ providers: { main: { url, key: missingEnvName } }, text: { default: "main/demo-1" } }));
  let fetchCalls = 0;
  const noKeyRes = await testModelConnection(
    missingKeyPath,
    { provider: "main", model: "demo-1", url },
    { fetch: async () => { fetchCalls++; return new Response("{}", { status: 200 }); } },
  );
  assert.equal(noKeyRes.ok, false);
  assert.equal(fetchCalls, 0, "testModelConnection must fail before making a network request when required env key is missing");
  if (!noKeyRes.ok) assert.match(noKeyRes.error, new RegExp(missingEnvName));

  // #13: Reject prototype keys, slashless refs, and whitespace-only/padded model ids on BOTH read and save, while preserving extra slashes.
  assert.equal(parseModelRef("toString/m", { demo: {} }), undefined);
  assert.equal(parseModelRef("demox", { demo: {} }), undefined);
  assert.equal(parseModelRef("demo/", { demo: {} }), undefined);
  assert.equal(parseModelRef("demo/   ", { demo: {} }), undefined);
  assert.equal(parseModelRef("demo/ m", { demo: {} }), undefined);
  assert.deepEqual(parseModelRef("openrouter/anthropic/claude-3", { openrouter: {} }), { providerName: "openrouter", modelId: "anthropic/claude-3" });
  assert.throws(() => saveModels(modelsPath, { providers: [{ name: "main", url }], text: { default: "toString/m" } }));
  assert.throws(() => saveModels(modelsPath, { providers: [{ name: "demo", url }], text: { default: "demox" } }));
  const badRefPath = join(dir, "bad-ref-models.json");
  for (const badText of [{ default: "demox", speech: "demox" }, { default: "demo/   " }, { default: "toString/m" }]) {
    writeFileSync(badRefPath, JSON.stringify({ providers: { demo: { url } }, text: badText }));
    assert.throws(() => readModelsConfig(badRefPath), `readModelsConfig must reject ${JSON.stringify(badText)}`);
  }

  // #13 & #14: Corrupt or invalid-ref models.json (including one that broke AFTER valid startup!) clears stale startup models on /start and never silently uses demo!
  const corruptPath = join(dir, "corrupt-models.json");
  writeFileSync(corruptPath, JSON.stringify({ providers: { main: { url } }, text: { default: "main/startup-model", speech: "main/tts-1" } }));
  const prog = await createProgram({ games: join(dir, "games.db"), models: corruptPath });
  const srv = createWeb(prog);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  try {
    const port = (srv.address() as { port: number }).port;
    // Break models.json AFTER startup with invalid semantic refs ("demox") first, then broken JSON!
    writeFileSync(corruptPath, JSON.stringify({ providers: { demo: { url } }, text: { default: "demox", speech: "demox" } }));
    const badRefStart = (await (await fetch(`http://127.0.0.1:${port}/start`)).json()) as {
      hasModel: boolean; hasSpeech: boolean; models: Record<string, string>; modelConfig: { providers: unknown[]; text: Record<string, string> }; modelConfigError?: string;
    };
    assert.equal(badRefStart.hasModel, false);
    assert.equal(badRefStart.hasSpeech, false);
    assert.deepEqual(badRefStart.models, {});
    assert.deepEqual(badRefStart.modelConfig, { providers: [], text: {} });
    assert.ok(badRefStart.modelConfigError);

    writeFileSync(corruptPath, "{ broken json");
    const startRes = await fetch(`http://127.0.0.1:${port}/start`);
    assert.equal(startRes.status, 200);
    const start = (await startRes.json()) as {
      hasModel: boolean; hasSpeech: boolean; models: Record<string, string>; modelConfig: { providers: unknown[]; text: Record<string, string> }; modelConfigError?: string; canDebug?: boolean;
    };
    assert.equal(start.hasModel, false);
    assert.equal(start.hasSpeech, false);
    assert.deepEqual(start.models, {}, "stale startup options.models must not leak on corrupt config");
    assert.deepEqual(start.modelConfig, { providers: [], text: {} });
    assert.ok(start.modelConfigError, "GET /start must surface modelConfigError");
    assert.equal(start.canDebug, true);
    const debugRes = await fetch(`http://127.0.0.1:${port}/debug`);
    assert.equal(debugRes.status, 200);
    // Corrupt models.json stays untouched on disk and POST /models refuses to overwrite it.
    const saveRes = await fetch(`http://127.0.0.1:${port}/models`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providers: [{ name: "main", url }], text: { default: "main/m" } }),
    });
    assert.equal(saveRes.status >= 400, true);
    assert.equal(readFileSync(corruptPath, "utf8"), "{ broken json");

    // #13 CLI: cli/play.ts with corrupt models.json prints config error and does NOT claim fixed demo answers ("no_model").
    const cliOut = execFileSync(
      process.execPath,
      ["cli/play.ts", "--packs", join(dir, "packs"), "--games", join(dir, "cli-games.db"), "--models", corruptPath, "--language", "en", "--game", "g-corrupt"],
      { input: "/quit\n", encoding: "utf8" },
    );
    assert.match(cliOut, /Models config file is invalid/);
    assert.doesNotMatch(cliOut, /fixed answers/i);
  } finally {
    await closeHttp(srv);
    await prog.close();
  }
});
