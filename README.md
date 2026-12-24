# Covel V3

A very small kernel plus plugins that can be replaced at any time. You play on a web page or in the command line: a model tells the story, rules decide the fights.

You need Node 26 and pnpm.

```sh
pnpm install
node web/serve.ts        # then open http://localhost:3300
```

Without a model the answers are fixed, enough to try the program. To set one up, write `~/.covel-v3/models.json`:

```json
{
  "providers": { "main": { "url": "https://example.com/v1", "key": "MY_MODEL_KEY" } },
  "text": { "default": "main/some-model", "judge": "main/a-fast-model" }
}
```

A provider is any OpenAI-compatible address, and `key` is the *name* of the environment variable that holds the key, never the key itself. `narrate` tells the story, `judge` finds out what the story changed in the game and `suggest` proposes what to do next; what is left out uses `default`.

All games are in `~/.covel-v3/games.db`; the web page and the command line share them.

Choose extensions before you begin, or use **Adjust** to add one later or switch plugins on and off. With a model, describe a person, place or goal there, or type `/add` followed by your idea in the command line. Review the proposed details and confirm to add them to the story. Undo takes back a change just like any other action.

## Playing from elsewhere

The page only answers on this computer. To reach it from your phone, set a password and put a tunnel in front:

```sh
COVEL_PASSWORD=... node web/serve.ts
cloudflared tunnel --url http://127.0.0.1:3300
```

The browser asks for a name and the password; any name will do. Everybody with the password sees and plays the same games.

## In the command line

`node cli/play.ts` needs no browser. Type what you say or do. When numbered options appear, enter a number. `/undo` goes back, `/retry` tries again, `/quit` leaves.
Use the same `--game` name to go on later, or `--new` to start another one.

## Languages

The page follows your browser and has a menu to change the language; the command line follows your system, or `--language ja`. A story is written in the language it was started in. Buttons, fight messages and hints use the language you choose now, and you can change that at any time.

Adding a language to a plugin needs no code. Next to `en/` in its `texts/` folder, make a folder named after the language tag, such as `fr` or `pt-BR`, and translate the texts in it. Whatever is missing is shown in English.

## Your own world

Copy a folder from `worlds/` into `~/.covel-v3/packs/`, give it a new name using letters, digits, `-` and `_`, and restart the server. Use `--packs <folder>` to look elsewhere. `mist-harbour` is the smallest one, `mistport` uses everything. `world.json` says which plugins take part and what they need to know:

| Plugin | What the world gives it |
| --- | --- |
| `official.character` | `questions`: what the player chooses before the story begins, each option with words for the player (`about`), for the narrator (`tell`) and `items`; it needs `"first": "official.character"` in `world.json` |
| `official.narrator` | `world`: what is always true, and the opening |
| `official.lore` | `entries` for people, places and things. The narrator learns them when first mentioned or from the next passage if the entry has `always: true` |
| `official.sheet` | `values`: numbers and stages, each with the rule for when it changes |
| `official.plot` | `points`: goals of quests the player sees, and secrets the narrator learns when they are due |
| `official.items` | `start`: what the player carries at the beginning, money included |
| `official.author`, `official.bookkeeper`, `official.journal`, `official.guide`, `official.checks`, `official.combat` | nothing; `guide` suggests what to do next and costs one more short request per passage; `checks` rolls dice when the player tries something that may fail, belongings, strengths and wounds count |

A point of the plot happens when a model finds its `when` in the story, when its `if` fits the values, or when both do:

```json
{ "id": "cross", "quest": "Over the river", "about": "What the player knows about it.", "goal": "Cross the bridge", "when": "The player has crossed the bridge." },
{ "id": "flood", "if": { "tide": ["flood"], "trust": { "min": 3 } }, "tell": "The bridge is gone.", "cancels": ["cross"] }
```

A point with `quest` and `goal` is shown, one without is a secret. `tell` is what the narrator learns once it has happened, `after` names points that come first. Players also take on quests of their own in the story; nothing has to be prepared for that.

`{ "file": { "en": "en.md", "zh": "zh.md" } }` stands for a file in the language of the game and `{ "image": "name.webp" }` for a picture. A game keeps the world as it was when it started.

To extend Mistport, make a folder named `visitors` there and give it this `world.json`. An extension can switch on more plugins and append to lists that allow additions. Give new entries their own ids.

```json
{
  "title": { "en": "Visitors" },
  "extends": "mistport",
  "settings": { "official.lore": { "entries": [
    { "id": "piper", "name": "Piper", "text": "Piper repairs the tide bell." }
  ] } }
}
```

```sh
node cli/pack.ts list
node cli/pack.ts check ~/.covel-v3/packs/visitors
node cli/play.ts --new --world worlds/mistport --with ~/.covel-v3/packs/visitors
```

`check` tries the opening in each language with fixed answers and prints only problems. The same folder can hold a theme or a plugin. **Plugins run with full rights on your computer.** Review the code before running `node cli/pack.ts trust ann.weather` with its id. Changes to the code require fresh consent. Restart the program to pick up changes.

## Themes

The web page supports interchangeable theme packages in `themes/<id>/`. Each theme is data only — no scripts:

- `theme.json`: `{ "title": { "en": "...", "zh": "...", "ja": "..." } }`
- `theme.css`: loaded after `web/page/style.css` (the default Nocturne look), so it only overrides what differs. Optional pictures and fonts placed beside it are served at `/themes/<id>/<file>`.

A world can bind a theme and adapt it by adding `"theme": "stage"` and `"style": "style.css"` (file name only) to `world.json`. The world stylesheet loads after that theme and is skipped whenever the player picks a different theme from the header menu.

Themes and world stylesheets style the page through its custom properties (`--ground`, `--text`, `--muted`, `--accent`, `--accent-2`, `--em-color`, `--good`, `--danger`, `--surface`, `--raised`, `--line`, `--line-strong`, `--hover-bg`, `--focus-ring`, `--card-shadow`, `--gutter`, `--radius`, `--story-width`, `--panel-width`, `--sans`, `--serif`, `--display`, and related surface/scrim tokens), its classes (`.backdrop`, `.home`, `.hero`, `.action`, `.games`, `.worlds`, `.game`, `.reading`, `.story`, `.to-end`, `.prose`, `.said`, `.editing`, `.stop`, `.message`, `.focus`, `.ideas`, `.choices`, `.card`, `.more`, `.group`, `.drawer`, `.row`), `data-state` on `<html>` (`working`, `choice`, `failed`, `idle`), `data-trend` on `.row` and `progress` (`up`, `down`), and `data-plugin="<id>"` on every block and folded group in the side panel and focus area (such as `official.sheet`, `official.plot`, `official.items`, `official.lore`, `official.journal`, `official.combat`, `official.guide`). Leave unknown plugins visible.

The development design is in [dev/design.md](dev/design.md).
