# Later

One line each. Work out how to express it with the three concepts before starting.

## Next stage: clients & conscious deferrals
- Future native clients (mobile/desktop native UIs or chat bots) over the existing HTTP JSON + SSE contract boundary, without touching the kernel or plugins
- Chapter-novel export plugin turning a finished save branch into formatted prose/chapters without changing core save formats
- Native Go or Rust kernel implementation if long-running benchmark evidence justifies replacing the Node 26 runtime while keeping the JSON contract boundary intact

## Several players in one game
- Keep one authoritative, append-only `Step` log. The host binds each seat to an `actor` for calls and a `viewer` for its own projection through `view@1/show(null)`.
- A director plugin uses `main@1` and game contracts to route different roles, phases and agent flows. It checks which actions each seat may take and presents that seat's panels and focus.
- Before sharing private information, authenticate seats and enforce `audience` visibility across history, live events, model context and assets. Authorize reads and writes, and redact exports per recipient. View projection alone provides no privacy.
- For simultaneous moves, let the plugin validate `{ phaseId, revision, action }` against its own state inside the queued write. Keep the kernel's global `seen` check strict whenever supplied.

## To do later
- Login and administration of servers with several users (one password and public visitor isolation are there)
- Video or other long-running generated media providers beyond `image@1` and `speech@1` (reusing `assets@1` two-phase reservation; `card.media` and `<MediaView />` already render `video`/`audio`/`web` blocks generically)
- Changing the language of a story halfway (the reading language can change at any time; changing the story language loses the cache)
- Installing and merging community language packs from multiple sources (the kernel can already load extra language folders)
- Scheduled real-time background timers for proactive characters (turn-driven `official.narrator-cast`, optional `official.actors`, and bounded `official.narrator-spectator` auto-advance are there)
- Offline sync between devices
- Switching storage backends while playing
- Pruning or naming branches in a save (add a pure metadata/compaction contract over the append-only step tree without mutating active steps; single-file export/restore and Fork as New Save already isolate clean lines)
- Converting saves and plugin state between major versions (around the first public release)
- Plugins in other languages: a separate process speaking the same JSON contract boundary, validated by the contract tests
- Third-party OAuth / custom model provider source plugins (such as OpenAI Codex OAuth; until an out-of-sandbox host plugin boundary exists, connect via a local OpenAI-compatible gateway like Magpie or cc-switch)
- Additional model abilities (`embed` vectors and optional `attachments: assetId[]` multimodal vision input on `model@1/text` reading `assets@1` inside `official.models`) if playtesting proves they beat text input and keyword search (`decision@1` and `transcribe@1` are already shipped)
- Optional structured RPG tables (`table@1` plugin emitting `view@1` cards and `form` blocks) if a world outgrows typed `official.sheet` values and `official.journal` blocks
- Client-side notification history and single-task replay (layer on top of existing SSE `failed`/`step` notices and idempotent `request` IDs rather than adding a kernel job queue or fourth concept)
- Offline SillyTavern character-card / worldbook converter (`cli/pack.ts import` turning foreign JSON/PNG cards into a validated pure-data world pack)
- Electron per-URL system proxy broker (`session.resolveProxy(url)` via local IPC rather than one global env var) and SOCKS5 proxy transport (HTTP/HTTPS proxy with NO_PROXY and secret scrubbing is already shipped)
- One-click in-app catalog browsing from `plugins.covel.cc` / `worlds.covel.cc` (browse links, ZIP/GitHub installs, and paginated `/v1/catalog` `items[]` + `nextCursor` / static `catalog.json` URL installation are already shipped)
- Depth-2 Act episode rollups, passive in-narrator recall, SQLite FTS5 derived search index, 1-hop relation graph expansion, and active model history-drilldown tools only if long-save playtesting proves immutable Depth-1 episodes + `history@1` player search fall short

## To measure
- Cache hit rates of the different providers and relays across long runs
- After a won fight a narrator sometimes brings more enemies at once (seen in several games with swe-2-flash); since health lasts, this now costs something
- Whether the notes of the journal help: a judge writes one in two of three passages, though told that most need none
- The speed of QuickJS under heavier external plugins

## Not going to do
- Stages, dependency graphs, general hooks, rewriting other plugins' calls, general background jobs
- Code scanning, reputation scores, many levels of rights
- Teams, billing, live collaborative editing
- One bot library for all platforms

## References
- [Pi](https://github.com/earendil-works/pi): a tree of JSONL records; content for the model and for the program kept apart
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): interface, provider and user kept apart; everything the model saw is recorded
- Minecraft: content packs separate from code, layered on top of each other; VS Code: read the manifest before loading code
- Anthropic engineering: [Managed Agents](https://www.anthropic.com/research/managed-agents) (stable interfaces, replaceable implementations), [long-running harnesses](https://www.anthropic.com/research/harness-design-long-running-apps) (every part is an assumption that will expire), [agent memory](https://www.anthropic.com/research/components-of-agent-memory), [containment](https://www.anthropic.com/research/how-we-contain-claude)
