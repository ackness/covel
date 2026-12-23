/** Shared runtime helpers: tool naming, selection, story/return messages, and scoped lookup. */
import { fieldsToJsonSchema } from "../items/index.js";
import { cmpRef, type Draft } from "../state/index.js";
import { hasStoryThisTurn } from "../triggers/index.js";
import type {
  AfterEvent,
  DecisionModel,
  Json,
  Library,
  Model,
  ModelTool,
  PlayerAction,
  Resolution,
  Runtime,
  RuntimeStory,
} from "../types.js";
import { isRecord } from "../values.js";
import type { CallBudget } from "./budget.js";

const MAX_NOTICE = 300;
const MAX_TELL = 1_000;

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

export interface RuntimeEnv {
  readonly random: () => number;
  readonly signal?: AbortSignal;
  readonly codeMs: number;
  readonly settleMs?: number;
  /** Host model shared by agent runtimes (`call` and `after`). */
  readonly model?: Model;
  /** Host turn call budget; decremented once per model call for `call` agents only. */
  readonly hostBudget?: CallBudget;
  readonly judge?: Model | DecisionModel;
  /** Mutable per-turn counter keyed by runtime ref (survives sub-draft rollbacks). */
  readonly askCounts?: Map<string, number>;
  /** Outermost draft where `asked` events persist even if nested tool/agent drafts roll back. */
  readonly askDraft?: Draft;
  readonly language?: string;
  /** What the players do this turn, while its story is not written yet. */
  readonly actions?: readonly PlayerAction[];
}

export type RuntimeCallOutcome =
  { readonly output: Json } | { readonly error: string };

export type RuntimeOutcome =
  | { readonly value: Json }
  | { readonly failure: string; readonly timedOut: boolean };

export type RuntimePayload =
  | { readonly kind: "call"; readonly input: Readonly<Record<string, Json>> }
  | {
      readonly kind: "after";
      readonly events: readonly AfterEvent[];
      readonly stepRefs?: readonly string[];
    };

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
export const buildRuntimeRegistry = (library: Library): RuntimeRegistry => {
  const hasActs = [...library.items.values()].some(
    (i) => i.type === "character" && Boolean(i.acts),
  );
  const reserved = hasActs
    ? new Set([...HOST_KERNEL_TOOLS, "speak", "hear"])
    : HOST_KERNEL_TOOLS;
  return buildRuntimeToolRegistry(activeCallRuntimes(library), reserved);
};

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

/** Matches a raw type name against a runtime's declared type refs: full ref, own package, or unique bare id. */
export function matchDeclaredType(
  rawType: string,
  pkg: string,
  declared: readonly string[],
): string | undefined {
  if (declared.includes(rawType)) return rawType;
  if (rawType.includes("#")) return undefined;
  const ownRef = `${pkg}#${rawType}`;
  if (declared.includes(ownRef)) return ownRef;
  const matches = declared.filter(
    (ref) => ref.slice(ref.indexOf("#") + 1) === rawType,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/** Resolves a reference in `pkg` first, then across the whole library. */
export function resolveOwnFirst(
  lib: Library,
  ref: string,
  pkg: string,
): Resolution {
  const own = lib.resolve(ref, pkg);
  return own.ok ? own : lib.resolve(ref);
}

const copyActions = (actions: readonly PlayerAction[]): PlayerAction[] =>
  actions.map((a) => ({
    ...(a.character !== undefined ? { character: a.character } : {}),
    text: a.text,
    ...(a.speech !== undefined
      ? { speech: a.speech.map((sp) => ({ ...sp })) }
      : {}),
  }));

/**
 * Reads the latest written story, earlier summaries and this turn's actions
 * identically for functions and agents.
 */
export function readRuntimeStory(
  sub: Draft,
  now: readonly PlayerAction[] = [],
): RuntimeStory | undefined {
  const last = sub.state.stories.at(-1);
  if (!last) return undefined;
  const earlier = sub.state.stories.slice(0, -1).flatMap((s) => {
    const summary = sub.state.summaries.get(s.turn);
    return summary !== undefined ? [{ turn: s.turn, summary }] : [];
  });
  return {
    turn: last.turn,
    actions: copyActions(last.actions),
    text: last.text,
    earlier,
    now: copyActions(now),
  };
}

/** Emits player-facing `notice` and next-turn `tell` from a runtime object result. */
export function emitReturnMessages(sub: Draft, rt: Runtime, value: Json): void {
  if (!isRecord(value)) return;
  const notice = typeof value.notice === "string" ? value.notice.trim() : "";
  if (notice) {
    sub.push({
      type: "notice",
      from: rt.ref,
      text: notice.slice(0, MAX_NOTICE),
    });
  }
  const tell = typeof value.tell === "string" ? value.tell.trim() : "";
  if (tell) {
    sub.push({
      type: "tell",
      from: rt.ref,
      text: tell.slice(0, MAX_TELL),
      // Tells emitted before this turn's story (e.g. a `call` runtime) are delivered next turn.
      ...(hasStoryThisTurn(sub) ? {} : { nextTurn: true as const }),
    });
  }
}
