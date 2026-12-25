import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { extractZipToDir, parseZip } from "../cli/zip.ts";

/** Minimal ZIP writer for tests supporting custom names, compression, Unix modes, flags, and spoofed sizes. */
export function makeTestZip(
  entries: {
    name: string;
    data?: Buffer | string;
    deflate?: boolean;
    unixMode?: number;
    flags?: number;
    spoofUncompSize?: number;
    corruptCrc?: boolean;
    lfhName?: string;
  }[],
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = typeof e.data === "string" ? Buffer.from(e.data, "utf8") : (e.data ?? Buffer.alloc(0));
    const comp = e.deflate ? deflateRawSync(raw) : raw;
    const method = e.deflate ? 8 : 0;
    const crc = ((crc32(raw) >>> 0) ^ (e.corruptCrc ? 1 : 0)) >>> 0;
    const flags = e.flags ?? 0;
    const nameBuf = Buffer.from(e.name, "utf8");
    const lfhNameBuf = Buffer.from(e.lfhName ?? e.name, "utf8");
    const uncompSize = e.spoofUncompSize ?? raw.length;

    const lfh = Buffer.alloc(30 + lfhNameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(uncompSize, 22);
    lfh.writeUInt16LE(lfhNameBuf.length, 26);
    lfhNameBuf.copy(lfh, 30);
    locals.push(lfh, comp);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(((e.unixMode ?? (e.name.endsWith("/") ? 0o040755 : 0o100644)) << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    centrals.push(cd);
    offset += lfh.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

test("ZIP unpacker extracts valid store/deflate archives, strips single root, and supports subpath", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "covel-zip-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const zip = makeTestZip([
    { name: "repo-main/", data: "" },
    { name: "repo-main/world.json", data: '{"title":{"en":"Bay"}}', deflate: true },
    { name: "repo-main/texts/en.md", data: "Hello sea", deflate: false },
  ]);
  const res = extractZipToDir(zip, dir);
  assert.deepEqual(res.files.sort(), ["texts/en.md", "world.json"]);
  assert.equal(await readFile(join(dir, "texts/en.md"), "utf8"), "Hello sea");

  const monoZip = makeTestZip([
    { name: "mono-main/packs/isle/world.json", data: '{"title":{"en":"Isle"}}', deflate: true },
    { name: "mono-main/README.md", data: "Root readme" },
  ]);
  const sub = parseZip(monoZip, { subpath: "packs/isle" });
  assert.deepEqual(sub.files.map((f) => f.path), ["world.json"]);
});

test("ZIP unpacker refuses traversal, symlinks, bombs, collisions, encryption, and header mismatches", () => {
  for (const badName of ["../escape.txt", "a/../../escape.txt", "/etc/passwd", "a\\b.txt", "C:evil.txt", "foo\x00bar.txt"]) {
    assert.throws(
      () => parseZip(makeTestZip([{ name: badName, data: "x" }])),
      (err: { code?: string }) => err.code === "invalid_input",
      `expected rejection for ${JSON.stringify(badName)}`,
    );
  }

  // Symlink entry (POSIX 0o120777).
  assert.throws(
    () => parseZip(makeTestZip([{ name: "link.ts", data: "/etc/passwd", unixMode: 0o120777 }])),
    /symbolic link/i,
  );

  // Special file (FIFO 0o010644).
  assert.throws(
    () => parseZip(makeTestZip([{ name: "pipe", data: "", unixMode: 0o010644 }])),
    /special file/i,
  );

  // Case-insensitive duplicate and file/directory collision.
  assert.throws(
    () => parseZip(makeTestZip([{ name: "World.json", data: "a" }, { name: "world.json", data: "b" }])),
    /Duplicate/i,
  );
  assert.throws(
    () => parseZip(makeTestZip([{ name: "sub", data: "a" }, { name: "sub/file.txt", data: "b" }])),
    /Conflicting/i,
  );

  // Zip bomb: small compressed payload expanding past maxFileBytes (even with spoofed small uncompSize!).
  const bomb = makeTestZip([{ name: "bomb.txt", data: Buffer.alloc(64 * 1024, 65), deflate: true, spoofUncompSize: 100 }]);
  assert.throws(
    () => parseZip(bomb, { limits: { maxFileBytes: 4096, maxTotalBytes: 8192 } }),
    (err: { code?: string }) => err.code === "pack_too_large",
  );

  // Too many entries, encrypted flag, CRC mismatch, and LFH vs CD name mismatch.
  assert.throws(
    () => parseZip(makeTestZip([{ name: "a.txt", data: "1" }, { name: "b.txt", data: "2" }]), { limits: { maxEntries: 1 } }),
    (err: { code?: string }) => err.code === "pack_too_large",
  );
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "1", flags: 1 }])), /Encrypted/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", data: "1", corruptCrc: true }])), /checksum/i);
  assert.throws(() => parseZip(makeTestZip([{ name: "a.txt", lfhName: "b.txt", data: "1" }])), /Mismatched/i);
});
