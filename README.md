# Covel

**An open-source AI RPG studio and modular storytelling engine. Compose gameplay with plugins; ship worlds as portable packs.**

**English** · [简体中文](README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-v0.1.0--rc1-8b5cf6)](https://github.com/ackness/covel/releases)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-0b7285?logo=readthedocs&logoColor=white)](https://deepwiki.com/ackness/covel)

[![Covel demo — pick a world, play a turn, and switch between Read and Stage views](docs/images/demo.en.gif)](https://covel.cc/)

**[▶ Watch the full demo at covel.cc](https://covel.cc/)** · **[🎮 Play in your browser at demo.covel.cc](https://demo.covel.cc/)** · **[⬇ Desktop Releases](https://github.com/ackness/covel/releases)** · **[📖 Documentation](docs/start/quickstart.md)**

Covel combines a tiny, replaceable-plugin kernel with a full interactive studio for AI-driven RPGs, visual novels, and tabletop adventures. Play locally on desktop, web, or terminal, bring your own models, and shape every world's rules, visuals, and cast without touching framework code.

![Covel world selector — full-bleed artwork, cast preview, and one-click start](docs/images/home.en.jpg)

## Two ways to play

Switch freely between **Stage** and **Read** mode inside any session, with seamless ambient soundtracks and dual Dark / Light support.

| Stage mode (visual novel) | Read mode (interactive fiction & RPG) |
| :---: | :---: |
| ![Stage mode in Haruka Academy: oceanfront classroom backdrop, character sprites, and dialogue](docs/images/stage-haruka.en.jpg) | ![Read mode in Mistport: atmospheric prose, character avatars, choices, and live side panels](docs/images/read-mistport.en.jpg) |
| Full-bleed scene art, active speaker sprites, ambient audio, and immersive fullscreen. | Crisp narrative typography, character dialogue avatars, action suggestions, dice receipts, and resizable or floating side panels. |

## Four worlds, four visual languages

Every bundled world pairs bilingual storytelling and original seamless ambient `.ogg` audio with its own dual-mode Theme Pack—and any theme can be customized or switched independently in **Settings → Appearance**.

| Mistport · Dark | Lantern Barrow · Dark | Last Train · Light | Haruka Academy · Light |
| :---: | :---: | :---: | :---: |
| ![Mistport: Quiet Fog in ink-mist dark theme](docs/images/read-mistport.en.jpg) | ![Lantern Barrow: Elegy of Greyreed in lantern-chronicle dark theme](docs/images/read-lantern.en.jpg) | ![Last Train Under Calder in midnight-dossier light editorial theme](docs/images/read-last-train.en.jpg) | ![Haruka Academy: Sea Breeze Festival in breeze-stage light theme](docs/images/stage-haruka.en.jpg) |
| Harbor noir intrigue with tide clocks, clues, and faction politics. | Classic tabletop delve with point-buy stats, dice checks, and tactical combat. | Modern urban survival in a clean editorial layout with rising clocks. | Seaside campus visual novel with day/night stages and cast affinity. |

Themes change structure, typography, and atmosphere across Dark and Light modes with zero scripts, backed by a 4-layer Safe Mode that prevents broken layouts. See [Theme Packs](docs/themes.md).

## What Covel can do

- **Composable gameplay, not one fixed genre** — choose from 8 gameplay presets (*Story*, *Tabletop RPG*, *Visual Novel*, *Chronicle*, *Ensemble*, *GM*, *Spectator*, *Minimal*) and 5 narrator modes, or add and toggle plugins mid-game without losing progress.
- **Living RPG systems & world state** — pre-rolled dice checks with clear receipts, tactical encounters, quests with hidden branches, inventory and equipment, interactive character/faction relationship graphs, world clocks, ongoing natural-language conditions, and optional autonomous character actors.
- **Nonlinear story tree** — undo any turn, rewrite your input, compare alternate replies side-by-side, jump back to earlier moments, fork any branch into an independent save, and search across full long-story history.
- **Built-in Pack Studio & safe plugins** — create, remix, live-preview, and validate worlds, themes, and plugins conversationally right inside the app, or install community packs from GitHub and directories. External plugins require explicit consent and run inside a QuickJS sandbox.
- **Bring any model, stay local-first** — try immediately in demo mode, or connect OpenAI, Anthropic, Google, OpenRouter, DeepSeek, Qwen, Vercel AI Gateway, Ollama, or any OpenAI-compatible endpoint in **Settings → Models**. Optional voice reading, voice input, and persistent scene illustrations work on demand. Personal saves default to local SQLite in `~/.covel/`, with optional PostgreSQL for self-hosting and browser-local saves in public trial mode.
- **Desktop, Web, CLI & Docker in four languages** — native macOS (Apple Silicon) and Windows x64 apps with instant startup splash, portable mode, and switchable GitHub or Custom CDN incremental updates; browser-save public trial mode; terminal play; and built-in English, Simplified Chinese, Japanese, and Russian interfaces.

## Bundled worlds

- **Mistport: Quiet Fog** — A fogbound harbor mystery where every ebb tide reshapes ancient ruins, guild loyalties shift beneath the surface, and nothing stays sunk for long.
- **Lantern Barrow: Elegy of Greyreed** — A dark-fantasy dungeon crawl above a quiet marsh village: build your character, light the dead corridor lamps, roll dice, and survive tactical encounters.
- **Last Train Under Calder** — A storm surge blacks out the city and traps the final subway car beneath the river. Track water, battery, and frightened passengers before time runs out.
- **Haruka Academy: Sea Breeze Festival** — Two weeks before the coastal school festival, save your clubroom across sunlit classrooms, after-school errands, and twilight conversations along the seawall.

## Quick start

### Play in your browser

Try **[demo.covel.cc](https://demo.covel.cc/)** with zero installation—saves stay in your browser, and you can optionally bring your own API key.

### Desktop app

Download the macOS (Apple Silicon) or Windows x64 installer or portable build from **[GitHub Releases](https://github.com/ackness/covel/releases)**. Your saves, model configs, and packs live cleanly in `~/.covel/` (or `covel-data/` beside the Windows portable executable).

### Run from source or Docker

Requires Node 26 and pnpm:

```sh
pnpm install
pnpm --dir web-ui install && pnpm --dir web-ui run build
node web/serve.ts        # open http://localhost:3300
```

Or run the browser-save public trial image in Docker:

```sh
docker build -t covel .
docker run --rm -p 127.0.0.1:3300:3300 -e COVEL_PUBLIC_MODEL_ORIGINS=default covel
```

Once open, play immediately in demo mode or configure your provider in **Settings → Models**. Prefer the terminal? Run `node cli/play.ts` (`node cli/play.ts --help` for world, gameplay, and restore flags). For server flags, environment variables, `.env.example`, PostgreSQL storage, private Docker hosting, reverse proxies, and update channels, see **[Deployment & Configuration](docs/deployment.md)**.

## Create & extend

- **Pack Studio** — open Studio from the home screen to author worlds, themes, and plugins interactively with live preview and validation.
- **[Quick Start & Gameplay](docs/start/quickstart.md)** — core concepts, [8 presets & 5 narrators](docs/start/gameplay.md), and mechanics guides ([sheet/plot/time](docs/mechanics/state-and-plot.md), [checks/combat](docs/mechanics/checks-and-combat.md), [items/lore/relations](docs/mechanics/world-systems.md), [scene/music/media](docs/mechanics/stage-and-media.md), [agents/watch/actors](docs/mechanics/agents-and-actors.md)).
- **[World Pack Guide](docs/authors.md)** — manifest fields, localization, extensions, secrets, and [`templates/world/`](templates/world/).
- **[Sandboxed Plugins](docs/plugins.md)** — build TypeScript rule plugins from [`templates/plugin/`](templates/plugin/), views, `form` blocks, and QuickJS isolation.
- **[Theme Packs & Safe Mode](docs/themes.md)** — design dual-mode skins with pure CSS, declarative settings, and `data-slot` hooks.
- **[Installing & Authoring Packs](docs/packs.md)** — Pack Studio, conversational world creation, World Editor, and community catalogs.
- **[Plugin & CLI Reference](docs/reference/plugins.md)** — all 35 official plugins, visibility matrix, [CLI flags, models & saves](docs/reference/cli-and-models.md).
- **[Deployment & Updates](docs/deployment.md)** — Docker, PostgreSQL, Render Blueprint, and [release notes / update sources](docs/updates.md).
- **Community directories** — browse or publish packs at [covel-plugins](https://github.com/covel-ai/covel-plugins) and [covel-worlds](https://github.com/covel-ai/covel-worlds).

Architecture and contributor notes live in [dev/design.md](dev/design.md), [dev/spec.md](dev/spec.md), and [dev/practices.md](dev/practices.md).

## License

[MIT](LICENSE). Bundled fonts retain their SIL Open Font License (OFL) files under `themes/`.
