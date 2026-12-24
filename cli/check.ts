import { isDeepStrictEqual } from "node:util";
import type { Game, Kernel, NewGame } from "#kernel";
import { imageName, missing, packFile, problem, required, type Packs } from "./packs.ts";
import { loadWorld } from "./program.ts";

/** What must not differ between translations: everything but the words. */
const shape = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.every((item) => typeof item === "string") ? undefined : value.map(shape);
  if (typeof value !== "object" || value === null) return typeof value === "string" ? undefined : value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, ["id", "image", "after", "cancels"].includes(key) ? item : key === "stages" ? item.length : shape(item)]),
  );
};

/** The plot names values and their stages on the sheet. Compare stage positions across translations. */
function references(settings: NonNullable<NewGame["settings"]>, report: (message: string) => void) {
  const stages: unknown[] = [];
  const { points = [] } = (settings["official.plot"] ?? {}) as { points?: { id: string; if?: object; after?: string[]; cancels?: string[] }[] };
  const sheet = (settings["official.sheet"] ?? {}) as { values?: { id: string; stages?: string[] }[] };
  for (const point of points) {
    for (const key of ["after", "cancels"] as const)
      for (const other of point[key] ?? [])
        if (!points.some(({ id }) => id === other)) report(`plot.${point.id}.${key}: unknown point ${other}`);
    for (const [id, want] of Object.entries(point.if ?? {})) {
      const value = sheet.values?.find((value) => value.id === id);
      const path = `plot.${point.id}.if.${id}`;
      if (!value) report(`${path}: unknown sheet value`);
      else if (Array.isArray(want) !== !!value.stages) report(`${path}: wrong kind of value`);
      else if (Array.isArray(want)) {
        const indices = want.map((stage) => value.stages!.indexOf(stage));
        if (indices.includes(-1)) report(`${path}: unknown stage ${want[indices.indexOf(-1)]}`);
        stages.push([point.id, id, indices]);
      }
    }
  }
  return stages;
}

async function opening(game: Game) {
  let failure: string | undefined;
  const leave = game.subscribe((event) => {
    if (event.type === "failed") failure = event.error.message;
  });
  let result = await game.resume();
  for (let turn = 0; turn < 40 && result?.ok && !failure; turn++) {
    const [option] = (await game.views()).flatMap(({ block }) => block.type === "choices" ? block.options : []);
    if (!option) break;
    result = await game.call(option.call, option.input);
  }
  leave();
  if (!result?.ok) throw new Error(result?.error.message ?? "No opening");
  if (failure) throw new Error(failure);
}

export async function checkWorld(packs: Packs, kernel: Kernel, id: string) {
  const entry = required(packs.worlds, id);
  const base = entry.extends ? required(packs.worlds, entry.extends) : entry;
  const problems: string[] = [];
  const games: Game[] = [];
  const languages = new Set<string>();
  const collect = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if ("file" in value && value.file) for (const tag of Object.keys(value.file)) languages.add(tag);
    else Object.values(value).forEach(collect);
  };
  for (const w of new Set([base, entry])) {
    for (const tag of Object.keys({ ...w.title, ...w.summary })) languages.add(tag);
    collect(w.settings);
    if (w.theme) required(packs.themes, w.theme);
    const error = missing(packs, w.plugins);
    if (error) problems.push(error);
  }
  if (problems.length) return { problems, games };
  let first: unknown;
  for (const language of languages) {
    const report = (message: string) => problems.push(`${language}: ${message}`);
    try {
      const { start } = await loadWorld(base.folder, language, entry.extends ? [entry.folder] : []);
      const game = await kernel.create({ id: `${id}-${language}`, ...start });
      games.push(game);
      // The first step contains the final settings, including defaults for newly extended lists.
      const settings = game.steps()[0]!.changes.find((c) => c.key === "settings")!.value as NonNullable<NewGame["settings"]>;
      const structure = [shape(settings), references(settings, report)];
      first ??= structure;
      if (!isDeepStrictEqual(structure, first)) report("ids, settings or stage references differ across translations");
      for (const [, path] of JSON.stringify(settings).matchAll(/"image":"([^"]+)"/g)) {
        const [owner, name, ...rest] = path!.split("/");
        if (rest.length) throw new Error(`Invalid image ${path}`);
        packFile(required(packs.worlds, owner!).folder, imageName.parse(name));
      }
      await opening(game);
    } catch (error) {
      for (const line of problem(error).split("\n")) report(line);
    }
  }
  return { games, problems };
}
