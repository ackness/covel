import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { describeModels, keysPathOf, readModelsConfig, readSavedKeys, saveModels, testModelConnection } from "../cli/models.ts";
import { scrubKey } from "../plugins/models/index.ts";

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

test("testModelConnection scrubs full and partial keys and refuses saved key on changed url", async (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  const secret = "tok-abc123-xyz789";
  saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1", apiKey: secret }],
    text: { default: "main/demo-1" },
  });

  let seenAuth: string | null = null;
  const fakeFetch: typeof fetch = async (_url, init) => {
    seenAuth = new Headers(init?.headers).get("authorization");
    throw new Error(`rejected ${secret.slice(0, 6)}...${secret.slice(-6)} and ${secret}`);
  };

  const sameUrl = await testModelConnection(modelsPath, { provider: "main", model: "demo-1", url: "https://api.example.test/v1" }, { fetch: fakeFetch });
  assert.equal(sameUrl.ok, false);
  assert.equal(seenAuth, `Bearer ${secret}`);
  assert.doesNotMatch(sameUrl.error, /tok-ab|xyz789/);
  assert.doesNotMatch(scrubKey(`echo ${secret.slice(0, 6)}`, secret), /tok-ab/);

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
