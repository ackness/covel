# World Pack Guide

A Covel world is a portable folder containing `world.json`, Markdown prompts, JSON data files, and optional images, audio, and CSS. No TypeScript code is required to build a rich playable world.

## Start from the first decision

Read your setting once for what the player knows at minute zero: where they stand, what just shifted, and one open choice they can make now. Then list everything that can change during play and assign **one owner** to each:

- Coins and gear → [`official.items`](mechanics/world-systems.md#items-equipment-consumables-trading-officialitems)
- Trust, health, tide stage, or clocks → [`official.sheet`](mechanics/state-and-plot.md#numbers-stages-health-world-rules-officialsheet)
- Road reopening on Day 6 or a hidden betrayal → [`official.plot`](mechanics/state-and-plot.md#plot-points-quests-stages-deadlines-officialplot)
- Calendar dates and parts of day → [`official.time`](mechanics/state-and-plot.md#world-time-custom-calendars-officialtime)
- Poison, sick leave and temporary restrictions → [`official.watch`](mechanics/agents-and-actors.md#deadlines-and-absences)

Copy [`templates/world`](../templates/world/world.json) into `~/.covel/packs/` to start fast (folder names become pack IDs—use letters, digits, hyphens, and underscores):

```sh
pnpm install --frozen-lockfile
mkdir -p ~/.covel/packs
cp -R templates/world ~/.covel/packs/pass
```

Four complete bilingual worlds ship in the repo as living references:

| World | Theme | Highlighted mechanics |
| --- | --- | --- |
| [`mistport`](../worlds/mistport/world.json) | `ink-mist` | Tide clock `time`, `scene` + 7 cast, `relations`, `rules`, `percentile` 1d100 `checks`, `music` |
| [`lantern-barrow`](../worlds/lantern-barrow/world.json) | `lantern-chronicle` | Point-buy `character`, `combat-dnd`, `scene`, `relations`, `music` |
| [`last-train`](../worlds/last-train/world.json) | `midnight-dossier` | `time`, failure clocks & `harder` `checks`, `relations`, `scene`, `music` |
| [`haruka-academy`](../worlds/haruka-academy/world.json) | `breeze-stage` | `narrator-dialogue`, day/night `scene`, `affinity`, `time`, `relations`, keepsake `items`, `music` |

## World manifest (`world.json`)

Every standalone world requires `title`, `main`, and `plugins`. Put each plugin's config under `settings` using its full ID, and remove unused settings when you remove a plugin.

```json
{
  "title": { "en": "The Pass", "zh": "山口" },
  "summary": { "en": "A snowbound mountain post with one sack of coal left." },
  "cover": "cover.webp",
  "gallery": ["cover.webp", "pass-dusk.webp"],
  "cast": [{ "name": { "en": "Old Hal", "zh": "老哈尔" }, "image": "hal.webp" }],
  "theme": "lantern-chronicle",
  "style": "style.css",
  "themeSettings": { "chronicleRules": true, "lanternGlow": 20 },
  "themePresets": { "gallery": { "tone": "limestone" } },
  "main": "official.narrator",
  "first": "official.character",
  "plugins": ["official.character", "official.narrator", "official.bookkeeper", "official.sheet", "official.plot"],
  "settings": {
    "official.narrator": { "world": { "file": { "en": "world.en.md", "zh": "world.zh.md" } } }
  }
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `title` | Yes | Localized display title map (`{ "en": "...", "zh": "..." }`). |
| `summary` | No | Localized short pitch shown on the world selector card. |
| `cover` | No | Cover filename beside `world.json` (`.webp`, `.png`, or `.jpg`). |
| `gallery` | No | Up to `24` scene filenames beside `world.json` (`.webp`, `.png`, or `.jpg`) cycled by gallery-enabled Home themes. |
| `cast` | No | Up to `8` preview entries (`{ name, image }`) shown on the home selector card. |
| `theme` / `style` / `themeSettings` / `themePresets` | No | Bound Theme Pack ID, optional world CSS file loaded after the theme, up to `32` setting overrides for the bound theme, and up to `16` per-theme setting presets (`{ "<theme-id>": { ... } }`) applied whenever that theme is active. See [Theme Packs](themes.md). |
| `main` | Standalone | Starting `main@1` narrator ID (e.g. `official.narrator`). Omit only when using `extends`. |
| `first` | No | Optional setup plugin run before `main` (typically `official.character`). |
| `plugins` | Standalone | Ordered list of enabled plugin IDs. For semantic review, order `official.plot` → `official.time` → `official.watch` → `official.actors`. |
| `pluginSources` | No | Up to 32 external game plugin IDs and their GitHub sources. Players confirm each download. |
| `extends` | Extension | Base world folder ID when creating an add-on pack (see below). |
| `settings` | No | Map of `<plugin-id>` → validated plugin settings object. |

## Bundling plugins with a world

A world or extension can include up to 32 game plugins under `plugins/`. Each child folder needs its own `plugin.json` and `index.ts`. Keep translations in each plugin’s `texts/` folder. Only plugin directories are allowed here. Symlinks, loose files, nested worlds, themes and further bundles are rejected. Host plugins (`scope: "host"`) must be installed separately.

```text
harbor/
  world.json
  plugins/
    forecast/
      plugin.json
      index.ts
      texts/
    routing/
      plugin.json
      index.ts
```

Covel appends children to the starting selection in folder order, skipping IDs already in `plugins`. To enable an optional root game plugin, list it explicitly in `plugins`. Use unique IDs across packs. Each plugin runs in its own sandbox and needs separate consent. Updating one child preserves consent for unchanged siblings.

To offer separate downloads, include these fields in `world.json`. Use plugin IDs outside the reserved `official.` namespace and trusted GitHub sources of up to 512 printable ASCII characters without spaces. Pin a commit for reproducible downloads.

```json
{
  "plugins": ["official.narrator", "ann.mail"],
  "pluginSources": {
    "ann.mail": "example/mail@v1#mail",
    "ann.tools": "https://github.com/example/tools/tree/v1/workshop"
  }
}
```

Here `ann.mail` is required because the starting selection includes it. Players may skip `ann.tools` or select it as an additional plugin when starting a game. Listing a source never triggers a download. Players can confirm in **Settings → Install packs** or run `covel pack fetch-plugin harbor ann.mail`, review the source and type `yes`. The download must contain a single standalone game plugin with the requested ID. Authorize execution separately in **Permissions** or with `covel pack trust ann.mail`.

## Files, assets & localization

Keep `world.json` readable by splitting large settings into sibling files:

- **External file reference**: `{"file":{"en":"world.en.md","zh":"world.zh.md"}}`. `.json` files load structured values (arrays or objects); other files load raw text. File references cannot nest.
- **Image reference**: `{"image":"keeper.webp"}` for `official.lore` and `official.scene` settings. Keep image files beside `world.json` so `cli/pack.ts check` verifies every file exists across all languages.
- **Translation rules**: translate player/model prose, names, and stage names used inside `if` conditions. Keep all `id`s, array order, references, `months[].days`, numeric bounds, and image filenames identical. Missing translations fall back from exact tag to region/script variant, base language, then English (preferring the named script when specified). The four bundled worlds ship English and Chinese content, so Japanese and Russian UIs fall back to English for world prose and choices.
- **Off-stage character stability**: keep a one-line identity skeleton for every key NPC in `world.md` (or mark their `official.lore` entry `always: true`) so narrators never invent conflicting traits before a character enters a scene.

## Extensions & mid-game additions

To extend an existing world without duplicating it, create a folder such as `~/.covel/packs/visitors/` containing a `world.json` with `extends`:

```json
{
  "title": { "en": "Visitors" },
  "extends": "mistport",
  "settings": {
    "official.lore": {
      "entries": [
        { "id": "piper", "name": "Piper", "text": "Piper repairs the tide bell." }
      ]
    }
  }
}
```

Extensions can enable extra plugins and append **fresh IDs** to growing lists (`grows: true`, such as lore entries, sheet values, plot points, scene places/cast, music tracks, relations, checks, preset foes, initial watches, and actors). Existing entries can never be edited or removed mid-game because plugins remember reached IDs in step history. Saves snapshot their starting settings—start a new game after editing a pack.

## Keeping secrets safe

Put a secret reveal solely in a secret plot point's `tell` field:

- Omit `quest` and `goal`.
- Pick an innocuous `id` (use `"ropes"`, not `"ferryman-betrayal"`).
- Write observable evidence in `when` (`"The player finds cut hemp fibers under the ferry dock"`).
- Keep the answer out of `world.md`, lore entries, hidden value names, titles, and opening instructions—even *"do not mention who cut the ropes"* leaks the surprise to the model.

Check [Plugin & Visibility Matrix](reference/plugins.md#field-visibility-matrix) whenever you are unsure whether the player, narrator, or bookkeeper reads a field.

## Check, play & troubleshooting

Run with the standalone `covel` CLI (or `export PATH="$PWD/bin:$PATH"` from a source checkout; pure-data worlds need no `trust` step):

```sh
covel pack list
covel pack check ~/.covel/packs/pass
covel play --demo --new --world pass --language en
# Test an extension layered on top of a bundled world:
covel play --demo --new --world mistport --with visitors
```

`covel pack check` prints `OK: <folder>` on success after validating schemas, cross-language references, images, and running one demo opening + player turn. Restart `web/serve.ts` to refresh newly added packs.

| Error message | What to fix |
| --- | --- |
| `duplicate id` or `already has` | Assign a unique ID to every list entry. |
| `Several plugins provide value day` | Keep one owner and remove the duplicate counter. |
| `unknown value` or `unknown stage` | Match provider ID and translated stage spelling exactly. |
| `quest and goal belong together` | Provide both `quest` and `goal`, or omit both for a secret. |
| `has no text "today"` | Verify the translation key exists in `texts/en/`. |

For deeper mechanics, continue to [Sheet, Plot & Time](mechanics/state-and-plot.md), [Checks & Combat](mechanics/checks-and-combat.md), [Items, Lore & Relations](mechanics/world-systems.md), [Scene, Music & Media](mechanics/stage-and-media.md), [Agents & Actors](mechanics/agents-and-actors.md), or [Writing Sandboxed Plugins](plugins.md). To generate or edit worlds conversationally, see [Installing & Authoring Packs](packs.md).
