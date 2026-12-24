import { z } from "zod";
import {
  fail,
  toFailure,
  type Caller,
  type Contract,
  type Failure,
  type Json,
  type Method,
  type Result,
} from "./contract.ts";
import {
  blockSchema,
  kernel as kernelContract,
  main,
  storage,
  view,
  type Block,
  type Step,
} from "./contracts.ts";
import { Draft, History } from "./draft.ts";
import type { Plugin } from "./plugin.ts";

export type GameEvent =
  | { type: "preview"; text: string }
  | { type: "step"; seq: number; parent: number | null; shows: Block[] }
  /** A step the kernel added by itself failed; resume() tries it again. */
  | { type: "failed"; error: Failure };

export type NewGame = {
  id: string;
  plugins: string[];
  /** The plugin that normally answers the player. */
  main: string;
  settings?: Record<string, Record<string, Json>>;
};

export type Game = {
  id: string;
  /** A player's call. Resolves after the steps that follow from it, but reports only on itself. */
  call(name: string, input: Json): Promise<Result>;
  /** Runs the step a handoff is still waiting for, if any. */
  resume(): Promise<Result | undefined>;
  views(): Promise<{ plugin: string; place: "panel" | "focus"; block: Block }[]>;
  /** The current line of the story, without the steps that were left behind. */
  steps(): readonly Step[];
  subscribe(listener: (event: GameEvent) => void): () => void;
};

export type Kernel = {
  create(game: NewGame): Promise<Game>;
  open(id: string): Promise<Game>;
};

const KERNEL = "kernel";

type Target = { plugin: Plugin; contract: Contract; method: string };

/** What one running call knows about the step it belongs to. */
type Frame = {
  draft: Draft;
  writable: boolean;
  /** The plugins on the way to this call, outermost first. */
  chain: readonly string[];
  /** Set by goto. */
  step: { continueFrom?: number };
  parent?: Frame;
  /** False once the call has ended. */
  open: boolean;
};

export function createKernel(options: {
  plugins: readonly Plugin[];
  random?: () => number;
  now?: () => Date;
}): Kernel {
  const random = options.random ?? Math.random;
  const now = options.now ?? (() => new Date());
  const installed = new Map<string, Plugin>();
  for (const plugin of options.plugins) {
    if (installed.has(plugin.id)) throw new Error(`Plugin ${plugin.id} is installed twice`);
    if (plugin.provides.has(kernelContract.name)) throw new Error(`${plugin.id} may not provide ${kernelContract.name}`);
    installed.set(plugin.id, plugin);
    for (const contract of Object.values(plugin.uses))
      if (contract.scope === "host" && plugin.scope !== "host")
        throw new Error(`${plugin.id} may not use ${contract.name}`);
  }
  const host = options.plugins.filter((p) => p.scope === "host");
  const open = new Map<string, Promise<Game>>();

  async function openGame(id: string, create?: NewGame): Promise<Game> {
    const existing = open.get(id);
    if (existing) {
      if (create) throw fail("conflict", `Game ${id} already exists`);
      return existing;
    }
    const game = loadGame(id, create);
    open.set(id, game);
    game.catch(() => open.delete(id));
    return game;
  }

  async function loadGame(id: string, create?: NewGame): Promise<Game> {
    const store = {
      read: () => hostCall(storage, "read", { game: id }) as Promise<Step[]>,
      append: (step: Step) => hostCall(storage, "append", { game: id, expected: step.seq, step }),
    };
    const history = new History(await store.read());
    if (create && history.steps.length > 0) throw fail("conflict", `Game ${id} already exists`);
    if (!create && history.steps.length === 0) throw fail("not_found", `No game ${id}`);

    const listeners = new Set<(event: GameEvent) => void>();
    const publish = (event: GameEvent) => {
      for (const listener of listeners)
        try {
          listener(event);
        } catch (error) {
          console.error("A listener failed", error); // The step is stored; a bad display cannot undo that.
        }
    };

    const active = (): Plugin[] => {
      const ids = (history.get(KERNEL, "plugins") as string[] | undefined) ?? [];
      return [...host, ...ids.map((pluginId) => find(pluginId))];
    };

    async function commit(step: Omit<Step, "v" | "seq" | "time">): Promise<void> {
      const full: Step = { v: 1, seq: history.steps.length, time: now().toISOString(), ...step };
      await store.append(full);
      history.add(full);
      publish({ type: "step", seq: full.seq, parent: full.parent, shows: full.shows });
    }

    /** Runs one method of one plugin on its own draft and hands the result up when it succeeds. */
    async function run({ plugin, contract, method: methodName }: Target, rawInput: unknown, parent: Frame): Promise<Json> {
      const method = contract.methods[methodName]!;
      if (method.effect === "write" && !parent.writable)
        throw fail("not_allowed", `${contract.name}/${methodName} cannot be called while reading`);
      const input = parse(method.input, rawInput, `${contract.name}/${methodName}`);
      const frame: Frame = {
        draft: parent.draft.child(),
        writable: parent.writable && method.effect === "write",
        chain: [...parent.chain, plugin.id],
        step: parent.step,
        parent,
        open: true,
      };
      if (parent.chain.length > 30) throw fail("internal", `Calls go in a circle: ${frame.chain.join(" > ")}`);
      const ctx = makeContext(plugin, frame);
      try {
        const handler = plugin.provides.get(contract.name)?.methods[methodName];
        if (!handler) throw fail("unavailable", `${plugin.id} does not implement ${contract.name}/${methodName}`);
        const output = parse(method.output, await handler(input, plugin === builtin ? frame : ctx), `result of ${contract.name}/${methodName}`);
        parent.draft.absorb(frame.draft);
        return output;
      } finally {
        frame.open = false;
      }
    }

    function makeContext(plugin: Plugin, frame: Frame) {
      const assertRunning = () => {
        for (let at: Frame | undefined = frame; at; at = at.parent)
          if (!at.open) throw fail("not_allowed", `${plugin.id} is no longer running; await every call`);
      };
      const change = (key: string, op: "set" | "append", value: unknown) => {
        assertRunning();
        if (!frame.writable) throw fail("not_allowed", `${plugin.id} cannot change state while reading`);
        const spec = plugin.state[key];
        if (!spec) throw fail("not_found", `${plugin.id} has no state "${key}"`);
        const list = "appendOnly" in spec;
        if (list !== (op === "append")) throw fail("not_allowed", `Use ${list ? "append" : "set"} for "${key}"`);
        const checked = parse(list ? spec.item : spec, value, `state ${plugin.id}/${key}`);
        frame.draft.changes.push({ plugin: plugin.id, key, op, value: checked });
      };
      const client = ({ name, methods }: Contract) =>
        Object.fromEntries(
          Object.keys(methods).map((method) => [
            method,
            async (input: unknown) => {
              assertRunning();
              const target = resolve(`${name}/${method}`, "plugin");
              // The provider's contract counts, not the copy this plugin brought along.
              if (target.contract.scope === "host" && plugin.scope !== "host")
                throw fail("not_allowed", `${plugin.id} may not use ${name}`);
              return run(target, input, frame);
            },
          ]),
        );
      return {
        use: Object.fromEntries(Object.entries(plugin.uses).map(([key, contract]) => [key, client(contract)])),
        state: {
          get: async (key: string) => {
            assertRunning();
            const spec = plugin.state[key];
            if (!spec) throw fail("not_found", `${plugin.id} has no state "${key}"`);
            const value = frame.draft.get(plugin.id, key);
            return copy(value === undefined ? ("appendOnly" in spec ? [] : spec.parse(undefined)) : value);
          },
          set: async (key: string, value: unknown) => change(key, "set", value),
          append: async (key: string, item: unknown) => change(key, "append", item),
        },
        show: async (block: Block) => {
          assertRunning();
          if (!frame.writable) throw fail("not_allowed", `${plugin.id} cannot add to the story while reading`);
          frame.draft.shows.push(parse(blockSchema, block, "block") as Block);
        },
        preview: async (text: string) => {
          assertRunning();
          if (!frame.writable) throw fail("not_allowed", `${plugin.id} cannot add to the story while reading`);
          publish({ type: "preview", text });
        },
        settings: copy(
          (frame.draft.get(KERNEL, "settings") as Record<string, Record<string, Json>> | undefined)?.[plugin.id] ?? {},
        ),
        random,
      };
    }

    /** Finds "contract@1/method" and checks who is calling. */
    function resolve(name: string, caller: Caller): Target {
      const slash = name.indexOf("/");
      const contractName = name.slice(0, slash);
      const method = name.slice(slash + 1);
      const found = [builtin, ...active()].filter((p) => p.provides.has(contractName));
      const plugin = contractName === main.name ? find(holder()) : found[0];
      if (!plugin) throw fail("unavailable", `Nothing provides ${name}`);
      if (contractName !== main.name && found.length > 1)
        throw fail("conflict", `Several plugins provide ${contractName}: ${found.map((p) => p.id).join(", ")}`);
      const { contract } = plugin.provides.get(contractName)!;
      if (!Object.hasOwn(contract.methods, method)) throw fail("not_found", `No method ${name}`);
      if (!(contract.methods[method]!.callers ?? ["plugin"]).includes(caller))
        throw fail("not_allowed", `A ${caller} cannot call ${name}`);
      return { plugin, contract, method };
    }

    const holder = () => history.get(KERNEL, "holder") as string;

    /** The kernel's own contract. Its methods get the frame itself, which no plugin ever sees. */
    const builtin: Plugin = {
      id: KERNEL,
      scope: "host",
      uses: {},
      state: {},
      provides: new Map([
        [
          kernelContract.name,
          {
            contract: kernelContract,
            methods: {
              goto: async ({ step }: { step: number }, frame: Frame) => {
                if (!history.steps[step]) throw fail("not_found", `No step ${step}`);
                frame.step.continueFrom = step;
                return null;
              },
              handoff: async ({ to, data }: { to?: string; data: Json }, frame: Frame) => {
                const current = frame.draft.get(KERNEL, "holder") as string;
                if (!frame.chain.includes(current))
                  throw fail("not_allowed", `Only ${current} can hand over now`);
                const next = to ?? (history.get(KERNEL, "main") as string);
                if (!active().some((p) => p.id === next && p.provides.has(main.name)))
                  throw fail("unavailable", `${next} cannot answer the player in this game`);
                frame.draft.changes.push(
                  { plugin: KERNEL, key: "holder", op: "set", value: next },
                  { plugin: KERNEL, key: "waiting", op: "set", value: { data } },
                );
                return null;
              },
              holder: async (_: null, frame: Frame) => frame.draft.get(KERNEL, "holder"),
              tools: async () =>
                active()
                  .flatMap((p) => [...p.provides.values()])
                  .flatMap(({ contract }) =>
                    Object.entries(contract.methods)
                      .filter(([, method]) => method.callers?.includes("model"))
                      .map(([name, method]) => ({
                        name: `${contract.name}/${name}`,
                        description: method.description ?? "",
                        input: z.toJSONSchema(method.input, { io: "input" }),
                      })),
                  )
                  // A fixed order keeps the provider's cache valid.
                  .sort((a, b) => (a.name < b.name ? -1 : 1)),
              useTool: async ({ name, input }: { name: string; input: Json }, frame: Frame) => {
                return run(resolve(name, "model"), input, frame);
              },
            },
          },
        ],
      ]),
    };

    function rootFrame(writable: boolean): Frame {
      return { draft: new Draft(history.get), writable, chain: [], step: {}, open: true };
    }

    /** One step: everything the call did is stored together, or not at all. */
    async function runStep(name: string, input: Json, from: Step["call"]["from"]): Promise<Result> {
      try {
        const target = resolve(name, "player");
        const frame = rootFrame(true);
        if (from.type === "kernel")
          frame.draft.changes.push({ plugin: KERNEL, key: "waiting", op: "set", value: null });
        const value = await run(target, input, frame);
        const jump = frame.step.continueFrom;
        await commit({
          parent: jump ?? history.steps.length - 1,
          call: { name, input, from },
          changes: jump === undefined ? frame.draft.changes : [],
          shows: jump === undefined ? frame.draft.shows : [],
        });
        return { ok: true, value };
      } catch (error) {
        return { ok: false, error: toFailure(error) };
      }
    }

    /** A handoff is stored as state, so this also continues after a crash or an undo. */
    async function runWaiting(): Promise<Result | undefined> {
      let last: Result | undefined;
      for (let count = 0; ; count++) {
        const waiting = history.get(KERNEL, "waiting") as { data: Json } | null | undefined;
        if (!waiting) return last;
        if (count === 10) return { ok: false, error: toFailure(fail("internal", "Plugins keep handing over to each other")) };
        last = await runStep(`${main.name}/respond`, { data: waiting.data }, { type: "kernel", id: KERNEL });
        if (!last.ok) return last;
      }
    }

    active(); // Refuse to open a game whose plugins are missing.
    let queue: Promise<unknown> = Promise.resolve();
    function enqueue<T>(task: () => Promise<T>): Promise<T> {
      const next = queue.then(task);
      queue = next.catch(() => undefined);
      return next;
    }

    if (create) {
      const wrong = create.plugins.find((p, i) => find(p).scope === "host" || create.plugins.indexOf(p) !== i);
      if (wrong) throw fail("invalid_input", `${wrong} is listed twice or runs with the program already`);
      for (const pluginId of create.plugins) checkUses(find(pluginId), create.plugins);
      if (!create.plugins.includes(create.main) || !find(create.main).provides.has(main.name))
        throw fail("invalid_input", `${create.main} cannot be the main plugin`);
      const initial: Record<string, Json> = {
        plugins: create.plugins,
        main: create.main,
        holder: create.main,
        settings: create.settings ?? {},
        waiting: { data: { reason: "start" } },
      };
      await commit({
        parent: null,
        call: { name: "kernel@1/create", input: null, from: { type: "kernel", id: KERNEL } },
        changes: Object.entries(initial).map(([key, value]) => ({ plugin: KERNEL, key, op: "set", value })),
        shows: [],
      });
    }

    return {
      id,
      call: (name, input) =>
        enqueue(async () => {
          try {
            const target = resolve(name, "player");
            if (target.contract.methods[target.method]!.effect === "read")
              return { ok: true, value: await run(target, input, rootFrame(false)) };
            // An unfinished handoff goes first; only goto may leave it behind.
            const unfinished = target.plugin === builtin ? undefined : await runWaiting();
            if (unfinished && !unfinished.ok) return unfinished;
          } catch (error) {
            return { ok: false, error: toFailure(error) };
          }
          const result = await runStep(name, input, { type: "player", id: "local" });
          const next = result.ok ? await runWaiting() : undefined;
          if (next && !next.ok) publish({ type: "failed", error: next.error });
          return result;
        }),
      resume: () => enqueue(runWaiting),
      views: () =>
        enqueue(async () => {
          const all = [];
          for (const plugin of active().filter((p) => p.provides.has(view.name))) {
            const target = { plugin, contract: view, method: "show" };
            const items = (await run(target, null, rootFrame(false))) as {
              place: "panel" | "focus";
              block: Block;
            }[];
            all.push(...items.map((item) => ({ plugin: plugin.id, ...item })));
          }
          return all;
        }),
      steps: () => history.line(history.steps.length - 1),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  }

  function find(id: string): Plugin {
    const plugin = installed.get(id);
    if (!plugin) throw fail("not_found", `Plugin ${id} is not installed`);
    return plugin;
  }

  function checkUses(plugin: Plugin, ids: readonly string[]): void {
    for (const contract of Object.values(plugin.uses)) {
      if (contract.name === kernelContract.name) continue;
      if (![...host, ...ids.map(find)].some((p) => p.provides.has(contract.name)))
        throw fail("unavailable", `${plugin.id} needs a plugin that provides ${contract.name}`);
    }
  }

  /** The kernel's own use of a host plugin, outside any game. */
  async function hostCall(contract: Contract, name: string, input: unknown): Promise<Json> {
    const provider = host.find((p) => p.provides.has(contract.name));
    const handler = provider?.provides.get(contract.name)?.methods[name];
    if (!handler) throw fail("unavailable", `Nothing provides ${contract.name}`);
    const method = contract.methods[name]!;
    return parse(method.output, await handler(parse(method.input, input, name), {}), `result of ${name}`);
  }

  return { create: (game) => openGame(game.id, game), open: (id) => openGame(id) };
}

const copy = <T>(value: T): T => structuredClone(value);

/** Only plain, checked JSON crosses a boundary. */
function parse(schema: Method["input"], value: unknown, what: string): Json {
  // Through JSON first: it drops undefined fields, and nothing is shared between plugins.
  const result = schema.safeParse(JSON.parse(JSON.stringify(value) ?? "null"));
  if (result.success) return result.data as Json;
  const issue = result.error.issues[0];
  throw fail("invalid_input", `Bad ${what}: ${issue?.path.join(".") || "value"} ${issue?.message}`);
}
