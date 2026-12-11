// @vitest-environment node
import { execFile } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("build-media script", () => {
  let root: string;
  let mediaDir: string;
  let script: string;
  let preloader: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "covel-build-media-"));
    const scriptsDir = path.join(root, "apps/site/scripts");
    mediaDir = path.join(root, "apps/site/public/media");
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(path.join(root, ".assets"), { recursive: true });
    script = path.join(scriptsDir, "build-media.mjs");
    cpSync(
      path.resolve(import.meta.dirname, "../../scripts/build-media.mjs"),
      script,
    );
    writeFileSync(path.join(root, ".assets/demo.dev1.mp4"), "recording");
    writeFileSync(path.join(mediaDir, "demo.mp4"), "original video");
    writeFileSync(path.join(mediaDir, "demo-poster.jpg"), "original poster");
    preloader = path.join(root, "mock-ffmpeg.mjs");
    writeFileSync(
      preloader,
      `
import childProcess from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const failAt = Number(readFileSync(new URL("./fail-at.txt", import.meta.url), "utf8"));
let calls = 0;
childProcess.execFileSync = (command, args) => {
  if (command !== "ffmpeg") throw new Error("Unexpected subprocess");
  const output = args.at(-1);
  const inputs = args.filter((_, index) => args[index - 1] === "-i");
  if (inputs.includes(output)) throw new Error("Cannot edit in place");
  appendFileSync(new URL("./calls.log", import.meta.url), JSON.stringify(args) + "\\n");
  if (++calls === failAt) throw new Error("Conversion failed");
  writeFileSync(output, "converted asset");
};
syncBuiltinESMExports();
`,
      "utf8",
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // Runs the script and resolves when the child ends. The child has no time
  // limit of its own: the test's limit is the only one, and `signal` stops the
  // child when the test reaches it.
  function run(signal: AbortSignal, args: string[] = [], failConversion = "") {
    writeFileSync(
      path.join(root, "fail-at.txt"),
      failConversion || "0",
      "utf8",
    );
    return new Promise<{ status: number; stdout: string; stderr: string }>(
      (resolve, reject) => {
        execFile(
          process.execPath,
          ["--import", preloader, script, ...args],
          { cwd: root, signal },
          (error, stdout, stderr) => {
            if (!error) resolve({ status: 0, stdout, stderr });
            else if (typeof error.code === "number")
              resolve({ status: error.code, stdout, stderr });
            else reject(error);
          },
        );
      },
    );
  }

  it.for<string[]>([[], ["apps/site/public/media/demo.mp4"]])(
    "converts the default recording, or an existing output used as input: %j",
    async (args, { signal }) => {
      const result = await run(signal, args);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(path.join(mediaDir, "demo.mp4"), "utf8")).toBe(
        "converted asset",
      );
      expect(readFileSync(path.join(mediaDir, "demo-poster.jpg"), "utf8")).toBe(
        "converted asset",
      );
      expect(readdirSync(mediaDir).sort()).toEqual([
        "demo-poster.jpg",
        "demo.mp4",
      ]);
    },
  );

  it.for<[string[], string]>([
    [[], "0"],
    [["--poster", "8.5"], "8.5"],
  ])(
    "takes the poster at the requested time: %j",
    async ([args, seek], { signal }) => {
      const result = await run(signal, args);
      expect(result.status, result.stderr).toBe(0);
      const calls = readFileSync(path.join(root, "calls.log"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      const poster = calls.find((call) => call.at(-1)?.endsWith(".jpg"));
      expect(poster?.[poster.indexOf("-ss") + 1]).toBe(seek);
    },
  );

  it("preserves existing assets if a later conversion fails", async ({
    signal,
  }) => {
    expect((await run(signal, [], "2")).status).toBe(1);
    expect(readFileSync(path.join(mediaDir, "demo.mp4"), "utf8")).toBe(
      "original video",
    );
    expect(readFileSync(path.join(mediaDir, "demo-poster.jpg"), "utf8")).toBe(
      "original poster",
    );
    expect(readdirSync(mediaDir).sort()).toEqual([
      "demo-poster.jpg",
      "demo.mp4",
    ]);
  });

  it("rejects a missing explicit source instead of using a fallback", async ({
    signal,
  }) => {
    const result = await run(signal, ["missing.mp4"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing.mp4");
    expect(readFileSync(path.join(mediaDir, "demo.mp4"), "utf8")).toBe(
      "original video",
    );
  });
});
