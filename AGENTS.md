# AGENTS.md

Covel V3: a very small kernel plus replaceable plugins, for narrative RPGs and also for games that need no model.
**Playable** in the command line and on a web page, with two worlds, characters of one's own, lasting values, belongings, quests, secrets, suggestions, dice and fights, in any language, and a running game takes in plugins and content, also by talking; worlds and plugins may come from outside the repository, see `docs/authors.md`. What comes next is in `dev/design.md` section 10; the owner agreed to that order on 2026-12-24.

## Principles that matter most

The first two versions got out of control because features kept piling up. Therefore:

1. **Only three concepts: plugin, contract, step.** Anything new must be explained with them. If it cannot be, stop and ask the owner; add no new concept, special case, compatibility layer or switch.
2. **A thing belongs where the whole becomes simplest**, the kernel included; line limits are an alarm to look again, never a reason for a detour. The kernel only holds what better models will not make obsolete. Whatever makes up for a weak model is a plugin that states its assumption, so it can be deleted whole one day.
3. **Evidence first.** A failure in real play comes before the code. Do not write a new plugin when an existing one will do.
4. **Before adding, see what can go.** One way to do each thing: when the new one comes in, the old one goes. Delete one thing at a time and check with the fixed playtest that nothing got worse.
5. **Records are complete, what the model sees may change.** The log is only appended to; the beginning of what is sent to the model stays the same, which decides the cost.
6. **Build the thinnest path that runs first**, then grow it from real use.
7. **Stop at the third fix in the same place.** Delete or redesign it; no more patches.

When unsure, pick the simpler option and say what was given up.

## Commands

Node 26 runs the TypeScript directly; there is no build. Models are set up in `~/.covel-v3/models.json`, see `README.md`; without it the answers are fixed. Only list commands here that were really run.

```sh
pnpm install --frozen-lockfile
pnpm check                      # types, size limits, plugin borders, texts, all tests; run before every commit
node --test --test-name-pattern="survives a restart" tests/play.test.ts   # one test
node web/serve.ts --port 3300 --games <games.db> --models <models.json> --debug <record.jsonl>   # play on a web page; cli/play.ts takes --game and --language instead of --port
node scripts/playtest.ts playtests/letter.json --language zh-CN --models <models.json> --out <folder outside the repo>   # speed, tokens, cache, memory
```

## Architecture

- **The kernel** does three things: load plugins, route contracts, run steps. Its border is what it knows, not how long it is: no story, model, platform or user. When plugins or clients would each do the same work around it, it belongs inside.
- **A step**: call a method that changes something → queue, open a draft → run, possibly calling other contracts → commit once; whatever failed leaves nothing.
- **The baton**: whoever provides `main@1` right now answers the player. The narrator only tells the story; the bookkeeper then calls the methods it led to, which may hand the baton to combat or report a roll of the dice. The kernel then takes the next step by itself.
- **Saves**: the log is the only truth and state is computed from it. Undo, retry and branches all continue from an older step; no step is ever deleted, only a whole game when the player asks. A file with all its steps is a saved game. The choice of plugins is state too.
- **Plugins** never import each other, only call contracts; they write only their own state; each thing has one bookkeeper. Official plugins have no privileges and aim for under 500 lines; shorter is better; the check has a limit for all code, raised only for a finished step of the plan and named in the delivery. Official means that most worlds use it; what only one world needs lives with that world.
- **Only JSON crosses a border and every call is async**, so the same plugin can run directly or in a sandbox, where every plugin from a pack runs.
- **Display**: a plugin says what something is, the client decides how to draw it.
- **Languages**: any language works; never write `if (chinese)`. Hand players a key and values, which become words when somebody reads them; use `ctx.t` for the model; pass only data between plugins. Texts, prompts included, live in `texts/<language>/`, never in code.
- **Models** are only used through `model@1`; plugins name no concrete model. Tools, system prompt and world are fixed when a game starts and changing facts go into the newest message, or the cache is lost. Ids that a model sees are short, `quest-k3f9` from `ctx.id`, never UUIDs.
- **Storage, models, login and chat platforms are plugins too**. They start with the program, and game plugins cannot see storage or login. Several users or profiles mean several kernels, not a kernel feature.

Four things must always hold: saves are not damaged, secrets do not leak, keys do not leak, code runs only after consent. Other rare cases just fail with a clear error. Before the first public release old formats are not supported: every contract stays `@1` and is changed in place.

## Read more only when needed

| Task | Read |
| --- | --- |
| Where does a feature belong; how far are we; how is it accepted | `dev/design.md` sections 1, 2 and 10 |
| Kernel, saves, undo; writing a plugin, contract or translation | design section 3, `dev/spec.md` section 3; spec sections 1, 2 |
| Models, prompts, cost; worlds, extensions, packs, changing a running game | design sections 4, 5; 6 |
| Web page, bots, panels; sandbox | spec section 4; spec section 5 and design section 7 |
| A new idea, or "did we try this before" | `dev/later.md`, design section 9 |

The old system is on the `main` branch of `ackness/covel`, and the V2 experiment on its `feat/core-next` branch. They are references only: copy no large blocks and import nothing across repositories.

## Rules of this repository

- Change one plugin at a time, or only the kernel. Changing the three concepts, `kernel@1` or `main@1` needs the owner's consent.
- Every delivery says what was added, what was removed, which checks ran and what was not checked.
- Docs, code, comments and commits are in English, and English is the default for prompts. Prompts, plugins and worlds may all be translated; translations are data in `texts/`, `worlds/` and `playtests/`.
- Commit locally on your task branch; the integrator reviews and merges into local `main`. Ask the owner every time before a push, tag, release or remote repository. `main` here is `next` on GitHub; after every push, update the description of its draft pull request (what is done, what is missing, checks, gaps), keep `[skip preview]` in its title and leave it a draft.

## Where things are written

| Place | For whom | What | How long |
| --- | --- | --- | --- |
| `README.md`, `docs/` | players, plugin and world authors | installing, playing, writing plugins; only for features that work | permanent |
| `AGENTS.md` | every agent | conclusions needed often | permanent |
| `dev/` | agents and the owner | design, spec, later: only these three, only what holds now | permanent |
| commit messages | whoever looks into the history | why, what it replaces, playtest results (Conventional Commits) | permanent |
| a temporary folder outside the repo | the agents on that task | `brief.md`, `report.md`, temporary scripts, configs, saves, logs, drafts | deleted after the merge |

- **Nothing temporary goes into the repository or a worktree**, not even ignored; use absolute paths. It is no evidence either: move useful conclusions to `dev/` or the commit message, turn scripts used again into tests, then delete it.
- Permanent files do not refer to temporary folders. Documents for people do not describe the development process or internal rules.

## Several agents at once

- The main checkout stays on `main`; one **integrator** merges there and nobody writes code in it.
- One task = one branch = one worktree = one writer, in a separate worktree (see `git worktree list`). No `git stash`; use separate ports and save folders.
- Split work by plugin folder without overlap; one person at a time changes the kernel. Merge a contract change first, on its own, and continue after everybody has updated.
- Only the integrator changes this file, `dev/`, root configuration and the lockfile; others make suggestions in their report.
- Merge one at a time: update to the newest `main`, pass all checks, merge, then delete the branch and worktree.

## Updating this file

- Only lasting conclusions that most tasks need. Update it when the owner decides something, a step is finished, or the same mistake happens twice.
- Edit the existing line, delete what is outdated, stay within 90 lines. The principles need the owner's consent; the integrator changes the rest and mentions it in the delivery.
