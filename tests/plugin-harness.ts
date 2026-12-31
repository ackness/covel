import assert from "node:assert/strict";
import { z } from "zod";
import { createKernel, defineContract, definePlugin, every, type Game, type Json, type Plugin } from "#kernel";
import { changes } from "#contracts/changes";
import { model, type Message } from "#contracts/model";
import { readValues, values } from "#contracts/values";
import { loadPlugins } from "../cli/plugins.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";

export const official = await loadPlugins();

export type Call = { name: string; input: Json };
export type PlanReply = { toolCalls?: Call[]; text?: string; fail?: boolean };
export type Asked = { purpose: string; last: string; messages: Message[]; tools: string[] };

/** Converts desired 1-based die faces (given die sides) into deterministic random() outputs. */
export const faces = (sides: number, ...rolls: number[]) => rolls.map((r) => (r - 0.5) / sides);
export const rng = (sides: number, ...rolls: number[]) => {
  const queue = faces(sides, ...rolls);
  return () => queue.shift() ?? 0.5;
};

const probe = defineContract("probe@1", {
  scope: "host",
  methods: {
    values: { input: z.null(), output: values.methods.values.output, effect: "read", callers: ["player"] },
  },
});

export type HarnessOptions = {
  id?: string;
  main?: string;
  first?: string;
  language?: string;
  plugins?: string[];
  origin?: { world: string; extensions: string[] };
  randoms?: number[];
  planReplies?: PlanReply[];
  extraPlugins?: Plugin[];
  spy?: boolean;
  resume?: boolean;
  storage?: () => Plugin;
  onModel?: (req: { purpose: string; messages: Message[]; tools: { name: string }[]; timeoutMs?: number; maxTimeoutMs?: number }) => Promise<{ text: string; toolCalls?: Call[] }> | undefined;
};

/** Fast in-memory plugin test harness with scripted model@1, deterministic RNG, optional values/changes spy, and view/turn helpers. */
export async function createPluginHarness(
  settings: Record<string, Record<string, Json>>,
  options: HarnessOptions = {},
) {
  const queue = [...(options.randoms ?? [])];
  const asked: Asked[] = [];
  const announced: { id: string; before: number | string; now: number | string }[] = [];
  const planQueue = [...(options.planReplies ?? [])];
  let next: { story: string; calls: Call[] } = { story: "It begins.", calls: [] };

  const makeKernel = () => {
    const scripted = definePlugin({ id: "test.model", scope: "host" }).provide(model, {
      async supportsParallelText() { return true; },
      async text({ purpose, messages, tools, timeoutMs, maxTimeoutMs }) {
        asked.push({ purpose, last: messages.at(-1)!.text, messages: structuredClone(messages), tools: (tools ?? []).map((t) => t.name) });
        const custom = options.onModel?.({ purpose, messages, tools: tools ?? [], timeoutMs, maxTimeoutMs });
        if (custom) {
          const out = await custom;
          return { model: "test", text: out.text, toolCalls: out.toolCalls ?? [], usage: { input: 0, cached: 0, output: 0 } };
        }
        if (purpose === "plan") {
          const reply = planQueue.shift() ?? { text: "not json" };
          if (reply.fail) throw new Error("planner unavailable");
          return { model: "test", text: reply.text ?? "", toolCalls: reply.toolCalls ?? [], usage: { input: 0, cached: 0, output: 0 } };
        }
        const judge = purpose === "judge";
        return { model: "test", text: judge ? "none" : next.story, toolCalls: judge ? next.calls.splice(0) : [], usage: { input: 0, cached: 0, output: 0 } };
      },
    });
    const spyPlugins = options.spy
      ? [
          definePlugin({ id: "test.spy", scope: "host", uses: { providers: every(values) } })
            .provide(probe, { values: async (_, ctx) => Object.fromEntries(await readValues(ctx.use.providers)) })
            .provide(changes, { async changed(ev) { announced.push(ev); return null; } }),
        ]
      : [];
    const store = options.storage ? options.storage() : storageMemory();
    return createKernel({
      plugins: [store, scripted, ...spyPlugins, ...official.plugins, ...(options.extraPlugins ?? [])],
      texts: official.texts,
      random: () => queue.shift() ?? 0.5,
    });
  };

  const kernel = makeKernel();
  const mainId = options.main ?? "official.narrator";
  const plugins = options.plugins ?? ["official.narrator", "official.bookkeeper", "official.sheet", "official.plot"];
  const filtered = Object.fromEntries(Object.entries(settings).filter(([id]) => plugins.includes(id)));
  const game = await kernel.create({
    id: options.id ?? "g",
    main: mainId,
    ...(options.first ? { first: options.first } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
    language: options.language ?? "en",
    plugins,
    settings: filtered,
  });
  if (options.resume !== false) await game.resume();

  const viewsOf = async (target: Game = game, lang = options.language ?? "en", ...places: string[]) =>
    (await target.views())
      .filter((v) => places.length === 0 || places.includes(v.place))
      .map((v) => ({ plugin: v.plugin, place: v.place, block: target.render(v, lang) }));

  const turn = async (text: string, story = "You act.", ...calls: Call[]) => {
    next = { story, calls };
    asked.length = 0;
    announced.length = 0;
    const before = game.steps().length;
    const result = await game.call("main@1/respond", { text });
    assert.ok(result.ok, JSON.stringify(result));
    const added = game.steps().slice(before);
    const of = (p: string) => asked.find((r) => r.purpose === p);
    return {
      added,
      narrator: of("narrate")?.last ?? "",
      narrateMessages: of("narrate")?.messages ?? [],
      narrations: asked.filter((r) => r.purpose === "narrate").map((r) => r.last),
      judge: of("judge")?.last ?? "",
      judgeMessages: of("judge")?.messages ?? [],
      tools: of("judge")?.tools ?? [],
      planned: asked.filter((r) => r.purpose === "plan").length,
      messages: game.steps().at(-1)!.shows.slice(1).map((s) => game.render(s, options.language ?? "en")).map((b) => (b.type === "text" ? b.text : "")),
    };
  };

  const read = async (target: Game = game) => {
    const res = await target.call("probe@1/values", null);
    assert.ok(res.ok, JSON.stringify(res));
    return res.value as Record<string, number | string>;
  };

  const roundTrip = async (copyId = "g-copy", targetId = options.id ?? "g") =>
    makeKernel().restore(copyId, await kernel.save(targetId));

  return { kernel, makeKernel, game, queue, asked, announced, viewsOf, turn, read, roundTrip };
}

/** Lightweight in-memory Web Storage mock for web/shared/* unit tests. */
export function memStore(initial: Record<string, string> = {}): Storage {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    get length() { return data.size; },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, String(v)); },
    removeItem: (k: string) => { data.delete(k); },
    clear: () => { data.clear(); },
  };
}
