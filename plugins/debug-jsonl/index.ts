import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { debug, definePlugin } from "#kernel";

/** Writes every call to a file, one per line. It holds the whole story, so only use it to look for problems. */
export function debugJsonl(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  return definePlugin({ id: "official.debug-jsonl", scope: "host" }).provide(debug, {
    async record(call) {
      appendFileSync(path, `${JSON.stringify(call)}\n`);
      return null;
    },
  });
}
