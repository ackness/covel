# CLI, Models & Saves

Reference for the standalone headless **`covel` CLI** (interactive REPL, stateless one-shot commands, NDJSON `--stdio` protocol, and universal plugin interaction), pack tooling (`covel pack`), `models.json` configuration (`decision@1` and Vercel AI Gateway included), append-only step-tree saves, and the Web HTTP/SSE surface.

## Standalone headless CLI installation

The `covel` CLI is a first-class, **frontend-free** host for the Covel kernel, all 36 official plugins, bundled worlds, QuickJS external-plugin sandbox, SQLite/PostgreSQL saves, and model clients—it ships no `web/`, `web-ui/`, `themes/` CSS/fonts, or desktop shell.

Install on Linux or macOS (`x64` / `arm64`):

```sh
curl -fsSL https://raw.githubusercontent.com/ackness/covel/main/install.sh | bash
```

- **Install layout**: program files live under `${PREFIX:-$HOME/.local}/lib/covel/` (`versions/<version>/`, atomic `current` symlink) with a managed shim at `${PREFIX:-$HOME/.local}/bin/covel`. User saves, models, packs, and auto-synced Agent Skills stay separate in `${COVEL_HOME:-$HOME/.covel}`—shared directly with Desktop and local Web builds (pass `--home <dir>` to target a Docker mount or isolated profile).
- **Zero-friction Node 26 bootstrap**: if `node >= 26` is already on `PATH`, the installer reuses it; otherwise it downloads and SHA-256-verifies a private Node 26 runtime under `$PREFIX/lib/covel/node/` without modifying your system Node.
- **Auto-updated Agent Skills**: `install.sh` automatically syncs Covel's standard Agent Skills (`create-world`, `create-plugin`) into `${COVEL_HOME:-$HOME/.covel}/.agents/skills/` on every install and upgrade. Run `covel skills sync [dir]` anytime to update skills in a project folder.
- **Pin, upgrade, or uninstall**: set `COVEL_VERSION=0.1.0-rc1` (or re-run `install.sh` to upgrade). Run `bash install.sh --uninstall` to remove the managed binary and library directory while keeping `${COVEL_HOME:-$HOME/.covel}` intact.
- **From a source checkout**: add `export PATH="$PWD/bin:$PATH"` (or run `node cli/covel.ts ...`; direct `node cli/play.ts` and `node cli/pack.ts` invocations continue to work).

## `covel` command tree

```text
covel                              # Start interactive REPL (same as covel play)
covel play [options]               # Interactive terminal REPL
covel play --stdio [options]       # Persistent NDJSON v1 stdin/stdout protocol
covel new [options]                # Create a new game and run its opening
covel screen --game <id>           # Read complete player-visible screen snapshot (read-only)
covel view --game <id>             # Inspect current views (read-only, never auto-resumes)
covel inspect [method] --game <id> # Discover all player-callable contract methods & schemas
covel call <method> [json|-|k=v]   # Invoke any player-callable contract method
covel say <text> --game <id>       # Shortcut for: covel call main@1/respond '{"text":...}'
covel pick <n> --game <id>         # Pick the N-th (1-based) choice currently shown in views
covel resume --game <id>           # Explicitly resume a pending or failed handoff
covel steps --game <id>            # Inspect committed steps (read-only, --tail <n>, --all)
covel games <list|save|restore|fork|rename|remove>
covel plugin <list|search|add|trust|revoke|update|remove|sources>
covel init <world|plugin> [dir]    # Scaffold starter world/plugin pack with bundled Agent Skills
covel skills <list|sync|path> [dir]# Inspect or sync .agents/skills/ for AI coding agents
covel config                       # Inspect active paths, home dir, models, sources, packs & skills
covel models [list|check]          # Inspect or validate models.json without opening the Web UI
covel pack <subcommand>            # Manage, validate, trust, or author packs
```

Global options shared across commands (may be placed before or after the subcommand): `--home <dir>`, `--games <path|url>`, `--packs <folder>`, `--models <file>`, `--debug <file>`, `--game <id>`, `--language <tag>`, `--display <id|path>`, `--safe`, `--demo`, `--with-views`, `--json`, `--version` (`-v`), `--help` (`-h`).

Environment defaults (CLI flags always take precedence): `COVEL_HOME`, `COVEL_GAMES`, `COVEL_MODELS`, `COVEL_PACKS`, `COVEL_DEBUG`, `COVEL_GAME`, `COVEL_LANGUAGE`, `COVEL_DISPLAY`, `COVEL_SAFE`.

## How the CLI interacts with every plugin

Covel keeps its three-concept architecture (`plugin` · `contract` · `step`) intact—the CLI never maintains a hardcoded command map per plugin. Instead, **every official plugin and every trusted external QuickJS plugin** works through two complementary paths:

1. **Declarative views (`view@1` → `text`, `card`, `choices`, `form`, `sound`)** — *what plugins invite the player to do now*:
   - `choices` carry `{ label, description, call, input, repeat }` and optional `layout` (`grid`, `hand`, or `spatial` map nodes/edges). Pick by number in the REPL, via `covel pick <n>`, or by calling `{ call, input }` directly in `--stdio`. Choice numbers are only valid for the **current** view—retrying `covel pick 1` with the same `--request` ID after the view changes re-resolves `1` against the new choices and can return `conflict`. Retryable clients should store and resend the original `call` and `input` via `covel call` or `--stdio` `op: "call"` with the same request ID.
   - `form` blocks carry typed `number`/`select`/`text` fields, optional `budget`/`costs`, `nest`, and target `call`. Submit in the REPL with `/form <n> [auto | key=val ...]` or directly via `covel call`.
   - `card` rows render percentages for `share`, summarize `media` references without launching external apps, and `sound`/`scene` blocks remain visible in structured views (`covel view --json`) and terminal summaries.
2. **Universal contract discovery & invocation (`game.methods()` → `inspect` / `call`)** — *everything plugins permit the player to do*:
   - `covel inspect --game <id>` (or `/inspect` in the REPL) queries `game.methods()`, which shares the kernel's real routing rules: it enumerates builtin (`kernel@1`) and active game/host/sandbox plugin contracts whose `callers` include `"player"`, reflects the current `main@1` baton holder, omits unimplemented optional methods, flags multi-provider conflicts explicitly, and emits JSON Schema for both `input` and `output`.
   - `covel call <contract@1/method> [json|-|key=value...] --game <id>` (or `/call` in the REPL) invokes any discovered method through `game.call()`, forwarding optional `--request`, `--seen`, `--actor`, `--with-views`, and `--viewer`. Pass `-` to read JSON input from stdin, pass schema-typed `key=value` pairs (e.g. `covel call check@1/roll dice=2d6 label=scout`), or omit arguments to use the method schema default (`{}` for object schemas without required fields, otherwise `null`).

```sh
# Discover every player-callable method in a game (including external QuickJS plugins)
covel inspect --game smoke --json
covel inspect check@1/roll --game smoke --json

# Call any method directly without hardcoded CLI glue (JSON or schema-typed key=value / nested a.b=value)
covel call check@1/roll dice=2d6 label=scout --game smoke --json
covel call character@1/allocate scores.might=12 scores.mind=10 --game rpg --json
covel call time@1/now --game smoke --json
covel call watch@1/list --game smoke --json   # omits input: auto-defaults to {} from schema
covel screen --game smoke --tail 5 --section views
covel say "Examine the pier" --game smoke --with-views --json
```

## Pluggable terminal display (`display.json`), Safe Mode & external TUI clients

Covel treats standardized JSON as the terminal's "DOM" while keeping the core CLI minimal and secure:

- **Declarative CLI display packs (`--display <id|path>`, `display.json`)**: pure data (zero scripts), discovered automatically inside worlds, plugins, or `--packs` (`covel pack list` lists `display` entries). Rules match `plugin`, `place`, `type`, and `layout` (`grid`/`hand`/`spatial`) to customize `density` (`compact`/`normal`/`expanded`), `border` (`none`/`line`/`box`), `numberStyle` (`dot`/`bracket`/`paren`), `currentMarker`, `mapStyle` (`inline`/`list`/`graph`), `showShareBar`, `collapseChars`, `hideMedia`, and `hideSound`. Display rules can **never** alter `call`, `input`, choice numbering, or hide interactive controls; invalid packs fall back cleanly to the built-in baseline renderer.
- **Safe Mode (`--safe` / `COVEL_SAFE=1`) & terminal sanitization**: `--safe` disables display packs and third-party host provider plugins before startup. All human-readable output (including split streaming preview chunks) strips VT/OSC/CSI escapes, C0/C1 controls, and BiDi override characters to prevent terminal injection.
- **External TUI / mini-browser clients**: build any custom full-screen TUI (Node/Ink, Go/Bubble Tea, Rust/Ratatui, Python/Textual) as a standalone client that spawns `covel play --stdio --game <id>` and renders the NDJSON v1 stream directly.

## Stateless one-shot commands vs. NDJSON v1 `--stdio`

- **One-shot commands (`--json`)**: ideal for shell scripts, CI checks, and quick kernel probes—each invocation opens the SQLite/PostgreSQL save, runs one operation, closes cleanly, and prints JSON. Read-only commands (`screen`, `view`, `inspect`, `steps`) never auto-call `resume()`, and machine commands never silently create a new save on a typoed `--game` ID.
- **Persistent NDJSON v1 (`covel play --stdio`)**: ideal for external terminal renderers, long 100-turn playtests, AI agents, streaming output, and QuickJS-heavy sessions—keeps one warm `Program` and `Game` alive over `stdin`/`stdout` with zero prompt-regex scraping or socket proxies.

Send one JSON object per line on `stdin`:

```json
{"id":"s1","op":"screen","v":1,"tail":20}
{"id":"1","op":"view"}
{"id":"2","op":"inspect","name":"check@1/roll"}
{"id":"3","op":"call","name":"main@1/respond","input":{"text":"Open the heavy door"},"seen":12,"request":"turn-13","withViews":true}
{"id":"4","op":"resume","withViews":true}
{"id":"5","op":"steps","tail":5}
{"id":"6","op":"stop","request":"turn-13"}
```

Responses stream one JSON object per line on `stdout` (`stderr` carries diagnostics only):

```json
{"id":"3","type":"generating_story"}
{"id":"3","type":"preview","text":"Behind the iron hinges..."}
{"id":"3","type":"settling"}
{"id":"3","type":"step","seq":13,"parent":12,"said":"Open the heavy door","shows":[{"plugin":"official.narrator","block":{"type":"text","text":"..."}}]}
{"id":"3","type":"result","ok":true,"value":null,"seen":13}
```

- `op: "screen"` returns a strictly player-visible snapshot (`v: 1`, `game`, `world`, `language`, global head `seen`, recent story-line `steps` with `said`/`shows` only—never raw `settings` or internal state—plus `views`, `methods`, `canUndo`, `canChange`, `hasModel`, `phase`).
- Streaming lifecycle events mirror Web SSE: `generating_story`, `preview`, `settling`, `discard` (on aborted/unchanged steps), `step`, `screen` (on external `reloaded`), and exactly one terminal `type: "result"` per request containing `seen` (`game.allSteps().at(-1)?.seq`).
- Normal operations run serially; `op: "stop"` bypasses the queue immediately to cancel an in-flight call (close `stdin` / EOF to exit).
- If a player write succeeds and commits, but a subsequent automatic kernel handoff fails, the terminal `result` preserves `ok: true` and reports the follow-up failure separately in `handoffError` so agents can call `op: "resume"` without replaying an already-committed turn.

## Interactive REPL (`covel play`) flags & slash commands

| Flag | Purpose |
| --- | --- |
| `--world <id\|folder>` | Starting world (default `mistport`). |
| `--with <id\|folder>` | Layer an extension pack at game start (repeatable). |
| `--gameplay <pack>` | Override with a preset from `cli/gameplay.json`. |
| `--plugins <ids>` / `--without <ids>` | Override or subtract plugin IDs (comma-separated or repeatable). |
| `--persona-name <n>` / `--persona <text>` | Set `official.persona` for worlds without `official.character`. |
| `--game <name>` / `--new` | Open a named game (default `"default"`) or create a fresh ID. |
| `--save <file>` / `--restore <file>` | Export a game to a file and exit, or import as a new copy. |
| `--language <tag>` | Reader language and new-game language. |
| `--demo` / `--models <file>` / `--debug <file>` | Use fixed demo answers, override `models.json`, or append private JSONL call trace. |

In-game slash commands:

| Command | Action |
| --- | --- |
| `/help` | Show localized slash command list. |
| `/status`, `/view`, `/screen [tail]` | Print full uncollapsed panels/status, all current views, or a recent screen snapshot. |
| `/inspect [filter]` | List reachable `player`-callable contract methods (or inspect one method's input schema). |
| `/call <contract@1/method> [args]` | Invoke any `player`-callable contract method directly (JSON or `key=value` / `a.b=value`). |
| `/set [plugin key value]` | List player-editable settings (when called with no args) or update one via `kernel@1/change`. |
| `/quit` | Exit CLI session cleanly. |
| `/undo` | Undo the last step (`kernel@1/undo`). |
| `/retry` | Retry the last failed call or resume a paused turn. |
| `/fork [step]` | Clone the current branch (or from `step`) into a new independent save. |
| `/add <text>` | Ask `official.author` to propose a live addition (`propose@1/propose`, requires confirmation). |
| `/set <plugin> <field> <value>` | Change a `.meta({ player: true })` setting (JSON-parsed if valid). |
| `/roll <expr> [label]` (or `/r`) | Stateless dice roll (`check@1/roll`), does not alter saves or undo history. |
| `/time` | Read current clock (`time@1/now`). |
| `/search [query]` | Show episode TOC or search full story history (`history@1/search`). |
| `/expand <from> [until]` | Print original turn slices (`history@1/expand`, 1-based). |
| `/form <n> [args]` | Submit the nth visible `type: "form"` block. |
| `/auto [count]` | Auto-advance `1..20` turns (default `3`) under `official.narrator-spectator`. |

## Plugin management (`covel plugin`), scaffolding (`covel init`), Agent Skills & `covel config`

CLI, Desktop, and local Web share `${COVEL_HOME:-$HOME/.covel}` (`games.db`, `packs/`, `trusted.json`, `installed.json`, `models.json`, `.agents/skills/`). Pass `--home <dir>` to manage a separate Docker data volume, Windows portable `covel-data/`, or test profile without touching `~/.covel/`.

```sh
# Inspect active paths, models, trusted sources, pack counts & Agent Skills sync status
covel config

# Install plugins with npm-style specs (never executes code until explicitly trusted)
covel plugin search atlas
covel plugin add atlas                              # official covel-ai/covel-plugins (plugins/atlas)
covel plugin add covel.openai-codex@v0.1.0          # pinned ref in official repo
covel plugin add covel-ai/covel-plugins/schedules   # owner/repo/plugin shorthand
covel --home ./docker-data plugin add atlas         # install directly into a Docker data mount
covel plugin trust covel.atlas                      # review uses/permissions & SHA-256 digest
covel plugin list
covel plugin revoke covel.atlas
covel plugin remove atlas

# Scaffold starter worlds or QuickJS plugins (auto-includes standard .agents/skills/)
covel init world ./frost-harbor
covel init plugin ./timer --id demo.timer
covel skills list
covel skills sync .                                 # refresh .agents/skills/ to current CLI version
```

## `covel pack` subcommands

| Command | Purpose |
| --- | --- |
| `list` | List discovered packs without executing code. `--json` includes `pack` on bundled children and `missingPlugins` on worlds with available downloads. |
| `check <folder>` | Validate manifests, schemas, references, images, and run a demo opening + turn. |
| `trust <id>` | Inspect `uses` + digest and grant consent in `trusted.json`. |
| `install <source>` | Install from ZIP, `owner/repo[@ref]`, or trusted catalog URL (`--id`, `--entry`, `--subpath`). |
| `fetch-plugin <world> <id>` | Review the GitHub source listed by the world and type `yes` to download a standalone game plugin. Use `--id <slug>` to choose the folder name. Grant consent separately. |
| `update <slug>` / `remove <slug>` | Update (or `--zip <file>`) or remove an installed pack and revoke consent. |
| `sources [add\|remove <s>]` | List or manage trusted GitHub/catalog origins (`sources.json`). |
| `create [prompt]` | Generate a pure-data world pack by talking and/or from `--book <file>` (EPUB/TXT/Markdown, 20 MiB max, `--chapters 1–60`, `--id`, `--gameplay`, `--language`, `--models`). See [Packs](../packs.md#creating-revising-translating-by-talking-or-from-a-book). |
| `revise <id> <request>` | Revise an existing pure-data world pack atomically. |
| `translate <id> <lang>` | Translate an existing pure-data world pack with structure parity checks. |

## Model configuration & `decision@1`

Configure providers in **Settings → Models** (recommended—keys save into a restricted sidecar file beside `models.json`) or directly in `~/.covel/models.json`, then check your setup from the terminal with `covel models check`. To pull a key from the environment instead, set `"key"` to the env var name (e.g. `"DEEPSEEK_API_KEY"` or `"OPENAI_API_KEY"`).

- **Supported provider types**: `"openai"`, `"anthropic"`, `"google"`, `"vercel"` (Vercel AI Gateway, default `https://ai-gateway.vercel.sh/v4/ai`), `"openai-compatible"` (DeepSeek default preset, DashScope/Qwen, OpenRouter, Moonshot, Zhipu, Volcengine, SiliconFlow, xAI, Mistral, Groq, Together, Fireworks, Ollama, LM Studio, llama.cpp, vLLM, LiteLLM, Magpie, and custom gateways), and `"plugin"` (private-mode-only trusted external host provider plugins such as `covel.openai-codex` from `covel-plugins`, storing OAuth credentials in `0600` per-plugin files under `plugin-secrets/`).
- Under **Tasks**, choose a model with a writing style you like for `narrate` and a fast model with tool calling for `judge`. If `suggest` is blank, **Copy judge model** fills it once. You can still change either model independently. Save to apply the assignments.
- Set `compact` separately for history summaries. Unassigned text tasks, including `author` and custom tasks such as `plan`, use `text.default`. The `decision`, `image`, `speech`, and `transcribe` protocol tasks have no default fallback and can each be tested directly in **Settings → Models** or via `POST /models/test` with `kind: "decision" | "image" | "speech" | "transcribe"`.
- **Protocol capabilities**: `"openai"`, `"google"`, and `"vercel"` support all five protocols (`text`, `decision`, `image`, `speech`, `transcribe`); `"openai-compatible"` supports `text`, `image`, `speech`, and `transcribe`; `"anthropic"` supports `text` and `decision`.
- **Decision models (`decision@1/decide`)**: fast structured judgements (`choice`, `score`, `boolean`) over shared `state`. Accepts `"openai"`, `"anthropic"`, `"google"`, `"vercel"`, or a `"plugin"` advertising `decision` (`"openai-compatible"` returns `not_allowed`). `official.model-demo` provides deterministic offline answers.

## Append-only step tree & Fork as New Save

Every committed step stores `{ v: 1, seq, parent, time, call, result, changes, shows }`.

- `seq` always increases; `parent` points to the step this one continues from.
- Repeated `request` IDs return the original result without re-running (even after restarts).
- `goto`, `undo`, alternate replies, and branches create new steps pointing to older parents—nothing is ever deleted except an entire game when requested.
- **Exported save JSON excludes titles & asset binaries**: `covel games save` and `GET /games/:id/save` write only `{ covel: 1, steps }`. Display titles and stored `assets@1` binaries (uploaded or generated portraits, images, and audio) are not embedded; restoring a save JSON into another data directory starts with an empty title and leaves `asset-…` references unresolved unless the original asset files are still present.
- **Fork as New Save** (`POST /games/:id/fork` with `{ step?, mode?: "line" | "all" }`, `covel games fork <id> [--step <n>]`, or REPL `/fork [step]`) creates an independent save recording `forkedFrom: { game, step }` in step 0's origin and cloning referenced `assets@1` blobs so deleting or editing either save never affects the other.

## HTTP & SSE surface (for custom clients)

`web/serve.ts` exposes a small core protocol plus management endpoints (see `dev/spec.md` §4 for full specs):

- **Play & stream** — Send `name`, `input`, `request` and `seen` to `POST /games/:id/call`. Stale clicks return `expired`. A successful response includes the latest `seen`. If it advanced, wait for `views` at that step or later before acting again. Subscribe via `POST /games/:id/events?language=...` (SSE over POST avoids GET buffering on free tunnels).
- `generating_story` signals the start of narration, even before the first `preview` chunk or when the narrator generates a passage without streaming. `settling` signals that the passage is ready and the turn is still being resolved. Both are transient. A reader joining mid-turn gets the current phase in `screen.phase` without receiving a copy of the draft.
- Show committed content on each `step`. On `discard`, clear the current draft and reasoning immediately. Remove the pending player action only if its ID matches `discard.request`. Another turn can start before the next `views` event. Use `views` to update choices and `seen` before accepting input. A late HTTP reply belongs to its own request and must leave newer drafts alone. Readers who join during the same opening share one generation attempt.
- **Stop** — Send JSON `null` to `POST /games/:id/stop` to stop the running step. During recovery, send the replay's request ID as a JSON string (1–128 characters) to cancel that queued or running request without interrupting another turn. Each live game also remembers the most recently stopped ID to reject late delivery. Committed steps stay intact.
- **Discovery & saves**: `GET /start`, `POST /games`, `GET /games/:id/save`, `POST /games/:id/rename`, `POST /games/:id/fork`, `POST /games/:id/remove`, `POST /restore`.
- **Assets & media**: `/worlds/:id/:file`, `/themes/:id/:file`, `/assets`, `/assets/:id`, `/assets/upload`, `POST /speech`, `POST /transcribe`, `POST /image`.
- **Model settings** — `POST /models`, `POST /models/test` and `POST /models/discover` also accept visitor settings when [public models](../deployment.md#visitor-models) are enabled. Discovery takes `type`, `url`, an optional `apiKey` and, where required, `planAuthorized: true`. Visitors cannot query host providers or plugins. Results contain up to 500 IDs, newest first when creation dates are available.
- **Private management**: `/network`, `/packs`, `/permissions`, `/debug`, `GET/POST /update`, `/worlds/author/*`, `/worlds/editor/*`, `/studio/*`, plus unauthenticated `GET /healthz`.
