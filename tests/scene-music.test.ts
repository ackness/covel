import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { defineContract, definePlugin, every, fail, type Game, type Json } from "#kernel";
import type { AgentQuestion } from "#contracts/agent";
import { changes } from "#contracts/changes";
import { scene, type SceneState } from "#contracts/scene";
import { signals, watch, watchSignalSchema, type WatchRecord } from "#contracts/watch";
import { createPluginHarness, type Call } from "./plugin-harness.ts";

const sceneSettings: Record<string, Json> = {
  places: [
    {
      id: "classroom", name: "Class 2-B", aliases: ["Homeroom"], about: "Overlooking the harbour.",
      image: "campus/class-default.webp",
      images: [{ id: "day", image: "campus/class-day.webp" }, { id: "night", image: "campus/class-night.webp" }],
      mood: "calm",
    },
    {
      id: "library", name: "Library", image: "campus/library-day.webp",
      images: [
        { id: "morning", image: "campus/library-morning.webp" },
        { id: "evening", image: "campus/library-evening.webp" },
        { id: "night", image: "campus/library-night.webp" },
      ],
      mood: "quiet",
    },
  ],
  cast: [
    { id: "mio", name: "Kamishiro Mio", aliases: ["Mio"], about: "Class representative", image: "campus/mio.webp", expressions: [{ id: "thoughtful", name: "Thoughtful", image: "campus/mio-thoughtful.webp" }] },
    { id: "rin", name: "Asakura Rin", aliases: ["Rin"], about: "Newspaper reporter", image: "campus/rin.webp", expressions: [{ id: "serious", name: "Serious", image: "campus/rin-serious.webp" }] },
  ],
  start: { place: "classroom", present: ["mio"] },
};

async function currentScene(game: Game): Promise<SceneState> {
  const res = await game.call("scene@1/current", null);
  assert.ok(res.ok, JSON.stringify(res));
  return res.value as SceneState;
}

test("absence belongs to an active watch and excludes only that character at the named places", async () => {
  const h = await createPluginHarness({
    "official.scene": sceneSettings,
    "official.watch": { autoReview: false },
  }, { plugins: ["official.narrator", "official.bookkeeper", "official.scene", "official.time", "official.watch"] });
  const present = async (g = h.game) => (await currentScene(g)).present.map(p => p.id);
  const enter = { name: "scene@1/cast", input: { enter: ["Mio"] } };
  await h.turn("Read notice", "Mio takes leave.", { name: "watch@1/publish", input: {
    id: "leave", target: "mio", state: "Home on leave", absentFrom: ["classroom"], expiresAt: { elapsed: 3 },
  } });
  assert.deepEqual(await present(), []);
  assert.ok((await h.game.call("scene@1/move", { place: "library", present: ["mio"] })).ok);
  assert.deepEqual(await present(), ["mio"]);
  assert.ok((await h.game.call("scene@1/move", { place: "Homeroom", present: ["Mio", "rin"] })).ok);
  assert.deepEqual(await present(), ["rin"]);
  await h.turn("Look", "Rin waves.", enter);
  assert.ok(h.asked.some(r => r.last.includes("[refused]")));
  assert.deepEqual(await present(), ["rin"]);
  const save = await h.roundTrip();
  await h.turn("Wait", "The leave has ended.");
  assert.deepEqual(await present(), ["rin"], "expiry does not force the absent person back");
  await h.turn("Knock", "Mio arrives.", enter);
  assert.deepEqual(await present(), ["rin", "mio"]);
  assert.deepEqual(await present(save), ["rin"]);
});

test("initial and overlapping absences use exact cast ids and never force a return on early release", async () => {
  const h = await createPluginHarness({
    "official.scene": {
      ...sceneSettings, cast: [{ id: "mio", name: "Mio" }, { id: "other", name: "Mio" }],
      start: { place: "classroom", present: ["mio", "other"] },
    },
    "official.watch": { autoReview: false, initial: [
      { id: "leave", target: "mio", state: "On leave", absentFrom: ["classroom"], expiresAt: { turn: 8 } },
      { id: "ban", target: "mio", state: "Suspended", absentFrom: ["classroom"] },
    ] },
  }, { plugins: ["official.narrator", "official.bookkeeper", "official.scene", "official.watch"] });
  const present = async () => (await currentScene(h.game)).present.map(p => p.id);
  const enter = { name: "scene@1/cast", input: { enter: ["mio"] } };
  assert.deepEqual(await present(), ["other"]);
  await h.turn("End leave", "Mio's leave ends.", { name: "watch@1/resolve", input: { id: "leave" } }, enter);
  assert.deepEqual(await present(), ["other"], "the separate suspension still applies");
  await h.turn("Appeal", "Mio can attend class again.", {
    name: "watch@1/publish", input: { id: "ban", target: "mio", state: "On probation", absentFrom: [] },
  });
  assert.deepEqual(await present(), ["other"]);
  await h.turn("Welcome Mio", "Mio returns.", enter);
  assert.deepEqual(await present(), ["other", "mio"]);
});

test("a character can enter after a time skip ends leave in the same passage", async () => {
  const h = await createPluginHarness({
    "official.scene": sceneSettings,
    "official.watch": { initial: [{ target: "mio", state: "Away", absentFrom: ["classroom"], expiresAt: { elapsed: 1 } }] },
  }, { plugins: ["official.narrator", "official.bookkeeper", "official.scene", "official.watch", "official.time"] });
  assert.deepEqual((await currentScene(h.game)).present, []);
  await h.turn("Wait", "Mio returns to class.", { name: "time@1/skip", input: { parts: 1 } }, { name: "scene@1/cast", input: { enter: ["mio"] } });
  assert.deepEqual((await currentScene(h.game)).present.map(p => p.id), ["mio"]);
});

test("a mid-game absence followed by rests cannot silently restore the old cast (including upgraded saves)", async () => {
  for (const [elapsed, rests, upgraded] of [[1, ["long"], false], [2, ["short", "long"], false], [1, ["long"], true]] as const) {
    const h = await createPluginHarness({
      "official.scene": sceneSettings,
      "official.sheet": { values: [{ id: "hp", name: "HP", start: 5, min: 0, max: 10, health: true, rule: "Health" }] },
      "official.combat-dnd": { shortRestParts: 1 },
    }, { plugins: ["official.narrator", "official.scene", "official.sheet", "official.time", "official.watch", "official.combat-dnd"] });
    let target = h.game;
    if (upgraded) {
      // Simulate a pre-upgrade save with zero official.watch state changes (seededCount=0, no extra flag).
      const saved = structuredClone(await h.kernel.save("g"));
      for (const step of saved) step.changes = step.changes.filter((c) => c.plugin !== "official.watch");
      target = await h.makeKernel().restore("upgraded", saved);
    }
    const absence = { id: "leave", target: "mio", state: "At home", absentFrom: ["classroom"], expiresAt: { elapsed } };
    assert.ok((await target.call("kernel@1/change", { add: { "official.watch": { initial: [absence] } } })).ok);
    assert.deepEqual((await currentScene(target)).present, []);
    for (const kind of rests) assert.ok((await target.call("encounter@1/rest", { kind })).ok);
    assert.deepEqual((await currentScene(target)).present, []);
    const list = await target.call("watch@1/list", {});
    assert.ok(list.ok);
    assert.deepEqual(list.value, []);
  }
});

test("signals@1/changed only removes a present cast member on published or updated absences", async () => {
  const emit = defineContract("test-signal-emit@1", {
    scope: "host",
    methods: { send: { input: watchSignalSchema, output: z.null(), effect: "write", callers: ["player"] } },
  });
  const emitter = definePlugin({ id: "test.signal-emitter", scope: "host", uses: { listeners: every(signals) } }).provide(emit, {
    async send(ev, ctx) { for (const l of ctx.use.listeners) await l.changed(ev); return null; },
  });
  const h = await createPluginHarness({ "official.scene": sceneSettings }, {
    plugins: ["official.narrator", "official.scene"], extraPlugins: [emitter],
  });
  const record = { id: "leave", target: "mio", state: "Away", absentFrom: ["classroom"], since: 1 };
  const present = async () => (await currentScene(h.game)).present.map(p => p.id);
  assert.deepEqual(await present(), ["mio"]);
  for (const kind of ["expired", "cleared", "completed"] as const) {
    assert.ok((await h.game.call("test-signal-emit@1/send", { kind, record })).ok);
    assert.deepEqual(await present(), ["mio"], `${kind} must not evict a present cast member`);
  }
  assert.ok((await h.game.call("test-signal-emit@1/send", { kind: "published", record })).ok);
  assert.deepEqual(await present(), []);
  assert.ok((await h.game.call("scene@1/move", { place: "classroom", present: ["mio"] })).ok);
  assert.deepEqual(await present(), ["mio"]);
  assert.ok((await h.game.call("test-signal-emit@1/send", { kind: "updated", record })).ok);
  assert.deepEqual(await present(), []);
});

test("scene tracks time-of-day backdrops, view@1 card order, bilingual parts, custom rules, and no-clock fallback", async () => {
  const h = await createPluginHarness(
    { "official.narrator": { world: "Spring term." }, "official.scene": sceneSettings, "official.plot": { points: [] } },
    { plugins: ["official.narrator", "official.bookkeeper", "official.time", "official.scene", "official.plot"] },
  );

  let state = await currentScene(h.game);
  assert.equal(state.place, "classroom");
  assert.equal(state.timeOfDay, "Morning");
  assert.equal(state.backdrop, "campus/class-day.webp");
  assert.deepEqual(state.present, [{ id: "mio", name: "Kamishiro Mio", aliases: ["Mio"], image: "campus/mio.webp" }]);

  // view@1 emits place: "scene" with backdrop card first and cast portraits after; zh localizes row labels.
  const sceneViews = (await h.viewsOf(h.game, "en", "scene")).map((v) => v.block);
  assert.equal(sceneViews.length, 2);
  assert.equal(sceneViews[0]!.type === "card" && sceneViews[0]!.image, "campus/class-day.webp");
  assert.equal(sceneViews[1]!.type === "card" && sceneViews[1]!.title, "Kamishiro Mio");
  const zhCard = (await h.viewsOf(h.game, "zh", "scene"))[0]!.block;
  assert.ok(zhCard.type === "card" && zhCard.rows[0]?.name === "\u65f6\u6bb5" && zhCard.rows[1]?.name === "\u6c1b\u56f4");

  // Morning -> Afternoon (day) -> Evening (night fallback); move to library -> exact evening -> night.
  await h.turn("Chat in class");
  assert.equal((await currentScene(h.game)).backdrop, "campus/class-day.webp");
  await h.turn("Stay past dusk");
  assert.equal((await currentScene(h.game)).backdrop, "campus/class-night.webp");
  assert.ok((await h.game.call("scene@1/move", { place: "library" })).ok);
  state = await currentScene(h.game);
  assert.equal(state.backdrop, "campus/library-evening.webp");
  assert.deepEqual(state.present, []);
  await h.turn("Read late");
  assert.equal((await currentScene(h.game)).backdrop, "campus/library-night.webp");

  // Chinese default clock parts match canonical backdrops automatically.
  const zh = await createPluginHarness(
    { "official.narrator": { world: "Spring." }, "official.scene": sceneSettings },
    { language: "zh-CN", plugins: ["official.narrator", "official.time", "official.scene"] },
  );
  assert.equal((await currentScene(zh.game)).backdrop, "campus/class-day.webp");
  for (let i = 0; i < 3; i++) await zh.turn("\u7ee7\u7eed");
  assert.equal((await currentScene(zh.game)).timeOfDay, "\u6df1\u591c");
  assert.equal((await currentScene(zh.game)).backdrop, "campus/class-night.webp");

  // Custom time rules + fallback timeOfDay without official.time.
  const custom = await createPluginHarness(
    {
      "official.time": { clock: { parts: ["Homeroom", "After closing"] } },
      "official.scene": { ...sceneSettings, times: [{ id: "day", match: ["Homeroom"] }, { id: "night", match: ["After closing"] }] },
    },
    { plugins: ["official.narrator", "official.time", "official.scene"] },
  );
  assert.equal((await currentScene(custom.game)).backdrop, "campus/class-day.webp");
  await custom.turn("Wait until closing");
  assert.equal((await currentScene(custom.game)).backdrop, "campus/class-night.webp");

  const noClock = await createPluginHarness(
    { "official.scene": { ...sceneSettings, start: { place: "library", present: [], timeOfDay: "morning" } } },
    { plugins: ["official.narrator", "official.scene"] },
  );
  assert.equal((await currentScene(noClock.game)).backdrop, "campus/library-morning.webp");
  assert.ok((await noClock.game.call("scene@1/move", { place: "library", timeOfDay: "night" })).ok);
  assert.equal((await currentScene(noClock.game)).backdrop, "campus/library-night.webp");
});

test("scene updates cast/expressions/mood via bookkeeper, triggers plot, prefers exact ids, validates settings, and survives undo/branch/restore", async () => {
  const h = await createPluginHarness(
    {
      "official.scene": sceneSettings,
      "official.plot": { points: [{ id: "secret-meeting", quest: "After school", goal: "Meet in tense library", if: { place: ["library"], mood: ["tense"] }, tell: "A folded note rests on the table." }] },
    },
    { plugins: ["official.narrator", "official.bookkeeper", "official.time", "official.scene", "official.plot"] },
  );

  const t1 = await h.turn("Look around");
  assert.match(t1.judge, /classroom \(Class 2-B; Homeroom\)/);
  const t2 = await h.turn(
    "Walk to library", "You enter.",
    { name: "scene@1/move", input: { place: "Library", present: ["Mio", "Rin"] } },
    { name: "scene@1/cast", input: { expressions: { mio: "Thoughtful", rin: "serious" }, mood: "tense" } },
  );
  let state = await currentScene(h.game);
  assert.equal(state.place, "library");
  assert.equal(state.mood, "tense");
  assert.deepEqual(state.present.map((p) => p.image), ["campus/mio-thoughtful.webp", "campus/rin-serious.webp"]);
  assert.ok(h.game.steps().some((s) => s.shows.some((sh) => sh.plugin === "official.plot")));

  const t3 = await h.turn("Mio leaves", "Mio steps out.", { name: "scene@1/cast", input: { leave: ["mio"], expressions: { rin: "" }, mood: "" } });
  assert.deepEqual(t3.narrateMessages.slice(0, t2.narrateMessages.length), t2.narrateMessages);
  state = await currentScene(h.game);
  assert.equal(state.mood, null);
  assert.deepEqual(state.present, [{ id: "rin", name: "Asakura Rin", aliases: ["Rin"], image: "campus/rin.webp" }]);

  // Exact id beats earlier alias/name.
  const exact = await createPluginHarness(
    {
      "official.scene": {
        places: [{ id: "old-pier", name: "Old Pier", aliases: ["port"] }, { id: "port", name: "Main Port" }],
        cast: [{ id: "maya", name: "Maya", aliases: ["May"] }, { id: "may", name: "May Lin" }],
        start: { place: "old-pier", present: [] },
      },
    },
    { plugins: ["official.narrator", "official.bookkeeper", "official.scene"] },
  );
  await exact.turn("Head to port", "Arrived.", { name: "scene@1/move", input: { place: "port", present: ["may"] } }, { name: "scene@1/cast", input: { enter: ["May"], leave: [], expressions: {} } });
  const exViews = (await exact.viewsOf(exact.game, "en", "scene")).map((v) => v.block);
  assert.equal(exViews.length, 2);
  assert.equal(exViews[0]!.type === "card" && exViews[0]!.title, "Main Port");
  assert.equal(exViews[1]!.type === "card" && exViews[1]!.title, "May Lin");

  // Invalid settings, bad moves/cast calls roll back cleanly; runtime add, undo/goto/restore/plugin-off/quiet work.
  for (const [badScene, re] of [
    [{ ...sceneSettings, start: { place: "missing", present: [] } }, /start\.place/],
    [{ ...sceneSettings, start: { place: "classroom", present: ["ghost"] } }, /start\.present/],
    [{ places: [{ id: "a", name: "A", images: [{ id: "day", image: "x.webp" }, { id: "DAY", image: "y.webp" }] }] }, /unique ids/],
  ] as [Record<string, Json>, RegExp][]) {
    await assert.rejects(createPluginHarness({ "official.scene": badScene }, { plugins: ["official.narrator", "official.scene"] }), { code: "invalid_input", message: re });
  }

  const inv = await createPluginHarness({ "official.scene": sceneSettings }, { plugins: ["official.narrator", "official.bookkeeper", "official.scene"] });
  const beforeSteps = inv.game.steps().length;
  assert.equal((await inv.game.call("scene@1/move", { place: "nowhere" })).ok, false);
  assert.equal((await inv.game.call("scene@1/move", { place: "library", present: ["ghost"] })).ok, false);
  assert.equal(inv.game.steps().length, beforeSteps);
  const badCalls: Call[] = [
    { name: "scene@1/cast", input: { enter: ["rin"], expressions: { rin: "nonexistent" } } },
    { name: "scene@1/cast", input: { expressions: { rin: "serious" } } },
    { name: "scene@1/cast", input: { enter: ["ghost"] } },
  ];
  await inv.turn("Talk to nobody", "Silence.", ...badCalls);
  assert.deepEqual((await currentScene(inv.game)).present.map((p) => p.id), ["mio"]);

  const startSeq = inv.game.steps().at(-1)!.seq;
  assert.ok((await inv.game.call("kernel@1/change", { add: { "official.scene": { places: [{ id: "rooftop", name: "Rooftop", image: "campus/roof.webp" }], cast: [{ id: "kaho", name: "Shiina Kaho", image: "campus/kaho.webp" }] } } })).ok);
  assert.ok((await inv.game.call("scene@1/move", { place: "rooftop", mood: "warm", present: ["kaho"] })).ok);
  const roofSeq = inv.game.steps().at(-1)!.seq;
  assert.equal((await currentScene(await inv.roundTrip("sc-copy"))).backdrop, "campus/roof.webp");
  assert.ok((await inv.game.call("kernel@1/undo", null)).ok);
  assert.equal((await currentScene(inv.game)).place, "classroom");
  assert.ok((await inv.game.call("kernel@1/goto", { step: roofSeq })).ok);
  assert.equal((await currentScene(inv.game)).place, "rooftop");
  assert.ok((await inv.game.call("kernel@1/goto", { step: startSeq })).ok);
  assert.ok((await inv.game.call("kernel@1/change", { on: ["official.combat"] })).ok);
  await inv.turn("Ambush", "Guard attacks!", { name: "combat@1/start", input: { enemy: "Guard", hp: 5, attack: 1 } });
  const lockedMove = await inv.game.call("scene@1/move", { place: "library" });
  assert.equal(!lockedMove.ok && lockedMove.error.code, "not_allowed");
  assert.ok((await inv.game.call("kernel@1/undo", null)).ok);
  assert.ok((await inv.game.call("kernel@1/change", { off: ["official.scene"] })).ok);
  assert.equal((await inv.viewsOf(inv.game, "en", "scene")).length, 0);

  const quiet = await createPluginHarness({ "official.scene": {} }, { plugins: ["official.narrator", "official.scene"] });
  assert.deepEqual(await quiet.game.views(), []);

  // Reentrant scene moves deliver changes@1 in FIFO order (A->B before B->C) and rolled-back child moves stay silent.
  const placeA: string[] = [], placeB: string[] = [];
  const subMoveFail = defineContract("scene-fail@1", { methods: { run: { input: z.null(), output: z.null(), effect: "write" } } });
  const failMove = definePlugin({ id: "test.scene-fail", uses: { scene } }).provide(subMoveFail, {
    async run(_, ctx) { await ctx.use.scene.move({ place: "rooftop" }); throw fail("conflict", "rollback move"); },
  });
  const s1 = definePlugin({ id: "test.scene-l1", uses: { scene, bad: subMoveFail } }).provide(changes, {
    async changed(ev, ctx) {
      if (ev.id === "place") placeA.push(`${ev.before}->${ev.now}`);
      if (ev.id === "place" && ev.before === "classroom" && ev.now === "library") {
        try { await ctx.use.bad.run(null); } catch {}
        await ctx.use.scene.move({ place: "rooftop" });
      }
      return null;
    },
  });
  const s2 = definePlugin({ id: "test.scene-l2" }).provide(changes, {
    async changed(ev) { if (ev.id === "place") placeB.push(`${ev.before}->${ev.now}`); return null; },
  });
  const reScene = await createPluginHarness(
    { "official.scene": { ...sceneSettings, places: [...(sceneSettings.places as Json[]), { id: "rooftop", name: "Rooftop" }] } },
    { plugins: ["official.narrator", "official.scene", "test.scene-fail", "test.scene-l1", "test.scene-l2"], extraPlugins: [failMove, s1, s2] },
  );
  placeA.length = 0;
  placeB.length = 0;
  assert.ok((await reScene.game.call("scene@1/move", { place: "library" })).ok);
  assert.deepEqual(placeA, ["classroom->library", "library->rooftop"]);
  assert.deepEqual(placeB, ["classroom->library", "library->rooftop"]);
  assert.equal((await currentScene(reScene.game)).place, "rooftop");
});

test("music selects most specific track across scene and time, validates assets, and survives undo/branch/restore/disable", async () => {
  const h = await createPluginHarness(
    {
      "official.time": { clock: { parts: ["Morning", "Night"], start: 0 } },
      "official.scene": { places: [{ id: "harbor", name: "Mist Harbor", mood: "calm" }, { id: "tavern", name: "Crooked Antler", mood: "warm" }], start: { place: "harbor" } },
      "official.music": {
        tracks: [
          { id: "fallback", asset: "port/default.ogg" },
          { id: "night-only", time: "Night", asset: "port/night.ogg" },
          { id: "tense-only", mood: "tense", asset: "port/tense.ogg" },
          { id: "harbor-any", place: "harbor", asset: "port/harbor.ogg" },
          { id: "harbor-tense", place: "harbor", mood: "tense", asset: "port/harbor-tense.ogg" },
          { id: "harbor-tense-night", place: "harbor", mood: "tense", time: "Night", asset: "port/storm.ogg" },
          { id: "tavern-warm", place: "Crooked Antler", mood: "warm", asset: "asset-abcd1234" },
        ],
      },
    },
    { plugins: ["official.narrator", "official.scene", "official.time", "official.music"] },
  );
  const soundOf = async (g = h.game) => (await g.views()).find((v) => v.plugin === "official.music" && v.block.type === "sound")?.block;

  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/harbor.ogg", loop: true });
  assert.ok((await h.game.call("scene@1/move", { place: "harbor", mood: "tense" })).ok);
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/harbor-tense.ogg", loop: true });
  await h.turn("Watch the tide.");
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/storm.ogg", loop: true });
  assert.ok((await h.game.call("scene@1/move", { place: "tavern" })).ok);
  const atTavern = h.game.steps().at(-1)!.seq;
  assert.deepEqual(await soundOf(), { type: "sound", asset: "asset-abcd1234", loop: true });

  // Undo, branch, restore, mid-game add, and plugin off.
  assert.deepEqual(await soundOf(await h.roundTrip("bgm-copy")), { type: "sound", asset: "asset-abcd1234", loop: true });
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/storm.ogg", loop: true });
  assert.ok((await h.game.call("kernel@1/goto", { step: atTavern })).ok);
  assert.ok((await h.game.call("kernel@1/change", { add: { "official.music": { tracks: [{ id: "tav-night", place: "tavern", mood: "warm", time: "Night", asset: "port/tav-night.ogg" }] } } })).ok);
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/tav-night.ogg", loop: true });
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.deepEqual(await soundOf(), { type: "sound", asset: "asset-abcd1234", loop: true });
  assert.ok((await h.game.call("kernel@1/change", { off: ["official.music"] })).ok);
  assert.equal(await soundOf(), undefined);

  // Fallback to values@1 without official.scene; reject unsafe assets.
  const noScene = await createPluginHarness(
    { "official.time": { clock: { parts: ["Dawn", "Dusk"], start: 0 } }, "official.music": { tracks: [{ time: "Dusk", asset: "demo/dusk.wav" }] } },
    { plugins: ["official.narrator", "official.time", "official.music"] },
  );
  assert.equal((await noScene.game.views()).find((v) => v.block.type === "sound"), undefined);
  await noScene.turn("Wait till evening.");
  assert.deepEqual((await noScene.game.views()).find((v) => v.block.type === "sound")?.block, { type: "sound", asset: "demo/dusk.wav", loop: true });

  for (const bad of ["https://evil.example/a.mp3", "../secret.wav", "port/script.js", "port/a/b.ogg"]) {
    await assert.rejects(
      createPluginHarness({ "official.music": { tracks: [{ asset: bad }] } }, { plugins: ["official.narrator", "official.music"] }),
      { code: "invalid_input" },
    );
  }
  await assert.rejects(
    createPluginHarness({ "official.music": { tracks: [{ asset: "port/a.ogg" }, { id: "track-1", asset: "port/b.ogg" }] } }, { plugins: ["official.narrator", "official.music"] }),
    { code: "invalid_input", message: /duplicate track id/ },
  );
  const unnamed = await createPluginHarness({ "official.scene": { places: [{ id: "a", name: "A" }, { id: "b", name: "B" }], start: { place: "a" } }, "official.music": { tracks: [{ place: "a", asset: "port/a.ogg" }, { place: "b", asset: "port/b.ogg" }] } }, { plugins: ["official.narrator", "official.scene", "official.music"] });
  assert.ok((await unnamed.game.call("music@1/register", { id: "track-1", asset: "asset-11223344", play: true })).ok);
  assert.deepEqual((await unnamed.game.views()).find((v) => v.block.type === "sound")?.block, { type: "sound", asset: "asset-11223344", loop: true });
  // Player-registered looping track stays pinned across scene@1/move until music@1/auto.
  assert.ok((await unnamed.game.call("scene@1/move", { place: "b" })).ok);
  assert.deepEqual((await unnamed.game.views()).find((v) => v.block.type === "sound")?.block, { type: "sound", asset: "asset-11223344", loop: true });
  assert.ok((await unnamed.game.call("music@1/auto", null)).ok);
  assert.deepEqual((await unnamed.game.views()).find((v) => v.block.type === "sound")?.block, { type: "sound", asset: "port/b.ogg", loop: true });
});

test("music@1 supports agent/player manual switch, semantic tags, one-shot cues, silence, auto return, and exposes no volume tool", async () => {
  const h = await createPluginHarness(
    {
      "official.scene": { places: [{ id: "harbor", name: "Mist Harbor", mood: "calm" }], start: { place: "harbor" } },
      "official.music": {
        tracks: [
          { id: "harbor-calm", title: "Harbor Fog", place: "harbor", tags: ["ambient", "calm"], asset: "port/harbor.ogg", loop: true },
          { id: "storm-surge", title: "Storm Surge", tags: ["danger", "tense"], asset: "port/storm.ogg", loop: true },
          { id: "fog-bell", title: "Fog Bell", tags: ["alert", "bell"], asset: "port/bell.wav", loop: false },
        ],
      },
    },
    { plugins: ["official.narrator", "official.bookkeeper", "official.scene", "official.music"] },
  );
  const soundOf = async () => (await h.game.views()).find((v) => v.plugin === "official.music" && v.block.type === "sound")?.block;
  const curMusic = async () => {
    const res = await h.game.call("music@1/current", null);
    assert.ok(res.ok, JSON.stringify(res));
    return res.value as { mode: string; track: string | null; asset: string | null; tracks: { id: string; tags: string[] }[] };
  };

  // Bookkeeper sees track list/tags in check facts, gets play/auto/silence tools, and NEVER any volume tool.
  const t1 = await h.turn("A distant bell tolls.", "Fog rolls in.", { name: "music@1/play", input: { tag: "danger" } });
  assert.match(t1.judge, /\[Music\] mode=auto playing=harbor-calm/);
  assert.match(t1.judge, /storm-surge \(Storm Surge; tags=danger,tense\)/);
  assert.equal((await curMusic()).mode, "manual");
  assert.equal((await curMusic()).track, "storm-surge");
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/storm.ogg", loop: true });

  // One-shot cue plays via step show without overwriting the looping BGM override.
  assert.ok((await h.game.call("music@1/play", { tag: "bell" })).ok);
  const cueStep = h.game.steps().at(-1)!;
  assert.ok(cueStep.shows.some((s) => s.block.type === "sound" && s.block.asset === "port/bell.wav" && s.block.loop === false));
  assert.equal((await curMusic()).track, "storm-surge");

  // Silence stops looping BGM cleanly; auto restores scene matching; unknown track/tag fails cleanly.
  assert.ok((await h.game.call("music@1/silence", null)).ok);
  assert.equal((await curMusic()).mode, "muted");
  assert.equal(await soundOf(), undefined);
  assert.ok((await h.game.call("music@1/auto", null)).ok);
  assert.equal((await curMusic()).mode, "auto");
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/harbor.ogg", loop: true });
  assert.equal((await h.game.call("music@1/play", { track: "missing-track" })).ok, false);
  assert.equal((await h.game.call("music@1/play", { tag: "nonexistent-tag" })).ok, false);

  // Undo restores previous music mode.
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.equal((await curMusic()).mode, "muted");
  assert.equal(await soundOf(), undefined);

  // Runtime plugin registration (e.g. live audio generator with pending/ready asset-...) + undo survival.
  assert.ok((await h.game.call("music@1/register", { id: "live-theme", title: "Live Storm", asset: "asset-deadbeef", tags: ["live", "storm"], loop: true, play: true })).ok);
  assert.equal((await curMusic()).track, "live-theme");
  assert.deepEqual(await soundOf(), { type: "sound", asset: "asset-deadbeef", loop: true });
  assert.equal((await h.game.call("music@1/register", { id: "bad", asset: "https://evil.example/x.mp3" })).ok, false);
  assert.ok((await h.game.call("kernel@1/undo", null)).ok);
  assert.equal((await curMusic()).mode, "muted");

  // Player-pinned track via music@1/play stays locked across new turns even if bookkeeper tries music@1/auto or play.
  assert.ok((await h.game.call("music@1/play", { track: "storm-surge" })).ok);
  const pinnedTurn = await h.turn("The harbor grows calm again.", "Quiet waters.", { name: "music@1/auto", input: null });
  assert.doesNotMatch(pinnedTurn.judge, /\[Music\]/);
  assert.equal((await curMusic()).mode, "manual");
  assert.equal((await curMusic()).track, "storm-surge");
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/storm.ogg", loop: true });
  await h.turn("Keep sailing.", "Waves lap softly.", { name: "music@1/play", input: { track: "harbor-calm" } });
  assert.equal((await curMusic()).track, "storm-surge");
  assert.ok((await h.game.call("music@1/silence", null)).ok);
  await h.turn("A fog bell rings.", "Silence holds.", { name: "music@1/auto", input: null });
  assert.equal((await curMusic()).mode, "muted");
  assert.equal(await soundOf(), undefined);
  assert.ok((await h.game.call("music@1/auto", null)).ok);
  assert.equal((await curMusic()).mode, "auto");
  assert.deepEqual(await soundOf(), { type: "sound", asset: "port/harbor.ogg", loop: true });

  // Scene foreground layer + runtime scene@1/setMedia (backdrop, foreground, cast portrait/expression).
  assert.ok((await h.game.call("scene@1/setMedia", { place: "harbor", backdrop: "asset-bg112233", foreground: "asset-fg112233" })).ok);
  const s1 = await currentScene(h.game);
  assert.equal(s1.backdrop, "asset-bg112233");
  assert.equal(s1.foreground, "asset-fg112233");
  const placeBlock = (await h.viewsOf(h.game, "en", "scene"))[0]!.block;
  assert.ok(placeBlock.type === "card" && placeBlock.media?.kind === "image" && placeBlock.media.src === "asset-fg112233");
  assert.ok((await h.game.call("scene@1/setMedia", { place: "harbor", foreground: "" })).ok);
  assert.equal((await currentScene(h.game)).foreground, undefined);
  assert.equal((await h.game.call("scene@1/setMedia", { place: "harbor", backdrop: "https://evil.example/a.png" })).ok, false);
});

test("absentFrom return-turn verification unblocks cast.enter and move.present in the same turn while enforcing anti-hijack, overlap, autoReview, and managed guards", async () => {
  const parseQs = (prompt: string): AgentQuestion[] => {
    const m = /\[questions\]\n([\s\S]+)$/.exec(prompt);
    return m ? (JSON.parse(m[1]!) as AgentQuestion[]) : [];
  };
  const submit = (verdicts: Json[]) =>
    Promise.resolve({ text: "", toolCalls: [{ name: "submit_verdicts", input: { verdicts } }] });
  const listWatches = async (game: Game): Promise<WatchRecord[]> => {
    const res = await game.call("watch@1/list", {});
    assert.ok(res.ok);
    return res.value as WatchRecord[];
  };
  const probe = defineContract("scene-watch-probe@1", {
    scope: "host",
    methods: { publish: { input: watch.methods.publish.input, output: watch.methods.publish.output, effect: "write", callers: ["player"] } },
  });
  const probePlug = () =>
    definePlugin({ id: "test.scene-watch-probe", scope: "host", uses: { watches: every(watch) } }).provide(probe, {
      publish: (input, ctx) => ctx.use.watches[0]!.publish(input),
    });

  // 1. Positive: cast.enter and move.present both verify and clear absence in the same turn with 1 judge call total (no duplicate after@1 review).
  for (const mode of ["cast", "move"] as const) {
    let judgeCalls = 0;
    const h = await createPluginHarness(
      {
        "official.scene": { ...sceneSettings, start: { place: mode === "cast" ? "classroom" : "library", present: [] } },
        "official.watch": { initial: [{ id: "leave", target: "mio", state: "Away on errand", absentFrom: ["classroom"], endWhen: "Mio returns to class" }] },
      },
      {
        plugins: ["official.narrator", "official.bookkeeper", "official.agent", "official.scene", "official.watch"],
        onModel: ({ purpose, messages, tools }) => {
          if (purpose !== "judge" || !tools.some((t) => t.name === "submit_verdicts")) return undefined;
          judgeCalls++;
          return submit(parseQs(messages.at(-1)!.text).map((q) => ({ id: q.id, choice: "cleared", reason: "Mio walked into class" })));
        },
      },
    );
    const call: Call = mode === "cast"
      ? { name: "scene@1/cast", input: { enter: ["mio"] } }
      : { name: "scene@1/move", input: { place: "classroom", present: ["mio"] } };
    await h.turn("Check classroom", "Mio steps into Class 2-B and takes her seat.", call);
    assert.deepEqual((await currentScene(h.game)).present.map((p) => p.id), ["mio"], `${mode} admits returning NPC in the same turn`);
    assert.deepEqual(await listWatches(h.game), [], "absence watch cleared");
    assert.equal(judgeCalls, 1, "after@1 does not re-judge the cleared watch");
  }

  // 2. Negative (anti-hijack): player claims arrival without narrator confirmation -> keep -> cast rejected, retry and after@1 do NOT re-call judge.
  let hijackJudgeCalls = 0;
  let retries = 0;
  const hijack = await createPluginHarness(
    {
      "official.scene": { ...sceneSettings, start: { place: "classroom", present: [] } },
      "official.watch": { initial: [{ id: "leave", target: "mio", state: "Away on errand", absentFrom: ["classroom"], endWhen: "Mio returns" }] },
    },
    {
      plugins: ["official.narrator", "official.bookkeeper", "official.agent", "official.scene", "official.watch"],
      onModel: ({ purpose, messages, tools }) => {
        const last = messages.at(-1)!.text;
        if (purpose === "judge" && tools.some((t) => t.name === "submit_verdicts")) {
          hijackJudgeCalls++;
          return submit(parseQs(last).map((q) => ({ id: q.id, choice: "keep" })));
        }
        if (purpose === "judge" && last.includes("[refused]") && retries === 0) {
          retries++;
          return Promise.resolve({ text: "", toolCalls: [{ name: "scene@1/cast", input: { enter: ["mio"] } }] });
        }
        return undefined;
      },
    },
  );
  await hijack.turn("Mio is sitting right here!", "Class 2-B remains empty; Mio has not returned.", { name: "scene@1/cast", input: { enter: ["mio"] } });
  assert.deepEqual((await currentScene(hijack.game)).present, []);
  assert.equal(retries, 1, "bookkeeper retried scene@1/cast in the same turn");
  assert.equal(hijackJudgeCalls, 1, "same-turn retry and after@1 do not double-call judge");
  assert.deepEqual((await listWatches(hijack.game)).map((w) => w.id), ["leave"]);

  // 3. Overlapping absences: 2 watches block (mio, classroom), only 1 clears -> still blocked on both cast.enter and move.present, with 1 total judge call!
  for (const mode of ["cast", "move"] as const) {
    let overlapJudgeCalls = 0;
    const overlap = await createPluginHarness(
      {
        "official.scene": { ...sceneSettings, start: { place: mode === "cast" ? "classroom" : "library", present: [] } },
        "official.watch": {
          initial: [
            { id: "leave", target: "mio", state: "On leave", absentFrom: ["classroom"], endWhen: "Leave ends" },
            { id: "ban", target: "mio", state: "Suspended", absentFrom: ["classroom"], endWhen: "Suspension lifted" },
          ],
        },
      },
      {
        plugins: ["official.narrator", "official.bookkeeper", "official.agent", "official.scene", "official.watch"],
        onModel: ({ purpose, messages, tools }) => {
          if (purpose !== "judge" || !tools.some((t) => t.name === "submit_verdicts")) return undefined;
          overlapJudgeCalls++;
          return submit(parseQs(messages.at(-1)!.text).map((q): Json => (
            q.id === "leave" ? { id: q.id, choice: "cleared", reason: "Leave ended" } : { id: q.id, choice: "keep" }
          )));
        },
      },
    );
    const call: Call = mode === "cast"
      ? { name: "scene@1/cast", input: { enter: ["mio"] } }
      : { name: "scene@1/move", input: { place: "classroom", present: ["mio", "rin"] } };
    await overlap.turn("Check class", "Mio's leave ended, but her suspension still bars her from class.", call);
    assert.deepEqual((await currentScene(overlap.game)).present.map((p) => p.id), mode === "cast" ? [] : ["rin"]);
    assert.deepEqual((await listWatches(overlap.game)).map((w) => w.id), ["ban"], "cleared watch ends while remaining suspension stays active");
    assert.equal(overlapJudgeCalls, 1, `${mode}: cached clear verdict replays after rollback with 0 duplicate judge calls`);
  }

  // 4. autoReview: false or managed: true stays blocked with 0 judge calls.
  for (const kind of ["no-auto", "managed"] as const) {
    let calls = 0;
    const guard = await createPluginHarness(
      {
        "official.scene": { ...sceneSettings, start: { place: "classroom", present: [] } },
        "official.watch": kind === "no-auto"
          ? { autoReview: false, initial: [{ id: "leave", target: "mio", state: "Away", absentFrom: ["classroom"], endWhen: "Returns" }] }
          : {},
      },
      {
        plugins: ["official.narrator", "official.bookkeeper", "official.agent", "official.scene", "official.watch"],
        extraPlugins: [probePlug()],
        onModel: ({ purpose, messages, tools }) => {
          if (purpose !== "judge" || !tools.some((t) => t.name === "submit_verdicts")) return undefined;
          calls++;
          return submit(parseQs(messages.at(-1)!.text).map((q) => ({ id: q.id, choice: "cleared", reason: "cleared" })));
        },
      },
    );
    if (kind === "managed") {
      assert.ok((await guard.game.call("scene-watch-probe@1/publish", { id: "locked-out", target: "mio", state: "Detained", absentFrom: ["classroom"], managed: true })).ok);
    }
    await guard.turn("Wait", "Mio approaches the door.", { name: "scene@1/cast", input: { enter: ["mio"] } });
    assert.deepEqual((await currentScene(guard.game)).present, []);
    assert.equal(calls, 0, `${kind} stays blocked without calling judge`);
  }

  // 5. Static cast boundary rule appears in facts.check() when cast is non-empty, while empty cast still allows dynamic names.
  const staticCast = await createPluginHarness({ "official.scene": sceneSettings }, { plugins: ["official.narrator", "official.bookkeeper", "official.scene"] });
  const tStatic = await staticCast.turn("Look around");
  assert.match(tStatic.judge, /never pass dynamic lore NPCs or unlisted names/);

  const dynamicCast = await createPluginHarness(
    { "official.scene": { places: [{ id: "inn", name: "Inn" }], start: { place: "inn", present: [] } } },
    { plugins: ["official.narrator", "official.bookkeeper", "official.scene"] },
  );
  const tDyn = await dynamicCast.turn("Meet stranger", "A hooded courier walks in.", { name: "scene@1/cast", input: { enter: ["Hooded Courier"] } });
  assert.doesNotMatch(tDyn.judge, /never pass dynamic lore NPCs/);
  assert.deepEqual((await currentScene(dynamicCast.game)).present.map((p) => p.id), ["Hooded Courier"]);
});
