# Covel

**An MIT-licensed AI RPG studio and modular storytelling engine—built as a next-generation tavern where gameplay runs in sandboxed plugins, AI agents author portable worlds, and you self-host the entire stack.**

**English** · [简体中文](README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-v0.1.0--rc1-8b5cf6)](https://github.com/ackness/covel/releases)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-0b7285?logo=readthedocs&logoColor=white)](https://deepwiki.com/ackness/covel)

[![Covel demo — pick a world, play a turn, and switch between Read and Stage views](docs/images/demo.en.gif)](https://covel.cc/)

**[▶ Watch the full demo at covel.cc](https://covel.cc/)** · **[🎮 Play in your browser at demo.covel.cc](https://demo.covel.cc/)** · **[⬇ Desktop Releases](https://github.com/ackness/covel/releases)** · **[📖 Documentation](docs/start/quickstart.md)**

Covel combines a tiny three-concept kernel (`plugin` · `contract` · `step`) with a full interactive studio for AI-driven RPGs, visual novels, and tabletop adventures. External rule plugins run inside a zero-network QuickJS WASM sandbox, every step commits state and story together in an append-only tree, and the software is MIT-licensed, local-first, and free to self-host (you bring your own local or cloud models).

![Covel world selector — full-bleed artwork, cast preview, and one-click start](docs/images/home.en.jpg)

## Design pillars

| Pillar | How Covel implements it |
| --- | --- |
| **MIT license & self-hosting** | Full-stack **MIT** open source (bundled fonts retain their SIL OFL files under `themes/`). Free to run locally or self-host via Desktop, Web, CLI, or Docker with SQLite or PostgreSQL; bring local models (such as Ollama) or your own API keys. |
| **Sandboxed external plugins** | Built-in official plugins ship with the host; **external plugins** never import before consent, bind their modules, `texts/`, requested `uses` contracts, and optional `slot` to a **SHA-256 digest**, and execute in a **zero-network QuickJS WASM sandbox** with per-call fresh snapshots and CPU/memory caps. |
| **Atomic step log & branching** | Every committed **step** writes state changes and story output together (one player action may commit multiple steps across handoffs). Undo, rewrite, compare replies, jump to any node, and fork independent saves without desyncing dice, inventory, or quests. |
| **Prefix-stable prompt caching** | System prompts, world lore, and tools stay fixed at game start while changing state appends as `[facts]` deltas on the newest turn until episode compaction runs. With Developer Mode enabled, **Settings → Developer** inspects cumulative and per-call cached tokens and cost whenever your provider reports usage. |
| **Read & Stage views + safe themes** | Worlds with scene views switch between **Stage (visual novel)** and **Read (interactive fiction & RPG)** mid-session. Theme Packs are **pure CSS + JSON (zero scripts)** with a 4-layer Safe Mode (`?safe=1`, 5× `Escape` within 2s, 15s external trial, 300ms visibility sentinel). |
| **Simple plugins & agent-friendly authoring** | Every world manifest and plugin setting is Zod / JSON Schema-validated. Author packs conversationally in **Pack Studio** or hand `docs/authors.md`, `docs/plugins.md`, and bundled coding-agent skills (`create-world`, `create-plugin`) to an AI agent, then verify offline with `covel pack check <folder>`. |
| **Native multilingual design** | Built-in **English, Simplified Chinese, Japanese, and Russian** UIs (ICU MessageFormat). Story language and reader UI language are independent; bundled world content ships in English and Chinese (other locales fall back to English), and adding a language requires only data files. |

## Two ways to play

In any world with scene cards enabled, switch between **Stage** and **Read** mode inside the session, with seamless ambient soundtracks and dual Dark / Light support.

| Stage mode (visual novel) | Read mode (interactive fiction & RPG) |
| :---: | :---: |
| ![Stage mode in Haruka Academy: oceanfront classroom backdrop, character sprites, and dialogue](docs/images/stage-haruka.en.jpg) | ![Read mode in Mistport: atmospheric prose, character avatars, choices, and live side panels](docs/images/read-mistport.en.jpg) |
| Full-bleed scene art, active speaker sprites, ambient audio, and immersive fullscreen. | Crisp narrative typography, character dialogue avatars, action suggestions, dice receipts, and resizable or floating side panels. |

## Simple plugins, built for humans and AI agents

Covel has only three core concepts—**plugin**, **contract**, and **step**. A complete external plugin is a `plugin.json` manifest, a TypeScript module, and localized `texts/`—no framework hooks or glue code. Here is the exact starter template from [`templates/plugin/index.ts`](templates/plugin/index.ts):

```ts
import { z } from "zod";
import { definePlugin, every, view } from "#kernel";
import { after } from "#contracts/after";
import { changes } from "#contracts/changes";
import { values } from "#contracts/values";

export default definePlugin({
  id: "ann.clock",
  state: { day: z.int().default(1) },
  uses: { listeners: every(changes) },
})
  .provide(values, {
    values: async (_, ctx) => ({ day: await ctx.state.get("day") }),
  })
  .provide(after, {
    async after({ news }, ctx) {
      if (!news.startsWith("[player]")) return null;
      const before = await ctx.state.get("day");
      const now = before + 1;
      await ctx.state.set("day", now);
      for (const listener of ctx.use.listeners) await listener.changed({ id: "day", before, now });
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const text = { key: "today", values: { day: await ctx.state.get("day") } };
      return [{ place: "panel" as const, block: { type: "text" as const, text } }];
    },
  });
```

- **Zero-trust external code**: listing packs reads data only; external plugin code runs only after explicit approval of its contracts, optional slot, and SHA-256 digest, inside an isolated QuickJS VM with no filesystem or network access.
- **Agent-native workflow**: hand [`docs/authors.md`](docs/authors.md), [`docs/plugins.md`](docs/plugins.md), or `.claude/skills/{create-world,create-plugin}` to your coding agent, or build interactively in **Pack Studio**, then validate openings across every language offline with `covel pack check <folder>`.

## Four worlds, four visual languages

Every bundled world pairs bilingual storytelling and original seamless ambient `.ogg` audio with its own dual-mode Theme Pack—and any theme can be customized or switched independently in **Settings → Appearance**.

| Mistport · Dark | Lantern Barrow · Dark | Last Train · Light | Haruka Academy · Light |
| :---: | :---: | :---: | :---: |
| ![Mistport: Quiet Fog in ink-mist dark theme](docs/images/read-mistport.en.jpg) | ![Lantern Barrow: Elegy of Greyreed in lantern-chronicle dark theme](docs/images/read-lantern.en.jpg) | ![Last Train Under Calder in midnight-dossier light editorial theme](docs/images/read-last-train.en.jpg) | ![Haruka Academy: Sea Breeze Festival in breeze-stage light theme](docs/images/stage-haruka.en.jpg) |
| Harbor noir intrigue with tide clocks, clues, and faction politics. | Classic tabletop delve with point-buy stats, dice checks, and tactical combat. | Modern urban survival in a clean editorial layout with rising clocks. | Seaside campus visual novel with day/night stages and cast affinity. |

Themes change structure, typography, and atmosphere across Dark and Light modes with zero scripts, backed by a 4-layer Safe Mode that prevents broken layouts. See [Theme Packs](docs/themes.md).

## What Covel can do

- **Composable gameplay, not one fixed genre** — 36 official plugins, 8 gameplay presets (*Story*, *Tabletop RPG*, *Visual Novel*, *Chronicle*, *Ensemble*, *GM*, *Spectator*, *Minimal*), 5 narrator modes, declarative choice layouts (`grid`, `hand`, and `spatial` maps), and replaceable contract-based gameplay slots (such as swapping combat plugins mid-game or at setup).
- **Living RPG systems & world state** — pre-rolled dice checks with clear receipts, tactical encounters, quests with hidden branches and deadlines, inventory and equipment, interactive character/faction relationship graphs, world clocks, ongoing natural-language conditions (`watch`), witness-scoped ensemble narration, and optional autonomous character actors.
- **Nonlinear story tree** — undo committed steps, rewrite your input, compare alternate replies side-by-side, jump back to earlier moments, fork any branch into an independent save, and search across full compacted history.
- **Prefix-friendly narration & model routing** — narrators stream a single long text pass without tools while a short-context bookkeeper (`review@1`) settles state afterward; assign separate models to narration, judging, speech, transcription, and illustrations, and inspect cached tokens, latency, and estimated cost in **Settings → Developer** when Developer Mode is enabled.
- **Bring any model, self-host anywhere** — start immediately in offline demo mode, or connect OpenAI, Anthropic, Google, OpenRouter, DeepSeek, Qwen, Vercel AI Gateway, local Ollama, or any OpenAI-compatible endpoint in **Settings → Models** (third-party APIs may charge according to their provider rates). Personal saves default to local SQLite in `~/.covel/`, with PostgreSQL for self-hosting and browser-local IndexedDB saves in `--public` trial mode.
- **Desktop, Web, standalone headless CLI & Docker in four languages** — native macOS (Apple Silicon) and Windows x64 builds with portable mode and switchable GitHub or Custom CDN updates; a standalone frontend-free `covel` CLI (REPL, one-shot `--json` commands, NDJSON `--stdio` protocol, and universal `inspect`/`call` across all plugins); Docker deployment; and built-in English, Simplified Chinese, Japanese, and Russian interfaces.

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

### Standalone headless CLI (no frontend required)

Install the frontend-free `covel` CLI on Linux or macOS (auto-bootstraps private Node 26 if needed, keeping saves in `~/.covel/`):

```sh
curl -fsSL https://raw.githubusercontent.com/ackness/covel/main/install.sh | bash
covel --demo --new --world mistport
```

Inspect and invoke any official or sandboxed plugin contract directly from the terminal or scripts—without a browser or proxy wrapper—or manage shared `~/.covel/` plugins and Agent Skills for Desktop, Web, and Docker (`--home <dir>`):

```sh
covel config                                       # inspect active paths, models, sources & Agent Skills
covel plugin add atlas && covel plugin trust covel.atlas
covel init world ./my-world                        # scaffolds starter world + .agents/skills/
covel new --world mistport --game smoke --demo --json
covel inspect --game smoke --json
covel call check@1/roll dice=2d6 --game smoke --json
covel play --game smoke --demo --stdio             # persistent NDJSON v1 mode for agents & custom TUIs
```

### Run from source or self-host with Docker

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

In public mode, `default` lists DeepSeek, OpenAI, Anthropic, Google, OpenRouter, Groq and subscription options for Qwen, GLM and MiniMax. Check the [plan restrictions and authorization requirements](docs/deployment.md) before use. Set `custom,relay` to allow custom public HTTPS providers and browser access to local and LAN models.

Once open, play immediately in demo mode or configure your provider in **Settings → Models**. Prefer the terminal from a source checkout? Add `export PATH="$PWD/bin:$PATH"` and run `covel` (`covel --help` for REPL, `--stdio`, `inspect`, `call`, and `pack` commands; `node cli/play.ts` also remains available). For server flags, password protection, `.env.example`, PostgreSQL storage, private Docker hosting, reverse proxies, and update channels, see **[Deployment & Configuration](docs/deployment.md)**.

## Create & extend

- **Pack Studio** — open Studio from the home screen to author worlds, themes, and plugins interactively with live preview and validation.
- **[Quick Start & Gameplay](docs/start/quickstart.md)** — core concepts, [8 presets & 5 narrators](docs/start/gameplay.md), and mechanics guides ([sheet/plot/time](docs/mechanics/state-and-plot.md), [checks/combat](docs/mechanics/checks-and-combat.md), [items/lore/relations](docs/mechanics/world-systems.md), [scene/music/media](docs/mechanics/stage-and-media.md), [agents/watch/actors](docs/mechanics/agents-and-actors.md)).
- **[World Pack Guide](docs/authors.md)** — manifest fields, localization, extensions, secrets, and [`templates/world/`](templates/world/).
- **[Sandboxed Plugins](docs/plugins.md)** — build TypeScript rule plugins from [`templates/plugin/`](templates/plugin/), declarative choice layouts, `form` blocks, and QuickJS isolation.
- **[Theme Packs & Safe Mode](docs/themes.md)** — design dual-mode skins with pure CSS, declarative settings, and `data-slot` hooks.
- **[Installing & Authoring Packs](docs/packs.md)** — Pack Studio, conversational world creation, World Editor, and community catalogs.
- **[Plugin & CLI Reference](docs/reference/plugins.md)** — all 36 official plugins, visibility matrix, [CLI flags, models & saves](docs/reference/cli-and-models.md).
- **[Deployment & Updates](docs/deployment.md)** — Docker, PostgreSQL, Render Blueprint, and [release notes / update sources](docs/updates.md).
- **Community directories** — browse or publish packs at [covel-plugins](https://github.com/covel-ai/covel-plugins) (including optional `atlas`, `combat-card`, and `schedules` plugins) and [covel-worlds](https://github.com/covel-ai/covel-worlds).

Architecture and contributor notes live in [dev/design.md](dev/design.md), [dev/spec.md](dev/spec.md), and [dev/practices.md](dev/practices.md).

## License

[MIT](LICENSE). Bundled fonts retain their SIL Open Font License (OFL) files under `themes/`.
