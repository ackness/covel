import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { posix, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { EvalFlags, QuickJS, type Snapshot } from "quickjs-wasi";
import { translate } from "../../kernel/texts.ts";
import { limit, wire } from "./limits.ts";

const wasm = await WebAssembly.compile(readFileSync(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))));
const root = join(import.meta.dirname, "../..");
const zod = dirname(fileURLToPath(import.meta.resolve("zod")));
const images = new Map<string, Snapshot>();
const active = new Map<number, QuickJS>();
let deadline = 0;
const interruptHandler = () => performance.now() >= deadline;

function loader(files: Record<string, string>) {
  return {
    normalize(base: string, name: string) {
      if (base === "entry" && ["pack/index.ts", "cli/sandbox/guest.ts"].includes(name)) return name;
      if (name === "zod") return "zod/index.js";
      if (name === "#kernel") return "kernel/api";
      if (/^#contracts\/[a-z][a-z0-9-]*$/.test(name)) return name.slice(1) + ".ts";
      const path = posix.join(posix.dirname(base), name);
      if (/^\.{1,2}\//.test(name) && path.startsWith(base.split("/")[0] + "/") && !name.includes("\\")) return path;
      throw Error("Import not allowed: " + name);
    },
    load(path: string) {
      if (path === "kernel/api") return ["plugin", "contract", "contracts", "id"].map(k => `export * from "./${k}.ts";`).join("\n");
      if (path.startsWith("zod/")) return readFileSync(join(zod, path.slice(4)), "utf8");
      if (!/^(pack\/|contracts\/[a-z][a-z0-9-]*\.ts$|kernel\/(plugin|contract|contracts|id)\.ts$|cli\/sandbox\/guest\.ts$)/.test(path))
        throw Error("Import not allowed: " + path);
      const code = path.startsWith("pack/") ? files[path.slice(5)] : readFileSync(join(root, path), "utf8");
      if (typeof code !== "string") throw Error("Import not allowed: " + path);
      return stripTypeScriptTypes(code);
    },
  };
}

function drain(vm: QuickJS) {
  while (vm.executePendingJobs(limit.jobs) === limit.jobs) if (interruptHandler()) throw Error("Sandbox CPU limit");
}

function close(id: number) {
  active.get(id)?.dispose();
  active.delete(id);
}

async function start(id: number, { digest, files, known, texts, language }: any) {
  const options = { wasm, moduleLoader: loader(files), memoryLimit: limit.memory, maxStackSize: limit.stack, interruptHandler };
  const image = images.get(digest);
  const vm = image ? await QuickJS.restore(image, options) : await QuickJS.create(options);
  active.set(id, vm);
  if (!image) {
    const entry = vm.evalCode('import p from "pack/index.ts"; import {boot} from "cli/sandbox/guest.ts"; boot(p)', "entry", EvalFlags.TYPE_MODULE);
    drain(vm);
    if (entry.promiseState !== 1) throw Error("Plugin did not initialize");
    entry.dispose();
    if (images.size >= limit.vms) images.delete(images.keys().next().value!);
    images.set(digest, vm.snapshot());
  }
  if (known) return vm.evalCode(`JSON.stringify({value:describe(${wire(known)})})`).toString();
  for (const name of ["translate", "draw"]) {
    const fn = vm.newFunction(name, arg => {
      if (name === "draw") return vm.newString(String(Math.random()));
      if (!arg?.isString) throw Error("Expected text key");
      const raw = arg.toString();
      if (Buffer.byteLength(raw) > limit.bytes) throw Error("Sandbox message too large");
      const [key, values] = JSON.parse(raw);
      const text = translate(texts, language, key, values);
      if (text === undefined) throw Error("Missing text " + key);
      if (Buffer.byteLength(text) > limit.bytes) throw Error("Sandbox message too large");
      return vm.newString(text);
    });
    vm.setProp(vm.global, name, fn);
    fn.dispose();
  }
}

process.on("disconnect", () => process.exit());
// Serialize turns of the job loop, never the wait for a host reply.
let queue = Promise.resolve();
process.on("message", data => { queue = queue.then(() => dispatch(String(data))); });
async function dispatch(data: string) {
  const { id, message } = JSON.parse(data);
  try {
    deadline = performance.now() + limit.cpu;
    const { files, digest, texts, known, ...payload } = message ?? {};
    let raw = files && await start(id, { files, digest, texts, known, language: payload.language });
    const vm = active.get(id);
    if (!vm) return;
    if (!raw) {
      vm.evalCode(`receive(JSON.parse(${JSON.stringify(wire(message && payload))}))`).dispose();
      if (!message) return close(id);
      drain(vm);
      const out = vm.evalCode("take()");
      raw = out.toString();
      out.dispose();
    }
    if (interruptHandler()) throw Error("Sandbox CPU limit");
    if (Buffer.byteLength(raw) > limit.bytes) throw Error("Sandbox message too large");
    if (!raw.startsWith("[")) close(id);
    process.send!({ id, raw });
  } catch (e) {
    const error = String(e).slice(0, 500);
    close(id);
    process.send!({ id, raw: wire({ error: { code: "unavailable", message: error, retryable: true } }) });
  } finally {
    process.send!({ rss: process.memoryUsage.rss() });
  }
}
