import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { fail, translate, type Json, type NewGame, type Texts } from "#kernel";
import { missing, pluginSlot, type Packs } from "./packs.ts";

const packSchema = z.strictObject({
  id: z.string().regex(/^[\w-]+$/),
  main: z.string().min(1),
  plugins: z.array(z.string().min(1)).min(1),
});
const packsSchema = z
  .array(packSchema)
  .refine((list) => new Set(list.map((p) => p.id)).size === list.length, "Gameplay packs must have unique ids");

export type GameplayPack = z.infer<typeof packSchema>;
export type GameplaySelection = {
  gameplay?: string;
  main?: string;
  plugins?: string[];
  without?: string[];
};

const characterPlugins = ["official.character", "official.persona"];

/** Returns a validation error when mutually exclusive narrator, combat, or character plugins are enabled together. */
export function pluginSetConflict(plugins: Iterable<string>, packs: Packs): string | undefined {
  const active = [...new Set(plugins)];
  const mains = active.filter((id) => pluginSlot(packs.plugins.get(id)) === "main");
  if (mains.length > 1) return `Choose only one narrator plugin (${mains.join(", ")})`;
  const combats = active.filter((id) => pluginSlot(packs.plugins.get(id)) === "combat");
  if (combats.length > 1) return `Choose only one combat plugin (${combats.join(", ")})`;
  if (characterPlugins.every((id) => active.includes(id))) return `Choose only one player character plugin (${characterPlugins.join(", ")})`;
}

/** True when enabling `id` conflicts with another already-active player character plugin. */
export function conflictsWithCharacter(id: string, active: ReadonlySet<string>): boolean {
  return characterPlugins.includes(id) && characterPlugins.some((other) => other !== id && active.has(other));
}

/** Determines whether `official.persona` should be auto-enabled for a new game given persona values and active plugins. */
export function shouldAutoEnablePersona(
  persona: Record<string, Json> | undefined,
  activeIds: ReadonlySet<string>,
  packs?: Packs,
): boolean {
  const hasPersona = Boolean(
    persona && ((typeof persona.name === "string" && persona.name.trim()) || (typeof persona.text === "string" && persona.text.trim())),
  );
  if (!hasPersona || activeIds.has("official.persona") || conflictsWithCharacter("official.persona", activeIds)) return false;
  return !packs || Boolean(packs.plugins.get("official.persona") && !packs.plugins.get("official.persona")!.problem);
}

const gameplayFile = join(import.meta.dirname, "gameplay.json");

function validatePluginSet(plugins: string[], mainId: string, worldMain: string, packs: Packs): void {
  if (!plugins.includes(mainId)) throw fail("invalid_input", `Main plugin ${mainId} must be enabled`);
  if (mainId !== worldMain && pluginSlot(packs.plugins.get(mainId)) !== "main")
    throw fail("invalid_input", `Unsupported main plugin ${mainId}`);
  const conflict = pluginSetConflict(plugins, packs);
  if (conflict) throw fail("invalid_input", conflict);
  const problem = missing(packs, plugins);
  if (problem) throw fail("not_allowed", problem);
}

/** Loads and validates the built-in gameplay pack presets from pure data. */
export function loadGameplayPacks(packs: Packs, file = gameplayFile): GameplayPack[] {
  const list = packsSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  for (const pack of list) validatePluginSet(pack.plugins, pack.main, pack.main, packs);
  return list;
}

/** Localizes gameplay pack titles and summaries for Web/CLI clients. */
export function describeGameplayPacks(packs: Packs, texts: Texts, language: string) {
  return loadGameplayPacks(packs).map((pack) => ({
    ...pack,
    title: translate(texts, language, `gameplay_${pack.id}`) ?? pack.id,
    summary: translate(texts, language, `gameplay_${pack.id}_summary`) ?? "",
  }));
}

type WorldStart = Omit<NewGame, "id"> & {
  settings: Record<string, Record<string, Json>>;
  with: { on: string[]; add: Record<string, Record<string, Json[]>> }[];
};

/** Applies an optional gameplay pack and/or explicit plugin overrides before creating a game. */
export function applyGameplaySelection<T extends WorldStart>(start: T, packs: Packs, selection: GameplaySelection = {}): T {
  const slotOf = (id: string) => pluginSlot(packs.plugins.get(id));
  const isMain = (id: string) => id === start.main || slotOf(id) === "main";
  const dropped = new Set(selection.without);
  const customized = Boolean(selection.gameplay || selection.main || selection.plugins || dropped.size);

  let nextMain = start.main;
  let nextPlugins = start.plugins;
  if (selection.gameplay) {
    const found = loadGameplayPacks(packs).find((p) => p.id === selection.gameplay);
    if (!found) throw fail("not_found", `Unknown gameplay pack "${selection.gameplay}"`);
    nextMain = found.main;
    nextPlugins = found.plugins;
  }
  if (selection.plugins) {
    nextPlugins = selection.plugins;
    nextMain = nextPlugins.find(isMain) ?? nextMain;
  }
  if (selection.main) {
    if (!selection.plugins) nextPlugins = nextPlugins.filter((id) => !isMain(id));
    nextMain = selection.main;
    if (!nextPlugins.includes(nextMain)) nextPlugins = [nextMain, ...nextPlugins];
  }
  if (dropped.has(nextMain)) throw fail("invalid_input", `Cannot remove main plugin ${nextMain}`);
  nextPlugins = [...new Set(nextPlugins)].filter((id) => !dropped.has(id));
  validatePluginSet(nextPlugins, nextMain, start.main, packs);

  const active = new Set(nextPlugins);
  const occupiedSlots = new Set(nextPlugins.map(slotOf));
  const excluded = new Set<string>();
  let withChanged = false;
  const nextWith = start.with.map((extra) => {
    const origOn = extra.on ?? [];
    const on = origOn.filter((id) => {
      if (dropped.has(id) || conflictsWithCharacter(id, active)) { excluded.add(id); return false; }
      const slot = slotOf(id);
      if (slot && occupiedSlots.has(slot) && !active.has(id)) { excluded.add(id); return false; }
      active.add(id);
      if (slot) occupiedSlots.add(slot);
      return true;
    });
    const origAdd = extra.add ?? {};
    // On uncustomized starts, drop only slot-excluded plugin additions so other invalid extension additions still reach the kernel.
    const addEntries = Object.entries(origAdd).filter(([id]) => (customized ? active.has(id) : !excluded.has(id)));
    if (on.length !== origOn.length || addEntries.length !== Object.keys(origAdd).length) withChanged = true;
    return { ...extra, on, add: Object.fromEntries(addEntries) };
  });
  if (!customized) return withChanged ? { ...start, with: nextWith } : start;

  const nextSettings = Object.fromEntries(Object.entries(start.settings).filter(([id]) => nextPlugins.includes(id)));
  const target = packs.plugins.get(nextMain)?.settings;
  if (nextMain !== start.main && target && !Object.hasOwn(nextSettings, nextMain)) {
    const prev = start.settings[start.main] ?? {};
    const carried: Record<string, Json> = {};
    for (const key of ["world", "openings", "compactAt"]) {
      const field = target.shape[key] as z.ZodType | undefined;
      if (prev[key] !== undefined && field?.safeParse(prev[key]).success) carried[key] = prev[key];
    }
    if (Object.keys(carried).length) nextSettings[nextMain] = carried;
  }
  const first = start.first && nextPlugins.includes(start.first) ? start.first : undefined;
  return { ...start, main: nextMain, plugins: nextPlugins, first, settings: nextSettings, with: nextWith };
}
