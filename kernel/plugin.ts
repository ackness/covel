import type { z } from "zod";
import type { Client, Contract, Json, Methods } from "./contract.ts";
import type { Block } from "./contracts.ts";

export type Use = { contract: Contract; mode: "one" | "optional" | "list" };

type UseSpec = Contract<any> | { contract: Contract<any>; mode: "optional" | "list" };

/** The plugin works without a provider; `ctx.use.x` is then undefined. */
export function optional<M extends Methods>(contract: Contract<M>) {
  return { contract, mode: "optional" as const };
}

/** Collects every provider. */
export function list<M extends Methods>(contract: Contract<M>) {
  return { contract, mode: "list" as const };
}

type ClientOf<U> = U extends Contract<infer M>
  ? Client<M>
  : U extends { contract: Contract<infer M>; mode: "optional" }
    ? Client<M> | undefined
    : U extends { contract: Contract<infer M>; mode: "list" }
      ? Client<M>[]
      : never;

/** Append-only state: the kernel stores one item per change, never the list again. */
export type AppendOnly<T extends z.ZodType> = { appendOnly: true; item: T };
export function appendOnly<T extends z.ZodType>(item: T): AppendOnly<T> {
  return { appendOnly: true, item };
}

/** Every plain state value needs a default, so a new game has a state without setup code. */
export type StateSpec = Record<string, z.ZodDefault<any> | AppendOnly<any>>;

type ValueOf<S> = S extends AppendOnly<infer T> ? z.output<T>[] : S extends z.ZodType ? z.output<S> : never;
type ItemOf<S> = S extends AppendOnly<infer T> ? z.input<T> : never;

export type Ctx<U = {}, S extends StateSpec = {}> = {
  use: { [K in keyof U]: ClientOf<U[K]> };
  state: {
    get<K extends keyof S & string>(key: K): Promise<ValueOf<S[K]>>;
    set<K extends keyof S & string>(key: K, value: ValueOf<S[K]>): Promise<void>;
    append<K extends keyof S & string>(key: K, item: ItemOf<S[K]>): Promise<void>;
  };
  /** Add something to the story. */
  show(block: Block): Promise<void>;
  /** Text shown while the step is still running; it is not saved. */
  preview(text: string): Promise<void>;
  /** This plugin's settings in this game. */
  settings: Record<string, Json>;
  /** A number from 0 up to 1. Store what it decided, so replaying needs no dice. */
  random(): number;
};

type Implementation<M extends Methods, C> = {
  [K in keyof M]: (input: z.output<M[K]["input"]>, ctx: C) => Promise<z.input<M[K]["output"]>>;
};

export type Plugin = {
  id: string;
  scope: "game" | "host";
  uses: Record<string, Use>;
  state: StateSpec;
  provides: ReadonlyMap<
    string,
    { contract: Contract; methods: Record<string, (input: any, ctx: any) => Promise<unknown>> }
  >;
};

export type PluginBuilder<U, S extends StateSpec> = Plugin & {
  provide<M extends Methods>(
    contract: Contract<M>,
    methods: Implementation<M, Ctx<U, S>>,
  ): PluginBuilder<U, S>;
};

export function definePlugin<
  const U extends Record<string, UseSpec> = {},
  const S extends StateSpec = {},
>(spec: { id: string; scope?: "game" | "host"; uses?: U; state?: S }): PluginBuilder<U, S> {
  if (!/^[a-z0-9-]+\.[a-z0-9-]+$/.test(spec.id)) throw new Error(`Bad plugin id: ${spec.id}`);
  const uses: Record<string, Use> = {};
  for (const [name, use] of Object.entries(spec.uses ?? {}))
    uses[name] = "mode" in use ? use : { contract: use, mode: "one" };
  const provides = new Map();
  const plugin: PluginBuilder<U, S> = {
    id: spec.id,
    scope: spec.scope ?? "game",
    uses,
    state: spec.state ?? {},
    provides,
    provide(contract, methods) {
      provides.set(contract.name, { contract, methods });
      return plugin;
    },
  };
  return plugin;
}
