import { fork } from "node:child_process";
import { globSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { appendOnly, defineContract, fail, keyed, toFailure, type Contract, type Ctx, type Json, type Plugin, type Texts } from "#kernel";
import { limit, wire } from "./sandbox/limits.ts";

const known = new Map<string, Contract>();
for (const path of globSync(["kernel/contracts.ts", "contracts/*.ts"], { cwd: join(import.meta.dirname, "..") }))
  for (const value of Object.values(await import("../" + path.replaceAll("\\", "/"))) as Contract[]) if (value.methods) known.set(value.name, value);

const unavailable = (message: string) => fail("unavailable", message, { retryable: true });
// Clients turn codes into words, and models read messages: a guest chooses neither freely.
const codes = ["invalid_input", "not_found", "not_allowed", "conflict", "unavailable", "expired", "cancelled"];
const calls = new Map<number, { reject: (e: Error) => void; receive: (raw: string) => void }>();
type Pack = { digest: string; files: Record<string, string>; texts: Texts };
let child: ReturnType<typeof launch> | undefined, serial = 0;
function launch() {
  const reads = ["sandbox", "../kernel", "../contracts", "../node_modules", "../package.json"].map(p => "--allow-fs-read=" + join(import.meta.dirname, p));
  const worker = fork(join(import.meta.dirname, "sandbox/child.ts"), {
    env: {}, execArgv: ["--permission", ...reads], stdio: "ignore",
  });
  const sent = new Set<string>(), warm = new Set<string>(), budgets: number[] = [];
  let retire = false, coldPending = 0, timer: NodeJS.Timeout;
  const lost = () => {
    clearTimeout(timer);
    if (post !== child) return;
    child = undefined;
    worker.kill("SIGKILL");
    for (const call of calls.values()) call.reject(unavailable("Sandbox stopped"));
    calls.clear();
  };
  function post(id: number, message?: string, pack?: Pack) {
    if (!message && retire && !calls.size) return lost();
    const digest = pack?.digest, fresh = Boolean(digest && !sent.has(digest)), cold = Boolean(message && digest && !warm.has(digest));
    if (cold) { if (warm.size + coldPending >= limit.vms && warm.size) warm.delete(warm.values().next().value!); coldPending++; }
    if (message && budgets.push(cold ? limit.start : limit.cpu + limit.grace) === 1) timer = setTimeout(lost, budgets[0]!);
    worker.send({ id, message, digest, pack: fresh ? pack : undefined, cold });
    if (digest) sent.add(digest);
  }
  worker.on("error", lost).on("exit", lost).on("message", ({ id, raw, rss, warm: cached }: any) => {
    if (child !== post) return;
    clearTimeout(timer);
    if (cached) { coldPending--; warm.clear(); for (const d of cached.slice(Math.max(0, cached.length + coldPending - limit.vms))) warm.add(d); }
    budgets.shift(); if (budgets.length) timer = setTimeout(lost, budgets[0]!);
    retire ||= rss > limit.idle;
    calls.get(id)?.receive(raw);
    if (retire && !calls.size) lost();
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

async function invoke(pack: Pack, message: object, context?: { ctx: Ctx; plugin: Plugin }, signal?: AbortSignal): Promise<any> {
  const { ctx, plugin } = context ?? {};
  const abort = ctx?.signal ?? signal;
  if (abort?.aborted) throw fail("cancelled", "Stopped", { retryable: true });
  if (calls.size >= limit.vms) throw unavailable("Too many sandbox calls");
  const id = ++serial, post = child ??= launch();
  // Only indices into this call cross the boundary. Never serialize a live client.
  const functions: ((...args: unknown[]) => Promise<unknown>)[] = [];
  function encode(value: any, contract?: string, method?: string): unknown {
    if (Array.isArray(value)) return value.map(v => encode(v, contract));
    if (typeof value !== "function")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encode(v, contract, k)]));
    if (contract !== "kernel@1") return functions.push(value) - 1;
    return functions.push(async (input: any) => {
      if (method !== "handoff" || (input?.to !== undefined && input.to !== plugin?.id))
        throw fail("not_allowed", "Outside plugins cannot use kernel@1/" + method + " this way");
      return value(input);
    }) - 1;
  }
  const api = ctx && plugin && {
    state: encode(ctx.state), show: encode(ctx.show), preview: encode(ctx.preview), emit: encode(ctx.emit),
    use: Object.fromEntries(Object.entries(ctx.use).map(([k, v]) => [k, encode(v, plugin.uses[k]!.contract.name)])),
  };
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  let open = 0, outstanding = 0, requests = 0;
  function send(payload: object, initial?: Pack) {
    if (!calls.has(id)) return;
    inspect(payload);
    post(id, wire(payload), initial);
    outstanding++;
  }
  const stop = () => reject(fail("cancelled", "Stopped", { retryable: true }));
  const timer = setTimeout(() => reject(unavailable("Sandbox timed out")), limit.total);
  abort?.addEventListener("abort", stop);
  function receive(raw: string) {
    try {
      outstanding--;
      if (Buffer.byteLength(raw) > (ctx ? limit.bytes : limit.description)) throw Error("Sandbox reply too large");
      const result = JSON.parse(raw);
      inspect(result);
      if (!Array.isArray(result)) {
        const { error, value } = result;
        if (error) throw fail(codes.includes(error.code) ? error.code : "internal", String(error.message).slice(0, 500), { retryable: error.retryable === true });
        if (open || outstanding || !("value" in result)) throw Error("Await every call and return JSON");
        return resolve(value);
      }
      if (!ctx) throw Error("Expected plugin description object");
      for (const [seq, index, args] of result) {
        if (++open > limit.open || ++requests > limit.requests) throw unavailable("Sandbox request limit");
        const fn = Number.isInteger(index) && functions[index];
        if (!fn || !Array.isArray(args) || args.length > 3 || !Number.isInteger(seq)) throw Error("Bad request");
        if (fn === ctx.preview && typeof args[0] !== "string") throw fail("invalid_input", "Expected preview text");
        if (fn === ctx.emit && typeof args[0] !== "string") throw fail("invalid_input", "Expected event kind");
        if (Object.values(ctx.state).some(op => op === fn) && typeof args[0] !== "string") throw Error("Expected state key");
        fn(...args).then(value => ({ seq, value }), e => ({ seq, error: toFailure(e) }))
          .then(reply => { open--; send(reply); }).catch(reject);
      }
      if (!open && !outstanding) throw Error("Sandbox waits for nothing");
    } catch (e) { reject(e); }
  }
  calls.set(id, { reject, receive });
  try {
    const fields = ctx && { api, caller: ctx.caller, actor: ctx.actor, viewer: ctx.viewer, step: ctx.step, language: ctx.language, settings: ctx.settings };
    send({ ...message, ...fields }, pack);
    return await promise;
  } finally {
    if (calls.delete(id)) post(id);
    clearTimeout(timer);
    abort?.removeEventListener("abort", stop);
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
  state: z.record(field, z.object({ append: z.boolean(), keyed: z.boolean().optional(), schema: shape })),
  uses: z.record(field, z.object({ name: contractName, every: z.boolean() })),
  provides: z.array(contractName),
  contracts: z.record(contractName, z.record(field.refine(k => !["then", "toJSON"].includes(k), "Reserved method name"), method)),
});

export async function sandbox(id: string, digest: string, modules: Map<string, Buffer>, texts: Texts): Promise<Plugin> {
  const files = Object.fromEntries([...modules].filter(([key]) => /\.[cm]?[jt]s$/.test(key)).map(([key, bytes]) => [key, bytes.toString()]));
  const pack = { digest, files, texts };
  const raw = await invoke(pack, { known: [...known.keys()] });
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
  if (settings) for (const [k, v] of Object.entries(settings.shape)) {
    const prop = data.settings!.properties?.[k];
    const meta: Record<string, unknown> = { ...(v as z.ZodType).meta() };
    if (prop?.grows === true) {
      const fallback = prop.default;
      let inner = v;
      while (inner instanceof z.ZodDefault || inner instanceof z.ZodOptional) inner = inner.unwrap();
      if (!(inner instanceof z.ZodArray) || (fallback !== undefined && !Array.isArray(fallback)))
        throw Error("Only lists can grow: " + k);
      meta.grows = true;
    }
    if (prop?.player === true) meta.player = true;
    if (meta.grows || meta.player) (v as z.ZodType).register(z.globalRegistry, meta);
  }
  const state: Plugin["state"] = Object.create(null);
  for (const [k, s] of Object.entries(data.state)) {
    const value = schema(s.schema, "state." + k);
    if (!s.append && !s.keyed && !(value instanceof z.ZodDefault)) throw Error("Missing default for " + k);
    state[k] = s.append ? appendOnly(value) : s.keyed ? keyed(value) : value as z.ZodDefault;
  }
  const plugin: Plugin = {
    id, scope: "game", state, settings,
    ...(settings ? { checkSettings: async (value: Json, signal?: AbortSignal) => { await invoke(pack, { checkSettings: true, settings: value }, undefined, signal); } } : {}),
    uses: Object.fromEntries(Object.entries(data.uses).map(([k,u]) => [k, { contract: lookup(u.name), every: u.every }])),
    provides: new Map(data.provides.map(name => {
      const contract = lookup(name);
      const methods = Object.fromEntries(Object.keys(contract.methods).map(method => [
        method, (input: unknown, ctx: Ctx) => invoke(pack, { name, method, input }, { ctx, plugin }),
      ]));
      return [name, { contract, methods }];
    })),
  };
  return plugin;
}
