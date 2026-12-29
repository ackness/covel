import { z } from "zod";
import { fail, shortId, toFailure, type Contract, type Plugin } from "#kernel";

declare function translate(raw: string): string;
declare function draw(): string;

const { parse: decode, stringify } = JSON;
const { defineProperties, entries, fromEntries, hasOwn } = Object;
const { isArray } = Array;
const { Promise } = globalThis;

function schema(value: z.ZodType, field: string, parsed = false) {
  try {
    const input = z.toJSONSchema(value, { io: "input", cycles: "throw" });
    // The host receives transformed results. A transform may change the type entirely.
    return parsed ? z.toJSONSchema(value, { unrepresentable: "any", cycles: "throw" }) : input;
  } catch (error) {
    throw Error(`Cannot describe ${field}: ${error}`);
  }
}

let plugin: Plugin;
export function boot(value: Plugin) { plugin = value; }

function describe(known: string[]) {
  const contracts: Record<string, unknown> = {};
  function add({ name, methods }: Contract) {
    if (!known.includes(name)) contracts[name] = fromEntries(entries(methods).map(([key, m]) => [
      key, { ...m, input: schema(m.input, name + "/" + key + ".input"), output: schema(m.output, name + "/" + key + ".output", true) },
    ]));
    return name;
  }
  return {
    id: plugin.id, scope: plugin.scope, contracts,
    uses: fromEntries(entries(plugin.uses).map(([k, use]) => [k, { name: add(use.contract), every: use.every }])),
    provides: [...plugin.provides.values()].map(({ contract }) => add(contract)),
    settings: plugin.settings && schema(plugin.settings, "settings"),
    state: fromEntries(entries(plugin.state).map(([key, spec]) => [key, {
      append: "appendOnly" in spec,
      keyed: "keyed" in spec,
      schema: schema("appendOnly" in spec ? spec.item : "keyed" in spec ? spec.value : spec, "state." + key, true),
    }])),
  };
}

let serial = 0, result: unknown;
const pending = new Map<number, (reply: any) => void>();
let requests: unknown[] = [];
function client(tree: any): any {
  if (isArray(tree)) return tree.map(client);
  if (typeof tree === "object") return fromEntries(entries(tree).map(([k, v]) => [k, client(v)]));
  return (...args: unknown[]) => new Promise((resolve, reject) => {
    requests[requests.length] = [++serial, tree, args];
    pending.set(serial, ({ error, value }) => error ? reject(fail(error.code, error.message, error)) : resolve(value));
  });
}
const parse = (s: z.ZodType, v: unknown, what: string) => {
  const checked = s.safeParse(v);
  if (checked.success) return checked.data;
  const issue = checked.error.issues[0]!;
  throw fail("invalid_input", `${plugin.id} ${what}: ${[...issue.path, issue.message].join(" ")}`);
};
async function run(message: any) {
  const { name, method, input, api, caller, step, settings, language } = message;
  const { contract, methods } = plugin.provides.get(name)!;
  const spec = contract.methods[method]!;
  const random = Math.random = () => Number(draw()); // Its own would repeat after every restore.
  const parsed = parse(spec.input, input, method);
  const identity = (key: string) => ({ __proto__: null, value: hasOwn(message, key) ? message[key] : undefined, enumerable: true });
  const ctx = defineProperties({
    ...client(api), caller, step: Object.freeze(step), language, signal: { aborted: false }, random, id: (word: string, taken: any) => shortId(word, taken, random),
    t: (key: string, values: unknown) => translate(stringify([key, values])),
    settings: plugin.settings ? parse(plugin.settings, settings, "settings") : {},
  }, { actor: identity("actor"), viewer: identity("viewer") });
  for (const op of ["set", "append"]) {
    const write = ctx.state[op];
    ctx.state[op] = async (key: string, value: unknown) => {
      const field = hasOwn(plugin.state, key) && plugin.state[key];
      return write(key, field && !("keyed" in field) ? parse("appendOnly" in field ? field.item : field, value, "state." + key) : value);
    };
  }
  const putWrite = ctx.state.put;
  ctx.state.put = async (key: string, entry: string, value: unknown) => {
    const field = hasOwn(plugin.state, key) && plugin.state[key];
    return putWrite(key, entry, field && "keyed" in field ? parse(field.value, value, "state." + key) : value);
  };
  return parse(spec.output, await methods[method]!(parsed, ctx), method + " output");
}
Object.defineProperty(globalThis, "bridge", { value: Object.freeze({
  take() { const raw = stringify(result ?? requests); requests = []; return raw; },
  receive(raw: string) {
    const message = decode(raw);
    if (message.known) result = { value: describe(message.known) };
    else if (message.checkSettings) {
      try {
        if (plugin.settings) parse(plugin.settings, message.settings, "settings");
        result = { value: null };
      } catch (e) { result = { error: toFailure(e) }; }
    } else if (message.seq) {
      pending.get(message.seq)!(message);
      pending.delete(message.seq);
    } else run(message).then(value => result = { value }, e => result = { error: toFailure(e) });
  },
}) });
