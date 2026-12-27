# Covel V3

**English** · [简体中文](README.zh-CN.md)

> **In development:** This is the next version of Covel, rebuilt on a new kernel (`next` branch). Saved games may stop working between versions. For the stable release, use the [`main`](https://github.com/ackness/covel/tree/main) branch.

A very small kernel plus plugins that can be replaced at any time. You play on a web page (`web-ui/`), in the command line, or in the desktop shell: a model tells the story, while rule plugins handle state, checks, time, scenes, and combat.

## Quick start

You need Node 26 and pnpm.

```sh
pnpm install
pnpm --dir web-ui install && pnpm --dir web-ui run build
node web/serve.ts        # then open http://localhost:3300
```

Without a model the answers are fixed, enough to try the program. To connect real models, configure providers and roles directly in **Settings → Models** (with built-in presets including OpenAI, Anthropic, Google, OpenRouter, DeepSeek, Qwen/DashScope, Vercel AI Gateway, and Ollama; one-click **Fetch models** discovery; connection testing; optional per-purpose parameters/prices; and optional HTTP/HTTPS proxy support in **Settings → Network**), or edit `~/.covel-v3/models.json`:

```json
{
  "providers": {
    "main": { "type": "openai-compatible", "url": "https://example.com/v1", "key": "MY_MODEL_KEY" }
  },
  "text": { "default": "main/some-model", "judge": "main/a-fast-model" }
}
```

Supported provider types are `openai`, `anthropic`, `google`, `vercel` (Vercel AI Gateway), and `openai-compatible` (default). `key` is the *name* of the environment variable holding your API key (never the key itself), or keys saved from the web UI live in a restricted sidecar file beside `models.json`. Text roles include `narrate`, `judge`, `suggest`, `compact`, `plan`, `actor`, and `author`, with omitted text roles falling back to `default`. Optional `decision` (`decision@1/decide`), `speech` (on-request **Listen**), `transcribe` (on-request composer voice input), and `image` (on-request **Illustrate**, persisted inline per turn and preserved across reloads and forks) tasks never fall back to `default` and run only when explicitly invoked.

## Bundled worlds, reading views, and play modes

Four differentiated bilingual worlds ship under `worlds/`, each paired with its own visual theme, scene backdrops, and original seamless ambient `.ogg` soundtracks:

- **`mistport`** (*Mistport: Quiet Fog*, `ink-mist` theme): harbor intrigue with 6-step Tide Clock (`official.time`), scenes & cast (`official.scene`), faction/cast relations, world rules, `percentile` (1d100) checks, quests, codex, items, and ambient harbor audio.
- **`lantern-barrow`** (*Lantern Barrow: Elegy of Greyreed*, `lantern-chronicle` theme): dark-fantasy delve with one-shot point-buy attributes, equipment, tactical D&D-style encounters (`official.combat-dnd`), rests, scenes & cast, faction relations, and ambient barrow audio.
- **`last-train`** (*Last Train Under Calder*, `midnight-dossier` theme): survival thriller with world time, failure clocks, escalating check difficulty, faction relations, quest deadlines, tunnel scenes, and ambient transit audio.
- **`haruka-academy`** (*Haruka Academy: Sea Breeze Festival*, `breeze-stage` theme): visual-novel campus story with dialogue narration (`official.narrator-dialogue`), day/night stage backdrops, affinity levels, hidden choices, light keepsake items, and coastal twilight audio.

Play any world in two clicks (filtering by title or summary automatically when more than four worlds are installed), or expand **Customize gameplay & plugins** on the home screen (or pass `--gameplay`, `--plugins`, and `--without` in the CLI) to choose one of eight pure-data gameplay packs (`story`, `tabletop-rpg`, `visual-novel`, `chronicle`, `minimal`, `ensemble`, `gm`, `spectator`) or switch between the five official narrator plugins (`official.narrator`, `official.narrator-dialogue`, `official.narrator-cast`, `official.narrator-gm`, and `official.narrator-spectator`). During play, switch seamlessly between **Read** (safe GFM Markdown, reasoning disclosure, alternate replies, persistent inline illustrations with lightbox, and smooth BGM fading/ducking) and **Stage** (with immersive fullscreen) views, search long-story history across immutable episode summaries (`history@1`, topbar Search or `Ctrl/Cmd+K`), resize or undock the **Side Panel** (with zoom/pan Relations graph), export readable Markdown transcripts, and use plugin-driven one-shot interactive forms.

## Saves, branching, forking, and live adjustments

All saves are append-only step trees stored in `~/.covel-v3/games.db` (shared between web and CLI). To store games in PostgreSQL instead, set `COVEL_DATABASE_URL=postgres://...` (preferred so credentials stay out of process lists) or pass `--games postgres://...`; tables are created automatically on first use. Legacy Covel V1 databases and archive exports are recognized read-only and refused with a clear notice without mutating files.

- **Undo, reply versions, branches, and Fork as New Save:** rewrite any player utterance, compare reply versions side-by-side, jump to earlier steps (`goto`), or **Fork** from any step into an independent new save (`POST /games/:id/fork`, `mode: "line" | "all"`, preserving `forkedFrom` lineage and isolated cloned assets; or `/fork [step]` in the CLI).
- **Export, restore, and manage:** download full JSON saves (including branches and world secrets), restore via **Open saved game** as an independent copy, rename, or permanently delete a save.
- **Adjust mid-game:** pick extensions before start or click **Adjust** during play to add extensions, toggle plugins, edit player-facing plugin settings, or propose new people, places, or goals by talking (or `/add` in CLI)—every change is atomic and undoable.

## Playing from elsewhere and public mode

The page listens only on `127.0.0.1` by default. To reach it from another device, set a password and place a tunnel in front:

```sh
COVEL_PASSWORD=... node web/serve.ts
cloudflared tunnel --url http://127.0.0.1:3300
```

Everybody with the password shares the same games and settings. For a public demo server (isolated in-memory visitors, browser IndexedDB saves, `GET /healthz` probe):

```sh
docker build -t covel-v3 .
docker run --rm -p 127.0.0.1:3300:3300 covel-v3
```

The container builds and bundles `web-ui/dist/`, runs as non-root `node`, pins `--public` in its `ENTRYPOINT`, listens on `0.0.0.0:$PORT` (default `3300`), and exposes unauthenticated `GET /healthz`. To let public visitors bring their own in-memory session keys, set `COVEL_PUBLIC_MODEL_ORIGINS` (comma-separated HTTPS base URLs, or `default` for OpenAI, Anthropic, and Google) or append `--allow-model <url|default>`:

```sh
docker run --rm -p 127.0.0.1:3300:3300 \
  -e COVEL_PUBLIC_MODEL_ORIGINS=https://api.openai.com/v1 \
  covel-v3
```

The default `CMD` enables `--trust-proxy` for deployments behind a trusted reverse proxy (Cloudflare, Caddy, nginx), which can also handle gzip/brotli response compression while Covel serves immutable `/ui/*` assets and nonce-protected `/`. When exposing the container directly without a reverse proxy, override `CMD` without `--trust-proxy` (for example, `docker run --rm -p 3300:3300 covel-v3 --port 3300`). For a private self-hosted container with persistent saves, override the entrypoint to drop `--public`, mount a volume, bind loopback, and set `COVEL_PASSWORD`:

```sh
docker run --rm -p 127.0.0.1:3300:3300 -v covel-data:/data -e COVEL_PASSWORD=... \
  --entrypoint node covel-v3 web/serve.ts --host 0.0.0.0 --games /data/games.db --models /data/models.json --packs /data/packs
```

## Command line

`node cli/play.ts` needs no browser. Type what you say or do, or enter a number when choices appear. Built-in commands: `/undo`, `/retry`, `/fork [step]`, `/search <query>` and `/expand <from> <to>` (full-history search across compacted episodes), `/form <n> [key=value ... | auto]` (supports quoted keys/values for plugin forms), `/set` (player plugin settings), `/time` (when `official.time` is active), `/roll` and `/check` (when `official.checks` is active), `/auto [count]` (spectator mode), and `/quit`. Run `node cli/play.ts --help` for all flags.

## Languages, worlds, packs, and plugins

Four bundled languages ship across the UI, plugins, and themes: English (`en`), Simplified Chinese (`zh`), Japanese (`ja`), and Russian (`ru`). Menus and notices switch immediately while stories remain in their starting language; adding a language needs only a new `texts/<tag>/` folder.

[Turn a story into a playable world](docs/authors.md), starting from [`templates/world/`](templates/world/) or [`templates/plugin/`](templates/plugin/). In private mode, open **Pack Studio** from the home screen to create, remix, live-preview, validate, and save worlds, themes, or sandboxed plugins conversationally (with atomic saves and explicit consent before executing newly saved plugins), edit or delete pure-data world packs directly, or manage packs via **Settings → Packs** and `cli/pack.ts`:

```sh
node cli/pack.ts list
node cli/pack.ts check <folder>
node cli/pack.ts trust <plugin-id>
node cli/pack.ts install <zip|owner/repo@ref>
node cli/pack.ts install <catalog-url> --entry <id>
node cli/pack.ts create "A brass observatory above a canyon of clouds" --id cloud-lens
```

External plugins require explicit consent (`cli/pack.ts trust` or **Settings → Permissions**) and run in a QuickJS sandbox without Node APIs, files, or network access. Isolate public deployments at the OS level too.

## Themes and Safe Mode

Five handcrafted dual-mode (`dark` and `light`) structural Theme Packs ship under `themes/<id>/`: `default` (*Studio*, with `cinema`, `editorial`, and `workbench` Home layouts), `ink-mist`, `lantern-chronicle`, `midnight-dossier`, and `breeze-stage`. Each pack declares optional theme settings rendered automatically in **Settings → Appearance** and **Game Settings**, with **Global**, **This World**, and **This Save** scopes, live typography/color overrides, selective settings export/import, and pure-JSON custom theme import/export.

External and custom themes are protected by a **4-layer zero-code Safe Mode**: `?safe=1` rescue URL, 5× quick `Escape` within 2s, a 15-second confirm-or-auto-revert trial for external/custom themes, and a 300ms DOM visibility sentinel that reverts hidden or broken layouts automatically. See [docs/themes.md](docs/themes.md) for Theme Pack structure, declarative `settings`, `data-slot` hooks, and Safe Mode details.

## Desktop app and documentation site

- **Desktop shell (`desktop/`):** optional Electron wrapper outside the root workspace that bundles `web-ui/dist/` and boots the V3 server on `127.0.0.1` with a per-run auth token and isolated data directory (`pnpm --dir desktop install && pnpm --dir desktop run dev`).
- **Documentation site (`site/`):** builds static English and Chinese docs from `README*.md` and `docs/*.md` (`pnpm --dir site run check`, `build`, `preview`).

Architecture, interfaces, and engineering practices live in [dev/design.md](dev/design.md), [dev/spec.md](dev/spec.md), [dev/practices.md](dev/practices.md), and [dev/later.md](dev/later.md).

## License

[MIT](LICENSE). Bundled fonts keep their own SIL Open Font License (OFL) files in `themes/`.
