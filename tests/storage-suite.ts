import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernel, storage, type Json, type Plugin, type Step } from "#kernel";
import { loadPlugins } from "../cli/plugins.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";

export type StoragePlugin = Plugin & { close?: () => Promise<void> };
export type StorageFixture = { connect: () => StoragePlugin; cleanup: () => Promise<void> };

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

export const sampleStep = (seq: number, parent: number | null, time: string, input: Json = { world: "w" }): Step => ({
  v: 1, seq, parent, time,
  call: {
    name: seq === 0 ? "kernel@1/create" : "main@1/respond", input,
    from: { type: seq === 0 ? "kernel" : "player", id: seq === 0 ? "kernel" : "player" },
    request: `req-${seq}`,
  },
  result: null, changes: [], shows: [],
});

function direct(plugin: StoragePlugin) {
  const impl = plugin.provides.get(storage.name)?.methods;
  assert.ok(impl, `${plugin.id} must provide ${storage.name}`);
  return {
    append: (input: { game: string; expected: number; step: Step }) => impl.append!({ ...input, generation: "test" }, {}),
    read: async (input: { game: string }) => (await impl.read!(input, {}) as { steps: Step[] }).steps,
    list: () => impl.list!(null, {}) as Promise<{ game: string; time: string; origin: Json; title?: string }[]>,
    rename: (input: { game: string; title: string }) => impl.rename!(input, {}),
    remove: (input: { game: string }) => impl.remove!(input, {}),
  };
}

/** Shared storage@1 conformance suite run identically against SQLite, Memory, and PostgreSQL. */
export function runStorageSuite(label: string, setup: () => Promise<StorageFixture>, opts: { utf8TieBreak?: boolean } = {}): void {
  test(`${label}: append, read isolation, conflict race, list ordering, rename, remove, and special chars`, async (t) => {
    const fixture = await setup();
    const a = fixture.connect(), b = fixture.connect();
    t.after(async () => { await a.close?.(); await b.close?.(); await fixture.cleanup(); });
    const storeA = direct(a), storeB = direct(b);

    assert.deepEqual(await storeA.list(), []);
    assert.deepEqual(await storeA.read({ game: "missing" }), []);

    // SQL-injection-like IDs/titles + read isolation from caller mutations.
    const weirdId = "g1'; DROP TABLE steps; --";
    const s0 = sampleStep(0, null, "2026-01-01T10:00:00.000Z", { world: "mist-harbour", extensions: ["notes"] });
    const s1 = sampleStep(1, 0, "2026-01-01T10:05:00.000Z", { text: "look around" });
    await storeA.append({ game: weirdId, expected: 0, step: s0 });
    await storeA.append({ game: weirdId, expected: 1, step: s1 });
    const readSteps = await storeB.read({ game: weirdId });
    assert.deepEqual(readSteps, [s0, s1]);
    (readSteps[0]!.call.input as Record<string, string>).world = "tampered";
    assert.equal(((await storeB.read({ game: weirdId }))[0]!.call.input as Record<string, string>).world, "mist-harbour");

    // Stale/gapped seq conflicts and concurrent write race (1 win, 1 conflict).
    for (const expected of [1, 5]) {
      await assert.rejects(storeA.append({ game: weirdId, expected, step: sampleStep(expected, 0, "2026-01-01T10:06:00.000Z", null) }), { code: "conflict" });
    }
    const race = await Promise.allSettled([
      storeA.append({ game: weirdId, expected: 2, step: sampleStep(2, 1, "2026-01-01T10:10:00.000Z", { writer: "a" }) }),
      storeB.append({ game: weirdId, expected: 2, step: sampleStep(2, 1, "2026-01-01T10:10:00.000Z", { writer: "b" }) }),
    ]);
    assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
    const rej = race.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(rej.length, 1);
    assert.equal((rej[0]!.reason as { code?: string }).code, "conflict");
    assert.equal((await storeA.read({ game: weirdId })).length, 3);

    // Ordering (newest first), non-object origins, rename trim/clear/not_found, and atomic remove.
    await storeA.append({ game: "g-string", expected: 0, step: sampleStep(0, null, "2026-01-01T10:20:00.000Z", "plain-origin") });
    await storeA.append({ game: "g-null", expected: 0, step: sampleStep(0, null, "2026-01-01T10:15:00.000Z", null) });
    assert.deepEqual((await storeA.list()).map((g) => ({ game: g.game, origin: g.origin, hasTitle: "title" in g })), [
      { game: "g-string", origin: "plain-origin", hasTitle: false },
      { game: "g-null", origin: null, hasTitle: false },
      { game: weirdId, origin: { world: "mist-harbour", extensions: ["notes"] }, hasTitle: false },
    ]);

    await assert.rejects(storeA.rename({ game: "missing", title: "Nope" }), { code: "not_found" });
    await storeA.rename({ game: weirdId, title: "  Harbour'; --  " });
    assert.equal((await storeB.list()).find((g) => g.game === weirdId)?.title, "Harbour'; --");
    await storeA.rename({ game: weirdId, title: "Second Name" });
    assert.equal((await storeA.list()).find((g) => g.game === weirdId)?.title, "Second Name");
    await storeA.rename({ game: weirdId, title: "   " });
    assert.equal("title" in (await storeA.list()).find((g) => g.game === weirdId)!, false);

    await storeA.rename({ game: weirdId, title: "Before Remove" });
    await storeA.remove({ game: weirdId });
    await storeA.remove({ game: "never-existed" });
    assert.deepEqual(await storeB.read({ game: weirdId }), []);
    assert.equal((await storeB.list()).some((g) => g.game === weirdId), false);
    await storeA.append({ game: weirdId, expected: 0, step: s0 });
    assert.equal("title" in (await storeA.list()).find((g) => g.game === weirdId)!, false);

    if (opts.utf8TieBreak) {
      const sameTime = "2026-01-01T10:30:00.000Z";
      for (const id of ["z", "a", "\u{20000}", "\uFF21"]) await storeA.append({ game: id, expected: 0, step: sampleStep(0, null, sameTime, { world: "w" }) });
      assert.deepEqual((await storeA.list()).slice(0, 4).map((g) => g.game), ["a", "z", "\uFF21", "\u{20000}"]);
    }
  });

  test(`${label}: kernel lifecycle survives reopen, undo, branch, rename, save, restore, and remove`, async (t) => {
    const fixture = await setup();
    const s1 = fixture.connect(), s2 = fixture.connect();
    t.after(async () => { await s1.close?.(); await s2.close?.(); await fixture.cleanup(); });

    const k1 = createKernel({ plugins: [s1, modelDemo(), ...gamePlugins], texts: officialTexts });
    const k2 = createKernel({ plugins: [s2, modelDemo(), ...gamePlugins], texts: officialTexts });
    const start = {
      id: "voyage", language: "en", main: "official.narrator", plugins: ["official.narrator"],
      settings: { "official.narrator": { world: "A fog-wrapped pier." } }, origin: { world: "mist-harbour", extensions: [] },
    };
    const g1 = await k1.create(start);
    for (const text of ["Walk to the pier", "Knock on the gate"]) assert.equal((await g1.call("main@1/respond", { text })).ok, true);
    assert.equal((await g1.call("kernel@1/undo", null)).ok, true);
    assert.equal((await g1.call("main@1/respond", { text: "Call out from the dock" })).ok, true);
    await k1.rename("voyage", "Pier Night");

    const reopened = await k2.open("voyage");
    assert.deepEqual(reopened.steps(), g1.steps());
    assert.deepEqual(await k2.list(), [{ game: "voyage", time: g1.steps().at(-1)!.time, title: "Pier Night", origin: { world: "mist-harbour", extensions: [] } }]);

    const saved = await k2.save("voyage");
    const restored = await k2.restore("voyage-copy", saved);
    assert.equal((await restored.call("main@1/respond", { text: "Board the skiff" })).ok, true);
    await k2.remove("voyage");
    assert.deepEqual((await k1.list()).map((g) => g.game), ["voyage-copy"]);
    assert.deepEqual((await k1.open("voyage-copy")).steps(), restored.steps());
    assert.equal((await k1.save("voyage-copy")).length, saved.length + 1);

    // Reusing the exact same log must not revive either the local handle or a different process's handle.
    const replacement = await k2.restore("voyage", saved);
    for (const stale of [reopened, g1]) {
      const result = await stale.call("main@1/respond", { text: "Too late" });
      assert.equal(!result.ok && result.error.code, "not_found");
      await assert.rejects(stale.views(), { code: "not_found" });
      assert.equal((await stale.resume())?.ok, false);
    }
    assert.deepEqual(await k1.save("voyage"), saved);
    const fresh = await k1.open("voyage");
    assert.notEqual(fresh, g1);
    const events: string[] = [];
    fresh.subscribe((event) => events.push(event.type));
    assert.ok((await replacement.call("main@1/respond", { text: "A new direction" })).ok);
    const conflict = await fresh.call("main@1/respond", { text: "Other direction" });
    assert.equal(!conflict.ok && conflict.error.code, "conflict");
    assert.ok(events.includes("reloaded"));
    assert.deepEqual(fresh.steps(), replacement.steps());
    await k2.remove("voyage");
    assert.equal((await fresh.call("main@1/respond", { text: "Deleted" })).ok, false);
    await k1.restore("voyage", saved);

    // Reopen without first forcing a rejected write. A live log keeps its listeners.
    const current = await k2.open("voyage");
    const local = await k1.open("voyage");
    assert.ok((await current.call("main@1/respond", { text: "From another client" })).ok);
    assert.equal(await k1.open("voyage"), local);
    assert.deepEqual(local.steps(), current.steps());
    await k2.remove("voyage");
    await assert.rejects(k1.open("voyage"), { code: "not_found" });
    for (const recreate of [() => k1.create(start), () => k1.restore("voyage", saved)]) {
      await k2.restore("voyage", saved);
      const old = await k1.open("voyage");
      await k2.remove("voyage");
      const next = await recreate();
      assert.notEqual(next, old);
      await k2.remove("voyage");
    }

    // A pre-generation database accepts appends, but replacing the same log fences the old handle.
    const methods = s2.provides.get(storage.name)!.methods;
    for (const step of saved) await methods.append!({ game: "voyage", generation: null, expected: step.seq, step }, {});
    const legacy = await k1.open("voyage");
    assert.ok((await legacy.call("main@1/respond", { text: "Keep going" })).ok);
    const upgraded = await k1.save("voyage");
    await k2.remove("voyage");
    await k2.restore("voyage", upgraded);
    assert.equal((await legacy.call("main@1/respond", { text: "Stale legacy" })).ok, false);
    const before = await k1.open("voyage");
    await k2.remove("voyage");
    await k2.restore("voyage", upgraded);
    assert.notEqual(await k1.open("voyage"), before);
    assert.deepEqual(await k1.save("voyage"), upgraded);
  });
}
