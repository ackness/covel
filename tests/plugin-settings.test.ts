import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKernel, type Json } from "#kernel";
import { findPacks } from "../cli/packs.ts";
import { consent, loadPlugins, snapshot } from "../cli/plugins.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import type { ScreenEvent, Start } from "../web/messages.ts";
import { createWeb } from "../web/server.ts";
import { cleanup, closeHttp } from "./cleanup.ts";

async function makePrefsPack(t: TestContext) {
  const clean = cleanup(t);
  const root = await mkdtemp(join(tmpdir(), "covel-a1-"));
  clean.dir(root);
  const packsDir = join(root, "packs");
  const packDir = join(packsDir, "prefs-world");
  await mkdir(join(packDir, "texts", "en"), { recursive: true });
  await mkdir(join(packDir, "texts", "zh"), { recursive: true });

  await writeFile(
    join(packDir, "plugin.json"),
    JSON.stringify({ id: "ann.prefs", title: { en: "Story style", zh: "叙事风格" }, summary: { en: "Player style preferences." }, uses: [] }),
  );
  await writeFile(
    join(packDir, "texts", "en", "texts.json"),
    JSON.stringify({
      "settings.tone": "Tone",
      "settings.tone.calm": "Calm",
      "settings.tone.tense": "Tense",
      "settings.pacing": "Pacing",
      "settings.hints": "Show hints",
      title: "Style",
      tone_row: "Tone",
      pacing_row: "Pacing",
    }),
  );
  await writeFile(
    join(packDir, "texts", "zh", "texts.json"),
    JSON.stringify({
      "settings.tone": "基调",
      "settings.tone.calm": "平静",
      "settings.tone.tense": "紧张",
      "settings.pacing": "节奏",
      "settings.hints": "显示提示",
      title: "风格",
      tone_row: "基调",
      pacing_row: "节奏",
    }),
  );
  await writeFile(
    join(packDir, "index.ts"),
    `import { z } from "zod";
import { definePlugin, view } from "#kernel";

export default definePlugin({
  id: "ann.prefs",
  settings: z.object({
    tone: z.enum(["calm", "tense"]).default("calm").meta({ player: true }),
    pacing: z.number().int().min(1).max(5).default(3).meta({ player: true }),
    hints: z.boolean().default(true).meta({ player: true }),
    locked: z.string().default("secret-world-note").meta({ player: false }),
  }).refine((s) => !(s.tone === "tense" && s.pacing === 1), { message: "Tense tone requires pacing >= 2" }),
}).provide(view, {
  async show(_, ctx) {
    return [{
      place: "panel",
      block: {
        type: "card",
        title: { key: "title" },
        rows: [
          { name: { key: "tone_row" }, value: ctx.settings.tone },
          { name: { key: "pacing_row" }, value: String(ctx.settings.pacing) },
        ],
      },
    }];
  },
});
`,
  );
  await writeFile(
    join(packDir, "world.json"),
    JSON.stringify({
      title: { en: "Style Isle", zh: "风格岛" },
      summary: { en: "A world with player settings." },
      main: "official.narrator",
      plugins: ["official.narrator", "ann.prefs"],
      settings: { "official.narrator": { world: "An island." }, "ann.prefs": { locked: "do-not-leak" } },
    }),
  );

  const gamesDb = join(root, "games.db");
  const { digest } = snapshot(packDir);
  await writeFile(join(root, "trusted.json"), JSON.stringify({ "ann.prefs": consent(digest, []) }));

  const packs = findPacks({ packs: packsDir });
  const { plugins, texts } = await loadPlugins(packs, gamesDb);
  const store = storageSqlite(gamesDb);
  clean.add(() => store.close());
  const kernel = createKernel({ plugins: [store, modelDemo(), ...plugins], texts, random: () => 0.5 });
  const server = createWeb({ kernel, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(server, "listening");
  clean.add(() => closeHttp(server));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: Json) => {
    const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const watch = async (game: string, language = "en") => {
    const res = await fetch(`${base}/games/${game}/events?language=${language}`, { method: "POST", headers: { "content-type": "application/json" }, body: "null" });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    return async (): Promise<ScreenEvent[]> => {
      const events: ScreenEvent[] = [];
      while (events.at(-1)?.type !== "views") {
        const end = buf.indexOf("\n\n");
        if (end < 0) buf += (await reader.read()).value ?? assert.fail("Stream ended");
        else {
          events.push(JSON.parse(buf.slice("data: ".length, end)));
          buf = buf.slice(end + 2);
        }
      }
      return events;
    };
  };
  return { base, post, watch };
}

test("external sandboxed plugin exposes only player: true schema fields, accepts valid defaults, rejects non-player fields and supports change.set + undo", async (t) => {
  const { base, post, watch } = await makePrefsPack(t);

  // /start exposes playerSettings with only player: true fields and localized labels
  const start = (await (await fetch(`${base}/start?language=zh`)).json()) as Start;
  const prefs = start.plugins.find((p) => p.id === "ann.prefs");
  assert.ok(prefs?.playerSettings?.properties);
  assert.deepEqual(Object.keys(prefs.playerSettings.properties).sort(), ["hints", "pacing", "tone"]);
  assert.equal("locked" in prefs.playerSettings.properties, false);
  assert.equal(prefs.labels["settings.tone"], "\u57fa\u8c03");
  assert.equal(prefs.labels["settings.tone.tense"], "\u7d27\u5f20");

  // Built-in worlds without player: true settings do not expose empty playerSettings
  assert.equal(start.plugins.find((p) => p.id === "official.lore")?.playerSettings, undefined);

  // Server refuses non-player fields on game creation (both for active and non-active plugins)
  const bad1 = await post("/games", { world: "prefs-world", language: "en", settings: { "ann.prefs": { locked: "hacked" } } });
  assert.equal(bad1.status, 403);
  assert.equal(bad1.body.error.code, "not_allowed");
  const bad2 = await post("/games", { world: "mistport", language: "en", settings: { "official.lore": { entries: [] } } });
  assert.equal(bad2.status, 403);
  assert.equal(bad2.body.error.code, "not_allowed");

  // Sandbox refinement violation on create is rejected cleanly without creating a game
  const badRefine = await post("/games", { world: "prefs-world", language: "en", settings: { "ann.prefs": { tone: "tense", pacing: 1 } } });
  assert.equal(badRefine.status, 400);

  // Valid browser defaults for an unrelated/uninstalled plugin are ignored cleanly when starting mist-harbour
  const harbour = await post("/games", {
    world: "mistport",
    language: "en",
    settings: { "ann.prefs": { tone: "tense" }, "ghost.removed": { x: 1 } },
  });
  assert.equal(harbour.status, 200);

  // Valid player defaults apply at creation and stream back in views.settings (without leaking locked)
  const created = await post("/games", {
    world: "prefs-world",
    language: "en",
    settings: { "ann.prefs": { tone: "tense", pacing: 4, hints: false } },
  });
  assert.equal(created.status, 200);
  const events = await watch(created.body.id);
  const v1 = (await events()).at(-1)!;
  assert.equal(v1.type, "views");
  assert.deepEqual(v1.settings?.["ann.prefs"], { tone: "tense", pacing: 4, hints: false });
  assert.deepEqual(v1.settings?.["official.narrator"], { perspective: "default", length: "medium", dialogue: "balanced", note: "" });
  assert.doesNotMatch(JSON.stringify(v1), /do-not-leak|secret-world-note|An island\./);

  // Live per-game update via kernel@1/change { set } updates views.settings and plugin view, and undo reverts it
  const changed = await post(`/games/${created.body.id}/call`, {
    name: "kernel@1/change",
    input: { set: { "ann.prefs": { tone: "calm", pacing: 2 } } },
    request: "set-1",
    seen: v1.seen,
  });
  assert.equal(changed.body.ok, true);
  const v2 = (await events()).at(-1)!;
  assert.equal(v2.type, "views");
  assert.deepEqual(v2.settings?.["ann.prefs"], { tone: "calm", pacing: 2, hints: false });
  assert.match(JSON.stringify(v2.panel), /"calm"/);

  const undone = await post(`/games/${created.body.id}/call`, {
    name: "kernel@1/undo",
    input: null,
    request: "undo-1",
    seen: v2.seen,
  });
  assert.equal(undone.body.ok, true);
  const v3 = (await events()).at(-1)!;
  assert.equal(v3.type, "views");
  assert.deepEqual(v3.settings?.["ann.prefs"], { tone: "tense", pacing: 4, hints: false });
});
