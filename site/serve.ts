import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".gif": "image/gif",
};

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "4173" },
    dir: { type: "string", default: join(import.meta.dirname, "dist") },
  },
});

const root = resolve(values.dir);
if (!existsSync(root)) {
  console.error(`Build output missing at ${root}. Run "node build.ts" first.`);
  process.exit(1);
}

const server = createServer(async (req, res) => {
  const url = URL.parse(req.url ?? "/", "http://127.0.0.1");
  const clean = decodeURIComponent(url?.pathname ?? "/").replace(/^\/+/, "");
  let target = resolve(root, clean);
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  if (existsSync(target) && statSync(target).isDirectory()) target = join(target, "index.html");
  if (!existsSync(target)) {
    res.writeHead(404).end("Not found");
    return;
  }
  const content = await readFile(target);
  res
    .writeHead(200, {
      "content-type": MIME[extname(target)] ?? "application/octet-stream",
      "cache-control": "no-cache",
      "content-security-policy": "default-src 'self'",
    })
    .end(content);
});

const port = Number(values.port);
server.listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/`));
