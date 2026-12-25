import { z } from "zod";
import { fail, shortId, toFailure, type Contract, type Plugin } from "#kernel";

declare function translate(raw: string): string;
declare function draw(): string;

function schema(value: z.ZodType, field: string, parsed = false) {
  try {
    const input = z.toJSONSchema(value, { io: "input", cycles: "throw" });
    // The host receives transformed results. A transform may change the type entirely.
    return parsed ? z.toJSONSchema(value, { unrepresentable: "any", cycles: "throw" }) : input;
  } catch (error) {
    throw Error(`Cannot describe ${field}: ${error}`);
  }
}

export function boot(plugin: Plugin) {
  function describe(known: string[]) {
    const contracts: Record<string, unknown> = {};
    function add({ name, methods }: Contract) {
      if (!known.includes(name)) contracts[name] = Object.fromEntries(Object.entries(methods).map(([key, m]) => [
        key, { ...m, input: schema(m.input, name + "/" + key + ".input"), output: schema(m.output, name + "/" + key + ".output", true) },
      ]));
      return name;
    }
    return {
      id: plugin.id, scope: plugin.scope, contracts,
      uses: Object.fromEntries(Object.entries(plugin.uses).map(([k, use]) => [k, { name: add(use.contract), every: use.every }])),
      provides: [...plugin.provides.values()].map(({ contract }) => add(contract)),
      settings: plugin.settings && schema(plugin.settings, "settings"),
      state: Object.fromEntries(Object.entries(plugin.state).map(([key, spec]) => [key, {
        append: "appendOnly" in spec, schema: schema("appendOnly" in spec ? spec.item : spec, "state." + key, true),
      }])),
    };
  }

  let serial = 0, result: unknown;
  const signal = { aborted: false };
  const pending = new Map<number, (reply: any) => void>();
  const requests: unknown[] = [];
  function client(tree: any): any {
    if (Array.isArray(tree)) return tree.map(client);
    if (typeof tree === "object") return Object.fromEntries(Object.entries(tree).map(([k, v]) => [k, client(v)]));
    return (...args: unknown[]) => new Promise((resolve, reject) => {
      requests.push([++serial, tree, args]);
      pending.set(serial, ({ error, value }) => error ? reject(fail(error.code, error.message, error)) : resolve(value));
    });
  }
  const parse = (s: z.ZodType, v: unknown, what: string) => {
    const checked = s.safeParse(v);
    if (checked.success) return checked.data;
    const issue = checked.error.issues[0]!;
    throw fail("invalid_input", `${plugin.id} ${what}: ${[...issue.path, issue.message].join(" ")}`);
  };
  async function run({ name, method, input, api, settings, language }: any) {
    const { contract, methods } = plugin.provides.get(name)!;
    const spec = contract.methods[method]!;
    const ctx = client(api);
    const random = Math.random = () => Number(draw()); // Its own would repeat after every restore.
    for (const op of ["set", "append"]) {
      const write = ctx.state[op];
      ctx.state[op] = async (key: string, value: unknown) => {
        const field = Object.hasOwn(plugin.state, key) && plugin.state[key];
        return write(key, field ? parse("appendOnly" in field ? field.item : field, value, "state." + key) : value);
      };
    }
    const value = await methods[method]!(parse(spec.input, input, method), {
      ...ctx, language, signal, random, id: (word: string, taken: any) => shortId(word, taken, random),
      t: (key: string, values: unknown) => translate(JSON.stringify([key, values])),
      settings: plugin.settings ? parse(plugin.settings, settings, "settings") : {},
    });
    return parse(spec.output, value, method + " output");
  }
  Object.assign(globalThis, {
    describe, take: () => JSON.stringify(result ?? requests.splice(0)),
    receive(message: any) {
      if (!message) signal.aborted = true;
      else if (message.seq) {
        pending.get(message.seq)!(message);
        pending.delete(message.seq);
      } else run(message).then(value => result = { value }, e => result = { error: toFailure(e) });
    },
  });
}
