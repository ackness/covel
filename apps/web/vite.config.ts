import { defineConfig, loadEnv, type Plugin, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from "node:zlib";
import { injectPageCsp } from "./src/lib/page-csp.js";

const RUNTIME_PROXY_PATHS = ["/api", "/plugin-assets"] as const;

const RUNTIME_NOT_READY_BODY = JSON.stringify({
  error: "runtime server not ready",
});

/**
 * The runtime server (3001) boots a few seconds after Vite. Until it's up,
 * proxied `/api/*` requests hit ECONNREFUSED — Vite's default handler answers
 * with a 500 or resets the socket, so the first page load fails and the user
 * has to reload. Answer with a clean 503 ("backend not ready") instead: the
 * frontend `request()` helper retries idempotent GETs on 503, so the first load
 * simply waits for the server to finish booting — no manual reload needed.
 */
const configureRuntimeProxy: NonNullable<ProxyOptions["configure"]> = (
  proxy,
) => {
  proxy.on("error", (_err, _req, res) => {
    if ("writeHead" in res && !res.headersSent && !res.writableEnded) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(RUNTIME_NOT_READY_BODY);
    }
  });
  proxy.on("proxyRes", (upstreamResponse, _req, response) => {
    // A broken upstream stream does not end the pipe, leaving SSE readers pending.
    upstreamResponse.on("error", () => response.destroy());
    upstreamResponse.on("close", () => {
      if (!upstreamResponse.complete) response.destroy();
    });
  });
};

function readEnvString(
  name: string,
  fallback: string,
  env: Record<string, string | undefined>,
): string {
  const value = env[name];
  return value === undefined || value === "" ? fallback : value;
}

function readEnvInt(
  name: string,
  fallback: number,
  env: Record<string, string | undefined>,
): number {
  const raw = readEnvString(name, "", env);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function resolveRuntimeProxyTarget(
  env: Record<string, string | undefined> = process.env,
): string {
  const host = readEnvString("RUNTIME_HOST", "127.0.0.1", env);
  const port = readEnvInt(
    "RUNTIME_PORT",
    readEnvInt("SERVER_PORT", 3001, env),
    env,
  );
  return `http://${host}:${port}`;
}

export function createRuntimeProxyConfig(
  env: Record<string, string | undefined> = process.env,
): Record<string, ProxyOptions> {
  const target = resolveRuntimeProxyTarget(env);
  const entry: ProxyOptions = { target, configure: configureRuntimeProxy };

  return Object.fromEntries(RUNTIME_PROXY_PATHS.map((path) => [path, entry]));
}

// Pages are left out: the server rewrites the page's policy on shared hosts
// (middleware/page-relay-policy.ts), which needs the plain text.
const PRECOMPRESSIBLE_FILE = /\.(?:js|mjs|css|svg|json|txt|webmanifest)$/;

/**
 * Write a Brotli (`.br`) and a gzip (`.gz`) copy next to every text file of
 * a finished build. The server sends them to browsers that accept them
 * (`serveStatic` with `precompressed`), so a small hosted instance never
 * compresses on the fly and a slow link moves about a quarter of the bytes.
 * Small files, and files a format does not shrink by a tenth, keep no copy.
 */
export function precompressDirectory(dir: string, minBytes = 1024): number {
  let written = 0;
  for (const entry of readdirSync(dir, {
    withFileTypes: true,
    recursive: true,
  })) {
    if (!entry.isFile() || !PRECOMPRESSIBLE_FILE.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const source = readFileSync(file);
    if (source.length < minBytes) continue;
    const copies: Array<[string, Buffer]> = [
      [
        ".br",
        brotliCompressSync(source, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]:
              zlibConstants.BROTLI_MAX_QUALITY,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: source.length,
          },
        }),
      ],
      [".gz", gzipSync(source, { level: 9 })],
    ];
    for (const [suffix, compressed] of copies) {
      if (compressed.length > source.length * 0.9) continue;
      writeFileSync(file + suffix, compressed);
      written++;
    }
  }
  return written;
}

function precompressBuild(): Plugin {
  let outDir = "";
  return {
    name: "covel-precompress",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      precompressDirectory(outDir);
    },
  };
}

function resolveWorkspaceRoot(): string {
  return fileURLToPath(new URL("../../", import.meta.url));
}

export default defineConfig(({ mode }) => ({
  envDir: resolveWorkspaceRoot(),
  root: fileURLToPath(new URL("./", import.meta.url)),
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  plugins: [
    tailwindcss(),
    react(),
    precompressBuild(),
    {
      name: "covel-page-csp",
      transformIndexHtml: (html, context) =>
        injectPageCsp(html, Boolean(context.server)),
    },
  ],
  server: {
    proxy: createRuntimeProxyConfig(loadEnv(mode, resolveWorkspaceRoot(), "")),
    fs: {
      allow: [resolveWorkspaceRoot()],
    },
  },
  build: {
    outDir: fileURLToPath(new URL("../../dist/web", import.meta.url)),
    emptyOutDir: true,
    // Bundle budget: warn (don't fail) when any chunk exceeds 600 kB raw.
    // The entry chunk currently sits ~906 kB raw (≈1.40 MB / 400 kB gzip of
    // eager JS on first paint) and so trips this warning on every build —
    // deliberately, until the landing surface is trimmed further. Raising the
    // floor to silence it would hide the regression it is there to catch.
    chunkSizeWarningLimit: 600,
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        design: fileURLToPath(new URL("./design-system.html", import.meta.url)),
      },
      output: {
        // Stage 6 (audit): split heavy vendors and feature surfaces out of
        // the main chunk so the first-paint critical path doesn't ship
        // dependencies the homepage / session view never touches.
        //
        // Naming convention:
        //   - `react-vendor`: React + react-dom (always needed at root)
        //   - `router-vendor`: TanStack Router (always needed at root)
        //   - `i18n-vendor`: i18next + react-i18next (used everywhere)
        //   - `markdown-vendor`: react-markdown + remark/rehype (lazy on
        //                       message render)
        //   - `json-render-vendor` / `radix-vendor` / `forms-vendor`: see below
        //
        // NOTE: react-force-graph + d3 are deliberately NOT given a group.
        // They are reachable only through `lazy(() => import(...))` in
        // lib/graph-canvas.tsx, so Rolldown already isolates them in an async
        // chunk. Forcing them into a named group pulled a shared React CJS
        // interop module in with them, which made every other chunk — react-
        // vendor included — statically depend on 194 kB of graph code on the
        // landing page. Measured, not theoretical: see the audit.
        codeSplitting: {
          groups: [
            {
              name: "react-vendor",
              priority: 30,
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
            },
            // Zod validates panel + form boundaries and is needed eagerly (the
            // settings registry builds its schemas at boot). Zod's settings
            // (`lib/zod-config.ts`) travel with Zod so a vendor chunk that
            // builds schemas while loading never makes Zod probe for `eval`
            // first. Must outrank `json-render-vendor` (which depends on zod)
            // so zod stays in `forms-vendor` alongside `zod-config.ts`.
            // `yaml` is NOT listed here: it is only reached through
            // `await import("yaml")` in the dimension importer, and grouping
            // it with zod would drag it onto the critical path.
            {
              name: "forms-vendor",
              priority: 25,
              test: /(?:[\\/]src[\\/]lib[\\/]zod-config\.ts$|[\\/]node_modules[\\/]zod[\\/])/,
            },
            {
              name: "router-vendor",
              priority: 20,
              test: /[\\/]node_modules[\\/]@tanstack[\\/](?:react-)?router/,
            },
            {
              name: "i18n-vendor",
              priority: 20,
              test: /[\\/]node_modules[\\/](?:react-i18next|i18next)[\\/]/,
            },
            {
              name: "markdown-vendor",
              priority: 20,
              test: /[\\/]node_modules[\\/](?:react-markdown|remark-|rehype-|hast-util|mdast-util|micromark)/,
            },
            // Radix primitives (dialog/tabs/scroll-area/…) + the umbrella
            // Radix UI packages — shared across screens.
            {
              name: "radix-vendor",
              priority: 20,
              test: /[\\/]node_modules[\\/]@radix-ui[\\/]/,
            },
            // json-render engine (core + react bindings) — drives every plugin
            // panel and the message surface, so it can't be lazy, but peeling it
            // into its own chunk trims the main bundle and lets it load in
            // parallel (M-03 bundle budget). Lower priority than `react-vendor`
            // and `forms-vendor` so its transitive `react`/`zod` deps stay there.
            {
              name: "json-render-vendor",
              priority: 10,
              test: /[\\/]node_modules[\\/]@json-render[\\/]/,
            },
          ],
        },
      },
    },
  },
}));
