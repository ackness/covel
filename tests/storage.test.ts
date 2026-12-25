import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, main, storage, type Plugin, type Step } from "#kernel";
import { createMemoryStorage, storageMemory } from "../plugins/storage-memory/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";

const echo = definePlugin({ id: "test.echo" }).provide(main, {
  async takeOver() {
    return null;
  },
  async respond({ text }, ctx) {
    ctx.show({ type: "text", text });
    return null;
  },
});

const step = (seq: number, time: string, input: Record<string, string> = { world: "w" }): Step => ({
  v: 1,
  seq,
  parent: seq === 0 ? null : seq - 1,
  time,
  call: {
    name: seq === 0 ? "kernel@1/create" : "main@1/respond",
    input,
    from: { type: seq === 0 ? "kernel" : "player", id: seq === 0 ? "kernel" : "player" },
    request: `r-${seq}`,
  },
  result: null,
  changes: [],
  shows: [],
});

const backends: [string, () => Plugin][] = [
  ["storage-sqlite", () => storageSqlite(":memory:")],
  ["storage-memory", () => storageMemory()],
];

for (const [label, makeStorage] of backends) {
  test(`${label}: append, conflict, read, list order, rename, remove and kernel round-trip`, async () => {
    const store = makeStorage().provides.get(storage.name)!.methods;
    const call = <T>(name: keyof typeof store, input: unknown) => store[name]!(input as never, {} as never) as Promise<T>;

    assert.deepEqual(await call("list", null), []);
    assert.deepEqual(await call("read", { game: "missing" }), []);
    await assert.rejects(call("rename", { game: "missing", title: "X" }), { code: "not_found" });

    // Append steps to two games and verify optimistic concurrency conflict.
    await call("append", { game: "g1", expected: 0, step: step(0, "2026-01-01T00:00:01.000Z", { world: "harbour" }) });
    await assert.rejects(
      call("append", { game: "g1", expected: 0, step: step(0, "2026-01-01T00:00:02.000Z") }),
      { code: "conflict" },
    );
    await assert.rejects(
      call("append", { game: "g1", expected: 2, step: step(2, "2026-01-01T00:00:02.000Z") }),
      { code: "conflict" },
    );
    await call("append", { game: "g2", expected: 0, step: step(0, "2026-01-01T00:00:03.000Z", { world: "mistport" }) });
    await call("append", { game: "g1", expected: 1, step: step(1, "2026-01-01T00:00:05.000Z", { text: "hi" }) });

    // Read returns steps in order and isolates returned objects from storage internals.
    const g1Steps = await call<Step[]>("read", { game: "g1" });
    assert.equal(g1Steps.length, 2);
    assert.deepEqual(g1Steps[0]!.call.input, { world: "harbour" });
    (g1Steps[0]!.call.input as Record<string, string>).world = "tampered";
    assert.deepEqual((await call<Step[]>("read", { game: "g1" }))[0]!.call.input, { world: "harbour" });

    // List orders newest first by latest step time and keeps step-0 origin.
    await call("rename", { game: "g1", title: "  First Tale  " });
    assert.deepEqual(await call("list", null), [
      { game: "g1", time: "2026-01-01T00:00:05.000Z", origin: { world: "harbour" }, title: "First Tale" },
      { game: "g2", time: "2026-01-01T00:00:03.000Z", origin: { world: "mistport" } },
    ]);

    // Blank title clears custom title; remove is idempotent and clears title too.
    await call("rename", { game: "g1", title: "   " });
    assert.equal((await call<{ game: string; title?: string }[]>("list", null))[0]!.title, undefined);
    await call("remove", { game: "g1" });
    await call("remove", { game: "g1" });
    assert.deepEqual(await call("read", { game: "g1" }), []);
    assert.deepEqual((await call<{ game: string }[]>("list", null)).map((g) => g.game), ["g2"]);

    // Tie-break identical timestamps deterministically by ascending UTF-8 game id (matching SQLite BINARY collation).
    const sameTime = "2026-01-01T00:00:09.000Z";
    await call("append", { game: "z", expected: 0, step: step(0, sameTime, { world: "w" }) });
    await call("append", { game: "a", expected: 0, step: step(0, sameTime, { world: "w" }) });
    await call("append", { game: "\u{20000}", expected: 0, step: step(0, sameTime, { world: "w" }) });
    await call("append", { game: "\uFF21", expected: 0, step: step(0, sameTime, { world: "w" }) });
    assert.deepEqual((await call<{ game: string }[]>("list", null)).map((g) => g.game), ["a", "z", "\uFF21", "\u{20000}", "g2"]);

    // Full kernel round-trip: create, play, undo, save, restore, rename, remove.
    const kernel = createKernel({ plugins: [makeStorage(), echo] });
    const game = await kernel.create({ id: "k1", main: "test.echo", plugins: ["test.echo"], origin: { world: "w" } });
    assert.equal((await game.call("main@1/respond", { text: "hello" })).ok, true);
    assert.equal((await game.call("kernel@1/undo", null)).ok, true);
    const saved = await kernel.save("k1");
    const copy = await kernel.restore("k2", saved);
    assert.equal(copy.steps().length, game.steps().length);
    await kernel.rename("k2", "Copy");
    const listed = await kernel.list();
    assert.equal(listed.find((g) => g.game === "k2")?.title, "Copy");
    await kernel.remove("k1");
    assert.deepEqual((await kernel.list()).map((g) => g.game), ["k2"]);
  });
}

test("storage-memory enforces maxGames, maxStepsPerGame, maxTotalSteps, maxBytes, and frees space on remove/clear", async () => {
  const s1 = step(0, "2026-01-01T00:00:01.000Z", { world: "w" });
  const oneStepBytes = Buffer.byteLength(JSON.stringify(s1), "utf8");

  // maxGames cap
  const byGames = createMemoryStorage({ maxGames: 2 });
  const mGames = byGames.plugin.provides.get(storage.name)!.methods;
  await mGames.append!({ game: "a", expected: 0, step: s1 }, {} as never);
  await mGames.append!({ game: "b", expected: 0, step: s1 }, {} as never);
  await assert.rejects(mGames.append!({ game: "c", expected: 0, step: s1 }, {} as never), { code: "save_too_large" });
  await mGames.remove!({ game: "a" }, {} as never);
  await mGames.append!({ game: "c", expected: 0, step: s1 }, {} as never);
  assert.equal(byGames.stats().games, 2);

  // maxStepsPerGame and maxTotalSteps caps
  const bySteps = createMemoryStorage({ maxGames: 4, maxStepsPerGame: 2, maxTotalSteps: 3 });
  const mSteps = bySteps.plugin.provides.get(storage.name)!.methods;
  await mSteps.append!({ game: "a", expected: 0, step: step(0, "2026-01-01T00:00:01.000Z") }, {} as never);
  await mSteps.append!({ game: "a", expected: 1, step: step(1, "2026-01-01T00:00:02.000Z") }, {} as never);
  await assert.rejects(
    mSteps.append!({ game: "a", expected: 2, step: step(2, "2026-01-01T00:00:03.000Z") }, {} as never),
    { code: "save_too_large" },
  );
  await mSteps.append!({ game: "b", expected: 0, step: step(0, "2026-01-01T00:00:04.000Z") }, {} as never);
  await assert.rejects(
    mSteps.append!({ game: "b", expected: 1, step: step(1, "2026-01-01T00:00:05.000Z") }, {} as never),
    { code: "save_too_large" },
  );

  // maxBytes cap covers both steps and titles, and frees memory on remove/clear
  const byBytes = createMemoryStorage({ maxBytes: oneStepBytes + 10 });
  const mBytes = byBytes.plugin.provides.get(storage.name)!.methods;
  await mBytes.append!({ game: "a", expected: 0, step: s1 }, {} as never);
  await assert.rejects(
    mBytes.rename!({ game: "a", title: "12345678901" }, {} as never),
    { code: "save_too_large" },
  );
  await mBytes.rename!({ game: "a", title: "short" }, {} as never);
  assert.equal(byBytes.stats().bytes, oneStepBytes + 5);
  await assert.rejects(mBytes.append!({ game: "b", expected: 0, step: s1 }, {} as never), { code: "save_too_large" });
  byBytes.clear();
  assert.deepEqual(byBytes.stats(), { games: 0, steps: 0, bytes: 0 });
  assert.equal(byBytes.has("a"), false);
});

test("kernel.create propagates step-0 storage rejection directly and recovers if step 0 was stored before throwing", async () => {
  const limited = createMemoryStorage({ maxGames: 1 });
  const k1 = createKernel({ plugins: [limited.plugin, echo] });
  await k1.create({ id: "g1", main: "test.echo", plugins: ["test.echo"], origin: { world: "w" } });
  await assert.rejects(
    k1.create({ id: "g2", main: "test.echo", plugins: ["test.echo"], origin: { world: "w" } }),
    { code: "save_too_large" },
  );

  // If append commits step 0 and then throws (e.g. dropped network reply), create() still succeeds cleanly.
  const base = createMemoryStorage();
  const baseMethods = base.plugin.provides.get(storage.name)!.methods;
  let failedOnce = false;
  const flaky = definePlugin({ id: "test.storage-flaky", scope: "host" }).provide(storage, {
    read: (input, ctx) => baseMethods.read!(input, ctx) as Promise<Step[]>,
    list: (input, ctx) => baseMethods.list!(input, ctx) as Promise<{ game: string; time: string; origin: never; title?: string }[]>,
    rename: (input, ctx) => baseMethods.rename!(input, ctx) as Promise<null>,
    remove: (input, ctx) => baseMethods.remove!(input, ctx) as Promise<null>,
    async append(input, ctx) {
      await baseMethods.append!(input, ctx);
      if (!failedOnce) {
        failedOnce = true;
        throw new Error("connection lost after commit");
      }
      return null;
    },
  });
  const k2 = createKernel({ plugins: [flaky, echo] });
  const created = await k2.create({ id: "g-flaky", main: "test.echo", plugins: ["test.echo"], origin: { world: "w" } });
  assert.equal(created.steps().length, 1);
  assert.equal((await created.call("main@1/respond", { text: "ok" })).ok, true);
});

test("storage-sqlite close() is idempotent and releases the database file for cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covel-sqlite-close-"));
  const dbPath = join(dir, "games.db");
  const store = storageSqlite(dbPath);
  const kernel = createKernel({ plugins: [store, echo] });
  await kernel.create({ id: "g1", main: "test.echo", plugins: ["test.echo"], origin: { world: "w" } });
  await store.close();
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});
