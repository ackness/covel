/** Deterministic ability tool naming, initial selection, and ModelTool conversion. */
import { fieldsToJsonSchema } from "../items/index.js";
import { cmpRef } from "../state/index.js";
import type { Ability, Library, ModelTool } from "../types.js";

export const DIRECT_ABILITY_LIMIT = 12;
export const HOST_KERNEL_TOOLS = new Set([
  "look",
  "change",
  "create",
  "plan",
  "happened",
]);
const VALID_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export interface AbilityRegistry {
  readonly byToolName: ReadonlyMap<string, Ability>;
  readonly toolNameOf: ReadonlyMap<string, string>;
}

/** Assigns tool names once per game from all abilities in code-point ref order. */
export function buildAbilityRegistry(library: Library): AbilityRegistry {
  const all = [...library.abilities.values()].sort((a, b) =>
    cmpRef(a.ref, b.ref),
  );
  const counts = new Map<string, number>();
  for (const a of all) counts.set(a.name, (counts.get(a.name) ?? 0) + 1);

  const byToolName = new Map<string, Ability>();
  const toolNameOf = new Map<string, string>();
  const used = new Set<string>(HOST_KERNEL_TOOLS);

  for (const a of all) {
    const bare =
      counts.get(a.name) === 1 && !used.has(a.name) && VALID_NAME.test(a.name);
    let name = bare
      ? a.name
      : `${a.package}_${a.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) ||
        "ability";
    if (used.has(name)) {
      for (let i = 2; ; i++) {
        const next = `${name.slice(0, 63 - String(i).length)}_${i}`;
        if (!used.has(next)) {
          name = next;
          break;
        }
      }
    }
    used.add(name);
    byToolName.set(name, a);
    toolNameOf.set(a.ref, name);
  }
  return { byToolName, toolNameOf };
}

export function selectInitialAbilities(
  library: Library,
  recent: readonly string[],
  limit = DIRECT_ABILITY_LIMIT,
): string[] {
  const all = [...library.abilities.values()].sort((a, b) =>
    cmpRef(a.ref, b.ref),
  );
  if (all.length <= limit) return all.map((a) => a.ref);
  const suggested = new Set(library.packages.flatMap((p) => p.suggests));
  const picked: string[] = [];
  const add = (ref: string) => {
    if (
      picked.length < limit &&
      !picked.includes(ref) &&
      library.abilities.has(ref)
    )
      picked.push(ref);
  };
  for (const ref of recent) add(ref);
  for (const a of all) if (suggested.has(a.package)) add(a.ref);
  for (const a of all) add(a.ref);
  return picked;
}

export const abilityToModelTool = (a: Ability, name: string): ModelTool => ({
  name,
  description: a.description,
  input: fieldsToJsonSchema(a.input),
});
