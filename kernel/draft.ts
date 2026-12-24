import { fail, type Json } from "./contract.ts";
import type { Shown, Change, Step } from "./contracts.ts";

export type Lookup = (plugin: string, key: string) => Json | undefined;

function apply(value: Json | undefined, change: Change): Json {
  if (change.op === "set") return change.value;
  return [...((value as Json[] | undefined) ?? []), change.value];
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
    for (const change of this.changes.slice(0, before))
      if (change.plugin === plugin && change.key === key) value = apply(value, change);
    return value;
  }

  /** Sees the state as it is now, not what calls beside it change later. */
  child(): Draft {
    const start = this.changes.length;
    return new Draft((plugin, key) => this.get(plugin, key, start), start);
  }

  absorb(child: Draft): void {
    // Only calls running side by side can get here; keeping the last one would lose the other.
    const meanwhile = this.changes.slice(child.start);
    for (const { plugin, key, op } of child.changes)
      if (op === "set" && meanwhile.some((c) => c.plugin === plugin && c.key === key))
        throw fail("conflict", `Two calls changed ${plugin}/${key} at the same time`);
    this.changes.push(...child.changes);
    this.shows.push(...child.shows);
  }
}

/** The stored steps of a game and the state at its last step. */
export class History {
  readonly steps: Step[] = [];
  private state = new Map<string, Json>();

  constructor(steps: readonly Step[]) {
    for (const step of steps) this.keep(step);
    if (steps.length > 0) this.state = this.stateAt(steps.length - 1);
  }

  readonly get: Lookup = (plugin, key) => this.state.get(`${plugin}/${key}`);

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
    const list = state.get(key) as Json[] | undefined;
    // This list belongs to this state alone; copying it at every step would take ever longer.
    if (change.op === "append" && list) list.push(change.value);
    else state.set(key, apply(list, change));
  }
}

function freeze<T>(value: T): T {
  if (typeof value === "object" && value) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value;
}
