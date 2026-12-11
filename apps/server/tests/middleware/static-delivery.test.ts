import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { streamSSE } from "hono/streaming";
import { staticCacheHeaders } from "../../src/middleware/static-cache.js";
import {
  apiCompression,
  etagMatches,
} from "../../src/middleware/api-compression.js";

const root = mkdtempSync(path.join(tmpdir(), "covel-static-"));
mkdirSync(path.join(root, "assets"));
const script = "console.log('covel');\n".repeat(200);
writeFileSync(path.join(root, "assets", "main-abc123.js"), script);
writeFileSync(path.join(root, "assets", "main-abc123.js.gz"), gzipSync(script));
writeFileSync(
  path.join(root, "index.html"),
  "<!doctype html><title>app</title>",
);
writeFileSync(path.join(root, "icon.png"), Buffer.alloc(64));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// The same order as `app.ts`: API routes, then the static block.
function createApp() {
  const app = new Hono();
  app.use("/api/*", apiCompression());
  const big = { text: "covel ".repeat(2000) };
  app.get("/api/world", (c) => c.json(big));
  app.get("/api/model-relay/requests/r1/stream", (c) => c.json(big));
  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      await stream.writeSSE({ data: "covel ".repeat(500) });
    }),
  );
  app.use("/*", staticCacheHeaders());
  app.use("/*", serveStatic({ root, precompressed: true }));
  app.get("*", serveStatic({ root, path: "/index.html", precompressed: true }));
  return app;
}

describe("static delivery", () => {
  it("serves a hashed asset precompressed and cacheable for a year", async () => {
    const response = await createApp().request("/assets/main-abc123.js", {
      headers: { "Accept-Encoding": "gzip, deflate, br" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  it("sends the plain file to a client that accepts no encoding", async () => {
    const response = await createApp().request("/assets/main-abc123.js");
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("vary")).toMatch(/Accept-Encoding/i);
    expect(await response.text()).toBe(script);
  });

  it("revalidates the page and other unhashed files", async () => {
    const app = createApp();
    for (const target of ["/", "/session", "/icon.png"]) {
      const response = await app.request(target);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-cache");
    }
  });

  it("never marks the page immutable when it stands in for a missing asset", async () => {
    const response = await createApp().request("/assets/gone-123.js");
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-cache");
  });

  it("answers 304 when the browser's copy is current", async () => {
    const app = createApp();
    const first = await app.request("/icon.png");
    const lastModified = first.headers.get("last-modified");
    expect(lastModified).toBeTruthy();
    const again = await app.request("/icon.png", {
      headers: { "If-Modified-Since": lastModified! },
    });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(again.headers.get("content-length")).toBeNull();
    expect(again.headers.get("content-encoding")).toBeNull();
    const stale = await app.request("/icon.png", {
      headers: { "If-Modified-Since": new Date(0).toUTCString() },
    });
    expect(stale.status).toBe(200);
  });
});

describe("API compression", () => {
  const gzip = { headers: { "Accept-Encoding": "gzip" } };

  it("gzips a large JSON answer", async () => {
    const response = await createApp().request("/api/world", gzip);
    expect(response.headers.get("content-encoding")).toBe("gzip");
  });

  it("leaves event streams and model relay streams as sent", async () => {
    const app = createApp();
    const events = await app.request("/api/events", gzip);
    expect(events.headers.get("content-type")).toContain("text/event-stream");
    expect(events.headers.get("content-encoding")).toBeNull();
    const relay = await app.request(
      "/api/model-relay/requests/r1/stream",
      gzip,
    );
    expect(relay.headers.get("content-encoding")).toBeNull();
  });

  it("matches the weak tag gzip gives back to the browser", () => {
    expect(etagMatches('W/"abc"', '"abc"')).toBe(true);
    expect(etagMatches('"x", "abc"', '"abc"')).toBe(true);
    expect(etagMatches('"abcd"', '"abc"')).toBe(false);
    expect(etagMatches(undefined, '"abc"')).toBe(false);
  });
});
