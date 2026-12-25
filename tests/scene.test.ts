import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, definePlugin, type Game, type Json } from "#kernel";
import { model } from "#contracts/model";
import type { SceneState } from "#contracts/scene";
import { checkPack } from "../cli/check.ts";
import { findPacks } from "../cli/packs.ts";
import { mistHarbourFolder } from "./fixtures.ts";
import { loadPlugins } from "../cli/plugins.ts";
import { loadWorld } from "../cli/program.ts";
import { modelDemo, type Request } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { ScreenEvent } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

const { plugins: gamePlugins, texts: officialTexts } = await loadPlugins();

const sceneSettings: Record<string, Json> = {
  places: [
    {
      id: "classroom",
      name: "Class 2-B",
      aliases: ["Homeroom"],
      about: "Overlooking the harbour.",
      image: "campus/class-default.webp",
      images: [
        { id: "day", image: "campus/class-day.webp" },
        { id: "night", image: "campus/class-night.webp" },
      ],
      mood: "calm",
    },
    {
      id: "library",
      name: "Library",
      image: "campus/library-day.webp",
      images: [
        { id: "morning", image: "campus/library-morning.webp" },
        { id: "evening", image: "campus/library-evening.webp" },
        { id: "night", image: "campus/library-night.webp" },
      ],
      mood: "quiet",
    },
  ],
  cast: [
    {
      id: "mio",
      name: "Kamishiro Mio",
      aliases: ["Mio"],
      about: "Class representative",
      image: "campus/mio.webp",
      expressions: [{ id: "thoughtful", name: "Thoughtful", image: "campus/mio-thoughtful.webp" }],
    },
    {
      id: "rin",
      name: "Asakura Rin",
      aliases: ["Rin"],
      about: "Newspaper reporter",
      image: "campus/rin.webp",
      expressions: [{ id: "serious", name: "Serious", image: "campus/rin-serious.webp" }],
    },
  ],
  start: { place: "classroom", present: ["mio"] },
};

type Call = { name: string; input: Json };

async function createSceneGame(
  t: TestContext,
  options: {
    language?: string;
    plugins?: string[];
    settings?: Record<string, Record<string, Json>>;
    judgeCalls?: Call[][];
  } = {},
) {
  const clean = cleanup(t);
  const dir = await mkdtemp(join(tmpdir(), "covel-scene-"));
  clean.dir(dir);
  const db = join(dir, "games.db");
  const requests: Request[] = [];
  const queue = [...(options.judgeCalls ?? [])];
  const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
    async text({ purpose, messages, tools, preview }, ctx) {
      requests.push(structuredClone({ purpose, messages, tools }));
      const usage = { input: 0, cached: 0, output: 0 };
      if (purpose === "judge") return { model: "test", text: "", toolCalls: queue.shift() ?? [], usage };
      if (purpose === "suggest") return { model: "test", text: "", toolCalls: [], usage };
      const text = `Story turn ${requests.filter((r) => r.purpose === "narrate").length}.`;
      if (preview) await ctx.preview(text);
      return { model: "test", text, toolCalls: [], usage };
    },
  });
  const makeKernel = () => {
    const store = storageSqlite(db);
    clean.add(() => store.close());
    return createKernel({
      plugins: [store, options.judgeCalls ? scripted : modelDemo((req) => requests.push(structuredClone(req))), ...gamePlugins],
      texts: officialTexts,
      random: () => 0.5,
    });
  };
  const plugins = options.plugins ?? ["official.narrator", "official.bookkeeper", "official.time", "official.scene", "official.plot"];
  const settings: Record<string, Record<string, Json>> = {
    "official.narrator": { world: "Spring term by the harbour." },
    "official.scene": sceneSettings,
    ...(plugins.includes("official.plot") ? { "official.plot": { points: [] } } : {}),
    ...options.settings,
  };
  const kernel = makeKernel();
  const game = await kernel.create({
    id: "g",
    main: "official.narrator",
    plugins,
    language: options.language ?? "en",
    settings,
  });
  await game.resume();
  return { dir, db, kernel, makeKernel, game, requests };
}

async function currentScene(game: Game): Promise<SceneState> {
  const res = await game.call("scene@1/current", null);
  assert.ok(res.ok, JSON.stringify(res));
  return res.value as SceneState;
}

test("scene tracks time-of-day backdrops with official.time, view@1 card order, and bilingual part matching", async (t) => {
  const { game } = await createSceneGame(t);

  // Start at Morning -> classroom uses day fallback backdrop, Mio present.
  let state = await currentScene(game);
  assert.equal(state.place, "classroom");
  assert.equal(state.placeName, "Class 2-B");
  assert.equal(state.timeOfDay, "Morning");
  assert.equal(state.mood, "calm");
  assert.equal(state.backdrop, "campus/class-day.webp");
  assert.deepEqual(state.present, [
    { id: "mio", name: "Kamishiro Mio", aliases: ["Mio"], image: "campus/mio.webp" },
  ]);

  // view@1 emits place: "scene" with first card = place/backdrop and further cards = present cast.
  const views = (await game.views()).filter((v) => v.place === "scene").map((v) => game.render(v, "en"));
  assert.deepEqual(views, [
    {
      type: "card",
      title: "Class 2-B",
      image: "campus/class-day.webp",
      text: "Overlooking the harbour.",
      rows: [
        { name: "Time", value: "Morning" },
        { name: "Mood", value: "calm" },
      ],
    },
    {
      type: "card",
      title: "Kamishiro Mio",
      image: "campus/mio.webp",
      text: "Class representative",
      rows: [],
    },
  ]);

  // Reader in Chinese gets localized row labels.
  const zhCard = game.render((await game.views()).find((v) => v.place === "scene")!, "zh");
  assert.equal(zhCard.type === "card" && zhCard.rows[0]?.name, "时段");
  assert.equal(zhCard.type === "card" && zhCard.rows[1]?.name, "氛围");

  // Advance two turns: Morning -> Afternoon (still day) -> Evening (night fallback for classroom).
  assert.ok((await game.call("main@1/respond", { text: "Chat in class" })).ok);
  assert.equal((await currentScene(game)).backdrop, "campus/class-day.webp");
  assert.ok((await game.call("main@1/respond", { text: "Stay past dusk" })).ok);
  state = await currentScene(game);
  assert.equal(state.timeOfDay, "Evening");
  assert.equal(state.backdrop, "campus/class-night.webp");

  // Move to library at Evening -> exact evening image, then Night -> exact night image.
  assert.ok((await game.call("scene@1/move", { place: "library" })).ok);
  state = await currentScene(game);
  assert.equal(state.place, "library");
  assert.equal(state.mood, "quiet");
  assert.equal(state.backdrop, "campus/library-evening.webp");
  assert.deepEqual(state.present, [], "moving to a new place without present clears old cast");
  assert.ok((await game.call("main@1/respond", { text: "Read late" })).ok);
  assert.equal((await currentScene(game)).backdrop, "campus/library-night.webp");

  // Chinese default clock parts match canonical backdrops automatically without custom rules.
  const zh = await createSceneGame(t, { language: "zh-CN" });
  assert.equal((await currentScene(zh.game)).backdrop, "campus/class-day.webp");
  for (let i = 0; i < 3; i++) assert.ok((await zh.game.call("main@1/respond", { text: "继续" })).ok);
  const zhNight = await currentScene(zh.game);
  assert.equal(zhNight.timeOfDay, "深夜");
  assert.equal(zhNight.backdrop, "campus/class-night.webp");
});

test("custom time rules map arbitrary clock periods to backdrops and fallback timeOfDay works without official.time", async (t) => {
  const custom = await createSceneGame(t, {
    settings: {
      "official.time": { clock: { parts: ["Homeroom", "After closing"] } },
      "official.scene": {
        ...sceneSettings,
        times: [
          { id: "day", match: ["Homeroom"] },
          { id: "night", match: ["After closing"] },
        ],
      },
    },
  });
  assert.equal((await currentScene(custom.game)).backdrop, "campus/class-day.webp");
  assert.ok((await custom.game.call("main@1/respond", { text: "Wait until closing" })).ok);
  assert.equal((await currentScene(custom.game)).backdrop, "campus/class-night.webp");

  // Without official.time, fallback start.timeOfDay and move.timeOfDay select backdrops cleanly.
  const noClock = await createSceneGame(t, {
    plugins: ["official.narrator", "official.scene"],
    settings: {
      "official.scene": {
        ...sceneSettings,
        start: { place: "library", present: [], timeOfDay: "morning" },
      },
    },
  });
  assert.equal((await currentScene(noClock.game)).backdrop, "campus/library-morning.webp");
  assert.ok((await noClock.game.call("scene@1/move", { place: "library", timeOfDay: "night" })).ok);
  assert.equal((await currentScene(noClock.game)).backdrop, "campus/library-night.webp");
});

test("bookkeeper moves scene, updates cast/expressions/mood, triggers plot via values@1/changes@1, and keeps narrator prefix cache-safe", async (t) => {
  const { game, requests } = await createSceneGame(t, {
    settings: {
      "official.plot": {
        points: [
          {
            id: "secret-meeting",
            quest: "After school",
            goal: "Meet in the tense library",
            if: { place: ["library"], mood: ["tense"] },
            tell: "A folded note rests on the second-floor table.",
          },
        ],
      },
    },
    judgeCalls: [
      [], // Opening passage
      [], // Turn 1: Look around
      [
        { name: "scene@1/move", input: { place: "Library", present: ["Mio", "Rin"] } },
        { name: "scene@1/cast", input: { expressions: { mio: "Thoughtful", rin: "serious" }, mood: "tense" } },
      ],
      [
        { name: "scene@1/cast", input: { leave: ["mio"], expressions: { rin: "" }, mood: "" } },
      ],
    ],
  });

  // Turn 1: bookkeeper receives fixed scene rules & current state separately.
  assert.ok((await game.call("main@1/respond", { text: "Look around" })).ok);
  const judgeReq = requests.find((r) => r.purpose === "judge");
  assert.ok(judgeReq);
  assert.match(JSON.stringify(judgeReq.messages), /classroom \(Class 2-B; Homeroom\)/);
  assert.match(JSON.stringify(judgeReq.messages), /mio \(Kamishiro Mio; thoughtful:Thoughtful\)/);

  // Turn 2: bookkeeper moves to Library with Mio + Rin, sets expressions & tense mood -> plot point fires in same step!
  assert.ok((await game.call("main@1/respond", { text: "Walk to the library with Mio and Rin" })).ok);
  let state = await currentScene(game);
  assert.equal(state.place, "library");
  assert.equal(state.mood, "tense");
  assert.deepEqual(state.present, [
    { id: "mio", name: "Kamishiro Mio", aliases: ["Mio"], image: "campus/mio-thoughtful.webp", expression: "thoughtful" },
    { id: "rin", name: "Asakura Rin", aliases: ["Rin"], image: "campus/rin-serious.webp", expression: "serious" },
  ]);
  const portraitCards = (await game.views()).filter((v) => v.place === "scene").slice(1).map((v) => game.render(v, "en"));
  assert.deepEqual(portraitCards[0], {
    type: "card",
    title: "Kamishiro Mio",
    image: "campus/mio-thoughtful.webp",
    text: "Class representative",
    rows: [{ name: "Expression", value: "Thoughtful" }],
  });
  assert.ok(
    game.steps().some((s) => s.shows.some((sh) => sh.plugin === "official.plot")),
    "plot point with if:{place,mood} triggers via values@1 and changes@1",
  );

  // Turn 3: Mio leaves, Rin resets expression to default portrait, mood clears.
  assert.ok((await game.call("main@1/respond", { text: "Mio steps out" })).ok);
  state = await currentScene(game);
  assert.equal(state.mood, null);
  assert.deepEqual(state.present, [
    { id: "rin", name: "Asakura Rin", aliases: ["Rin"], image: "campus/rin.webp" },
  ]);

  // Narrator prompt prefix stays strictly monotonic across turns (cache-safe!).
  const narrations = requests.filter((r) => r.purpose === "narrate");
  assert.ok(narrations.length >= 3);
  for (let i = 1; i < narrations.length; i++) {
    const prev = narrations[i - 1]!.messages;
    assert.deepEqual(narrations[i]!.messages.slice(0, prev.length), prev);
  }
  assert.match(JSON.stringify(narrations.at(-1)!.messages.at(-1)), /Library.*Kamishiro Mio \(Thoughtful\)/);
});

test("invalid settings, places, characters and expressions are rejected cleanly without partial state", async (t) => {
  const { kernel, game } = await createSceneGame(t, { plugins: ["official.narrator", "official.scene"] });

  // Bad settings rejected at creation (bad start + duplicate nested image/expression ids).
  const badCases: [string, Record<string, Json>, RegExp][] = [
    ["bad-place", { ...sceneSettings, start: { place: "missing", present: [] } }, /start\.place/],
    ["bad-cast", { ...sceneSettings, start: { place: "classroom", present: ["ghost"] } }, /start\.present/],
    [
      "dup-img",
      {
        places: [{ id: "a", name: "A", images: [{ id: "day", image: "x.webp" }, { id: "DAY", image: "y.webp" }] }],
      },
      /unique ids/,
    ],
  ];
  for (const [id, badScene, pattern] of badCases) {
    await assert.rejects(
      kernel.create({
        id,
        main: "official.narrator",
        plugins: ["official.narrator", "official.scene"],
        settings: { "official.scene": badScene },
      }),
      { code: "invalid_input", message: pattern },
    );
  }

  // Bad move rejected with no step stored.
  const stepsBefore = game.steps().length;
  const badPlace = await game.call("scene@1/move", { place: "nowhere" });
  assert.equal(!badPlace.ok && badPlace.error.code, "invalid_input");
  const badPresent = await game.call("scene@1/move", { place: "library", present: ["ghost"] });
  assert.equal(!badPresent.ok && badPresent.error.code, "invalid_input");
  assert.equal(game.steps().length, stepsBefore);
  assert.equal((await currentScene(game)).place, "classroom");

  // Bad cast calls from bookkeeper (absent character, unknown expression, unknown character) roll back without partial state.
  const invalidCast = await createSceneGame(t, {
    judgeCalls: [
      [], // Opening passage
      [
        { name: "scene@1/cast", input: { enter: ["rin"], expressions: { rin: "nonexistent" } } },
        { name: "scene@1/cast", input: { expressions: { rin: "serious" } } },
        { name: "scene@1/cast", input: { enter: ["ghost"] } },
      ],
    ],
  });
  assert.ok((await invalidCast.game.call("main@1/respond", { text: "Talk to nobody" })).ok);
  assert.ok(invalidCast.requests.some((r) => r.purpose === "judge" && r.messages.at(-1)!.text.includes("[refused]")));
  assert.deepEqual((await currentScene(invalidCast.game)).present.map((p) => p.id), ["mio"]);

  // Places and cast grow via kernel@1/change and become immediately usable.
  assert.ok((await game.call("kernel@1/change", {
    add: {
      "official.scene": {
        places: [{ id: "rooftop", name: "Rooftop", image: "campus/roof.webp" }],
        cast: [{ id: "kaho", name: "Shiina Kaho", image: "campus/kaho.webp" }],
      },
    },
  })).ok);
  assert.ok((await game.call("scene@1/move", { place: "rooftop", present: ["kaho"] })).ok);
  const moved = await currentScene(game);
  assert.equal(moved.place, "rooftop");
  assert.equal(moved.backdrop, "campus/roof.webp");
  assert.equal(moved.present[0]?.image, "campus/kaho.webp");
});

test("scene survives undo, branches, restart, download/restore, plugin off, and stays quiet when unconfigured", async (t) => {
  const { kernel, makeKernel, game } = await createSceneGame(t, { plugins: ["official.narrator", "official.scene"] });

  const startSeq = game.steps().at(-1)!.seq;
  assert.ok((await game.call("scene@1/move", { place: "library", mood: "tense", present: ["rin"] })).ok);
  const libSeq = game.steps().at(-1)!.seq;
  assert.equal((await currentScene(game)).place, "library");

  // Undo reverts place, mood and cast.
  assert.ok((await game.call("kernel@1/undo", null)).ok);
  assert.equal((await currentScene(game)).place, "classroom");
  assert.equal((await currentScene(game)).present[0]?.id, "mio");

  // Second route branches cleanly from startSeq and can switch back to libSeq.
  assert.ok((await game.call("kernel@1/goto", { step: startSeq })).ok);
  assert.ok((await game.call("scene@1/move", { place: "classroom", mood: "warm", present: ["mio", "rin"] })).ok);
  assert.equal((await currentScene(game)).mood, "warm");
  assert.equal((await currentScene(game)).present.length, 2);

  assert.ok((await game.call("kernel@1/goto", { step: libSeq })).ok);
  const reopened = await makeKernel().open("g");
  assert.equal((await currentScene(reopened)).place, "library");
  assert.equal((await currentScene(reopened)).mood, "tense");
  assert.equal((await currentScene(reopened)).present[0]?.id, "rin");

  const restored = await makeKernel().restore("copy", await kernel.save("g"));
  assert.equal((await currentScene(restored)).place, "library");
  assert.equal((await currentScene(restored)).present[0]?.id, "rin");

  // Switching official.scene off keeps the game playable without scene views.
  assert.ok((await game.call("kernel@1/change", { off: ["official.scene"] })).ok);
  assert.equal((await game.views()).filter((v) => v.place === "scene").length, 0);
  assert.ok((await game.call("main@1/respond", { text: "Keep going" })).ok);

  // Unconfigured official.scene stays completely quiet.
  const quiet = await createSceneGame(t, {
    plugins: ["official.narrator", "official.scene"],
    settings: { "official.scene": {} },
  });
  assert.deepEqual(await quiet.game.views(), []);

  // Simple bundled world mist-harbour stays completely untouched.
  const { start } = await loadWorld(mistHarbourFolder, "en");
  const simple = await makeKernel().create({ id: "simple", ...start });
  await simple.resume();
  assert.equal((await simple.views()).filter((v) => v.place === "scene").length, 0);
});

test("bilingual scene world passes checkPack (including nested image validation), CLI ignores scene views, and web SSE streams cleanly", async (t) => {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-scene-pack-"));
  clean.dir(root);
  const packsDir = join(root, "packs");
  const folder = join(packsDir, "haruka-mini");
  await mkdir(folder, { recursive: true });
  for (const img of ["class-day.webp", "class-night.webp", "mio.webp", "mio-thoughtful.webp"])
    await writeFile(join(folder, img), "webp");

  const world = {
    title: { en: "Haruka Mini", zh: "春风迷你" },
    main: "official.narrator",
    plugins: ["official.narrator", "official.time", "official.scene", "official.plot"],
    settings: {
      "official.narrator": { world: { file: { en: "world.en.md", zh: "world.zh.md" } } },
      "official.scene": { file: { en: "scene.en.json", zh: "scene.zh.json" } },
      "official.plot": {
        points: [
          { id: "arrived", quest: "Campus", goal: "Visit class", if: { place: ["classroom"] }, when: "Settled in" },
        ],
      },
    },
  };
  await writeFile(join(folder, "world.json"), JSON.stringify(world));
  await writeFile(join(folder, "world.en.md"), "Spring by the sea.");
  await writeFile(join(folder, "world.zh.md"), "海边的春日校园。");
  await writeFile(join(folder, "scene.en.json"), JSON.stringify({
    places: [{
      id: "classroom",
      name: "Class 2-B",
      image: { image: "class-day.webp" },
      images: [
        { id: "day", image: { image: "class-day.webp" } },
        { id: "night", image: { image: "class-night.webp" } },
      ],
    }],
    cast: [{
      id: "mio",
      name: "Kamishiro Mio",
      image: { image: "mio.webp" },
      expressions: [{ id: "thoughtful", name: "Thoughtful", image: { image: "mio-thoughtful.webp" } }],
    }],
    start: { place: "classroom", present: ["mio"] },
  }));
  await writeFile(join(folder, "scene.zh.json"), JSON.stringify({
    places: [{
      id: "classroom",
      name: "二年B班",
      image: { image: "class-day.webp" },
      images: [
        { id: "day", image: { image: "class-day.webp" } },
        { id: "night", image: { image: "class-night.webp" } },
      ],
    }],
    cast: [{
      id: "mio",
      name: "神代澪",
      image: { image: "mio.webp" },
      expressions: [{ id: "thoughtful", name: "沉思", image: { image: "mio-thoughtful.webp" } }],
    }],
    start: { place: "classroom", present: ["mio"] },
  }));

  const packs = findPacks({ packs: packsDir });
  const checked = await checkPack(packs, folder);
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.games.length, 2);

  // Deleting a nested backdrop file makes checkPack fail immediately.
  await rm(join(folder, "class-night.webp"));
  const missingImg = await checkPack(packs, folder);
  assert.ok(missingImg.problems.some((p) => p.includes("class-night.webp")));
  await writeFile(join(folder, "class-night.webp"), "webp");

  // CLI plays cleanly and ignores scene views.
  const cli = spawnSync(
    process.execPath,
    ["cli/play.ts", "--demo", "--games", join(root, "cli.db"), "--packs", packsDir, "--language", "en", "--world", "haruka-mini", "--game", "g"],
    { input: "Look out the window\n/undo\n/quit\n", encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.doesNotMatch(cli.stdout, /Class 2-B|Kamishiro Mio/);

  // Web server streams cleanly without leaking scene cards into status/panel/focus/ideas.
  const { plugins, texts } = await loadPlugins(packs);
  const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), ...plugins], texts, random: () => 0.5 });
  const server = createWeb({ kernel, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(server, "listening");
  clean.add(() => closeHttp(server));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const { id } = (await (await fetch(`${base}/games`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ world: "haruka-mini", language: "en" }),
  })).json()) as { id: string };
  const stream = await fetch(`${base}/games/${id}/events?language=en`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "null",
  });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let views: ScreenEvent | undefined;
  while (views?.type !== "views") {
    const end = buf.indexOf("\n\n");
    if (end < 0) buf += (await reader.read()).value ?? assert.fail("stream ended");
    else { views = JSON.parse(buf.slice("data: ".length, end)); buf = buf.slice(end + 2); }
  }
  assert.match(JSON.stringify(views.scene), /Class 2-B/);
  assert.match(JSON.stringify(views.scene), /Kamishiro Mio/);
  assert.doesNotMatch(JSON.stringify([views.status, views.panel, views.focus, views.ideas]), /Class 2-B|Kamishiro Mio/);
  // World images referenced by scene settings are served cleanly over /worlds/:id/:file.
  const imgRes = await fetch(`${base}/worlds/haruka-mini/class-day.webp`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get("content-type"), "image/webp");
});

test("scene@1/move and scene@1/cast prefer exact id matches over earlier aliases or names", async (t) => {
  const { game } = await createSceneGame(t, {
    plugins: ["official.narrator", "official.bookkeeper", "official.scene"],
    settings: {
      "official.scene": {
        places: [
          { id: "old-pier", name: "Old Pier", aliases: ["port"] },
          { id: "port", name: "Main Port" },
        ],
        cast: [
          { id: "maya", name: "Maya", aliases: ["May"] },
          { id: "may", name: "May Lin" },
        ],
        start: { place: "old-pier", present: [] },
      },
    },
    judgeCalls: [
      [
        { name: "scene@1/move", input: { place: "port", present: ["may"] } },
        { name: "scene@1/cast", input: { enter: ["May"], leave: [], expressions: {} } },
      ],
    ],
  });
  assert.ok((await game.call("main@1/respond", { text: "Head to the port with May." })).ok);
  const views = (await game.views()).filter((v) => v.place === "scene").map((v) => game.render(v, "en"));
  assert.equal(views[0]!.type === "card" && views[0]!.title, "Main Port");
  assert.equal(views.length, 2);
  assert.equal(views[1]!.type === "card" && views[1]!.title, "May Lin");
});
