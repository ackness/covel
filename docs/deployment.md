# Deployment, Configuration & Environment Variables

Covel runs locally with zero configuration, or self-hosted in private or public trial mode via Node 26 (`mise.toml` pins Node `26.13.1` and pnpm `12.30.1`) or Docker.

## Storage & Data Directory

All personal saves, model settings, installed packs, assets, backups, and update channel preferences live under one unified directory (`~/.covel/` by default, overridable via `COVEL_HOME`):

- `games.db` — append-only SQLite step-tree saves (shared by Web, CLI, and Desktop)
- `studio.db` — Pack Studio drafts and sessions
- `models.json` — model provider endpoints and role assignments (API keys stored by env var name or in a restricted sidecar file beside `models.json`)
- `packs/` — installed or authored worlds, themes, and plugins
- `assets/` — local generated/uploaded media assets
- `backups/` — automatic pre-update SQLite snapshots (Desktop)
- `update.json` — update channel preference (`github` or `custom` CDN / Cloudflare R2)
- `ignored-update.json` — last dismissed Desktop update reminder version (persisted across loopback port restarts)

Windows Portable builds automatically switch into portable mode when a `covel-data/` folder exists beside the executable. Legacy Covel V1 databases and archive exports are recognized read-only and refused with a clear notice without modifying files.

To store games in PostgreSQL instead of SQLite, set `COVEL_DATABASE_URL=postgres://...` (or `postgresql://...`, preferred so credentials stay out of process lists) or pass `--games postgres://...`. Tables are created automatically on first use.

## Accessing from Other Devices (Private Mode)

By default `node web/serve.ts` listens only on `127.0.0.1:3300`. To expose a private instance safely, set `COVEL_PASSWORD` and place TLS or a tunnel in front:

```sh
COVEL_PASSWORD=... node web/serve.ts
cloudflared tunnel --url http://127.0.0.1:3300
```

Everyone with the password shares the same saves and model settings.

## Docker

### Public Trial Mode (Default Image)

The bundled [`Dockerfile`](../Dockerfile) builds `web-ui/dist/`, runs as non-root `node`, pins `--public` in its `ENTRYPOINT`, listens on `0.0.0.0:$PORT` (default `3300`), and exposes unauthenticated `GET /healthz`:

```sh
docker build --build-arg COVEL_BUILD_COMMIT="$(git rev-parse HEAD)" -t covel .
docker run --rm -p 127.0.0.1:3300:3300 \
  -e COVEL_PUBLIC_MODEL_ORIGINS=default \
  covel
```

In `--public` mode:

- Each visitor gets an isolated in-memory runtime backed by browser IndexedDB saves.
- Visitor-supplied API keys stay in the visitor's browser, are held strictly in ephemeral server memory while playing, are never written to persistent server storage, and rehydrate automatically across server restarts.
- `COVEL_PUBLIC_MODEL_ORIGINS` (or repeatable `--allow-model <url|default>`) controls which HTTPS provider origins visitors may use (`default` enables OpenAI, Anthropic, and Google). Leaving it unset runs in demo-only mode.
- The default `CMD` enables `--trust-proxy` for deployments behind a trusted reverse proxy (Cloudflare, Caddy, nginx). Put TLS and gzip/brotli at the proxy layer, disable proxy buffering on SSE streams (`/games/:id/events`), and bind the host port to `127.0.0.1` so clients cannot bypass the proxy. Without a reverse proxy, override `CMD` without `--trust-proxy` (for example, `docker run --rm -p 3300:3300 covel --port 3300`).

### Render Blueprint (Public Trial)

The repository includes a root [`render.yaml`](../render.yaml) Blueprint that builds [`Dockerfile`](../Dockerfile), binds `0.0.0.0:10000`, probes `GET /healthz`, caps V8 old space at `256 MB` for Render's 512 MB free tier, enables `COVEL_PUBLIC_MODEL_ORIGINS=default` (OpenAI, Anthropic, and Google), and displays Render's automatic `RENDER_GIT_COMMIT` beside `COVEL_PUBLIC_REPO`. Connect the repository via **New → Blueprint** on the Render Dashboard (update `COVEL_PUBLIC_REPO` if deploying from a fork).

### Private Self-Hosted Container

Override the entrypoint to drop `--public`, mount a volume for `/data`, bind loopback, and set `COVEL_PASSWORD`:

```sh
docker run --rm -p 127.0.0.1:3300:3300 -v covel-data:/data -e COVEL_PASSWORD=... \
  --entrypoint node covel web/serve.ts --host 0.0.0.0 \
  --games /data/games.db --models /data/models.json --packs /data/packs
```

### Using `.env` Files

Covel does not auto-load `.env` files. Copy [`.env.example`](../.env.example) to `.env` and pass it explicitly to Node or Docker:

```sh
node --env-file=.env web/serve.ts
docker run --rm --env-file .env -p 127.0.0.1:3300:3300 covel
```

## Model Configuration & CLI Play

To connect real models in the web or desktop app, open **Settings → Models**, pick a provider (OpenAI, Anthropic, Google, OpenRouter, DeepSeek, Qwen, Vercel AI Gateway, Ollama, or any OpenAI-compatible endpoint), and enter your API key. Keys entered in the UI are saved in a restricted sidecar file beside `models.json` rather than inside `models.json`. To reference an environment variable instead (such as `OPENAI_API_KEY`), set the provider's `"key"` field to the environment variable name directly in `models.json`.

For terminal play, run `node cli/play.ts` (use `node cli/play.ts --help` for `--world`, `--gameplay`, `--language`, `--restore`, `--demo`, and related flags) and `node cli/pack.ts --help` for pack management.

## CLI Flags & Environment Variables (Web Server)

| Option / Env | Mode | Default | Description |
| --- | --- | --- | --- |
| `--port <n>` / `PORT` | All | `3300` | HTTP listen port |
| `--host <ip>` / `COVEL_HOST` | All | `127.0.0.1` (`0.0.0.0` in Docker) | HTTP listen address |
| `COVEL_PASSWORD` | All | unset | HTTP Basic Auth password for every route except `/healthz` (env-only so it stays out of process lists) |
| `--games <path\|url>` / `COVEL_DATABASE_URL` | Private | `~/.covel/games.db` | SQLite path or `postgres://` / `postgresql://` URL (`COVEL_DATABASE_URL` applies unless `--games` is set to a non-default path; unset `COVEL_DATABASE_URL` to force the default SQLite path) |
| `COVEL_HOME` | Private / Desktop | `~/.covel` | Unified player data directory (`games.db`, `studio.db`, `models.json`, `update.json`, `packs/`, `assets/`, `backups/`) |
| `--models` / `--packs` / `--debug` | Private | `~/.covel/models.json`, `~/.covel/packs`, off | Paths for model config/keys, extra packs, and optional JSONL debug log |
| `--worlds` / `--themes` | All | bundled `worlds/`, `themes/` | Override built-in worlds or themes directories |
| `--public` | Public | `false` (`Dockerfile` pins it) | Isolated in-memory visitor pool; zero visitor persistence on server disk; authoring and pack installs disabled |
| `--trust-proxy` | Public | `false` (`Dockerfile` `CMD` enables it) | Trust `X-Forwarded-For` / `X-Forwarded-Proto` from a front reverse proxy |
| `--allow-model <url\|default>` / `COVEL_PUBLIC_MODEL_ORIGINS` | Public | unset (demo only) | HTTPS provider allowlist (repeatable flag or comma-separated env; `default` enables OpenAI, Anthropic, Google) |
| `COVEL_BUILD_COMMIT` / `COVEL_PUBLIC_REPO` | All | `COVEL_BUILD_COMMIT` / `RENDER_GIT_COMMIT` / `GIT_SHA` / `SOURCE_COMMIT` / `GITHUB_SHA` / `build-info.json` / `git HEAD`, `https://github.com/ackness/covel` | Commit hash and clean HTTPS repository URL shown in **Settings → General** (and the public deployment notice bar) |
| `COVEL_UPDATE_SOURCE` / `COVEL_UPDATE_URL` / `COVEL_NO_UPDATE_CHECK` | Private / Desktop | `github`, unset, unset | Override update channel (`github` or `custom` HTTPS CDN / Cloudflare R2 base URL) or disable passive startup checks (`1`) |
| `COVEL_HEALTH_FILE` | All | unset (`/tmp/covel-health.json` in Docker) | Exclusive readiness marker written on startup for `node web/healthcheck.ts` against `GET /healthz` |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | Private | unset | Outbound proxy for model requests (overridable in **Settings → Network**) |

## Desktop Update Signing Keys

Desktop incremental and full-overwrite updates verify Ed25519 manifest signatures before applying code layers:

```sh
pnpm --dir desktop run runtime:keygen
```

Store the private key only in GitHub Actions Secret `COVEL_UPDATE_PRIVATE_KEY` and the public key in GitHub Actions Variable `COVEL_UPDATE_PUBLIC_KEY` (or `desktop/src/update-key.ts`). In `.github/workflows/release.yml`, dry-run rehearsals (`publish_release: false`) pack without the private key, while formal releases (`publish_release: true`) require both keys, inject the private key only into the dedicated `pack-runtime.ts sign` step, verify `covel-runtime-manifest.json.sig` against `COVEL_UPDATE_PUBLIC_KEY`, and fail closed if either key or the signature check fails. See [Release notes and update sources](updates.md) for manifest and changelog conventions.

## Security Notes

- External plugins require explicit consent (`node cli/pack.ts trust <id>` or **Settings → Permissions**) and execute in a QuickJS sandbox with no Node, filesystem, or network APIs.
- External and custom themes are pure CSS/JSON (never scripts) and are guarded by a 4-layer Safe Mode (`?safe=1`, 5× `Escape`, 15-second trial, and DOM visibility sentinel).
- For public internet deployments, combine `--public` with OS/container isolation and a reverse proxy.
