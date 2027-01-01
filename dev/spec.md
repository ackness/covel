# Covel interface specification

Once code exists, the types in the code are what counts; this file only explains them.

Not there yet: per-user accounts/login, `ctx.cache`, `ctx.files`.

## 1. Contracts

```ts
export const combat = defineContract("combat@1", {
  methods: {
    attack: { input: ..., output: ..., effect: "write", callers: ["plugin", "player"] },
    odds:   { input: ..., output: ..., effect: "read" },   // by default only plugins may call it
  },
});
```

- `callers` include `plugin`, `player`, `model`, and `kernel` for what only the kernel calls. Methods for the model become tools of the bookkeeper automatically. Plugins offer player actions through `choices` and `form` blocks in `view@1` only.
- `scope`: gameplay plugins can use a contract by default. `storage@1`, `auth@1` and the like are `host` and invisible to them.
- The standard for the outside is a JSON Schema generated from the contract; the TypeScript types are only a convenience. The standard contains nothing that exists in one language only (functions, classes, date objects).
- Names: the contract `combat@1`, its methods `combat@1/attack`. This also holds for a contract only one plugin uses.
- **Before the first public release every contract is `@1`**: change it in place together with everything that uses it; there is no `@2`.

The kernel only uses these contracts:

| Contract | Provided by | Content |
| --- | --- | --- |
| `kernel@1` | the kernel | for players: `goto`, `undo`, `change` (`on`, `off`, `add`, `set`). For plugins: `additions`, `handoff`, `tools`, `useTool` |
| `main@1` | narrator, combat, games | `respond` answers the player; `takeOver` accepts the baton and only the kernel calls it |
| `view@1` | any plugin | state → what is always visible (`status`, `panel`, `focus`, `ideas`, `scene`); read only |
| `debug@1` | a debug plugin | `record` gets every call after it ended |
| `storage@1` | a storage plugin | `append` (atomically checks generation and expected `seq`), `head` (returns `{ generation, length }` or `null`), `read` (returns `{ generation, steps }`), `list`, `rename`, `remove`, and optional atomic `restore` (required by `kernel.restore()` before writing). Media blobs live separately under `assets@1` |

## 2. Plugins

```ts
export default definePlugin({
  id: "official.combat",
  uses: { model, health: every(health) },   // one provider, or all of them: a list that may be empty
  state: { hp: ..., foe: ..., talk: appendOnly(...) },   // only this plugin can write it
  settings: z.object({ ... }),   // optional; checked at creation, parsed with defaults into ctx.settings
})
  .provide(combat, { ... })
  .provide(view, { ... });
```

- Every method is `(input, ctx) => Promise<Output>` with JSON on both sides. Failures use `fail(code, message, { retryable })`.
- `ctx` exposes `use`, `state` (`get`, `len`, `slice`, `entry`, `set`, `append`, `put`, `del`), `caller`, `actor`, `viewer`, `step` (`{ seq, depth, retry? }`), `show`, `preview`, `emit`, `language`, `t`, `id`, `settings`, `signal`, `random`.
- `ctx.caller` names the immediate caller. Read-only `ctx.actor` identifies the initiating player across nested calls and handoffs, including a saved `waiting` step resumed after restore or undo. Autonomous steps can have no actor. Only a view and its nested reads get `ctx.viewer`. QuickJS receives the same read-only identities.
- Built-in host plugins (`scope: "host"`, 9 total) live outside worlds and are wired by the program: `official.storage-sqlite`, `official.storage-postgres`, `official.storage-memory`, `official.models` (`model@1`, `decision@1`), `official.model-demo` (offline demo fallback), `official.media-models` (`speech@1`, `transcribe@1`, `image@1`), `official.assets` (`assets@1`), `official.world-author`, and `official.debug-jsonl` (`debug@1`).
- Settings are stored as the world gave them; at creation the kernel refuses settings for absent or undeclared plugins, and hands each plugin its parsed settings (or `{}`). Fields marked `.meta({ player: true })` may be updated during play through `kernel@1/change` (`set: { plugin: { field: value } }`); everything else in settings stays fixed.
- `every(contract)` gives the providers in the order in which the game lists its plugins. Calls inside a step may run in parallel, but a plugin that reads, calls and then writes the same state must do it one after the other.
- **Use** a plugin: switch it on. **Extend** it: use its contract, or provide a contract it collects. **Modify** it: copy it, give it a new id, provide the same contract.
- **Texts** live in `texts/<language tag>/`; code contains no sentences for people. Four languages are bundled across the UI, plugins, and themes (`en`, `zh`, `ja`, `ru`). A `.json` file holds short texts, a `.md` file is one long text whose key is the file name, which suits prompts. English must be complete, other languages may have gaps and fall back: `zh-TW` → `zh-Hant` → `zh` → `en`. The format is ICU MessageFormat, so plurals and numbers follow each language's own rules.
- Text for players is `{ key, values }`, never translated in advance; a plain string is only for the story itself and for names. Do not build sentences from pieces. Text for the model uses `ctx.t(key, values)`.
- Prompts are written in English first and name the language to answer in; translations stand next to them like any other text. For a tool description the key is the method, `combat@1/start`, and for a parameter `combat@1/start.enemy`. Their English is in the contract.
- A world gives its title and summary per language in `world.json`, and longer content in files: `{ "file": { "en": "en.md", "zh": "zh.md" } }`. `{ "image": "name.webp" }` stands for a picture, also inside a `.json` file.
- **Ids** that a model or a person gets to see are a word and four characters, `quest-k3f9`, from `ctx.id("quest")`; never a UUID, which costs tokens in every request. The request ids of clients are the exception: they never reach a model and must not collide, so they should be long.
- Later: a world replaces a plugin's texts, prompts and images with files of the same path, never its code.
- A pack is a folder under `worlds/`, `themes/`, `plugins/` or `~/.covel/packs/` (`--packs`). A folder can contain any combination of `world.json`, `theme.json` with `theme.css`, and `plugin.json` with `index.ts`. A world or theme takes its id from the folder. Duplicate ids are refused, with built-ins taking precedence.
- A game plugin has a manifest such as `{ "id": "ann.weather", "title": { "en": "Weather" }, "summary": { "en": "Forecast for the port." } }`. Its default export must be a game plugin with that id. It imports `#kernel`, `#contracts/<name>`, `zod` and relative modules in its folder. Keep private contracts there too. The program chooses its host plugins separately.
- A `world.json` with `"extends": "mistport"` adds to that world. It supplies a title, an optional summary, additional `plugins` and lists in `settings`. Mark a list with `.meta({ grows: true })` to allow additions. `loadExtension(folder, language)` returns the input for `kernel@1/change`. `loadWorld(folder, language, extensionFolders)` puts the same additions in `NewGame.with` in order.

## 3. Messages

There are only two kinds: a **call** asks for something, a **change** says state is different. A finished step carries both.

```ts
type Result = { ok: true; value: Json }
            | { ok: false; error: { code: string; message: string; retryable: boolean } };

type Step = {
  v: 1; seq: number; parent: number | null;     // seq always grows; parent is the step this one continues from
  time: string;
  call: { name: string; input: Json; from: { type: "player" | "kernel"; id: string }; request?: string };
  result: Json;
  changes: ({ plugin: string; key: string } & (
    | { op: "set" | "append"; value: Json }
    | { op: "put"; entry: string; value: Json }
    | { op: "del"; entry: string; value: null }
  ))[];
  shows: { plugin: string; block: Block }[];
};
```

- `ctx.show(block)` puts something into the story and the save; `ctx.preview(text)` is only for watching it being written.
- Creating or restoring a log assigns a fresh storage generation, even for an identical backup under the same ID. It stays outside exported steps. Stores read a missing generation as `null` and compare it exactly on append. Opening a cached game checks its head without replaying the log. Another writer’s append refreshes the same handle when idle. Removal or replacement retires the handle and stops its pending work.
- `NewGame.origin` is optional JSON, stored as the input of `kernel@1/create` and returned by `storage@1/list` as `origin` (default `null`). The program records `{ world, extensions }` by id. The first step holds the combined settings and plugin list.
- The host supplies actor and viewer IDs (1–64 ASCII letters, digits, underscores, dots or hyphens). Both default to `"local"`. The HTTP server keeps these defaults.
- `game.call(name, input, request?, seen?, actor?)` records the actor in `Step.call.from.id` for player steps. A repeat of the same stored call by the same actor and request ID returns its result even after restart. A step that changed and showed nothing can run again. New calls with `seen` must match the global head.
- `game.stop(request?, actor?)` cancels a named request only for that actor, even while queued. With no arguments the host stops the running step.
- `game.views(viewer?)` projects read-only views for one reader via `view@1/show(null)`. The shared log, events and saves remain unfiltered.
- `game.methods()` returns pure-data descriptors (`{ name, plugin, effect, description?, input, output, conflict? }`) for every currently reachable `player`-callable method across `kernel@1`, active game/host plugins, and sandboxed QuickJS plugins—sharing kernel routing rules (current `main@1` holder only, unimplemented optional methods omitted, multi-provider conflicts flagged explicitly, JSON Schema generated via Zod `toJSONSchema`).
- Kernel error codes: `invalid_input`, `not_found`, `not_allowed`, `conflict`, `unavailable`, `expired` (the caller saw an older step), `cancelled` (the player stopped it), `internal`. Program and HTTP boundaries add specific codes such as `invalid_save`, `v1_save`, `rate_limited`, and `save_too_large`. The message is for developers; clients translate the code.
- Calls between plugins only go to the debug record. Everything the model has seen must be in the log.
- Unknown content is skipped if it is marked as ignorable; otherwise the game does not open and says what is missing.

## 4. Clients

Covel ships two complete first-class clients over the same kernel boundary: the Web server (`web/server.ts` + `web-ui/`) and the standalone headless `covel` CLI (`bin/covel`, `cli/covel.ts`, `cli/session.ts`—packaged via `scripts/pack-cli.ts` without `web/`, `web-ui/`, `themes/` CSS/fonts, or `desktop/`, using a generated metadata-only `cli/themes-meta.json` for `checkPack` validation and installable via `install.sh`).

### Standalone CLI (`covel`)

- **Interactive REPL** (`covel` / `covel play`) & **unified terminal layer** (`cli/terminal.ts`): renders `view@1` blocks with consistent `focus -> ideas -> scene -> panel` choice numbering, strips split VT/OSC/CSI/C0/C1/BiDi control sequences, supports declarative pure-data display packs (`--display <id|path>`, `display.json`) plus `--safe` fallback, and adds universal `/inspect` and `/call` (JSON or schema-typed `key=value`) alongside high-frequency slash shortcuts.
- **One-shot commands (`--json`)**: `covel new`, `screen`, `view`, `inspect`, `call`, `say`, `pick`, `resume`, `steps`, `games`, `plugin` (`list`/`search`/`add`/`trust`/`revoke`/`update`/`remove`/`sources` supporting official shorthands and `owner/repo/name[@ref]`), `init` (`world`/`plugin` scaffolding with bundled standard `.agents/skills/`), `skills` (`list`/`sync`/`path`, auto-synced by `install.sh` into `${COVEL_HOME}/.agents/skills/`), `config`, `models`, `pack` (global flags including `--home <dir>` accepted before or after subcommands). Read-only commands (`screen`, `view`, `inspect`, `steps`, `config`) never auto-resume; machine commands never implicitly create a save on an unknown `--game` ID.
- **Persistent NDJSON v1 (`covel play --stdio`, `cli/stdio.ts`)**: line-delimited JSON requests (`screen`, `view`, `inspect`, `call`, `resume`, `steps`, out-of-band `stop`) on `stdin`, streaming `generating_story`, `preview`, `settling`, `discard`, `step`, `screen` (on reload), and one terminal `result` (with global head `seen`, optional `views`, and separate `handoffError`) per request on `stdout` so external TUI clients and agents can render Covel's standardized JSON without touching secrets or raw internal state; diagnostics write to `stderr` only.

### Web server (`web/server.ts` + `web-ui/`)

Only two things; `web/server.ts` offers them to the page in `web-ui/`:

- **Call**: `POST /games/:id/call` with name, input, a request id and `seen`, the newest step the page knows: a click on an old screen is refused. `POST /games/:id/stop` ends the step that is running, which leaves nothing.
- **Receive**: `POST /games/:id/events?language=…`, a stream. It is a POST because free Cloudflare tunnels hold back the answer to a GET until it is complete. It starts with the whole screen, also when a page comes back or the player goes back; then come preview pieces, finished steps and failures. `views` comes when the game has nothing left to do: it is the player's turn.

`/start` lists bundled and installed worlds, matching `extensions`, gameplay presets, plugin metadata/schemas, theme summaries, and active saves. A `problem` identifies a missing or untrusted plugin. `POST /games` accepts `{ world, language, extensions?, gameplay?, main?, plugins?, settings? }` with extension ids in application order. Games without a saved world have `world: null`.

Besides these the server offers `/start`, static theme and world assets (`/themes/:id/:file`, `/worlds/:id/:file`), save management (`GET /games/:id/save`, `POST /games/:id/rename`, `POST /games/:id/fork` with `{ step?, mode?: "line" | "all" }` recording `forkedFrom` lineage and cloning referenced assets, `POST /games/:id/remove`, `POST /restore`), media (`GET /assets`, `GET /assets/:id`, `GET /assets/:id/info`, `POST /assets/upload`, `DELETE /assets/:id`, `POST /speech`, `POST /transcribe`, `POST /image`), model settings (`/models`, `/models/test`, `/models/discover`) for private providers or explicitly enabled visitor endpoints, private management (`/network`, `/packs`, `/permissions`, `/debug`, `GET /update` incl. `?notes&language=…`, `POST /update`, `/worlds/author/*`, `/worlds/editor/*`, `/worlds/:id/remove`, `/studio/*`), and unauthenticated `GET /healthz`. By default it listens on `127.0.0.1` (`--host`, `--port`), reads data from `COVEL_HOME` (`~/.covel`), and accepts `COVEL_DATABASE_URL` (`postgres://` or `postgresql://`) when `--games` stays at default. With `COVEL_PASSWORD` everything except `/healthz` requires Basic Auth; without one it answers only under loopback names and refuses cross-site requests. Under `--public`, each visitor gets an isolated in-memory kernel backed by browser IndexedDB saves, with optional `--allow-model` (`COVEL_PUBLIC_MODEL_ORIGINS`) visitor model settings encrypted in browser `localStorage` (`covel:publicModel`) with a non-exportable AES-GCM key in IndexedDB, held strictly in ephemeral server memory while playing (never persisted on disk), and rehydrated automatically across restarts, plus `--trust-proxy` for reverse-proxy headers and an optional dismissible public build notice (`COVEL_BUILD_COMMIT` / `RENDER_GIT_COMMIT`, `COVEL_PUBLIC_REPO`). Private/Desktop update channels respect `COVEL_UPDATE_SOURCE`, `COVEL_UPDATE_URL`, and `COVEL_NO_UPDATE_CHECK`; readiness probes read `COVEL_HEALTH_FILE`. Later: multi-user accounts and signed webhooks with the same content.

The page is a built React 19 + shadcn/ui + Tailwind v4 app (`web-ui/`, sharing pure headless logic from `web/shared/`) served as the sole default UI from `web-ui/dist/` under a strict per-request nonce CSP. A plain text block is story, a text with a key is a message of the game, and they look different. Six dual-mode (`dark`/`light`) pure-data structural Theme Packs live under `themes/<id>/` (`default`, `nocturne`, `ink-mist`, `lantern-chronicle`, `midnight-dossier`, `breeze-stage`), each with `theme.json` (including optional declarative `settings` mapped to `--theme-*` / `data-theme-*`) and unlayered `theme.css` loaded after Tailwind `@layer utilities`, alongside Global / This World / This Save scoped overrides, pure-JSON custom theme import/export, and 4-layer zero-code Safe Mode (`?safe=1`, 5× `Escape`, 15s external trial, 300ms DOM visibility sentinel). A world may bind a theme, optional `themeSettings`, and `style.css`. Every visible UI container carries semantic `data-slot`, and plugin blocks carry `data-plugin` so themes and worlds can restyle views without per-plugin frontend code while leaving unknown plugins visible.

Both use the language of the reader, not of the game.

`choices.layout` is optional. Only `options[]` determines numbering and supplies each `call` and `input`. Removing the layout, localized option descriptions and images must leave every action playable. The CLI keeps option order and Safe Mode uses plain buttons.

- `grid` accepts an optional `columns` count from 2 to 4. `hand` scrolls horizontally. Both can show `description` and `image` (world image or asset ID).
- `spatial` takes 1–40 `nodes` with percentage `x` and `y` in 0–100, a localized `label`, optional `current` and optional zero-based `option`. Up to 80 optional `edges` pair distinct node indices. The host draws the lines and puts unmapped options below the map.

Blocks: `text`, `choices` (options may set optional display hint `repeat: true` to mark a plugin-declared auto-advance action without client plugin-ID hardcoding), `card` (with optional `image`, optional `media: { kind: "image" | "audio" | "video" | "web", src, alt?, title? }` rejecting non-`http(s):` URLs for `web` and rewriting non-web asset IDs on fork, a text and rows that may show how full they are), `form` (one-shot interactive form with `call`, `submit`, optional `title`, `input`, `nest`, `inline`, `budget`/`costs`, and `1..40` `number`/`select`/`text` fields—allowed only in `view@1`, never targeting `kernel@1/*`, and rejecting prototype keys), and `sound` (with an `asset` and `loop`: `true` to loop, `false` to play once; ignored by clients without sound). `view@1` has `status`, `panel`, `focus`, `ideas` and `scene`: live state, what stays (docked or undocked floating panel in web), what the player must deal with first, what they could say, and the stage (the first card is where we are with its image as the backdrop; further cards are the people present with their images as portraits). The kernel leaves ideas out while something has the focus; clients without a stage ignore `scene`. Later: own page.

| Purpose | Web page | Chat platform |
| --- | --- | --- |
| story | main column | ordinary message |
| panel | side panel | from a menu |
| status | status bar | end of the message |
| scene | background and portraits | image, or ignored |
| focus | takes over the main area | current message with buttons |

- Platforms without buttons list numbers with a menu version (such as 8-1), so that an answer to an old menu does not hit the wrong target.
- An own page is only for special gameplay: an isolated iframe without network. It can do what a client can (call and receive), limited to its own contracts, and must come with a text description.

## 5. Sandbox

External game plugins list the contract names they call in `plugin.json` under `uses`. Consent covers that list and a single digest of modules and texts (1 MB combined). The loader validates messages from those bytes and checks the list against the sandbox description. Built-in contracts always use the program's definitions. The host checks a bounded JSON Schema subset. The VM applies full Zod checks, including settings refinements, before committing settings and at method call time.

Each restricted child receives modules and texts once per digest. Each call starts from a clean QuickJS snapshot. Only JSON and declared operations cross the boundary. The host limits `kernel@1` to `handoff` to the calling plugin or back. The guest has no Node APIs, files or network. An unfinished call must have a pending request or reply. Stopping discards its VM without running guest code. A lost child fails its calls with retryable `unavailable`.
Each call gets 1 s of uninterrupted computation, 10 s of computation in total and 10 minutes including host waits. Limits are 16 MB of linear memory per snapshot, 64 MB per VM, 1 MB per message, 24 levels of JSON, 256 requests (32 outstanding) and 16 concurrent VMs. A child above 220 MB of resident memory retires when idle. Translation rejects messages above 20,000 characters and results estimated above 1,000,000. Errors of a guest keep a known code or become `internal`, with at most 500 characters. Handing over five times in a row stops the game's turn. These limits do not cap total process memory or the cost of approved contracts.
