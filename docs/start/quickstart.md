# Quick Start & Core Concepts

Covel is a narrative RPG engine with a tiny kernel and replaceable plugins. You can play immediately with built-in demo answers, connect your own LLM, build pure-data world packs, or write sandboxed TypeScript plugins.

## Three concepts

Everything in Covel maps to three concepts:

| Concept | What it means | Concrete example |
| --- | --- | --- |
| **Plugin** | A self-contained feature unit (storytelling, dice, combat, storage, models, or UI views). | `official.narrator`, `official.checks`, or your own `ann.clock` |
| **Contract** | A typed JSON message interface (`name@1/method`) that plugins, players, models, and clients call. | `combat@1/start`, `sheet@1/change`, `time@1/now` |
| **Step** | One queued, atomic state transition appended to the save tree (`{ seq, parent, call, result, changes, shows }`). | Submitting a turn, rolling a check, or running `kernel@1/undo` |

Why this matters if you dig deeper:

- **The baton (`main@1`)**: whichever plugin currently provides `main@1` answers the player. When the narrator triggers a fight, `combat@1/start` hands the baton to `official.combat` (or `official.combat-dnd`) and hands it back when the fight ends.
- **No direct imports between plugins**: plugins only call contracts and only mutate their own state. That keeps every plugin replaceable and lets untrusted pack code run inside a QuickJS sandbox.
- **Append-only saves**: state is derived from the step tree. Nothing is overwritten or deleted during play, so undo, alternate replies, jumps, and forking a save are all free operations on the same log.
- **Cache-friendly prompts**: tools, system rules, and world prompts stay fixed from step 0. Changing facts go into the newest message so model providers keep hitting their prompt cache.

## Run your first game

### From source (Web)

Requires Node 26 and pnpm (`mise.toml` pins Node `26.13.1` and pnpm `12.30.1`):

```sh
pnpm install --frozen-lockfile
pnpm --dir web-ui install --frozen-lockfile && pnpm --dir web-ui run build
node web/serve.ts
```

Open `http://localhost:3300`. Without a model configured, Covel runs in offline demo mode using fixed responses. To connect real models, open **Settings → Models** and add a provider (OpenAI, Anthropic, Google, OpenRouter, DeepSeek, Qwen, Vercel AI Gateway, Ollama, or any OpenAI-compatible URL).

### From the terminal (standalone headless CLI)

Install the frontend-free `covel` CLI on Linux or macOS (auto-bootstraps a private Node 26 runtime when needed):

```sh
curl -fsSL https://raw.githubusercontent.com/ackness/covel/main/install.sh | bash
covel --demo --new --world mistport --language en
```

From a source checkout, run `export PATH="$PWD/bin:$PATH"` to use `covel` directly (`node cli/play.ts` and `node cli/pack.ts` also keep working). Drop `--demo` once your models are configured in `~/.covel/models.json` (`covel models check` validates the file). Run `covel --help` for all commands, including `inspect`, `call`, and `--stdio`.

### Desktop or public browser demo

- **Browser demo**: open [demo.covel.cc](https://demo.covel.cc/) with zero setup. Saves stay in your browser IndexedDB.
- **Desktop app**: grab the macOS (Apple Silicon) or Windows x64 build from [GitHub Releases](https://github.com/ackness/covel/releases). Data lives in `~/.covel/` (or `covel-data/` next to the Windows portable executable).

## Reading, Stage, and nonlinear saves

Inside any web or desktop session you can switch freely without restarting:

- **Read mode**: prose typography, dialogue nameplates and circular avatars (when `official.scene` is active), dice check receipts, action suggestions, and a resizable or floating side panel.
- **Stage mode**: full-bleed backdrop art, transparent foreground layers, active cast sprites, subtitles, optional on-demand voice narration, and immersive fullscreen.
- **Nonlinear story tree**: undo any step, edit your previous input, compare alternate replies side by side, jump to an earlier turn (`goto`), fork any step into a separate save (`/fork [step]` or `POST /games/:id/fork`), and search across compacted long stories (`/search <query>`).

## Essential commands

| Task | Command |
| --- | --- |
| Play a bundled world in demo mode | `covel play --demo --new --world lantern-barrow` |
| Override gameplay preset or plugins | `covel play --world mistport --gameplay ensemble` |
| Inspect active paths, models & skills config | `covel config` |
| Scaffold a starter world or plugin (with Agent Skills) | `covel init world ./my-world` / `covel init plugin ./timer --id demo.timer` |
| Sync standard `.agents/skills/` to latest CLI version | `covel skills sync .` |
| Install an official or community plugin | `covel plugin add atlas` / `covel plugin add owner/repo/name` |
| Discover every player-callable plugin method | `covel inspect --game smoke --json` |
| Call any contract method directly (scripts/tests) | `covel call check@1/roll dice=2d6 --game smoke --json` |
| Run a persistent NDJSON agent/test session | `covel play --game smoke --demo --stdio` |
| List discovered packs (without running code) | `covel pack list` |
| Validate a world, theme, or plugin pack | `covel pack check ~/.covel/packs/my-world` |
| Authorize a plugin pack before execution | `covel plugin trust ann.clock` |
| Generate a pure-data world by talking | `covel pack create "A lighthouse town in winter" --id frost-light` |

See [CLI, Models & Saves](../reference/cli-and-models.md) for the standalone installer, NDJSON `--stdio` protocol, every subcommand, and in-game slash commands.

## Where to go next

| If you want to... | Start here |
| --- | --- |
| Understand gameplay presets, narrators, and compaction | [Gameplay Modes & Narrators](gameplay.md) |
| Configure stats, quests, time, dice, combat, items, lore, or scenes | [Sheet, Plot & Time](../mechanics/state-and-plot.md) |
| Turn a story into a playable bilingual world pack | [World Pack Guide](../authors.md) |
| Write a custom TypeScript rule plugin in the sandbox | [Writing Sandboxed Plugins](../plugins.md) |
| Build a dual-mode CSS theme pack | [Theme Packs & Safe Mode](../themes.md) |
| Look up all 35 official plugins and visibility rules | [Plugin & Visibility Matrix](../reference/plugins.md) |
| Self-host with Docker, PostgreSQL, or Render | [Deployment & Configuration](../deployment.md) |
