/**
 * The working copy of one turn (or settle phase). Reads see its own changes,
 * every write goes through toJson, values.ts and the owning package's guard,
 * and a draft never touches the store.
 */
import { formatRef, parseRef, type Ref } from "../refs.js";
import type {
  Actor,
  AppliedChange,
  ChangeRequest,
  Item,
  Json,
  Library,
  LogEvent,
  PlayerAction,
  Problem,
  StateItem,
} from "../types.js";
import { applyChange, toJson } from "../values.js";
import type { GameState, TriggerStatus } from "./fold.js";
import {
  aboutItemsOf,
  allItemsOf,
  getItemByRef,
  packageOf,
  parseAgentRef,
  readStateWholeValue,
  resolveItem,
  traversePath,
} from "./resolve.js";

export type DraftChangeResult =
  | {
      readonly ok: true;
      readonly change: AppliedChange;
      readonly note?: string;
    }
  | { readonly ok: false; readonly reason: string; readonly problem?: Problem };

export interface ResolvedTarget {
  readonly state: StateItem;
  readonly key?: string;
  readonly path: readonly string[];
}

export interface Draft {
  readonly library: Library;
  readonly baseState: GameState;
  readonly values: ReadonlyMap<string, Json>;
  readonly eachValues: ReadonlyMap<string, ReadonlyMap<string, Json>>;
  readonly created: ReadonlyMap<string, Item>;
  readonly plan: string | undefined;
  readonly triggers: ReadonlyMap<string, TriggerStatus>;
  readonly events: readonly LogEvent[];
  readonly problems: readonly Problem[];

  get(
    stateRef: string,
    options?: {
      readonly from?: string;
      readonly lenient?: boolean;
      readonly isVisible?: (item: Item) => boolean;
    },
  ): Json | undefined;
  getWhole(stateItem: StateItem, charRef?: string): Json;
  resolveChangeTarget(
    by: Actor,
    stateText: string,
  ):
    | { readonly ok: true; readonly target: ResolvedTarget }
    | { readonly ok: false; readonly reason: string };
  change(by: Actor, request: ChangeRequest): DraftChangeResult;
  create(by: Actor, item: Item): void;
  setPlan(text: string): void;
  recordCall(by: Actor, ability: string, input: Json, output: Json): void;
  recordTrigger(trigger: string, status: "fired" | "reset", turn: number): void;
  tell(from: string, text: string): void;
  recordStory(
    actions: readonly PlayerAction[],
    text: string,
    choices: readonly string[],
  ): void;
  recordKept(storyTurn: number, summary: string): void;
  recordSettled(): void;
  triggerStatus(triggerRef: string): TriggerStatus;
  hasItem(ref: string): boolean;
  getItem(ref: string): Item | undefined;
  allItems(): Item[];
  about(ref: string): Item[];
  fork(): Draft;
  absorb(child: Draft): void;
}

const DEFAULT_TRIGGER_STATUS: TriggerStatus = {
  armed: true,
  firedEver: false,
};

function isAgent(by: Actor): boolean {
  return by.kind === "host" || by.kind === "keeper";
}

function ownerPackageOf(by: Actor): string | undefined {
  if (by.kind === "turnEnd") return by.ref;
  if (by.kind === "ability" || by.kind === "trigger") return packageOf(by.ref);
  return undefined;
}

/** Visibility filter for a given actor: hidden items look identical to unknown items. */
export function visibilityForActor(by: Actor): (item: Item) => boolean {
  if (by.kind === "keeper") {
    return (item) =>
      !item.secret && (item.type !== "state" || !item.byCode);
  }
  if (by.kind === "ability" || by.kind === "turnEnd") {
    const pkg = ownerPackageOf(by);
    return (item) => !item.secret || item.package === pkg;
  }
  return () => true;
}

function copyJson(value: Json): Json {
  const res = toJson(value);
  return res.ok ? res.value : null;
}

function formatHints(candidates: readonly string[]): string {
  return candidates.length > 0
    ? ` (did you mean: ${candidates.join(", ")})`
    : "";
}

function cloneEachMap(
  src: ReadonlyMap<string, ReadonlyMap<string, Json>>,
): Map<string, Map<string, Json>> {
  const out = new Map<string, Map<string, Json>>();
  for (const [stateRef, inner] of src) out.set(stateRef, new Map(inner));
  return out;
}

function sanitizeOperation(
  request: ChangeRequest,
):
  | { readonly ok: true; readonly op: Pick<ChangeRequest, "set" | "add" | "push" | "remove"> }
  | { readonly ok: false; readonly reason: string } {
  const op: {
    set?: Json;
    add?: number;
    push?: Json;
    remove?: Json;
  } = {};
  if (request.set !== undefined) {
    const clean = toJson(request.set);
    if (!clean.ok) return { ok: false, reason: `set ${clean.reason}` };
    op.set = clean.value;
  }
  if (request.add !== undefined) op.add = request.add;
  if (request.push !== undefined) {
    const clean = toJson(request.push);
    if (!clean.ok) return { ok: false, reason: `push ${clean.reason}` };
    op.push = clean.value;
  }
  if (request.remove !== undefined) {
    const clean = toJson(request.remove);
    if (!clean.ok) return { ok: false, reason: `remove ${clean.reason}` };
    op.remove = clean.value;
  }
  return { ok: true, op };
}

export function createDraft(library: Library, state: GameState): Draft {
  return buildDraft(
    library,
    state,
    new Map(state.values),
    cloneEachMap(state.eachValues),
    new Map(state.created),
    state.plan,
    new Map(state.triggers),
  );
}

function buildDraft(
  library: Library,
  baseState: GameState,
  values: Map<string, Json>,
  eachValues: Map<string, Map<string, Json>>,
  created: Map<string, Item>,
  initialPlan: string | undefined,
  triggers: Map<string, TriggerStatus>,
): Draft {
  let plan = initialPlan;
  const events: LogEvent[] = [];
  const problems: Problem[] = [];

  function setStateValue(
    stateRef: string,
    charRef: string | undefined,
    next: Json,
  ): void {
    if (charRef !== undefined) {
      let perChar = eachValues.get(stateRef);
      if (!perChar) {
        perChar = new Map<string, Json>();
        eachValues.set(stateRef, perChar);
      }
      perChar.set(charRef, next);
    } else {
      values.set(stateRef, next);
    }
  }

  function resolveChangeTarget(
    by: Actor,
    stateText: string,
  ):
    | { readonly ok: true; readonly target: ResolvedTarget }
    | { readonly ok: false; readonly reason: string } {
    const lenient = isAgent(by);
    const from = ownerPackageOf(by);
    const isVisible = visibilityForActor(by);
    // Keeper and cross-package code must never receive near-miss hints that could leak hidden items.
    const includeCandidates = by.kind === "host";

    const parsed: Ref | undefined = lenient
      ? parseAgentRef(stateText)
      : parseRef(stateText);
    if (!parsed)
      return { ok: false, reason: `invalid state reference "${stateText}"` };

    const rawStateName = parsed.package
      ? `${parsed.package}#${parsed.id}`
      : parsed.id;
    const stateRes = resolveItem(library, created, rawStateName, {
      ...(from ? { from } : {}),
      lenient,
      isVisible,
      includeCandidates,
      expectedType: "state",
    });
    if (!stateRes.ok) {
      if (stateRes.reason === "ambiguous")
        return {
          ok: false,
          reason:
            stateRes.candidates.length > 0
              ? `ambiguous state "${rawStateName}"; use one of: ${stateRes.candidates.join(", ")}`
              : `ambiguous state "${rawStateName}"`,
        };
      return {
        ok: false,
        reason: `unknown state "${rawStateName}"${formatHints(stateRes.candidates)}`,
      };
    }

    const item = getItemByRef(library, created, stateRes.ref);
    if (!item || !isVisible(item))
      return { ok: false, reason: `unknown state "${rawStateName}"` };
    if (item.type !== "state")
      return {
        ok: false,
        reason: `"${item.ref}" is a ${item.type}, not a state`,
      };

    let charRef: string | undefined;
    if (item.each === "character") {
      if (!parsed.key)
        return {
          ok: false,
          reason: `state "${item.ref}" is per character; write ${item.ref}[character]`,
        };
      if (parsed.key === "*")
        return {
          ok: false,
          reason: `state "${item.ref}" needs one character in [...], not "*"`,
        };
      const charRes = resolveItem(library, created, parsed.key, {
        ...(from ? { from } : {}),
        lenient,
        isVisible,
        includeCandidates,
        expectedType: "character",
      });
      if (!charRes.ok) {
        if (charRes.reason === "ambiguous")
          return {
            ok: false,
            reason:
              charRes.candidates.length > 0
                ? `ambiguous character "${parsed.key}"; use one of: ${charRes.candidates.join(", ")}`
                : `ambiguous character "${parsed.key}"`,
          };
        return {
          ok: false,
          reason: `unknown character "${parsed.key}"${formatHints(charRes.candidates)}`,
        };
      }
      const charItem = getItemByRef(library, created, charRes.ref);
      if (!charItem || !isVisible(charItem))
        return { ok: false, reason: `unknown character "${parsed.key}"` };
      if (charItem.type !== "character")
        return {
          ok: false,
          reason: `"${charItem.ref}" is a ${charItem.type}, not a character`,
        };
      charRef = charItem.ref;
    } else if (parsed.key) {
      return {
        ok: false,
        reason: `state "${item.ref}" is not per character; remove [${parsed.key}]`,
      };
    }

    return {
      ok: true,
      target: {
        state: item,
        ...(charRef ? { key: charRef } : {}),
        path: parsed.path,
      },
    };
  }

  return {
    library,
    baseState,
    values,
    eachValues,
    created,
    get plan() {
      return plan;
    },
    triggers,
    events,
    problems,

    get(stateRef, options = {}) {
      const isVisible = options.isVisible ?? (() => true);
      const parsed = options.lenient
        ? parseAgentRef(stateRef)
        : parseRef(stateRef);
      if (!parsed) return undefined;
      const rawStateName = parsed.package
        ? `${parsed.package}#${parsed.id}`
        : parsed.id;
      const stateRes = resolveItem(library, created, rawStateName, {
        ...(options.from ? { from: options.from } : {}),
        lenient: options.lenient ?? false,
        isVisible,
        includeCandidates: false,
        expectedType: "state",
      });
      if (!stateRes.ok) return undefined;
      const item = getItemByRef(library, created, stateRes.ref);
      if (!item || item.type !== "state" || !isVisible(item)) return undefined;

      let charRef: string | undefined;
      if (item.each === "character") {
        if (!parsed.key || parsed.key === "*") return undefined;
        const charRes = resolveItem(library, created, parsed.key, {
          ...(options.from ? { from: options.from } : {}),
          lenient: options.lenient ?? false,
          isVisible,
          includeCandidates: false,
          expectedType: "character",
        });
        if (!charRes.ok) return undefined;
        const charItem = getItemByRef(library, created, charRes.ref);
        if (!charItem || charItem.type !== "character" || !isVisible(charItem))
          return undefined;
        charRef = charItem.ref;
      } else if (parsed.key) {
        return undefined;
      }

      const whole = readStateWholeValue(item, values, eachValues, charRef);
      return parsed.path.length === 0
        ? whole
        : traversePath(whole, parsed.path);
    },

    getWhole(stateItem, charRef) {
      return readStateWholeValue(stateItem, values, eachValues, charRef);
    },

    resolveChangeTarget,

    change(by, request) {
      const resolved = resolveChangeTarget(by, request.state);
      if (!resolved.ok) return resolved;

      const { state: stateItem, key: charRef, path } = resolved.target;
      if (stateItem.byCode && ownerPackageOf(by) !== stateItem.package) {
        return {
          ok: false,
          reason: `state "${stateItem.ref}" can only be changed by code or triggers of package "${stateItem.package}"`,
        };
      }

      const why = request.why.trim();
      if (!why) return { ok: false, reason: "a change must say why" };

      const opRes = sanitizeOperation(request);
      if (!opRes.ok) return opRes;

      const before = copyJson(
        readStateWholeValue(stateItem, values, eachValues, charRef),
      );
      const applied = applyChange(stateItem.spec, before, path, opRes.op);
      if (!applied.ok) {
        const label = formatRef({
          package: stateItem.package,
          id: stateItem.id,
          ...(charRef ? { key: charRef } : {}),
          path,
        });
        return { ok: false, reason: `${label}: ${applied.reason}` };
      }

      const after = copyJson(applied.value);
      const appliedChange: AppliedChange = {
        state: stateItem.ref,
        ...(charRef ? { key: charRef } : {}),
        path: [...path],
        before,
        after,
        why,
      };

      const guard = library.guards.get(stateItem.package);
      if (guard) {
        let refusal: string | undefined;
        try {
          // Hand fresh copies to the guard so it cannot mutate stored values.
          refusal = guard({
            ...appliedChange,
            path: [...path],
            before: copyJson(before),
            after: copyJson(after),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const problem: Problem = {
            level: "error",
            code: "guard-error",
            package: stateItem.package,
            item: stateItem.ref,
            message: `Guard for package "${stateItem.package}" threw while checking "${stateItem.ref}": ${msg}`,
          };
          problems.push(problem);
          return {
            ok: false,
            reason: `guard for "${stateItem.ref}" failed`,
            problem,
          };
        }
        if (typeof refusal === "string" && refusal.length > 0) {
          return { ok: false, reason: refusal };
        }
      }

      setStateValue(stateItem.ref, charRef, after);
      events.push({ type: "change", by, change: appliedChange });
      return {
        ok: true,
        change: appliedChange,
        ...(applied.note ? { note: applied.note } : {}),
      };
    },

    create(by, item) {
      created.set(item.ref, item);
      events.push({ type: "create", by, item });
    },

    setPlan(text) {
      plan = text;
      events.push({ type: "plan", text });
    },

    recordCall(by, ability, input, output) {
      events.push({
        type: "call",
        by,
        ability,
        input: copyJson(input),
        output: copyJson(output),
      });
    },

    recordTrigger(trigger, status, turn) {
      const prev = triggers.get(trigger);
      if (status === "fired") {
        triggers.set(trigger, {
          armed: false,
          firedEver: true,
          lastFiredTurn: turn,
        });
      } else {
        triggers.set(trigger, {
          armed: true,
          firedEver: prev?.firedEver ?? false,
          ...(prev?.lastFiredTurn !== undefined
            ? { lastFiredTurn: prev.lastFiredTurn }
            : {}),
        });
      }
      events.push({ type: "trigger", trigger, status });
    },

    tell(from, text) {
      events.push({ type: "tell", from, text });
    },

    recordStory(actions, text, choices) {
      events.push({ type: "story", actions, text, choices });
    },

    recordKept(storyTurn, summary) {
      events.push({ type: "kept", turn: storyTurn, summary });
    },

    recordSettled() {
      events.push({ type: "settled" });
    },

    triggerStatus(triggerRef) {
      return triggers.get(triggerRef) ?? DEFAULT_TRIGGER_STATUS;
    },

    hasItem(ref) {
      return library.items.has(ref) || created.has(ref);
    },

    getItem(ref) {
      return getItemByRef(library, created, ref);
    },

    allItems() {
      return allItemsOf(library, created);
    },

    about(ref) {
      return aboutItemsOf(library, created, ref);
    },

    fork() {
      return buildDraft(
        library,
        baseState,
        new Map(values),
        cloneEachMap(eachValues),
        new Map(created),
        plan,
        new Map(triggers),
      );
    },

    absorb(child) {
      for (const event of child.events) {
        if (event.type === "change") {
          setStateValue(event.change.state, event.change.key, event.change.after);
        } else if (event.type === "create") {
          created.set(event.item.ref, event.item);
        } else if (event.type === "plan") {
          plan = event.text;
        } else if (event.type === "trigger") {
          const status = child.triggers.get(event.trigger);
          if (status) triggers.set(event.trigger, status);
        }
        events.push(event);
      }
      for (const problem of child.problems) problems.push(problem);
    },
  };
}
