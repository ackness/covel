// Frame-accurate renderer: builds the page, seeks every frame in headless Chromium,
// screenshots it, then encodes with ffmpeg.
//
//   node scripts/render.mjs web gif readme-mp4   # presets, any order
//   node scripts/render.mjs readme                # README GIF + stills into .assets/images
//                                                 # (Chinese files unsuffixed, English ones .en)
//   node scripts/render.mjs stills                # key-frame PNGs for review
//
// Env: WORKERS (parallel pages, default 4), SKIP_BUILD=1, LANG_CODE=zh for the
// Chinese film (outputs get a -zh suffix).
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, statSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, preview } from "vite";
import { chromium } from "playwright";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(root, "out");
const REPO = resolve(root, "../..");
const README_IMAGES = join(REPO, ".assets/images");
const LANG = process.env.LANG_CODE === "zh" ? "zh" : "en";
const SUFFIX = LANG === "zh" ? "-zh" : "";

// README stills: one product idea each, rendered in both languages. English
// files carry .en, matching the README pairs.
const README_STILLS = [
  { name: "stage-mode", cut: "stage", t: 4.4 },
  { name: "text-mode", cut: "turn", t: 5.95 },
  { name: "rpg-systems", cut: "turn", t: 8.9 },
];

const PRESETS = {
  // Website hero film: 1080p60, H.264 + VP9, plus a poster frame.
  web: {
    cut: "full",
    width: 1920,
    fps: 60,
    ambient: 1,
    frame: "jpeg",
    encode: ["mp4", "webm"],
    poster: 16.2,
  },
  // README loop: GitHub renders GIFs inline; .assets/images/demo{,.en}.gif stay under 6 MiB.
  gif: {
    cut: "readme",
    width: 800,
    fps: 12,
    ambient: 0,
    frame: "png",
    encode: ["gif"],
  },
  // README alternative for <video> / user-attachments uploads.
  "readme-mp4": {
    cut: "readme",
    width: 1280,
    fps: 30,
    ambient: 1,
    frame: "jpeg",
    encode: ["mp4"],
  },
  // Review stills.
  stills: {
    cut: "full",
    width: 1280,
    ambient: 1,
    frame: "png",
    times: [1.6, 4.0, 5.8, 8.0, 10.5, 12.6, 14.5, 17.5, 19.6, 22.6, 24.6, 27.8],
  },
};

const ffmpeg = (args) =>
  execFileSync(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-y", ...args],
    { stdio: "inherit" },
  );
const mb = (f) => (statSync(f).size / 1048576).toFixed(2) + " MB";

async function renderFrames(browser, url, p, dir, times) {
  const height = Math.round((p.width * 9) / 16);
  const workers = Number(process.env.WORKERS ?? 4);
  let next = 0,
    done = 0;
  const ext = p.frame === "png" ? "png" : "jpg";
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: workers }, async () => {
      const page = await browser.newPage({
        viewport: { width: p.width, height },
        deviceScaleFactor: 1,
      });
      await page.goto(
        `${url}?render=1&cut=${p.cut}&ambient=${p.ambient}&lang=${LANG}`,
      );
      await page.evaluate(() => window.__showcase.ready);
      for (;;) {
        const i = next++;
        if (i >= times.length) break;
        await page.evaluate((t) => window.__showcase.seek(t), times[i]);
        const path = join(dir, `${String(i).padStart(5, "0")}.${ext}`);
        await page.screenshot(
          p.frame === "png"
            ? { path, type: "png" }
            : { path, type: "jpeg", quality: 95 },
        );
        if (++done % 60 === 0)
          process.stdout.write(
            `\r  ${done}/${times.length} frames (${((Date.now() - t0) / 1000).toFixed(0)}s)`,
          );
      }
      await page.close();
    }),
  );
  process.stdout.write(
    `\r  ${times.length}/${times.length} frames (${((Date.now() - t0) / 1000).toFixed(0)}s)\n`,
  );
  return ext;
}

async function renderReadme(browser, url) {
  // The animated loop, then the stills, straight into the README image folder.
  const dir = join(OUT, "frames", "readme-stills");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const s of README_STILLS) {
    const page = await browser.newPage({
      viewport: { width: 1600, height: 900 },
      deviceScaleFactor: 1,
    });
    await page.goto(`${url}?render=1&cut=${s.cut}&ambient=1&lang=${LANG}`);
    await page.evaluate(() => window.__showcase.ready);
    await page.evaluate((t) => window.__showcase.seek(t), s.t);
    const target = join(
      README_IMAGES,
      "readme",
      `${s.name}${LANG === "en" ? ".en" : ""}.png`,
    );
    await page.screenshot({ path: target, type: "png" });
    await page.close();
    console.log(`  ${target}  ${mb(target)}`);
  }
}

async function main() {
  const names = process.argv.slice(2);
  const readme = names.includes("readme");
  if (readme) names.splice(names.indexOf("readme"), 1, "gif");
  if ((!names.length && !readme) || names.some((n) => !PRESETS[n])) {
    console.error(`usage: render.mjs <${Object.keys(PRESETS).join("|")}> ...`);
    process.exit(1);
  }
  if (!process.env.SKIP_BUILD) await build({ root, logLevel: "warn" });
  const server = await preview({
    root,
    preview: { port: 4178, strictPort: false },
    logLevel: "warn",
  });
  const url = server.resolvedUrls.local[0];
  const browser = await chromium.launch({
    args: ["--font-render-hinting=none", "--force-color-profile=srgb"],
  });
  try {
    if (readme) await renderReadme(browser, url);
    for (const name of names) {
      const p = PRESETS[name];
      const probe = await browser.newPage();
      await probe.goto(`${url}?render=1&cut=${p.cut}&lang=${LANG}`);
      const duration = await probe.evaluate(() => window.__showcase.duration);
      await probe.close();

      const dir = join(OUT, "frames", name);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      const envTimes =
        name === "stills" && process.env.TIMES
          ? process.env.TIMES.split(",").map(Number)
          : null;
      const times =
        envTimes ??
        p.times ??
        Array.from(
          { length: Math.round(duration * p.fps) },
          (_, i) => i / p.fps,
        );
      console.log(
        `[${name}] cut=${p.cut} ${p.width}px ${duration.toFixed(2)}s, ${times.length} frames`,
      );
      const ext = await renderFrames(browser, url, p, dir, times);
      const seq = join(dir, `%05d.${ext}`);
      const base = join(OUT, `covel-${name}${SUFFIX}`);

      if (name === "stills") {
        console.log(`  stills in ${dir}`);
        continue;
      }
      for (const enc of p.encode) {
        const fr = ["-framerate", String(p.fps), "-i", seq];
        if (enc === "mp4") {
          ffmpeg([
            ...fr,
            "-c:v",
            "libx264",
            "-preset",
            "slow",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            `${base}.mp4`,
          ]);
          console.log(`  ${base}.mp4  ${mb(`${base}.mp4`)}`);
        } else if (enc === "webm") {
          ffmpeg([
            ...fr,
            "-c:v",
            "libvpx-vp9",
            "-crf",
            "30",
            "-b:v",
            "0",
            "-row-mt",
            "1",
            "-deadline",
            "good",
            "-cpu-used",
            "2",
            "-pix_fmt",
            "yuv420p",
            `${base}.webm`,
          ]);
          console.log(`  ${base}.webm ${mb(`${base}.webm`)}`);
        } else if (enc === "gif") {
          ffmpeg([
            ...fr,
            "-filter_complex",
            "split[a][b];[a]palettegen=max_colors=256:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
            "-loop",
            "0",
            `${base}.gif`,
          ]);
          console.log(`  ${base}.gif  ${mb(`${base}.gif`)}`);
          if (readme) {
            const gif = `demo${LANG === "en" ? ".en" : ""}.gif`;
            copyFileSync(`${base}.gif`, join(README_IMAGES, gif));
            console.log(`  -> .assets/images/${gif}`);
          }
        }
      }
      if (p.poster !== undefined) {
        const i = Math.round(p.poster * p.fps);
        copyFileSync(
          join(dir, `${String(i).padStart(5, "0")}.${ext}`),
          `${base}-poster.jpg`,
        );
        console.log(`  ${base}-poster.jpg`);
      }
    }
  } finally {
    await browser.close();
    await new Promise((r) => server.httpServer.close(r));
  }
}

await main();
