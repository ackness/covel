# Gameplay Modes & Narrators

Every world ships a default plugin list, but Covel does not lock a story to one genre. Both players (before starting) and world authors (in `world.json`) can swap narrators and gameplay presets behind the shared `main@1` contract.

## Eight gameplay presets

Presets are pure data defined in [`cli/gameplay.json`](../../cli/gameplay.json). Select one in the home screen under **Customize gameplay & plugins** or via `--gameplay <pack>` in the CLI.

| Preset ID | `main` narrator | Enabled plugins |
| --- | --- | --- |
| `story` | `official.narrator` | `narrator`, `guide` |
| `tabletop-rpg` | `official.narrator` | `narrator`, `agent`, `bookkeeper`, `character`, `scene`, `sheet`, `items`, `checks`, `combat-dnd`, `plot`, `lore`, `time`, `watch`, `journal`, `guide` |
| `visual-novel` | `official.narrator-dialogue` | `narrator-dialogue`, `agent`, `bookkeeper`, `scene`, `sheet`, `relations`, `plot`, `lore`, `time`, `watch`, `journal`, `guide` |
| `chronicle` | `official.narrator` | `narrator`, `agent`, `bookkeeper`, `sheet`, `lore`, `relations`, `plot`, `time`, `watch`, `journal`, `guide` |
| `minimal` | `official.narrator` | `narrator` |
| `ensemble` | `official.narrator-cast` | `narrator-cast`, `agent`, `bookkeeper`, `scene`, `relations`, `lore`, `watch`, `journal` |
| `gm` | `official.narrator-gm` | `narrator-gm`, `agent`, `bookkeeper`, `scene`, `relations`, `plot`, `lore`, `watch`, `journal` |
| `spectator` | `official.narrator-spectator` | `narrator-spectator`, `bookkeeper`, `scene`, `relations`, `lore`, `journal` |

All presets omit the `official.` prefix above for readability; in `world.json` and CLI flags, use the full IDs (for example `official.combat-dnd`).

## Choosing plugins before start

Two slots are mutually exclusive:

- **Narrator slot** (`main@1`): pick exactly one of `official.narrator`, `official.narrator-dialogue`, `official.narrator-cast`, `official.narrator-gm`, or `official.narrator-spectator`.
- **Combat slot** (`combat@1`): pick at most one of `official.combat` or `official.combat-dnd`.

When you switch between official narrators, the server and CLI automatically carry over the world's `world` prompt and strip unused settings from the replaced plugin. Extensions targeting disabled plugins are filtered cleanly instead of crashing startup.

```sh
# Start Mistport as a multi-character ensemble without a time clock
covel play --world mistport --gameplay ensemble --without official.watch

# Start Lantern Barrow with an explicit plugin list (comma-separated or repeatable)
covel play --world lantern-barrow --plugins official.narrator,official.bookkeeper,official.sheet,official.adjudicate
```

Conflicting slots, untrusted external plugins, or empty plugin sets are rejected before creating a save.

## Optional action adjudication

`official.adjudicate` is off by default. Select **Action adjudication** under **Additional plugins** before starting, or add `"official.adjudicate"` to the `plugins` list in `world.json`. The CLI example above supplies the full list with `--plugins`.

If a player tries to draw a bow with their hands tied, the adjudicator can flag the impossible part before narration. Risky actions stay open for dice or checks. The ruling guides only the current passage. A short notice follows the story when an action is limited or blocked.

The standard, dialogue and cast narrators make one extra `judge` request per player action when public facts are available, such as visible rules, inventory or the current scene. Cast speakers share one ruling based on facts they all know and the previous passage only if they all witnessed it in the same place. GM mode, spectator mode and game events skip adjudication. Narration proceeds if the judge fails, produces no token for 12 seconds, or does not finish within 60 seconds. **Stop** still cancels the entire turn.

## Five official narrators

All five share `openings[]`, `compactAt`, `history@1`, `facts@1`, `review@1`, and `after@1`, so time, sheets, plots, bookkeepers, scenes, undo, and branching work across every mode.

The web app shows when it is writing the story, resolving the turn, or updating choices. When `official.guide` is enabled, its model times out if it produces no token for 12 seconds (including retries before output) or does not finish within 60 seconds overall. If it times out, the story can still be saved and the previous suggestions disappear. Choosing **Stop** during generation or resolution cancels the pending step.

| Plugin ID | Style & turn model | Unique settings | Player-editable style fields |
| --- | --- | --- | --- |
| `official.narrator` | Standard interactive fiction prose | `world` | `perspective`, `length`, `dialogue`, `note` |
| `official.narrator-dialogue` | Plain `Name: "..."` spoken lines + narration | `world` | `perspective`, `length`, `note` |
| `official.narrator-cast` | One `model@1` call per speaking character with isolated histories & secrets | `world`, `cast[]`, `maxSpeakers` (`1..4`, default `2`), `strategy` (`"mention"` / `"round-robin"` / `"smart"`) | `maxSpeakers`, `strategy` |
| `official.narrator-gm` | Role reversal: player is GM, model plays the protagonist/party | `world`, `party` | *(none)* |
| `official.narrator-spectator` | Autonomous story progression with light player nudges | `world` | *(none)* |

### Dialogue narrator example (Read nameplates)

When `official.narrator-dialogue` is paired with `official.scene`, the web Read view detects leading `Name: "..."` lines matching present cast cards and renders speaker nameplates with circular avatars, while the CLI prints clean plain text.

```json
{
  "main": "official.narrator-dialogue",
  "plugins": ["official.narrator-dialogue", "official.bookkeeper", "official.scene"],
  "settings": {
    "official.narrator-dialogue": {
      "world": { "file": { "en": "world.en.md", "zh": "world.zh.md" } }
    },
    "official.scene": {
      "places": [{ "id": "pier", "name": "Mist Pier", "image": "myworld/pier.webp" }],
      "cast": [{ "id": "su", "name": "Su Yao", "image": "myworld/su.webp" }],
      "start": { "place": "pier", "present": ["su"] }
    }
  }
}
```

### Multi-character cast example (`official.narrator-cast`)

Each actor reads its own `voice`, `rules`, and private `secrets` (merged from `official.lore` via `lore@1/profiles` when present). With `official.scene` enabled, only present characters speak and each actor only hears lines spoken while present. `strategy: "smart"` uses `decision@1` and falls back to `"mention"` when no decision model is configured. If one actor call fails, remaining speakers still finish the turn.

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
        {
          "id": "su",
          "name": "Su Yao",
          "aliases": ["Clerk"],
          "voice": "Measured harbor clerk who avoids eye contact when lying.",
          "rules": ["Never name the guild ledger in front of strangers."],
          "secrets": ["She copied the tide manifest last night."]
        },
        {
          "id": "lin",
          "name": "Captain Lin",
          "aliases": ["Lin"],
          "voice": "Blunt smuggler who values favors over law."
        }
      ]
    }
  }
}
```

### Spectator auto-advance

Under `official.narrator-spectator`, the web app shows a compact bar above the composer with **Continue**, a bounded turn count (`1..20`, default `3`), **Auto-advance**, and **Stop**. Auto-advance halts immediately on **Stop**, errors, `focus` choices/forms, manual input, undo, edit, or leaving the page. In the CLI, run `/auto [count]` (`1..20`, default `3`) and press `Ctrl+C` to stop.

## Fixed openings (`openings[]`)

Every official narrator accepts optional `openings[]` entries (`{ id, title?, summary?, text }`).

- **1 entry**: seeds the first passage verbatim with **zero model calls** (including right after `official.character` finishes setup).
- **2+ entries**: shows a focus picker (`opening@1/pick`) before play starts so players choose a starting route or viewpoint.

```json
{
  "official.narrator": {
    "world": { "file": { "en": "world.en.md", "zh": "world.zh.md" } },
    "openings": [
      {
        "id": "pier",
        "title": "At the fog pier",
        "summary": "Arrive by the night ferry as the bell strikes three.",
        "text": "The ferry scrapes timber. Three slow strokes carry over the water before the dock lantern swings into view."
      },
      {
        "id": "archive",
        "title": "In the guild archive",
        "summary": "Begin with a missing page already on your desk.",
        "text": "Someone slit the binding of Book Four with a razor. Salt still glints along the torn margin."
      }
    ]
  }
}
```

## Style settings & prompt cache

Player-editable style fields (`.meta({ player: true })`) can be changed in **Settings** or mid-game via `/set <plugin> <field> <value>`:

- `perspective`: `"default"`, `"first"`, `"second"`, `"third"`, or `"omniscient"`
- `length`: `"short"`, `"medium"` (default), or `"long"`
- `dialogue` (`official.narrator` only): `"low"`, `"balanced"` (default), or `"high"`
- `note`: optional author's note (up to `400` characters, default `""`)

When every field sits at its default, nothing extra is sent to the model. When a field changes, the instruction is injected **only inside the newest message's `[facts]` block** so the opening prompt prefix stays byte-identical for KV-cache hits, and `/undo` reverts it cleanly.

```text
/set official.narrator perspective first
/set official.narrator note Keep rain imagery quiet and spare.
```

## Compaction & full-history search

Saved step history is always append-only and never truncated.

If a summary fails or comes back empty, the narrator keeps the original passages and skips the next turn before trying again. Repeated failures extend the wait to 2 turns, then 4. Each actor has a separate retry schedule, and undo restores the schedule on that branch.

The narrator retries early if the conversation grows by another `compactAt` characters. If the summary model rejects an excerpt as too long before producing output, the narrator tries a shorter one. Each excerpt ends at a whole turn or scene entry. The rest stays verbatim. The narrator only uses a summary if the complete story prompt, including any facts it needs to repeat, gets shorter.

If the story model rejects an oversized prompt before producing output, the narrator runs any deferred summary immediately. If a shorter excerpt left too much history in the prompt, the narrator can try an excerpt between the sizes the summary model accepted and rejected. Each attempt allows up to three summary requests per history and one retry of the story with a shorter prompt. **Stop** cancels this recovery too.

If the turn still fails, resend the same action in the same session or use `/retry` in the CLI. The narrator tries the summary first. For an actor, it can reuse the most effective excerpt length for dialogue while trying a different length for missed scenes, or vice versa. It keeps the size limits and character savings in memory without caching the text. Completing or cancelling the action, choosing a different action, or loading a save clears this information.

- **Immutable episode compaction**: once uncompacted conversation hits `compactAt` (`1000..500000` or `null`, default `null`—automatic sizing that uses the model's budget hint when reported, or `96000` characters otherwise) with at least `6` turn pairs, the narrator summarizes roughly the oldest 60% into an immutable episode (`purpose: "compact"`) covering events, decisions/promises, open threads, and state changes, keeping at least the `2` most recent pairs verbatim. Each episode is sent as its own user/assistant pair so earlier prefixes remain byte-identical. `official.narrator-cast` compacts each actor's history separately.
- **Branch-safe full-history search (`history@1`)**: all 5 narrators provide read-only `history@1/search` (NFKC normalization, Latin/Cyrillic words, CJK bigrams/unigrams, exact phrase boost, and episode TOC) and `history@1/expand` (range slice lookup). Reads run without blocking streaming turns, never expose `system`, `[facts]`, or actor `secrets`, and strictly follow `/undo`, `/goto`, `fork`, and save restore. Access via the web Search button or CLI `/search [query]` and `/expand <from> [until]`.
- **Benchmarking compaction**: pass `--compact-at <chars>` to `scripts/playtest.ts` to inspect `compaction.events`, `brokenPrefixes`, and `forgottenBefore`/`forgottenAfter` in `summary.json`.
