# CLI, Models & Saves

Reference for terminal play (`cli/play.ts`), pack tooling (`cli/pack.ts`), `models.json` configuration (`decision@1` and Vercel AI Gateway included), append-only step-tree saves, and the Web HTTP/SSE surface.

## `cli/play.ts` flags & slash commands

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
| `/quit` | Exit CLI session. |
| `/undo` | Undo the last step (`kernel@1/undo`). |
| `/retry` | Retry the last failed call or resume a paused turn. |
| `/fork [step]` | Clone the current branch (or from `step`) into a new independent save. |
| `/add <text>` | Ask `official.author` to propose a live addition (`propose@1/propose`). |
| `/set <plugin> <field> <value>` | Change a `.meta({ player: true })` setting (JSON-parsed if valid). |
| `/roll <expr> [label]` (or `/r`) | Stateless dice roll (`check@1/roll`), does not alter saves or undo history. |
| `/time` | Read current clock (`time@1/now`). |
| `/search [query]` | Show episode TOC or search full story history (`history@1/search`). |
| `/expand <from> [until]` | Print original turn slices (`history@1/expand`, 1-based). |
| `/form <n> [args]` | Submit the nth visible `type: "form"` block. |
| `/auto [count]` | Auto-advance `1..20` turns (default `3`) under `official.narrator-spectator`. |

## `cli/pack.ts` subcommands

| Command | Purpose |
| --- | --- |
| `list` | List discovered packs without running any code. |
| `check <folder>` | Validate manifests, schemas, references, images, and run a demo opening + turn. |
| `trust <id>` | Inspect `uses` + digest and grant consent in `trusted.json`. |
| `install <source>` | Install from ZIP, `owner/repo[@ref]`, or trusted catalog URL (`--id`, `--entry`, `--subpath`). |
| `update <slug>` / `remove <slug>` | Update (or `--zip <file>`) or remove an installed pack and revoke consent. |
| `sources [add\|remove <s>]` | List or manage trusted GitHub/catalog origins (`sources.json`). |
| `create [prompt]` | Generate a pure-data world pack by talking and/or from `--book <file>` (EPUB/TXT/Markdown, 20 MiB max, `--chapters 1–60`, `--id`, `--gameplay`, `--language`, `--models`). See [Packs](../packs.md#creating-revising-translating-by-talking-or-from-a-book). |
| `revise <id> <request>` | Revise an existing pure-data world pack atomically. |
| `translate <id> <lang>` | Translate an existing pure-data world pack with structure parity checks. |

## Model configuration & `decision@1`

Configure providers in **Settings → Models** (recommended—keys save into a restricted sidecar file beside `models.json`) or directly in `~/.covel/models.json`. To pull a key from the environment instead, set `"key"` to the env var name (e.g. `"DEEPSEEK_API_KEY"` or `"OPENAI_API_KEY"`).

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
- **Fork as New Save** (`POST /games/:id/fork` with `{ step?, mode?: "line" | "all" }`, or CLI `/fork [step]`) creates an independent save recording `forkedFrom: { game, step }` in step 0's origin and cloning referenced `assets@1` blobs so deleting or editing either save never affects the other.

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
