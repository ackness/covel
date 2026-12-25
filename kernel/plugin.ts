import type { z } from "zod";
import type { Client, Contract, Json, Methods } from "./contract.ts";
import type { BlockInput } from "./contracts.ts";
import type { Values } from "./texts.ts";

/**
 * Everybody who provides this contract, in the order of the game's plugins: nobody, one or many.
 * This is also how a plugin tells others that something happened, inside the same step.
 */
export function every<M extends Methods>(contract: Contract<M>) {
  return { every: contract };
}

type Use = Contract<any> | { every: Contract<any> };

type ClientOf<U> = U extends Contract<infer M> ? Client<M> : U extends { every: Contract<infer M> } ? Client<M>[] : never;

/** Append-only state: the kernel stores one item per change, never the list again. */
export type AppendOnly<T extends z.ZodType> = { appendOnly: true; item: T };
export function appendOnly<T extends z.ZodType>(item: T): AppendOnly<T> {
  return { appendOnly: true, item };
}

/** Every plain state value needs a default, so a new game has a state without setup code. */
export type StateSpec = Record<string, z.ZodDefault<any> | AppendOnly<any>>;

type ValueOf<S> = S extends AppendOnly<infer T> ? z.output<T>[] : S extends z.ZodType ? z.output<S> : never;
type ItemOf<S> = S extends AppendOnly<infer T> ? z.input<T> : never;
type ListKey<S> = { [K in keyof S]: S[K] extends AppendOnly<any> ? K : never }[keyof S] & string;

/** What a world tells the plugin. Lists with `.meta({ grows: true })` can grow, and fields with `.meta({ player: true })` can change in a running game. */
export type SettingsSpec = z.ZodObject<any, any>;

export type Ctx<U = {}, S extends StateSpec = {}, G extends SettingsSpec | undefined = undefined> = {
  use: { [K in keyof U]: ClientOf<U[K]> };
  state: {
    get<K extends keyof S & string>(key: K): Promise<ValueOf<S[K]>>;
    set<K extends Exclude<keyof S & string, ListKey<S>>>(key: K, value: ValueOf<S[K]>): Promise<void>;
    append<K extends ListKey<S>>(key: K, item: ItemOf<S[K]>): Promise<void>;
  };
  /** Add something to the story. */
  show(block: BlockInput): Promise<void>;
  /** Text shown while the step is still running; it is not saved. */
  preview(text: string): Promise<void>;
  /** The language of this game, such as "en" or "zh-CN". */
  language: string;
  /** One of this plugin's texts in that language, for the model. For players, put the key in a block instead. */
  t(key: string, values?: Values): string;
  /** A short id such as "quest-k3f9". Say which ones are taken where a clash would matter. */
  id(word: string, taken?: (id: string) => boolean): string;
  /** This plugin's settings in this game. */
  settings: G extends SettingsSpec ? z.output<G> : {};
  /** Aborted when the player stops the step; for work that takes long. */
  signal: AbortSignal;
  /** A number from 0 up to 1. Store what it decided, so replaying needs no dice. */
  random(): number;
};

type Implementation<M extends Methods, C> = {
  [K in keyof M as M[K] extends { optional: true } ? never : K]: (input: z.output<M[K]["input"]>, ctx: C) => Promise<z.input<M[K]["output"]>>;
} & {
  [K in keyof M as M[K] extends { optional: true } ? K : never]?: (input: z.output<M[K]["input"]>, ctx: C) => Promise<z.input<M[K]["output"]>>;
};

export type Plugin = {
  id: string;
  scope: "game" | "host";
  uses: Record<string, { contract: Contract; every: boolean }>;
  state: StateSpec;
  settings?: SettingsSpec;
  /** Optional full settings check (used by sandboxed plugins whose Zod refinements live in the guest VM). */
  checkSettings?: (settings: Json, signal?: AbortSignal) => Promise<void>;
  provides: ReadonlyMap<
    string,
    { contract: Contract; methods: Record<string, (input: any, ctx: any) => Promise<unknown>> }
  >;
};

export type PluginBuilder<U, S extends StateSpec, G extends SettingsSpec | undefined = undefined> = Plugin & {
  provide<M extends Methods>(
    contract: Contract<M>,
    methods: Implementation<M, Ctx<U, S, G>>,
  ): PluginBuilder<U, S, G>;
};

export function definePlugin<
  const U extends Record<string, Use> = {},
  const S extends StateSpec = {},
  G extends SettingsSpec | undefined = undefined,
>(spec: { id: string; scope?: "game" | "host"; uses?: U; state?: S; settings?: G }): PluginBuilder<U, S, G> {
  if (!/^[a-z0-9-]+\.[a-z0-9-]+$/.test(spec.id)) throw new Error(`Bad plugin id: ${spec.id}`);
  const provides = new Map();
  const plugin: PluginBuilder<U, S, G> = {
    id: spec.id,
    scope: spec.scope ?? "game",
    uses: Object.fromEntries(
      Object.entries(spec.uses ?? {}).map(([name, use]: [string, Use]) => [
        name,
        "every" in use ? { contract: use.every, every: true } : { contract: use, every: false },
      ]),
    ),
    state: spec.state ?? {},
    settings: spec.settings,
    provides,
    provide(contract, methods) {
      if (provides.has(contract.name)) throw new Error(`${spec.id} provides ${contract.name} twice`);
      provides.set(contract.name, { contract, methods });
      return plugin;
    },
  };
  return plugin;
}
