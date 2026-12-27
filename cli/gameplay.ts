import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { fail, translate, type Json, type NewGame, type Texts } from "#kernel";
import { missing, type Packs } from "./packs.ts";

export const EXCLUSIVE_SLOTS = {
  main: ["official.narrator", "official.narrator-dialogue", "official.narrator-cast", "official.narrator-gm", "official.narrator-spectator"] as readonly string[],
  combat: ["official.combat", "official.combat-dnd"] as readonly string[],
} as const;

export type PluginSlot = keyof typeof EXCLUSIVE_SLOTS;
export function pluginSlot(id: string): PluginSlot | undefined {
  if (EXCLUSIVE_SLOTS.main.includes(id)) return "main";
  if (EXCLUSIVE_SLOTS.combat.includes(id)) return "combat";
  return undefined;
}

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

export const CHARACTER_PLUGINS = ["official.character", "official.persona"] as const;
export const CHARACTER_CONFLICT = "Choose only one player character plugin (official.character, official.persona)";

/** Returns a validation error when mutually exclusive player character plugins are both active. */
export function characterPluginConflict(plugins: Iterable<string>): string | undefined {
  let seen = 0;
  for (const id of new Set(plugins)) if ((CHARACTER_PLUGINS as readonly string[]).includes(id) && ++seen > 1) return CHARACTER_CONFLICT;
  return undefined;
}

/** Returns a validation error when mutually exclusive narrator, combat, or character plugins are enabled together. */
export function pluginSetConflict(plugins: Iterable<string>): string | undefined {
  const unique = [...new Set(plugins)];
  const mains = unique.filter((id) => EXCLUSIVE_SLOTS.main.includes(id));
  if (mains.length > 1) return `Choose only one narrator plugin (${mains.join(", ")})`;
  const combats = unique.filter((id) => EXCLUSIVE_SLOTS.combat.includes(id));
  if (combats.length > 1) return `Choose only one combat plugin (${combats.join(", ")})`;
  return characterPluginConflict(unique);
}

/** True when enabling `id` conflicts with another already-active player character plugin. */
export function conflictsWithCharacter(id: string, active: ReadonlySet<string>): boolean {
  return (CHARACTER_PLUGINS as readonly string[]).includes(id) && CHARACTER_PLUGINS.some((other) => other !== id && active.has(other));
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
  if (mainId !== worldMain && !EXCLUSIVE_SLOTS.main.includes(mainId))
    throw fail("invalid_input", `Unsupported main plugin ${mainId}`);
  const conflict = pluginSetConflict(plugins);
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
  const hasPlugins = selection.plugins !== undefined;
  const hasWithout = selection.without !== undefined && selection.without.length > 0;
  const customized = Boolean(selection.gameplay || selection.main || hasPlugins || hasWithout);

  let nextMain = start.main;
  let nextPlugins = [...start.plugins];
  if (selection.gameplay) {
    const found = loadGameplayPacks(packs).find((p) => p.id === selection.gameplay);
    if (!found) throw fail("not_found", `Unknown gameplay pack "${selection.gameplay}"`);
    nextMain = found.main;
    nextPlugins = [...found.plugins];
  }
  if (hasPlugins) {
    nextPlugins = [...new Set(selection.plugins!)];
    if (!selection.main) {
      const pickedMain = nextPlugins.find((id) => EXCLUSIVE_SLOTS.main.includes(id) || id === start.main);
      if (pickedMain) nextMain = pickedMain;
    }
  }
  if (selection.main) {
    if (!hasPlugins && EXCLUSIVE_SLOTS.main.includes(selection.main)) {
      nextPlugins = nextPlugins.filter((id) => !EXCLUSIVE_SLOTS.main.includes(id));
    }
    nextMain = selection.main;
    if (!nextPlugins.includes(nextMain)) nextPlugins.unshift(nextMain);
  }
  const dropped = new Set(selection.without ?? []);
  if (hasWithout) {
    if (dropped.has(nextMain)) throw fail("invalid_input", `Cannot remove main plugin ${nextMain}`);
    nextPlugins = nextPlugins.filter((id) => !dropped.has(id));
  }
  nextPlugins = [...new Set(nextPlugins)];
  validatePluginSet(nextPlugins, nextMain, start.main, packs);

  const active = new Set(nextPlugins);
  const occupiedSlots = new Set(nextPlugins.map(pluginSlot).filter((s): s is PluginSlot => Boolean(s)));
  const excluded = new Set<string>();
  let withChanged = false;
  const nextWith = start.with.map((extra) => {
    const origOn = extra.on ?? [];
    const on = origOn.filter((id) => {
      if (dropped.has(id) || conflictsWithCharacter(id, active)) { excluded.add(id); return false; }
      const slot = pluginSlot(id);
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

  const nextSettings: Record<string, Record<string, Json>> = {};
  for (const id of nextPlugins) {
    if (Object.hasOwn(start.settings, id)) nextSettings[id] = start.settings[id]!;
  }
  if (
    nextMain !== start.main &&
    EXCLUSIVE_SLOTS.main.includes(start.main) &&
    EXCLUSIVE_SLOTS.main.includes(nextMain) &&
    !Object.hasOwn(nextSettings, nextMain)
  ) {
    const prev = start.settings[start.main];
    const carried: Record<string, Json> = {};
    if (typeof prev?.world === "string") carried.world = prev.world;
    if (Array.isArray(prev?.openings)) carried.openings = prev.openings;
    if (typeof prev?.compactAt === "number") carried.compactAt = prev.compactAt;
    if (Object.keys(carried).length > 0) nextSettings[nextMain] = carried;
  }
  const first = start.first && nextPlugins.includes(start.first) ? start.first : undefined;
  return { ...start, main: nextMain, plugins: nextPlugins, first, settings: nextSettings, with: nextWith };
}
