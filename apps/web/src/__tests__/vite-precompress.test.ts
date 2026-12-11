// @vitest-environment node

import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { precompressDirectory } from "../../vite.config.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("precompressDirectory", () => {
  it("writes .br and .gz copies of large scripts and styles only", () => {
    dir = mkdtempSync(path.join(tmpdir(), "covel-precompress-"));
    mkdirSync(path.join(dir, "assets"));
    const script = "export const covel = 'covel';\n".repeat(400);
    writeFileSync(path.join(dir, "assets", "main.js"), script);
    writeFileSync(path.join(dir, "assets", "tiny.css"), "a{}");
    writeFileSync(path.join(dir, "index.html"), "<p>covel</p>\n".repeat(400));
    writeFileSync(
      path.join(dir, "assets", "face.woff2"),
      Buffer.alloc(4096, 7),
    );

    expect(precompressDirectory(dir)).toBe(2);

    const base = path.join(dir, "assets", "main.js");
    expect(brotliDecompressSync(readFileSync(base + ".br")).toString()).toBe(
      script,
    );
    expect(gunzipSync(readFileSync(base + ".gz")).toString()).toBe(script);
    expect(existsSync(path.join(dir, "assets", "tiny.css.gz"))).toBe(false);
    // The server rewrites the page's policy, so the page stays plain.
    expect(existsSync(path.join(dir, "index.html.br"))).toBe(false);
    expect(existsSync(path.join(dir, "assets", "face.woff2.gz"))).toBe(false);
  });
});
