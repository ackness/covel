# Scene, Music & Media

This guide covers visual staging (`official.scene`), scene-matched ambient music (`official.music`), stored/uploaded assets (`official.assets`), and on-demand multimodal generation (`official.media-models`: speech, transcription, and images).

## Places, foreground layers & cast stage (`official.scene`)

`official.scene` tracks current place, mood, time-of-day backdrops, transparent foreground overlays, and which characters are present with active expressions. CLI clients ignore stage views cleanly; worlds with empty `official.scene` settings stay quiet.

```json
{
  "official.scene": {
    "places": [
      {
        "id": "classroom",
        "name": "Class 2-B",
        "aliases": ["Homeroom"],
        "mood": "calm",
        "image": { "image": "class-day.webp" },
        "foreground": { "image": "fg-curtains.webp" },
        "images": [
          { "id": "day", "image": { "image": "class-day.webp" } },
          { "id": "night", "image": { "image": "class-night.webp" }, "foreground": { "image": "fg-night-rain.webp" } }
        ]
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
    "times": [
      { "id": "night", "match": ["After closing", "Midnight"] }
    ],
    "start": { "place": "classroom", "present": ["mio"], "mood": "calm" }
  }
}
```

- **Time-of-day backdrop matching**: when `official.time` is active, `official.scene` reads `part` via `values@1` and resolves `places[].images[]` in order: exact match → custom `times[]` rule → built-in localized `morning` / `afternoon` / `evening` / `night` → `day` / `night` fallback → default `place.image`. Without `official.time`, use `start.timeOfDay` or `scene@1/move.timeOfDay`.
- **View & contracts**: emits `place: "scene"` cards with the current place backdrop first (plus optional transparent `foreground`), followed by one portrait card per present character. The bookkeeper calls `scene@1/move` and `scene@1/cast`; runtime generators can swap backdrops/portraits via `scene@1/setMedia`; `place` and `mood` are exposed through `values@1` and `changes@1`.
- **Physical absences** apply only to the exact `cast[].id` and `places[].id` values named by active watches. `scene@1/move` keeps the eligible people in a mixed list. `scene@1/cast` refuses an attempt to enter a restricted place, including through an alias. An absence removes a person already there. Once all matching restrictions end, the person may enter again when the story calls for it. Messages and visits elsewhere remain possible.
- **Translations & checks**: wrap pack image filenames in `{"image":"file.webp"}` so `node cli/pack.ts check` verifies file existence and cross-language parity. Allowed runtime formats are `webp`, `png`, `jpg`, `jpeg`, or `asset-...`. Both `places[]` and `cast[]` grow mid-game (`grows: true`).

## Scene-matched background music (`official.music`)

Pair `official.music` with `official.scene` (or any plugin exposing `scene.place`, `scene.mood`, or `part` via `values@1`) to loop ambient tracks automatically.

```json
{
  "official.music": {
    "tracks": [
      { "id": "default", "title": "Harbor Calm", "asset": "myworld/calm.ogg" },
      { "id": "pier-night", "title": "Fog at Night", "place": "pier", "time": "Night", "tags": ["fog", "noir"], "asset": "myworld/fog-night.ogg" },
      { "id": "vault-tense", "title": "Sealed Vault", "place": "vault", "mood": "tense", "asset": "myworld/pulse.ogg" }
    ]
  }
}
```

- **Matching score**: `place` (+4) + `mood` (+2) + `time` (+1), matched case-insensitively. Highest score wins; ties keep the earlier entry; no match stays silent. `tracks[]` supports mid-game growth (`grows: true`).
- **Switching (`music@1`)**: players (topbar Soundtrack switcher), the bookkeeper, and plugins can call `music@1/current`, `music@1/play({ track?, tag?, once? })`, `music@1/silence`, `music@1/auto`, and `music@1/register` (for generated `asset-...` tracks). Master volume and mute are strictly client-side and never exposed to agents.
- **Serving & defaults**: world `.ogg`, `.mp3`, `.wav`, and `.webm` files are served under `/worlds/<id>/<file>` with `X-Content-Type-Options: nosniff`. Browser audio starts **muted by default** until toggled via the topbar Sound control or **Settings → Sound**. One-shot cues (`loop: false`) play only on live steps, never on reload or undo.

## Stored & uploaded assets (`official.assets`)

Built-in host plugin `official.assets` (`assets@1`) stores generated illustrations, speech clips, and player-uploaded portraits. Worlds do not list it in `world.json`; external plugins may request `uses: ["assets@1"]` after consent.

- **Two-phase async flow**: call `assets@1/reserve` (`{ kind: "image" | "audio", label?, tags?, gameId? }`) synchronously inside a step to get an opaque `asset-<id>` immediately, reference it in a card or `sound` block, then finish later with `assets@1/put` (base64 bytes) or `assets@1/fail`. Because the step already holds the ID, late arrivals never land on the wrong step, and undo/branches/forks stay intact (fork clones referenced blobs).
- **Strict validation & headers**: files are checked by **magic bytes**—PNG, JPEG, WebP up to **5 MB**; MP3, WAV, OGG, WebM up to **15 MB**—and served at `/assets/<id>` with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'`.
- **Management & uploads**: `assets@1/info`, `assets@1/list`, and player-only `assets@1/delete` expose metadata and byte usage. Web players can upload character portraits in **Game Settings** and attach them to `official.scene` cast as an undoable step.

## On-demand multimodal media (`official.media-models`)

Speech synthesis (`speech@1`), voice input (`transcribe@1`), and image generation (`image@1`) are **strictly opt-in**—never called automatically during turns unless configured and explicitly triggered by the player.

Assign providers in **Settings → Models** (no fallback to `"default"`; leave empty to disable):

| Capability | Contract | Supported provider types | Limits & behavior |
| --- | --- | --- | --- |
| Speech synthesis | `speech@1/speak` | `openai`, `openai-compatible`, `vercel` | Supports `emotion`, `instructions`, `speed`, `language`; strips Stage inline tags like `[whisper]` / `[tense]` from subtitles and forwards them as delivery cues. Stage Read Aloud prefetches the next line and ducks BGM to 25%. |
| Voice input | `transcribe@1/transcribe` | `openai`, `openai-compatible`, `vercel` | Magic-byte checked `wav`/`mp3`/`ogg`/`webm`/`m4a`, max **10 MB**. Scrubs keys/proxy credentials from errors and transcripts. Adds a composer mic button in private mode only. |
| Scene image | `image@1/generate` | `openai`, `openai-compatible`, `google`, `vercel` | PNG/JPEG/WebP only (max **5 MB**, SVG/HTML refused). Supports `tags[]` and `async: true` two-phase `pending` → `ready` placeholder swaps without polluting step history. |

> Web UI buttons (`/speech`, `/transcribe`, `/image`) call the server's configured media provider directly so media requests never append extra steps to your save history.

## Media path formats at a glance

| Where used | Accepted format | Notes |
| --- | --- | --- |
| `world.json` `cover` / `cast[].image` | `cover.webp` (`.webp`, `.png`, `.jpg`) | Plain filename beside `world.json` |
| `official.lore` / `official.scene` settings | `{ "image": "file.webp" }` | Checked by `cli/pack.ts check` across all languages |
| Runtime `scene@1/setMedia` | `"<world>/<file>.(webp\|png\|jpg\|jpeg)"` or `"asset-..."` | Validated against `SAFE_IMAGE` |
| `official.music.tracks[].asset` | `"<world>/<file>.(ogg\|mp3\|wav\|webm)"` or `"asset-..."` | External URLs and path traversal rejected |
| `card.media` (`kind: "web"`) | `http://` or `https://` URL | `javascript:` and `data:` rejected by the kernel |
