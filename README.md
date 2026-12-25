# Covel V3

**English** · [简体中文](README.zh-CN.md)

> **In development:** This is the next version of Covel, rebuilt on a new kernel (`next` branch). Saved games may stop working between versions. For the stable release, use the [`main`](https://github.com/ackness/covel/tree/main) branch.

A very small kernel plus plugins that can be replaced at any time. You play on a web page, in the command line, or in the desktop shell: a model tells the story, while rule plugins handle state, checks, time, scenes, and combat.

## Quick start

You need Node 26 and pnpm.

```sh
pnpm install
node web/serve.ts        # then open http://localhost:3300
```

Without a model the answers are fixed, enough to try the program. To connect real models, configure providers and roles directly in **Settings → Models** (with connection testing, optional per-purpose parameters/prices, and optional HTTP/HTTPS proxy support in **Settings → Network**), or edit `~/.covel-v3/models.json`:

```json
{
  "providers": {
    "main": { "type": "openai-compatible", "url": "https://example.com/v1", "key": "MY_MODEL_KEY" }
  },
  "text": { "default": "main/some-model", "judge": "main/a-fast-model" }
}
```

Supported provider types are `openai`, `anthropic`, `google`, and `openai-compatible` (default). `key` is the *name* of the environment variable holding your API key (never the key itself), or keys saved from the web UI live in a restricted sidecar file beside `models.json`. Text roles include `narrate`, `judge`, `suggest`, `compact`, `plan`, `actor`, and `author`, with omitted text roles falling back to `default`. Optional `speech` (on-request **Listen**) and `image` (on-request **Illustrate**) tasks never run automatically per turn and never fall back to `default`.

## Bundled worlds and ways to play

Four bilingual worlds ship under `worlds/`:

- **`mistport`** (*Mistport: Quiet Fog*): harbor intrigue featuring quests, lore codex, items, checks, combat, and secrets.
- **`lantern-barrow`** (*Lantern Barrow: Elegy of Greyreed*): dark-fantasy dungeon delve with point-buy attributes, equipment, tactical D&D-style encounters (`official.combat-dnd`), and short/long rests.
- **`last-train`** (*Last Train Under Calder*): survival thriller with world time, failure clocks, escalating check difficulty, faction relations, and quest deadlines.
- **`haruka-academy`** (*Haruka Academy: Sea Breeze Festival*): visual-novel campus story with dialogue narration (`official.narrator-dialogue`), day/night stage backdrops, affinity levels, and hidden choices.

Play any world in two clicks, or expand **Customize gameplay & plugins** on the home screen (or pass `--gameplay`, `--plugins`, and `--without` in the CLI) to pick one of four pure-data gameplay packs (`story`, `tabletop-rpg`, `visual-novel`, `chronicle`) or swap between the five official narrator plugins (`official.narrator`, `official.narrator-dialogue`, `official.narrator-cast`, `official.narrator-gm`, and `official.narrator-spectator`).

## Saves, live changes, and databases

All saves live in `~/.covel-v3/games.db`; the web page and the command line share them. To store games in PostgreSQL instead, set `COVEL_DATABASE_URL=postgres://...` (preferred so credentials stay out of process lists) or pass `--games postgres://...`; tables are created automatically on first use. Legacy Covel V1 databases and archive exports are recognized read-only and refused with a clear notice without mutating files.

Download a game from the start page or in-game menu. The JSON file includes the whole story, branches, and the world's secrets. **Open saved game** starts a separate copy and needs the same world, extensions, and plugins. You can rename, switch story branches, compare reply versions, or permanently delete a game.

Choose extensions before you begin, or use **Adjust** during play to add extensions, switch plugins on and off, or edit player-facing plugin settings. With a model, describe a person, place, or goal there (or run `/add` in the command line), review the proposed details, and confirm to add them to the story. Undo takes back any change cleanly.

## Playing from elsewhere and public mode

The page listens only on `127.0.0.1` by default. To reach it from your phone, set a password and put a tunnel in front:

```sh
COVEL_PASSWORD=... node web/serve.ts
cloudflared tunnel --url http://127.0.0.1:3300
```

The browser asks for a name and the password; any name will do. Everybody with the password shares the same games and settings.

For a public demo server (isolated in-memory visitors, browser IndexedDB saves, `GET /healthz` probe):

```sh
docker build -t covel-v3 .
docker run --rm -p 127.0.0.1:3300:3300 covel-v3
```

The container runs as non-root `node`, pins `--public` in its `ENTRYPOINT` (so appended flags such as `--allow-model` or `--port` never fall back to private disk storage), listens on `0.0.0.0:$PORT` (default `3300`), and exposes `GET /healthz` without authentication.

To let public visitors supply their own in-memory session model keys, set `COVEL_PUBLIC_MODEL_ORIGINS` (comma-separated HTTPS base URLs, or `default` for OpenAI, Anthropic, and Google official endpoints—preferred so the default `CMD` stays intact) or append `--allow-model <url|default>`:

```sh
docker run --rm -p 127.0.0.1:3300:3300 \
  -e COVEL_PUBLIC_MODEL_ORIGINS=https://api.openai.com/v1 \
  covel-v3
```

The default `CMD` enables `--trust-proxy` for deployments behind a trusted reverse proxy (such as Cloudflare, Caddy, or nginx) that sets `X-Forwarded-For`, `X-Forwarded-Host`, and `X-Forwarded-Proto`. When exposing the container directly without a reverse proxy, override `CMD` without `--trust-proxy` (for example, `docker run --rm -p 3300:3300 covel-v3 --port 3300`) so clients cannot spoof forwarded headers.

## Command line

`node cli/play.ts` needs no browser. Type what you say or do, or enter a number when choices appear. Built-in commands: `/undo`, `/retry`, `/set` (player plugin settings), `/roll` and `/check` (when `official.checks` is active), `/auto [count]` (in spectator mode), and `/quit`.

Run `node cli/play.ts --help` for all flags, including `--world`, `--with`, `--gameplay`, `--plugins`, `--without`, `--game`, `--new`, `--save`, `--restore`, `--language`, `--demo`, `--models`, `--debug`, `--packs`, and `--games`.

## Languages

Four bundled languages ship across the UI, plugins, and themes: English (`en`), Simplified Chinese (`zh`), Japanese (`ja`), and Russian (`ru`). The web page follows your browser and has a menu in **Settings**; the command line follows your system locale or `--language <tag>`. A story is written in the language it started in, while menus, notices, and hints switch immediately at any time.

Adding a language to a plugin needs no code: create a folder next to `en/` under its `texts/` directory (such as `fr` or `pt-BR`) and translate the files inside. Missing keys fall back to English.

## Worlds, packs, and plugins

[Turn a story into a playable world](docs/authors.md), starting from [`templates/world/`](templates/world/) or [`templates/plugin/`](templates/plugin/). You can also author, revise, edit, or install pure-data packs directly from the web UI (private mode) or `cli/pack.ts`, and import SillyTavern character cards/lorebooks via the CLI (`import-sillytavern` is CLI-only):

```sh
node cli/pack.ts list
node cli/pack.ts check <folder>
node cli/pack.ts trust <plugin-id>
node cli/pack.ts install <zip|owner/repo@ref>
node cli/pack.ts install <catalog-url> --entry <id>
node cli/pack.ts import-sillytavern card.png --out ~/.covel-v3/packs --id my-world
node cli/pack.ts create "A brass observatory above a canyon of clouds" --id cloud-lens
```

External plugins need explicit consent (via `cli/pack.ts trust` or **Settings → Permissions**) and run in a QuickJS sandbox without Node APIs, files, or network access. Review the requested contracts before granting consent: approved contracts may spend money on model calls or reveal story secrets. Isolate public deployments at the operating system level too.

## Themes

The web page ships eight pure-data themes under `themes/<id>/` (`panel`, `book`, `stage`, `nocturne`, `abyss`, `aurora`, `modern`, and `paper`), plus live token customization and custom theme JSON import/export in **Settings → Appearance**. Worlds can bind a theme and optional stylesheet in `world.json`. See [docs/themes.md](docs/themes.md) for package structure, CSS custom properties, and selectors.

## Desktop app and documentation site

- **Desktop shell (`desktop/`):** optional Electron wrapper kept outside the root workspace. It boots the V3 server on `127.0.0.1` with a per-run auth token and isolated data directory:
  ```sh
  pnpm --dir desktop install
  pnpm --dir desktop run dev        # or dist:mac / dist:win / dist:linux
  ```
- **Documentation site (`site/`):** builds static English and Chinese docs directly from `README*.md` and `docs/*.md`:
  ```sh
  pnpm --dir site run check
  pnpm --dir site run build
  pnpm --dir site run preview
  ```

Architecture and development notes live in [dev/design.md](dev/design.md), [dev/spec.md](dev/spec.md), [dev/practices.md](dev/practices.md), and [dev/later.md](dev/later.md).

## License

[MIT](LICENSE). Bundled fonts keep their own SIL Open Font License (OFL) files in `themes/`.
