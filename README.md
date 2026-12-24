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

A provider is any OpenAI-compatible address, and `key` is the *name* of the environment variable that holds the key, never the key itself. `default` tells the story. `judge` finds out what the story changed in the game and `suggest` proposes what to do next; what is left out uses the same model.

All games are in `~/.covel-v3/games.db`; the web page and the command line share them.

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

Copy a folder in `worlds/`, give it a name of letters, digits, `-` and `_`, and the page offers it. `mist-harbour` is the smallest one, `mistport` uses everything. `world.json` says which plugins take part and what they need to know:

| Plugin | What the world gives it |
| --- | --- |
| `official.narrator` | `world`: what is always true, and the opening |
| `official.lore` | `entries`: people, places and things, told to the narrator when they first come up |
| `official.sheet` | `values`: numbers and stages, each with the rule for when it changes |
| `official.plot` | `points`: goals of quests the player sees, and secrets the narrator learns when they are due |
| `official.bookkeeper`, `official.journal`, `official.guide`, `official.combat` | nothing; `guide` suggests what to do next and costs one more short request per passage |

A point of the plot happens when a model finds its `when` in the story, when its `if` fits the values, or when both do:

```json
{ "id": "cross", "quest": "Over the river", "about": "What the player knows about it.", "goal": "Cross the bridge", "when": "The player has crossed the bridge." },
{ "id": "flood", "if": { "tide": ["flood"], "trust": { "min": 3 } }, "tell": "The bridge is gone.", "cancels": ["cross"] }
```

A point with `quest` and `goal` is shown, one without is a secret. `tell` is what the narrator learns once it has happened, `after` names points that come first. Players also take on quests of their own in the story; nothing has to be prepared for that.

`{ "file": { "en": "en.md", "zh": "zh.md" } }` stands for a file in the language of the game and `{ "image": "name.webp" }` for a picture. A game keeps the world as it was when it started.

The development design is in [dev/design.md](dev/design.md).
