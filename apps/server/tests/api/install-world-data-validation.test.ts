import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import yazl from "yazl";
import { createMemoryStore } from "@covel/store/memory";
import { createInProcessSessionLock } from "../../src/lib/session-lock.js";
import { installRoutes } from "../../src/routes/api/install.js";
import { loadSingleWorld, seedWorlds } from "../../src/world-seed-loader.js";

const id = "world-data-install-probe";
const manifest = `id: ${id}
name: Synthetic World
summary: World data install validation fixture.
defaultLocale: en-US
`;
const validEntries = {
  "world.yaml": manifest,
  "WORLD.md": "# Synthetic lore\n",
  "content/probe.json": JSON.stringify([
    { contract: "world.lorebook@1", key: "entry", value: { content: "Valid" } },
  ]),
};
async function zipBuffer(entries: Record<string, string>) {
  const zip = new yazl.ZipFile();
  for (const [name, content] of Object.entries(entries))
    zip.addBuffer(Buffer.from(content), name);
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    zip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on("end", () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on("error", reject);
    zip.end();
  });
}

async function upload(app: Hono, entries: Record<string, string>) {
  const buffer = await zipBuffer(entries);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buffer)]), "synthetic.zip");
  return app.request("/api/install/world", { method: "POST", body: form });
}

let root: string;
let worlds: string;
let store: ReturnType<typeof createMemoryStore>;
let app: Hono;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "covel-world-data-install-"));
  worlds = path.join(root, "worlds");
  await mkdir(worlds);
  vi.stubEnv("COVEL_USER_WORLDS_DIR", worlds);
  vi.stubEnv("COVEL_HOME", path.join(root, "home"));
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DEPLOYMENT_TIER", "self");
  store = createMemoryStore();
  app = new Hono();
  const lock = createInProcessSessionLock();
  app.use("*", async (c, next) => {
    c.set("store", store);
    c.set("sessionLock", lock);
    await next();
  });
  app.route("/api/install", installRoutes);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await store.close();
  await rm(root, { recursive: true, force: true });
});

describe("world ZIP activation worldData validation", () => {
  it.each([
    ["obsolete field", "world.yaml", manifest + "worldData: data.yaml"],
    ["missing lore", "WORLD.md", undefined],
    ["malformed YAML", "content/bad.yaml", "["],
    ["malformed JSON", "content/probe.json", "{"],
    [
      "invalid value",
      "content/probe.json",
      '[{"contract":"world.lorebook@1","key":"test","value":{"content":42}}]',
    ],
    [
      "invalid visibility",
      "content/probe.json",
      '[{"contract":"demo.test@1","key":"test","visibility":"hidden","value":{}}]',
    ],
  ] as const)("rejects %s and permits retry", async (_label, file, content) => {
    const entries: Record<string, string> = { ...validEntries };
    if (content === undefined) delete entries[file];
    else entries[file] = content;
    const response = await upload(app, entries);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBeTruthy();
    expect(await store.getWorld(id)).toBeNull();
    await expect(access(path.join(worlds, id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await upload(app, validEntries)).status).toBe(201);
    expect(await store.getWorld(id)).not.toBeNull();
    expect(
      await readFile(path.join(worlds, id, "content/probe.json"), "utf8"),
    ).toBe(validEntries["content/probe.json"]);
  });

  it("allows warnings and does not execute packaged code", async () => {
    const response = await upload(app, {
      ...validEntries,
      "server.js": 'throw new Error("Packaged code must never execute");',
    });
    expect(response.status).toBe(201);
    const record = await store.getWorld(id);
    expect(record?.currentRevisionId).toBeTruthy();
    expect(
      (await store.getWorldRevision(record!.currentRevisionId!))?.publicContent
        .records,
    ).toHaveLength(1);
  });
  it("preserves existing records and files when an install attempts replacement", async () => {
    expect((await upload(app, validEntries)).status).toBe(201);
    const before = await store.getWorld(id);
    const response = await upload(app, {
      ...validEntries,
      "content/probe.json": "{",
    });
    expect(response.status).toBe(409);
    expect(await store.getWorld(id)).toEqual(before);
    expect(
      await readFile(path.join(worlds, id, "content/probe.json"), "utf8"),
    ).toBe(validEntries["content/probe.json"]);
  });

  it("rejects an invalid update preview without changing the installed package and permits a repaired retry", async () => {
    const request = (route: string, body: unknown) =>
      app.request(`/api/install/world/github${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const archiveOf = (entries: Record<string, string>) =>
      zipBuffer(
        Object.fromEntries(
          Object.entries(entries).map(([file, content]) => [
            `synthetic-commit/worlds/${id}/${file}`,
            content,
          ]),
        ),
      );
    let archive = await archiveOf(validEntries);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/commits?"))
          return Response.json([{ sha: "a".repeat(40) }]);
        if (url.startsWith("https://codeload.github.com/"))
          return new Response(new Uint8Array(archive));
        throw new Error(`Unexpected fixture URL: ${url}`);
      }),
    );
    const preview = await request("/preview", {
      url: "https://github.com/example/synthetic-worlds",
    });
    expect(preview.status).toBe(200);
    const { items } = await preview.json();
    expect(
      (await request("", { token: items[0].token, acceptRisk: true })).status,
    ).toBe(201);
    const before = await store.getWorld(id);
    archive = await archiveOf({
      ...validEntries,
      "content/probe.json": '{"title":42}',
    });
    expect((await request("/update/preview", { id })).status).toBe(400);
    expect(await store.getWorld(id)).toEqual(before);
    expect(
      await readFile(path.join(worlds, id, "content/probe.json"), "utf8"),
    ).toBe(validEntries["content/probe.json"]);
    await expect(
      access(path.join(worlds, ".covel-updates", id)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    archive = await archiveOf({
      ...validEntries,
      "content/probe.json":
        '[{"contract":"world.lorebook@1","key":"entry","value":{"content":"Repaired"}}]',
    });
    const retry = await request("/update/preview", { id });
    expect(retry.status).toBe(200);
    expect((await retry.json()).status).toBe("available");
  });

  it("seeds a minimal world", async () => {
    const directory = path.join(worlds, id);
    await mkdir(directory);
    await writeFile(path.join(directory, "world.yaml"), manifest);
    await writeFile(path.join(directory, "WORLD.md"), "# Synthetic lore\n");
    expect(await loadSingleWorld(directory)).not.toBeNull();
    expect(
      await seedWorlds(store, worlds, createInProcessSessionLock()),
    ).toEqual({ worldIds: [id], complete: true });
    expect(await store.getWorld(id)).not.toBeNull();
  });
});
