import assert from "node:assert/strict";
import { copyFile, cp, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { globSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { findPacks } from "../cli/packs.ts";
import { restore, save } from "../cli/program.ts";
import type { HostDecision, HostModelAdapter, SaveSnapshot } from "../packages/engine/src/index.ts";
import { runCli } from "./http-harness.ts";
import { official } from "./plugin-harness.ts";

const root = resolve(import.meta.dirname, "..");
const source = join(root, "packages/engine");
const { path: host, remove } = mkdtempDisposableSync(join(tmpdir(), "covel-engine-"));
after(remove);
let sdk: typeof import("../packages/engine/src/index.ts") & { contracts: typeof import("../packages/engine/src/contracts.ts") };

// Exercise only the shipped entry points, with no access to the checkout's package imports.
before(async () => {
  const modules = join(host, "node_modules");
  const pkg = join(modules, "@covel", "engine");
  const build = await runCli(["scripts/build-engine.ts"], { cwd: root });
  assert.equal(build.status, 0, build.stdout + build.stderr);
  await mkdir(pkg, { recursive: true });
  await copyFile(join(source, "package.json"), join(pkg, "package.json"));
  await cp(join(source, "dist"), join(pkg, "dist"), { recursive: true });
  for (const dep of ["zod", "intl-messageformat"])
    await symlink(await realpath(join(root, "node_modules", dep)), join(modules, dep), "junction");
  const entry = join(host, "index.mjs");
  await writeFile(entry, 'export * from "@covel/engine"; export * as contracts from "@covel/engine/contracts";');
  sdk = await import(pathToFileURL(entry).href);
});

test("engine ships portable ESM and the README examples typecheck in NodeNext and bundler hosts", async () => {
  const dist = join(host, "node_modules/@covel/engine/dist");
  const declarations = globSync("**/*.d.ts", { cwd: dist });
  assert.ok(declarations.length);
  for (const file of declarations) assert.doesNotMatch(await readFile(join(dist, file), "utf8"), /\.ts["']/, file);
  for (const file of globSync("**/*.js", { cwd: dist }))
    assert.doesNotMatch(await readFile(join(dist, file), "utf8"), /node:|\bBuffer\b|\bprocess\./, file);
  const { check, encounter, storage, signals } = sdk.contracts;
  assert.deepEqual([check.name, encounter.name, signals.name], ["check@1", "encounter@1", "signals@1"]);
  assert.equal(storage, sdk.storage);

  const readme = await readFile(join(source, "README.md"), "utf8");
  const examples = Array.from(readme.matchAll(/`{3}ts\r?\n([\s\S]*?)`{3}/g), (match) => match[1]);
  assert.equal(examples.length, 3);
  await writeFile(join(host, "game.mts"), examples.join("\n"));
  const tsc = join(root, "node_modules/typescript/bin/tsc");
  for (const [module, resolution] of [["nodenext", "nodenext"], ["esnext", "bundler"]] as const) {
    const types = await runCli([tsc, "--noEmit", "--strict", "--skipLibCheck", "false", "--target", "es2024",
      "--module", module, "--moduleResolution", resolution, "game.mts"], { cwd: host });
    assert.equal(types.status, 0, types.stdout + types.stderr);
  }
  const game = await runCli(["game.mts"], { cwd: host });
  assert.equal(game.status, 0, game.stderr);
  assert.match(game.stdout, /The cave echoes: Hello!/);
});

test("undo, restore through the CLI and branch without losing the previous path", async () => {
  const adapter: HostModelAdapter = { text: () => ({ text: "The path turns." }) };
  const engine = sdk.createEngine({ ...official, model: sdk.createHostModelPlugin(adapter), storageLimits: { maxGames: 1 } });
  const game = await engine.createGame({
    id: "run", origin: { world: "mistport" }, main: "official.narrator", plugins: ["official.narrator"],
  });
  assert.ok((await game.resume())?.ok);
  assert.ok((await game.call("main@1/respond", { text: "Go left" })).ok);
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  const snapshot: SaveSnapshot = JSON.parse(JSON.stringify(await engine.exportSave(game.id)));
  assert.deepEqual(snapshot, { covel: 1, steps: game.allSteps() });
  await assert.rejects(engine.importSave("copy", snapshot), { code: "save_too_large" });

  const storage = sdk.createMemoryStorage();
  const fresh = sdk.createEngine({ ...official, storage, model: adapter });
  for (const bad of [null, { covel: 2, steps: snapshot.steps }, { covel: 1, steps: {} }])
    await assert.rejects(fresh.importSave("copy", bad as SaveSnapshot), { code: "invalid_input" });
  const cli = await restore(fresh.kernel, findPacks(), snapshot);
  const copy = await fresh.importSave("copy", await save(fresh.kernel, cli.id) as SaveSnapshot);
  assert.ok(storage.has(copy.id));
  assert.equal(await fresh.openGame(copy.id), copy);
  assert.deepEqual(copy.steps(), game.steps());
  assert.ok((await copy.call("main@1/respond", { text: "Go right" })).ok);
  assert.deepEqual(copy.allSteps().slice(0, -1), snapshot.steps);
  assert.deepEqual(copy.steps().at(-1)?.call.input, { text: "Go right" });
});

test("engine selects one host store and rejects conflicting or invalid providers", () => {
  const store = sdk.storageMemory();
  assert.equal(sdk.createEngine({ plugins: [store] }).storage, store);
  const model = sdk.createHostModelPlugin({ text: () => ({ text: "" }) });
  for (const options of [
    { storage: store, storageLimits: {} },
    { storage: { ...store, scope: "game" as const } },
    { model: { ...model, scope: "game" as const } },
    { model: store },
  ])
    assert.throws(() => sdk.createEngine({ plugins: [], ...options }), { code: "invalid_input" });
});

const signal = new AbortController().signal;
const request = { purpose: "narrate", messages: [], preview: true, tools: [] };
const questions = {
  route: { type: "choice", instructions: "Where?", criteria: { pier: "Pier" } },
  risk: { type: "score", instructions: "Risk?", criteria: ["low", "high"] },
  seen: { type: "boolean", instructions: "Seen?" },
};

test("host text forwards previews, events and budgets, and distinguishes missing usage from zero", async () => {
  const events: string[] = [];
  const plugin = sdk.createHostModelPlugin({
    supportsParallelText: true,
    contextBudget: ({ purpose }, s) => purpose === "narrate" && s === signal ? { compactAtChars: 1234 } : null,
    async text(input, s, { preview, emit, language }) {
      assert.equal(s, signal);
      if (input.preview) await preview(language);
      await emit("progress", 1);
      return { text: "done" };
    },
  });
  const methods = plugin.provides.get("model@1")!.methods;
  assert.equal(await methods.supportsParallelText!(null, {}), true);
  assert.deepEqual(await methods.contextBudget!({ purpose: request.purpose }, { signal }), { compactAtChars: 1234 });
  const ctx = { signal, language: "ja", preview: (text: string) => events.push(text), emit: (kind: string, n: number) => events.push(kind + n) };
  assert.deepEqual(await methods.text!(request, ctx), {
    text: "done", model: "host.model", toolCalls: [], usage: { input: 0, cached: 0, output: 0, reported: false, cacheReported: false },
  });
  await assert.rejects(methods.text!(request, { ...ctx, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(events, ["ja", "progress1"]);
});

test("host decisions validate the question and preserve partial batch usage and refusals", async () => {
  const usage = { input: 2, cached: 1, output: 3 };
  const replies: Record<string, HostDecision> = {
    route: { choice: "pier", confidence: 1, usage },
    risk: { choice: 1, confidence: 0.5, usage },
    seen: { choice: false, confidence: 0.75, usage },
  };
  const plugin = sdk.createHostModelPlugin({ text: () => ({ text: "" }), decide: ({ id }) => replies[id]! });
  const decide = plugin.provides.get("decision@1")!.methods.decide!;
  const batch = () => decide({ purpose: "decision", state: "here", questions }, { signal });
  assert.deepEqual(await batch(), {
    model: "host.model", usage: { input: 6, cached: 3, output: 9 },
    answers: {
      route: { type: "choice", choice: "pier", probabilities: { pier: 1 } },
      risk: { type: "score", score: 1, probabilities: { 1: 0.5 } },
      seen: { type: "boolean", probability: 0.25 },
    },
  });
  for (const [key, choices] of [["risk", [0.5, -1, 2]], ["route", ["unknown", "__proto__"]], ["seen", [1]]] as const) {
    const original = replies[key]!;
    for (const choice of choices) {
      replies[key] = { choice, confidence: 1 };
      await assert.rejects(batch(), { code: "invalid_input" });
    }
    replies[key] = original;
  }
  for (const confidence of [NaN, -0.1, 1.1]) {
    replies.route = { choice: "pier", confidence };
    await assert.rejects(batch(), { code: "invalid_input" });
  }
  for (const item of [undefined, { ...usage, reported: false }]) {
    replies.route = { refusal: true, usage: item };
    const result = sdk.contracts.decision.methods.decide.output.parse(await batch());
    assert.deepEqual(result.answers.route, { type: "refusal" });
    assert.equal(result.usage.reported, false);
    assert.equal(result.usage.input, item ? 6 : 4);
  }
});

test("both model callbacks translate provider errors and preserve Covel errors and aborts", async () => {
  const limit = sdk.fail("unavailable", sdk.contracts.CONTEXT_LIMIT);
  assert.ok(sdk.contracts.isContextLimit(limit));
  const offline = new Error("offline");
  for (const error of [offline, limit, sdk.fail("invalid_input", "bad"), sdk.fail("cancelled", "stopped"), AbortSignal.abort().reason]) {
    const reject = () => { throw error; };
    const plugin = sdk.createHostModelPlugin({ text: reject, decide: reject });
    const text = plugin.provides.get("model@1")!.methods.text!;
    const decide = plugin.provides.get("decision@1")!.methods.decide!;
    const expected = error === offline ? { code: "unavailable", message: "offline" } : (e: unknown) => e === error;
    await assert.rejects(text(request, { signal }), expected);
    await assert.rejects(decide({ questions }, { signal }), expected);
  }
});
