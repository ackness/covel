# Covel V3 design

Interface details are in [spec.md](spec.md); things for later are in [later.md](later.md).

## 1. Only three concepts

| Concept | In one sentence |
| --- | --- |
| **Plugin** | Everything is a plugin: gameplay, models, storage, chat platforms |
| **Contract** | All communication is a contract call: between plugins, players, models, clients and the kernel itself |
| **Step** | Every change is a step: queued, run, committed as a whole, and possible to return to |

The kernel only does these three things: load plugins, route contracts, run steps. It knows no story, model, platform or user. **Hard limit 1500 lines.**

**The kernel only holds what better models will not make obsolete.** Anything that exists because a model cannot do it well yet (bookkeeping afterwards, compaction, plot review, small models for judging) is a plugin and can be deleted whole one day.

**Anything new must be explained with these three concepts.** If that fails, add neither a fourth concept nor an exception. Suspect the three concepts first, and let the owner decide whether to redo them.

## 2. How known needs fit in

| Need | How it is expressed |
| --- | --- |
| Narration, combat and ordinary games take turns answering | All provide `main@1`; **the baton is the choice of who provides it now** |
| Player buttons, chat commands, model tools | The same contract method, marked with who may call it |
| Speaking, undo, stop, settings, switching plugins | Calls to the kernel's own `kernel@1`, or to `main@1` |
| Web page, desktop, Telegram, webhook | They only do two things: call contracts and receive public events |
| Facts for the narrator and the bookkeeper | Contract `facts@1`, provided by any number of plugins: `tell` is what is new for the story, `check` what to compare a passage with |
| Something happened that others care about | Whoever keeps the thing calls a contract that others may provide, with `every(contract)`: `sheet` calls `changes@1`, `plot` listens. Same step, in the order of the game's plugins, errors go up and undo the change. There are no separate events and no plugin for them |
| Before, during and after the story | Before: `facts@1/tell`, one after the other. During: the narrator. After: `review@1`, side by side, so a reviewer that needs what another one does listens to a contract instead |
| Polishing the text | Better prompts first. If that is not enough, a plugin that provides `main@1` in place of the narrator; not a hook |
| Consequences of the story: a fight, a quest, a memory | Methods a model may call; the bookkeeper finds the ones that apply after the story |
| Compaction, memory, images, several models, storage, login | A contract each, plus a plugin that provides it |
| Panels, status bar, stage | Contract `view@1`, read by the client after every step |
| A map or another way to draw | Planned: the plugin always gives plain blocks that can be played in the command line and may name a renderer for the web page, which can only trigger the options in those blocks. Needs one more line in `handoff`: whoever calls it may ask the holder itself to go on |
| Worlds | A prepared start: which plugins, which settings, the lore in each language. All of it is saved in the first step, so later changes to a world do not touch old games |
| Content packs, language packs, themes of the web page | Only data, no code. A theme is CSS, which also decides place and size; a world may bind one and add its own. Other clients ignore them |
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
- **Slow work** (images, video) does not hold a step open: one step only records "submitted", a host plugin does the work outside the queue, and calls again when done, which stores the result as a new step.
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

Only `text` is there today. The official `models` plugin provides it for every OpenAI-compatible address.

- The player keeps one table: purpose → model, for example "narration → A, judging → B". What is left empty uses the default for that ability.
- Every call returns the result, the usage and the actual model. Images and audio will return only an asset id.
- A new address is a line in the table; another kind of provider is another plugin; a new ability is an optional method of the contract.
- Prefer a decision model for simple judgements: in a small V2 test it and a text model both got 112 of 112 right, in about 0.8 s against 15 s.

## 6. Safety

| Level | Examples | Installing |
| --- | --- | --- |
| Content pack | lore, images, translations | no code, installs directly |
| Sandboxed plugin (default for third parties) | combat, quests | shows what it wants to use, one confirmation |
| Full rights | storage, models, chat platforms | a clear warning, trusted separately |

- The sandbox is QuickJS (WASM): no files, network or keys, only declared contracts. It has had no security audit; a public server should put all of Covel into a container.
- Only four things must always hold: saves are not damaged, secrets do not leak, keys do not leak, code runs only after consent.

## 7. How to change things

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

## 8. Lessons already paid for

- V1: everything became a declaration with automatic matching, and scheduling grew into a dependency graph. Of 18 kinds of hooks the bundled plugins used 6.
- V1, V2: more test code than source code, and it still did not stop the bloat.
- V2: letting the model tell the story freely and doing the books afterwards is faster and more fun than settling everything while writing.
- V2: saves only stored plugin ids, so changing a plugin changed old games, and undo did not restore the choice of plugins.
- V2: switches that turn off a model's reasoning are unreliable; the time to the first word depends mostly on how much it reasons.
- V2: when two plugins keep the same books, things get charged or rewarded twice.
- When a model behaves badly, look at what it really received before blaming it.

Details and evidence stay in the old repository; look them up there, do not move them here.

## 9. Step by step, always runnable

| Step | Content | Accepted when |
| --- | --- | --- |
| 1 The thinnest complete path (done) | Minimal kernel, JSONL, a simple narrator, combat without a model, played in the command line | story → fight → story works, with saving and undo |
| 2 Standing firm (done) | Repeated requests, crash recovery, debugging, fixed playtests, world folders, any language | killing the process at any moment loses no confirmed step; every request in a long game begins with the previous one; one game can be read in different languages |
| 3 Worlds (done) | Bookkeeper, web page, lore, sheet, plot, journal, table of models, SQLite | the world Mistport has moved over; one game is played from two clients in turn |
| 4 The outside | Telegram, images | one game is played on the page and in a chat |

Until the owner says otherwise, step 4 waits and playing gets better first: quests and suggestions (done), themes (done), items (done), checks with dice (done), making a character (done), then by need compaction.

The sandbox comes when a third-party plugin is really to be installed, compaction when playtests show that conversations get too long.

Every step ends with a round of deleting. **How the design is tested**: step 1 used the two most different plugins on purpose, to see whether three concepts are enough. Step 3 needed one kernel change: several plugins may provide a contract and the caller reaches all of them, which replaced both the planned events and optional contracts.
