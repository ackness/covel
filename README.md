# Covel V3

> **In development:** This is the next version of Covel, rebuilt on a new kernel. Saved games may stop working between versions. For the stable release, use the [`main`](https://github.com/ackness/covel/tree/main) branch.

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

Download a game from the start page. The file includes the whole story and the world's secrets. **Open saved game** starts a separate copy and needs the same world, extensions and plugins. You can permanently delete a game from the start page.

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
Use `--help` for options and `--demo` for fixed answers even with a model configured. Use the same `--game` name to go on later, or `--new` to start another one.
Use `--game mygame --save mygame.json` to write a new file and exit, or `--restore mygame.json` to play a new copy.

## Languages

The page follows your browser and has a menu to change the language; the command line follows your system, or `--language ja`. A story is written in the language it was started in. Buttons, fight messages and hints use the language you choose now, and you can change that at any time.

Adding a language to a plugin needs no code. Next to `en/` in its `texts/` folder, make a folder named after the language tag, such as `fr` or `pt-BR`, and translate the texts in it. Whatever is missing is shown in English.

## Your own world

[Turn a story into a playable world](docs/authors.md). The guide covers world files, extensions, secrets, checking a pack and writing a plugin. External plugins need your consent and run in a QuickJS sandbox. Review the requested contracts. They may spend money on model calls or reveal story secrets. The sandbox is one layer of protection: isolate a public server at the operating system level too.

## Themes

The web page supports interchangeable theme packages in `themes/<id>/`. Each theme is data only — no scripts:

- `theme.json`: `{ "title": { "en": "...", "zh": "...", "ja": "..." } }`
- `theme.css`: loaded after `web/page/style.css` (the default Nocturne look), so it only overrides what differs. Optional pictures and fonts placed beside it are served at `/themes/<id>/<file>`.

A world can bind a theme and adapt it by adding `"theme": "stage"` and `"style": "style.css"` (file name only) to `world.json`. The world stylesheet loads after that theme and is skipped whenever the player picks a different theme from the header menu.

Themes and world stylesheets style the page through its custom properties (`--ground`, `--text`, `--muted`, `--accent`, `--accent-2`, `--em-color`, `--good`, `--danger`, `--surface`, `--raised`, `--line`, `--line-strong`, `--hover-bg`, `--focus-ring`, `--card-shadow`, `--gutter`, `--radius`, `--story-width`, `--panel-width`, `--sans`, `--serif`, `--display`, and related surface/scrim tokens), its classes (`.backdrop`, `.home`, `.hero`, `.action`, `.games`, `.worlds`, `.game`, `.reading`, `.story`, `.to-end`, `.prose`, `.said`, `.editing`, `.stop`, `.message`, `.focus`, `.ideas`, `.choices`, `.card`, `.more`, `.group`, `.drawer`, `.row`), `data-state` on `<html>` (`working`, `choice`, `failed`, `idle`), `data-trend` on `.row` and `progress` (`up`, `down`), and `data-plugin="<id>"` on every block and folded group in the side panel and focus area (such as `official.sheet`, `official.plot`, `official.items`, `official.lore`, `official.journal`, `official.combat`, `official.guide`). Leave unknown plugins visible.

The development design is in [dev/design.md](dev/design.md).

## License

[MIT](LICENSE). Bundled fonts keep their own SIL Open Font License (OFL) files in `themes/`.
