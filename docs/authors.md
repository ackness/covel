# From a story to a playable world

Give this page and the author's prose to the person or agent making the pack. Work from the Covel folder with Node 26 and pnpm installed.

## Start with the first decision

Read the prose once for what the player knows at the start. Write down where they are, what just changed, and a choice they can make now. In a mountain post cut off by snow, the first choice might be whether to burn the last coal. Leave the outcome open.

Read it again for things that can change. Give each one a single owner. A bag of coins belongs in items. Trust that rises after a kindness belongs on the sheet. A road that reopens on day six is a plot point. Keep the reasons behind a betrayal aside until you know what should reveal them.

Start from [templates/world](../templates/world/world.json), or inspect the four differentiated bundled worlds—[mistport](../worlds/mistport/world.json) (`ink-mist`, Tide Clock `time`, `scene` + 7 cast, `relations`, `rules`, `percentile` 1d100 `checks`, `music`), [lantern-barrow](../worlds/lantern-barrow/world.json) (`lantern-chronicle`, point-buy `character`, `combat-dnd`, `scene`, `relations`, `music`), [last-train](../worlds/last-train/world.json) (`midnight-dossier`, `time`, failure clocks & `harder` `checks`, `relations`, `scene`, `music`), and [haruka-academy](../worlds/haruka-academy/world.json) (`breeze-stage`, `narrator-dialogue`, day/night `scene`, `affinity`, `time`, `relations`, keepsake `items`, `music`)—for complete bilingual examples. The folder name is the pack id. Use letters, digits, hyphens and underscores.

```sh
pnpm install --frozen-lockfile
mkdir -p ~/.covel/packs
cp -R templates/world ~/.covel/packs/pass
```

Edit the copy's `world.json`. Set `title` and optional `summary` by language, e.g. `{"en":"The Pass","zh":"山口"}`. Both are public. Optional `cover` names a PNG, JPG or WebP file. See [themes](themes.md) for `theme`, `style`, and `themeSettings`.

List the plugins you need in `plugins`. Set `main` to `official.narrator`. To ask character questions first, include `official.character` and set `first` to its id. Put each plugin's settings under its full id in `settings`. Remove unused settings when you remove a plugin.

## Who sees each field?

These are the direct readers. The narrator may repeat anything it learns. The bookkeeper reads each passage and decides which tools to call. Players can also inspect local files and saves.

| Plugin and fields | Player | Narrator | Bookkeeper |
| --- | --- | --- | --- |
| `official.narrator` · `world`, `openings[]`, `compactAt`, plus player settings `perspective`, `length`, `dialogue`, `note` | Story, opening picker (when 2+ `openings`), editable style & author's note controls in Settings, and condensed story summary once compacted | Background, voice, rules, opening scene, condensed summary and active style/note preferences in newest message | Passage |
| `official.narrator-dialogue` · `world`, `openings[]`, `compactAt`, plus player settings `perspective`, `length`, `note` | Plain `Name: "..."` dialogue lines (rendered with Read nameplates and avatars when `official.scene` is active), narration, editable perspective/length/note controls in Settings, and condensed episode summary once compacted | World rules, dialogue formatting rules, immutable episode summaries, active style/note preferences, and updated facts | Passage |
| `official.narrator-cast` · `world`, `openings[]`, `compactAt`, `cast[]` (`id`, `name`, `aliases[]`, `voice`, `rules[]`, `secrets[]`), plus player settings `maxSpeakers` (`1..4`), `strategy` | Plain `Name: "..."` lines (with Read nameplates when `official.scene` is active) and speaker controls in Settings | Each speaking character hears its own system voice, rules, private secrets (merged with `official.lore`), world background, isolated per-actor episode summaries, presence-isolated missed lines, and updated facts | Combined passage |
| `official.narrator-gm` · `world`, `openings[]`, `compactAt`, optional `party` | Protagonist and party replies to player GM scenes, plus condensed episode summary once compacted | World rules, party description, GM scenes, immutable episode summaries, and updated facts | Passage |
| `official.narrator-spectator` · `world`, `openings[]`, `compactAt` | Autonomous story passages, `Continue story` idea, bounded auto-advance bar (`1..20`) with Stop button, and condensed episode summary once compacted | World rules, continuation nudges or light player steers, immutable episode summaries, and updated facts | Passage |
| `official.character` · optional `questions[]`, `profile` (`fields[]`, `presets[]`), `attributes[]`, `pointBuy` | Title, choices, point-buy allocation, and structured character profile card (`character@1/describe`) | Answered titles, structured profile, and attributes | Answered titles, profile fields, and attribute ids |
| `official.persona` · player settings `name`, `text` (auto-enabled on worlds without `official.character` when configured in `Settings → Plugins`) | Persona card in panel & editable fields in Settings | Player name and persona description | Concise player name and persona summary |
| Each option has an `id` unique across questions, `name`, optional `about`, `tell`, `items[]` | Name and about, items once chosen | Chosen name, about, tell and free description | Chosen name and about |
| `official.items` · `start[]` and character items (`name`, optional `about`, `count`, `slot`, `equipped`, `equippable`, `usable`, `droppable`, `price`, `effects`), plus optional `currency`, `shop[]`, `shopPlaces[]` | Held items, equipment, shop (when at an allowed place) and currency | Held items and equipped gear | Same plus generated ids and trade/use tools |
| `official.lore` · `entries[]` (`id`, `name`, `text`, optional `keys[]`, `secondaryKeys[]`, `caseSensitive`, `priority`, `tags[]`, `rarity`, `always`, `person`, `category`, `hidden`, `about`, `image`, `voice`, `rules[]`, `secrets[]`) | Visible codex entries (name, category, tags, rarity, about and image) once discovered | Name, text, and bounded `voice`/`rules` ordered with in-scene `person` entries first then by `priority`, triggered by `scene@1` presence or matching keywords (respecting `caseSensitive`), or from start with `always: true` (never while `hidden`); `secrets[]` are plugin-only via `lore@1/profiles` | Discover (`learn`) tool and known entries |
| `official.sheet` · `values[]` (`id`, `name`, `rule`, `start`, optional `hidden`, `forward`, `health`, `world`, `person`, `levels[]`), plus optional `rules[]` | Visible values, levels, world rules and changes unless hidden | Name, current value, level and world rules (including hidden values) | Id, name, rule, hidden status, levels and value |
| Number fields `min`, `max`, optional `health`, `levels[]` (`min`, `name`), or ordered `stages[]` | Range, affinity level or current stage if visible | Range, level or current stage | Range, levels or all stages and current one |
| `official.plot` · `points[]` (`id`, `when`/`if`, optional `after[]`, `cancels[]`, `tell`, `stage`, `hidden`, `choices[]`, `rewards[]`, `giver`, `reward`, `deadline`), plus optional `planner` | Reached stages, visible quests/deadlines and unlocked hidden choices | `tell` once reached, active stage and open quests | Quest names (plus eligible `when` clauses when `official.agent` is off; when `official.agent` is active, `official.plot` verifies public and hidden `when` conditions in separate `agent@1/judge` batches after each turn) |
| Optional `quest` and `goal` together, optional `about` | All three and status once prerequisites hold | Outstanding quest names and goals | Quest names |
| `official.time` · `clock` with optional `parts[]`, `start`, `day`, `year`, `month`, `weekday`, `era`, `months[]`, `weekdays[]`, `turnsPerPart`, `rule` | Date, weekday, part of day and `/time` (`time@1/now`) | Current time | Parts, pacing, rule, current time and `time@1/skip` tool |
| `official.scene` · optional `places[]` (`image`, `foreground`, `images[]`), `cast[]`, `times[]`, `start` | Current place backdrop, transparent foreground layer, and present cast portraits in stage clients | Current place, mood, present cast and expressions | Listed place/cast ids, aliases, expressions, current scene and `move`/`cast` tools (plus plugin/player `scene@1/setMedia` for runtime-generated assets) |
| `official.music` · `tracks[]` (`id`, `title`, `place`, `mood`, `time`, `tags[]`, `asset`, `loop`) | Background audio + topbar Soundtrack switcher when Sound is enabled | — | Configured track list/tags, playback mode, and `music@1/play`, `auto`, `silence` tools (no master volume tool) |
| `official.relations` · `entities[]` (`id`, `name`, `kind`, `aliases[]`, `about`, `hidden`) and `relations[]` (`from`, `to`, `label`, `attitude`, `mutual`, `note`, `hidden`) | Visible people, factions and relationships as graph and list | Visible relationships in latest message | Visible entities, relationships, `set` and `remove` tools |
| `official.bookkeeper` · no settings | Results of tools | Updated facts next passage | Passage, facts and tools |
| `official.journal` · optional `blocks[]` (`id`, `name`, `hint`) | Core memory notes (grouped under declared `blocks` or topic when tagged) | Core memory notes in newest message | Declared blocks, free notes, topics and ids |
| `official.guide` · no settings | Suggestions from one extra request per passage | — | — |
| `official.checks` · optional `system`, `kinds[]`, `costs[]`, `harder[]` | Roll, modifiers, harder reason, active-state advantage/disadvantage, result and cost | Dice rules, critical rules, active penalties, active-state note, outcome and settled cost | Attempt tool and check kinds (evaluates player/scene/target `official.watch` states via `agent@1/judge` when active) |
| `official.combat` · no settings | Enemy, health and actions | Fight result | Start tool |
| `official.combat-dnd` · optional `foes[]`, `attackAttrs[]`, `armorAttr`, `restAttr`, `parleyAttr`, `hitDie`, `hitDice`, `proficiency`, `downed`, `shortRestParts`, `restPlaces[]`, `poison` | Round, AC, conditions, available weapons, pending rulings, foes and recovery options | Fight outcome, lingering conditions (stored in `official.watch` when active) and downed rule | Preset foes list, start tool and `encounter@1/rest` |
| `official.agent` · no settings | — | — | Shared `agent@1/judge` and `agent@1/act` service (never holds `kernel.useTool`; flagged as a sensitive cost-bearing contract for external plugins) |
| `official.watch` · optional `initial[]`, `autoReview`, `maxActive` | Ongoing states, deadlines and physical absences | Active ongoing states (`watch/<id>`) | Active list and `watch@1/publish` (plus `watch@1/resolve` when `official.agent` or `autoReview` is off; when both are on, endings are verified automatically after each turn via `agent@1/judge` and `signals@1/changed`) |
| `official.actors` · optional `enabled`, `maxPerTurn`, `actors[]` (`id`, `name`, `role`, `goals[]`, `when`, `actions[]`, `presentOnly`, `inventory[]`) | Merchant offer lines and validated domain actions | Updates made through `watch@1`, `relations@1`, `plot@1`, or `scene@1` | Optional autonomous role-pack actors waking on presence or `signals@1` triggers across any narrator mode (0 calls when disabled) |
| `official.author` · no settings | Proposed additions for approval | Accepted content follows its plugin | Same |

Use integers for numbers. For stages, `start` is a zero-based index. `forward: true` prevents going backwards. Mark one visible number with a nonnegative minimum as `health: true` to carry wounds between fights. Write a precise `rule` giving both the trigger and amount.

Any official narrator also accepts optional `openings[]` (`{ id, title?, summary?, text }`): one entry seeds the opening passage verbatim with zero model calls (including after `official.character` handoff), while two or more present a focus picker (`opening@1/pick`) before the story starts.

A setting can use `{"file":{"en":"world.en.md","zh":"world.zh.md"}}`. A JSON file supplies a value such as a whole list. Other files supply text. Files cannot reference further files. Use `{"image":"keeper.webp"}` for a lore picture. Keep assets beside the manifest. Translate words, including stage names in conditions. Keep ids, order, references and numbers stable. Missing translations fall back to English.

Include `official.bookkeeper` for model-driven changes, `official.items` to keep character items and `official.plot` for goals. Players can also take on quests during play. Keep a one-line identity skeleton for every key character in `world.md` (or mark their `official.lore` entry `always: true`) so narrators never invent details when mentioning an off-stage character first.

## Goals and secrets

For example, put these in `official.plot.points` with `tide` and `trust` defined on the sheet.

```json
[
  { "id": "cross", "quest": "Over the river", "goal": "Cross the bridge",
    "about": "The ferry has stopped.", "when": "The player reached the far bank." },
  { "id": "flood", "if": { "tide": ["flood"], "trust": { "min": 3 } },
    "tell": "The ferryman cut the bridge ropes.", "cancels": ["cross"] }
]
```

All `if` conditions must hold. Stage lists accept any listed name. Numeric `min` and `max` are inclusive. With `when`, the bookkeeper must also recognize the event. Without it, the point fires automatically when eligible. Each point fires once. `after` requires all named points to have happened. `cancels` rules out unfinished points.

Keep the reveal solely in a secret point's `tell`. Omit `quest` and `goal`. Give the trigger an innocuous id and describe observable evidence in `when`. Keep the answer out of lore, character descriptions, hidden values, titles and opening instructions. Even “don't mention who cut the ropes” can spoil the surprise.

To extend an existing world, create another folder such as `visitors` containing this `world.json`.

```json
{ "title": { "en": "Visitors" }, "extends": "mistport",
  "settings": { "official.lore": { "entries": [
    { "id": "piper", "name": "Piper", "text": "Piper repairs the tide bell." }
  ] } } }
```

Extensions can enable additional plugins and append fresh ids to growing lists (lore entries, sheet values and plot points). A save keeps the settings it started with. Start fresh after editing.

## World time

Include `official.time` when the story tracks dates and parts of the day. Without settings, it starts at Day 1 with four parts of the day (Morning, Afternoon, Evening, Night) in the game's language. To define a calendar or custom parts, put a `clock` object under `official.time` — or point it at localized JSON files with `{"file":{"en":"time.en.json","zh":"time.zh.json"}}`:

```json
{
  "official.time": {
    "clock": {
      "era": "Campus year",
      "year": 1,
      "month": 4,
      "day": 8,
      "weekday": 0,
      "start": 0,
      "months": [{ "name": "January", "days": 31 }, { "name": "February", "days": 28 }, { "name": "March", "days": 31 }, { "name": "April", "days": 30 }],
      "weekdays": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
      "parts": ["Morning", "Midday", "After school", "Evening"],
      "rule": "Sleep or an explicit cut to the next day skips to Morning."
    }
  }
}
```

By default each player passage advances one part of the day automatically (or every `turnsPerPart` player passages when configured), and the bookkeeper can call `time@1/skip` when the story explicitly skips ahead (such as sleeping until morning or travelling for whole days). Players and plugins can also read the current clock directly via read-only `time@1/now` (returning `{ day, part, days, elapsed, year?, month?, weekday?, era?, formatted, parts, rule? }`) or `/time` in the CLI. Plot points can trigger on time through `if` using `day`, `part`, `days` (whole days elapsed since start), `elapsed` (parts elapsed since start), and—when declared—`weekday`, `month` and `year`. Keep `months` lengths and numeric start values identical across translations while translating `era`, `months[].name`, `weekdays`, `parts` and `rule`.

Use `time@1/skip({ parts: 3 })` for an exact number of clock parts, even across midnight. Supply `parts` alone, from 1 to 1000. A skip replaces the ordinary tick for that passage and resets the `turnsPerPart` count. The world defines the granularity. For a half-hour dose, a clock with 48 half-hour parts per day can express it as one part.

## When a rule needs code

Use the sheet if a model can judge when to change a value. Write a plugin for exact rules. In this example, each player passage advances the day, even with fixed answers. On day two the plot completes a goal in the same step.

Do not leave a clock to the model alone. In a real game of 45 turns a method "time passes" was called four times and only a day and a half went by. Count the player's passages as below, and let a method only add to that.

Copy [templates/plugin](../templates/plugin/) to `~/.covel/packs/watch/` and inspect its five files (a world and a plugin can share a folder):

```sh
cp -R templates/plugin ~/.covel/packs/watch
```

- [`world.json`](../templates/plugin/world.json): enables `ann.clock` beside `official.narrator` and `official.plot`, with a quest that completes when `day >= 2`.
- [`plugin.json`](../templates/plugin/plugin.json): declares the plugin id (`ann.clock`), the contracts it calls (`uses: ["changes@1"]`), and localized titles/summaries. Directory catalogs also accept optional metadata fields (`version`, `covel`, `license`, `tags`) alongside these required keys.
- [`index.ts`](../templates/plugin/index.ts): holds `day` in plugin state, exposes it via `values@1`, advances it on each `[player]` passage via `review@1` while notifying `changes@1` listeners, and renders a `view@1` panel block.
- [`texts/en/texts.json`](../templates/plugin/texts/en/texts.json) and [`texts/zh/texts.json`](../templates/plugin/texts/zh/texts.json): player-visible strings with matching `{day}` ICU placeholders.

Import only `#kernel`, `#contracts/*`, `zod` and relative modules inside your folder. Await every call. Write only your own state. Return all tracked integers and stage names by unique id from `values@1/values(null)`. After writing, notify every `changes@1` listener. Provide `review@1` for independent post-passage observers that run in parallel, or `after@1` when your plugin writes state or triggers `changes@1` listeners after the bookkeeper so sequential execution avoids write conflicts (as `official.time` and `official.plot`'s periodic planner do). Use `facts@1/tell` for facts the narrator needs and `facts@1/check` for bookkeeper rules. Use `ctx.t` for model text, keys and values for players. Keep the same ICU placeholders in translations.

### Views, `card.media`, `type: "form"` blocks, and save lineage

`view@1/show` returns `{ place, block }` entries across five places (`status`, `panel`, `focus`, `ideas`, `scene`) and five block primitives (`text`, `card`, `choices`, `form`, `sound`). In addition to `card.image`, a `card` may carry optional `media: { kind: "image" | "audio" | "video" | "web", src, alt?, title? }` (localized via `renderBlock`). For `kind: "web"`, the kernel requires an `http(s):` URL (rejecting `javascript:`/`data:`); for non-web asset IDs, `forkGame` clones and rewrites `card.media.src` automatically. Web clients render `card.media` generically via `<MediaView />` (`image` with lightbox, `audio`/`video` native controls, `web` safe external link card) and CLI prints a concise summary. Use the **`form`** primitive whenever a plugin needs one-shot interactive input (point-buy allocation, direct value adjustments, bulk shop/item actions, custom dice checks, or search/filter controls) without any per-plugin frontend code:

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

- **Fields (`1..40`)**: `number` (integer `value`/`min`/`max`, optional `step`, `base`, `display: "score" | "value" | "range"`, `note`), `select` (`options` up to 100), and `text` (optional `placeholder`). When `nest` is set, submitted field values are nested under `input[nest]`; otherwise merged into `input`. Setting `inline: true` renders a compact panel toolbar form; leaving `inline: false` renders a full card/focus form (automatically themeable via `data-slot="form-block"` and `data-plugin`, and dockable inside the resizable/floating Side Panel).
- **Security invariants**: `form` (like `choices`) is allowed **only** in `view@1`—rejected by `stepSchema` inside step history `shows` (including `ctx.show` and direct `kernel.restore`)—cannot target `kernel@1/*`, requires unique field `name` values, and rejects reserved prototype keys (`__proto__`, `constructor`, `prototype`, etc.) in `input`, `nest`, and field `name`.
- **Append-only step tree & Fork as New Save**: every committed step stores `{ seq, parent, call, result, changes, shows }`. Players can branch via `goto`, undo, or fork any step into an independent save (`POST /games/:id/fork` with `mode: "line" | "all"` and optional `step`, or `/fork [step]` in CLI). Forking records `forkedFrom: { game, step }` in step 0's origin and clones referenced `assets@1` blobs so deleting or editing either save never affects the other.

## Check, then play

Run from the repository. Skip trust for data-only packs. List each contract you call once in `plugin.json` under `uses`, including those called through `every`. Review the code and requested access before typing `yes`. Changes to code, texts or requested contracts require fresh consent. Calls to `model@1` may cost money. `facts@1` and `values@1` may reveal story secrets.

External plugins run in a fresh QuickJS sandbox per method, without Node APIs, files or network. Keep all lasting data in state. Keep modules and texts under 1 MB combined. Settings labels take no arguments. Avoid reserved method names such as `then`, `toJSON` and `constructor`. Use JSON-compatible schemas without recursion. Custom checks run inside the sandbox when the method is called.
Outside plugins may use only `kernel@1/handoff` from `kernel@1`. Set `to` to your own plugin id or omit it to hand control back. Whoever takes the next turn may call a model, so the player is told that this can cost money.

```sh
node cli/pack.ts list
node cli/pack.ts trust ann.clock
node cli/pack.ts check ~/.covel/packs/watch
node cli/play.ts --demo --new --world watch --language zh
```

Enter an action and look for `第 2 天` and the completed goal. Try `/undo` and `/quit`. For the earlier examples, check `pass` or `visitors` by folder, then use `--world pass` or `--world mistport --with visitors`. Both options also accept folders. Restart the web server to refresh its list.

`check` is silent on success. It tries the opening and one player turn with fixed answers. The checker knows every stage declared on a sheet. A custom provider returns only the current stage, so play through later transitions as well. Test other choices and secrets yourself. Use `--help` on either command. For a separate collection pass the same `--packs <parent>` and `--games <database>` to both commands. Consent lives beside that database.

Node strips types. To type-check separately, save this as `tsconfig.json` in the plugin folder. Replace `/path/to/covel` with the absolute repository path, then run `pnpm exec tsc -p ~/.covel/packs/watch`.

```json
{ "compilerOptions": {
  "target": "es2024", "module": "preserve", "strict": true, "skipLibCheck": true,
  "allowImportingTsExtensions": true, "noEmit": true, "erasableSyntaxOnly": true,
  "paths": { "#kernel": ["/path/to/covel/kernel/index.ts"],
    "#contracts/*": ["/path/to/covel/contracts/*.ts"], "zod": ["/path/to/covel/node_modules/zod"] }
}, "include": ["index.ts"] }
```

| Message | What to check |
| --- | --- |
| `not trusted` or `not trusted (code changed)` | Review the current code, texts and requested contracts, then follow the printed trust command. |
| `duplicate id` or `already has` | Give every list entry a fresh id. |
| `Several plugins provide value day` | Choose one owner and remove the other counter. |
| `unknown value` or `unknown stage` | Check the provider, id and translated spelling. |
| `quest and goal belong together` | Supply both or omit both. |
| `has no text "today"` | Check the key and English file under `texts/en/`. |

## Failure costs and clocks

Failure clocks need no extra plugin: define each clock on `official.sheet` as a numeric value with `forward: true` (for example `start: 0`, `min: 0`, `max: 4`) and put its full-clock story consequence in `official.plot.points` with an `if` condition such as `{"exposure":{"min":4}}`. Then configure `official.checks` to settle one price on each failed check and raise matching difficulties once a clock fills.

```json
{
  "kinds": [
    { "id": "stamina", "about": "Enduring cold, wading, forcing heavy doors" },
    { "id": "wayfinding", "about": "Finding a route in the dark" }
  ],
  "costs": [
    { "id": "torch-lost", "kind": "wayfinding", "difficulty": "hard",
      "text": "Your torch slips into the black water.", "item": "item-1" },
    { "id": "soaked", "kind": "stamina",
      "text": "The water gets inside your clothes.", "value": "exposure", "by": 1 },
    { "id": "car-hears-it",
      "text": "Word of the setback spreads through the car.", "value": "panic", "by": 1 }
  ],
  "harder": [
    { "id": "cold", "if": { "exposure": { "min": 4 } },
      "kinds": ["stamina"], "reason": "Cold and wet", "steps": 1 }
  ]
}
```

- **Specificity and fallback:** a failed check settles at most one cost, trying the most specific match first (`kind`, then `difficulty`, then `outcome`, then list order). Partial successes (`cost`) pay no default failure cost unless a rule explicitly sets `"outcome": "cost"`. If a lost item is already gone or a clock is already full, `checks` skips it and tries the next matching cost.
- **Value and item targets:** a cost changes a numeric sheet value with `value` and `by` (default `1`), moves a staged sheet value with `value` and `to`, or removes an item with `item` and `count` (default `1`, matching `items@1/lose` ids such as `item-1`). Write the clock's sheet `rule` so the bookkeeper does not advance it again after a check event has already settled it.
- **Harder checks:** each `harder` entry uses the same `if` conditions as `official.plot` against `values@1`. Active entries step matching `kinds` (or all checks when `kinds` is empty) up by `steps` difficulty levels (up to `extreme`), show the reason on the roll card, and report it to the narrator once while active. All three lists (`kinds`, `costs`, `harder`) can grow in extensions and running games.

## Check rule systems

Without `system`, `official.checks` rolls `1d20` against `7 / 11 / 15 / 19` with partial success within `3` and advantage/disadvantage enabled. Add `system` to `official.checks` settings to use a world's own check rules:

- **`d20` (roll over):** `"kind": "d20"` with optional `dice` (default `"1d20"`; accepts `NdS[khK|klK][+/-B]` such as `"2d6+1"` or `"2d20kh1"`), `targets` (`easy`, `normal`, `hard`, optional `extreme`), `edge` (default `true`), `partial` (default `0`, falling short by at most `partial` gives `cost`), and `critical` (`{ "success": 20, "failure": 1 }` on the natural kept dice before bonuses).
- **`percentile` (roll under):** `"kind": "percentile"` with optional `dice` (default `"1d100"`), `base` (default `50`), `targets` (fixed numbers or `{"percent":50,"shift":0}` scaled from `base`, where harder targets are lower), `edge` (default `true`, keeping the lower roll on advantage and higher on disadvantage), `partial` (exceeding target by at most `partial`), and `critical` (`success` at or below, `failure` at or above on the natural roll).
- **`pool` (dice pool):** `"kind": "pool"` with `dice` (pool size, default `3`), `sides` (default `10`), `success` (minimum face for one success, default `8`), `targets` (successes needed), `edge` (`"dice"` adds/removes one die with minimum 1, `"reroll"` rolls the pool twice, `"off"` disables edge), `partial` (shortfall with at least 1 success), and `critical` (`success` minimum successes when meeting the target; `failure` minimum `1`s when rolling zero successes).

```json
{
  "system": {
    "kind": "percentile",
    "base": 60,
    "targets": { "easy": { "percent": 150 }, "normal": {}, "hard": { "percent": 50 }, "extreme": { "percent": 20 } },
    "partial": 10,
    "critical": { "success": 5, "failure": 96 }
  },
  "costs": [
    { "id": "crit-loss", "outcome": "critical-failure", "text": "Your lantern shatters.", "item": "item-1" },
    { "id": "fallback", "text": "Panic rises.", "value": "panic" }
  ]
}
```

Costs without `outcome` apply to both `failure` and `critical-failure`; a cost with `"outcome": "critical-failure"` takes priority on critical failures.


## Main-line stages, world rules and world values

Worlds that track a main line, shared world rules or editable world values can declare them on `official.plot` and `official.sheet`. Worlds that omit these fields keep their panels unchanged.

- **Main-line stages (`official.plot.points`)**: add `stage` (the stage title) and optional `about` (short brief) to ordered plot points. A stage point may omit `when` and `if` so an opening stage fires at start or an `after` stage fires automatically once its prerequisite finishes. Reached stages appear as a `Main line (done/all)` card at the top of the `Tasks` panel without revealing unreached stages, and the current stage is reported to the narrator through `facts@1`.
- **World rules (`official.sheet.rules`)**: list `{ id, name, text, category? }` entries for laws, taboos and enduring world rules. Rules are sent to the narrator once through `facts@1` and shown read-only in a `World rules` panel card. `rules` grows in extensions and running games.
- **World values (`official.sheet.values`)**: set `world: true` on a visible value to show it in its own `World values` panel card instead of the pinned status bar (with inline manual adjustment controls shown only when `manualCorrection` is enabled).
- **Manual value correction (`sheet@1/set`)**: disabled by default so players cannot accidentally edit plot stages or currency in the panel. Enabling `manualCorrection` in the plugin's player settings unlocks `sheet@1/set` (and inline panel controls for `world: true` values) to correct visible values within their declared numeric range or stage list when a bookkeeper makes a mistake. Hidden values and edits during locked setup/combat steps are refused. Each correction runs as a normal step, notifies `changes@1` listeners (such as `official.plot`), can reverse `forward: true` values, and works with undo, routes, downloads and restores.

Example `official.sheet` and `official.plot` settings:

```json
{
  "official.sheet": {
    "rules": [
      { "id": "decree", "name": "Tide-Seal Decree", "category": "Law", "text": "Unpermitted entry below is forbidden." }
    ],
    "values": [
      { "id": "tide", "name": "Tide", "stages": ["Warning", "Exposed"], "start": 0, "world": true, "rule": "Advances as the sea ebbs." }
    ]
  },
  "official.plot": {
    "points": [
      { "id": "act-1", "stage": "Three-Stroke Warning", "about": "Choose your first lead." },
      { "id": "act-2", "stage": "Exposed Ruins", "about": "Gather proof before the flood.", "after": ["act-1"], "if": { "tide": ["Exposed"] } }
    ]
  }
}
```

## Equipment, consumables and trading

Plain worlds only need `official.items.start[]` entries with `name`, optional `about`, and `count`; their bag stays a simple list. When a world uses equipment, consumables or trading, `official.items` also accepts optional `currency`, `shop[]`, and item fields `id`, `slot`, `equipped`, `equippable`, `usable`, `price`, and `effects`:

```json
{
  "currency": { "value": "gold", "name": "Gold" },
  "start": [
    { "id": "blade", "name": "Short sword", "slot": "weapon", "equipped": true, "price": 6,
      "effects": { "damage": "1d6", "check": { "attribute": "might", "modifier": 2 } } },
    { "id": "potion", "name": "Healing draught", "count": 2, "price": 8,
      "effects": { "heal": "2d4+2" } }
  ],
  "shop": [
    { "id": "shield", "name": "Iron shield", "slot": "armor", "price": 15,
      "effects": { "armor": 2 }, "about": "Sturdy wooden core with iron rim" }
  ]
}
```

- **Equipment**: items with `slot`, `equipped`, `equippable`, `effects.damage`, `effects.armor`, or `effects.check` can be equipped and unequipped (`items@1/equip`, `items@1/unequip`). Equipping into an occupied `slot` replaces the previous item in that slot. Other plugins (such as combat) read equipped gear and effects through `items@1/list`.
- **Consumables** support `usable: true`, `effects.heal` (an integer or dice such as `2d4+2`), `effects.change` (sheet deltas), `effects.move` (sheet stages), and `effects.clears` (active watch ids targeting `"player"`). At full HP, the player can take a remedy for an active condition but cannot spend a healing-only item. A cure-only item stays in the bag if nothing matches. A refused effect rolls back the use, including consumption and healing.
- **Order matters.** When the player takes a remedy and then climbs, call `items@1/use` before `check@1/attempt` in the same passage. `items@1/lose` only removes inventory. Explicit `clears` take effect immediately without a model call. For other consumables, automatic review uses the actual consumption and the item id and name as evidence. Rest follows the same ordering. The check uses the clock after the action, before the ordinary end-of-turn tick.
- **Dropping**: `items@1/drop` removes a validated quantity of a carried non-currency item unless marked `"droppable": false` (key items with `droppable: false` also reject player `items@1/sell` and stay out of panel drop/sell selects, while narrative `items@1/lose` can still remove them).
- **Trading**: set `currency` to `{ "value": "<sheet value id>", "name": "..." }` (checked via `values@1` and updated via `sheet@1`) or `{ "item": "<bag item id or name>", "name": "..." }`, and optional `shopPlaces[]` to restrict shop display and player trading to matching `place` values. Player `items@1/buy` accepts only listed shop entries at their declared price and refuses unaffordable purchases with no partial state change; player `items@1/sell` requires a declared item price. All player item mutations are blocked while an exclusive `activity@1` lock (such as combat or character creation) is active.

## Hidden events, hidden choices, rewards and periodic planning

`official.plot` also supports hidden events that stay invisible until their `if` or `when` conditions unlock, along with hidden player choices, automatic rewards and an optional periodic planner.

- **Hidden events (`hidden: true`)**: points without `quest`/`goal` (or with `hidden: true`) stay hidden from the player and narrator until reached. Once reached, `tell` is sent to the narrator through `facts@1`, `rewards` settle automatically, and `choices` unlock.
- **Hidden choices (`choices[]` and `plot@1/choose`)**: each choice declares a unique `id`, `label`, optional `tell`, optional `rewards`, optional `if` value conditions, and optional `needsItem` inventory requirement. Unlocked choices appear in `view@1` (`ideas`, prefixed `[Hidden]`) in both the web page and command line, and run `plot@1/choose` as a single undoable step that grants the choice's rewards and delivers its `tell` on the next passage. Choices on the same point are mutually exclusive by default (`exclusiveChoices: true`)—picking one settles that branch and hides sibling choices on the same point; set `"exclusiveChoices": false` on a point to let each choice be claimed independently once. `plot@1/choose` is blocked while an exclusive `activity@1` lock is active. For complete bilingual examples, see `worlds/mistport/plot.en.json`, `worlds/lantern-barrow/plot.en.json`, `worlds/last-train/plot.en.json`, and `worlds/haruka-academy/plot.en.json`.
- **Unlockable rewards (`rewards[]`)**: each entry grants an item (`{ item, about?, count? }` through `items@1/gain`) or updates a declared `official.sheet` value (`{ value, by }` through `sheet@1/change` or `{ value, to }` through `sheet@1/move`; every `value` id must exist on the sheet and is checked by `cli/pack.ts check`). If `official.items` or `official.sheet` is switched off, rewards degrade cleanly without blocking the event.
- **Optional periodic planner (`planner`)**: off by default (`{ "enabled": false, "every": 5, "maxPlanned": 6 }`) so no extra model calls run unless a world turns it on. When enabled, every `every` player turns `official.plot` asks `model@1` (`purpose: "plan"`) for up to two hidden `if`-gated events validated strictly against live `values@1`, storing them in separate state so concurrent bookkeeper calls never conflict.

Example hidden event with choice, rewards and planner:

```json
{
  "official.plot": {
    "planner": { "enabled": true, "every": 5, "maxPlanned": 6 },
    "points": [
      {
        "id": "secret-drawer",
        "hidden": true,
        "if": { "trust": { "min": 5 } },
        "tell": "Su Yao glances toward a locked drawer.",
        "rewards": [{ "item": "Unlogged Lantern", "about": "Cold tide-stone lamp." }],
        "choices": [
          {
            "id": "ask-register",
            "label": "Ask Su Yao privately about the duplicate register",
            "tell": "Su Yao slides a salt-stained copybook across the desk.",
            "rewards": [{ "item": "Register Notes" }, { "value": "trust", "by": 1 }]
          }
        ]
      }
    ]
  }
}
```

## Almanac categories and discovery

`official.lore` doubles as a player-safe almanac (`Codex`). Author entries in `official.lore.entries[]` accept optional `category` (`"person"`, `"place"`, `"item"`, or `"legend"`), `hidden: true`, and selective-matching / display metadata: `secondaryKeys[]` (additional words required alongside a primary keyword or `name`), `caseSensitive` (`false` by default), `priority` (integer, higher-priority matches inject first), `tags[]`, and `rarity`:

```json
[
  { "id": "pier", "name": "Lantern Pier", "category": "place",
    "about": "Timber dock in the fog.", "text": "Smugglers use the lower hatch at ebb." },
  { "id": "crypt", "name": "Sunken Crypt", "category": "place", "hidden": true,
    "about": "A flooded vault beneath the pier.", "text": "Holds the real ledger." }
]
```

- **Visibility and secrets**: narrator notes (`text`, `voice`, and `rules[]`) are never shown to the player in `view@1`, `lore@1/search`, or `facts@1/check`, and per-character `secrets[]` never appear in `facts@1/tell` either (readable only by plugins via `lore@1/profiles`). When `official.scene` is enabled, non-hidden `person` entries present in `scene@1/current` auto-trigger and sort ahead of off-scene entries in `facts@1/tell`. Entries without `person: true` or `category` remain narrator-only unless later recorded with `lore@1/learn`. Entries marked `hidden: true` stay out of the almanac and are never auto-triggered by scene presence or keyword mentions until unlocked via `lore@1/learn`.
- **Bookkeeper discovery (`lore@1/learn`)**: when a named person, place, item, or legend is revealed in play, the bookkeeper (or another plugin) can unlock a hidden entry by `id` or record a newly discovered entry with a player-safe `about` summary. Repeated mentions of the same name or alias append new facts without creating duplicates.
- **Categories and search (`lore@1/search`)**: discovered entries group under People, Places, Items, and Legends in the read-only panel, and `lore@1/search` provides read-only category/keyword queries without writing history steps. Worlds with only `person` portrait cards keep their plain card layout unchanged.

## Affinity

Track per-person affinity directly on `official.sheet` by setting `person: true` on a numeric or staged value (cannot be combined with `health: true` or `world: true`). All visible people appear together in a single **Affinity** panel card with their level and progress bar; worlds without `person: true` values show no Affinity card.

- **Default levels**: a numeric `person: true` value without `levels` automatically maps to six localized tiers (on `-100..100`: Hostile `-100..-60`, Cold `-59..-20`, Neutral `-19..19`, Friendly `20..59`, Close `60..84`, Devoted `85..100`).
- **Custom levels**: supply `levels: [{ "min": -100, "name": "..." }, ...]` in strictly ascending `min` order starting at or below `min`. Keep `min` thresholds identical across translations while translating `name`.
- **Values and triggers**: numeric values with levels expose both `<id>` (integer score) and `<id>.level` (current level name) through `values@1` and `changes@1`, so `official.plot` `if` conditions and `official.checks` `harder` rules can react to either score or level (for example, `if: { "graham.level": ["Cold", "Hostile"] }`) without knowing `official.sheet`.
- **Story notices & secrecy**: visible affinity changes post a story notice showing the delta, new value, and level transitions (`Neutral -> Friendly`). Mark a person `hidden: true` to keep them invisible until revealed, or add newly met people mid-game with `kernel@1/change`.

Example `official.sheet` affinity entries:

```json
{
  "official.sheet": {
    "values": [
      { "id": "haruka", "name": "Haruka", "person": true, "start": 0, "min": -100, "max": 100,
        "rule": "Changes by 1 to 5 for routine interactions, up to 20 for major events." },
      { "id": "mio", "name": "Mio Kamishiro", "person": true,
        "stages": ["Stranger", "Acquaintance", "Friend", "Close"], "start": 1,
        "rule": "Moves after a task finished together, a promise kept, or a clear breach of trust." }
    ]
  }
}
```

## Attributes, point buy and check modifiers

Worlds can declare starting character attributes and point-buy allocation in `official.character`, and any plugin can contribute check modifiers or difficulty shifts through `modifiers@1`.

```json
{
  "official.character": {
    "attributes": [
      { "id": "might", "name": "Might", "about": "Lifting, forcing doors",
        "base": 8, "min": 8, "max": 15, "formula": "score" },
      { "id": "wits", "name": "Wits", "about": "Spotting clues, traps",
        "base": 8, "min": 8, "max": 15, "formula": "score", "kinds": ["search"] }
    ],
    "pointBuy": { "budget": 10, "costs": [0, 1, 2, 3, 4, 5, 7, 9], "exact": true }
  }
}
```

- **Point buy (`character@1/adjust`, `character@1/allocate`)**: when `pointBuy.budget > 0`, character creation emits a one-shot `type: "form"` focus block (with `budget` and optional `costs`) after questions (quiet when `attributes` is empty). Players adjust attributes cleanly and submit once; invalid bounds or over/under-budget totals are rejected without committing state. `costs` gives cumulative point costs for `base + i` (for example D&D 5e `[0, 1, 2, 3, 4, 5, 7, 9]`); omit `costs` for linear 1-for-1 spending.
- **Check integration (`modifiers@1`)**: `official.character` provides `values@1` (attribute scores by id), `character@1/attributes` (scores and modifiers for combat and clients), and `modifiers@1/forCheck`. Under `d20`, `formula` controls the check bonus (`"score"` = `floor((v - 10) / 2)`, `"value"` = `v`, `"range"` = `0..10`); under `percentile` and `pool`, the attribute score sets the base skill target or pool dice count.
- **Affinity penalties**: `official.sheet` also provides `modifiers@1/forCheck`. When a check names a `person` (or mentions a visible `person: true` NPC in `what`) whose affinity is below neutral, checks become harder by 1 step for Cold and 2 steps for Hostile (up to `extreme`). Hidden affinity values never penalize or leak.

## Scene and cast

Include `official.scene` when a world tracks the current place, time-of-day backdrops, mood, and which characters are present on stage. Worlds without `official.scene` (or with empty settings) stay quiet, and clients without a stage (such as the command line) ignore `scene` views cleanly.

```json
{
  "official.scene": {
    "places": [
      {
        "id": "classroom",
        "name": "Class 2-B",
        "aliases": ["Homeroom"],
        "image": { "image": "class-day.webp" },
        "images": [
          { "id": "day", "image": { "image": "class-day.webp" } },
          { "id": "night", "image": { "image": "class-night.webp" } }
        ],
        "mood": "calm"
      }
    ],
    "cast": [
      {
        "id": "mio",
        "name": "Kamishiro Mio",
        "aliases": ["Mio"],
        "image": { "image": "mio.webp" },
        "expressions": [
          { "id": "thoughtful", "name": "Thoughtful", "image": { "image": "mio-thoughtful.webp" } }
        ]
      }
    ],
    "start": { "place": "classroom", "present": ["mio"] }
  }
}
```

- **Time-of-day backdrops:** when `official.time` is active, `official.scene` reads its `part` value through `values@1` and picks a matching backdrop from `places[].images[]` (exact match, custom `times[]` rule `{ "id": "night", "match": ["After closing"] }`, built-in `morning`/`afternoon`/`evening`/`night` match in the game's language, `day`/`night` fallback, then default `place.image`). When `official.time` is off, `start.timeOfDay` and `scene@1/move.timeOfDay` supply the fallback time of day.
- **Stage views and contracts:** `view@1` emits `place: "scene"` cards with the current place and backdrop first, followed by one card per present character with their active portrait and expression. The bookkeeper updates the stage through `scene@1/move` and `scene@1/cast`, and other plugins can read `scene@1/current` or react to `place` and `mood` via `values@1` and `changes@1` (including `official.plot` `if` conditions). Both `places` and `cast` grow in extensions and running games.
- **Physical absences** apply only to the exact `cast[].id` and `places[].id` values named by active watches. `scene@1/move` keeps the eligible people in a mixed list. `scene@1/cast` refuses an attempt to enter a restricted place, including through an alias. An absence removes a person already there. Once all matching restrictions end, the person may enter again when the story calls for it. Messages and visits elsewhere remain possible.
- **Translations and image checks:** wrap every image filename in `{"image":"file.webp"}` so `node cli/pack.ts check` verifies every backdrop and expression portrait exists on disk and stays identical across translations. Keep `id`s and `image` filenames identical across languages while translating `name`, `aliases`, `about`, `expressions[].name`, and `times[].match`.

## Quests: giver, reward, deadlines, search and filtering

Quest points on `official.plot` can carry optional metadata and value-driven deadlines without changing plain worlds:

- **Giver and reward (`giver`, `reward`)**: optional strings shown on the quest card in `view@1` and accepted on dynamic quests created by `plot@1/begin`. Pair `reward` with structured `rewards[]` when reaching a goal should automatically grant items or sheet changes.
- **Value-driven deadlines (`deadline`)**: `{ if, label?, missed? }` where `if` checks live `values@1` (for example `day`, `days`, or `elapsed` from `official.time`, or a world tide stage from `official.sheet`). Open goals show `open (label)` in the panel and narrator facts; as soon as `deadline.if` holds while the goal is still open, `official.plot` automatically marks it `missed`, emits a deadline-passed notice, and sends `deadline.missed` to the narrator on the next passage. If `official.time` is absent or switched off, deadlines simply remain open without failing.
- **Search (`plot@1/search`) and gated choices (`plot@1/choose`)**: `plot@1/search` is a read-only player/plugin method filtering visible quests by `status` (`all` / `open` / `done` / `missed`), `giver`, and keyword `query` (never exposing hidden or locked points). Unlocked point `choices` are mutually exclusive per point by default (set `"exclusiveChoices": false` on a point to claim siblings independently), respect optional current `if` value conditions and `needsItem` inventory checks, and are blocked while an exclusive `activity@1` lock (character creation, opening selection, or combat) is active.

Example timed quest with giver, reward and structured payout:

```json
{
  "official.time": {
    "clock": { "parts": ["Morning", "Evening"], "start": 0, "day": 1 }
  },
  "official.plot": {
    "points": [
      {
        "id": "deliver-lamp",
        "quest": "Lantern Run",
        "about": "Carry a cold-light lamp to the tower.",
        "giver": "Su Yao",
        "reward": "Signal Whistle",
        "goal": "Deliver the lamp before Day 2",
        "when": "The player hands the lamp to the keeper.",
        "deadline": {
          "if": { "day": { "min": 2 } },
          "label": "Before Day 2",
          "missed": "The fog closed in and the tower went dark."
        },
        "rewards": [{ "item": "Signal Whistle", "about": "Calls the ferry." }]
      }
    ]
  }
}
```

## People and faction relations

Enable `official.relations` when a world tracks alliances, rivalries, debts, or shifting faction ties. Worlds without `official.relations` (or with no visible entries) show no Relations tab.

- **Entities (`entities[]`)**: declare starting people (`kind: "person"`, default) and factions (`kind: "faction"`) with distinct `id`s, `name`, optional `aliases[]`, optional `about`, and optional `hidden: true`. Both `entities[]` and `relations[]` support mid-game growth via `kernel@1/change`.
- **Relationships (`relations[]`)**: connect two sides (`from`, `to` by id, name, or alias) with a short `label`, `attitude` (`"ally"`, `"friendly"`, `"neutral"`, `"tense"`, or `"hostile"`), `mutual` (`true` for two-way ties, `false` for one-way ties), optional `note`, and optional `hidden: true`. Opposite one-way relations between the same pair can coexist cleanly.
- **Bookkeeper updates (`relations@1/set`, `relations@1/remove`)**: when a passage clearly establishes, changes, or ends a tie, the bookkeeper updates the graph (introducing new people or factions as needed or revealing a hidden configured entity) and posts a short story notice.
- **Secrecy & display**: entities or relations marked `hidden: true` never appear in the panel, graph, `relations@1/list`, or `facts@1` until revealed. Visible ties appear as a localized list in both CLI and web, and the web Relations tab renders an interactive SVG network (circles for people, rounded rectangles for factions, attitude-colored edges, and click-to-focus).

Example `official.relations` settings:

```json
{
  "official.relations": {
    "entities": [
      { "id": "su-yao", "name": "Su Yao", "kind": "person", "about": "Harbor clerk" },
      { "id": "guild", "name": "Tide Guild", "kind": "faction", "about": "Dockside merchants" },
      { "id": "fangs", "name": "Salt Fangs", "kind": "faction", "about": "Rival smugglers" }
    ],
    "relations": [
      { "from": "su-yao", "to": "guild", "label": "Clerk", "attitude": "ally", "mutual": true },
      { "from": "guild", "to": "fangs", "label": "Blood feud", "attitude": "hostile", "mutual": true, "note": "Pier arson" }
    ]
  }
}
```

## Dice utility and check log

When `official.checks` is enabled, story checks are triggered through narrative actions (`check@1/attempt`) rather than standalone side-panel buttons:

- **CLI dice utility**: `/roll <expr> [label]` (or `/r`) invokes the stateless read-only `check@1/roll` utility without altering game state, narrator facts, or undo history.
- **Read-only Checks panel**: `official.checks` records narrative checks in an append-only log (showing the latest 12 entries in `view@1` with per-reader localized outcomes) alongside active penalties (`harder`) and the world's check rules (`system` and `kinds`). Simple worlds without custom `official.checks` settings stay quiet with no Checks tab until a check happens.
- **Rules & undo**: every `check@1/attempt` applies the world's `system`, `modifiers@1`, `harder` clocks, and failure `costs`, hands the settled outcome directly back to the narrator, and reverts cleanly on `/undo`.

## D&D-style combat and rests

Use `official.combat-dnd` instead of `official.combat` for tactical multi-enemy fights with initiative, armor class, saving throws, conditions, morale, parley, and short/long rests. Both plugins provide `combat@1`, so existing worlds that list `official.combat` keep the simple fight unchanged.

```json
{
  "official.combat-dnd": {
    "attackAttrs": ["might", "agility"],
    "armorAttr": "agility",
    "restAttr": "endurance",
    "parleyAttr": "presence",
    "hitDie": "1d8",
    "hitDice": 2,
    "proficiency": 2,
    "downed": "You collapse and wake later with your torch out.",
    "foes": [
      {
        "id": "bog-hound", "name": "Bog hound", "about": "Starved swamp hound.",
        "hp": 9, "ac": 12, "attack": 4, "damage": "1d6+2", "morale": 3, "initiative": 2,
        "parley": true, "onHit": { "condition": "prone", "save": "might", "dc": 11 }
      }
    ]
  }
}
```

- **Multi-enemy encounters & equipment**: `combat@1/start` accepts either a single enemy or an `enemies[]` list, matching preset `foes[]` by `id` or `name` (case-insensitively). Player AC (`10 + armorAttr mod + best equipped armor`), attack bonus (`best attackAttrs mod + proficiency`), and weapon damage dice (best usable equipped `effects.damage`, or `1d4` unarmed) read from `official.character` and `official.items` when present and degrade cleanly when absent.
- **Saving throws & conditions**: foes with `onHit: { condition, save, dc }` trigger a d20 saving throw on hit for `prone` (foes attack with advantage until you stand up on your turn), `poisoned` / `frightened` (your attacks have disadvantage), or `stunned` (lose your action for one round). Natural 20 rolls double weapon dice; natural 1 always misses; `Defend` imposes disadvantage on foe attacks.
- **Morale & parley**: living foes with `morale` bolt once hit to or below that HP threshold; foes without `morale` fight to 0 HP. When any standing foe allows `parley`, `encounter@1/parley` resolves in initiative order (faster foes strike first) against DC 12 (DC 10 once any foe is hurt or down).
- **Attack rulings.** With `official.agent` and relevant watches, the encounter checks each foe and equipped weapon. A blocked weapon remains equipped. If the model is offline or uncertain, the affected target or weapon stays pending and unavailable. Automatic attacks use the best confirmed weapon and never fall back to unarmed damage just because a ruling is missing. Use `encounter@1/reassess` to retry only pending decisions without rolling dice or spending a round. Defending and fleeing remain available.
- **Rest.** Players and the bookkeeper can call `encounter@1/rest` outside combat when there is something to recover. A short rest spends one hit die (`hitDie` plus the `restAttr` modifier), clears lingering fear and advances `shortRestParts` if configured. A long rest restores full HP and half the maximum hit dice (at least one), clears fear and advances one day with `official.time`. `restPlaces` restricts player-initiated long rests. The bookkeeper can grant a narrative camp rest elsewhere.

### Poison and antidotes

The default `poison: "standard"` uses the existing two-round combat rule for new poison. Poison still active at the end of combat can linger until a cure or long rest. For poison that must persist from the first failed save, enable `official.watch` and set `poison` in `settings` as follows.

```json
{
  "official.combat-dnd": { "poison": "untilCured" },
  "official.items": {
    "start": [
      { "id": "antidote", "name": "Antidote", "effects": { "clears": ["combat-poisoned"] } }
    ]
  }
}
```

With `untilCured`, only an explicit cure ends the poison. With `untilLongRest`, a long rest also works. Both modes publish a gameplay-managed `combat-poisoned` watch on a failed `onHit` poison save. It survives fleeing, saving, re-entering combat and disabling the combat plugin. The narrator and `official.checks` read the same record. Attack disadvantage is automatic. For noncombat checks, `official.agent` judges whether poison matters when the check system supports advantage and disadvantage. A narrated claim of recovery cannot clear this record.

## Narrator style settings

`official.narrator` exposes four optional player-editable settings (`.meta({ player: true })`) that players can adjust as browser defaults or mid-game through Settings (and `/set` in the command line), while worlds may also preset them in `world.json`:

- **`perspective`**: `"default"` (world's own style), `"first"` (I), `"second"` (you), `"third"` (he / she / they), or `"omniscient"`.
- **`length`**: `"short"`, `"medium"` (default), or `"long"`.
- **`dialogue`**: `"low"`, `"balanced"` (default), or `"high"`.
- **`note`**: optional author's note (up to 400 characters, default `""`) guiding tone or focus for upcoming passages.

When all four stay at their defaults, nothing extra is sent to the model. When a setting is non-default or changes mid-game via `kernel@1/change`, the instruction is delivered only in the newest message's `[facts]` block so the opening prompt prefix stays stable for prompt caching, and `/undo` reverts it cleanly. The world's `world` prompt remains non-player and cannot be edited by players.

## Generated and uploaded assets

The built-in host plugin `official.assets` provides `assets@1` for generated illustrations, speech audio, and player-uploaded portraits. Plugins do not need to list it in `world.json`, and outside plugins can request `uses: ["assets@1"]` after consent.

- **Two-phase flow (`assets@1/reserve`, `put`, `fail`)**: call `assets@1/reserve` with `{ kind: "image" | "audio", label?, gameId? }` during a step to receive an opaque `asset-<id>` right away, then show a card with `image: id` (or a `sound` block with `asset: id`). Once bytes arrive later, call `assets@1/put` (base64 data) to mark the asset `ready`, or `assets@1/fail` if generation fails. Because the step already holds the id, late arrivals never land in the wrong step and undo, branches, restarts, and restores need no special handling.
- **Type, size, and serving limits**: files are validated strictly by magic bytes (allowing only PNG, JPEG, WebP up to 5 MB and MP3, WAV, OGG, WebM up to 15 MB, within the total store quota) and served at `/assets/<id>` only as `image/*` or `audio/*` with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'`. While `pending`, the web page displays a placeholder and swaps in the image automatically once `ready`.
- **Listing, deletion, and portrait uploads**: `assets@1/info`, `assets@1/list`, and player-only `assets@1/delete` expose stored media metadata and byte totals. In the web app, players can also upload portraits inside the Game Settings drawer (and add them to `official.scene`'s cast as an undoable step when `official.scene` is enabled).

## Dialogue narrator and Read nameplates

Worlds that play like a dialogue or visual novel can swap `main` from `official.narrator` to `official.narrator-dialogue` (a separate plugin behind `main@1` with the same `world` setting, prompt-cache-safe conversation prefix, and full `facts@1`/`review@1`/`after@1` support):

- **Plain-text dialogue lines**: `official.narrator-dialogue` instructs the model to write spoken lines as `Name: "..."` (one speaker per line) and narration on plain lines with no speaker prefix, so the command line and any other client read the story directly without special markup.
- **Nameplates and avatars in Read**: when `official.scene` (or any plugin emitting `view@1` `place: "scene"` cards) is active, the web page matches leading `Name:` / `Name:`-fullwidth lines against the present cast (`views.scene` cards after the backdrop card) and displays a speaker nameplate plus circular portrait avatar when an image is configured. Plain prose, unknown labels, and worlds without `scene` cast stay untouched.

Example world switching `main` to `official.narrator-dialogue` alongside `official.scene`:

```json
{
  "main": "official.narrator-dialogue",
  "plugins": ["official.narrator-dialogue", "official.bookkeeper", "official.scene"],
  "settings": {
    "official.narrator-dialogue": { "world": { "file": { "en": "world.en.md", "zh": "world.zh.md" } } },
    "official.scene": {
      "places": [{ "id": "pier", "name": "Mist Pier", "image": "myworld/pier.webp" }],
      "cast": [{ "id": "su", "name": "Su Yao", "image": "myworld/su.webp" }],
      "start": { "place": "pier", "present": ["su"] }
    }
  }
}
```

## Core memory and long-story compaction

- **Core memory (`official.journal`)**: the bookkeeper records durable facts, clues, and promises via `journal@1/note` with an optional `topic` (`"plot"`, `"people"`, `"world"`, or `"promise"`). Worlds may also declare up to 12 structured memory `blocks[]` (`{ id, name, hint? }`), which prompt the bookkeeper with each section's current text or empty hint and render as dedicated cards in the Memory panel alongside free notes. Notes reach the narrator through `facts@1`, and the panel stays hidden when no notes exist.
- **Immutable episode compaction (all 5 official narrators)**: full `talk`/`log` history in saved steps is always append-only and never truncated. When uncompacted conversation length reaches `compactAt` (default `24000` characters, at least 6 turn pairs), the narrator freezes roughly 60% of the oldest uncompacted turn pairs into an immutable episode summary (`purpose: "compact"`, structured into Events, Decisions & Promises, Open Threads, State Changes), keeping recent turns verbatim and resyncing live facts once. Each episode is sent as its own user/assistant pair so earlier episode prefixes remain byte-identical for KV-cache reuse across subsequent compactions; `official.narrator-cast` compacts each character's own visible history and oversized missed backlog strictly per actor.
- **Branch-safe full-history indexing (`history@1`)**: all 5 official narrators provide read-only `history@1/search` (multilingual NFKC + Latin/Cyrillic words + CJK bigrams/unigrams + exact phrase boost + episode TOC) and `history@1/expand` (O(range) slice expansion via `ctx.state.slice`). Reads run non-blocking against committed state even while a turn streams, never expose `system`/`[facts]`/private actor `secrets`, and strictly follow `/undo`, `/goto`, `fork`, and save restore (accessible via the Web topbar Search button or CLI `/search` and `/expand`).
- **Measuring compaction (`scripts/playtest.ts`)**: pass optional `--compact-at <chars>` to test long-story compaction; `summary.json` reports `compaction.events` (before/after prompt tokens, characters, message count, live facts, and notes) alongside `brokenPrefixes` and `forgottenBefore` / `forgottenAfter`.

## Gameplay packs and choosing plugins before start

Players can play any world with its own defaults in two clicks, or expand **Customize gameplay & plugins** on the home screen (or pass CLI flags) to start a world with a different gameplay preset or plugin combination:

- **Pure-data presets (`cli/gameplay.json`)**: defines named gameplay packs (`story`, `tabletop-rpg`, `visual-novel`, `chronicle`, `minimal`, `ensemble`, `gm`, `spectator`), each specifying `main` and `plugins[]` with localized titles and summaries in `cli/texts/`.
- **Exclusive slots**: narrator (`official.narrator`, `official.narrator-dialogue`, `official.narrator-cast`, `official.narrator-gm`, `official.narrator-spectator`) and combat (`official.combat` vs `official.combat-dnd`) are mutually exclusive; the UI shows them as radio groups and the server and CLI refuse conflicting pairs, untrusted external plugins, or empty plugin sets. Switching between official narrators automatically carries over the world's `world` prompt and strips unused plugin settings cleanly.
- **Command-line flags (`cli/play.ts`)**: use `--gameplay <pack>` (`story`, `tabletop-rpg`, `visual-novel`, `chronicle`, `minimal`, `ensemble`, `gm`, `spectator`), `--plugins <ids>` (comma-separated or repeatable), and `--without <ids>` when starting a new game. Extensions whose target plugins are turned off are filtered cleanly instead of failing startup.

## Other ways of playing

Three official narrator plugins sit behind the same `main@1` contract as `official.narrator`, keeping `official.time`, `official.sheet`, `official.plot`, `official.bookkeeper`, `official.scene`, undo, branches, and saves working unchanged:

- **Character voices (`official.narrator-cast`)**: each speaking character answers in its own `model@1` call (`purpose: "actor"`) with its own append-only history (prompt-cache safe) and outputs plain `Name: "..."` lines that render with Read nameplates and Stage view when paired with `official.scene`. Configure `cast[]` (`id`, `name`, optional `aliases[]`, `voice`, `rules[]`, `secrets[]`) or let present characters inherit `voice`, `rules`, and private per-actor `secrets` directly from `official.lore` via `lore@1/profiles`. Players can tune `maxSpeakers` (`1..4`, default `2`) and `strategy` (`"mention"`, `"round-robin"`, or `"smart"` using optional `decision@1` with automatic `"mention"` fallback). When `official.scene` is enabled, only currently present cast members speak and each actor only hears lines spoken while present. If one character call fails, the remaining speakers still complete the turn.
- **Game Master (`official.narrator-gm`)**: swaps roles so the player narrates scenes, threats, and world events while the model plays the protagonist or party defined in `party` (plus `world`).
- **Spectator (`official.narrator-spectator`)**: advances the story autonomously while letting the player nudge events or tap `Continue story`. When `official.narrator-spectator` is active on the web page, a compact bar appears above the composer with `Continue`, a bounded turn count (`1..20`, default `3`), `Auto-advance`, live remaining count, and `Stop` (halting immediately on `Stop`, errors, `focus` choices, manual input, undo, edit, or leaving). In the CLI (`cli/play.ts`), `/auto [count]` advances `1..20` turns (default `3`) and stops on `Ctrl+C`, errors, or `focus` choices. Worlds without `official.narrator-spectator` never show the web auto-advance bar.

Example `world.json` swapping `main` to `official.narrator-cast`:

```json
{
  "main": "official.narrator-cast",
  "plugins": ["official.narrator-cast", "official.scene", "official.time"],
  "settings": {
    "official.narrator-cast": {
      "world": { "file": { "en": "world.en.md", "zh": "world.zh.md" } },
      "maxSpeakers": 2,
      "strategy": "mention",
      "cast": [
        { "id": "su", "name": "Su Yao", "aliases": ["Clerk"], "voice": "Measured harbor clerk." },
        { "id": "lin", "name": "Captain Lin", "aliases": ["Lin"], "voice": "Blunt smuggler." }
      ]
    }
  }
}
```

## Semantic agents, ongoing states, and role-pack actors (`agent@1`, `watch@1`, `signals@1`)

Covel splits agent-driven semantics cleanly into two small reusable layers while keeping domain execution authority inside each owning plugin (and keeping the kernel unchanged):

1. **Shared semantic agent (`official.agent` / `agent@1`)**: provides `agent@1/judge` (batched multiple-choice semantic verdicts with `null` for uncertain) and `agent@1/act` (bounded, deduplicated tool proposals from a caller-supplied tool list). Every request separates `[authoritative_state]`, `[context]`, and `[untrusted_input]` so player utterances alone cannot assert completed quests or cleared conditions. `official.agent` never holds `kernel.useTool`, and external plugins requesting `agent@1` are flagged in Permissions as cost-bearing.
2. **Ongoing natural-language states (`official.watch` / `watch@1` + `signals@1`)**: stores dynamic public ongoing states—character conditions, restrictions, absences, scene/place/world conditions, alerts, or Pack Studio requirements—in keyed `Step` state (so undo, branches, forks, and restores work automatically), created and evolved at runtime without requiring world-pack predefinition. `watch@1/list({ scope: "player", extra })` resolves multilingual player targets, player names (`persona@1/name` provided by `official.character`/`official.persona`), current `place`/`placeName` (excluding hidden sheet values), `"world"`, equipped items, and extra targets once for every consumer. Recommended plugin order in `plugins[]` is **`official.plot` → `official.time` → `official.watch`** (with optional `official.actors` after `official.watch`): this evaluates the current turn's plot conditions before the clock ticks, then batches semantic review of active states via `agent@1/judge` (0 calls when empty, rotating with a persisted cursor on large boards, skipping states freshly created in the same turn, blocking direct `model` `watch@1/resolve` and staging ordinary `model` updates for `after@1` verification and checking clock deadline changes immediately when `autoReview` and `official.agent` are active) and emits synchronous transactional `signals@1/changed` notifications. Because `watch@1/review` can invoke `agent@1`, both `agent@1` and `watch@1` are flagged in Permissions as cost-bearing. Hidden plot conditions and character secrets stay inside `official.plot` and `official.lore`, never in `official.watch`.
3. **Cross-plugin adoption**:
   - `official.combat-dnd` queries `watch@1/list({ scope: "player", extra: foeNames })` once at `main@1/takeOver` via `agent@1/judge` to determine usable equipped weapons (`combat@1/attack` optional `weapon`) and per-foe attack advantage/disadvantage/blocked status, caching confirmed rulings until a relevant change. Rest can help a temporary player-scoped watch with `endWhen` when automatic review is active.
   - `official.checks` queries `watch@1/list({ scope: "player", extra: person ? [person] : [] })` on `check@1/attempt` and runs one `agent@1/judge` call only when relevant watches exist and the check system supports edge, applying advantage/disadvantage and surfacing the active state reason on the check card and handoff event.
   - `official.items` applies declared cures directly. For other items it requests a player-scoped review after `items@1/use`, whether called by the player or the bookkeeper. This includes the consumed item even after the last copy leaves the bag.
   - `official.plot` verifies open `when` conditions in `after@1` using separate isolated `agent@1/judge` batches for public goals and hidden events, preventing prompt-hijack self-completion while deterministically enforcing prerequisites and rewards.
   - Pack Studio (`official.studio`) loads `official.agent` and `official.watch` in its isolated kernel to track persistent authoring requirements (`track_requirement`) and reviews them once at the end of an editing turn only after deterministic pack validation passes. `world-author@1/classify` reuses `agent@1/judge` for pack-kind and gameplay recognition.
4. **Optional role-pack actors (`official.actors`)**: opt-in autonomous characters or organizations that combine with any narrator mode (`official.narrator`, `official.narrator-dialogue`, `official.narrator-cast`, etc.). Actors wake on scene presence or queued `signals@1/changed` triggers (0 LLM calls during signal dispatch, sequential in `after@1`, capped by `maxPerTurn`), read only their own `lore@1/profiles` secrets and private memory, never receive on-scene prose while absent, and execute validated actions strictly through domain contracts (for example, merchant `offer_item` quotes only authoritative configured `inventory[]` entries without charging gold directly).

### Deadlines and absences

To set up an ongoing state at the start, add it to `official.watch.initial[]`. During play, `watch@1/publish` accepts the same fields. For example, Haruka Academy has six clock parts a day. Starting at `elapsed: 0`, two days of leave end at part 12. Track the fever separately so it can outlast the leave.

```json
{
  "official.watch": {
    "initial": [
      {
        "id": "mio-leave", "target": "kamishiro-mio", "state": "On sick leave",
        "absentFrom": ["classroom-2b", "literature-clubroom"],
        "expiresAt": { "elapsed": 12 }, "endWhen": "The school approves an early return"
      },
      { "id": "mio-fever", "target": "kamishiro-mio", "state": "Has a fever", "endWhen": "Her temperature returns to normal" }
    ]
  }
}
```

- `expiresAt` takes one **absolute** counter. Add the duration to `elapsed` from `time@1/now`, or use `{ "turn": 7 }` to end after the seventh player passage completed while `official.watch` is active. The opening, handoffs and combat actions do not increment the turn counter. Elapsed deadlines need a running world clock.
- Reaching or skipping past a deadline emits one `expired` signal even with `autoReview: false` or no agent. A separate `endWhen` allows an evidence-based early ending. Omit it for a timer alone.
- To extend leave, publish the same id, target and state with a later `expiresAt`. Omitted optional fields are preserved. Use `expiresAt: null` to cancel the deadline or `absentFrom: []` to lift only the location restriction.
- With automatic review, a change to an existing clock deadline is verified before the next action. If time has already advanced past the deadline in this passage, the original restrictions apply again only after confirmation. A rejected or uncertain extension leaves the original deadline in force.
- An edit queued before a time skip cannot revive a state that expired during the skip. To extend that state, use its id and supply a new `expiresAt`. Later treatment can still satisfy an independent `endWhen` regardless of the extension decision.
- For a separate occurrence, omit `id` to generate a new one. If a remedy needs the same stable id, use `{ "id": "venom", "newOccurrence": true, "target": "player", "state": "Bitten again" }`. This starts a fresh record with no inherited fields and cannot overwrite an active watch.
- `maxActive` limits ordinary narrative records. Gameplay-managed records such as persistent poison remain available even when that list is full. Only gameplay plugins can mark a record `managed` or clear such a record.

## Music by scene and mood

Include `official.music` alongside `official.scene` (or any plugin exposing `scene.place`, `scene.mood`, or `part` via `values@1`) to match looping background audio tracks to the current scene:

```json
{
  "official.music": {
    "tracks": [
      { "id": "default", "asset": "myworld/calm.ogg" },
      { "id": "pier-night", "place": "pier", "time": "Night", "asset": "myworld/fog-night.ogg" },
      { "id": "vault-tense", "place": "vault", "mood": "tense", "asset": "myworld/pulse.ogg" }
    ]
  }
}
```

- **Matching rules (`tracks[]`)**: each entry accepts optional `id`, `title`, `place`, `mood`, `time`, and `tags[]` (matched case-insensitively), required `asset` (either `"<world-id>/<file>.(ogg|mp3|wav|webm)"` next to `world.json` or an `official.assets` id `"asset-..."`), and optional `loop` (default `true`). Specificity scores `place` (4) + `mood` (2) + `time` (1); the highest score wins, ties keep the earlier entry, and unmatched scenes stay silent. `tracks[]` supports mid-game growth in extensions and running games.
- **Agent & player switching (`music@1`)**: players (via the topbar Soundtrack menu), `official.bookkeeper`, and any plugin consuming `music@1` can inspect `music@1/current`, switch tracks or trigger one-shot cues via `music@1/play({ track?, tag?, once? })`, silence BGM via `music@1/silence`, or hand control back to scene matching via `music@1/auto`. Runtime audio-generator plugins can also register generated `asset-...` tracks via `music@1/register` (and tag stored media in `assets@1`). Master browser volume and mute remain strictly client-side (never exposed to agents).
- **Audio serving & playback**: the web server serves world `.ogg`, `.mp3`, `.wav`, and `.webm` files under `/worlds/<id>/<file>` with matching `audio/*` MIME types and `X-Content-Type-Options: nosniff`; external URLs and path traversal are rejected. Sound is off by default until enabled via the topbar sound control or **Settings -> Sound**, keeping browsers quiet until opted in and leaving the CLI and worlds without `official.music` unaffected. One-shot `sound` blocks (`loop: false`) play only on live steps and never replay on reload or undo.

## Creating, revising and translating a world pack by talking

You can author, revise, and translate pure-data world packs inside your packs folder (`~/.covel/packs/`) from either the command line or the web Home screen without writing code:

```sh
node cli/pack.ts create "A brass observatory above a canyon of clouds" --id cloud-lens --gameplay chronicle --language en
node cli/pack.ts revise cloud-lens "Add a cracked bronze telescope facing north"
node cli/pack.ts translate cloud-lens zh
node cli/pack.ts check ~/.covel/packs/cloud-lens
```

- **Pure data only, verified by `checkPack`**: `official.world-author` calls `model@1` (`purpose: "author"`) and writes only `world.json` plus `.md` and `.json` data files — never `.ts` or `.js` code. Every draft is staged in a temporary folder and validated with `cli/pack.ts check` (including bilingual structure/reference parity and a full demo opening + player turn) before being committed atomically; failed drafts write nothing and leave existing packs untouched.
- **Safety boundaries**: built-in worlds under `worlds/`, symlinks, path traversal, and packs containing plugin code cannot be overwritten or edited. On the web server, the **Create world**, **Revise world**, and **Translate world** controls appear only in private mode with a configured packs folder and are disabled in public mode. For interactive conversational authoring, remixing, live preview, and validation of worlds, themes, and sandboxed plugins together, open **Pack Studio** (`official.studio`) from the home screen (private mode only).

## World editor

Any pure-data world pack inside your packs folder also offers an **Edit world** button on the Home screen (private mode only; built-in worlds and packs containing plugin code stay read-only):

- **Schema-driven forms**: the editor loads the world's metadata, enabled plugins, and resolved per-language settings together with each plugin's JSON Schema (the same schemas and form renderer used by plugin settings), so editing narrator prompts, style defaults, time clocks, sheets, plots, lore, and other official plugins requires no custom per-plugin forms.
- **Live check and atomic save**: clicking **Check** stages the edited pack in an isolated temporary folder and runs `cli/pack.ts check` (`checkPack`) across all languages without modifying disk; clicking **Save** validates through `checkPack` and swaps the pack atomically only when zero problems remain, reloading the server immediately so the edited world is ready to play.

## Decision models & Vercel AI Gateway (`decision@1`)

Host plugin `official.models` provides `decision@1/decide` (`effect: "write"`, never callable from `view@1`) for fast structured judgements over shared `state` alongside the `"vercel"` provider (`Vercel AI Gateway`, default URL `https://ai-gateway.vercel.sh/v4/ai`):

- **Provider & task configuration**: configure an `"openai"`, `"anthropic"`, `"google"`, or `"vercel"` provider in `models.json` or **Settings → Models**, then assign the optional `"decision"` task (or a custom `purpose`). `"openai-compatible"` endpoints are refused with `not_allowed`, and `decision@1/decide` resolves `text[purpose]` → `text.decision` without ever falling back to `text.default`. Test decision-only models directly via `POST /models/test` with `kind: "decision"` (the inline Decision test button in **Settings → Models**).
- **Questions & answers**: pass `{ purpose?, state, questions }` where each question key maps to `choice` (`instructions`, `criteria` map), `score` (`instructions`, `criteria` list of `>= 2`), or `boolean` (`instructions`, optional `criteria: { true?, false? }`). Returns `{ model, answers, usage }` with typed `choice`, `score`, `boolean`, or `refusal` answers. `official.model-demo` supplies a deterministic offline fallback for tests and demo mode.

## Multimodal media (`official.media-models`: `speech@1`, `transcribe@1`, `image@1`)

Speech synthesis, voice transcription, and image generation are strictly opt-in—never triggered automatically per turn unless the player explicitly toggles Stage Read Aloud, records voice input, or requests an illustration:

- **Provider & task configuration**: configure `"openai"`, `"openai-compatible"` (e.g. DashScope/Qwen `compatible-mode/v1`, local Whisper/Kokoro/ComfyUI gateways), `"google"`, or `"vercel"` providers in `models.json` or **Settings → Models**, then assign optional `"speech"`, `"transcribe"`, and/or `"image"` tasks. None of them fall back to `"default"`; leaving a slot blank keeps that capability off. Host plugin `official.media-models` routes all three contracts (`speech@1`, `transcribe@1`, `image@1`) through a unified provider adapter registry for in-kernel calls (custom hosts wiring `createKernel` directly may supply an alternate host provider), while the Web `/speech`, `/transcribe`, and `/image` UI endpoints call the server's configured `models.json` media provider directly so UI buttons never append steps to save history.
- **Expressive speech (`speech@1/speak`) & Stage live narration**: accepts optional `emotion`, `instructions`, `speed`, and `language` (degrading cleanly without `instructions`/`speed` on strict `openai-compatible` gateways that reject extra fields). Inline tone tags such as `[whisper]` / `[tense]` / `[tone: ...]` are stripped from Stage subtitles and forwarded as vocal delivery instructions. In Stage mode, toggling **Read aloud** reads settled lines with automatic next-line prefetch and 25% BGM ducking.
- **Voice input (`transcribe@1/transcribe`, `POST /transcribe`)**: validates raw audio magic bytes strictly (`wav`, `mp3`, `ogg`, `webm`, `m4a`/`audio/mp4`, up to 10 MB), scrubs provider keys/proxy credentials from errors and transcripts, and exposes a composer microphone button when `"transcribe"` is configured (hidden in demo and public modes).
- **Tagged pictures (`image@1/generate`, `POST /image`)**: validates PNG/JPEG/WebP up to 5 MB (never SVG or HTML), supports optional `tags[]` stored on `assets@1`, and supports `async: true` two-phase `pending` -> `ready` live placeholder swaps without mutating history, undo, or branches.

## Installing packs

Install, update, and remove Covel packs from local ZIP archives, GitHub repositories, or trusted catalogs from the command line or **Settings -> Install packs**:

```sh
node cli/pack.ts install ./my-world.zip --id my-world
node cli/pack.ts install covel-ai/example-pack@main --subpath packs/example
node cli/pack.ts install "https://api.covel.cc/v1/catalog?kind=worlds&status=indexed&limit=24" --entry example-world
node cli/pack.ts update my-world
node cli/pack.ts update my-world --zip ./my-world-next.zip
node cli/pack.ts remove my-world
node cli/pack.ts sources add github:author/*
```

- **Trusted sources**: `github:covel-ai/*`, `https://api.covel.cc`, `https://plugins.covel.cc`, and `https://worlds.covel.cc` are trusted by default; other GitHub owners/repos or catalog origins must be explicitly added (`sources.json` beside `trusted.json`). Browse the official directories from **Settings -> Install packs**, or paste a trusted `/v1/catalog` API URL or static `catalog.json` URL.
- **Catalog JSON format**: a catalog may return a top-level JSON array or an object containing `entries`, `packs`, or `items` (with bounded `nextCursor` pagination, up to 20 pages and 2 MiB per page). Each installable entry provides `id` (or `key` / `slug`), `title` (or `name`), optional `summary` (or `description`), `version`, `kind`, and either a direct `archiveUrl` (`downloadUrl` / `url`, optional `sha256` / `zipSha256`) or a `github` spec (`repo`, `owner/repo[@ref][#subpath]`, with optional `ref` and `path` / `subpath`). When multiple entries share an `id`, pass the unique entry `key` with `--entry <key>`. Legacy V1 catalog exports without `archiveUrl` or `github` are shown as incompatible (`Unsupported archive format`) and cannot be installed:

```json
{
  "entries": [
    {
      "id": "lantern-island",
      "title": "Lantern Island",
      "summary": "A coastal mystery world.",
      "archiveUrl": "/archives/lantern-island-1.0.0.zip",
      "sha256": "<64-hex-sha256>"
    },
    {
      "id": "harbor-dice",
      "title": "Harbor Dice",
      "github": "covel-ai/example-packs@main#packs/harbor-dice"
    }
  ]
}
```

- **Safe unpacking and V1 refusal**: ZIP archives (up to 20 MiB compressed, 10 MiB per file, and 25 MiB unpacked) unpack into a fresh temporary folder first, rejecting path traversal, symlinks, encrypted entries, and size bombs. Covel V1 packs (`world.yaml`, `world.yml`, `WORLD.md`, `PLUGIN.md`, or V1 `manifest.json` keys) are recognized statically and refused with a clear notice.
- **Consent before execution**: installing or updating a pack never runs plugin code. Any installed plugin remains untrusted (or flips to `changed` on code update) until reviewed and granted consent via `node cli/pack.ts trust <id>` or **Settings -> Permissions**. Removing a pack also revokes its stored consent.
