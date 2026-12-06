# Design Principles

This page first sets out Covel's product principles, then answers the question "why is Covel designed this way?": what belongs in the kernel, and what is left to plugins. Anyone who wants to add a feature to the framework, or who is not sure where a piece of logic should go, should read this page first.

For other questions, go to other pages:

- How the parts connect: [flow.md](./flow.md)
- Field contracts: [Reference](../reference/index.md)
- How to write a plugin: [Plugin Essentials](../plugins/essentials.md)
- Term definitions: [Glossary](../reference/glossary.md)

## Product principles

These are the grounds for every trade-off. Where the code disagrees with them, the code is what changes.

### Players come first

- Covel is for players and for developers. What matters most is that a player can easily play a world someone else built, or one they made themselves.
- Developers, experienced players, or agents working for them extend the gameplay and the settings.
- What the framework provides is the scheduling between agents and the player: when the player says something, the framework decides which plugins respond, in what order, and with what context. On top of that, it serves world packages and plugins at every layer: loading, scheduling, storage and the interface.

### Every plugin is equal

- Every framework capability serves every plugin, not just the bundled ones.
- Bundled plugins are examples shipped with the app to show what the framework can do. They use the same interfaces as community plugins, and nothing a community plugin cannot use. The only difference is trust: bundled plugins ship with the app and run without the player's approval.
- Framework code makes no special case for any particular plugin; see "The core: the kernel provides primitives, plugins carry gameplay" below. With every plugin removed, the framework must still run.
- Source (`builtin` / `community`) decides only trust: approval, code-execution grants, whether a package can be uninstalled, and its source label. Capabilities, default selection, output paths and presentation always come from declarations. In `pnpm check`, `scripts/tests/framework-plugin-parity.test.mjs` rejects bundled plugin ID literals in framework code and source comparisons outside an allowlist; each allowlist entry states which trust use it serves.
- One narrative plugin must be enough to play a world from start to finish. Every other plugin is there to enrich play.
- The four bundled worlds are demos too. Mistport, Harukaze Academy and Lantern Barrow each show one play style: traditional narrative, stage mode and tabletop rules. Last Train Under Calder shows a survival sandbox: a countdown, a shared resource and messages that need checking. It is written in English for English-speaking players, and shows how a world carries several languages.

### Missing pieces must not stop the game

- If a field a plugin needs is missing, the plugin ignores it. If a world package has fields that nothing uses, the game still runs.
- A missing plugin or missing data only removes the matching feature. It must not block the start of a game or stop the story.
- Problems are reported, not hidden: the validation tools tell the author, and the interface tells the player what is missing.

### Several deployments, one core

| Deployment          | Who runs it                   | Where player data lives                                                                                  | Now                      |
| ------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------ |
| Desktop app         | The player, on their computer | A local SQLite file; PostgreSQL also works (for now only through environment variables)                  | The focus                |
| Self-hosted web app | The player or a team          | A SQLite file on the server, or their own PostgreSQL                                                     | The focus                |
| Official web app    | The Covel project             | In the player's own browser (IndexedDB). The server only handles requests and must not store player data | Not supported yet; later |

- The desktop app and the self-hosted web app come first: their details are being polished now. The official web app is not supported yet and comes later.
- The core stays generic: storage, authentication and model access get no special case for one deployment, and the differences between deployments should live in one place in the configuration. Adding the official web app later then means adding one more configuration, not rewriting the core.
- SQLite is enough for ordinary players, and the choice of database makes almost no difference to them. PostgreSQL must keep working, but it is for professional developers and users with special needs. Any difference in behaviour between the two backends is a bug, and the shared contract suite catches it.
- How each deployment stores data is in [Storage](./storage.md).
- A commercial edition is not being built, and this repository is not updated for one. If one is built later, it builds on the same core.

### Writing should be simple

- A plugin can use functions only, agents only, or both; see "Two primitives plus composition" below. Agents call tools to do complex work, and functions handle what must be exact.
- A plugin describes its interface with one shared declaration format (json-render today), and the framework renders it. The framework writes no special interface for any plugin.
- A plugin or a world package should need as few fields as possible. Anything that can be derived, or has a sensible default, should not be required. Before adding a field, check whether the existing contracts, extension points and data namespaces can already express it.

### Development is fast for now

This is not a stable release yet. Contracts and definitions can change directly, with no compatibility branches for old data or old fields; see "Current contract only" in [AGENTS.md](../../../AGENTS.md). When a contract changes, the release notes say which data has to be recreated.

### Web interface sizing

Open `/design-system.html` in the Web app to view the design showcase in Simplified Chinese, English, or Russian and switch between the built-in themes. The original game and settings examples share the app’s themes, fonts, dividers, spacing, selection markers, and story input styling. Review both the showcase and the actual pages after changing these rules. Story excerpts keep the sample world’s content language.

- Use the 4 px grid for new interfaces. Leave 4 px between a label and its help, 8 px between grouped controls, 12 px between fields, 16 px for card padding and gaps, and 24 px between sections. Page gutters range from 16 to 32 px with the available width.
- Use 32 px for compact desktop controls, 36 px for standard buttons and inputs, and at least 44 px for primary composer actions and touch targets. Align inputs and buttons on the same row.
- Choose the column count using the space the container actually has. Align story text and its composer to the same content width. Give tables their own scroll region when needed.
- Use 14 px for interface text, 12 px for secondary information and 16 px semibold for card titles and speaker names. Keep field errors and essential instructions visible. Put optional detail behind a disclosure that works with a pointer and keyboard.

## Basic goal

Any creator should be able to write a game idea as a declaration that follows the spec, and the framework can then orchestrate it into a playable scene. The creator may or may not know how to write code, and may even be an AI agent.

**The spec constrains "how to plug into the framework", not "what can be played".**

A cyberpunk infiltration, a courtroom debate, or a confession in a visual novel are all the same thing to the framework: a set of plugins declared against contracts, plus a [World](../reference/glossary.md), orchestrated turn by turn by the [Kernel](../reference/glossary.md).

## The core: the kernel provides primitives, plugins carry gameplay

Everything in Covel starts from this one rule. The [AGENTS.md](../../../AGENTS.md) file at the root of the repository makes it a mandatory rule, named the "Framework ↔ Plugin Isolation Rule".

- **Kernel** (`packages/`, `apps/server/src/`, `apps/web/src/`) provides only five basic building blocks, and orchestration. It does not recognize any specific gameplay.
- **Plugins** carry the gameplay logic. A plugin declares four things: **when it triggers, what Context it sees, which kind of Runtime runs it, and what Proposal it produces.**

The five basic building blocks (primitives) are:

| Primitive | In one sentence                                                                |
| --------- | ------------------------------------------------------------------------------ |
| Runtime   | A runnable piece inside a plugin: a prompt or a function                       |
| Tool      | A fixed operation that a model or a function can call                          |
| Hook      | A handler that plugs in at a fixed moment to check, rewrite, or record         |
| Context   | What a Runtime can see while it runs                                           |
| Proposal  | A request that says "please save this", which the kernel checks before writing |

Orchestration means three things: scheduling, assembling context, and validating and committing.

An intuitive analogy: a plugin grows a standard "plug", which is the four declarations above, and the Kernel can supply power to it, meaning orchestration, composition, and reuse. The Kernel does not touch whatever "appliance" is plugged in behind it. The appliance is your logic, narrative, judgment rules, and worldview.

### One ruling rule

To decide whether something should go into the Kernel, ask one question: **is it a "plug" (an interface or contract), or an "appliance" (content or logic)?**

| What it is | Example                                                                      | Who owns it                                                                                |
| ---------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Plug       | "How a plugin declares its trigger conditions", "which Proposal types exist" | The Kernel owns it. It needs a spec, written up in the [Reference](../reference/index.md). |
| Appliance  | "Should this NPC trust the player?"                                          | The Kernel does not touch it. It is left to the plugin.                                    |

One consequence follows, and AGENTS.md already enforces it: **framework code never hardcodes a specific plugin ID, and never changes the kernel for a single gameplay feature.**

When a legitimate scenario cannot be expressed, the right move is to add one **generic** pin to the Kernel: a new Proposal type, a new Hook event, or a new trigger mode. Do not hardcode a piece of logic. This way any plugin can be replaced, and the framework does not need to change.

## Two primitives plus composition = the creator's "three ways of writing"

There are only two kinds of [Runtime](../reference/glossary.md):

| Kind             | How you write it                                                                                                                     | What it suits                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| agent runtime    | Write the rules in natural language in `PLUGIN.md`. The model reads the rules and the context, and it judges and narrates by itself. | Gameplay that needs understanding, discretion, or generated text. In other words, having the model act as the judge. |
| function runtime | A JS handler that reads the context, computes, and produces output in a fixed way.                                                   | Things that must be precise, fair, reproducible, and free. For example, dice rolls cannot be left to a model.        |

Creators often call these "modes", and they also talk about a third one, "hybrid". But Covel has **no "hybrid" primitive**. What is called a hybrid is a **composition** of two kinds of Runtime, and it relies on two kinds of glue:

- **Tool**: an agent calls a tool implemented by a function, which reliably triggers fixed logic.
- **io.inputs**: sends the output of one runtime into the Context of another runtime.

This way the Kernel needs only two building blocks, yet creators can express any gameplay that combines "fixed rules with narrative". For a dice example and how it is written, see [Plugins with local code](../plugins/local-code.md).

> [!NOTE]
> "Writing style / mode" here means the **execution method**. The **Trigger mode** in the glossary is something else. It describes when a runtime runs: `auto` / `manual` / `event`. Do not mix the two up.

## The boundary of what can be expressed

A scenario is supported by the framework as long as it can be broken down into the four steps below. It can be any turn-based scene driven by narrative or by an agent:

**When it triggers → what Context it sees → which Runtime decides → what Proposal it produces**

Things that cannot fit this pattern are not Covel's goal. Examples are real-time action and pixel-level physics. For the full turn pipeline, see [flow.md](./flow.md).

## Failure isolation (why everything goes through Proposals)

Runtimes do not write to the database directly. They produce [Proposals](../reference/glossary.md#proposal), which the Kernel validates and commits. A successful tool call confirms that the operation ran; only the commit result confirms that the save changed.

This boundary imposes three constraints:

- **A valid story can survive an optional write failure.** An execution with story output divides its writes into units by top-level runtime. Nested calls belong to their parent's unit. Optional units commit inside savepoints; a failed unit and auxiliary downstream runtimes that depend on its results or uncommitted data are discarded together. A rejected write in a story or setup unit, or an infrastructure failure, still rolls back the entire execution.
- **Concurrent changes follow explicit rules.** Operation-based writes apply to the latest stored value at commit. Character and dimension updates check versions and reject conflicts. These checks prevent silent overwrites; authors still need to handle failure.
- **Private plugin data is isolated; public domain objects are shared.** A plugin can directly read and write only its own namespaces. It reads characters, seats and dimensions through the public World Model, and domain writes still require validation.

An execution with no story commits or rolls back as a whole, including manual runs, background work and setup. Scoped stores in plugin action RPCs are read-only: querying, computing and returning a result produces no writes. Interface writes go through a manual function runtime's proposal commit, so several domain writes naturally succeed or fail together. See [Interface-triggered writes](../reference/plugin-extensions.md#writes-triggered-by-the-interface-how-the-three-actions-differ) and [Transactions](../reference/transactions.md#turn-level-single-transaction).

Database rollback cannot undo external requests that have already been sent. Plugin authors should make those operations repeatable and cancellable, and distinguish them from committing a save.

## Further reading

- How to write a plugin: [Plugin Essentials](../plugins/essentials.md)
- The end-to-end execution pipeline and state model: [flow.md](./flow.md)
- The authoritative definitions of terms: [Glossary](../reference/glossary.md)
- The full isolation rule: the "Framework ↔ Plugin Isolation Rule" in [AGENTS.md](../../../AGENTS.md)
