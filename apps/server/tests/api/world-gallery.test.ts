// @vitest-environment node
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DataStore } from "@covel/store";
import { createMemoryStore } from "@covel/store/memory";
import { worldRoutes } from "../../src/routes/api/worlds.js";
import { imageSizeOf } from "../../src/world-data/image-size.js";
import { loadSingleWorld } from "../../src/world-seed-loader.js";

/** The start of a PNG file: signature and the header chunk with its size. */
function pngHeader(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

describe("GET /api/worlds/:id/gallery", () => {
  let home: string;
  let worlds: string;
  let store: DataStore;
  let app: Hono;

  const writeWorld = async (id: string, extra = "") => {
    const dir = path.join(worlds, id);
    await mkdir(path.join(dir, "assets/gallery"), { recursive: true });
    await writeFile(
      path.join(dir, "world.yaml"),
      "name: Ash Harbor\nsummary: A port.\ndefaultLocale: en-US\n" + extra,
    );
    await writeFile(path.join(dir, "WORLD.md"), "Public");
    return dir;
  };
  const register = async (dir: string) => {
    await store.createWorld((await loadSingleWorld(dir, { source: "file" }))!);
  };
  const items = async (id: string) =>
    (
      (await (await app.request(`/api/worlds/${id}/gallery`)).json()) as {
        items: { id: string; url: string; width: number; height: number }[];
      }
    ).items;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "covel-gallery-"));
    worlds = path.join(home, "worlds");
    store = createMemoryStore();
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("store" as never, store as never);
      c.set("worldsDirs" as never, [worlds] as never);
      await next();
    });
    app.route("/api/worlds", worldRoutes);
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("serves declared and directory gallery images, cover and theme only", async () => {
    const dir = await writeWorld(
      "harbor",
      "cover: front\nthemeMusic: assets/theme.mp3\naccentColor: '#c9a24b'\n",
    );
    for (const file of [
      "gallery/view.png",
      "extra.png",
      "front.png",
      "portrait.png",
    ])
      await writeFile(path.join(dir, "assets", file), pngHeader(200, 150));
    await writeFile(path.join(dir, "assets/theme.mp3"), "sound");
    await writeFile(
      path.join(dir, "assets/manifest.yaml"),
      JSON.stringify({
        assets: [
          {
            path: "extra.png",
            id: "second",
            category: "gallery",
            title: "Port",
            description: "The port",
          },
          { path: "front.png", id: "front" },
        ],
      }),
    );
    await mkdir(path.join(dir, "locales/zh-CN/assets"), { recursive: true });
    await writeFile(
      path.join(dir, "locales/zh-CN/assets/manifest.yaml"),
      JSON.stringify([{ id: "second", title: "港口" }]),
    );
    await register(dir);
    const gallery = await (
      await app.request("/api/worlds/harbor/gallery")
    ).json();
    expect(gallery.items).toHaveLength(2);
    expect(gallery.items).toContainEqual(
      expect.objectContaining({
        id: "second",
        width: 200,
        height: 150,
        name: { "en-US": "Port", "zh-CN": "港口" },
      }),
    );
    for (const item of gallery.items)
      expect((await app.request(item.url)).status).toBe(200);
    expect(await (await app.request(gallery.themeMusic.url)).text()).toBe(
      "sound",
    );
    expect(
      (await app.request("/api/worlds/harbor/gallery/assets/front.png")).status,
    ).toBe(200);
    expect(
      (await app.request("/api/worlds/harbor/gallery/assets/portrait.png"))
        .status,
    ).toBe(404);
  });
  it("rejects links, active formats and invalid metadata", async () => {
    const dir = await writeWorld("ash");
    const file = path.join(dir, "assets/gallery/unsafe.png");
    await symlink(path.join(dir, "world.yaml"), file);
    expect(await loadSingleWorld(dir)).toBeNull();
    await rm(file);
    await writeFile(path.join(dir, "assets/gallery/unsafe.svg"), "<svg/>");
    expect(await loadSingleWorld(dir)).toBeNull();
  });
  it("answers with no images for a world without a package", async () => {
    await register(await writeWorld("ash-harbor"));
    await store.createWorld({
      ...(await store.getWorld("ash-harbor"))!,
      id: "store-only",
    });

    expect(await items("ash-harbor")).toEqual([]);
    expect(await items("store-only")).toEqual([]);
    expect((await app.request("/api/worlds/missing/gallery")).status).toBe(404);
  });
});

describe("imageSizeOf", () => {
  it("reads the size from JPEG and WebP headers", () => {
    // SOI, an APP0 segment to skip, then a baseline frame of 640×480.
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11,
      0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x01, 0x22, 0x00,
    ]);
    expect(imageSizeOf(jpeg)).toEqual({ width: 640, height: 480 });

    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "latin1");
    webp.write("WEBP", 8, "latin1");
    webp.write("VP8X", 12, "latin1");
    webp.writeUIntLE(1535, 24, 3);
    webp.writeUIntLE(1023, 27, 3);
    expect(imageSizeOf(webp)).toEqual({ width: 1536, height: 1024 });

    expect(imageSizeOf(Buffer.from("<svg></svg>"))).toBeNull();
  });
});
