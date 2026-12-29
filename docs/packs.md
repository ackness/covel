# Installing & Authoring Packs

Covel treats worlds, themes, and plugins uniformly as packs stored in `~/.covel/packs/`. You can install community packs, generate worlds conversationally, edit pure-data worlds with schema forms, or build all three interactively inside **Pack Studio**.

## Installing, updating & removing packs

Manage packs from **Settings → Install packs** or `cli/pack.ts`:

```sh
node cli/pack.ts install ./my-world.zip --id my-world
node cli/pack.ts install covel-ai/example-pack@main --subpath packs/example
node cli/pack.ts install "https://api.covel.cc/v1/catalog?kind=worlds&status=indexed&limit=24" --entry example-world
node cli/pack.ts update my-world
node cli/pack.ts update my-world --zip ./my-world-next.zip
node cli/pack.ts remove my-world
node cli/pack.ts sources add github:author/*
```

Default trusted sources are `github:covel-ai/*`, `https://api.covel.cc`, `https://plugins.covel.cc`, and `https://worlds.covel.cc`. Add third-party GitHub owners or catalog origins explicitly with `sources add` (stored in `sources.json` beside `trusted.json`).

## Safe unpacking & V1 refusal

- **Archive bounds**: ZIP files up to **20 MiB** compressed, **10 MiB** per file, and **25 MiB** unpacked unpack into an isolated temporary folder first. Path traversal, symlinks, encrypted entries, and size bombs are rejected.
- **V1 rejection**: legacy Covel V1 packs (`world.yaml`, `world.yml`, `WORLD.md`, `PLUGIN.md`, or V1 `manifest.json` keys) are detected statically and refused with a clear notice.
- **Consent before execution**: installing or updating never executes plugin code. Plugins stay untrusted (or flip to `changed` on code update) until authorized via `node cli/pack.ts trust <id>` or **Settings → Permissions**. Removing a pack revokes its stored consent.

## Catalog JSON format

Trusted catalog endpoints return either a JSON array or an object with `entries`, `packs`, or `items` (bounded `nextCursor` pagination: up to `20` pages and `2 MiB` per page). When multiple entries share an `id`, pass `--entry <key>`.

```json
{
  "entries": [
    {
      "id": "lantern-island",
      "title": "Lantern Island",
      "summary": "A coastal mystery world.",
      "version": "1.0.0",
      "kind": "world",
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

Legacy V1 catalog entries without `archiveUrl` (`downloadUrl`/`url`) or `github` (`repo`, `owner/repo[@ref][#subpath]`) display as incompatible and cannot be installed.

## Step into a book

Import a local book you have permission to use. The importer creates an editable world, checks it with fixed answers and leaves the source untouched. Start at the first chapter and decide what to change.

```sh
node cli/pack.ts import-book ./island.epub --id island --chapters 12
node cli/play.ts --new --world island --demo
```

- EPUB follows the reading order in the book. Use unencrypted files with UTF-8 markup. The ZIP limits above apply.
- UTF-8 `.txt` recognizes Chinese headings, numbered English headings such as `Chapter 1`, `Part II` and `Book Three`, and `Prologue` or `Epilogue`. UTF-8 `.md` and `.markdown` use `#` and `##` headings outside fenced code blocks. Optional front matter accepts single-line `title`, `author`, `language` (or `lang`) and `summary` fields. Text before the first heading becomes a separate opening. Without headings, text is split near paragraph breaks roughly every 3,500 characters.
- The source limit is 20 MiB. By default the first 24 chapters are imported. Choose 1–60 with `--chapters`. The language comes from `--language`, then book metadata, then a Chinese or English estimate. This sets the framing language without translating the book.
- The pack keeps short extracts, a fixed opening, keyword-triggered lore and linked milestones for the first six chapters. Import runs locally. In play, passages can reach your configured model, and saves include the pack settings.

For a chapter picker, optional spoilers and a log of changes, install and review the **Chapter Compass** plugin, then grant consent before importing with `--transmigrate`. Use the same `--packs` and `--games` paths throughout if you override them.

```sh
node cli/pack.ts install covel-ai/covel-plugins --subpath plugins/book-transmigrate
node cli/pack.ts trust covel.book-transmigrate
node cli/pack.ts import-book ./island.md --id island-compass --transmigrate
```

The chapter picker defaults to **Locate silently**. Jumping changes the compass and the narrator’s focus while preserving the current scene and quest milestones. Silent jumps, revealing the original plot, advancing and recording changes use no model. **Open scene with narration** can trigger paid calls.

## Creating, revising & translating by talking

Host plugin `official.world-author` lets you build pure-data world packs without writing JSON manually (available in private mode with a configured packs folder; disabled in `--public`):

```sh
node cli/pack.ts create "A brass observatory above a canyon of clouds" --id cloud-lens --gameplay chronicle --language en
node cli/pack.ts revise cloud-lens "Add a cracked bronze telescope facing north"
node cli/pack.ts translate cloud-lens zh
node cli/pack.ts check ~/.covel/packs/cloud-lens
```

- **Pure data only**: writes only `world.json`, `.md`, and `.json` files—never `.ts` or `.js` code.
- **Atomic staging**: every draft runs through `checkPack` in a temporary directory (including bilingual structure/reference parity and a full demo opening + turn) before replacing disk files. Failed drafts write nothing.
- **Protected targets**: built-in `worlds/`, symlinks, path traversal, and packs containing plugin code cannot be overwritten.

## Pack Studio & World Editor

- **Pack Studio (`official.studio`)**: open from the home screen (private mode) to author, remix, preview, and validate worlds, themes, and sandboxed plugins conversationally inside an isolated kernel (`studio.db`). Studio inspects official guide docs and exact Zod JSON Schemas, runs `edit_files` with immediate validation, tracks persistent requirements via `official.agent` + `official.watch` (`track_requirement`), runs isolated 1-turn world playtests (`studio@1/playtest`), and executes user-confirmed QuickJS dry-runs bound to the inspected source digest (`studio@1/dryRun`).
- **World Editor**: pure-data worlds inside `~/.covel/packs/` expose an **Edit world** button on the home screen (private mode). Forms are generated directly from each plugin's JSON Schema; **Check** validates in a temp directory without saving, and **Save** commits atomically and reloads the server when zero errors remain.
