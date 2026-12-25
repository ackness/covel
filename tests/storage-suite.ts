import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernel, storage, type Json, type Plugin, type Step } from "#kernel";
import { loadPlugins } from "../cli/plugins.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";

export type StoragePlugin = Plugin & { close?: () => Promise<void> };
export type StorageFixture = {
  /** Returns a new storage@1 plugin instance connected to the same backing store. */
  connect: () => StoragePlugin;
  /** Removes any temporary database resources created for this test. */
  cleanup: () => Promise<void>;
};

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

function sampleStep(seq: number, parent: number | null, time: string, input: Json): Step {
  return {
    v: 1,
    seq,
    parent,
    time,
    call: {
      name: seq === 0 ? "kernel@1/create" : "main@1/respond",
      input,
      from: { type: seq === 0 ? "kernel" : "player", id: seq === 0 ? "kernel" : "player" },
      request: `req-${seq}`,
    },
    result: null,
    changes: [],
    shows: [],
  };
}

function direct(plugin: StoragePlugin) {
  const impl = plugin.provides.get(storage.name)?.methods;
  assert.ok(impl, `${plugin.id} must provide ${storage.name}`);
  return {
    append: (input: { game: string; expected: number; step: Step }) => impl.append!(input, {}),
    read: (input: { game: string }) => impl.read!(input, {}) as Promise<Step[]>,
    list: () => impl.list!(null, {}) as Promise<{ game: string; time: string; origin: Json; title?: string }[]>,
    rename: (input: { game: string; title: string }) => impl.rename!(input, {}),
    remove: (input: { game: string }) => impl.remove!(input, {}),
  };
}

/** Shared storage@1 conformance suite run identically against SQLite and PostgreSQL. */
export function runStorageSuite(label: string, setup: () => Promise<StorageFixture>): void {
  test(`${label}: append, read, conflict, list ordering, rename, remove, and special characters`, async (t) => {
    const fixture = await setup();
    const a = fixture.connect();
    const b = fixture.connect();
    t.after(async () => {
      await a.close?.();
      await b.close?.();
      await fixture.cleanup();
    });

    const storeA = direct(a);
    const storeB = direct(b);

    assert.deepEqual(await storeA.list(), []);
    assert.deepEqual(await storeA.read({ game: "missing" }), []);

    // Exercise SQL-injection-like identifiers and titles plus diverse JSON origin shapes.
    const weirdId = "g1'; DROP TABLE steps; --";
    const s0 = sampleStep(0, null, "2026-01-01T10:00:00.000Z", { world: "mist-harbour", extensions: ["notes"] });
    const s1 = sampleStep(1, 0, "2026-01-01T10:05:00.000Z", { text: "look around" });
    await storeA.append({ game: weirdId, expected: 0, step: s0 });
    await storeA.append({ game: weirdId, expected: 1, step: s1 });
    assert.deepEqual(await storeB.read({ game: weirdId }), [s0, s1]);

    // Stale or gapped expected sequence fails with conflict without mutating stored steps.
    await assert.rejects(
      storeA.append({ game: weirdId, expected: 1, step: sampleStep(1, 0, "2026-01-01T10:06:00.000Z", null) }),
      (err: { code?: string }) => err.code === "conflict",
    );
    await assert.rejects(
      storeA.append({ game: weirdId, expected: 5, step: sampleStep(5, 1, "2026-01-01T10:06:00.000Z", null) }),
      (err: { code?: string }) => err.code === "conflict",
    );
    assert.equal((await storeA.read({ game: weirdId })).length, 2);

    // Concurrent writers racing on the same expected seq: exactly one wins and one gets conflict.
    const race = await Promise.allSettled([
      storeA.append({ game: weirdId, expected: 2, step: sampleStep(2, 1, "2026-01-01T10:10:00.000Z", { writer: "a" }) }),
      storeB.append({ game: weirdId, expected: 2, step: sampleStep(2, 1, "2026-01-01T10:10:00.000Z", { writer: "b" }) }),
    ]);
    assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
    const rejected = race.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(rejected.length, 1);
    assert.equal((rejected[0]!.reason as { code?: string }).code, "conflict");
    assert.equal((await storeA.read({ game: weirdId })).length, 3);

    // Multiple games list newest-changed first and preserve non-object JSON origins cleanly.
    await storeA.append({ game: "g-string", expected: 0, step: sampleStep(0, null, "2026-01-01T10:20:00.000Z", "plain-origin") });
    await storeA.append({ game: "g-null", expected: 0, step: sampleStep(0, null, "2026-01-01T10:15:00.000Z", null) });
    const beforeRename = await storeA.list();
    assert.deepEqual(
      beforeRename.map((g) => ({ game: g.game, origin: g.origin, hasTitle: "title" in g })),
      [
        { game: "g-string", origin: "plain-origin", hasTitle: false },
        { game: "g-null", origin: null, hasTitle: false },
        { game: weirdId, origin: { world: "mist-harbour", extensions: ["notes"] }, hasTitle: false },
      ],
    );

    // Rename: not_found on missing, trims title, updates title, clears on whitespace.
    await assert.rejects(
      storeA.rename({ game: "missing", title: "Nope" }),
      (err: { code?: string }) => err.code === "not_found",
    );
    await storeA.rename({ game: weirdId, title: "  Harbour'; --  " });
    assert.equal((await storeB.list()).find((g) => g.game === weirdId)?.title, "Harbour'; --");
    await storeA.rename({ game: weirdId, title: "Second Name" });
    assert.equal((await storeA.list()).find((g) => g.game === weirdId)?.title, "Second Name");
    await storeA.rename({ game: weirdId, title: "   " });
    assert.equal("title" in (await storeA.list()).find((g) => g.game === weirdId)!, false);

    // Remove clears both steps and titles atomically; recreating the same id starts clean.
    await storeA.rename({ game: weirdId, title: "Before Remove" });
    await storeA.remove({ game: weirdId });
    assert.deepEqual(await storeB.read({ game: weirdId }), []);
    assert.equal((await storeB.list()).some((g) => g.game === weirdId), false);
    await storeA.remove({ game: "never-existed" });

    await storeA.append({ game: weirdId, expected: 0, step: s0 });
    assert.equal("title" in (await storeA.list()).find((g) => g.game === weirdId)!, false);
  });

  test(`${label}: kernel lifecycle survives reopen, undo, branch, rename, save, restore, and remove`, async (t) => {
    const fixture = await setup();
    const store1 = fixture.connect();
    const store2 = fixture.connect();
    t.after(async () => {
      await store1.close?.();
      await store2.close?.();
      await fixture.cleanup();
    });

    const kernel1 = createKernel({ plugins: [store1, modelDemo(), ...gamePlugins], texts: officialTexts });
    const kernel2 = createKernel({ plugins: [store2, modelDemo(), ...gamePlugins], texts: officialTexts });

    const game1 = await kernel1.create({
      id: "voyage",
      language: "en",
      main: "official.narrator",
      plugins: ["official.narrator"],
      settings: { "official.narrator": { world: "A fog-wrapped pier." } },
      origin: { world: "mist-harbour", extensions: [] },
    });
    assert.equal((await game1.call("main@1/respond", { text: "Walk to the pier" })).ok, true);
    assert.equal((await game1.call("main@1/respond", { text: "Knock on the gate" })).ok, true);
    assert.equal((await game1.call("kernel@1/undo", null)).ok, true);
    assert.equal((await game1.call("main@1/respond", { text: "Call out from the dock" })).ok, true);
    await kernel1.rename("voyage", "Pier Night");

    // Reopen from a second kernel sharing the same backing store.
    const reopened = await kernel2.open("voyage");
    assert.deepEqual(reopened.steps(), game1.steps());
    const listed = await kernel2.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.game, "voyage");
    assert.equal(listed[0]!.title, "Pier Night");
    assert.deepEqual(listed[0]!.origin, { world: "mist-harbour", extensions: [] });

    // Save and restore into an independent copy, then delete the original.
    const saved = await kernel2.save("voyage");
    const restored = await kernel2.restore("voyage-copy", saved);
    assert.equal((await restored.call("main@1/respond", { text: "Board the skiff" })).ok, true);
    await kernel2.remove("voyage");

    const remaining = await kernel1.list();
    assert.deepEqual(remaining.map((g) => g.game), ["voyage-copy"]);
    const reopenedCopy = await kernel1.open("voyage-copy");
    assert.deepEqual(reopenedCopy.steps(), restored.steps());
    assert.equal((await kernel1.save("voyage-copy")).length, saved.length + 1);
  });
}
