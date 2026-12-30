# Deployment, Configuration & Environment Variables

Covel runs locally with zero configuration, or self-hosted in private or public trial mode via Node 26 (`mise.toml` pins Node `26.13.1` and pnpm `12.30.1`) or Docker.

## Storage & Data Directory

All personal saves, model settings, installed packs, assets, backups, and update channel preferences live under one unified directory (`~/.covel/` by default, overridable via `COVEL_HOME`):

- `games.db` — append-only SQLite step-tree saves (shared by Web, CLI, and Desktop)
- `studio.db` — Pack Studio drafts and sessions
- `models.json` — model provider endpoints and role assignments (API keys stored by env var name or in a restricted sidecar file beside `models.json`)
- `packs/` — installed or authored worlds, themes, and plugins (shared across CLI, Desktop, and local Web; inspect or target another home via `covel --home <dir> config` / `covel --home <dir> plugin add ...`)
- `.agents/skills/` — standard Agent Skills (`create-world`, `create-plugin`) synced automatically by `install.sh` and `covel skills sync`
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
- The browser encrypts visitor model settings and API keys in localStorage using a non-exportable AES-GCM key in IndexedDB. It migrates older entries on load and restores the configuration after server restarts. The server holds credentials only in memory. Without Web Crypto or IndexedDB, new credentials work only for the session. Use HTTPS and a trusted site. Scripts running on the same origin can still use the browser key.
- Set `COVEL_PUBLIC_MODEL_ORIGINS` or repeat `--allow-model` to control visitor endpoints. Leave it unset for demo-only mode.
- The default `CMD` enables `--trust-proxy` for deployments behind a trusted reverse proxy (Cloudflare, Caddy, nginx). Put TLS and gzip/brotli at the proxy layer, disable proxy buffering on SSE streams (`/games/:id/events`), and bind the host port to `127.0.0.1` so clients cannot bypass the proxy. Without a reverse proxy, override `CMD` without `--trust-proxy` (for example, `docker run --rm -p 3300:3300 covel --port 3300`).

### Visitor models

In **Settings → Models**, select a preset or enter a base URL, choose the API type and model, test the connection and save. Each visitor uses one text model at a time. Supported formats are OpenAI-compatible Chat Completions, OpenAI Responses, Anthropic Messages, Google Gemini and Vercel AI Gateway. Host plugins are private only.

OpenAI, Claude and Gemini start with a lightweight model. Pick another tier from the examples or use **Fetch models** to query the selected endpoint again. Long lists are searchable. Refreshing leaves the current model unchanged. A listed model may still require account access. If the provider has no list endpoint, enter the ID manually. OpenRouter and Vercel AI Gateway allow public catalog lookup without a key. Qwen and GLM subscriptions require authorization before lookup, testing or saving.

To follow releases within one model family, search the OpenRouter list for `latest` and select a [model alias](https://openrouter.ai/docs/guides/features/latest-resolution) such as `~openai/gpt-luna-latest`. OpenRouter chooses the version according to your access and routing policy.

Combine options with commas. The built-in `default` list can expand on upgrade. To keep a fixed allowlist, specify only explicit HTTPS bases.

- `default` includes DeepSeek, OpenAI, Anthropic, Google, OpenRouter, Groq and the four subscription entries below. Explicit HTTPS bases such as `https://gateway.example.com/team/v1` restrict the origin and path prefix.
- `custom` allows any public HTTPS base URL and supersedes the origin allowlist. Omit credentials, queries and fragments. The site server makes the model requests and rejects private DNS addresses and redirects. Omit this option to restrict outbound destinations.
- `relay` lets the browser call models on the player’s machine (e.g. `http://127.0.0.1:11434/v1` or `http://localhost:1234/v1`) or LAN (private IPv4 or `.local` over trusted HTTPS). Local keys are optional. Allow the exact site origin, including scheme and port, in the model server’s CORS settings (e.g. `https://demo.covel.cc`). Grant local network permission when prompted and keep the tab open during play.

Prompts and replies still pass through the site server. Any key entered is held in server memory during play. Use only a site you trust. Disable reverse proxy response buffering for `/models/discover`, `/models/test` and `/games` routes and allow chunk delivery via `POST /models/relay`.

### Subscription plans

These presets use OpenAI-compatible endpoints in mainland China. Match the key to its plan. Covel never retries a failed subscription request against a metered endpoint.

| Plan | Base URL | Conditions |
| --- | --- | --- |
| [Qwen Coding Plan](https://help.aliyun.com/zh/model-studio/base-url) | `https://coding.dashscope.aliyuncs.com/v1` | Alibaba Cloud limits the plan to interactive use in designated tools and excludes custom application backends. |
| [Qwen Token Plan](https://help.aliyun.com/zh/model-studio/token-plan-permissions-and-usage) | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` | The same backend restriction applies. Coding Plan keys are separate. |
| [GLM Coding Plan](https://docs.bigmodel.cn/cn/coding-plan/tool/others) | `https://open.bigmodel.cn/api/coding/paas/v4` | Zhipu restricts the plan to approved tools. Covel is absent from the list. |
| [MiniMax M Plan](https://platform.minimax.cn/docs/m-plan/faq) | `https://api.minimax.cn/v1` | A subscription key uses plan quota and credits. A standard API key incurs pay-as-you-go charges. |

Covel calls public models through its server. Obtain explicit permission from the provider for this use before confirming authorization in public model settings for Qwen or GLM. The confirmation records your declaration and grants no permissions. Changing the endpoint or protocol resets it. OpenRouter and Groq use their own API keys.

### Render Blueprint (Public Trial)

The repository includes a root [`render.yaml`](../render.yaml) Blueprint that builds [`Dockerfile`](../Dockerfile), binds `0.0.0.0:10000`, probes `GET /healthz`, caps V8 old space at `256 MB` for Render's 512 MB free tier, enables `COVEL_PUBLIC_MODEL_ORIGINS=custom,relay`, and displays Render's automatic `RENDER_GIT_COMMIT` beside `COVEL_PUBLIC_REPO`. Connect the repository via **New → Blueprint** on the Render Dashboard (update `COVEL_PUBLIC_REPO` if deploying from a fork).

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

## Standalone Headless CLI & Model Configuration

Install the frontend-free `covel` CLI bundle (`covel-cli-<version>.tar.gz`, excluding `web/`, `web-ui/`, `themes/` CSS/fonts, and `desktop/`) on Linux or macOS (`x64` / `arm64`):

```sh
curl -fsSL https://raw.githubusercontent.com/ackness/covel/main/install.sh | bash
```

- Program files install under `${PREFIX:-$HOME/.local}/lib/covel/` (`versions/<version>/`, atomic `current` symlink) with a managed shim at `${PREFIX:-$HOME/.local}/bin/covel`. Saves, models, packs, and synced Agent Skills remain separate in `${COVEL_HOME:-$HOME/.covel}` (and are automatically shared with the Desktop app and local Web server).
- Each install or upgrade automatically syncs the bundled Agent Skills (`create-world`, `create-plugin`) into `${COVEL_HOME:-$HOME/.covel}/.agents/skills/`. Use `covel --home <dir> ...` to inspect config (`covel config`) or manage packs (`covel plugin add ...`) for a mounted Docker volume or portable directory.
- If `node >= 26` is missing on `PATH`, `install.sh` downloads and SHA-256-verifies a private Node 26 runtime under `$PREFIX/lib/covel/node/` without modifying your system Node.
- Installer env overrides: `PREFIX`, `COVEL_VERSION`, `COVEL_RELEASE_BASE_URL`, `COVEL_NODE_VERSION`, `COVEL_NODE_BASE_URL`, and `COVEL_NODE`. Run `bash install.sh --uninstall` to remove the managed program files while preserving `${COVEL_HOME:-$HOME/.covel}`.
- To package a headless CLI archive from source, run `node scripts/pack-cli.ts --out <dir>`.

To connect real models in the private web or desktop app, open **Settings → Models**, pick a provider (OpenAI, Anthropic, Google, OpenRouter, DeepSeek, Qwen, Vercel AI Gateway, Ollama, or any OpenAI-compatible endpoint), and enter your API key. Keys entered in the UI are saved in a restricted sidecar file beside `models.json` rather than inside `models.json`. In headless CLI setups, edit `~/.covel/models.json` (setting `"key"` to an environment variable name such as `OPENAI_API_KEY`) and validate with `covel models check`.

See [CLI, Models & Saves](reference/cli-and-models.md) for the full `covel` command tree (`play`, `new`, `screen`, `view`, `inspect`, `call`, `say`, `pick`, `resume`, `steps`, `games`, `models`, `plugin`, `init`, `skills`, `config`, `pack`) and NDJSON `--stdio` protocol.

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
| `--allow-model <url\|default\|custom\|relay>` / `COVEL_PUBLIC_MODEL_ORIGINS` | Public | unset (demo only) | Visitor model options (repeatable flag or comma-separated environment variable) |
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

- External plugins require explicit consent (`covel pack trust <id>` or **Settings → Permissions**) and execute in a QuickJS sandbox with no Node, filesystem, or network APIs.
- External and custom themes are pure CSS/JSON (never scripts) and are guarded by a 4-layer Safe Mode (`?safe=1`, 5× `Escape`, 15-second trial, and DOM visibility sentinel).
- For public internet deployments, combine `--public` with OS/container isolation and a reverse proxy.
