/**
 * The working copy of one turn (or settle phase). Reads see its own changes,
 * every write goes through values.ts and the owning package's guard, and a
 * draft never touches the store.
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
import { applyChange } from "../values.js";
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

  /** Reads a state value (optionally with [character] and .path), seeing draft changes. */
  get(
    stateRef: string,
    options?: { readonly from?: string; readonly lenient?: boolean },
  ): Json | undefined;
  /** Reads the whole value of a known StateItem (and optional character ref). */
  getWhole(stateItem: StateItem, charRef?: string): Json;
  /** Resolves a state request target (used for overlap checks before changing). */
  resolveChangeTarget(
    by: Actor,
    stateText: string,
  ):
    | { readonly ok: true; readonly target: ResolvedTarget }
    | { readonly ok: false; readonly reason: string };
  /** Validates, checks permissions & guard, applies values.ts, and appends a change event. */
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
  recordKept(summary: string): void;
  triggerStatus(triggerRef: string): TriggerStatus;
  hasItem(ref: string): boolean;
  getItem(ref: string): Item | undefined;
  allItems(): Item[];
  about(ref: string): Item[];
  /** Creates an isolated child draft that sees current changes without mutating this draft. */
  fork(): Draft;
  /** Commits a forked child draft's events and problems into this draft. */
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
  return by.kind === "ability" || by.kind === "trigger"
    ? packageOf(by.ref)
    : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatCandidates(candidates: readonly string[]): string {
  return candidates.length > 0 ? ` (did you mean: ${candidates.join(", ")})` : "";
}

function cloneEachMap(
  src: ReadonlyMap<string, ReadonlyMap<string, Json>>,
): Map<string, Map<string, Json>> {
  const out = new Map<string, Map<string, Json>>();
  for (const [stateRef, inner] of src) out.set(stateRef, new Map(inner));
  return out;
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

  function applyEventToOverlay(event: LogEvent, turn: number): void {
    switch (event.type) {
      case "change":
        setStateValue(event.change.state, event.change.key, event.change.after);
        break;
      case "create":
        created.set(event.item.ref, event.item);
        break;
      case "plan":
        plan = event.text;
        break;
      case "trigger": {
        const prev = triggers.get(event.trigger);
        if (event.status === "fired") {
          triggers.set(event.trigger, {
            armed: false,
            firedEver: true,
            lastFiredTurn: turn,
          });
        } else {
          triggers.set(event.trigger, {
            armed: true,
            firedEver: prev?.firedEver ?? false,
            ...(prev?.lastFiredTurn !== undefined
              ? { lastFiredTurn: prev.lastFiredTurn }
              : {}),
          });
        }
        break;
      }
      case "call":
      case "tell":
      case "story":
      case "kept":
        break;
    }
  }

  function resolveChangeTarget(
    by: Actor,
    stateText: string,
  ):
    | { readonly ok: true; readonly target: ResolvedTarget }
    | { readonly ok: false; readonly reason: string } {
    const lenient = isAgent(by);
    const includeSecrets = by.kind !== "keeper";
    const from = ownerPackageOf(by);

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
      includeSecrets,
      expectedType: "state",
    });
    if (!stateRes.ok) {
      if (stateRes.reason === "ambiguous")
        return {
          ok: false,
          reason: `ambiguous state "${rawStateName}"; use one of: ${stateRes.candidates.join(", ")}`,
        };
      return {
        ok: false,
        reason: `unknown state "${rawStateName}"${formatCandidates(stateRes.candidates)}`,
      };
    }

    const item = getItemByRef(library, created, stateRes.ref);
    if (!item || (!includeSecrets && item.secret))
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
        includeSecrets,
        expectedType: "character",
      });
      if (!charRes.ok) {
        if (charRes.reason === "ambiguous")
          return {
            ok: false,
            reason: `ambiguous character "${parsed.key}"; use one of: ${charRes.candidates.join(", ")}`,
          };
        return {
          ok: false,
          reason: `unknown character "${parsed.key}"${formatCandidates(charRes.candidates)}`,
        };
      }
      const charItem = getItemByRef(library, created, charRes.ref);
      if (!charItem || (!includeSecrets && charItem.secret))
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

  const draft: Draft = {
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
        expectedType: "state",
      });
      if (!stateRes.ok) return undefined;
      const item = getItemByRef(library, created, stateRes.ref);
      if (!item || item.type !== "state") return undefined;

      let charRef: string | undefined;
      if (item.each === "character") {
        if (!parsed.key || parsed.key === "*") return undefined;
        const charRes = resolveItem(library, created, parsed.key, {
          ...(options.from ? { from: options.from } : {}),
          lenient: options.lenient ?? false,
          expectedType: "character",
        });
        if (!charRes.ok) return undefined;
        const charItem = getItemByRef(library, created, charRes.ref);
        if (!charItem || charItem.type !== "character") return undefined;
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

      // byCode states can only be changed by abilities and triggers of their owning package.
      if (stateItem.byCode) {
        const actorPkg = ownerPackageOf(by);
        if (actorPkg !== stateItem.package) {
          return {
            ok: false,
            reason: `state "${stateItem.ref}" can only be changed by abilities or triggers of package "${stateItem.package}"`,
          };
        }
      }

      const why = request.why.trim();
      if (!why) {
        return { ok: false, reason: "a change must say why" };
      }

      const before = readStateWholeValue(stateItem, values, eachValues, charRef);
      const applied = applyChange(stateItem.spec, before, path, request);
      if (!applied.ok) {
        const label = formatRef({
          package: stateItem.package,
          id: stateItem.id,
          ...(charRef ? { key: charRef } : {}),
          path,
        });
        return { ok: false, reason: `${label}: ${applied.reason}` };
      }

      const appliedChange: AppliedChange = {
        state: stateItem.ref,
        ...(charRef ? { key: charRef } : {}),
        path,
        before,
        after: applied.value,
        why,
      };

      const guard = library.guards.get(stateItem.package);
      if (guard) {
        let refusal: string | undefined;
        try {
          refusal = guard(appliedChange);
        } catch (err) {
          const problem: Problem = {
            level: "error",
            code: "guard-error",
            package: stateItem.package,
            item: stateItem.ref,
            message: `Guard for package "${stateItem.package}" threw while checking "${stateItem.ref}": ${errorMessage(err)}`,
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

      setStateValue(stateItem.ref, charRef, applied.value);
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
      events.push({ type: "call", by, ability, input, output });
    },

    recordTrigger(trigger, status, turn) {
      const event: LogEvent = { type: "trigger", trigger, status };
      applyEventToOverlay(event, turn);
      events.push(event);
    },

    tell(from, text) {
      events.push({ type: "tell", from, text });
    },

    recordStory(actions, text, choices) {
      events.push({ type: "story", actions, text, choices });
    },

    recordKept(summary) {
      events.push({ type: "kept", summary });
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
        if (event.type === "trigger") {
          const status = child.triggers.get(event.trigger);
          if (status) triggers.set(event.trigger, status);
        } else {
          applyEventToOverlay(event, baseState.turn);
        }
        events.push(event);
      }
      for (const problem of child.problems) {
        problems.push(problem);
      }
    },
  };

  return draft;
}
