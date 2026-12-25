import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { describeModels, keysPathOf, readModelsConfig, readSavedKeys, saveModels, testModelConnection } from "../cli/models.ts";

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
  assert.equal(statSync(keysPathOf(modelsPath)).mode & 0o777, 0o600);
  assert.equal(readModelsConfig(modelsPath)?.text.narrate, "main/demo-2");
});

test("changing provider url clears saved key unless re-entered", (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1", apiKey: "fake-key-1" }],
    text: { default: "main/demo-1" },
  });
  // Same url without apiKey keeps the saved key
  const kept = saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1" }],
    text: { default: "main/demo-1" },
  });
  assert.equal(kept.providers[0]!.hasKey, true);

  // Changed url without apiKey drops the saved key
  const changed = saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://other.example.test/v1" }],
    text: { default: "main/demo-1" },
  });
  assert.equal(changed.providers[0]!.hasKey, false);
  assert.equal(changed.providers[0]!.keySource, "none");
  assert.deepEqual(readSavedKeys(modelsPath), {});
});

test("environment variable key takes precedence over keys.json", (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  const envName = "COVEL_TEST_ENV_KEY";
  process.env[envName] = "fake-env-key";
  t.after(() => delete process.env[envName]);

  saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1", envKey: envName, apiKey: "fake-file-key" }],
    text: { default: "main/demo-1" },
  });
  const view = describeModels(modelsPath);
  assert.equal(view.providers[0]!.hasKey, true);
  assert.equal(view.providers[0]!.keySource, "env");
  assert.doesNotMatch(JSON.stringify(view), /fake-env-key|fake-file-key/);
});

test("testModelConnection scrubs api keys from errors and refuses saved key on changed url", async (t) => {
  const modelsPath = join(tempDir(t), "models.json");
  saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1", apiKey: "fake-secret-9" }],
    text: { default: "main/demo-1" },
  });

  let seenAuth: string | null = null;
  const fakeFetch: typeof fetch = async (_url, init) => {
    seenAuth = new Headers(init?.headers).get("authorization");
    throw new Error("rejected token fake-secret-9");
  };

  // Same url uses saved key, error scrubs it
  const sameUrl = await testModelConnection(modelsPath, { provider: "main", model: "demo-1", url: "https://api.example.test/v1" }, { fetch: fakeFetch });
  assert.equal(sameUrl.ok, false);
  assert.equal(seenAuth, "Bearer fake-secret-9");
  assert.doesNotMatch(sameUrl.error, /fake-secret-9/);

  // Different url must NOT send the saved key
  seenAuth = null;
  const diffUrl = await testModelConnection(modelsPath, { provider: "main", model: "demo-1", url: "https://attacker.example.test/v1" }, { fetch: fakeFetch });
  assert.equal(diffUrl.ok, false);
  assert.equal(seenAuth, null);
});
