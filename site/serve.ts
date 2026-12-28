import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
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
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

export type PreviewServerOptions = {
  readFile?: (path: string) => Promise<Buffer>;
};

export function createPreviewServer(rootDir: string, options: PreviewServerOptions = {}): Server {
  const root = resolve(rootDir);
  const read = options.readFile ?? ((p: string) => readFile(p));

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = URL.parse(req.url ?? "/", "http://127.0.0.1");
    let clean: string;
    try {
      clean = decodeURIComponent(url?.pathname ?? "/").replace(/^\/+/, "");
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Bad request");
      return;
    }

    let target = resolve(root, clean);
    const rel = relative(root, target);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("Forbidden");
      return;
    }

    try {
      const info = await stat(target);
      if (info.isDirectory()) target = join(target, "index.html");
      const content = await read(target);
      res
        .writeHead(200, {
          "content-type": MIME[extname(target)] ?? "application/octet-stream",
          "cache-control": "no-cache",
          "content-security-policy": "default-src 'self'; img-src 'self' https://img.shields.io; connect-src 'self' https://api.github.com",
        })
        .end(content);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
        if (!res.headersSent) res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("Internal server error");
      else res.end();
    }
  }

  return createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("Internal server error");
      else res.end();
    });
  });
}

if (import.meta.main) {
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

  const port = Number(values.port);
  createPreviewServer(root).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/`));
}
