# Plugin & Visibility Matrix

Covel ships **36 official plugins**: 26 game plugins (selectable in `world.json`) and 10 host/Studio plugins wired automatically by the runtime.

## Game plugins (26)

| Plugin ID | Contract(s) provided | Key settings | Guide |
| --- | --- | --- | --- |
| `official.narrator` | `main@1`, `narration@1`, `opening@1`, `activity@1`, `history@1`, `view@1` | `world`, `openings[]`, `compactAt`, `perspective`, `length`, `dialogue`, `note` | [Gameplay](../start/gameplay.md) |
| `official.narrator-dialogue` | `main@1`, `narration@1`, `opening@1`, `activity@1`, `history@1`, `view@1` | `world`, `openings[]`, `compactAt`, `perspective`, `length`, `note` | [Gameplay](../start/gameplay.md) |
| `official.narrator-cast` | `main@1`, `narration@1`, `opening@1`, `activity@1`, `history@1`, `view@1` | `world`, `openings[]`, `compactAt`, `cast[]`, `maxSpeakers`, `strategy` | [Gameplay](../start/gameplay.md) |
| `official.narrator-gm` | `main@1`, `narration@1`, `opening@1`, `activity@1`, `history@1`, `view@1` | `world`, `openings[]`, `compactAt`, `party` | [Gameplay](../start/gameplay.md) |
| `official.narrator-spectator` | `main@1`, `narration@1`, `opening@1`, `activity@1`, `history@1`, `view@1` | `world`, `openings[]`, `compactAt` | [Gameplay](../start/gameplay.md) |
| `official.adjudicate` | `adjudicate@1` | *(none)* | [Gameplay](../start/gameplay.md) |
| `official.bookkeeper` | `review@1` | *(none)* | [Agents & Actors](../mechanics/agents-and-actors.md) |
| `official.guide` | `review@1`, `view@1` | *(none)* | [Agents & Actors](../mechanics/agents-and-actors.md) |
| `official.author` | `propose@1` | *(none)* | [Agents & Actors](../mechanics/agents-and-actors.md) |
| `official.character` | `main@1`, `character@1`, `activity@1`, `values@1`, `persona@1`, `modifiers@1`, `facts@1`, `view@1` | `questions[]`, `profile`, `attributes[]`, `pointBuy` | [Checks & Combat](../mechanics/checks-and-combat.md) |
| `official.persona` | `persona@1`, `facts@1`, `view@1` | `name`, `text` (auto-enabled when `character` is absent) | [Checks & Combat](../mechanics/checks-and-combat.md) |
| `official.sheet` | `sheet@1`, `values@1`, `health@1`, `modifiers@1`, `facts@1`, `view@1` | `values[]`, `rules[]`, `manualCorrection` | [Sheet, Plot & Time](../mechanics/state-and-plot.md) |
| `official.plot` | `plot@1`, `changes@1`, `review@1`, `after@1`, `facts@1`, `view@1` | `points[]`, `planner` | [Sheet, Plot & Time](../mechanics/state-and-plot.md) |
| `official.time` | `time@1`, `values@1`, `after@1`, `facts@1`, `view@1` | `clock` | [Sheet, Plot & Time](../mechanics/state-and-plot.md) |
| `official.items` | `items@1`, `modifiers@1`, `facts@1`, `after@1`, `view@1` | `start[]`, `currency`, `shop[]`, `shopPlaces[]` | [Items, Lore & Relations](../mechanics/world-systems.md) |
| `official.lore` | `lore@1`, `facts@1`, `view@1` | `entries[]` | [Items, Lore & Relations](../mechanics/world-systems.md) |
| `official.journal` | `journal@1`, `facts@1`, `view@1` | `blocks[]` | [Items, Lore & Relations](../mechanics/world-systems.md) |
| `official.relations` | `relations@1`, `facts@1`, `view@1` | `entities[]`, `relations[]` | [Items, Lore & Relations](../mechanics/world-systems.md) |
| `official.checks` | `check@1`, `facts@1`, `view@1` | `system`, `kinds[]`, `costs[]`, `harder[]` | [Checks & Combat](../mechanics/checks-and-combat.md) |
| `official.combat` | `combat@1`, `main@1`, `activity@1`, `view@1` | *(none)* | [Checks & Combat](../mechanics/checks-and-combat.md) |
| `official.combat-dnd` | `combat@1`, `encounter@1`, `signals@1`, `facts@1`, `main@1`, `activity@1`, `view@1` | `foes[]`, `attackAttrs[]`, `armorAttr`, `restAttr`, `parleyAttr`, `hitDie`, `hitDice`, `proficiency`, `downed`, `shortRestParts`, `restPlaces[]`, `poison` | [Checks & Combat](../mechanics/checks-and-combat.md) |
| `official.scene` | `scene@1`, `signals@1`, `values@1`, `facts@1`, `view@1` | `places[]`, `cast[]`, `times[]`, `start` | [Scene, Music & Media](../mechanics/stage-and-media.md) |
| `official.music` | `music@1`, `facts@1`, `view@1` | `tracks[]` | [Scene, Music & Media](../mechanics/stage-and-media.md) |
| `official.agent` | `agent@1` | *(none)* | [Agents & Actors](../mechanics/agents-and-actors.md) |
| `official.watch` | `watch@1`, `changes@1`, `review@1`, `after@1`, `facts@1`, `view@1` | `initial[]`, `autoReview`, `maxActive` | [Agents & Actors](../mechanics/agents-and-actors.md) |
| `official.actors` | `signals@1`, `after@1` | `enabled`, `maxPerTurn`, `actors[]` | [Agents & Actors](../mechanics/agents-and-actors.md) |

## Host & Studio plugins (10)

Host plugins carry `scope: "host"` and cannot be called by game plugins unless explicitly exposed. `official.studio` runs in its own isolated kernel (`studio.db`).

| Plugin ID | Contract(s) provided | Role |
| --- | --- | --- |
| `official.models` | `model@1`, `decision@1` | Vercel AI SDK providers (`openai`, `anthropic`, `google`, `vercel`, `openai-compatible`) |
| `official.model-demo` | `model@1`, `decision@1` | Deterministic offline demo fallback |
| `official.media-models` | `speech@1`, `transcribe@1`, `image@1` | On-demand voice synthesis, transcription, and image generation (backed by `assets@1`) |
| `official.assets` | `assets@1` | Two-phase stored/uploaded media blobs with magic-byte checks |
| `official.storage-sqlite` | `storage@1` | Default local SQLite step-tree store (`~/.covel/games.db`) |
| `official.storage-postgres` | `storage@1` | Optional PostgreSQL step-tree store (`COVEL_DATABASE_URL`) |
| `official.storage-memory` | `storage@1` | In-memory store (used in `--public` mode and tests) |
| `official.world-author` | `world-author@1` | Pure-data world creation, revision, translation, and classification |
| `official.debug-jsonl` | `debug@1` | Private JSONL call trace (`--debug <file>`) |
| `official.studio` | `main@1`, `studio@1`, `signals@1`, `relations@1`, `view@1` | Isolated Pack Studio for conversational world/theme/plugin authoring |

## Field visibility matrix

Direct readers only (the narrator may repeat what it learns; players can always inspect local pack files and saves):

| Plugin | Player sees | Narrator sees | Bookkeeper sees |
| --- | --- | --- | --- |
| `official.narrator` | Story, opening picker, style controls, summary | `world`, voice, rules, summary, style/note in newest message | Passage |
| `official.narrator-dialogue` | `Name: "..."` lines (with Read nameplates), style controls | Rules, format, summaries, style/note, facts | Passage |
| `official.narrator-cast` | `Name: "..."` lines, speaker controls | Per-actor voice, rules, private `secrets`, isolated summaries & presence-filtered lines | Combined passage |
| `official.narrator-gm` | Protagonist/party replies, summary | `world`, `party`, GM scenes, summaries, facts | Passage |
| `official.narrator-spectator` | Autonomous story, auto-advance bar (`1..20`), summary | `world`, nudges, summaries, facts | Passage |
| `official.adjudicate` | Notice after the story for limited or blocked actions | `[ruling]` on the current request only | Story only |
| `official.character` | Questions, point buy, profile card | Answered titles, profile, attributes | Answered titles, profile fields, attribute IDs |
| `official.persona` | Persona card & settings | Name and persona text | Concise name and summary |
| `official.items` | Held items, equipped gear, shop (at allowed places), currency | Held items & equipped gear | Same + IDs + trade/use tools |
| `official.lore` | Discovered codex entries (`name`, `category`, `tags`, `rarity`, `about`, `image`) | `name`, `text`, bounded `voice`/`rules` (in-scene first; never `hidden`; never `secrets[]`) | `learn` tool and known entries |
| `official.sheet` | Visible values, levels, world rules, notices | All values (incl. hidden), levels, world rules | ID, name, rule, hidden flag, levels, value |
| `official.plot` | Reached stages, visible quests/deadlines, unlocked hidden choices | `tell` once reached, active stage, open quests | Quest names (and eligible `when` only when `agent` is off) |
| `official.time` | Date, weekday, part, `/time` | Current time and clock rule | Parts, pacing, rule, time, `time@1/skip` |
| `official.scene` | Backdrop, foreground, present cast portraits (stage clients) | Place, mood, present cast, expressions | IDs, aliases, expressions, scene, `move`/`cast`/`setMedia` |
| `official.music` | Audio + topbar Soundtrack switcher (when Sound is on) | *(none)* | Track list/tags, mode, `play`/`auto`/`silence` |
| `official.relations` | Visible entities & SVG graph/list | Visible ties in latest message | Visible entities/ties, `set`/`remove` |
| `official.journal` | Core memory notes (grouped by `blocks` or topic) | Core memory notes in newest message | Blocks, free notes, topics, IDs |
| `official.checks` | Roll, modifiers, `harder` reason, active-state edge, result, cost | Dice/crit rules, penalties, active-state note, outcome, cost | `attempt` tool & check kinds |
| `official.combat` / `combat-dnd` | Enemy, round, AC, HP, conditions, available weapons, pending rulings, rests | Outcome, lingering conditions, downed rule | Preset foes, `start`, `rest` |
| `official.watch` | Public states, deadlines and physical absences | Active states (`watch/<id>`) | Active list, `publish` (`resolve` only when `agent`/`autoReview` off) |
| `official.actors` | Merchant offers & validated domain actions | Updates written via domain contracts | *(runs autonomously in `after@1`)* |

## Contracts index

All contracts stay at `@1` before the first public release:

| Layer | Contracts (`contracts/*.ts` & kernel built-ins) |
| --- | --- |
| **Kernel built-ins** | `kernel@1` (`goto`, `undo`, `change`, `additions`, `handoff`, `tools`, `useTool`), `main@1` (`respond`, `takeOver`), `view@1` (`show`), `debug@1` (`record`), `storage@1` (`append`, `head`, `read`, `list`, `rename`, `remove`, `restore`) |
| **Turn lifecycle & state** | `adjudicate@1`, `after@1`, `review@1`, `facts@1`, `values@1`, `changes@1`, `activity@1`, `narration@1`, `opening@1`, `history@1`, `propose@1` |
| **Gameplay & world** | `character@1` (also `persona@1`), `sheet@1`, `health@1`, `plot@1`, `time@1`, `items@1`, `lore@1`, `journal@1`, `relations@1`, `check@1`, `modifiers@1`, `combat@1` (also `encounter@1`) |
| **Stage & media** | `scene@1`, `music@1`, `assets@1`, `speech@1`, `transcribe@1`, `image@1` |
| **Agents & tooling** | `agent@1`, `watch@1` (also `signals@1`), `model@1`, `decision@1`, `studio@1`, `world-author@1` |

Shared helper modules in `contracts/` (`narrator.ts`, `compaction.ts`) provide reusable implementations behind those contracts without adding new contract names.

### Implementing storage and plot providers

- `storage@1/head({ game })` returns the generation and step count as `{ generation, length }` from one snapshot, or `null` for a missing game. `read` returns `{ generation, steps }`, with `{ generation: null, steps: [] }` for a missing game. Persist the generation supplied by the kernel on creation and atomic `restore`. Every later `append` must match both the generation and the expected step count in the same write. An older log without a generation matches only `null`. Keep this metadata out of exported steps.
- The optional `plot@1/facts(null)` returns `{ facts, arrivals }`. Each fact ID maps to text in `facts`. For facts unlocked by a place change in this step, map the same ID to its destination in `arrivals`, even if a later verdict or value change completed the conditions. Use separate IDs for goals that can have different witnesses.
