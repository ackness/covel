# Covel design

Interface details are in [spec.md](spec.md); things for later are in [later.md](later.md).

## 1. Only three concepts

| Concept | In one sentence |
| --- | --- |
| **Plugin** | Everything is a plugin: gameplay, models, storage, chat platforms |
| **Contract** | All communication is a contract call: between plugins, players, models, clients and the kernel itself |
| **Step** | Every change is a step: queued, run, committed as a whole, and possible to return to |

The kernel only does these three things: load plugins, route contracts, run steps. It knows no story, model, platform or user: that is its border. The limit in `scripts/check.ts` is an alarm; raise it, with the reason, when the whole is simpler for it.

**The kernel only holds what better models will not make obsolete.** Anything that exists because a model cannot do it well yet (bookkeeping afterwards, compaction, plot review, small models for judging) is a plugin and can be deleted whole one day.

**Anything new must be explained with these three concepts.** If that fails, add neither a fourth concept nor an exception. Suspect the three concepts first, and let the owner decide whether to redo them.

## 2. How known needs fit in

| Need | How it is expressed |
| --- | --- |
| Narration, combat and ordinary games take turns answering | All provide `main@1`; **the baton is the choice of who provides it now** |
| Player buttons, chat commands, model tools | The same contract method, marked with who may call it |
| Speaking, undo, stop, settings, switching plugins | Calls to the kernel's own `kernel@1`, or to `main@1` |
| Web page, desktop, Telegram, webhook | They only do two things: call contracts and receive public events |
| Facts for the narrator and the bookkeeper | Each `facts@1/tell` provider returns its current facts by id. The narrator reports additions, changes and withdrawals as the conversation grows. The bookkeeper uses `check` to compare each passage with the game state |
| Something happened that others care about | Whoever keeps the thing calls a contract that others may provide, with `every(contract)`: `sheet` calls `changes@1`, `plot` listens. Same step, in the order of the game's plugins, errors go up and undo the change. There are no separate events and no plugin for them |
| Before, during and after the story | Before: `facts@1/tell`, one after the other. During: the narrator. After: `review@1` side by side for independent observers (such as `bookkeeper` and periodic planning), then `after@1` sequentially in plugin order for follow-ups such as advancing `time` and generating `guide` suggestions from updated state |
| Polishing the text | Better prompts first. If that is not enough, a plugin that provides `main@1` in place of the narrator; not a hook |
| Consequences of the story: a fight, a quest, a memory | Methods a model may call; the bookkeeper finds the ones that apply after the story |
| Compaction, memory, images, several models, storage, login | A contract each, plus a plugin that provides it |
| Panels, status bar, stage | Contract `view@1`, read by the client after every step |
| A map or another way to draw | Planned: the plugin always gives plain blocks that can be played in the command line and may name a renderer for the web page, which can only trigger the options in those blocks. Needs one more line in `handoff`: whoever calls it may ask the holder itself to go on |
| Worlds | A prepared start: which plugins, which settings, the lore in each language. All of it is saved in the first step, so later changes to a world do not touch old games |
| Extending a world, adding something in the middle, switching a plugin | One step, `kernel@1/change`: see section 6 |
| Sharing any of this | A pack, a folder that the program around the kernel reads: a world, an extension of one, a theme or a plugin with its texts. One folder can hold several of these. Only plugins hold code. A theme is CSS, which also decides place and size; a world may bind one and add its own. Other clients ignore themes |
| Undo, retry, branches | A new step that continues from an older one |
| The conversation with the model | Append-only state. The log is always complete; what the model gets is computed from it, and compaction only changes the latter |
| Debugging | A host plugin that provides `debug@1` and gets the input, result and time of every call |
| Several users or profiles | Several kernels; the kernel does not change |
| Sandbox | A way to run a plugin; the border is still contract calls |

**Languages** are supported from the ground up, any number of them. The framework has no list of languages; adding one only adds data files. Who reads decides the language:

| Reader | Language | How |
| --- | --- | --- |
| The program and other plugins | none | Pass codes and data (`outcome: "won"`), never sentences |
| The model | that of the game, fixed at the start | Prompts and tool descriptions come from `ctx.t(key)`. English is the default and always complete; a translation is used when there is one. The prompt also names the language to write in, so a game works in a language nobody has translated yet |
| Players | their own | A plugin hands over a key and values, saves keep them that way, and they become words when shown. Two people in one game can read different languages |

This holds for everything a plugin, a game or a world brings along: prompts, tool descriptions, buttons, titles, lore. The story and names are content, in the language of the game. Errors carry a code; the client translates it.

Future needs that were checked against this:
- **Several players in one game**: calls already say who made them; add a plugin that manages seats.
- **Characters who speak up by themselves**: a timer plugin calls a contract.
- **Importing character cards from elsewhere**: a tool turns them into a content pack.

## 3. How a step runs

```text
somebody calls a method that changes something
  → queue, open a draft
  → run the method; it may call other contracts, all writing to the same draft
  → commit once; whatever failed leaves nothing
if the baton changed hands → the kernel takes the next step for the new holder
```

- Read methods can change nothing and make no step. Stopping is only a signal and works at once.
- Text that streams out before the commit is only a preview.
- **In parallel**: every game has its own queue, so games run at the same time; steps of one game wait for each other. Inside a step a plugin may make several calls at once; if two change the same state, that is a conflict error, never a silent loss. A method that calls others and also writes its own state does so one after the other.
- **Slow work** (images, speech) does not hold a step open: `assets@1/reserve` allocates an opaque `asset-<id>` synchronously inside the step so the block already points to it, while the host generates bytes outside the queue and calls `assets@1/put` or `assets@1/fail` when done. Late arrivals stay attached to their original step across undo, branches, restarts, and restores.
- The request id and the result are in the same commit: a repeated request does not run twice, and after a crash it is known whether it was done.
- The versions and choice of plugins are fixed per game. They are state too, so they can change between steps and be undone.

## 4. Cache (the first cost goal)

Providers reuse a request's beginning if it is the same, therefore:
- Tools, system prompt, world lore and reasoning effort are fixed when a game starts; changing facts go only into the newest part.
- The conversation is kept as it is and only appended to; a plugin compacts it, a large part at a time.
- One long text call per step by default. The narrator gets no tools and only tells the story. Afterwards the bookkeeper (`review@1`) shows that one passage to a model together with every method models may call, and runs what it picks: a fight, a changed value, a reached goal and a note all start this way. If this fails, the story stays.
- That second request is short and does not grow with the game, apart from the lists it compares the passage with. It was right 48 of 48 times with each of three models, where narrators that had the tools themselves started a fight in 27, 39 and 48 of 48.
- An automatic test: every request must begin with the content of the previous one.

## 5. Models: different abilities, one entrance

Gameplay plugins know a single contract, `model@1`. They say which ability they need and what for, never which model:

| Ability | Input → output | Without such a model |
| --- | --- | --- |
| `text` | conversation, tools → text stream, tool calls | plugins that need it stay off |
| `decide` | question, options → option and confidence | ask the text model instead |
| `image` | description, reference images → image asset | show no images |
| `speech` | text, voice → audio asset | play nothing |
| `listen` | audio → text | hide the record button |
| `embed` | text → vector | memory searches by keyword |

Today `official.models` runs on the Vercel AI SDK across `openai`, `anthropic`, `google`, `vercel` (Vercel AI Gateway), and `openai-compatible` providers, implementing `model@1` (`text`) and `decision@1` (`decide`). A separate host plugin `official.media-models` implements `speech@1` (`speak`), `transcribe@1` (`transcribe` / `listen`), and `image@1` (`generate`, backed by `assets@1`) over a shared provider registry (`cli/model-shared.ts`). Only `embed` remains unbuilt until proven necessary.

- The player keeps one table: purpose → model, for example "narration → A, judging → B". What is left empty uses the default for that ability.
- Every call returns the result, the usage and the actual model. Images and audio will return only an asset id.
- A new address is a line in the table; another kind of provider is another plugin; a new ability is an optional method of the contract.
- Prefer a decision model for simple judgements: in a small V2 test it and a text model both got 112 of 112 right, in about 0.8 s against 15 s.

## 6. Open to others

What a world, an extension, a switch or a sentence from the player does is the same thing: it decides which plugins take part and what they are told. Both are state of the game, so one step is enough.

- **A plugin declares its settings** as a schema, like its state. A mistake in a world is refused before the game starts, and an agent that writes a world reads the same schema.
- **`kernel@1/change`** switches plugins on or off and adds entries to lists in the settings. It is a step like any other: checked as a whole and undone by going back.
- **An extension at the start** gives the same additions as a change in a running game. The program checks which world it extends. The kernel applies all additions before storing anything and records the origin as opaque JSON in the first step.
- **A running game only gains content.** Entries that exist are never changed or removed: plugins remember by id what was told, reached or counted, and would give an old memory a new meaning. A list that knows ids refuses one it has. So additions need no rules for merging, and two of them cannot overwrite each other.
- **Settings are not state.** What a player owns or how healthy they are changes only through the plugin that keeps it.
- **Only the player can call it**, by pressing a button that shows what will happen. A plugin or a model can propose such a button and nothing more.
- Only while the main plugin holds the baton and nothing waits. A plugin that is switched off keeps its state and goes on from there; it does not make up for what it missed. Going back to a step whose plugins are no longer installed is refused.
- **An agent writes worlds, not our code.** Authors write what they like in their own words; their agent turns it into a pack with `docs/authors.md`. `node cli/pack.ts check <folder>` checks the combined settings, references and pictures and plays the opening in every language with fixed answers. The game itself only takes small additions.
- No merging by rules, no dependency solver, no order of loading, no hooks, and no auto-generated forms for mutable game state (only declared settings schemas drive `.meta({ player: true })` plugin settings and the pure-data world editor).

## 7. Safety

| Level | Examples | Installing |
| --- | --- | --- |
| Content pack | lore, images, translations | no code, installs directly |
| Sandboxed plugin | game plugins from packs | shows what it wants to use, one confirmation |
| Full rights | built-in plugins, including storage and models | shipped with the program |

- Listing packs reads data only. Code of a pack that was not trusted is never imported, not even to read its settings.
- `node cli/pack.ts trust <id>` records the requested contracts and one SHA-256 digest covering the names and bytes of modules and `texts/` files (`.json` and `.md`) in `trusted.json` beside the games file. The loader uses the verified bytes for both code and messages.
- External game plugins run in QuickJS (WASM) inside a restricted child. Each call restores a fresh VM so that games and undo share no mutable module state. Approved contracts can cost money or disclose secrets. External plugins can use `kernel@1` only to hand off to themselves or back. Calls share a child, so losing it interrupts all of them. Isolate public deployments at the OS level too.
- Only four things must always hold: saves are not damaged, secrets do not leak, keys do not leak, code runs only after consent.

## 8. How to change things

The principles are in [AGENTS.md](../AGENTS.md); this is only the practice.

- **New features**, in this order: an existing plugin → a new plugin → an optional addition to a contract.
- **Rare cases**: a clear error, or leave it to a plugin.
- **Every official plugin states its assumption**, such as "the model forgets items while telling the story". With a new model or at the end of a step, switch them off one by one and play again; delete what makes no difference.
- **One set of fixed playtests** measures four things: is it fun, is the memory right, how fast, how expensive.
- **Changing the core**: bring a real example that the rules cannot handle and let the owner decide, then change kernel, plugins and tests in one go.
- Each thing has one bookkeeper. Old formats are not supported before the first public release.

**Only after the first public release** (until then every contract is `@1` and is changed in place):
- A version is a tag on `main`. The whole repository has one version number until it is split.
- The history is the Git commits; release notes are generated from the commits between two tags, not written twice.
- Released contracts are frozen and may only gain optional parts; a check compares them with the last tag. A breaking change gets a new name (`inventory@2`), all official plugins move at once and the old one is deleted; third-party plugins stay on the old release until their authors update.
- To fix an old release, fix `main` first and pick that commit into a `release/x.y` branch. Do not create the branch before real users need it.
- A save records its format version and its plugin versions. Crossing a major version uses a one-time converter; running code does not support old formats.

## 9. Lessons already paid for

- V1: everything became a declaration with automatic matching, and scheduling grew into a dependency graph. Of 18 kinds of hooks the bundled plugins used 6.
- V1, V2: more test code than source code, and it still did not stop the bloat.
- V2: letting the model tell the story freely and doing the books afterwards is faster and more fun than settling everything while writing.
- V2: saves only stored plugin ids, so changing a plugin changed old games, and undo did not restore the choice of plugins.
- V2: switches that turn off a model's reasoning are unreliable; the time to the first word depends mostly on how much it reasons.
- V2: when two plugins keep the same books, things get charged or rewarded twice.
- When a model behaves badly, look at what it really received before blaming it.

Details and evidence stay in the old repository; look them up there, do not move them here.

## 10. Step by step, always runnable

| Step | Content | Accepted when |
| --- | --- | --- |
| 1 The thinnest complete path (done) | Minimal kernel, JSONL, a simple narrator, combat without a model, played in the command line | story → fight → story works, with saving and undo |
| 2 Standing firm (done) | Repeated requests, crash recovery, debugging, fixed playtests, world folders, any language | killing the process at any moment loses no confirmed step; every request in a long game begins with the previous one; one game can be read in different languages |
| 3 Worlds (done) | Bookkeeper, web page, lore, sheet, plot, journal, table of models, SQLite | the world Mistport has moved over; one game is played from two clients in turn |
| 4 Better play (done) | Quests, suggestions, themes, items, dice, making a character | both worlds are played through with all of them |
| 5 Changing a running game (done) | Declared settings, `change`, stopping, a call that says which screen it answers | in a real game a person added in the middle appears when they are met; a plugin is switched off and is back after undo; a late click on an old screen does nothing |
| 6 Packs (done) | Finding and checking them, extensions, plugins from outside, one page for authors and their agents | an extension of Mistport and a plugin, both written outside the repository, work without changing a file in it; an agent makes a playable world out of a page of prose |
| 7 Adding by talking (done) | A plugin that turns a sentence into an addition and shows it for confirmation | one sentence changes a running game and nobody sees JSON |
| 8 Long games | A ledger that stays right and short, goals that keep the story moving; compaction only for cost | after 60 turns no goal is stuck, no note is outdated and the story still moves |
| 9 Strangers' code (done) | QuickJS WASM sandbox, consent digests, restricted child limits | untrusted code never runs; external plugins execute isolated |
| 10 Full architecture rebuild (done) | `0.1.0-rc1` (Node `26.13.1`, pnpm `12.30.1`): Vercel AI SDK (`openai`/`anthropic`/`google`/`vercel`/`openai-compatible`, `model@1`, `decision@1`, `speech@1`, `transcribe@1`, `image@1`, `assets@1`), full 35-plugin suite (`time` + `/time`, `scene`, `music`, `relations`, `combat-dnd`, `persona`, check systems, affinity, almanac & selective `lore` metadata, `narrator.note`, structured `journal.blocks`, compaction + `history@1`, `opening@1`, alternate narrators, semantic `agent@1`, ongoing `watch@1`/`signals@1`, optional `actors`, unified `official.studio` Pack Studio), `card.media` & 5th `Block` primitive `form`, Fork as New Save, 4 differentiated bilingual worlds with custom scenes & ambient `.ogg` soundtracks, 5 dual-mode structural Theme Packs (`homeLayout` + ambient motion + declarative settings + 4-layer Safe Mode), React 19 + shadcn/ui + Tailwind v4 default UI (`web-ui/` + `web/shared/` with safe `react-markdown`/`remark-gfm`, `<MediaView />`, `MediaLightbox`, `CommandPalette`, `ReleaseDialog` reading `web/covel-changelog.json`, 4-layer zero-box Home), 4 languages, schema settings/world author/editor/pack installer (`/v1/catalog` pagination), public mode/Docker/`render.yaml`/PostgreSQL/desktop shell/docs site | all 4 worlds play cleanly on web and CLI with `pnpm check`, `pnpm test:browser`, `site` checks, and `All checks pass` gate passing |

Step 6 was accepted with an agent that knew only the README: from a page of prose it made a world in two languages with a plugin of its own that counts days, cold and coal, in four runs of the check.

In a real game of 45 turns that world kept its secrets, and its notes stayed at twelve. It also showed that a clock which waits for the bookkeeper hardly moves: a day and a half went by. Such a plugin has to count the passages itself.

Step 8 is mostly done. In three games of 60 turns over half of the turns led nowhere, while 15 of 16 contradictions happened with the right passage still in the conversation. So neither memory nor compaction was missing: since the narrator knows the open goals and the bookkeeper corrects itself, two of these games no longer stand still. In Mistport three of its four quests end within 60 turns, before it was two. Still open: a judge that takes 9 seconds there (now `official.plot` batches `when` verification via `agent@1/judge` when `official.agent` is active).

Every step ends with a round of deleting. **How the design is tested**: step 1 used the two most different plugins on purpose, to see whether three concepts are enough. Step 3 needed one kernel change: several plugins may provide a contract and the caller reaches all of them, which replaced both the planned events and optional contracts.
