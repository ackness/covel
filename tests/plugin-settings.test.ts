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

async function makePrefsPack(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "covel-a1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  const kernel = createKernel({ plugins: [storageSqlite(gamesDb), modelDemo(), ...plugins], texts, random: () => 0.5 });
  const server = createWeb({ kernel, hasModel: false, packs }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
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
  const bad2 = await post("/games", { world: "mist-harbour", language: "en", settings: { "official.lore": { entries: [] } } });
  assert.equal(bad2.status, 403);
  assert.equal(bad2.body.error.code, "not_allowed");

  // Sandbox refinement violation on create is rejected cleanly without creating a game
  const badRefine = await post("/games", { world: "prefs-world", language: "en", settings: { "ann.prefs": { tone: "tense", pacing: 1 } } });
  assert.equal(badRefine.status, 400);

  // Valid browser defaults for an unrelated/uninstalled plugin are ignored cleanly when starting mist-harbour
  const harbour = await post("/games", {
    world: "mist-harbour",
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
  assert.deepEqual(v1.settings?.["official.narrator"], { perspective: "default", length: "medium", dialogue: "balanced" });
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

test("schema-form preserves untouched nullable booleans, propagates first nested-object edits before onChange, and keeps unfinished array edits on Add/Delete", async (t) => {
  type FakeEl = {
    tagName: string;
    className: string;
    textContent: string;
    value: string;
    checked: boolean;
    ariaLabel?: string;
    children: FakeEl[];
    parent?: FakeEl;
    oninput?: () => void;
    onchange?: () => void;
    onclick?: () => void;
    append: (...nodes: (FakeEl | string)[]) => void;
    replaceChildren: (...nodes: (FakeEl | string)[]) => void;
    remove: () => void;
    removeChild: (child: FakeEl) => void;
  };
  const makeEl = (tag: string): FakeEl => {
    const node: FakeEl = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      value: "",
      checked: false,
      children: [],
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === "string") continue;
          n.parent = node;
          node.children.push(n);
        }
      },
      replaceChildren(...nodes) {
        for (const c of node.children) c.parent = undefined;
        node.children = [];
        node.append(...nodes);
      },
      remove() {
        node.parent?.removeChild(node);
      },
      removeChild(child) {
        const idx = node.children.indexOf(child);
        if (idx >= 0) {
          node.children.splice(idx, 1);
          child.parent = undefined;
        }
      },
    };
    return node;
  };
  const walk = (root: FakeEl, pred: (n: FakeEl) => boolean): FakeEl[] => {
    const out: FakeEl[] = [];
    const visit = (n: FakeEl) => {
      if (pred(n)) out.push(n);
      for (const c of n.children) visit(c);
    };
    visit(root);
    return out;
  };

  const savedDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { createElement: (tag: string) => makeEl(tag) },
  });
  t.after(() => {
    if (savedDoc) Object.defineProperty(globalThis, "document", savedDoc);
    else delete (globalThis as Record<string, unknown>).document;
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else delete (globalThis as Record<string, unknown>).localStorage;
  });

  const { state } = await import("../web/page/start.ts");
  const prevInfo = state.info;
  state.info = { texts: { add: "Add", delete: "Delete", invalid_input: "Invalid" } } as unknown as typeof state.info;
  t.after(() => { state.info = prevInfo; });

  const { createSchemaForm } = await import("../web/page/settings/schema-form.ts");

  // #10: Nullable boolean initial null stays null (no spurious diff in per-game save),
  // AND first input inside optional nested object preferences.volume fires global onChange with preferences!
  const schema = {
    type: "object",
    properties: {
      hints: { anyOf: [{ type: "boolean" }, { type: "null" }], default: null },
      preferences: {
        type: "object",
        properties: {
          volume: { type: "integer", minimum: 0, maximum: 10 },
        },
      },
    },
  };
  const observed: Record<string, Json>[] = [];
  const form = createSchemaForm({
    schema,
    values: { hints: null },
    onChange: (vals) => observed.push(structuredClone(vals)),
  });

  // Per-game read() without touching hints keeps null (so game.ts diff produces zero changes).
  const initialRead = form.read();
  assert.deepEqual(initialRead, { ok: true, value: { hints: null } });

  // Global onChange on the VERY FIRST input into optional preferences.volume includes preferences!
  const rootEl = form.element as unknown as FakeEl;
  const volInput = walk(rootEl, (n) => n.tagName === "INPUT" && n.ariaLabel === "volume")[0]!;
  volInput.value = "3";
  volInput.oninput?.();
  assert.equal(observed.length, 1);
  assert.deepEqual(observed[0], { hints: null, preferences: { volume: 3 } });
  assert.deepEqual(form.read(), { ok: true, value: { hints: null, preferences: { volume: 3 } } });

  // Explicitly selecting true, false, and null on nullable boolean select works cleanly.
  const hintsSelect = walk(rootEl, (n) => n.tagName === "SELECT" && n.ariaLabel === "hints")[0]!;
  hintsSelect.value = "true";
  hintsSelect.onchange?.();
  assert.deepEqual(form.read(), { ok: true, value: { hints: true, preferences: { volume: 3 } } });
  hintsSelect.value = "false";
  hintsSelect.onchange?.();
  assert.deepEqual(form.read(), { ok: true, value: { hints: false, preferences: { volume: 3 } } });
  hintsSelect.value = "";
  hintsSelect.onchange?.();
  assert.deepEqual(form.read(), { ok: true, value: { hints: null, preferences: { volume: 3 } } });

  // #13: Editing scene.places[0].name while clearing required id and clicking Add/Delete preserves unfinished edits!
  const placesSchema = {
    type: "object",
    properties: {
      places: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "name"],
          properties: {
            id: { type: "string", minLength: 1 },
            name: { type: "string", minLength: 1 },
          },
        },
      },
    },
  };
  const placesForm = createSchemaForm({
    schema: placesSchema,
    values: { places: [{ id: "dock", name: "Old Dock" }] },
  });
  const placesRoot = placesForm.element as unknown as FakeEl;
  const row0Id = walk(placesRoot, (n) => n.tagName === "INPUT" && n.ariaLabel === "id")[0]!;
  const row0Name = walk(placesRoot, (n) => n.tagName === "INPUT" && n.ariaLabel === "name")[0]!;
  row0Name.value = "New Harbor";
  row0Name.oninput?.();
  row0Id.value = "";
  row0Id.oninput?.();

  // Clicking Add must NOT revert row 0 back to "Old Dock" / "dock"!
  const addBtn = walk(placesRoot, (n) => n.tagName === "BUTTON" && n.textContent === "Add")[0]!;
  addBtn.onclick?.();
  const idInputsAfterAdd = walk(placesRoot, (n) => n.tagName === "INPUT" && n.ariaLabel === "id");
  const nameInputsAfterAdd = walk(placesRoot, (n) => n.tagName === "INPUT" && n.ariaLabel === "name");
  assert.equal(idInputsAfterAdd.length, 2);
  assert.equal(nameInputsAfterAdd[0]!.value, "New Harbor");
  assert.equal(idInputsAfterAdd[0]!.value, "");

  // Deleting row 1 also keeps row 0's unfinished edits intact!
  const delBtns = walk(placesRoot, (n) => n.tagName === "BUTTON" && n.textContent === "Delete");
  delBtns[1]!.onclick?.();
  assert.equal(walk(placesRoot, (n) => n.tagName === "INPUT" && n.ariaLabel === "name")[0]!.value, "New Harbor");
  assert.equal(walk(placesRoot, (n) => n.tagName === "INPUT" && n.ariaLabel === "id")[0]!.value, "");

  // Completing row 0's id produces a valid read with the preserved name!
  row0Id.value = "new-harbor";
  row0Id.oninput?.();
  assert.deepEqual(placesForm.read(), { ok: true, value: { places: [{ id: "new-harbor", name: "New Harbor" }] } });

  // #6: Nullable string preserves untouched "" vs null and explicitly toggles between them!
  const nullableStrSchema = {
    type: "object",
    properties: {
      note: { type: ["string", "null"] },
      alias: { type: ["string", "null"] },
    },
  };
  const strForm = createSchemaForm({
    schema: nullableStrSchema,
    values: { note: "", alias: null },
  });
  assert.deepEqual(strForm.read(), { ok: true, value: { note: "", alias: null } });
  const strRoot = strForm.element as unknown as FakeEl;
  const noteNullBtn = walk(strRoot, (n) => n.tagName === "BUTTON" && n.ariaLabel === "note: null")[0]!;
  const aliasInput = walk(strRoot, (n) => n.tagName === "INPUT" && n.ariaLabel === "alias")[0]!;
  // Toggle note to null, type into alias -> explicit distinction between null and string / ""!
  noteNullBtn.onclick?.();
  aliasInput.value = "Harbour";
  aliasInput.oninput?.();
  assert.deepEqual(strForm.read(), { ok: true, value: { note: null, alias: "Harbour" } });
  // Clear alias input back to "" (non-null empty string) and toggle note back from null to ""!
  aliasInput.value = "";
  aliasInput.oninput?.();
  noteNullBtn.onclick?.();
  assert.deepEqual(strForm.read(), { ok: true, value: { note: "", alias: "" } });
});
