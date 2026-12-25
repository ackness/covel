import { fork } from "node:child_process";
import { globSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appendOnly, defineContract, fail, toFailure, type Contract, type Ctx, type Plugin, type Texts } from "#kernel";
import { limit, wire } from "./sandbox/limits.ts";

const known = new Map<string, Contract>();
for (const path of globSync(["kernel/contracts.ts", "contracts/*.ts"], { cwd: join(import.meta.dirname, "..") }))
  for (const value of Object.values(await import("../" + path.replaceAll("\\", "/"))) as Contract[]) if (value.methods) known.set(value.name, value);

const unavailable = (message: string) => fail("unavailable", message, { retryable: true });
const calls = new Map<number, { reject: (e: Error) => void; receive: (raw: string) => void }>();
let child: ((raw: string) => void) | undefined, serial = 0;
function launch() {
  const reads = ["sandbox", "../kernel", "../contracts", "../node_modules", "../package.json"].map(p => "--allow-fs-read=" + join(import.meta.dirname, p));
  const worker = fork(join(import.meta.dirname, "sandbox/child.ts"), {
    env: {}, execArgv: ["--permission", ...reads], stdio: "ignore",
  });
  let queued = 0, timer: NodeJS.Timeout;
  const lost = () => {
    clearTimeout(timer);
    if (post !== child) return;
    child = undefined;
    worker.kill("SIGKILL");
    for (const call of calls.values()) call.reject(unavailable("Sandbox stopped"));
    calls.clear();
  };
  function post(raw: string) {
    if (queued++ === 0) timer = setTimeout(lost, limit.cpu + limit.grace);
    worker.send(raw);
  }
  worker.on("error", lost).on("exit", lost).on("message", ({ id, raw, rss }: any) => {
    if (child !== post) return;
    if (id) return calls.get(id)?.receive(raw);
    clearTimeout(timer);
    if (--queued > 0) timer = setTimeout(lost, limit.cpu + limit.grace);
    else if (!calls.size && rss > limit.idle) lost();
  });
  worker.unref();
  worker.channel!.unref();
  return post;
}

// Bound the tree before passing any guest data to recursive schemas or the kernel.
function inspect(value: unknown, depth = 0) {
  if (depth > limit.depth) throw Error("Sandbox nesting limit");
  if (value && typeof value === "object") for (const [k,v] of Object.entries(value)) {
    if (["__proto__", "constructor", "prototype"].includes(k)) throw Error("Invalid key " + k);
    inspect(v, depth + 1);
  }
}

async function invoke(message: object, ctx?: Ctx): Promise<any> {
  if (ctx?.signal.aborted) throw fail("cancelled", "Stopped", { retryable: true });
  if (calls.size >= limit.vms) throw unavailable("Too many sandbox calls");
  const id = ++serial, post = child ??= launch();
  // The guest gets indices into this call alone, never a path to walk through host objects.
  const functions: ((...args: unknown[]) => Promise<unknown>)[] = [];
  const api = ctx && JSON.parse(JSON.stringify({ state: ctx.state, use: ctx.use, show: ctx.show, preview: ctx.preview },
    (_, value) => typeof value === "function" ? functions.push(value) - 1 : value));
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  let open = 0, requests = 0;
  const send = (message: unknown) => {
    if (!calls.has(id)) return;
    inspect(message);
    post(wire({ id, message }));
  };
  const cancel = (error: Error) => {
    reject(error);
    send(null);
    calls.delete(id);
  };
  const stop = () => cancel(fail("cancelled", "Stopped", { retryable: true }));
  const timer = setTimeout(() => cancel(unavailable("Sandbox timed out")), limit.total);
  ctx?.signal.addEventListener("abort", stop);
  calls.set(id, { reject, receive(raw) {
    try {
      if (!ctx && Buffer.byteLength(raw) > limit.description) throw Error("Plugin description too large");
      const result = JSON.parse(raw);
      inspect(result);
      if (!Array.isArray(result)) {
        const { error, value } = result;
        if (error) throw fail(z.string().parse(error.code), z.string().parse(error.message), { retryable: error.retryable === true });
        if (open || !("value" in result)) throw Error("Await every call and return JSON");
        calls.delete(id);
        return resolve(value);
      }
      for (const [seq, index, args] of result) {
        if (++open > limit.open || ++requests > limit.requests) throw unavailable("Sandbox request limit");
        if (!Number.isInteger(index) || !functions[index] || !Array.isArray(args) || args.length > 2 || !Number.isInteger(seq)) throw Error("Bad request");
        if (ctx && Object.values(ctx.state).some(op => op === functions[index]) && typeof args[0] !== "string") throw Error("Expected state key");
        functions[index]!(...args).then(value => ({ seq, value }), e => ({ seq, error: toFailure(e) }))
          .then(reply => { open--; send(reply); }).catch(cancel);
      }
    } catch (e) { cancel(e as Error); }
  }});
  try {
    send({ ...message, api, language: ctx?.language, settings: ctx?.settings });
    return await promise;
  } finally {
    calls.delete(id);
    clearTimeout(timer);
    ctx?.signal.removeEventListener("abort", stop);
  }
}

const field = z.string().regex(/^[a-zA-Z][\w-]*$/).max(100);
const contractName = z.string().regex(/^[a-z][a-z0-9-]*@\d+$/).max(100);
const shape = z.record(z.string(), z.any());
const atom = z.union([z.string(), z.boolean(), z.number(), z.null()]);
const keywords = z.object({
  type: z.union([z.string(), z.tuple([z.string(), z.literal("null")])]),
  enum: z.array(atom).max(limit.schemas), const: atom, minimum: z.number(), maximum: z.number(),
  default: z.unknown(), required: z.array(z.string()).max(limit.schemas), description: z.string(),
}).partial();
const method = z.object({
  input: shape, output: shape, description: z.string().optional(), effect: z.enum(["read", "write"]),
  callers: z.array(z.enum(["player", "plugin", "model", "kernel"])).optional(),
});
const description = z.object({
  id: z.string(), scope: z.literal("game"), settings: shape.optional(),
  state: z.record(field, z.object({ append: z.boolean(), schema: shape })),
  uses: z.record(field, z.object({ name: contractName, every: z.boolean() })),
  provides: z.array(contractName), contracts: z.record(contractName, z.record(field, method)),
});

export async function sandbox(id: string, digest: string, modules: Map<string, Buffer>, texts: Texts): Promise<Plugin> {
  const files = Object.fromEntries([...modules].map(([key, bytes]) => [key.replaceAll("\\", "/"), bytes.toString()]));
  const raw = await invoke({ files, digest, known: [...known.keys()] });
  if (!/^[a-z0-9-]+\.[a-z0-9-]+$/.test(id) || raw?.id !== id || raw.scope !== "game") throw Error("Expected default export of game plugin " + id);
  const data = description.parse(raw);
  let count = 0;
  function schema(source: any, path: string): z.ZodType {
    // Limit the vocabulary too: no guest regular expressions, references or arbitrary metadata.
    function clean(s: any): any {
      if (++count > limit.schemas || typeof s !== "object" || !s || "$ref" in s) throw Error("Unsupported schema at " + path);
      const safe: Record<string, unknown> = keywords.parse(s);
      if (s.properties) safe.properties = Object.fromEntries(Object.entries(s.properties).map(([k,v]) => [k, clean(v)]));
      if (s.items) safe.items = clean(s.items);
      if (s.anyOf) safe.anyOf = s.anyOf.map(clean);
      if (s.additionalProperties !== undefined) safe.additionalProperties = typeof s.additionalProperties === "boolean" ? s.additionalProperties : clean(s.additionalProperties);
      return safe;
    }
    try { return z.fromJSONSchema(clean(source)); }
    catch (e) { throw Error(`Invalid schema at ${path}: ${e}`); }
  }
  const contracts = new Map(known);
  for (const [name, methods] of Object.entries(data.contracts)) {
    if (known.has(name)) continue;
    const parsed: Contract["methods"] = {};
    for (const [key, m] of Object.entries(methods)) {
      const path = name + "/" + key;
      parsed[key] = { ...m, input: schema(m.input, path + ".input"), output: schema(m.output, path + ".output") };
    }
    contracts.set(name, defineContract(name, { methods: parsed }));
  }
  function lookup(name: string) {
    const contract = contracts.get(name);
    if (contract?.scope !== "game") throw Error("Invalid game contract " + name);
    return contract;
  }
  const settings = data.settings && schema(data.settings, "settings");
  if (settings !== undefined && !(settings instanceof z.ZodObject)) throw Error("Expected object schema for settings");
  if (settings) for (const [k, v] of Object.entries(settings.shape))
    if (data.settings!.properties?.[k]?.grows === true) {
      if (data.settings!.properties[k].type !== "array") throw Error("Only lists can grow: " + k);
      (v as z.ZodType).register(z.globalRegistry, { grows: true });
    }
  const state: Plugin["state"] = Object.create(null);
  for (const [k, s] of Object.entries(data.state)) {
    const value = schema(s.schema, "state." + k);
    if (!s.append && !(value instanceof z.ZodDefault)) throw Error("Missing default for " + k);
    state[k] = s.append ? appendOnly(value) : value as z.ZodDefault;
  }
  return {
    id, scope: "game", state, settings,
    uses: Object.fromEntries(Object.entries(data.uses).map(([k,u]) => [k, { contract: lookup(u.name), every: u.every }])),
    provides: new Map(data.provides.map(name => {
      const contract = lookup(name);
      const methods = Object.fromEntries(Object.keys(contract.methods).map(method => [
        method, (input: unknown, ctx: Ctx) => invoke({ files, digest, name, method, input, texts }, ctx),
      ]));
      return [name, { contract, methods }];
    })),
  };
}
