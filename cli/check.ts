import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { createKernel, debug, defineContract, definePlugin, every, type Game, type NewGame, type Result, type Shown } from "#kernel";
import { facts } from "#contracts/facts";
import { readValues, values } from "#contracts/values";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { storageSqlite } from "../plugins/storage-sqlite/index.ts";
import { loadPlugins } from "./plugins.ts";
import { validateHostProviderPack } from "./provider-plugins.ts";
import { checkTexts } from "./texts.ts";
import { imageName, missing, packFile, problem, required, validateThemeSettings, type Packs } from "./packs.ts";
import { formPayload, loadWorld, solveForm, type ReadableForm } from "./program.ts";

/** What must not differ between translations: everything but the words. */
const shape = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.every((item) => typeof item === "string") ? undefined : value.map(shape);
  if (typeof value !== "object" || value === null) return typeof value === "string" ? undefined : value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, ["id", "image", "after", "cancels"].includes(key) ? item : key === "stages" ? item.length : shape(item)]),
  );
};

/** Only the sheet declares all possible stages. Compare their positions across translations. */
function references(settings: NonNullable<NewGame["settings"]>, current: Record<string, number | string>, report: (message: string) => void) {
  const stages: unknown[] = [];
  const { points = [] } = (settings["official.plot"] ?? {}) as { points?: { id: string; if?: object; after?: string[]; cancels?: string[] }[] };
  const sheet = (settings["official.sheet"] ?? {}) as { values?: { id: string; stages?: string[] }[] };
  const checks = (settings["official.checks"] ?? {}) as {
    harder?: { id: string; if?: Record<string, unknown> }[];
    costs?: { id: string; value?: string; to?: string; by?: number }[];
  };
  const checkCond = (scope: string, cond: object | undefined) => {
    for (const [id, want] of Object.entries(cond ?? {})) {
      const names = sheet.values?.find((value) => value.id === id)?.stages;
      const path = `${scope}.if.${id}`;
      if (!Object.hasOwn(current, id)) report(`${path}: unknown value`);
      else if (Array.isArray(want) !== (typeof current[id] === "string")) report(`${path}: wrong kind of value`);
      else if (names && Array.isArray(want)) {
        const indices = want.map((stage) => names.indexOf(stage));
        if (indices.includes(-1)) report(`${path}: unknown stage ${want[indices.indexOf(-1)]}`);
        stages.push([scope, id, indices]);
      }
    }
  };
  for (const point of points) {
    for (const key of ["after", "cancels"] as const)
      for (const other of point[key] ?? [])
        if (!points.some(({ id }) => id === other)) report(`plot.${point.id}.${key}: unknown point ${other}`);
    checkCond(`plot.${point.id}`, point.if);
  }
  for (const rule of checks.harder ?? []) checkCond(`checks.harder.${rule.id}`, rule.if);
  for (const cost of checks.costs ?? []) {
    if (!cost.value) continue;
    const path = `checks.costs.${cost.id}.value`;
    if (!Object.hasOwn(current, cost.value)) { report(`${path}: unknown value ${cost.value}`); continue; }
    if (cost.to !== undefined) {
      const names = sheet.values?.find((v) => v.id === cost.value)?.stages;
      if (typeof current[cost.value] !== "string") report(`${path}: wrong kind of value`);
      else if (names) {
        const idx = names.indexOf(cost.to);
        if (idx === -1) report(`${path}: unknown stage ${cost.to}`);
        stages.push([`checks.costs.${cost.id}`, cost.value, idx]);
      }
    } else if (typeof current[cost.value] !== "number") report(`${path}: wrong kind of value`);
  }
  return stages;
}

function unique(value: unknown, path: string, report: (message: string) => void) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    const ids = new Set<string>();
    for (const item of value) {
      if (typeof item?.id !== "string") continue;
      if (ids.has(item.id)) report(`${path}: duplicate id ${item.id}`);
      ids.add(item.id);
    }
  }
  for (const [key, child] of Object.entries(value)) unique(child, `${path}.${key}`, report);
}

// Only the in-memory checker may read these private facts, even without a bookkeeper.
const inspect = defineContract("inspect@1", {
  scope: "host",
  methods: { read: { input: z.null(), output: values.methods.values.output, effect: "read", callers: ["player"] } },
});

function inspector(report: (message: string) => void) {
  return definePlugin({ id: "official.inspector", scope: "host", uses: { facts: every(facts), providers: every(values) } })
    .provide(inspect, {
      async read(_, ctx) {
        for (const keeper of ctx.use.facts) await keeper.check(null);
        return Object.fromEntries(await readValues(ctx.use.providers));
      },
    })
    .provide(debug, {
      async record({ plugin, name, result }) {
        // A failed review or after hook does not undo a passage in normal play.
        const outcome = result as Result;
        if (!outcome.ok && (name === "review@1/review" || name === "after@1/after" || name === "facts@1/check")) report(`${plugin} ${name}: ${outcome.error.message}`);
        return null;
      },
    });
}

async function inspectGame(game: Game) {
  const result = await game.call("inspect@1/read", null);
  if (!result.ok) throw new Error(result.error.message);
  return result.value as Record<string, number | string>;
}

async function opening(game: Game, languages: Set<string>) {
  const render = (shown: Shown) => {
    for (const tag of languages) {
      try {
        game.render(shown, tag);
      } catch (error) {
        throw new Error(`${shown.plugin}/texts/${tag}: ${problem(error)}`);
      }
    }
  };
  let failure: string | undefined;
  const leave = game.subscribe((event) => { if (event.type === "failed") failure = event.error.message; });
  try {
    let result = await game.resume();
    let played = false;
    for (let turn = 0; turn <= 40; turn++) {
      if (failure) throw new Error(failure);
      if (!result?.ok) throw new Error(result?.error.message ?? "No opening");
      const views = await game.views();
      views.forEach(render);
      await inspectGame(game);
      if (played) {
        for (const step of game.steps()) step.shows.forEach(render);
        return;
      }
      const focusForm = views.find(({ block, place }) => block.type === "form" && place === "focus");
      if (focusForm) {
        const rendered = game.render(focusForm) as ReadableForm;
        result = await game.call(rendered.call, formPayload(rendered, solveForm(rendered)));
        continue;
      }
      const [option] = views.flatMap(({ block, place }) =>
        block.type === "choices" && (place === "focus" || (place === "ideas" && !game.canChange())) ? block.options : [],
      );
      played = !option;
      result = option ? await game.call(option.call, option.input) : await game.call("main@1/respond", { text: "I look around." });
    }
    throw new Error("Opening took too many choices");
  } finally {
    leave();
  }
}

export async function checkPack(packs: Packs, folder: string, gamesFile?: string) {
  const id = basename(folder);
  const candidate = packs.worlds.get(id);
  const entry = candidate?.folder === folder ? candidate : undefined;
  const base = entry?.extends ? required(packs.worlds, entry.extends) : entry;
  const used = new Set([...(entry?.plugins ?? []), ...(base?.plugins ?? [])]);
  const selected = new Map([...packs.plugins].filter(([key, p]) => (p.packFolder ?? p.folder) === folder || used.has(key)));
  const { plugins, texts } = await loadPlugins({ ...packs, plugins: selected }, gamesFile);
  const problems: string[] = [];
  const games: Game[] = [];
  const languages = new Set<string>();
  for (const p of selected.values()) {
    if (p.scope === "host") {
      problems.push(...(await validateHostProviderPack(p, gamesFile)));
      continue;
    }
    if (p.problem) problems.push(`${p.id}: ${p.problem}`);
    if (!p.external && p.texts) problems.push(...checkTexts(`${p.folder}/texts`, p.texts));
    if (p.external) for (const tag of Object.keys({ ...p.title, ...p.summary, ...p.texts })) languages.add(tag);
  }
  if (!entry || !base || problems.length) return { problems, games };
  const collect = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if ("file" in value && value.file) for (const tag of Object.keys(value.file)) languages.add(tag);
    else Object.values(value).forEach(collect);
  };
  for (const w of new Set([base, entry])) {
    for (const tag of Object.keys({ ...w.title, ...w.summary })) languages.add(tag);
    collect(w.settings);
    if (w.theme) required(packs.themes, w.theme);
    if (w.themeSettings) {
      const theme = packs.themes.get(w.theme ?? (w.extends ? packs.worlds.get(w.extends)?.theme : undefined) ?? "default");
      if (theme) problems.push(...validateThemeSettings(theme.settings, w.themeSettings).errors);
    }
    const error = missing(packs, w.plugins);
    if (error) problems.push(error);
  }
  if (problems.length) return { problems, games };
  let first: unknown;
  for (const language of languages) {
    const report = (message: string) => problems.push(`${language}: ${message}`);
    try {
      const { start } = await loadWorld(base.folder, language, entry.extends ? [entry.folder] : []);
      const kernel = createKernel({ plugins: [storageSqlite(":memory:"), modelDemo(), inspector(report), ...plugins], texts });
      const game = await kernel.create({ id: `${id}-${language}`, ...start });
      games.push(game);
      // The first step contains the final settings, including defaults for newly extended lists.
      const settings = game.steps()[0]!.changes.find((c) => c.key === "settings")!.value as NonNullable<NewGame["settings"]>;
      unique(settings, "settings", report);
      const structure = [shape(settings), references(settings, await inspectGame(game), report)];
      first ??= structure;
      if (!isDeepStrictEqual(structure, first)) report("ids, settings or stage references differ across translations");
      for (const [, path] of JSON.stringify(settings).matchAll(/"image":"([^"]+)"/g)) {
        const [owner, name, ...rest] = path!.split("/");
        if (rest.length) throw new Error(`Invalid image ${path}`);
        packFile(required(packs.worlds, owner!).folder, imageName.parse(name));
      }
      await opening(game, languages);
    } catch (error) {
      for (const line of problem(error).split("\n")) report(line);
    }
  }
  return { games, problems: [...new Set(problems)] };
}
