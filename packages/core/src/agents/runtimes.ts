/** Deterministic runtime tool naming, initial selection, and ModelTool conversion. */
import { fieldsToJsonSchema } from "../items/index.js";
import { cmpRef } from "../state/index.js";
import type { Library, ModelTool, Runtime } from "../types.js";

export const DIRECT_RUNTIME_LIMIT = 12;
export const HOST_KERNEL_TOOLS = new Set([
  "look",
  "change",
  "give",
  "move",
  "create",
  "plan",
  "settle",
]);
const VALID_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export interface RuntimeRegistry {
  readonly byToolName: ReadonlyMap<string, Runtime>;
  readonly toolNameOf: ReadonlyMap<string, string>;
}

export const isRunnableRuntime = (r: Runtime): boolean =>
  r.fn !== undefined || r.agent !== undefined;

const activeCallRuntimes = (library: Library): Runtime[] =>
  [...library.runtimes.values()]
    .filter((r) => r.at === "call" && isRunnableRuntime(r))
    .sort((a, b) => cmpRef(a.ref, b.ref));

/** Assigns unique valid model tool names to `runtimes` in code-point ref order, avoiding `reserved`. */
export function buildRuntimeToolRegistry(
  runtimes: readonly Runtime[],
  reserved: ReadonlySet<string>,
): RuntimeRegistry {
  const all = [...runtimes].sort((a, b) => cmpRef(a.ref, b.ref));
  const counts = new Map<string, number>();
  for (const r of all) counts.set(r.id, (counts.get(r.id) ?? 0) + 1);

  const byToolName = new Map<string, Runtime>();
  const toolNameOf = new Map<string, string>();
  const used = new Set<string>(reserved);

  for (const r of all) {
    const bare =
      counts.get(r.id) === 1 && !used.has(r.id) && VALID_NAME.test(r.id);
    let name = bare
      ? r.id
      : `${r.package}_${r.id}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) ||
        "runtime";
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
    byToolName.set(name, r);
    toolNameOf.set(r.ref, name);
  }
  return { byToolName, toolNameOf };
}

/** Assigns tool names once per game from all active `at: call` runtimes in code-point ref order. */
export function buildRuntimeRegistry(library: Library): RuntimeRegistry {
  return buildRuntimeToolRegistry(
    activeCallRuntimes(library),
    HOST_KERNEL_TOOLS,
  );
}

export function selectInitialRuntimes(
  library: Library,
  recent: readonly string[],
  limit = DIRECT_RUNTIME_LIMIT,
): string[] {
  const callRuntimes = activeCallRuntimes(library);
  const all = callRuntimes.map((r) => r.ref);
  if (all.length <= limit) return all;
  const byRef = new Map(callRuntimes.map((r) => [r.ref, r] as const));
  const suggested = new Set(library.packages.flatMap((p) => p.suggests));
  return [
    ...new Set([
      ...recent.filter((ref) => byRef.has(ref)),
      ...all.filter((ref) => suggested.has(byRef.get(ref)!.package)),
      ...all,
    ]),
  ].slice(0, limit);
}

export const runtimeToModelTool = (r: Runtime, name: string): ModelTool => ({
  name,
  description: r.description ?? r.id,
  input: fieldsToJsonSchema(r.input),
});
