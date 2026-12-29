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

## Creating, revising & translating by talking (or from a book)

Host plugin `official.world-author` lets you build pure-data world packs from a prompt, from a local book you have permission to use (`.epub`, UTF-8 `.txt`, or `.md`/`.markdown`), or both (available in private mode with a configured packs folder; disabled in `--public`):

```sh
node cli/pack.ts create "A brass observatory above a canyon of clouds" --id cloud-lens --gameplay chronicle --language en
node cli/pack.ts create "Enter as the exiled alchemist in chapter 2" --book ./island.epub --id island --gameplay chronicle --chapters 24
node cli/pack.ts revise cloud-lens "Add a cracked bronze telescope facing north"
node cli/pack.ts translate cloud-lens zh
node cli/pack.ts check ~/.covel/packs/cloud-lens
```

- **Pure data only**: writes only `world.json`, `.md`, and `.json` files—never `.ts` or `.js` code.
- **Book sources (zero dependencies)**: in **Create world** or `cli/pack.ts create --book <file>`, local books up to **20 MiB** and **1–60 chapters** (default `24`) are parsed locally without touching the source file. Unencrypted UTF-8 EPUBs follow spine order and scoped navigation labels; `.txt` recognizes Chinese headings, numbered English headings, and `Prologue`/`Epilogue`; `.md`/`.markdown` reads `#`/`##` headings outside fenced code blocks and single-line YAML front matter (`title`, `author`, `language`/`lang`, `summary`). Language defaults to `--language`, then book metadata, then a Chinese/English estimate.
- **Reuses native world systems**: generated worlds flow through the chosen gameplay pack's existing plugins (`world.md`, multi-choice `openings`, `official.lore`, `official.plot`, `official.scene`, `official.relations`, `official.sheet`, etc.) and pass `checkPack` atomically—no extra companion plugin required. When a live model is configured for `create`, book metadata, every extracted chapter's opening summary (up to 320 chars each), and up to six sampled chapter excerpts (up to 1,200 chars each) are sent to that model; offline demo authoring stays local. In Web UI, click **Design in Studio** after attaching a book to keep the parsed chapter excerpts in a read-only `book` guide outside `base/`: starter `world.md` seeds only title, optional author, summary, and your guidance (raw excerpts are never copied into starter files or exported with the pack), while Studio's `read_guide({ topic: "book" })` sends requested chapter excerpts—or all excerpts at once for short books under 8,000 characters—to your configured model on demand.
- **Atomic staging**: every draft runs through `checkPack` in a temporary directory (including bilingual structure/reference parity and a full demo opening + turn) before replacing disk files. Failed drafts write nothing.
- **Protected targets**: built-in `worlds/`, symlinks, path traversal, and packs containing plugin code cannot be overwritten.

## Pack Studio & World Editor

- **Pack Studio (`official.studio`)**: open from the home screen (private mode) to author, remix, preview, and validate worlds, themes, and sandboxed plugins conversationally inside an isolated kernel (`studio.db`). Studio inspects official guide docs and exact Zod JSON Schemas, runs `edit_files` with immediate validation, tracks persistent requirements via `official.agent` + `official.watch` (`track_requirement`), runs isolated 1-turn world playtests (`studio@1/playtest`), and executes user-confirmed QuickJS dry-runs bound to the inspected source digest (`studio@1/dryRun`).
- **World Editor**: pure-data worlds inside `~/.covel/packs/` expose an **Edit world** button on the home screen (private mode). Forms are generated directly from each plugin's JSON Schema; **Check** validates in a temp directory without saving, and **Save** commits atomically and reloads the server when zero errors remain.
