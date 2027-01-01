import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createKernel, definePlugin, main, storage, type Step } from "#kernel";
import { createMemoryStorage } from "../plugins/storage-memory/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { cleanup } from "./cleanup.ts";
import { runStorageSuite, sampleStep } from "./storage-suite.ts";

const echo = definePlugin({ id: "test.echo" }).provide(main, {
  takeOver: async () => null,
  async respond({ text }, ctx) { ctx.show({ type: "text", text }); return null; },
});

runStorageSuite("storage-sqlite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "covel-storage-sqlite-"));
  const dbPath = join(dir, "games.db");
  return { connect: () => storageSqlite(dbPath), cleanup: () => rm(dir, { recursive: true, force: true }) };
}, { utf8TieBreak: true });

runStorageSuite("storage-memory", async () => {
  const mem = createMemoryStorage();
  return { connect: () => mem.plugin, cleanup: async () => { mem.clear(); } };
}, { utf8TieBreak: true });

test("storage-memory enforces maxGames, maxStepsPerGame, maxTotalSteps, maxBytes, and frees space on remove/clear", async () => {
  const s1 = sampleStep(0, null, "2026-01-01T00:00:01.000Z");
  const oneStepBytes = Buffer.byteLength(JSON.stringify(s1), "utf8");

  const byGames = createMemoryStorage({ maxGames: 2 });
  const mG = byGames.plugin.provides.get(storage.name)!.methods;
  await mG.append!({ game: "a", expected: 0, step: s1 }, {} as never);
  await mG.append!({ game: "b", expected: 0, step: s1 }, {} as never);
  await assert.rejects(mG.append!({ game: "c", expected: 0, step: s1 }, {} as never), { code: "save_too_large" });
  await mG.remove!({ game: "a" }, {} as never);
  await mG.append!({ game: "c", expected: 0, step: s1 }, {} as never);
  assert.equal(byGames.stats().games, 2);

  const bySteps = createMemoryStorage({ maxGames: 4, maxStepsPerGame: 2, maxTotalSteps: 3 });
  const mS = bySteps.plugin.provides.get(storage.name)!.methods;
  await mS.append!({ game: "a", expected: 0, step: sampleStep(0, null, "2026-01-01T00:00:01.000Z") }, {} as never);
  await mS.append!({ game: "a", expected: 1, step: sampleStep(1, 0, "2026-01-01T00:00:02.000Z") }, {} as never);
  await assert.rejects(mS.append!({ game: "a", expected: 2, step: sampleStep(2, 1, "2026-01-01T00:00:03.000Z") }, {} as never), { code: "save_too_large" });
  await mS.append!({ game: "b", expected: 0, step: sampleStep(0, null, "2026-01-01T00:00:04.000Z") }, {} as never);
  await assert.rejects(mS.append!({ game: "b", expected: 1, step: sampleStep(1, 0, "2026-01-01T00:00:05.000Z") }, {} as never), { code: "save_too_large" });

  const byBytes = createMemoryStorage({ maxBytes: oneStepBytes + 10 });
  const mB = byBytes.plugin.provides.get(storage.name)!.methods;
  await mB.append!({ game: "a", expected: 0, step: s1 }, {} as never);
  await assert.rejects(mB.rename!({ game: "a", title: "12345678901" }, {} as never), { code: "save_too_large" });
  await mB.rename!({ game: "a", title: "short" }, {} as never);
  assert.equal(byBytes.stats().bytes, oneStepBytes + 5);
  await assert.rejects(mB.append!({ game: "b", expected: 0, step: s1 }, {} as never), { code: "save_too_large" });
  byBytes.clear();
  assert.deepEqual(byBytes.stats(), { games: 0, steps: 0, bytes: 0 });
  assert.equal(byBytes.has("a"), false);
});

test("kernel.create propagates step-0 rejection, recovers post-commit drops, and sqlite close() is idempotent", async (t) => {
  const limited = createMemoryStorage({ maxGames: 1 });
  const k1 = createKernel({ plugins: [limited.plugin, echo] });
  await k1.create({ id: "g1", main: "test.echo", plugins: ["test.echo"], origin: { world: "w" } });
  await assert.rejects(k1.create({ id: "g2", main: "test.echo", plugins: ["test.echo"], origin: { world: "w" } }), { code: "save_too_large" });

  const capped = createMemoryStorage({ maxStepsPerGame: 2 });
  const game = await createKernel({ plugins: [capped.plugin, echo] }).create({ id: "g", main: echo.id, plugins: [echo.id] });
  await game.resume();
  const events: string[] = [];
  game.subscribe((event) => events.push(event.type === "event" ? event.kind : event.type));
  const result = await game.call("main@1/respond", { text: "too long" });
  assert.equal(!result.ok && result.error.code, "save_too_large");
  assert.deepEqual(events, ["step_aborted"]);

  const base = createMemoryStorage();
  const m = base.plugin.provides.get(storage.name)!.methods;
  let failedOnce = false;
  const flaky = definePlugin({ id: "test.storage-flaky", scope: "host" }).provide(storage, {
    head: (i, c) => m.head!(i, c) as Promise<{ length: number; generation: string | null } | null>,
    read: (i, c) => m.read!(i, c) as Promise<{ steps: Step[]; generation: string | null }>,
    list: (i, c) => m.list!(i, c) as Promise<{ game: string; time: string; origin: never; title?: string }[]>,
    rename: (i, c) => m.rename!(i, c) as Promise<null>,
    remove: (i, c) => m.remove!(i, c) as Promise<null>,
    async append(i, c) {
      await m.append!(i, c);
      if (!failedOnce) { failedOnce = true; throw new Error("connection lost after commit"); }
      return null;
    },
  });
  const created = await createKernel({ plugins: [flaky, echo] }).create({ id: "g-flaky", main: "test.echo", plugins: ["test.echo"], origin: { world: "w" } });
  assert.equal(created.steps().length, 1);
  assert.equal((await created.call("main@1/respond", { text: "ok" })).ok, true);

  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-sqlite-close-"));
  clean.dir(dir);
  const dbPath = join(dir, "games.db");
  const store = storageSqlite(dbPath);
  const ks = createKernel({ plugins: [store, echo] });
  await ks.create({ id: "g1", main: "test.echo", plugins: ["test.echo"], origin: { world: "w" } });
  await ks.rename("g1", "Saved title");
  // Atomic remove: if deleting the title row fails, steps stay rolled back intact.
  const raw = new DatabaseSync(dbPath);
  raw.exec("CREATE TRIGGER fail_title_delete BEFORE DELETE ON titles BEGIN SELECT RAISE(ABORT, 'title boom'); END;");
  await assert.rejects(ks.remove("g1"), /title boom/);
  assert.deepEqual((await ks.list()).map((g) => ({ game: g.game, title: g.title })), [{ game: "g1", title: "Saved title" }]);
  assert.equal((await ks.save("g1")).length, 1);
  raw.exec("DROP TRIGGER fail_title_delete;");
  raw.close();
  await ks.remove("g1");
  assert.deepEqual(await ks.list(), []);
  await store.close();
  await store.close();
});
