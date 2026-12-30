import { z } from "zod";
import { fail, toFailure, type Caller, type Contract, type Failure, type Json, type Method, type Result } from "./contract.ts";
import {
  blockSchema, debug, renderBlock, safeProp, kernel as kernelContract, main, stepSchema, storage, view,
  type Block, type BlockInput, type Place, type ReadableBlock, type Shown, type Step, type Text,
} from "./contracts.ts";
import { Draft, History, isNavigationCall, type Lookup } from "./draft.ts";
import type { Ctx, Plugin } from "./plugin.ts";
import { shortId } from "./id.ts";
import { canonicalLanguage, translate, type Texts, type Values } from "./texts.ts";

export type GameEvent =
  | { type: "preview"; text: string }
  | { type: "event"; plugin: string; kind: string; data: Json }
  | { type: "step"; seq: number; parent: number | null; shows: Shown[] }
  /** The stored game turned out to be different, so steps() has to be read again. */
  | { type: "reloaded" }
  /** A step the kernel added by itself failed; resume() tries it again. */
  | { type: "failed"; error: Failure };

type Update = z.output<typeof kernelContract.methods.change.input>;
const additions = kernelContract.methods.change.input.omit({ off: true }).strict();

export type NewGame = {
  origin?: Json;
  with?: z.input<typeof additions>[];
  id: string;
  plugins: string[];
  /** The plugin that normally answers the player. */
  main: string;
  /** The plugin that begins, such as one that asks who the player is; `main` when left out. */
  first?: string;
  /** The language of the story and of everything the model reads, as a BCP 47 tag; "en" when left out. */
  language?: string;
  settings?: Record<string, Record<string, Json>>;
};

export type PlayerMethod = {
  name: string;
  plugin: string;
  effect: "read" | "write";
  description?: string;
  input: Json;
  output: Json;
  conflict?: string[];
};

export type Game = {
  id: string;
  /**
   * A player's call. Resolves after the steps that follow from it, but reports only on itself.
   * Repeating a stored call with the same actor and request id returns the first result.
   * `seen` is the newest step the player knew of; if the game has gone on since, the call is refused.
   */
  call(name: string, input: Json, request?: string, seen?: number, actor?: string): Promise<Result>;
  /** Stop the running step, or cancel an actor's named request, including while queued. */
  stop(request?: string, actor?: string): void;
  canUndo(): boolean;
  /** Runs the step a handoff is still waiting for, if any. */
  resume(): Promise<Result | undefined>;
  views(viewer?: string): Promise<(Shown & { place: Place })[]>;
  /** Player-callable methods currently reachable on this game, sharing kernel routing rules. */
  methods(): PlayerMethod[];
  /** What could take part in this game, and what does. */
  plugins(): { id: string; on: boolean; provides: string[] }[];
  canChange(): boolean;
  /** Puts a block into words, in the reader's language or else in the language of the game. */
  render(shown: Shown, language?: string): ReadableBlock;
  /** The current line of the story, without the steps that were left behind. */
  steps(): readonly Step[];
  /** O(1) lookup of one stored frozen step by `seq`. */
  step(seq: number): Step | undefined;
  /** Every stored step of this game, including abandoned branches. */
  allSteps(): readonly Step[];
  subscribe(listener: (event: GameEvent) => void): () => void;
};

export type Kernel = {
  create(game: NewGame): Promise<Game>;
  open(id: string): Promise<Game>;
  /** Newest first. */
  list(): Promise<{ game: string; time: string; origin: Json; title?: string }[]>;
  /** Every step of a game, also those that were left behind: all there is to a saved game. */
  save(id: string): Promise<Step[]>;
  /** Makes a new game out of a saved one, after checking that it can be played here. */
  restore(id: string, steps: Step[]): Promise<Game>;
  /** Sets or clears a game's display title. */
  rename(id: string, title: string): Promise<void>;
  /** For good. Whoever still has the game open cannot go on. */
  remove(id: string): Promise<void>;
};

const KERNEL = "kernel";
const validIdentity = (id: string) => typeof id === "string" && /^[\w.-]{1,64}$/.test(id) && safeProp(id);
const noSettings = z.strictObject({});
const settingsSchema = z.record(z.string(), z.record(z.string(), z.json()));
type Settings = Record<string, Record<string, Json>>;

type Target = { plugin: Plugin; contract: Contract; method: string };

// A retry gets a fresh cancellation signal but belongs to the same uncommitted step.
const stepKeys = new WeakMap<AbortSignal, object>();
export const stepKey = (signal: AbortSignal): object => stepKeys.get(signal) ?? signal;

/** What one running call knows about the step it belongs to. */
type Frame = Pick<Ctx, "caller" | "actor" | "viewer" | "signal"> & {
  draft: Draft;
  writable: boolean;
  /** Committed history generation captured for snapshot-isolated reads. */
  readGen?: number;
  /** The plugins on the way to this call, outermost first. */
  chain: readonly string[];
  /** Shared by all calls in this step, including nested previews and events. */
  step: { continueFrom?: number; transient?: boolean; retry?: boolean };
  parent?: Frame;
  /** Numbers the calls for debugging. */
  id: number | null;
  /** False once the call has ended. */
  open: boolean;
};

export function createKernel(options: {
  plugins: readonly Plugin[];
  /** By plugin id. A new language is only more data here; no code names the languages. */
  texts?: Record<string, Texts>;
  random?: () => number;
}): Kernel {
  const random = options.random ?? Math.random;
  const textsOf = (plugin: string) => options.texts?.[plugin] ?? {};
  const installed = new Map<string, Plugin>();
  for (const plugin of options.plugins) {
    if (installed.has(plugin.id)) throw new Error(`Plugin ${plugin.id} is installed twice`);
    if (plugin.provides.has(kernelContract.name)) throw new Error(`${plugin.id} may not provide ${kernelContract.name}`);
    installed.set(plugin.id, plugin);
    for (const { contract } of Object.values(plugin.uses))
      if (contract.scope === "host" && plugin.scope !== "host")
        throw new Error(`${plugin.id} may not use ${contract.name}`);
  }
  const host = options.plugins.filter((p) => p.scope === "host");
  for (const { name } of [storage, debug])
    if (host.filter((p) => p.provides.has(name)).length > 1) throw new Error(`Several plugins provide ${name}`);
  type CachedGame = { game: Game; refresh(): Promise<boolean> };
  const open = new Map<string, Promise<CachedGame>>();

  async function openGame(id: string, create?: NewGame, saved?: Step[]): Promise<Game> {
    const existing = open.get(id);
    if (existing) {
      const cached = await existing;
      if (!await cached.refresh()) return openGame(id, create, saved);
      if (create || saved) throw fail("conflict", `Game ${id} already exists`);
      return cached.game;
    }
    const current = (): boolean => open.get(id) === entry;
    const entry = loadGame(id, current, create, saved);
    open.set(id, entry);
    entry.catch(() => { if (current()) open.delete(id); });
    return (await entry).game;
  }

  const readLog = (game: string) => hostCall(storage, "read", { game }) as Promise<z.output<typeof storage.methods.read.output>>;

  async function loadGame(gameId: string, current: () => boolean, create?: NewGame, saved?: Step[]): Promise<CachedGame> {
    const stored = await readLog(gameId);
    if ((create || saved) && stored.steps.length) throw fail("conflict", `Game ${gameId} already exists`);
    if (!create && !saved && !stored.steps.length) throw fail("not_found", `No game ${gameId}`);
    const generation = create || saved ? crypto.randomUUID() : stored.generation;
    const deleted = () => fail("not_found", `Game ${gameId} was deleted`);
    let history = new History(saved ?? stored.steps);
    let commitGen = 0;
    const lookup = (plugin: string, key: string) => history.get(plugin, key);

    const listeners = new Set<(event: GameEvent) => unknown>();
    const publish = (event: GameEvent) => {
      // The step is stored; a bad display cannot undo that, whether it fails now or later.
      for (const listener of listeners)
        (async () => listener(event))().catch((error) => console.error("A listener failed", error));
    };

    const active = (): Plugin[] => {
      const ids = (history.get(KERNEL, "plugins") as string[] | undefined) ?? [];
      return [...host, ...ids.map((pluginId) => find(pluginId))];
    };

    async function commit(step: Omit<Step, "v" | "seq" | "time">): Promise<void> {
      const call = { request: crypto.randomUUID() as string, ...plain(step.call) }; // Tells equal steps of two programs apart.
      const full = plain<Step>({ v: 1, seq: history.steps.length, time: new Date().toISOString(), ...step, call });
      try {
        await hostCall(storage, "append", { game: gameId, generation, expected: full.seq, step: full });
      } catch (error) {
        // It may be stored although the answer was an error, or another program was faster: the store decides.
        uncertain = true;
        await reload(full.seq === 0 ? error : undefined);
        if (same(history.steps[full.seq], full)) return;
        throw error;
      }
      history.add(full);
      commitGen++;
      publish({ type: "step", seq: full.seq, parent: full.parent, shows: full.shows });
    }

    let uncertain = false;
    async function reload(createError?: unknown): Promise<void> {
      if (!current()) throw deleted();
      if (!uncertain) return;
      const log = await readLog(gameId);
      if (!current()) throw deleted();
      if (!log.steps.length || log.generation !== generation) {
        open.delete(gameId);
        throw createError ?? deleted();
      }
      if (!same(log.steps, history.steps)) {
        const next = new History(log.steps);
        checkSetup(next.get); // Another program may know plugins that this one lacks.
        history = next;
        commitGen++;
        publish({ type: "reloaded" });
      }
      uncertain = false;
    }

    const debugging = host.some((p) => p.provides.has(debug.name));
    let calls = 0;

    async function run(target: Target, input: unknown, parent: Frame, caller: Caller): Promise<Json> {
      const id = calls++;
      if (!debugging) return execute(target, input, parent, id, caller);
      const time = new Date().toISOString();
      const step = history.steps.length;
      const started = performance.now();
      const record = (result: Result) =>
        hostCall(debug, "record", {
          time,
          game: gameId,
          step,
          id,
          parent: parent.id,
          plugin: target.plugin.id,
          name: `${target.contract.name}/${target.method}`,
          input,
          result,
          ms: Math.round(performance.now() - started),
        }).catch((error) => console.error("The debug plugin failed", error));
      try {
        const value = await execute(target, input, parent, id, caller);
        await record({ ok: true, value });
        return value;
      } catch (error) {
        await record({ ok: false, error: toFailure(error) });
        throw error;
      }
    }

    /** Runs one method of one plugin on its own draft and hands the result up when it succeeds. */
    async function execute({ plugin, contract, method: methodName }: Target, rawInput: unknown, parent: Frame, id: number, caller: Caller): Promise<Json> {
      const method = contract.methods[methodName]!;
      if (method.effect === "write" && !parent.writable)
        throw fail("not_allowed", `${contract.name}/${methodName} cannot be called while reading`);
      const input = parse(method.input, rawInput, `${contract.name}/${methodName}`);
      const frame: Frame = {
        ...parent,
        draft: parent.draft.child(),
        writable: parent.writable && method.effect === "write",
        caller,
        chain: [...parent.chain, plugin.id],
        parent,
        id,
      };
      if (parent.chain.length > 30) throw fail("internal", `Calls go in a circle: ${frame.chain.join(" > ")}`);
      try {
        const handler = plugin.provides.get(contract.name)?.methods[methodName];
        if (!handler) throw fail("unavailable", `${plugin.id} does not implement ${contract.name}/${methodName}`);
        const output = parse(method.output, await handler(input, plugin === builtin ? frame : makeContext(plugin, frame)), `result of ${contract.name}/${methodName}`);
        parent.draft.absorb(frame.draft);
        return output;
      } finally {
        frame.open = false;
      }
    }

    const parsedSettings = new Map<string, { raw: unknown; value: Json }>();
    function settingsOf(plugin: Plugin, frame: Frame): Json {
      if (!plugin.settings) return {};
      const all = frame.draft.get(KERNEL, "settings") as Settings;
      const raw = Object.hasOwn(all, plugin.id) ? all[plugin.id] : undefined;
      const cached = parsedSettings.get(plugin.id);
      if (cached && cached.raw === raw) return copy(cached.value);
      const value = parse(plugin.settings, raw ?? {}, `settings of ${plugin.id}`);
      parsedSettings.set(plugin.id, { raw, value });
      return copy(value);
    }

    function makeContext(plugin: Plugin, frame: Frame) {
      const assertRunning = () => {
        for (let at: Frame | undefined = frame; at; at = at.parent)
          if (!at.open) throw fail("not_allowed", `${plugin.id} is no longer running; await every call`);
        if (frame.readGen !== undefined && frame.readGen !== commitGen)
          throw fail("expired", "The game has gone on since; look again");
      };
      const fieldSpec = (key: string) => {
        const spec = plugin.state[key];
        if (!spec) throw fail("not_found", `${plugin.id} has no state "${key}"`);
        if (!("appendOnly" in spec || "keyed" in spec)) return spec;
        const value = history.get(plugin.id, key);
        if (value !== undefined &&
            (!value || typeof value !== "object" || Array.isArray(value) !== ("appendOnly" in spec)))
          throw fail("invalid_input", `Incompatible saved state for ${plugin.id}/${key}`);
        return spec;
      };
      const checkEntry = (key: string, entry: unknown): string => {
        if (typeof entry !== "string" || !safeProp(entry)) throw fail("invalid_input", `${plugin.id} state "${key}" has unsafe entry key`);
        return entry;
      };
      const change = (key: string, op: "set" | "append", value: unknown) => {
        assertRunning();
        if (!frame.writable) throw fail("not_allowed", `${plugin.id} cannot change state while reading`);
        const spec = fieldSpec(key);
        if ("keyed" in spec) throw fail("not_allowed", `Use put or del for "${key}"`);
        const list = "appendOnly" in spec;
        if (list !== (op === "append")) throw fail("not_allowed", `Use ${list ? "append" : "set"} for "${key}"`);
        const checked = parse(list ? spec.item : spec, value, `state ${plugin.id}/${key}`);
        frame.draft.changes.push({ plugin: plugin.id, key, op, value: checked });
      };
      const changeKeyed = (key: string, op: "put" | "del", rawEntry: unknown, value?: unknown) => {
        assertRunning();
        if (!frame.writable) throw fail("not_allowed", `${plugin.id} cannot change state while reading`);
        const spec = fieldSpec(key);
        if (!("keyed" in spec)) throw fail("not_allowed", `${key} is not a keyed map`);
        const entry = checkEntry(key, rawEntry);
        if (op === "put") {
          const checked = parse(spec.value, value, `state ${plugin.id}/${key}[${entry}]`);
          frame.draft.changes.push({ plugin: plugin.id, key, op: "put", entry, value: checked });
        } else {
          frame.draft.changes.push({ plugin: plugin.id, key, op: "del", entry, value: null });
        }
      };
      const client = ({ name, methods }: Contract, provider?: Plugin) =>
        Object.fromEntries(
          Object.keys(methods).map((method) => [
            method,
            async (input: unknown) => {
              assertRunning();
              const target = resolve(`${name}/${method}`, "plugin", provider);
              // The provider's contract counts, not the copy this plugin brought along.
              if (target.contract.scope === "host" && plugin.scope !== "host")
                throw fail("not_allowed", `${plugin.id} may not use ${name}`);
              return run(target, input, frame, "plugin");
            },
          ]),
        );
      return Object.defineProperties({
        caller: frame.caller,
        step: Object.freeze({
          seq: frame.writable ? history.steps.length : Math.max(0, history.steps.length - 1),
          depth: frame.writable ? history.depth() + 1 : history.depth(),
          ...(frame.step.retry && { retry: true }),
        }),
        language: language(),
        t: (key: string, values?: Values) => words(plugin.id, { key, values }, language()),
        use: Object.fromEntries(
          Object.entries(plugin.uses).map(([key, { contract, every }]) => [
            key,
            every ? providers(contract.name).map((provider) => client(contract, provider)) : client(contract),
          ]),
        ),
        state: {
          get: async (key: string) => {
            assertRunning();
            const spec = fieldSpec(key);
            const value = frame.draft.get(plugin.id, key);
            return copy(value === undefined ? ("appendOnly" in spec ? [] : "keyed" in spec ? {} : spec.parse(undefined)) : value);
          },
          len: async (key: string) => {
            assertRunning();
            const spec = fieldSpec(key);
            if (!("appendOnly" in spec)) throw fail("not_allowed", `${key} is not append-only`);
            const value = frame.draft.get(plugin.id, key) as Json[] | undefined;
            return value ? value.length : 0;
          },
          slice: async (key: string, start?: number, end?: number) => {
            assertRunning();
            const spec = fieldSpec(key);
            if (!("appendOnly" in spec)) throw fail("not_allowed", `${key} is not append-only`);
            if ((start !== undefined && !Number.isInteger(start)) || (end !== undefined && !Number.isInteger(end)))
              throw fail("invalid_input", `slice bounds for "${key}" must be integers`);
            const value = frame.draft.get(plugin.id, key) as Json[] | undefined;
            return value ? copy(value.slice(start, end)) : [];
          },
          entry: async (key: string, rawEntry: string) => {
            assertRunning();
            const spec = fieldSpec(key);
            if (!("keyed" in spec)) throw fail("not_allowed", `${key} is not a keyed map`);
            const entry = checkEntry(key, rawEntry);
            const value = frame.draft.get(plugin.id, key) as Record<string, Json> | undefined;
            return value && Object.hasOwn(value, entry) ? copy(value[entry]!) : undefined;
          },
          set: async (key: string, value: unknown) => change(key, "set", value),
          append: async (key: string, item: unknown) => change(key, "append", item),
          put: async (key: string, entry: string, value: unknown) => changeKeyed(key, "put", entry, value),
          del: async (key: string, entry: string) => changeKeyed(key, "del", entry),
        },
        show: async (block: BlockInput) => {
          assertRunning();
          if (!frame.writable) throw fail("not_allowed", `${plugin.id} cannot add to the story while reading`);
          // What can be chosen or submitted belongs in a view, where it goes when its time is over.
          if (block.type === "choices" || block.type === "form") throw fail("invalid_input", `${plugin.id} may only offer ${block.type} in ${view.name}`);
          const shown = { plugin: plugin.id, block: parse(blockSchema, block, "block") as Block };
          // Finds a missing text now, not when somebody reads the save.
          for (const reader of [language(), "en"]) render(shown, reader);
          frame.draft.shows.push(shown);
        },
        preview: async (text: string) => {
          assertRunning();
          if (!frame.writable) throw fail("not_allowed", `${plugin.id} cannot add to the story while reading`);
          frame.step.transient = true;
          publish({ type: "preview", text });
        },
        emit: async (kind: string, data: Json) => {
          assertRunning();
          if (!frame.writable) throw fail("not_allowed", `${plugin.id} cannot emit events while reading`);
          if (typeof kind !== "string" || !kind.trim()) throw fail("invalid_input", "Event kind must be a non-empty string");
          frame.step.transient = true;
          publish({ type: "event", plugin: plugin.id, kind, data: plain(data) });
        },
        settings: settingsOf(plugin, frame),
        signal: frame.signal,
        random,
        id: (word: string, taken?: (id: string) => boolean) => shortId(word, taken, random),
      }, {
        actor: { value: frame.actor, enumerable: true },
        viewer: { value: frame.viewer, enumerable: true },
      });
    }

    const providers = (contract: string) => [builtin, ...active()].filter((p) => p.provides.has(contract));
    const schemaJson = (schema: z.ZodType, io: "input" | "output"): Json =>
      plain(z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Json);

    function listPlayerMethods(): PlayerMethod[] {
      const byContract = new Map<string, Plugin[]>();
      for (const plugin of [builtin, ...active()]) {
        for (const contractName of plugin.provides.keys()) {
          const list = byContract.get(contractName);
          if (list) list.push(plugin);
          else byContract.set(contractName, [plugin]);
        }
      }
      const out: PlayerMethod[] = [];
      for (const [contractName, found] of byContract) {
        const isMain = contractName === main.name;
        const target = isMain ? find(holder()) : found[0];
        if (!target || !target.provides.has(contractName)) continue;
        const conflict = !isMain && found.length > 1 ? found.map((p) => p.id) : undefined;
        const { contract, methods: impl } = target.provides.get(contractName)!;
        for (const [methodName, spec] of Object.entries(contract.methods)) {
          if (!(spec.callers ?? ["plugin"]).includes("player")) continue;
          if (!conflict && typeof impl[methodName] !== "function") continue;
          if (conflict && !found.some((p) => typeof p.provides.get(contractName)?.methods[methodName] === "function")) continue;
          out.push({
            name: `${contractName}/${methodName}`,
            plugin: target.id,
            effect: spec.effect,
            ...(spec.description ? { description: spec.description } : {}),
            input: schemaJson(spec.input, "input"),
            output: schemaJson(spec.output, "output"),
            ...(conflict ? { conflict } : {}),
          });
        }
      }
      return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }

    /** Finds "contract@1/method" and checks who is calling. A contract with several providers needs to be told which one. */
    function resolve(name: string, caller: Caller, provider?: Plugin): Target {
      const slash = name.indexOf("/");
      const contractName = name.slice(0, slash);
      const method = name.slice(slash + 1);
      const found = provider ? [provider] : providers(contractName);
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

    const language = () => history.get(KERNEL, "language") as string;

    function words(plugin: string, text: Text, reader: string): string {
      if (typeof text === "string") return text;
      const found = translate(textsOf(plugin), reader, text.key, text.values);
      if (found === undefined) throw fail("not_found", `${plugin} has no text "${text.key}"`);
      return found;
    }

    const render = ({ plugin, block }: Shown, reader = language()): ReadableBlock =>
      renderBlock(block, (text) => words(plugin, text, reader));

    /** A tool as the model reads it. The provider may translate the contract's descriptions. */
    function describeTool(plugin: string, name: string, method: Method) {
      const localize = (path: string, english: string | undefined) =>
        translate(textsOf(plugin), language(), path) ?? english ?? "";
      const input = z.toJSONSchema(takesNothing(method) ? z.object({}) : method.input, { io: "input" });
      for (const [field, schema] of Object.entries(input.properties ?? {}))
        if (typeof schema === "object" && schema.description)
          schema.description = localize(`${name}.${field}`, schema.description);
      return { name, description: localize(name, method.description), input };
    }

    const holder = () => history.get(KERNEL, "holder") as string;
    const canChange = () => holder() === history.get(KERNEL, "main") && !history.get(KERNEL, "waiting");

    /** Goes back in this step. A plugin of that time may be gone by now, and then nobody could open the game again. */
    async function goBack(frame: Frame, step: number): Promise<null> {
      if (!history.steps[step]) throw fail("not_found", `No step ${step}`);
      const at = history.at(step);
      checkSetup(at);
      await verifySettings(at(KERNEL, "plugins") as string[], at(KERNEL, "settings") as Settings, frame.signal);
      frame.step.continueFrom = step;
      return null;
    }
    /** The step before the last thing the player did. */
    const beforeLast = () => history.line(history.steps.length - 1).findLast(({ call }) => call.from.type === "player" && !isNavigationCall(call.name))?.parent ?? null;

    /** The kernel's own contract. Its methods get the frame itself, which no plugin ever sees. */
    const methods = {
      goto: async ({ step }: { step: number }, frame: Frame) => goBack(frame, step),
      undo: async (_: null, frame: Frame) => {
        const step = beforeLast();
        if (step === null) throw fail("not_found", "Nothing to undo");
        return goBack(frame, step);
      },
      change: async (input: Update, frame: Frame) => {
        if (!canChange()) throw fail("conflict", `${holder()} has to finish first`);
        const next = await checkedChange(input, frame.signal);
        for (const [key, value] of Object.entries(next)) frame.draft.changes.push({ plugin: KERNEL, key, op: "set", value });
        return null;
      },
      additions: async (add: Update["add"] | null, frame: Frame) => {
        if (add) await checkedChange({ on: [], off: [], add, set: {} }, frame.signal);
        return active().flatMap((p) => {
          if (p.scope !== "game" || !p.settings) return [];
          const settings = settingsOf(p, frame) as Record<string, Json[]>;
          return Object.entries<z.ZodType>(p.settings.shape).flatMap(([list, field]) => {
            if (!hasMeta(field, "grows")) return [];
            const { description = "", items } = z.toJSONSchema(field, { io: "input" });
            const known = (settings[list] ?? []).filter((item) => item && typeof item === "object" && ("id" in item || "name" in item));
            return [{ plugin: p.id, list, description, schema: items, known }];
          });
        });
      },
      handoff: async ({ to, data }: { to?: string; data: Json }, frame: Frame) => {
        const current = frame.draft.get(KERNEL, "holder") as string;
        if (!frame.chain.includes(current))
          throw fail("not_allowed", `Only ${current} can hand over now`);
        if (frame.draft.get(KERNEL, "waiting")) throw fail("conflict", "This step hands over already"); // Or what waits would be lost.
        const next = to ?? (history.get(KERNEL, "main") as string);
        if (!active().some((p) => p.id === next && p.provides.has(main.name)))
          throw fail("unavailable", `${next} cannot answer the player in this game`);
        frame.draft.changes.push(
          { plugin: KERNEL, key: "holder", op: "set", value: next },
          { plugin: KERNEL, key: "waiting", op: "set", value: frame.actor ? { data, actor: frame.actor } : { data } },
        );
        return null;
      },
      tools: async () => {
        const tools = [];
        for (const p of active()) for (const { contract } of p.provides.values()) {
          for (const [name, method] of Object.entries(contract.methods))
            if (method.callers?.includes("model")) tools.push(describeTool(p.id, `${contract.name}/${name}`, method));
        }
        return tools.sort((a, b) => (a.name < b.name ? -1 : 1)); // Fixed order preserves prompt caching.
      },
      useTool: async ({ name, input }: { name: string; input: Json }, frame: Frame) => {
        const target = resolve(name, "model");
        return run(target, takesNothing(target.contract.methods[target.method]!) ? null : input, frame, "model");
      },
    };
    const builtin: Plugin = {
      id: KERNEL, scope: "host", uses: {}, state: {},
      provides: new Map([[kernelContract.name, { contract: kernelContract, methods }]]),
    };

    function rootFrame(writable: boolean, caller: Caller, context: Pick<Frame, "actor" | "viewer" | "readGen">, signal = new AbortController().signal): Frame {
      return { draft: new Draft(lookup), writable, caller, ...context, chain: [], step: {}, signal, id: null, open: true };
    }

    let running: AbortController | undefined;
    let resumeVersion = 0;
    let failedAttempt: { call: object; key: object } | undefined;
    let activeTurn: { actor?: string; request?: string } | undefined;
    const lastStopped = new Map<string, string>();
    const pending = new Map<{ actor: string; request?: string; name: string; input: Json; cancelled: boolean }, Promise<Result>>();

    /** One step: everything the call did is stored together, or not at all. */
    async function runStep(name: string, input: Json, from: "player" | "kernel", actor: string | undefined, request?: string): Promise<Result> {
      const call = { generation: commitGen, from, actor, request, name, input };
      const retry = failedAttempt && same(failedAttempt.call, call) ? failedAttempt.key : undefined;
      const key = retry ?? Object.freeze({});
      failedAttempt = undefined;
      try {
        if (from === "kernel" && actor !== undefined && !validIdentity(actor)) throw fail("invalid_input", "Invalid handoff actor");
        const target = resolve(name, from);
        running = new AbortController();
        const frame = rootFrame(true, from, { actor }, running.signal);
        frame.step.retry = !!retry;
        stepKeys.set(frame.signal, key);
        const stopped = new Promise<never>((_, reject) =>
          frame.signal.addEventListener("abort", () => {
            frame.open = false; // Whatever still runs can no longer do anything.
            reject(fail("cancelled", "The player stopped it", { retryable: true }));
          }),
        );
        if (from === "kernel")
          frame.draft.changes.push({ plugin: KERNEL, key: "waiting", op: "set", value: null });
        const value = await Promise.race([run(target, input, frame, from), stopped]);
        running = undefined; // From here on it is stored or not, but no longer stopped.
        const jump = frame.step.continueFrom;
        if (jump === undefined && !frame.draft.changes.length && !frame.draft.shows.length) {
          if (frame.step.transient) publish({ type: "event", plugin: KERNEL, kind: "step_unchanged", data: request ?? null });
          return { ok: true, value };
        }
        await commit({
          parent: jump ?? history.steps.length - 1,
          call: { name, input, from: { type: from, id: from === "kernel" ? KERNEL : actor! }, request },
          result: value,
          changes: jump === undefined ? frame.draft.changes : [],
          shows: jump === undefined ? frame.draft.shows : [],
        });
        return { ok: true, value };
      } catch (error) {
        if ((request !== undefined || from === "kernel") && running && !running.signal.aborted) failedAttempt = { call, key };
        publish({ type: "event", plugin: KERNEL, kind: "step_aborted", data: request ?? null });
        return refuse(error);
      } finally {
        running = undefined;
      }
    }

    /** A handoff is stored as state, so this also continues after a crash or an undo. */
    async function runWaiting(trigger: "call" | "resume", before = resumeVersion): Promise<Result | undefined> {
      let last: Result | undefined;
      for (let count = 0; !last || last.ok; count++) {
        const waiting = history.get(KERNEL, "waiting") as { data: Json; actor?: string } | null | undefined;
        if (!waiting || before !== resumeVersion) return last;
        // Navigation can restore another actor's handoff, outside the navigating request.
        if (activeTurn?.actor !== waiting.actor) activeTurn = { actor: waiting.actor };
        last = count === 5
          ? refuse(fail("internal", "Plugins keep handing over to each other"))
          : await runStep(`${main.name}/takeOver`, { data: waiting.data }, "kernel", waiting.actor);
      }
      resumeVersion++; // Readers already queued must not retry the same failed handoff.
      if (trigger === "call") publish({ type: "failed", error: last.error });
      return last;
    }

    async function verifySettings(ids: readonly string[], settings: Settings, signal?: AbortSignal): Promise<void> {
      for (const id of ids) {
        if (signal?.aborted) throw fail("cancelled", "The player stopped it", { retryable: true });
        const plugin = find(id);
        if (!plugin.checkSettings) continue;
        const parsed = parse(plugin.settings ?? noSettings, Object.hasOwn(settings, id) ? settings[id] : {}, `settings of ${id}`);
        await plugin.checkSettings(parsed, signal);
      }
    }

    async function checkedChange(input: Update, signal?: AbortSignal) {
      const next: Record<string, Json> = changed(lookup, input);
      checkSetup((plugin, key) => next[key] ?? history.get(plugin, key));
      const activeIds = new Set(next.plugins as string[]);
      const touched = [...new Set([...input.on, ...Object.keys(input.add), ...Object.keys(input.set)])].filter((id) => activeIds.has(id));
      await verifySettings(touched, next.settings as Settings, signal);
      return next;
    }

    function changed(get: Lookup, { on, off, add, set }: Update) {
      const before = get(KERNEL, "plugins") as string[];
      const plugins = [...before.filter((id) => !off.includes(id)), ...on.filter((id) => !before.includes(id))];
      const settings = copy(get(KERNEL, "settings")) as Settings;
      for (const [id, lists] of Object.entries(add)) {
        if (!plugins.includes(id)) throw fail("invalid_input", `${id} does not take part in this game`);
        const { settings: schema = noSettings } = find(id);
        const own = Object.hasOwn(settings, id) ? settings[id]! : {};
        for (const [key, items] of Object.entries(lists)) {
          if (!Object.hasOwn(schema.shape, key) || !hasMeta(schema.shape[key], "grows")) throw fail("not_allowed", `${id}/${key} cannot grow in a running game`);
          // What was off may have no settings yet, so its list begins with the default or empty.
          own[key] = extend((own[key] ?? schema.shape[key].safeParse(undefined).data ?? []) as Json[], items, `${id}/${key}`);
        }
        settings[id] = own;
      }
      for (const [id, fields] of Object.entries(set)) {
        if (!plugins.includes(id)) throw fail("invalid_input", `${id} does not take part in this game`);
        const { settings: schema = noSettings } = find(id);
        const own = Object.hasOwn(settings, id) ? settings[id]! : {};
        for (const [key, value] of Object.entries(fields)) {
          if (!Object.hasOwn(schema.shape, key) || !hasMeta(schema.shape[key], "player")) throw fail("not_allowed", `${id}/${key} cannot be changed in a running game`);
          own[key] = value;
        }
        settings[id] = own;
      }
      return { plugins, settings };
    }

    /** Whether a game in this state can be played at all. */
    function checkSetup(get: Lookup): void {
      const ids = get(KERNEL, "plugins");
      if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string"))
        throw fail("invalid_input", "Missing or invalid plugins list");
      const wrong = ids.find((id, i) => find(id).scope === "host" || ids.indexOf(id) !== i);
      if (wrong) throw fail("invalid_input", `${wrong} is listed twice or runs with the program already`);
      for (const id of ids) checkUses(find(id), ids);
      for (const id of [get(KERNEL, "main"), get(KERNEL, "holder")])
        if (typeof id !== "string" || !ids.includes(id) || !find(id).provides.has(main.name))
          throw fail("invalid_input", `${String(id)} cannot be the main plugin`);
      const rawSettings = get(KERNEL, "settings");
      if (!rawSettings || typeof rawSettings !== "object" || Array.isArray(rawSettings))
        throw fail("invalid_input", "Missing or invalid settings");
      const settings = rawSettings as Settings;
      for (const id of ids) parse(find(id).settings ?? noSettings, Object.hasOwn(settings, id) ? settings[id] : {}, `settings of ${id}`);
    }

    const initial: Record<string, Json> | undefined = create && {
      plugins: create.plugins,
      main: create.main,
      holder: create.first ?? create.main,
      language: canonicalLanguage(create.language ?? "en"),
      settings: parse(settingsSchema, create.settings ?? {}, "settings"),
      waiting: { data: { reason: "start" } },
    };
    if (initial) {
      const stranger = Object.keys(initial.settings!).find((id) => !create!.plugins.includes(id));
      if (stranger) throw fail("invalid_input", `Settings for ${stranger}, which is not in this game`);
      if (create!.with?.length) checkSetup((_, key) => initial[key]); // Additions count on lists that are lists.
      for (const extra of create!.with ?? []) {
        const { on, add, set } = parse(additions, extra, "additions") as Update;
        Object.assign(initial, changed((_, key) => initial[key], { on, add, set, off: [] }));
      }
    }
    checkSetup(initial ? (_, key) => initial[key] : lookup);
    if (initial) await verifySettings(initial.plugins as string[], initial.settings as Settings);
    else if (saved) await verifySettings(history.get(KERNEL, "plugins") as string[], history.get(KERNEL, "settings") as Settings);
    if (saved) {
      if (!host.some((p) => p.provides.get(storage.name)?.methods.restore))
        throw fail("unavailable", "Storage does not support atomic restore");
      await hostCall(storage, "restore", { game: gameId, generation, steps: saved });
    }
    let queue: Promise<unknown> = Promise.resolve();
    function enqueue<T>(task: () => Promise<T>): Promise<T> {
      const next = queue.then(async () => {
        await reload(); // Reconcile an uncertain commit or an external append.
        return task();
      }).finally(() => { activeTurn = undefined; });
      queue = next.catch(() => undefined);
      return next;
    }

    if (initial)
      await commit({
        parent: null,
        call: { name: "kernel@1/create", input: create!.origin ?? null, from: { type: "kernel", id: KERNEL } },
        result: null,
        changes: Object.entries(initial).map(([key, value]) => ({ plugin: KERNEL, key, op: "set", value })),
        shows: [],
      });

    const game: Game = {
      id: gameId,
      call: (name, given, request, seen, actor = "local") => {
        if (!current()) return Promise.resolve(refuse(deleted()));
        if (!validIdentity(actor)) return Promise.resolve(refuse(fail("invalid_input", "Invalid actor")));
        const input = plain(given); // The caller may change its object while this waits.
        const checkDone = (): Result | undefined => {
          const done = request === undefined ? undefined : history.steps.find(({ call }) =>
            call.request === request && call.from.type === "player" && call.from.id === actor);
          if (!done) return undefined;
          if (done.call.name !== name || !same(done.call.input, input))
            return refuse(fail("conflict", `Request ${request} was another call`));
          return { ok: true, value: done.result };
        };
        const turn = { actor, request, name, input, cancelled: request !== undefined && request === lastStopped.get(actor) };
        const checkCurrent = (generation = commitGen) => {
          if (!current()) throw deleted();
          if (turn.cancelled) throw fail("cancelled", "The player stopped it", { retryable: true });
          if (generation !== commitGen || (seen !== undefined && seen !== history.steps.length - 1)) throw fail("expired", "The game has gone on since; look again");
        };
        const read = async (target: Target): Promise<Result> => {
          checkCurrent();
          const startGen = commitGen;
          const value = await run(target, input, rootFrame(false, "player", { actor, readGen: startGen }), "player");
          checkCurrent(startGen);
          return { ok: true, value };
        };
        if (!uncertain) {
          const done = checkDone();
          // A stored step can still have a running handoff. Join only the matching call.
          if (done?.ok) {
            for (const [other, result] of pending)
              if (other.actor === actor && other.request === request && other.name === name && same(other.input, input)) return result;
          }
          if (done) return Promise.resolve(done);
          try {
            const target = resolve(name, "player");
            if (target.contract.methods[target.method]!.effect === "read") return read(target).catch(refuse);
          } catch { /* A queued step can change the provider. Resolve again after it. */ }
        }
        const completion = enqueue(async (): Promise<Result> => {
          const done = checkDone();
          if (done) return done;
          checkCurrent();
          const target = resolve(name, "player");
          if (target.contract.methods[target.method]!.effect === "read") return read(target);
          const unfinished = isNavigationCall(name) ? undefined : await runWaiting("call");
          if (unfinished && !unfinished.ok) return unfinished;
          checkCurrent(); // The handoff can advance the game or receive a stop.
          activeTurn = turn;
          const before = resumeVersion;
          const result = await runStep(name, input, "player", actor, request);
          if (result.ok) await runWaiting("call", before);
          return result;
        }).finally(() => pending.delete(turn)).catch(refuse);
        pending.set(turn, completion);
        return completion;
      },
      stop: (request, actor) => {
        if (actor !== undefined && !validIdentity(actor)) throw fail("invalid_input", "Invalid actor");
        if (request !== undefined) {
          actor ??= "local";
          if (lastStopped.size >= 256 && !lastStopped.has(actor)) lastStopped.delete(lastStopped.keys().next().value!);
          lastStopped.set(actor, request);
          for (const turn of pending.keys()) if (turn.actor === actor && turn.request === request) turn.cancelled = true;
          if (activeTurn?.request !== request) return;
        } else if (actor !== undefined) {
          for (const turn of pending.keys()) if (turn.actor === actor) turn.cancelled = true;
        }
        if (actor !== undefined && actor !== activeTurn?.actor) return;
        resumeVersion++;
        running?.abort();
      },
      canUndo: () => beforeLast() !== null,
      canChange,
      resume: () => {
        const before = resumeVersion;
        return enqueue(() => runWaiting("resume", before)).catch(refuse);
      },
      views: (viewer = "local") =>
        enqueue(async () => {
          if (!validIdentity(viewer)) throw fail("invalid_input", "Invalid viewer");
          const all = [];
          for (const plugin of active().filter((p) => p.provides.has(view.name))) {
            const target = { plugin, contract: view, method: "show" };
            const items = (await run(target, null, rootFrame(false, "kernel", { viewer }), "kernel")) as { place: Place; block: Block }[];
            const views = items.map((item) => ({ plugin: plugin.id, ...item }));
            // A label can promise anything, so a plugin cannot offer to change the game itself.
            if (items.some(({ block }) => (block.type === "choices" && block.options.some(({ call }) => call.startsWith(`${kernelContract.name}/`))) || (block.type === "form" && block.call.startsWith(`${kernelContract.name}/`))))
              throw fail("not_allowed", `${plugin.id} may not offer calls to ${kernelContract.name}`);
            for (const item of views) for (const reader of [language(), "en"]) render(item, reader);
            all.push(...views);
          }
          return all.some(({ place, block }) => place === "focus" && block.type !== "sound") ? all.filter(({ place }) => place !== "ideas") : all;
        }),
      methods: listPlayerMethods,
      plugins: () => {
        const on = history.get(KERNEL, "plugins") as string[];
        return [...installed.values()].filter(({ scope }) => scope === "game").map(({ id, provides }) => ({ id, on: on.includes(id), provides: [...provides.keys()] }));
      },
      render,
      steps: () => history.line(history.steps.length - 1),
      step: (seq) => history.steps[seq],
      allSteps: () => [...history.steps],
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    async function refresh() {
      const head = await hostCall(storage, "head", { game: gameId }) as z.output<typeof storage.methods.head.output>;
      if (!current()) return false;
      if (!head || head.generation !== generation) {
        open.delete(gameId);
        game.stop();
        return false;
      }
      if (head.length > history.steps.length) {
        uncertain = true;
        // A stop request must be able to reach a running turn without waiting for it.
        if (!running && !pending.size) await enqueue(async () => {});
      }
      return current();
    }
    return { game, refresh };
  }

  function find(id: string): Plugin {
    const plugin = installed.get(id);
    if (!plugin) throw fail("not_found", `Plugin ${id} is not installed`);
    return plugin;
  }

  function checkUses(plugin: Plugin, ids: readonly string[]): void {
    for (const { contract, every } of Object.values(plugin.uses)) {
      if (every || contract.name === kernelContract.name) continue;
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

  return {
    create: (game) => openGame(game.id, game),
    open: (id) => openGame(id),
    list: () => hostCall(storage, "list", null) as ReturnType<Kernel["list"]>,
    async save(id) {
      const { steps } = await readLog(id);
      if (steps.length === 0) throw fail("not_found", `No game ${id}`);
      return steps;
    },
    async restore(id, steps) {
      const saved = parse(z.array(stepSchema).min(1), steps, "saved game") as Step[];
      if (saved[0]!.call.name !== "kernel@1/create") throw fail("invalid_input", "This is not a saved game");
      return openGame(id, undefined, saved);
    },
    async rename(id, title) {
      await hostCall(storage, "rename", { game: id, title });
    },
    async remove(id) {
      const pending = open.get(id);
      const cached = await pending?.catch(() => undefined);
      await hostCall(storage, "remove", { game: id });
      if (open.get(id) === pending) open.delete(id);
      cached?.game.stop();
    },
  };
}

/** Checks a boolean metadata flag on a settings field, stopping at the outermost explicit declaration. */
function hasMeta(field: z.ZodType, key: string): boolean {
  for (let at: z.ZodType = field; ; at = (at as z.ZodDefault<z.ZodType>).unwrap()) {
    const meta = at.meta();
    if (meta && Object.hasOwn(meta, key)) return meta[key] === true;
    if (!(at instanceof z.ZodDefault || at instanceof z.ZodOptional)) return false;
  }
}

/** Models can only send objects, so for them "nothing" is an empty one. */
const takesNothing = ({ input }: Method) => input instanceof z.ZodNull;

const copy = <T>(value: T): T => structuredClone(value);

/** As it will be read from the store: JSON only, and no connection to the original. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value) ?? "null") as T;

/** A list with more in it. An entry with the id of another one would take over what plugins remember of that. */
function extend(list: Json[], more: Json[], what: string): Json[] {
  const all = [...list, ...more];
  const ids = all.flatMap((item) => (typeof item === "object" && item && "id" in item ? [item.id] : []));
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice !== undefined) throw fail("conflict", `${what} already has ${twice}`);
  return all;
}

const refuse = (error: unknown): Result => ({ ok: false, error: toFailure(error) });

/** Equal JSON, whatever the order of the keys. */
function same(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return a === b;
  const [left, right] = [Object.entries(a), Object.entries(b)];
  return Array.isArray(a) === Array.isArray(b) && left.length === right.length && left.every(([key, value]) => same(value, (b as Record<string, unknown>)[key]));
}

/** Only plain, checked JSON crosses a boundary. */
function parse(schema: Method["input"], value: unknown, what: string): Json {
  // Through JSON first: it drops undefined fields, and nothing is shared between plugins.
  const result = schema.safeParse(plain(value));
  if (result.success) return result.data as Json;
  const issue = result.error.issues[0];
  throw fail("invalid_input", `Bad ${what}: ${issue?.path.join(".") || "value"} ${issue?.message}`);
}
