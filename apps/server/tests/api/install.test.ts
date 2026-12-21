import { createInProcessSessionLock } from "../../src/lib/session-lock.js";
/**
 * Install route tests — drag-and-drop plugin + world package import.
 *
 * Covers:
 *   - happy path (plugin + world)
 *   - zip-slip rejection (entry path escapes target)
 *   - invalid manifest rejection
 *   - overwrite rejection (409 when target exists)
 *   - missing multipart field (400)
 *   - multi-runtime plugin layout (runtimes/<sub>/RUNTIME.md)
 */

import {
  mkdtemp,
  mkdir,
  access,
  rm,
  readFile,
  writeFile,
  rename,
  readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import yazl from "yazl";
import { createMemoryStore } from "@covel/store/memory";
import { worldRoutes } from "../../src/routes/api/worlds.js";
import { installRoutes } from "../../src/routes/api/install.js";
import { createRequestBodyLimitMiddleware } from "../../src/middleware/request-body-limit.js";
import { makeErrorHandler } from "../../src/api-error.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

// ── Env override helpers ────────────────────────────────────────

function createTestApp(store = createMemoryStore()): Hono {
  const app = new Hono();
  app.onError(makeErrorHandler("[test]", false));
  const sessionLock = createInProcessSessionLock();
  app.use("*", async (c, next) => {
    c.set("store", store);
    c.set("sessionLock", sessionLock);
    c.set("worldsDirs", [worldsDir]);
    await next();
  });
  app.route("/api/install", installRoutes);
  app.route("/api/worlds", worldRoutes);
  return app;
}

function createBodyLimitedTestApp(): Hono {
  const app = new Hono();
  app.use("*", createRequestBodyLimitMiddleware());
  app.route("/api/install", installRoutes);
  return app;
}

/**
 * App that wires `reservedPluginIds` the way `bootstrapApi()` does (via DI
 * middleware) so we can assert the install route consumes the injected,
 * directory-derived reservation set instead of a module-level constant.
 */
function createReservedTestApp(reserved: ReadonlySet<string>): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("reservedPluginIds", reserved);
    await next();
  });
  app.route("/api/install", installRoutes);
  return app;
}

function zipToBuffer(zip: yazl.ZipFile): Promise<Buffer> {
  return new Promise((resolveFn, rejectFn) => {
    const chunks: Buffer[] = [];
    zip.outputStream.on("data", (c: Buffer) => chunks.push(c));
    zip.outputStream.on("end", () => resolveFn(Buffer.concat(chunks)));
    zip.outputStream.on("error", rejectFn);
    zip.end();
  });
}

function buildZip(entries: Record<string, string>): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const [name, content] of Object.entries(entries)) {
    zip.addBuffer(Buffer.from(content, "utf-8"), name);
  }
  return zipToBuffer(zip);
}

it("rejects an unsupported uploaded ZIP compression method as client input", async () => {
  const zip = await buildZip({ "package.json": "{}" });
  const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  zip.writeUInt16LE(99, 8);
  zip.writeUInt16LE(99, central + 10);
  const response = await postZip(createTestApp(), "/api/install/plugin", zip);
  expect(response.status).toBe(400);
});

function isYazlSafe(name: string): boolean {
  if (name.length === 0) return false;
  if (name.startsWith("/")) return false;
  if (name.includes("..")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00]/.test(name)) return false;
  return true;
}

/**
 * Build a zip where some entries may have paths yazl normally refuses
 * (absolute, parent traversal). Strategy: write unsafe entries under a
 * length-matched placeholder name, then substitute bytes back into the
 * emitted zip.
 */
async function buildZipWithRawEntries(
  entries: Array<{ name: string; content: string }>,
): Promise<Buffer> {
  const substitutions: Array<{ placeholder: string; target: string }> = [];
  const zip = new yazl.ZipFile();
  entries.forEach((entry, i) => {
    if (isYazlSafe(entry.name)) {
      zip.addBuffer(Buffer.from(entry.content, "utf-8"), entry.name);
      return;
    }
    const seed = `UT${i}_`;
    const targetLen = Buffer.byteLength(entry.name, "utf-8");
    if (targetLen < seed.length) {
      throw new Error(`malicious name too short: ${entry.name}`);
    }
    const placeholder = seed + "X".repeat(targetLen - seed.length);
    substitutions.push({ placeholder, target: entry.name });
    zip.addBuffer(Buffer.from(entry.content, "utf-8"), placeholder);
  });

  const buf = await zipToBuffer(zip);
  for (const { placeholder, target } of substitutions) {
    const ph = Buffer.from(placeholder, "utf-8");
    const tg = Buffer.from(target, "utf-8");
    let idx = 0;
    while ((idx = buf.indexOf(ph, idx)) !== -1) {
      tg.copy(buf, idx);
      idx += tg.length;
    }
  }
  return buf;
}

async function postZip(
  app: Hono,
  url: string,
  zipBuffer: Buffer,
  fileName = "upload.zip",
): Promise<Response> {
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(zipBuffer)], { type: "application/zip" }),
    fileName,
  );
  return app.request(url, { method: "POST", body: form });
}

async function dirExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

// ── Fixtures ────────────────────────────────────────────────────

const VALID_PLUGIN_MD = `---
id: test-plugin
kind: plugin
description: A test plugin
runtime:
  schedule:
    trigger:
      type: manual
---

# Test Plugin

Test plugin body.
`;

/** A manifest that leaves the ID to the directory or package.json. */
const WITHOUT_ID = VALID_PLUGIN_MD.replaceAll("id: test-plugin\n", "");

const VALID_PACKAGE_JSON = JSON.stringify(
  {
    name: "@covel/plugin-test-plugin",
    version: "0.0.1",
    type: "module",
  },
  null,
  2,
);

const VALID_WORLD_YAML = `id: test-world
name: Test World
version: "0.1.0"
summary: A synthetic world for install tests.
defaultLocale: en
tags:
  - test
`;

const VALID_WORLD_MD = "# Test World\n\nSynthetic lore.\n";

// ── Harness ─────────────────────────────────────────────────────

let tempRoot: string;
let pluginsDir: string;
let worldsDir: string;
let prevPluginsDir: string | undefined;
let prevWorldsDir: string | undefined;
let prevUserPluginsDir: string | undefined;
let prevUserWorldsDir: string | undefined;
let prevDesktopRestToken: string | undefined;
let prevInstallApiEnabled: string | undefined;
let prevNodeEnv: string | undefined;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "covel-install-"));
  pluginsDir = path.join(tempRoot, "plugins");
  worldsDir = path.join(tempRoot, "worlds");
  await mkdir(pluginsDir, { recursive: true });
  await mkdir(worldsDir, { recursive: true });

  prevPluginsDir = process.env.COVEL_PLUGINS_DIR;
  prevWorldsDir = process.env.COVEL_WORLDS_DIR;
  prevUserPluginsDir = process.env.COVEL_USER_PLUGINS_DIR;
  prevUserWorldsDir = process.env.COVEL_USER_WORLDS_DIR;
  prevDesktopRestToken = process.env.COVEL_DESKTOP_REST_TOKEN;
  prevInstallApiEnabled = process.env.COVEL_INSTALL_API_ENABLED;
  prevNodeEnv = process.env.NODE_ENV;

  // The install routes prefer userPluginsDir/userWorldsDir; force those via env.
  process.env.COVEL_USER_PLUGINS_DIR = pluginsDir;
  process.env.COVEL_USER_WORLDS_DIR = worldsDir;
  // Clear the non-user-scoped vars so the resolve order is unambiguous.
  delete process.env.COVEL_PLUGINS_DIR;
  delete process.env.COVEL_WORLDS_DIR;
  delete process.env.COVEL_DESKTOP_REST_TOKEN;
  delete process.env.COVEL_INSTALL_API_ENABLED;
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  if (prevPluginsDir === undefined) delete process.env.COVEL_PLUGINS_DIR;
  else process.env.COVEL_PLUGINS_DIR = prevPluginsDir;
  if (prevWorldsDir === undefined) delete process.env.COVEL_WORLDS_DIR;
  else process.env.COVEL_WORLDS_DIR = prevWorldsDir;
  if (prevUserPluginsDir === undefined)
    delete process.env.COVEL_USER_PLUGINS_DIR;
  else process.env.COVEL_USER_PLUGINS_DIR = prevUserPluginsDir;
  if (prevUserWorldsDir === undefined) delete process.env.COVEL_USER_WORLDS_DIR;
  else process.env.COVEL_USER_WORLDS_DIR = prevUserWorldsDir;
  if (prevDesktopRestToken === undefined)
    delete process.env.COVEL_DESKTOP_REST_TOKEN;
  else process.env.COVEL_DESKTOP_REST_TOKEN = prevDesktopRestToken;
  if (prevInstallApiEnabled === undefined)
    delete process.env.COVEL_INSTALL_API_ENABLED;
  else process.env.COVEL_INSTALL_API_ENABLED = prevInstallApiEnabled;
  if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = prevNodeEnv;
});

// ── Plugin install ──────────────────────────────────────────────

describe("POST /api/install/plugin", () => {
  it("requires the desktop bearer token when configured", async () => {
    process.env.COVEL_DESKTOP_REST_TOKEN = "install-token";
    const app = createTestApp();
    const zip = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD,
      "package.json": VALID_PACKAGE_JSON,
    });

    expect((await postZip(app, "/api/install/plugin", zip)).status).toBe(401);
    const wrong = new FormData();
    wrong.append(
      "file",
      new Blob([new Uint8Array(zip)], { type: "application/zip" }),
      "upload.zip",
    );
    expect(
      (
        await app.request("/api/install/plugin", {
          method: "POST",
          headers: { Authorization: "Bearer wrong-token" },
          body: wrong,
        })
      ).status,
    ).toBe(401);

    const ok = new FormData();
    ok.append(
      "file",
      new Blob([new Uint8Array(zip)], { type: "application/zip" }),
      "upload.zip",
    );
    const res = await app.request("/api/install/plugin", {
      method: "POST",
      headers: { Authorization: "Bearer install-token" },
      body: ok,
    });
    expect(res.status).toBe(201);
  });

  it("requires explicit production opt-in when no bearer token is configured", async () => {
    process.env.NODE_ENV = "production";
    const app = createTestApp();
    const zip = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD,
      "package.json": VALID_PACKAGE_JSON,
    });

    const blocked = await postZip(app, "/api/install/plugin", zip);
    expect(blocked.status).toBe(403);

    process.env.COVEL_INSTALL_API_ENABLED = "1";
    const enabledApp = createTestApp();
    const allowed = await postZip(enabledApp, "/api/install/plugin", zip);
    expect(allowed.status).toBe(201);
  });

  it("accepts uploads above the global body limit on the install branch", async () => {
    const app = createBodyLimitedTestApp();
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from(VALID_PACKAGE_JSON, "utf-8"), "package.json");
    zip.addBuffer(Buffer.from(VALID_PLUGIN_MD, "utf-8"), "PLUGIN.md");
    zip.addBuffer(randomBytes(2 * 1024 * 1024), "payload.bin");
    const zipBuf = await zipToBuffer(zip);

    expect(zipBuf.byteLength).toBeGreaterThan(1 * 1024 * 1024);
    expect(zipBuf.byteLength).toBeLessThan(20 * 1024 * 1024);
    const res = await postZip(app, "/api/install/plugin", zipBuf);
    expect(res.status).toBe(201);
  });

  it("accepts a valid single-runtime plugin package", async () => {
    const app = createTestApp();
    const zip = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD,
      "package.json": VALID_PACKAGE_JSON,
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      ok: boolean;
      id: string;
      restartRequired: boolean;
      path?: unknown;
    };
    expect(body.ok).toBe(true);
    // Install id / dir use the canonical ID (manifest root name), not
    // the un-stripped npm basename.
    expect(body.id).toBe("test-plugin");
    expect(body.restartRequired).toBe(true);
    // Absolute filesystem path must not leak to the client.
    expect(body.path).toBeUndefined();

    const installedPlugin = path.join(pluginsDir, "test-plugin", "PLUGIN.md");
    await expect(readFile(installedPlugin, "utf-8")).resolves.toContain(
      "id: test-plugin",
    );
  });

  it("refuses a package whose package.json is not ESM", async () => {
    const app = createTestApp();
    const zip = await buildZip({
      "package.json": JSON.stringify({ name: "cjs-plugin" }),
      "PLUGIN.md":
        "---\nid: cjs-plugin\nkind: plugin\ndescription: CommonJS fixture\n---\n",
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain(
      'package.json must declare \\"type\\": \\"module\\"',
    );
    expect(await dirExists(path.join(pluginsDir, "cjs-plugin"))).toBe(false);
  });

  it("accepts a multi-runtime layout with a required root PLUGIN.md", async () => {
    const app = createTestApp();
    const zip = await buildZip({
      "package.json": JSON.stringify({ name: "multi-plugin", type: "module" }),
      "PLUGIN.md":
        "---\nid: multi-plugin\nkind: plugin\ndescription: Multi runtime fixture\n---\n",
      "runtimes/a/RUNTIME.md":
        "---\nschedule:\n  trigger: {type: manual}\n---\n",
      "runtimes/b/RUNTIME.md":
        "---\nschedule:\n  trigger: {type: manual}\n---\n",
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    expect(body.id).toBe("multi-plugin");
    expect(
      await dirExists(path.join(pluginsDir, "multi-plugin", "runtimes", "a")),
    ).toBe(true);
  });

  it.each<{
    name: string;
    files: Record<string, string>;
    error: RegExp;
  }>([
    {
      name: "missing root",
      files: { "runtimes/worker/RUNTIME.md": "---\n---\n" },
      error: /root PLUGIN/,
    },
    {
      name: "legacy child",
      files: {
        "PLUGIN.md":
          "---\nid: test-plugin\nkind: plugin\ndescription: Fixture\n---\n",
        "runtimes/worker/PLUGIN.md": "---\n---\n",
      },
      error: /RUNTIME.md/,
    },
    {
      name: "mixed inline and child",
      files: {
        "PLUGIN.md": VALID_PLUGIN_MD,
        "runtimes/worker/RUNTIME.md": "---\n---\n",
      },
      error: /cannot coexist/,
    },
  ])(
    "rejects invalid current-format bundle: $name",
    async ({ files, error }) => {
      const zip = await buildZip({
        ...files,
        "package.json": VALID_PACKAGE_JSON,
      });
      const response = await postZip(
        createTestApp(),
        "/api/install/plugin",
        zip,
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(error);
      expect(await dirExists(path.join(pluginsDir, "test-plugin"))).toBe(false);
    },
  );

  it("rejects zip-slip entries", async () => {
    const app = createTestApp();
    const zip = await buildZipWithRawEntries([
      { name: "package.json", content: VALID_PACKAGE_JSON },
      { name: "PLUGIN.md", content: VALID_PLUGIN_MD },
      { name: "../escaped.txt", content: "malicious" },
    ]);
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error.toLowerCase()).toMatch(
      /unsafe|invalid|traversal|relative/,
    );
  });

  it("installs a package without package.json", async () => {
    const app = createTestApp();
    const zip = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD,
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    expect(body.id).toBe("test-plugin");
  });

  it.each<{ name: string; files: Record<string, string>; id: string }>([
    {
      name: "the archive's top-level directory",
      files: {
        "probe-notes/PLUGIN.md": WITHOUT_ID,
        "probe-notes/package.json": VALID_PACKAGE_JSON,
      },
      id: "probe-notes",
    },
    {
      name: "the package.json name",
      files: {
        "PLUGIN.md": WITHOUT_ID,
        "package.json": JSON.stringify({
          name: "@someone/plugin-probe-notes",
          type: "module",
        }),
      },
      id: "probe-notes",
    },
  ])(
    "takes the ID from $name when PLUGIN.md writes none",
    async ({ files, id }) => {
      const app = createTestApp();
      const res = await postZip(
        app,
        "/api/install/plugin",
        await buildZip(files),
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string };
      expect(body.id).toBe(id);
      const installed = await readFile(
        path.join(pluginsDir, id, "PLUGIN.md"),
        "utf8",
      );
      expect(installed).not.toMatch(/^id:/m);
    },
  );

  it("rejects a package whose ID cannot be worked out", async () => {
    const app = createTestApp();
    const res = await postZip(
      app,
      "/api/install/plugin",
      await buildZip({ "PLUGIN.md": WITHOUT_ID }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/\bid\b/);
  });

  it("rejects missing PLUGIN.md", async () => {
    const app = createTestApp();
    const zip = await buildZip({
      "package.json": VALID_PACKAGE_JSON,
      "README.md": "hello",
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/PLUGIN\.md/);
  });

  it("rejects invalid frontmatter", async () => {
    const app = createTestApp();
    const zip = await buildZip({
      "PLUGIN.md": "---\nname: bad\n---\nno pluginType no stage\n",
      "package.json": VALID_PACKAGE_JSON,
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(400);
  });

  it.each(["native", "EPERM"])("rejects overwrite (%s)", async (code) => {
    const app = createTestApp();
    // Simulate a previously-installed plugin: the dir is non-empty.
    const existingDir = path.join(pluginsDir, "test-plugin");
    await mkdir(existingDir, { recursive: true });
    await writeFile(path.join(existingDir, "marker.txt"), "existing-install");
    if (code === "EPERM") {
      vi.mocked(rename).mockRejectedValueOnce(
        Object.assign(new Error("synthetic Windows rename failure"), { code }),
      );
    }

    const zip = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD,
      "package.json": VALID_PACKAGE_JSON,
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/already exists/);

    // Existing install must still be intact (not stomped by a failed rename).
    await expect(
      readFile(path.join(existingDir, "marker.txt"), "utf-8"),
    ).resolves.toBe("existing-install");
    expect(await readdir(pluginsDir)).toEqual(["test-plugin"]);
  });

  it("does not report permission failures as existing packages", async () => {
    const app = createTestApp();
    const zip = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD,
      "package.json": VALID_PACKAGE_JSON,
    });
    vi.mocked(rename).mockRejectedValueOnce(
      Object.assign(new Error("synthetic access denied"), { code: "EPERM" }),
    );

    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({
      error: "Internal server error",
    });
    expect(await readdir(pluginsDir)).toEqual([]);
  });

  it("rejects request without multipart file", async () => {
    const app = createTestApp();
    const res = await app.request("/api/install/plugin", {
      method: "POST",
      body: new FormData(),
    });
    expect(res.status).toBe(400);
  });

  it("rejects oversized Content-Length before parsing body (413)", async () => {
    const app = createTestApp();
    const res = await app.request("/api/install/plugin", {
      method: "POST",
      headers: {
        // 100 MB — above the 20 MB cap.
        "content-length": String(100 * 1024 * 1024),
        "content-type": "multipart/form-data; boundary=----covel-test",
      },
      // An empty body is fine; the handler should reject before reading it.
      body: "------covel-test--\r\n",
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/exceeds/);
  });

  it("installs under the written id, whatever package.json names", async () => {
    const app = createTestApp();
    const renamed = VALID_PLUGIN_MD.replace(
      "id: test-plugin",
      "id: other-plugin",
    );
    const zip = await buildZip({
      "PLUGIN.md": renamed,
      "package.json": VALID_PACKAGE_JSON,
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    expect(body.id).toBe("other-plugin");
  });

  it("rejects a third-party package that claims a reserved builtin id (409)", async () => {
    // `reservedPluginIds` is derived at boot from the bundled `plugins/` set; a
    // package.json whose bare name matches a builtin would install into the same
    // directory id and shadow that plugin's plugin_data namespace.
    const app = createReservedTestApp(new Set(["narrator"]));
    const zip = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD.replace("id: test-plugin", "id: narrator"),
      "package.json": JSON.stringify({
        name: "narrator",
        version: "0.0.1",
        type: "module",
      }),
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/reserved/i);
  });

  it("rejects the scoped-npm reserved-ID bypass: @covel/plugin-narrator + name:narrator ", async () => {
    // Pre-fix, the reserved check ran against the un-stripped npm basename
    // ("plugin-narrator" ∉ reserved) while the loader keyed everything on the
    // manifest root ("narrator") — a canonical-identity split that let the
    // bundle impersonate the builtin narrator's store/proposal/hook identity.
    const app = createReservedTestApp(new Set(["narrator"]));
    const zip = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD.replace("id: test-plugin", "id: narrator"),
      "package.json": JSON.stringify({
        name: "@covel/plugin-narrator",
        version: "0.0.1",
        type: "module",
      }),
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/reserved/i);
  });

  it("checks the reserved IDs against the written id, not the package.json name", async () => {
    // package.json says "innocent" but the loader would register "narrator".
    const app = createReservedTestApp(new Set(["narrator"]));
    const zip = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD.replace("id: test-plugin", "id: narrator"),
      "package.json": JSON.stringify({
        name: "@covel/plugin-innocent",
        version: "0.0.1",
        type: "module",
      }),
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/reserved/i);
  });

  it("still accepts a non-reserved id when the reserved set is wired", async () => {
    const app = createReservedTestApp(new Set(["narrator"]));
    const zip = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD,
      "package.json": VALID_PACKAGE_JSON,
    });
    const res = await postZip(app, "/api/install/plugin", zip);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    expect(body.id).toBe("test-plugin");
  });

  it("rejects symlink entries", async () => {
    const app = createTestApp();
    // yazl doesn't expose `mode`, so we craft a symlink entry using addReadStream-style
    // metadata. Easiest path: encode Unix mode bits directly via the low-level API by
    // mutating externalFileAttributes after the fact is tricky; instead, we round-trip
    // through the yazl AST using the `mode` option on addBuffer (undocumented).
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from(VALID_PACKAGE_JSON, "utf-8"), "package.json");
    zip.addBuffer(Buffer.from(VALID_PLUGIN_MD, "utf-8"), "PLUGIN.md");
    // Unix symlink: st_mode = 0o120000 | 0o644 = 0o120644 → externalFileAttributes = mode << 16.
    // yazl will set versionMadeBy to Unix (3) only when `mode` option is passed.
    zip.addBuffer(Buffer.from("/etc/passwd", "utf-8"), "evil-link", {
      mode: 0o120644,
    } as unknown as { mode: number; mtime?: Date });
    const zipBuf = await zipToBuffer(zip);

    const res = await postZip(app, "/api/install/plugin", zipBuf);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/unsupported entry type/);
  });

  it("rejects high-ratio zip bombs (uncompressed/compressed > 100x)", async () => {
    const app = createTestApp();
    // 2 MB of zeros compresses to < 10 KB with deflate — ratio ≫ 100x.
    const bombPayload = Buffer.alloc(2 * 1024 * 1024, 0);
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from(VALID_PACKAGE_JSON, "utf-8"), "package.json");
    zip.addBuffer(Buffer.from(VALID_PLUGIN_MD, "utf-8"), "PLUGIN.md");
    zip.addBuffer(bombPayload, "payload.bin");
    const zipBuf = await zipToBuffer(zip);

    const res = await postZip(app, "/api/install/plugin", zipBuf);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/ratio|expansion/i);
  });

  it("rejects a zip bomb whose payload entry spoofs uncompressedSize as 0", async () => {
    const app = createTestApp();
    const bombPayload = Buffer.alloc(2 * 1024 * 1024, 0);
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from(VALID_PACKAGE_JSON, "utf-8"), "package.json");
    zip.addBuffer(Buffer.from(VALID_PLUGIN_MD, "utf-8"), "PLUGIN.md");
    zip.addBuffer(bombPayload, "payload.bin");
    const zipBuf = await zipToBuffer(zip);

    // Patch only payload.bin's central-directory uncompressedSize (+24 from PK\x01\x02) to 0.
    const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    let offset = 0;
    let patched = false;
    while ((offset = zipBuf.indexOf(cdSig, offset)) !== -1) {
      const nameLen = zipBuf.readUInt16LE(offset + 28);
      const name = zipBuf
        .subarray(offset + 46, offset + 46 + nameLen)
        .toString("utf-8");
      if (name === "payload.bin") {
        zipBuf.writeUInt32LE(0, offset + 24);
        patched = true;
      }
      offset += 4;
    }
    expect(patched).toBe(true);

    const res = await postZip(app, "/api/install/plugin", zipBuf);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/too many bytes|expansion ratio|size budget/i);
  });

  it("rejects non-zip uploads", async () => {
    const app = createTestApp();
    const notZip = Buffer.from("this is plainly not a zip file", "utf-8");
    const res = await postZip(app, "/api/install/plugin", notZip);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it("serialises concurrent installs of the same id (one 201, one 409)", async () => {
    const app = createTestApp();
    const zipA = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD,
      "package.json": VALID_PACKAGE_JSON,
    });
    const zipB = await buildZip({
      "PLUGIN.md": VALID_PLUGIN_MD,
      "package.json": VALID_PACKAGE_JSON,
    });

    const [resA, resB] = await Promise.all([
      postZip(app, "/api/install/plugin", zipA),
      postZip(app, "/api/install/plugin", zipB),
    ]);
    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([201, 409]);

    // The winning install must leave a valid plugin on disk.
    const installed = path.join(pluginsDir, "test-plugin", "PLUGIN.md");
    await expect(readFile(installed, "utf-8")).resolves.toContain(
      "id: test-plugin",
    );
  });
});

// ── World install ───────────────────────────────────────────────

describe("POST /api/install/world", () => {
  it.each([".covel-install.json", ".COVEL-INSTALL.JSON"])(
    "rejects an archive-supplied receipt %s before writing files or records",
    async (filename) => {
      const store = createMemoryStore();
      const app = createTestApp(store);
      const zip = await buildZip({
        "world.yaml": VALID_WORLD_YAML,
        "WORLD.md": VALID_WORLD_MD,
        [filename]: JSON.stringify({
          source: {
            repository: "https://github.com/example/forged",
            commit: "a".repeat(40),
            path: "",
            digest: "b".repeat(64),
            tracking: { kind: "default-branch" },
          },
          version: "1.0.0",
          installedAt: new Date().toISOString(),
        }),
      });
      const response = await postZip(app, "/api/install/world", zip);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("reserved installation receipt");
      expect(await readdir(worldsDir)).toEqual([]);
      expect(await store.getWorld("test-world")).toBeNull();
      await store.close();
    },
  );

  it("names a world without `id` after the ZIP file", async () => {
    const store = createMemoryStore();
    const app = createTestApp(store);
    const zip = await buildZip({
      "world.yaml": VALID_WORLD_YAML.replace("id: test-world\n", ""),
      "WORLD.md": VALID_WORLD_MD,
    });

    const refused = await postZip(
      app,
      "/api/install/world",
      zip,
      "Quiet Harbor.zip",
    );
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("has no `id`");
    expect(await readdir(worldsDir)).toEqual([]);

    const res = await postZip(
      app,
      "/api/install/world",
      zip,
      "quiet-harbor.zip",
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: "quiet-harbor" });
    expect(await dirExists(path.join(worldsDir, "quiet-harbor"))).toBe(true);
    expect(await store.getWorld("quiet-harbor")).toMatchObject({
      name: "Test World",
    });
    await store.close();
  });

  it("rolls back the new directory when activation fails so the upload can be retried", async () => {
    const store = createMemoryStore();
    vi.spyOn(store, "withTransaction").mockRejectedValueOnce(
      new Error("Synthetic persistence failure"),
    );
    const app = createTestApp(store);
    const zip = await buildZip({
      "world.yaml": VALID_WORLD_YAML,
      "WORLD.md": VALID_WORLD_MD,
    });
    expect((await postZip(app, "/api/install/world", zip)).status).toBe(500);
    expect(await dirExists(path.join(worldsDir, "test-world"))).toBe(false);
    expect((await postZip(app, "/api/install/world", zip)).status).toBe(201);
    expect(await store.getWorld("test-world")).not.toBeNull();
  });

  it("activates an owned world package that can be deleted without a restart", async () => {
    const store = createMemoryStore();
    const app = createTestApp(store);
    const zip = await buildZip({
      "world.yaml": VALID_WORLD_YAML,
      "WORLD.md": VALID_WORLD_MD,
    });
    const res = await postZip(app, "/api/install/world", zip);
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      ok: boolean;
      id: string;
      restartRequired: boolean;
    };
    expect(body.ok).toBe(true);
    expect(body.id).toBe("test-world");
    expect(body.restartRequired).toBe(false);
    expect(await dirExists(path.join(worldsDir, "test-world"))).toBe(true);
    const listing = await app.request("/api/worlds");
    expect(listing.status).toBe(200);
    expect((await listing.json()).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "test-world" })]),
    );
    expect(await store.getWorld("test-world")).toMatchObject({
      metadata: { source: "generated-file", storage: { path: worldsDir } },
    });
    expect(
      (await app.request("/api/worlds/test-world", { method: "DELETE" }))
        .status,
    ).toBe(200);
    expect(await dirExists(path.join(worldsDir, "test-world"))).toBe(false);
    await store.close();
  });

  it("rejects a stored world id collision and preserves the existing record", async () => {
    const store = createMemoryStore();
    const app = createTestApp(store);
    const zip = await buildZip({
      "world.yaml": VALID_WORLD_YAML,
      "WORLD.md": VALID_WORLD_MD,
    });
    expect((await postZip(app, "/api/install/world", zip)).status).toBe(201);
    const before = await store.getWorld("test-world");
    await rm(path.join(worldsDir, "test-world"), { recursive: true });
    expect((await postZip(app, "/api/install/world", zip)).status).toBe(409);
    expect(await store.getWorld("test-world")).toEqual(before);
    expect(await dirExists(path.join(worldsDir, "test-world"))).toBe(false);
    await store.close();
  });

  it("rejects missing world.yaml", async () => {
    const app = createTestApp();
    const zip = await buildZip({
      "WORLD.md": "hello",
    });
    const res = await postZip(app, "/api/install/world", zip);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/world\.yaml/);
  });

  it("rejects invalid world.yaml", async () => {
    const app = createTestApp();
    const zip = await buildZip({
      "world.yaml": "id: bad\nname: Missing required fields\n",
      "WORLD.md": VALID_WORLD_MD,
    });
    const res = await postZip(app, "/api/install/world", zip);
    expect(res.status).toBe(400);
  });

  it.each(["native", "EPERM"])("rejects overwrite (%s)", async (code) => {
    const app = createTestApp();
    const existingDir = path.join(worldsDir, "test-world");
    await mkdir(existingDir, { recursive: true });
    await writeFile(path.join(existingDir, "marker.txt"), "existing-world");
    if (code === "EPERM") {
      vi.mocked(rename).mockRejectedValueOnce(
        Object.assign(new Error("synthetic Windows rename failure"), { code }),
      );
    }

    const zip = await buildZip({
      "world.yaml": VALID_WORLD_YAML,
      "WORLD.md": VALID_WORLD_MD,
    });
    const res = await postZip(app, "/api/install/world", zip);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "target already exists: test-world",
    });
    await expect(
      readFile(path.join(existingDir, "marker.txt"), "utf-8"),
    ).resolves.toBe("existing-world");
    expect(await readdir(worldsDir)).toEqual(["test-world"]);
  });

  it("rejects zip-slip", async () => {
    const app = createTestApp();
    const zip = await buildZipWithRawEntries([
      { name: "world.yaml", content: VALID_WORLD_YAML },
      { name: "WORLD.md", content: VALID_WORLD_MD },
      { name: "/etc/absolute.txt", content: "bad" },
    ]);
    const res = await postZip(app, "/api/install/world", zip);
    expect(res.status).toBe(400);
  });
});
