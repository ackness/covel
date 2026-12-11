#!/usr/bin/env node
/**
 * build-media — generate the showcase site demo assets from a source video or GIF.
 *
 * Outputs (always overwrites):
 *   apps/site/public/media/demo.mp4    1280-wide H.264, no audio
 *   apps/site/public/media/demo-poster.jpg  one frame (first by default), 1280-wide
 *
 * Usage:
 *   pnpm --filter @covel/site build:media                # uses .assets/demo.dev1.mp4, else .assets/demo.dev0.mp4
 *   pnpm --filter @covel/site build:media path/to/clip.mp4
 *   pnpm --filter @covel/site build:media path/to/clip.mp4 --speed 3
 *   pnpm --filter @covel/site build:media path/to/clip.mp4 --poster 10.5
 *
 * Flags:
 *   --speed N    speed up output N× (default 1)
 *   --width N    output mp4 width (default 1280)
 *   --poster S   take the poster at S seconds of the source (default 0)
 *
 * Requires ffmpeg in PATH.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const PUBLIC_MEDIA = resolve(HERE, "../public/media");

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const SPEED = Number(flag("--speed", "1")) || 1;
const WIDTH = Number(flag("--width", "1280")) || 1280;
const POSTER_AT = Math.max(0, Number(flag("--poster", "0")) || 0);

// First positional non-flag is the source path
const positional = args.filter(
  (a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"),
);
const sourceArg = positional[0];

const candidates = sourceArg
  ? [resolve(process.cwd(), sourceArg)]
  : [
      resolve(REPO_ROOT, ".assets/demo.dev1.mp4"),
      resolve(REPO_ROOT, ".assets/demo.dev0.mp4"),
    ];

const source = candidates.find((p) => existsSync(p));

if (!source) {
  console.error("[build-media] no source found. Tried:");
  for (const p of candidates) console.error(`  - ${p}`);
  process.exit(1);
}

mkdirSync(PUBLIC_MEDIA, { recursive: true });

// Stage every conversion before replacing assets: the source may itself be
// one of the outputs, and ffmpeg cannot edit files in place.
const stagingDir = mkdtempSync(resolve(PUBLIC_MEDIA, ".build-media-"));
const outVideo = resolve(stagingDir, "demo.mp4");
const outPoster = resolve(stagingDir, "demo-poster.jpg");

console.log(`[build-media] source: ${source}`);
console.log(`[build-media] speed:  ${SPEED}×, width: ${WIDTH}`);

try {
  // 1) MP4 — speed-up via setpts (no audio: -an)
  const speedFilter =
    SPEED === 1 ? "" : `,setpts=${(1 / SPEED).toFixed(4)}*PTS`;
  const mp4Vf = `scale=${WIDTH}:-2:flags=lanczos${speedFilter}`;

  run("ffmpeg", [
    "-y",
    "-i",
    source,
    "-an",
    "-movflags",
    "+faststart",
    "-pix_fmt",
    "yuv420p",
    "-vf",
    mp4Vf,
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "26",
    outVideo,
  ]);

  // 2) Poster — one source frame at output width
  run("ffmpeg", [
    "-y",
    "-ss",
    String(POSTER_AT),
    "-i",
    source,
    "-frames:v",
    "1",
    "-vf",
    `scale=${WIDTH}:-2:flags=lanczos`,
    "-q:v",
    "3",
    outPoster,
  ]);

  for (const [sourcePath, targetPath] of [
    [outVideo, resolve(PUBLIC_MEDIA, "demo.mp4")],
    [outPoster, resolve(PUBLIC_MEDIA, "demo-poster.jpg")],
  ]) {
    renameSync(sourcePath, targetPath);
    report(basename(targetPath), targetPath);
  }

  console.log("[build-media] done");
} catch (err) {
  console.error("[build-media] build failed:", err.message);
  process.exitCode = typeof err.status === "number" ? err.status : 1;
} finally {
  rmSync(stagingDir, { recursive: true, force: true });
}

function run(cmd, args) {
  execFileSync(cmd, args, { stdio: ["ignore", "ignore", "inherit"] });
}

function report(name, path) {
  try {
    const kb = (statSync(path).size / 1024).toFixed(0);
    console.log(`[build-media]   ${name}: ${kb} KB`);
  } catch {
    /* ignore */
  }
}
