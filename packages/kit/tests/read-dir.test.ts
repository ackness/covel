import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPackage } from "@covel/core";
import { readPackageDir } from "../src/read-dir.js";

const dirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "covel-kit-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("readPackageDir", () => {
  it("reads text files with /-separated paths, passes code/ without reading it, and skips binary assets", () => {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, "notes"));
    mkdirSync(path.join(dir, "code"));
    mkdirSync(path.join(dir, "assets"));
    mkdirSync(path.join(dir, ".git"));
    writeFileSync(path.join(dir, "package.yaml"), "kind: plugin\nid: demo\n");
    writeFileSync(path.join(dir, "notes/intro.md"), "Hello.");
    writeFileSync(
      path.join(dir, "code/index.js"),
      Buffer.from([0, 1, 2, 255]), // never decoded as UTF-8
    );
    writeFileSync(path.join(dir, "assets/icon.png"), Buffer.from([0, 137, 80]));
    writeFileSync(path.join(dir, ".DS_Store"), Buffer.from([0, 1, 2]));
    writeFileSync(path.join(dir, ".git/HEAD"), "ref: refs/heads/main\n");

    const files = readPackageDir(dir);
    expect(files.get("package.yaml")).toBe("kind: plugin\nid: demo\n");
    expect(files.get("notes/intro.md")).toBe("Hello.");
    expect(files.get("code/index.js")).toBe("");
    expect(files.has("assets/icon.png")).toBe(false);
    expect(files.has(".DS_Store")).toBe(false);
    expect(files.has(".git/HEAD")).toBe(false);

    const loaded = loadPackage(files);
    expect(loaded.hasCode).toBe(true);
    expect(loaded.problems).toEqual([]);
  });

  it("refuses symlinks, including a symlinked root directory with a trailing slash", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "package.yaml"), "id: sym\n");
    writeFileSync(path.join(dir, "real.md"), "Real");
    symlinkSync(path.join(dir, "real.md"), path.join(dir, "link.md"));
    expect(() => readPackageDir(dir)).toThrow(/symlink/i);

    const realPkg = makeTempDir();
    writeFileSync(path.join(realPkg, "package.yaml"), "id: real\n");
    const parent = makeTempDir();
    const symPkg = path.join(parent, "linked-pkg");
    symlinkSync(realPkg, symPkg);
    expect(() => readPackageDir(`${symPkg}/`)).toThrow(/symlink/i);
  });

  it("refuses files over 1 MB", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "package.yaml"), "id: big\n");
    writeFileSync(path.join(dir, "huge.md"), "x".repeat(1_048_577));

    expect(() => readPackageDir(dir)).toThrow(/1 MB/);
  });

  it("refuses more than 2000 files", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "package.yaml"), "id: many\n");
    mkdirSync(path.join(dir, "items"));
    for (let i = 0; i < 2000; i++) {
      writeFileSync(path.join(dir, "items", `n${i}.md`), "hi");
    }

    expect(() => readPackageDir(dir)).toThrow(/2000 files/);
  });

  it("refuses binary and non-UTF-8 files outside code/ and assets/", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "package.yaml"), "id: bin\n");
    writeFileSync(path.join(dir, "bad.dat"), Buffer.from([65, 0, 66]));
    expect(() => readPackageDir(dir)).toThrow(/non-text/i);

    const dir2 = makeTempDir();
    writeFileSync(path.join(dir2, "package.yaml"), "id: badutf8\n");
    writeFileSync(path.join(dir2, "bad.md"), Buffer.from([0xff, 0xfe]));
    expect(() => readPackageDir(dir2)).toThrow(/UTF-8/i);
  });
});
