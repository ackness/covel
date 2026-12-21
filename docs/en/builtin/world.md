# Characters and World

This page covers the start of a game and the world itself: what happens when a game begins, how the player character is created, and how the people, rules, time and new discoveries in the world are recorded.

This page introduces the plugins in the order you encounter them in a game. First come the four that run at the start, then the six that keep updating as the story goes on.

| Plugin                                     | In short                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------ |
| Get Ready (`pregame`)                      | Reads the world material at the start and prepares the first part of the adventure   |
| Character Creator (`char-creator`)         | Asks you to fill in your character at the start, and records the people in the story |
| Character Profiles (`character-blueprint`) | Keeps the character profiles and portraits the world sets up                         |
| World State (`world-init`)                 | Prepares the character attributes and world dimensions, and keeps them updated       |
| World Time (`world-time`)                  | Records the date and time of day in the world                                        |
| Story Flow (`world-flow`)                  | Organizes a world's main line into visible stages                                    |
| World Rules (`living-world-rules`)         | Shows the rules and taboos that hold for the whole world                             |
| Almanac (`codex`)                          | Automatically organizes newly found places, people and items                         |
| Relationships (`npc-graph`)                | Records relationships between people                                                 |
| Story Notes (`world-ir`)                   | Sorts out the facts of each turn in the background, for other plugins to use         |

> [!NOTE]
> None of the plugins on this page has settings for you to adjust, so there is no "What you can change" section below. Plugins that are on by default (`kind: core`) can be turned off on the getting-ready screen. Other plugins are chosen by the world or the gameplay pack. For how to install and manage them, see [Install and manage](../start/packages.md).
>
> Switching gameplay packs on the getting-ready screen preserves independent world requests and manual player exclusions (missing references reduce only their features); the first pack card uses public world text unless `pluginPitch` overrides it. See [world data receivers](../reference/world-data.md#data-receivers) for static discovery, inferred selection and omission notices (data acceptance does not satisfy service or runtime capability dependencies).

## Get Ready (`pregame`)

Reads the world material before the game starts, prepares the first part of the adventure, and shows a welcome notice. It does not call a model, so it finishes almost at once.

**What you will see**: a notice that says "Welcome to [world name]".

**When it is on**: on by default (`kind: core`). You can turn it off on the getting-ready screen.

## Character Creator (`char-creator`)

Opening character templates must include a placeholder for every collected field. Template/default errors are correctable `invalid-input` failures; see [character tools](../reference/tools.md#opening-character-form).

Whether a player character already exists follows the action’s actor, falling back to the primary seat’s current character. Name checks exempt only that character; other player characters’ names remain taken.

At the start, it guides you through creating the player character. It gives you an opening passage that describes arriving in the world, then a short form. Once you fill in the form, the story begins. During play, it also records important new people in the story as characters, and updates their status, injuries and equipment.

**What you will see**

- The character form at the start. The first field is the character's name. Up to three more fields follow, taken from the text or choice attributes the world defines for characters. Numeric attributes are not filled in on the form. They use the world's default values.
- A list of characters in the "Characters" tab on the right. Each character is an expandable card with a portrait. The alias is shown under the name. The cards are read-only. The type badge shows "Player", "NPC" or "Companion" in the UI language; a type the world defines itself is shown as the world writes it.

**When it is on**: on by default (`kind: core`). You can turn it off on the getting-ready screen. Classic Story, Dialogue and Budget all include it.

**Notes**

- The model reviews the opening with its defaults filled in and uses a concrete calling from the world. Repeated wording or an undecided placeholder prompts a correction before the form is shown.
- Every editable field keeps its narrative placeholder, so the opening uses your edited answers. A form whose model-authored template hardcodes a field is rejected for correction before it is shown.
- A character's name cannot be the same as a name or alias of a character already in the world. If it is, the form shows a note under the name. Change the name and submit again.
- If the world later stops accepting some of what you entered before, the form appears again. The answers that still work are already filled in, and the form explains why.
- People who already appear in the story are not recorded a second time. If the narrative uses a different form of their name, it only adds an alias to the original character.
- A character's name, type and description are protected. They are not rewritten by what other people say about them or by memories in the story.

## Character Profiles (`character-blueprint`)

Keeps the roleplay notes the world author has written for the characters: personality, way of speaking, secrets, and relationships with others. While a character is in the game, the narrative plays them according to these notes. Secrets are passed to the narrator as character data, with instructions to avoid revealing them early. This is not a data-access boundary; see the note below. The characters themselves come from the world's character file and exist without this plugin too.

The narrator leaves out only the primary seat’s current character’s notes. Other player characters’ notes remain included.

**What you will see**

- The "Character Portraits" tab: each character's avatar and portrait. You can upload an image to replace one.
- The roleplay notes have no tab of their own: the characters are in the character list of the "Characters" tab. During play you cannot add or change roleplay notes.

**When it is on**: optional. The Dialogue pack includes it, and worlds with their own characters, such as Mistport, add it to their own packs. Classic Story and Budget do not include it.

> [!NOTE]
> In World Content v2, roleplay notes (`character.blueprints@1`) and narrator-only secrets (`character.secrets@1`) are split into separate contracts. Secrets live under `hidden/` inside the isolated hidden domain and never appear in public panels or the Database tab.

**What world authors can preset**

| Content                        | File                                                                    |
| ------------------------------ | ----------------------------------------------------------------------- |
| Public roleplay notes | `character.blueprints@1` records under `content/*.yaml` |
| Narrator-only secrets | `character.secrets@1` records under `hidden/*.yaml`     |
| Portrait mapping      | `content/portraits.yaml` (`character.portraits@1`)      |
| Portrait images       | `assets/portraits/` (referenced via `{ assetId }`)      |

Do not write the portrait mapping by hand. It is produced when you generate portraits. For how to do that, see [Character portraits](../worlds/portraits.md). For fields and examples, see [World data](../reference/world-data.md#roleplay-notes-blueprint). You can also run `pnpm describe:authoring` in the repository root.

**Works with**: roleplay notes are included only for characters with a record in the session. They do not have to be on stage. Each card can have up to 300 characters per line, and the total length is limited. If it does not fit, first delete the sample lines, then delete rules.

## World State (`world-init`)

Dimension tools report schema-invalid values as correctable input errors; see [update-dimensions](../reference/tools.md#update-dimensions).

At the start, it prepares the character attributes and the "dimensions" of this world. Dimensions are data that the world records and that can change, such as reputation, the state of the city walls, or a countdown. During play, after each turn ends, it changes the values of the dimensions according to the update rules the world author wrote.

**What you will see**

- "Overview" and "Character Traits" in the "World Details" tab on the right. Character Traits shows the character attribute definitions for the current session. If a save already has these definitions, you can view them as soon as you open it. Type and category badges follow the UI language.
- The current value of each dimension is shown in the panel, and you can change it by hand. If a turn's settlement fails, the panel tells you. You can retry, mark it as handled manually, or skip it explicitly. Before your next action, the system automatically retries once.

**When it is on**: on by default (`kind: core`). You can turn it off on the getting-ready screen. All three built-in packs include it.

**What world authors can preset**: write `world.dimensions@1` records in `content/dimensions.yaml` with schema, starting values, update rules, `x-format` display hints, and optional deterministic `transitions`. Editing a world publishes a new immutable revision `R2` without altering existing sessions (see [dimension sources](../reference/world-data.md#dimension-sources)). For how to write them, see [World data](../reference/world-data.md); for runtime behavior, see [Dynamic world dimensions](../reference/dynamic-dimensions.md).

**Notes**

- The starting values that the world author writes are not overwritten by play. The current value of each game is kept separately.
- If the world already has enough data, the start does not generate it again, and it does not reset values that have already changed. When a plugin upgrade reruns setup, it only adopts newly declared dimensions and does not write another system message.
- Dimensions that change over time, such as a countdown, follow the world's time.

## World Time (`world-time`)

Gives the world its own calendar. After each turn of the story ends, it judges from the story how much time has passed, and updates the date and time of day. Before the next turn's narrative begins, it tells the narrative the current time.

For an explicit destination, the tool calculates the difference from the current clock; otherwise it estimates activity duration. The model reads only this turn's story and current clock, excluding previous explanations. If a concurrent change makes an affinity or clock calculation stale, that derived update is skipped while an independent successful story survives; a later explicit retry reads and recalculates it (see [read-baseline conflicts](../reference/transactions.md#read-baselines)).

Harukaze Academy's time rules give exact times for lunch, dismissal, and club activities, so the model can resolve transitions to destination times and include skipped classes and waiting. Period labels use whole hours: classes may still be running between 12:00 and 12:20, so the "Midday" label does not mean lunch has started. Days until the festival decrease with world time in the Festival Prep dimension. Project progress and milestone results still record what actually happened.

**What you will see**

- The "World Time" panel: the current time.
- The "Time rules" panel: how time works in this world. You can see it before the first turn. It lists the phases or the calendar, where time starts, which way it moves, and how far it moves in a turn by default and at most.
- Worlds without a file directory can also provide multilingual cycle, era, phase and weekday names through contract data. The rules panel resolves these display texts.
- A line in the status summary: "World time: ...".
- Type `/time` to see the current world time. It only reads the time. It does not call a model and does not advance the turn. If the story has not started yet, it says the time has not been recorded.

**When it is on**: on by default (`kind: core`). You can turn it off on the getting-ready screen. Each successful narrative turn usually adds one model call.

**What world authors can preset**: write a `world.time-definition@1` record (`key: world`) with a `definition` in `content/time.yaml`. The world can have a simple cycle of a few times of day, or a calendar with months and days. You can also set time to run forward, backward, both ways, or at random, and describe how long actions take. For the fields, see [World time](../reference/world-time.md).

**Notes**

- If the world does not define time, it uses a generic world calendar: 12 months a year, 30 days a month, 24 hours a day, starting at 08:00 on January 1 of year 1. This is not the Gregorian calendar.
- Once a game has started recording time, the time definition is fixed. If you change the world file later, existing saves keep their time. The change only applies to a new game.
- If the narrative fails, or the turn is rolled back, time does not move forward.
- Time dataset settlement records are checked when the turn is saved. An invalid record skips time settlement for this turn; the story is still saved.

## Story Flow (`world-flow`)

Organizes a world package's main line into one or more visible tracks. Each track has ordered stages with a focus, goals and tags. A stage can use world dimensions, world time or the logical turn to decide when it begins and when it is complete.

**What you will see**

- The current stage, brief and goals in the "Story Flow" tab on the right.
- After a stage is complete, the next stage advances by at most one step during the next audit. When the current world state does not meet the authored conditions, the flow does not invent a stage for the player.
- Other plugins can respond to a new stage through the public `world-flow.stage-entered` event. World Flow does not create quests, places, fights or items.

**When it is on**: optional. All four bundled worlds request it. If it is missing, the rest of the world's content can still run.

**What world authors can preset**: write `world.flow@1` records in `content/flows.yaml`. Each file holds one language; translations live under `locales/<locale>/content/flows.yaml`. Stage conditions use three-valued logic (missing fields or dimensions degrade to `"undecided"`), may reuse named conditions from `world.conditions@1` via `conditionRef`, and read only world dimensions, world time, and logical turns—never concrete plugin IDs.

**Notes**

- A stage does not complete because the model mentioned a goal. It advances only after the referenced world state changes.
- A flow moves forward one stage at a time and never moves backward or skips a middle stage.
- A flow is shared narrative direction. It does not replace the quest log or turn the player's choice into a system conclusion.

## World Rules (`living-world-rules`)

Shows the rules that hold for the whole world over time: customs, taboos, laws, and special settings. These rules go into the prompt, so the story does not contradict itself.

**What you will see**: "World Rules" in the "World Details" tab on the right. It is read-only. During play you cannot add or change rules. Category badges follow the UI language.

**When it is on**: optional. All three built-in packs include it.

**What world authors can preset**: write `world.rules@1` records in `content/rules.yaml` (accepted by `living-world-rules` with `lorebook: true` and `readMode: readonly`). Each rule states one thing the narrative must not break in plain sentences. Do not repeat numbers that dimensions already record. For fields, see [World data](../reference/world-data.md), or run `pnpm describe:authoring`.

## Almanac (`codex`)

The right panel shows committed entries, and “Expand panel” opens it in the large view. Search covers titles, content and tags, retaining category counts, expandable full content, tags/rarity, empty and no-match states. Ordinary hydration updates the panel; opening or enlarging it makes no model calls.

When a named place, person, item, skill, legend or monster first appears in the story, it is recorded in the almanac automatically, and you can look it up any time. If the same name appears again, it only adds to the existing entry. It does not create a duplicate.

**What you will see**: the "Almanac" tab on the right. You can search it, and filter entries by Characters, Locations, Items, Skills, Lore and Monsters. At the bottom it shows "N entries collected". Below each turn there is also a "Found this turn" card. Entry badges and category tabs show the same names in the interface language. The Almanac panel defines the colors used to highlight rarity.

**When it is on**: optional. The Classic Story pack includes it. With "Story Notes" on, it reads the sorted facts; without it, it reads this turn's story directly and records as usual.

**Notes**

- It is strict. It would rather miss an entry than record one wrongly. It records at most 3 entries per turn, and most turns record nothing.
- Character status and relationships are not recorded here. Those belong to Character Creator and Relationships. People in the almanac are recorded only for background: passersby, people from legends, or their origins and references.
- Each time it sorts entries, it makes one more model call.

## Relationships (`npc-graph`)

The right panel reads the nodes and edges, and “Expand panel” shows a larger graph in a dialog. The graph supports pan, zoom, fit, accessible character lists and node details; superseded relationships stay hidden. Narrow screens can scroll through controls and details. Hydration updates the panel; opening or enlarging it does not trigger extraction. Disabling the provider removes only its entries without deleting graph data.

A development save with duplicate open versions of one relation is refused instead of repaired during play. Recreate the affected graph data or start a new session. Current relations without `invalidAt` remain valid open versions.

When a batch updates one node by both its canonical name and an existing alias, each update uses the latest result in that batch, preserving properties added by the other updates. A newly added alias can immediately name an edge endpoint in that batch. When an alias matches an existing node's canonical name, the canonical name wins.

Records relationships between people, groups and factions. It checks existing nodes and relationships when recording new ones. When the story mentions them again, the narrative recalls these relationships, so it is less likely to contradict itself.

**What you will see**: the "Relationships" tab on the right. Nodes are people or factions. Green lines are positive relationships, red lines are negative ones, and gray lines are neutral. Click a node to see its profile.

**When it is on**: optional. The Classic Story pack includes it, and Dialogue recommends it. With "Story Notes" on, it reads the sorted facts; without it, it reads this turn's story directly and records as usual.

**Notes**

- When a relationship changes, the old one is folded away and the new one takes its place. Two contradicting relationships never exist at the same time.
- The graph only includes people, groups and factions. Places and items are not in the graph.
- It updates after each new passage of the narrative, which adds one model call.

## Story Notes (`world-ir`)

World initialization, time advancement and fact extraction use validated tool results directly, retaining completed work when final confirmation is retried.

You cannot see this plugin, and it has no panel. After each turn ends, it sorts out the people, relationships, events and clues from that turn into a list. It passes the list to the almanac, relationship graph, quest log, bag and similar plugins. This way, each plugin does not have to read the story again on its own.

If you use these plugins, it is best to keep this one on. Turning it off removes only its own work, and the other plugins still work: the almanac, relationship graph and affinity read this turn's story directly instead. The quest log no longer records or advances quests from the story, and the bag no longer adds item changes from the story; changes the storyteller makes with the bag tools, and actions in the panel, still apply. It adds one model call per turn. If you want to save money, you can turn it off.

**When it is on**: optional. The Classic Story pack includes it, Dialogue and Game Master recommend it, and Harukaze Academy requests it in its own plan. Turning on a plugin that reads it does not turn it on.

Extraction also sees changes already made through tools this turn. When the story shows one, it records the event. The item name and quantity match the tool request exactly. It does not invent events for changes absent from the story. Bag skips changes its tool already handled, while other plugins can still read those events.

Character tracking, fact extraction, and dimension updates read the attribution of each dialogue or action segment, distinguishing NPC actions from player actions. Unattributed or ambiguous text should not be guessed to be a player action; story text and history stay unchanged, and model-extracted facts can still be wrong.

World fact extraction assesses each open objective of tracked quests and checks that achievement judgments agree with quest events. Plans, partial work, failures and unverified claims do not count as completion. Semantic judgments can still be wrong; see [per-objective assessment](../reference/tools.md#per-objective-assessment).

## Next

- [Built-in plugin overview](./index.md)
- [Narrative and story](./story.md)
- [First world](../worlds/first-world.md)
- [Preset quests, items and affinity for a world](../recipes/starting-content.md)
- [World data reference](../reference/world-data.md)

When extending these bundled agents, follow the [output submission contract](../reference/plugins.md#agent-output-submission). Function runtimes continue returning their business value directly.
