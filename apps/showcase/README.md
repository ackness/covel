# Covel showcase

A code-drawn motion piece that shows what Covel does: picking a world, playing a turn,
switching to stage mode and swapping plugins. It is written in HTML/CSS/TS and rendered frame
by frame, so one source produces the README GIF and stills and the website video. It is an
independent publishing target, never bundled into Web or desktop.

Every visual is a pure function of time (`update(t)`), with no CSS transitions, timers or
`Math.random`. Any frame can be rendered in any order, in parallel, and the output is the same
every time.

## Storyboard (cut `full`, 30.3 s)

| #   | Scene     | What it shows                                                                                                                                                                                                                 |
| --- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `intro`   | Logo ring draws on, the wordmark rises, then the tagline                                                                                                                                                                      |
| 2   | `worlds`  | Four world packs fan in; Lantern Barrow is picked and expands full-bleed with its pack contents                                                                                                                               |
| 3   | `turn`    | A Read-mode turn. The player acts, the pipeline lights up (Context → Check → Narrate → Extract → Commit), the d20 is rolled **before** narration, prose streams in, then quests, bag and affinity update and the turn commits |
| 4   | `stage`   | A diagonal wipe to Stage mode: backdrop, sprite, typewriter dialog and keycapped choices                                                                                                                                      |
| 5   | `compose` | Plugin tiles snap around the kernel and data flows inward; `narrator` is hot-swapped for a community plugin                                                                                                                   |
| 6   | `outro`   | Logo, tagline and links. Fades to the opening colour so the loop is seamless                                                                                                                                                  |

The `readme` cut is `worlds → turn → stage → outro` (22.3 s); `stage` is the stage scene alone.
Cuts live in `src/showcase.ts` (`CUTS`). Neighbouring scenes cross-dissolve over `OVERLAP` (0.6 s).

## Languages

All visible text lives in `src/copy.ts`, one `Copy` object per language (`en`, `zh`). The
page reads `?lang=zh`; renders read `LANG_CODE=zh`. Chinese headlines use ZCOOL XiaoWei from
the web app's `@fontsource/zcool-xiaowei` dependency (its single Simplified Chinese file); running Chinese text uses system CJK fonts.

## Use

Run from the repository root. Rendering needs `ffmpeg` on PATH and Playwright's Chromium.

```sh
pnpm --filter @covel/showcase dev                      # preview: space = play/pause, ←/→ = ±1 frame (shift: ±1 s)
                                                       # URL params: ?cut=readme  ?t=12.5  ?ambient=0  ?lang=zh
pnpm --filter @covel/showcase render readme            # .assets/images/demo.en.gif + readme/*.en.png
LANG_CODE=zh pnpm --filter @covel/showcase render readme   # .assets/images/demo.gif + readme/*.png
pnpm --filter @covel/showcase render readme-mp4        # out/covel-readme-mp4.mp4, 1280px 30fps
pnpm --filter @covel/showcase render web               # out/covel-web.{mp4,webm}, 1920×1080 60fps, plus a poster
pnpm --filter @covel/showcase render stills            # review PNGs
```

`WORKERS=8` sets how many pages render in parallel (default 4); `SKIP_BUILD=1` reuses `dist/`.
The README GIF is 800 px at 12 fps with `ambient=0`, which turns off ambient drift (background
zoom, sprite breathing) so frames compress better and the file stays under 6 MiB. README stills
are 1600 × 900; `README_STILLS` in `scripts/render.mjs` picks their cut and time.

The website video comes from the `readme-mp4` render; see
[showcase site demo media](../../docs/CONTRIBUTING.en.md#showcase-site-demo-media).

## Assets

`scripts/copy-assets.mjs` copies the app icon, world art (Lantern Barrow, Harukaze Academy,
Mistport, Last Train) and the ZCOOL font from the repository into the ignored `public/assets/`.
`dev`, `build` and `render` run it first. Latin fonts (Fraunces, Geist, Geist Mono) come from
Fontsource.

## Layout

```text
src/copy.ts         every visible string, per language
src/timeline.ts     easing, progress windows, seeded RNG
src/dom.ts          element helpers, pose() (transform/opacity/blur)
src/components.ts   caption, Read|Stage toggle
src/scenes/*.ts     one file per scene; each returns { dur, root, update(t) }
src/showcase.ts     sequencing, cuts, brand mark
scripts/render.mjs  build → headless Chromium → frames → ffmpeg
```

The film's look also ships in the app as the built-in **Nocturne** style
(`apps/web/src/themes/builtins/nocturne`).
