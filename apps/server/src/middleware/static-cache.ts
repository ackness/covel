import type { MiddlewareHandler } from "hono";

/** Vite names every file it emits under /assets/ by a hash of its content. */
const HASHED_ASSET_PATH = /^\/assets\//;

/**
 * Cache policy of the built web app.
 *
 * A file under `/assets/` never changes under its name, so a browser keeps it
 * for a year without asking again. Every other file (the page, the plugin
 * frame, the icon) is checked on each load: `no-cache` plus a 304 answer when
 * the file is unchanged since the browser's copy (`If-Modified-Since`), so
 * a reload moves headers instead of the file. The single-page fallback answers
 * a missing asset with the page itself; that answer is never marked immutable.
 */
export function staticCacheHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (c.res.status !== 200 || c.res.headers.has("Cache-Control")) {
      revalidate(c);
      return;
    }
    const isPage = c.res.headers.get("Content-Type")?.startsWith("text/html");
    c.header(
      "Cache-Control",
      HASHED_ASSET_PATH.test(c.req.path) && !isPage
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    );
    // Compressible files have a `.br`/`.gz` twin; a shared cache must not
    // hand the plain copy to every client.
    if (!/\bAccept-Encoding\b/i.test(c.res.headers.get("Vary") ?? ""))
      c.res.headers.append("Vary", "Accept-Encoding");
    revalidate(c);
  };
}

type Context = Parameters<MiddlewareHandler>[0];

function revalidate(c: Context): void {
  if (c.res.status !== 200 || c.req.method !== "GET") return;
  const lastModified = Date.parse(c.res.headers.get("Last-Modified") ?? "");
  const since = Date.parse(c.req.header("If-Modified-Since") ?? "");
  if (Number.isNaN(lastModified) || Number.isNaN(since)) return;
  if (lastModified > since) return;
  void c.res.body?.cancel();
  // Hono copies the old answer's headers onto a newly assigned c.res, so
  // drop the body headers after the assignment, not before.
  c.res = new Response(null, { status: 304, headers: c.res.headers });
  c.res.headers.delete("Content-Length");
  c.res.headers.delete("Content-Encoding");
}
