# Writing Sandboxed Plugins

Use `official.sheet` when a model can judge when a value changes. Write a plugin when a rule must be **exact and deterministic**. In a 45-turn playtest, a model-driven "time passes" tool ran only four times—a day and a half passed in 45 turns. A 25-line plugin advances the clock reliably on every turn.

## Anatomy of a plugin pack

Copy [`templates/plugin/`](../templates/plugin/) into `~/.covel/packs/watch/`. A world and plugin can share one folder:

```sh
cp -R templates/plugin ~/.covel/packs/watch
```

| File | Purpose |
| --- | --- |
| [`world.json`](../templates/plugin/world.json) | Enables `ann.clock` beside `official.narrator` and `official.plot` (`day >= 2` completes a goal). |
| [`plugin.json`](../templates/plugin/plugin.json) | Declares `id` (`ann.clock`), `uses` (`["changes@1"]`), localized `title`, and `summary`. Catalogs also accept optional `version`, `covel`, `license`, `tags`. |
| [`index.ts`](../templates/plugin/index.ts) | Tracks `day` in plugin state, provides `values@1`, `review@1`, and `view@1`, and notifies `changes@1` listeners. |
| `texts/en/texts.json`, `texts/zh/texts.json` | Localized ICU MessageFormat strings with matching placeholders (`{day}`). |

## Core plugin pattern

External plugins may import **only** `#kernel`, `#contracts/*`, `zod`, and relative modules inside their own folder. Here is the minimal clock from [`templates/plugin/index.ts`](../templates/plugin/index.ts):

```ts
import { z } from "zod";
import { definePlugin, every, view } from "#kernel";
import { changes } from "#contracts/changes";
import { review } from "#contracts/review";
import { values } from "#contracts/values";

export default definePlugin({
  id: "ann.clock",
  state: { day: z.int().default(1) },
  uses: { listeners: every(changes) },
})
  .provide(values, {
    values: async (_, ctx) => ({ day: await ctx.state.get("day") }),
  })
  .provide(review, {
    async review({ news }, ctx) {
      if (!news.startsWith("[player]")) return null;
      const before = await ctx.state.get("day");
      const now = before + 1;
      await ctx.state.set("day", now);
      for (const listener of ctx.use.listeners) await listener.changed({ id: "day", before, now });
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const text = { key: "today", values: { day: await ctx.state.get("day") } };
      return [{ place: "panel" as const, block: { type: "text" as const, text } }];
    },
  });
```

Key design rules:

- **Await every call** and write only your own state. Never store mutable game data in module globals—each sandbox call starts from a fresh VM snapshot.
- A custom narrator selected as the game's `main` can call `await ctx.emit("narration", "generating_story")` before generation and `await ctx.emit("narration", "settling")` before review. These signals carry no story text and create no saved step on their own.
- Read-only `ctx.actor` identifies the player who started a call, including through nested calls and handoffs. It defaults to `"local"` for player calls and can be absent on autonomous steps. `ctx.caller` still identifies the immediate caller.
- `ctx.step.retry` is true when the next write repeats a failed call with the same actor, request ID, method and input, or resumes the same failed handoff. This hint is local to the open game. Cancellation clears it, and saves omit it.
- If you provide `model@1/text`, use `throw fail("unavailable", CONTEXT_LIMIT)` with `CONTEXT_LIMIT` from `#contracts/model` only when the prompt exceeds capacity and the model has produced no output. This lets the narrator resume a deferred summary and try again without duplicating output.
- **`review@1` vs `after@1`**: provide `review@1` for independent parallel observers; provide `after@1` when your plugin mutates state or notifies `changes@1` after the bookkeeper so sequential execution avoids write conflicts (as `official.time` and `official.plot` planner do).
- **Facts & languages**: send narrator context via `facts@1/tell` and bookkeeper rules via `facts@1/check`. Use `ctx.t(key, values)` for model text, and return `{ key, values }` for players so two players in one game can read different languages.
- **Short IDs**: generate model-visible IDs with `ctx.id("quest")` (like `quest-k3f9`), never UUIDs.
- **Settings & live edits**: declare `settings: z.strictObject(...)`. Mark player-adjustable fields `.meta({ player: true })` and extendable lists `.meta({ grows: true })`.
- **Declare every used contract**: list every contract you call—including through `every(...)`—once under `uses` in `plugin.json`.

## Views, media cards & interactive `form` blocks

`view@1/show(null)` returns `{ place, block }` entries across **5 places** (`status`, `panel`, `focus`, `ideas`, `scene`) and **5 block primitives** (`text`, `card`, `choices`, `form`, `sound`). Use read-only `ctx.viewer` (default `"local"`) to tailor a view and its nested reads. This leaves the shared log and saves visible.

- **`choices.layout`** can request a grid (`{ kind: "grid", columns: 3 }`, 2–4 columns), a scrollable hand (`{ kind: "hand" }`), or a map (`{ kind: "spatial", nodes, edges? }`). Each of the 1–40 nodes has percentage coordinates `x` and `y`, a localized `label`, optional `current` and optional zero-based `option` index. Each of up to 80 edges joins two distinct node indices. Unmapped options stay available below the map.
- Put every action in `options` in shortcut order. Keep the `label` meaningful on its own. The grid and hand can add a localized `description` and an `image` such as `world/cover.webp` or a stored asset ID. Plain buttons must work without any of these hints.

- **`card.media`**: beyond `card.image`, a card accepts `media: { kind: "image" | "audio" | "video" | "web", src, alt?, title? }`. For `kind: "web"`, the kernel enforces `http(s):` URLs (rejecting `javascript:` / `data:`). For asset IDs, forking a save clones and rewrites `card.media.src` automatically. Web clients render generically via `<MediaView />`.
- **`type: "form"`**: renders one-shot interactive controls (point buy, value edits, bulk trades, filters) with **zero per-plugin frontend code**:

```json
{
  "type": "form",
  "title": { "key": "allocate_title" },
  "submit": { "key": "confirm" },
  "call": "character@1/allocate",
  "input": {},
  "nest": "scores",
  "inline": false,
  "budget": { "total": 10, "exact": true, "costs": [0, 1, 2, 3, 4, 5, 7, 9] },
  "fields": [
    { "kind": "number", "name": "might", "label": "Might", "value": 8, "min": 8, "max": 15, "step": 1, "base": 8, "display": "score" }
  ]
}
```

- **Fields (`1..40`)**: `number` (integer `value`/`min`/`max`, optional `step`, `base`, `display: "score" | "value" | "range"`, `note`), `select` (up to `100` options), and `text` (optional `placeholder`). `nest` places values under `input[nest]`; `inline: true` draws a compact toolbar form.
- **Security invariants**: `form` and `choices` are allowed **only** in `view@1` (rejected in step history `shows`, `ctx.show`, and `kernel.restore`). Forms cannot target `kernel@1/*`, require unique field `name`s, and reject reserved prototype keys (`__proto__`, `constructor`, `prototype`).

## QuickJS sandbox rules & consent

External plugins execute in a restricted child running QuickJS (WASM), with no Node APIs, filesystem, or network access.

- **Explicit consent**: `covel pack trust <id>` records `uses` and one SHA-256 digest covering all modules and `texts/` files (`.json`/`.md`) in `trusted.json`. Any edit invalidates consent until re-reviewed.
- **`kernel@1` access**: external plugins may call **only** `kernel@1/handoff` (`to` your own ID or omitted to return the baton). Five consecutive handoffs stop the turn.
- **Sensitive contracts**: `model@1`, `agent@1`, and `watch@1` are flagged as cost-bearing; `facts@1` and `values@1` can expose story secrets.
- **Hard runtime limits** (from `dev/spec.md` §5): modules + texts ≤ **1 MB**; **1 s** uninterrupted CPU / **10 s** total CPU / **10 min** wall time including host waits; **16 MB** snapshot / **64 MB** VM linear memory; **1 MB** per message; JSON depth ≤ **24**; **256** requests (**32** outstanding); **16** concurrent VMs; translation strings ≤ **20,000** chars. Avoid reserved method names (`then`, `toJSON`, `constructor`) and recursive schemas.

## Type-checking, checking & CLI debugging

Authorize, validate, inspect, and play directly with `covel` (from a standalone install, or with `export PATH="$PWD/bin:$PATH"` in a source checkout):

```sh
covel pack list
covel pack trust ann.clock
covel pack check ~/.covel/packs/watch
covel play --demo --new --world watch --language zh
```

Any custom contract method your plugin defines with `callers: ["player"]` is automatically discovered via `game.methods()`—no CLI changes required:

```sh
covel new --world watch --game smoke --demo --json
covel inspect --game smoke --json          # lists your plugin's player-callable methods & schemas
covel call <contract@1/method> '<json>' --game smoke --demo --json
```

Expect `Day 2` (`第 2 天`) and the completed goal after one action; test `/inspect`, `/call`, `/undo`, and `/quit`. Note that `check` only runs the opening plus one demo turn—play through later transitions yourself.

Node strips types directly. To type-check separately, place this `tsconfig.json` inside your plugin folder (replacing `/path/to/covel` with the repo path) and run `pnpm exec tsc -p ~/.covel/packs/watch`:

```json
{
  "compilerOptions": {
    "target": "es2024", "module": "preserve", "strict": true, "skipLibCheck": true,
    "allowImportingTsExtensions": true, "noEmit": true, "erasableSyntaxOnly": true,
    "paths": {
      "#kernel": ["/path/to/covel/kernel/index.ts"],
      "#contracts/*": ["/path/to/covel/contracts/*.ts"],
      "zod": ["/path/to/covel/node_modules/zod"]
    }
  },
  "include": ["index.ts"]
}
```

| Message | What to check |
| --- | --- |
| `not trusted` or `not trusted (code changed)` | Review code, texts, and `uses`, then re-run the printed `trust` command. |
| `Several plugins provide value day` | Keep one owner for each exposed value ID. |
| `has no text "today"` | Confirm the key exists in `texts/en/texts.json` with matching ICU placeholders. |
| `conflict` | Avoid two concurrent calls mutating the same state key; switch to sequential `await` or `after@1`. |

For the full list of official plugins and contracts your plugin can reuse or replace, see [Plugin & Visibility Matrix](reference/plugins.md).
