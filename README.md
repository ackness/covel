# Covel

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

Without a model the answers are fixed, enough to try the program. To connect real models, configure providers and roles directly in **Settings → Models** (with built-in presets including OpenAI, Anthropic, Google, OpenRouter, DeepSeek, Qwen/DashScope, Vercel AI Gateway, and Ollama; one-click **Fetch models** discovery; connection testing; optional per-purpose parameters/prices; and optional HTTP/HTTPS proxy support in **Settings → Network**), or edit `~/.covel/models.json`:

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

Play any world in two clicks (filtering by title or summary automatically when more than four worlds are installed), or expand **Customize gameplay & plugins** on the home screen (or pass `--gameplay`, `--plugins`, and `--without` in the CLI) to choose one of eight pure-data gameplay packs (`story`, `tabletop-rpg`, `visual-novel`, `chronicle`, `minimal`, `ensemble`, `gm`, `spectator`), switch between the five official narrator plugins (`official.narrator`, `official.narrator-dialogue`, `official.narrator-cast`, `official.narrator-gm`, and `official.narrator-spectator`), or enable semantic ongoing states (`official.agent` + `official.watch`) and optional role-pack actors (`official.actors`). During play, switch seamlessly between **Read** (safe GFM Markdown, reasoning disclosure, alternate replies, persistent inline illustrations with lightbox, and smooth BGM fading/ducking) and **Stage** (with immersive fullscreen) views, search long-story history across immutable episode summaries (`history@1`, topbar Search or `Ctrl/Cmd+K`), resize or undock the **Side Panel** (with zoom/pan Relations graph), export readable Markdown transcripts, and use plugin-driven one-shot interactive forms.

## Saves, branching, forking, and live adjustments

All saves are append-only step trees stored in `~/.covel/games.db` (shared between web and CLI). To store games in PostgreSQL instead, set `COVEL_DATABASE_URL=postgres://...` (preferred so credentials stay out of process lists) or pass `--games postgres://...`; tables are created automatically on first use. Legacy Covel V1 databases and archive exports are recognized read-only and refused with a clear notice without mutating files.

- **Undo, reply versions, branches, and Fork as New Save:** rewrite any player utterance, compare reply versions side-by-side, jump to earlier steps (`goto`), or **Fork** from any step into an independent new save (`POST /games/:id/fork`, `mode: "line" | "all"`, preserving `forkedFrom` lineage and isolated cloned assets; or `/fork [step]` in the CLI).
- **Export, restore, and manage:** download full JSON saves (including branches and world secrets), restore via **Open saved game** as an independent copy, rename, or permanently delete a save.
- **Adjust mid-game:** pick extensions before start or click **Adjust** during play to add extensions, toggle plugins, edit player-facing plugin settings, or propose new people, places, or goals by talking (or `/add` in CLI)—every change is atomic and undoable.

## Playing from elsewhere and public mode

The page listens only on `127.0.0.1` by default. To reach it from another device, set a password and place a tunnel in front:

```sh
COVEL_PASSWORD=... node web/serve.ts
cloudflared tunnel --url http://127.0.0.1:3300
```

Everybody with the password shares the same games and settings. For a public trial server (isolated in-memory visitors, browser IndexedDB saves, world-tailored setup guidance before a model is added, a dismissible open-source build notice bar, and unauthenticated `GET /healthz`):

```sh
docker build --build-arg COVEL_BUILD_COMMIT="$(git rev-parse HEAD)" -t covel .
docker run --rm -p 127.0.0.1:3300:3300 covel
```

The container builds and bundles `web-ui/dist/`, runs as non-root `node`, pins `--public` in its `ENTRYPOINT`, listens on `0.0.0.0:$PORT` (default `3300`), and exposes unauthenticated `GET /healthz`. To let public visitors bring their own keys (stored in the visitor's browser, held only in ephemeral server memory while playing to call their chosen provider, never written to persistent server storage, and automatically rehydrated across server restarts), set `COVEL_PUBLIC_MODEL_ORIGINS` (comma-separated HTTPS base URLs, or `default` for OpenAI, Anthropic, and Google) or append `--allow-model <url|default>`:

```sh
docker run --rm -p 127.0.0.1:3300:3300 \
  -e COVEL_PUBLIC_MODEL_ORIGINS=default \
  covel
```

The default `CMD` enables `--trust-proxy` for deployments behind a trusted reverse proxy (Cloudflare, Caddy, nginx). Put TLS and gzip/brotli compression at the proxy layer, disable proxy buffering on SSE streams (`/games/:id/events`), and keep the host port bound to `127.0.0.1` so clients cannot bypass the proxy. When exposing the container directly without a reverse proxy, override `CMD` without `--trust-proxy` (for example, `docker run --rm -p 3300:3300 covel --port 3300`). For a private self-hosted container with persistent saves, override the entrypoint to drop `--public`, mount a volume, bind loopback, and set `COVEL_PASSWORD`:

```sh
docker run --rm -p 127.0.0.1:3300:3300 -v covel-data:/data -e COVEL_PASSWORD=... \
  --entrypoint node covel web/serve.ts --host 0.0.0.0 --games /data/games.db --models /data/models.json --packs /data/packs
```

### Deployment options & environment variables

| Option / Env | Mode | Default | Description |
| --- | --- | --- | --- |
| `--port <n>` / `PORT` | All | `3300` | HTTP listen port |
| `--host <ip>` / `COVEL_HOST` | All | `127.0.0.1` (`0.0.0.0` in Docker) | HTTP listen address |
| `COVEL_PASSWORD` | All | unset | HTTP Basic Auth password for everything except `/healthz` (env-only so it stays out of process lists; mainly used in private mode) |
| `--games <path\|url>` / `COVEL_DATABASE_URL` | Private | `~/.covel/games.db` | SQLite path or `postgres://` URL (`COVEL_DATABASE_URL` applies unless `--games` is set to a non-default value) |
| `COVEL_HOME` | Private / Desktop | `~/.covel` | Unified player data directory (`games.db`, `studio.db`, `models.json`, `update.json`, `packs/`, `assets/`, `backups/`). Windows Portable also auto-uses `<exe-dir>/covel-data/` when present |
| `--models` / `--packs` / `--debug` | Private | `~/.covel/models.json`, `~/.covel/packs`, debug off | Paths for model config/keys, extra packs, and optional JSONL debug log |
| `--worlds` / `--themes` | All | bundled `worlds/`, `themes/` | Override built-in worlds or themes directories |
| `--public` | Public | `false` (`Dockerfile` pins it) | Isolated in-memory visitor pool; zero visitor persistence on server disk; authoring/packs disabled |
| `--trust-proxy` | Public | `false` (`Dockerfile` `CMD` enables it) | Trust `X-Forwarded-For` / `X-Forwarded-Proto` from a front reverse proxy |
| `--allow-model <url\|default>` / `COVEL_PUBLIC_MODEL_ORIGINS` | Public | unset (demo only) | HTTPS allowlist (repeatable flag or comma-separated env; `default` enables OpenAI, Anthropic, Google) |
| `COVEL_BUILD_COMMIT` / `COVEL_PUBLIC_REPO` | All | first non-empty of `COVEL_BUILD_COMMIT` / `GIT_SHA` / `SOURCE_COMMIT` / `GITHUB_SHA` / `build-info.json` / `git HEAD`, `https://github.com/ackness/covel` | Commit hash and clean HTTPS repository URL shown in **Settings → General** (and in the dismissible public deployment banner) |
| `COVEL_UPDATE_SOURCE` / `COVEL_UPDATE_URL` / `COVEL_NO_UPDATE_CHECK` | Private / Desktop | `github`, unset, unset | Override the update channel (`github` or `custom` static CDN / Cloudflare R2 base URL) or disable passive startup checks (`1`). Also configurable in **Settings → General** and `<dataDir>/update.json` |
| `COVEL_HEALTH_FILE` | All | unset (`/tmp/covel-health.json` in Docker) | Exclusive readiness marker written on startup for `node web/healthcheck.ts` against `GET /healthz` |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | Private | unset | Outbound proxy for model requests (overridable in **Settings → Network**) |

## Command line

`node cli/play.ts` needs no browser. Type what you say or do, or enter a number when choices appear. Built-in commands: `/undo`, `/retry`, `/fork [step]`, `/search <query>` and `/expand <from> <to>` (full-history search across compacted episodes), `/form <n> [key=value ... | auto]` (supports quoted keys/values for plugin forms), `/set` (player plugin settings), `/time` (when `official.time` is active), `/roll` (stateless dice utility when `official.checks` is active), `/auto [count]` (spectator mode), and `/quit`. Run `node cli/play.ts --help` for all flags.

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

- **Desktop shell (`desktop/`):** optional Electron wrapper outside the root workspace that bundles `web-ui/dist/` and boots the local server on `127.0.0.1` with a per-run auth token, instant startup splash, and unified `~/.covel/` player data folder (keeping distinct filenames from legacy V1 files and separate from app-managed runtime updates in Electron `userData/runtime/`). [Release notes and publishing](docs/updates.md). Supports switchable **GitHub Releases** or **Custom CDN / Cloudflare R2** channels and both **incremental** (3-layer `code`/`deps`/`worlds` reuse) and **full-overwrite** signed runtime updates with automatic crash rollback (`pnpm --dir desktop run runtime:keygen` generates the Ed25519 signing keypair for `COVEL_UPDATE_PRIVATE_KEY` / `COVEL_UPDATE_PUBLIC_KEY`).
- **Documentation site (`site/`):** builds static English and Chinese docs from `README*.md` and `docs/*.md` (`pnpm --dir site run check`, `build`, `preview`).

Architecture, interfaces, and engineering practices live in [dev/design.md](dev/design.md), [dev/spec.md](dev/spec.md), [dev/practices.md](dev/practices.md), and [dev/later.md](dev/later.md).

## License

[MIT](LICENSE). Bundled fonts keep their own SIL Open Font License (OFL) files in `themes/`.
