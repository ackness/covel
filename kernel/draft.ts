import { fail, type Json } from "./contract.ts";
import type { Shown, Change, Step } from "./contracts.ts";

/** Ways back; they may leave an unfinished handoff behind, and are no action that could itself be undone. */
const NAVIGATION_CALLS = new Set(["kernel@1/goto", "kernel@1/undo"]);
export const isNavigationCall = (name: string): boolean => NAVIGATION_CALLS.has(name);
export const isNavigationStep = (step: Pick<Step, "call">): boolean => NAVIGATION_CALLS.has(step.call.name);

/** Follows parent links past navigation steps to the underlying content step (or null). */
export function resolveStep(steps: readonly Pick<Step, "parent" | "call">[], at: number | null): number | null {
  let cur = at;
  while (cur !== null && isNavigationStep(steps[cur]!)) cur = steps[cur]!.parent;
  return cur;
}

/** Precomputes resolved non-navigation step indices and real (non-navigation) parents in O(N). */
export function resolveParents(steps: readonly Pick<Step, "parent" | "call">[]): {
  resolved: (number | null)[];
  realParent: (number | null)[];
} {
  const n = steps.length, resolved = new Array<number | null>(n), realParent = new Array<number | null>(n);
  for (let i = 0; i < n; i++) {
    const step = steps[i]!, nav = isNavigationStep(step), p = step.parent === null ? null : resolved[step.parent]!;
    resolved[i] = nav ? p : i;
    realParent[i] = nav ? null : p;
  }
  return { resolved, realParent };
}

export type Lookup = (plugin: string, key: string) => Json | undefined;

function apply(value: Json | undefined, change: Change): Json {
  if (change.op === "set") return change.value;
  if (change.op === "append") return [...((value as Json[] | undefined) ?? []), change.value];
  const next: Record<string, Json> = { ...((value as Record<string, Json> | undefined) ?? {}) };
  if (change.op === "put") next[change.entry] = change.value;
  else delete next[change.entry];
  return next;
}

/** Changes that are not committed yet. Every call gets its own child, so a failed call leaves nothing. */
export class Draft {
  readonly changes: Change[] = [];
  readonly shows: Shown[] = [];
  private readonly base: Lookup;
  /** How many changes the parent had when this draft began. */
  private readonly start: number;

  constructor(base: Lookup, start = 0) {
    this.base = base;
    this.start = start;
  }

  get(plugin: string, key: string, before = this.changes.length): Json | undefined {
    let value = this.base(plugin, key);
    const limit = Math.min(before, this.changes.length);
    for (let i = 0; i < limit; i++) {
      const change = this.changes[i]!;
      if (change.plugin === plugin && change.key === key) value = apply(value, change);
    }
    return value;
  }

  /** Sees the state as it is now, not what calls beside it change later. */
  child(): Draft {
    const start = this.changes.length;
    return new Draft((plugin, key) => this.get(plugin, key, start), start);
  }

  absorb(child: Draft): void {
    // Only calls running side by side can get here; keeping the last one would lose the other.
    if (child.start < this.changes.length) {
      for (const ch of child.changes) {
        if (ch.op !== "set" && ch.op !== "put" && ch.op !== "del") continue;
        for (let i = child.start; i < this.changes.length; i++) {
          const c = this.changes[i]!;
          if (c.plugin !== ch.plugin || c.key !== ch.key) continue;
          if (ch.op === "set") throw fail("conflict", `Two calls changed ${ch.plugin}/${ch.key} at the same time`);
          if (c.op === "set" || ((c.op === "put" || c.op === "del") && c.entry === ch.entry))
            throw fail("conflict", `Two calls changed ${ch.plugin}/${ch.key}[${ch.entry}] at the same time`);
        }
      }
    }
    this.changes.push(...child.changes);
    this.shows.push(...child.shows);
  }
}

/** The stored steps of a game and the state at its last step. */
export class History {
  readonly steps: Step[] = [];
  private readonly depths: number[] = [];
  private state = new Map<string, Json>();

  constructor(steps: readonly Step[]) {
    for (const step of steps) this.keep(step);
    if (steps.length > 0) this.state = this.stateAt(steps.length - 1);
  }

  readonly get: Lookup = (plugin, key) => this.state.get(`${plugin}/${key}`);

  /** Number of steps along the active branch ending at `seq` (0 for step 0). */
  depth(seq = this.steps.length - 1): number {
    return seq >= 0 ? (this.depths[seq] ?? 0) : 0;
  }

  add(step: Step): void {
    const head = this.steps.length - 1;
    this.keep(step);
    if (step.parent === head) applyStep(this.state, step);
    else this.state = this.stateAt(step.seq); // It continues from an older step.
  }

  /** Keeps the step, for good: nobody who gets to see it can change it. */
  private keep(step: Step): void {
    const head = this.steps.length - 1;
    const parentIsEarlier = step.parent === null ? step.seq === 0 : step.parent < step.seq;
    if (step.seq !== head + 1 || !parentIsEarlier) throw fail("internal", `The save is damaged at step ${head + 1}`);
    this.steps.push(freeze(step));
    this.depths.push(step.parent === null ? 0 : this.depths[step.parent]! + 1);
  }

  private stateAt(seq: number): Map<string, Json> {
    const state = new Map<string, Json>();
    for (const step of this.line(seq)) applyStep(state, step);
    return state;
  }

  /** The state as it was after an older step. */
  at(seq: number): Lookup {
    const state = this.stateAt(seq);
    return (plugin, key) => state.get(`${plugin}/${key}`);
  }

  /** The steps from the start up to `seq`, without the ones that were left behind. */
  line(seq: number): Step[] {
    const line: Step[] = [];
    for (let at: number | null = seq; at !== null; ) {
      const step: Step | undefined = this.steps[at];
      if (!step) throw new Error(`No step ${at}`);
      line.push(step);
      at = step.parent;
    }
    return line.reverse();
  }
}

function applyStep(state: Map<string, Json>, step: Step): void {
  for (const change of step.changes) {
    const key = `${change.plugin}/${change.key}`;
    const prev = state.get(key);
    // These containers belong to this state alone; copying them at every step would take ever longer.
    if (change.op === "append" && Array.isArray(prev)) prev.push(change.value);
    else if (change.op === "put" && prev && typeof prev === "object" && !Array.isArray(prev)) (prev as Record<string, Json>)[change.entry] = change.value;
    else if (change.op === "del" && prev && typeof prev === "object" && !Array.isArray(prev)) delete (prev as Record<string, Json>)[change.entry];
    else state.set(key, apply(prev, change));
  }
}

function freeze<T>(value: T): T {
  if (typeof value === "object" && value) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value;
}
